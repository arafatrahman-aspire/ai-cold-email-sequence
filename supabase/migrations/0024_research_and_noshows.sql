-- Research and no-shows.
--
-- 1. Campaign AI insights: campaigns.insights holds what web research found
--    about the campaign's market (pain points, buying triggers, regulations,
--    angles, sources). Written by the service when a campaign is created (or
--    "Research again"), editable by a person afterwards. Writers use it as
--    background for cold emails.
-- 2. Company news: company_research caches what a web search found about one
--    company (a breach in its sector, a new regulation, a security hire,
--    funding, audit season), so leads at the same company share one search.
--    enrollments.research keeps what was found for the lead's email 1.
-- 3. Meeting outcomes: after a meeting, a person marks it "held" or
--    "no_show". A no-show gets a short reschedule email (when turned on in
--    Reply triage -> Settings -> Meetings); followup_sent_at records it.
--    cold_overview (0023) gains a "meeting_outcomes" block for statistics.
--
-- Adds columns, one table and functions; nothing existing is changed or
-- deleted. Safe to run more than once. Run after 0023.

begin;

-- ---------------------------------------------------------------------------
-- 1. Campaign AI insights
-- ---------------------------------------------------------------------------
alter table cold_email.campaigns add column if not exists insights        jsonb not null default '{}'::jsonb;
-- null (never researched) | researching | ready | failed
alter table cold_email.campaigns add column if not exists insights_status text;
alter table cold_email.campaigns add column if not exists insights_error  text;
-- when the last research started (a run that died does not block the next)
alter table cold_email.campaigns add column if not exists insights_at     timestamptz;

-- p_status 'researching' only claims a campaign that is not being researched
-- already (returns false otherwise). Other statuses store the result.
create or replace function cold_email.campaign_set_insights(
    p_id uuid, p_insights jsonb, p_status text, p_error text default null
)
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
    v_n int;
begin
    if p_status not in ('researching', 'ready', 'failed') then
        raise exception 'unknown insights status %', p_status;
    end if;
    if p_status = 'researching' then
        update cold_email.campaigns
           set insights_status = 'researching', insights_error = null, insights_at = now()
         where id = p_id
           and (insights_status is distinct from 'researching'
                or insights_at < now() - interval '15 minutes');
    else
        update cold_email.campaigns
           set insights = coalesce(p_insights, insights), insights_status = p_status,
               insights_error = p_error
         where id = p_id;
    end if;
    get diagnostics v_n = row_count;
    return v_n > 0;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. Company news
-- ---------------------------------------------------------------------------
create table if not exists cold_email.company_research (
    key           text primary key,              -- lower(domain) or lower(company name)
    company       text,
    domain        text,
    signals       jsonb not null default '[]'::jsonb,  -- [{kind, headline, date, source_url, source_title, use}]
    sources       jsonb not null default '[]'::jsonb,  -- [{title, url}] every page the search used
    status        text  not null default 'ok',         -- ok | none | failed
    researched_at timestamptz not null default now()
);
alter table cold_email.company_research enable row level security;

alter table cold_email.enrollments add column if not exists research jsonb;

-- The cached research for p_key if younger than p_max_age, else null.
create or replace function cold_email.company_research_get(p_key text, p_max_age interval)
returns jsonb
language sql stable security definer set search_path = ''
as $$
    select to_jsonb(r) from cold_email.company_research r
     where r.key = lower(p_key) and r.researched_at > now() - p_max_age;
$$;

create or replace function cold_email.company_research_save(
    p_key text, p_company text, p_domain text, p_signals jsonb, p_sources jsonb, p_status text
)
returns void
language sql security definer set search_path = ''
as $$
    insert into cold_email.company_research as r (key, company, domain, signals, sources, status, researched_at)
    values (lower(p_key), p_company, p_domain, coalesce(p_signals, '[]'::jsonb),
            coalesce(p_sources, '[]'::jsonb), p_status, now())
    on conflict (key) do update
       set company = excluded.company, domain = excluded.domain, signals = excluded.signals,
           sources = excluded.sources, status = excluded.status, researched_at = now();
$$;

-- What was found for this lead's email 1 (shown on the lead's page).
create or replace function cold_email.set_lead_research(p_lead_id uuid, p_research jsonb)
returns void
language sql security definer set search_path = ''
as $$
    update cold_email.enrollments set research = p_research where lead_id = p_lead_id;
$$;

create or replace function cold_email.lead_research(p_lead_id uuid)
returns jsonb
language sql stable security definer set search_path = ''
as $$
    select e.research from cold_email.enrollments e where e.lead_id = p_lead_id;
$$;

-- ---------------------------------------------------------------------------
-- 3. Meeting outcomes and no-show follow-up
-- ---------------------------------------------------------------------------
alter table cold_email.meetings add column if not exists outcome          text;
alter table cold_email.meetings add column if not exists outcome_at       timestamptz;
alter table cold_email.meetings add column if not exists outcome_by       text;
alter table cold_email.meetings add column if not exists followup_sent_at timestamptz;
do $$
begin
    if not exists (select 1 from pg_constraint where conname = 'meetings_outcome_chk') then
        alter table cold_email.meetings
            add constraint meetings_outcome_chk check (outcome is null or outcome in ('held', 'no_show'));
    end if;
end $$;

-- Mark a meeting that has started: 'held', 'no_show', or null (not known).
-- Returns false for a meeting that has not started, is cancelled or unknown.
create or replace function cold_email.set_meeting_outcome(p_id uuid, p_outcome text, p_user text)
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
    v_n int;
begin
    update cold_email.meetings
       set outcome = p_outcome,
           outcome_at = case when p_outcome is null then null else now() end,
           outcome_by = case when p_outcome is null then null else p_user end
     where id = p_id and status <> 'cancelled' and start_at <= now();
    get diagnostics v_n = row_count;
    return v_n > 0;
end;
$$;

-- No-shows marked at least p_grace ago (time to undo a wrong click) with no
-- follow-up yet, and no later meeting booked by the same lead.
create or replace function cold_email.meetings_noshow_due(p_grace interval)
returns table (id uuid, lead_id uuid, start_at timestamptz, end_at timestamptz,
               attendee_email text, attendee_name text)
language sql stable security definer set search_path = ''
as $$
    select m.id, m.lead_id, m.start_at, m.end_at, m.attendee_email, m.attendee_name
      from cold_email.meetings m
     where m.outcome = 'no_show' and m.followup_sent_at is null
       and m.attendee_email is not null and m.status <> 'cancelled'
       and m.outcome_at <= now() - p_grace
       and m.start_at > now() - interval '14 days'
       and not exists (select 1 from cold_email.meetings n
                        where n.id <> m.id and n.status <> 'cancelled'
                          and n.start_at > m.start_at
                          and (n.lead_id = m.lead_id or lower(n.attendee_email) = lower(m.attendee_email)))
     order by m.outcome_at
     limit 50;
$$;

-- p_sent true: claim the follow-up (false if already sent or no longer a
-- no-show). p_sent false: release it after a failed send.
create or replace function cold_email.mark_noshow_followup(p_id uuid, p_sent boolean)
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
    v_n int;
begin
    if p_sent then
        update cold_email.meetings set followup_sent_at = now()
         where id = p_id and outcome = 'no_show' and followup_sent_at is null;
    else
        update cold_email.meetings set followup_sent_at = null where id = p_id;
    end if;
    get diagnostics v_n = row_count;
    return v_n > 0;
end;
$$;

-- The Meetings page, now with each meeting's outcome.
drop function if exists cold_email.meetings_overview(int);
create function cold_email.meetings_overview(p_limit int default 100)
returns table (
    id uuid, lead_id uuid, event_id uuid, provider text, external_id text,
    start_at timestamptz, end_at timestamptz, attendee_email text, attendee_name text,
    meeting_url text, status text, source text, company text, job_title text,
    lead_status text, created_at timestamptz,
    outcome text, outcome_at timestamptz, outcome_by text, followup_sent_at timestamptz,
    rebooked boolean
)
language sql stable security definer set search_path = ''
as $$
    select m.id, m.lead_id, m.event_id, m.provider, m.external_id, m.start_at, m.end_at,
           m.attendee_email, m.attendee_name, m.meeting_url, m.status, m.source,
           e.company, e.job_title, e.status, m.created_at,
           m.outcome, m.outcome_at, m.outcome_by, m.followup_sent_at,
           m.outcome = 'no_show' and exists (
               select 1 from cold_email.meetings n
                where n.id <> m.id and n.status <> 'cancelled' and n.created_at > m.start_at
                  and (n.lead_id = m.lead_id or lower(n.attendee_email) = lower(m.attendee_email)))
      from cold_email.meetings m
      left join cold_email.enrollments e on e.lead_id = m.lead_id
     order by (m.status <> 'cancelled' and m.start_at > now()) desc,
              case when m.start_at > now() then m.start_at end asc,
              m.start_at desc
     limit least(greatest(p_limit, 1), 500);
$$;

-- 0023's overview plus meeting outcomes: meetings that took place in the
-- period (started since p_since), how many were held, missed, not marked yet,
-- how many no-shows got the follow-up and how many booked again.
create or replace function cold_email.cold_overview(p_since timestamptz, p_campaign_id uuid default null)
returns jsonb
language sql stable security definer set search_path = ''
as $$
    with r as (
        select * from cold_email._delivery_rows(p_since)
         where p_campaign_id is null or p_campaign_id = any(campaign_ids)
    ), leads as (
        select e.lead_id, e.status
          from cold_email.enrollments e
         where p_campaign_id is null
            or exists (select 1 from cold_email.campaign_leads cl
                        where cl.lead_id = e.lead_id and cl.campaign_id = p_campaign_id)
    ), replies as (
        select ev.received_at, coalesce(ev.human_category, ev.category) as category
          from cold_email.inbox_events ev
          join leads l on l.lead_id = ev.lead_id
         where ev.event_type = 'reply' and ev.received_at >= p_since
    ), mt as (
        select m.*,
               m.outcome = 'no_show' and exists (
                   select 1 from cold_email.meetings n
                    where n.id <> m.id and n.status <> 'cancelled' and n.created_at > m.start_at
                      and n.lead_id = m.lead_id) as rebooked
          from cold_email.meetings m
          join leads l on l.lead_id = m.lead_id
         where m.status <> 'cancelled'
    ), days as (
        select d::date as day
          from generate_series(date_trunc('day', p_since), date_trunc('day', now()), interval '1 day') d
    )
    select jsonb_build_object(
        'since', p_since,
        'totals', (select jsonb_build_object(
                     'sent', count(*), 'delivered', count(*) filter (where delivered),
                     'opened', count(*) filter (where opened), 'clicked', count(*) filter (where clicked),
                     'replied', count(*) filter (where replied), 'interested', count(*) filter (where interested),
                     'bounced', count(*) filter (where bounced), 'invalid', count(*) filter (where invalid),
                     'spam', count(*) filter (where spam), 'unsubscribed', count(*) filter (where unsubscribed),
                     'meetings', (select count(*) from mt where mt.created_at >= p_since),
                     'leads', (select count(*) from leads))
                     from r),
        'meeting_outcomes', (select jsonb_build_object(
                     'booked', count(*) filter (where created_at >= p_since),
                     'upcoming', count(*) filter (where start_at > now()),
                     'took_place', count(*) filter (where start_at >= p_since and start_at <= now()),
                     'held', count(*) filter (where start_at >= p_since and start_at <= now() and outcome = 'held'),
                     'no_show', count(*) filter (where start_at >= p_since and start_at <= now() and outcome = 'no_show'),
                     'unmarked', count(*) filter (where start_at >= p_since and start_at <= now() and outcome is null),
                     'followups_sent', count(*) filter (where start_at >= p_since and followup_sent_at is not null),
                     'rebooked', count(*) filter (where start_at >= p_since and rebooked))
                     from mt),
        'by_step', coalesce((select jsonb_agg(jsonb_build_object(
                     'step', step_number, 'sent', n, 'delivered', d, 'opened', o, 'clicked', c,
                     'replied', rp, 'interested', i, 'bounced', b, 'spam', sp) order by step_number)
                   from (select step_number, count(*) n, count(*) filter (where delivered) d,
                                count(*) filter (where opened) o, count(*) filter (where clicked) c,
                                count(*) filter (where replied) rp, count(*) filter (where interested) i,
                                count(*) filter (where bounced) b, count(*) filter (where spam) sp
                           from r group by step_number) s), '[]'::jsonb),
        'by_day', coalesce((select jsonb_agg(jsonb_build_object(
                     'day', days.day,
                     'sent', (select count(*) from r where r.sent_at::date = days.day),
                     'bounced', (select count(*) from r where r.sent_at::date = days.day and r.bounced),
                     'replied', (select count(*) from replies x where x.received_at::date = days.day),
                     'interested', (select count(*) from replies x where x.received_at::date = days.day
                                                                    and x.category = 'interested'))
                     order by days.day) from days), '[]'::jsonb),
        'lead_statuses', coalesce((select jsonb_object_agg(status, n)
                     from (select status, count(*) n from leads group by status) s), '{}'::jsonb)
    );
$$;

do $$
declare
    f text;
begin
    foreach f in array array[
        'cold_email.campaign_set_insights(uuid, jsonb, text, text)',
        'cold_email.company_research_get(text, interval)',
        'cold_email.company_research_save(text, text, text, jsonb, jsonb, text)',
        'cold_email.set_lead_research(uuid, jsonb)',
        'cold_email.lead_research(uuid)',
        'cold_email.set_meeting_outcome(uuid, text, text)',
        'cold_email.meetings_noshow_due(interval)',
        'cold_email.mark_noshow_followup(uuid, boolean)',
        'cold_email.meetings_overview(int)',
        'cold_email.cold_overview(timestamptz, uuid)'
    ] loop
        execute format('revoke all on function %s from public', f);
        if exists (select 1 from pg_roles where rolname = 'anon') then
            execute format('revoke all on function %s from anon', f);
        end if;
        if exists (select 1 from pg_roles where rolname = 'authenticated') then
            execute format('revoke all on function %s from authenticated', f);
        end if;
        if exists (select 1 from pg_roles where rolname = 'service_role') then
            execute format('grant execute on function %s to service_role', f);
        end if;
    end loop;
end $$;

commit;

notify pgrst, 'reload schema';

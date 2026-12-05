-- Campaigns, part 2: resources, own send days, several campaigns per lead
--
--   campaigns        3 NEW columns:
--                      resources    campaign-only material: [{id, title, url, kind, summary}]
--                      library_ids  picked items of the shared resource library
--                                   (the Email Nurture library, settings key nurture_resources)
--                      step_gaps    the campaign's own send days, e.g. [0, 2, 5, 9];
--                                   null = the default from Settings
--   campaign_leads   a lead may now be in several campaigns: the primary key
--                    becomes (lead_id, campaign_id). No row is changed.
--
--   campaign_save        3 extra parameters (with defaults, so older callers still work)
--   campaign_audience    p_campaign_id / p_include_enrolled: leads already in a
--                        cold sequence may join another campaign
--   campaign_enroll      a lead already in a sequence joins the campaign
--                        (outcome added_to_campaign); its written emails stay
--   campaigns_for_lead   NEW: all of a lead's campaigns, first joined first
--   campaign_for_lead    the first joined (was: the only one)
--   _campaign_holds      emails wait only when none of the lead's campaigns runs
--   campaign_set_status  ending a campaign stops a lead's sequence only when
--                        the lead is in no other open campaign
--
-- Changes no existing data. Safe to run more than once. Run after 0017.

begin;

alter table cold_email.campaigns add column if not exists resources   jsonb not null default '[]'::jsonb;
alter table cold_email.campaigns add column if not exists library_ids jsonb not null default '[]'::jsonb;
alter table cold_email.campaigns add column if not exists step_gaps   jsonb;

-- One row per (lead, campaign) instead of one per lead.
do $$
begin
    if exists (select 1 from pg_constraint
                where conname = 'campaign_leads_pkey'
                  and conrelid = 'cold_email.campaign_leads'::regclass
                  and array_length(conkey, 1) = 1) then
        alter table cold_email.campaign_leads drop constraint campaign_leads_pkey;
        alter table cold_email.campaign_leads add constraint campaign_leads_pkey primary key (lead_id, campaign_id);
    end if;
end $$;
create index if not exists campaign_leads_lead_idx on cold_email.campaign_leads (lead_id, added_at);

-- Enrollment statuses a lead can join another campaign in (still being
-- written, sent, replied to, snoozed or booked). Bounced, unsubscribed and
-- stopped leads cannot.
create or replace function cold_email._campaign_joinable(p_status text)
returns boolean
language sql immutable set search_path = ''
as $$
    select p_status in ('ready_for_outreach','processing','sequence_ready','sending','sent',
                        'replied','snoozed','meeting_booked','manual_review','failed');
$$;

drop function if exists cold_email.campaign_save(uuid, text, jsonb, jsonb, boolean, text);
create or replace function cold_email.campaign_save(
    p_id uuid, p_name text, p_audience jsonb, p_playbook jsonb, p_auto_add boolean, p_user text,
    p_resources jsonb default '[]'::jsonb, p_library_ids jsonb default '[]'::jsonb,
    p_step_gaps jsonb default null
)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
    v_id uuid;
    v_gaps jsonb := case when jsonb_typeof(p_step_gaps) = 'array' and jsonb_array_length(p_step_gaps) > 0
                         then p_step_gaps end;
begin
    if p_id is null then
        insert into cold_email.campaigns (name, audience, playbook, auto_add, created_by,
                                          resources, library_ids, step_gaps)
        values (trim(p_name), coalesce(p_audience, '{}'), coalesce(p_playbook, '{}'),
                coalesce(p_auto_add, false), left(p_user, 200),
                coalesce(p_resources, '[]'), coalesce(p_library_ids, '[]'), v_gaps)
        returning id into v_id;
    else
        update cold_email.campaigns
           set name = trim(p_name), audience = coalesce(p_audience, '{}'),
               playbook = coalesce(p_playbook, '{}'), auto_add = coalesce(p_auto_add, false),
               resources = coalesce(p_resources, '[]'), library_ids = coalesce(p_library_ids, '[]'),
               step_gaps = v_gaps, updated_at = now()
         where id = p_id and status <> 'ended'
        returning id into v_id;
    end if;
    return v_id;
end;
$$;

-- p_campaign_id null: as in 0017 (leads in no cold sequence yet).
-- p_campaign_id given: leads not in that campaign. With p_include_enrolled,
-- leads already in a cold sequence that can still join (see
-- _campaign_joinable) are listed too, with in_sequence = true.
drop function if exists cold_email.campaign_audience(jsonb, text[], int, int);
create or replace function cold_email.campaign_audience(
    p_audience jsonb, p_contactable text[], p_limit int default 50, p_offset int default 0,
    p_campaign_id uuid default null, p_include_enrolled boolean default false
)
returns table (id uuid, lead_ref text, first_name text, last_name text, email text, job_title text,
               company text, industry text, country text, source text, tier text,
               in_sequence boolean, campaigns text[], total bigint)
language sql stable security definer set search_path = ''
as $$
    with f as (
        select coalesce(array(select jsonb_array_elements_text(p_audience->'titles')), '{}')     as titles,
               coalesce(array(select jsonb_array_elements_text(p_audience->'industries')), '{}') as industries,
               coalesce(array(select jsonb_array_elements_text(p_audience->'countries')), '{}')  as countries,
               coalesce(array(select jsonb_array_elements_text(p_audience->'sources')), '{}')    as sources,
               coalesce(array(select initcap(lower(t)) from jsonb_array_elements_text(p_audience->'tiers') t), '{}') as tiers
    ), leads as (
        select l.id, l.lead_id as lead_ref, coalesce(l.first_name, lp.first_name) as first_name,
               coalesce(l.last_name, lp.last_name) as last_name,
               lower(trim(coalesce(nullif(trim(l.email), ''), lp.email))) as email,
               p.title as job_title, coalesce(lp.company, cp.name, p.company_name) as company,
               coalesce(p.industry, cp.industry) as industry, p.country, l.source,
               initcap(lower(coalesce(ls.tier, l.lead_score))) as tier, l.created_at,
               coalesce(l.status, 'New') as lead_status
          from public.leads l
          left join public.lead_profiles lp    on lp.lead_id = l.lead_id
          left join public.company_profiles cp on cp.id = lp.company_profile_id
          left join public.lead_scores ls      on ls.lead_id = l.lead_id
          left join lateral (select pr.title, pr.company_name, pr.industry, pr.country
                               from public.prospects pr where pr.lead_id = l.lead_id
                              order by pr.updated_at desc nulls last limit 1) p on true
    ), matched as (
        select d.*, en.status as enrollment_status
          from leads d
          cross join f
          left join cold_email.enrollments en on en.lead_id = d.id
         where coalesce(d.email, '') <> ''
           and d.lead_status = any(p_contactable)
           and (cardinality(f.titles) = 0
                or exists (select 1 from unnest(f.titles) t where d.job_title ilike '%' || t || '%'))
           and (cardinality(f.industries) = 0
                or exists (select 1 from unnest(f.industries) t where d.industry ilike '%' || t || '%'))
           and (cardinality(f.countries) = 0
                or exists (select 1 from unnest(f.countries) t where d.country ilike '%' || t || '%'))
           and (cardinality(f.sources) = 0 or d.source = any(f.sources))
           and (cardinality(f.tiers) = 0 or d.tier = any(f.tiers))
    )
    select m.id, m.lead_ref, m.first_name, m.last_name, m.email, m.job_title, m.company, m.industry,
           m.country, m.source, m.tier,
           m.enrollment_status is not null,
           coalesce(array(select c.name from cold_email.campaign_leads cl
                            join cold_email.campaigns c on c.id = cl.campaign_id
                           where cl.lead_id = m.id order by cl.added_at), '{}'),
           count(*) over ()
      from matched m
     where (p_campaign_id is null or not exists (select 1 from cold_email.campaign_leads cl
                                                  where cl.lead_id = m.id and cl.campaign_id = p_campaign_id))
       and (case
              when m.enrollment_status is not null then
                   coalesce(p_include_enrolled, false) and p_campaign_id is not null
                   and cold_email._campaign_joinable(m.enrollment_status)
              else not exists (select 1 from cold_email.enrollments e where lower(e.email) = m.email)
            end)
     order by m.created_at desc nulls last, m.id
     limit least(greatest(p_limit, 1), 500) offset greatest(p_offset, 0);
$$;

-- Same outcomes as 0017, plus: added_to_campaign (already in a cold
-- sequence; joins this campaign too, its written emails stay),
-- already_in_campaign, email_already_enrolled (the address is enrolled under
-- another lead) and not_active (<status>) (bounced, unsubscribed, stopped).
create or replace function cold_email.campaign_enroll(
    p_campaign_id uuid, p_ref text, p_contactable text[], p_skip_nurture boolean
)
returns table (outcome text, lead_id uuid)
language plpgsql security definer set search_path = ''
as $$
#variable_conflict use_column
declare
    v record;
    v_status text;
begin
    perform 1 from cold_email.campaigns c where c.id = p_campaign_id and c.status <> 'ended';
    if not found then
        outcome := 'campaign_not_open';
        return next;
        return;
    end if;
    select * into v from cold_email.enroll_lead(p_ref, p_contactable, p_skip_nurture, null, null, 'campaign', null);
    outcome := v.outcome;
    lead_id := v.lead_id;
    if v.outcome = 'enrolled' then
        insert into cold_email.campaign_leads (lead_id, campaign_id) values (v.lead_id, p_campaign_id)
        on conflict do nothing;
    elsif v.outcome = 'already_enrolled' then
        select e.status into v_status from cold_email.enrollments e where e.lead_id = v.lead_id;
        if not found then
            outcome := 'email_already_enrolled';
        elsif exists (select 1 from cold_email.campaign_leads cl
                       where cl.lead_id = v.lead_id and cl.campaign_id = p_campaign_id) then
            outcome := 'already_in_campaign';
        elsif not cold_email._campaign_joinable(v_status) then
            outcome := 'not_active (' || v_status || ')';
        else
            insert into cold_email.campaign_leads (lead_id, campaign_id) values (v.lead_id, p_campaign_id)
            on conflict do nothing;
            outcome := 'added_to_campaign';
        end if;
    end if;
    return next;
end;
$$;

-- All of a lead's campaigns, first joined first: [{id, name, status,
-- playbook, resources, library_ids, step_gaps, added_at}]. [] for General.
create or replace function cold_email.campaigns_for_lead(p_lead_id uuid)
returns jsonb
language sql stable security definer set search_path = ''
as $$
    select coalesce(jsonb_agg(jsonb_build_object(
               'id', c.id, 'name', c.name, 'status', c.status, 'playbook', c.playbook,
               'resources', c.resources, 'library_ids', c.library_ids, 'step_gaps', c.step_gaps,
               'added_at', cl.added_at)
             order by cl.added_at, c.name), '[]'::jsonb)
      from cold_email.campaign_leads cl
      join cold_email.campaigns c on c.id = cl.campaign_id
     where cl.lead_id = p_lead_id;
$$;

-- The first joined campaign (kept for callers from before 0021).
create or replace function cold_email.campaign_for_lead(p_lead_id uuid)
returns jsonb
language sql stable security definer set search_path = ''
as $$
    select jsonb_build_object('id', c.id, 'name', c.name, 'status', c.status, 'playbook', c.playbook,
                              'resources', c.resources, 'library_ids', c.library_ids,
                              'step_gaps', c.step_gaps)
      from cold_email.campaign_leads cl
      join cold_email.campaigns c on c.id = cl.campaign_id
     where cl.lead_id = p_lead_id
     order by cl.added_at, c.name
     limit 1;
$$;

-- A lead's emails wait while none of its campaigns is running and at least
-- one is not started or paused. (All ended: not held; the sender then stops
-- the sequence.) General leads are never held.
create or replace function cold_email._campaign_holds(p_lead_id uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
    select exists (select 1 from cold_email.campaign_leads cl
                     join cold_email.campaigns c on c.id = cl.campaign_id
                    where cl.lead_id = p_lead_id and c.status in ('draft','paused'))
       and not exists (select 1 from cold_email.campaign_leads cl
                         join cold_email.campaigns c on c.id = cl.campaign_id
                        where cl.lead_id = p_lead_id and c.status = 'active');
$$;

-- As in 0017, except that ending a campaign stops a lead's sequence only
-- when the lead is in no other campaign that is still open.
create or replace function cold_email.campaign_set_status(p_id uuid, p_status text)
returns int
language plpgsql security definer set search_path = ''
as $$
declare
    v_old text;
    v_name text;
    v_stopped int := 0;
    r record;
begin
    select status, name into v_old, v_name from cold_email.campaigns where id = p_id for update;
    if not found or v_old = 'ended' or p_status not in ('active','paused','ended')
       or (p_status = 'paused' and v_old <> 'active') then
        return -1;
    end if;
    update cold_email.campaigns
       set status = p_status, updated_at = now(),
           started_at = case when p_status = 'active' then coalesce(started_at, now()) else started_at end,
           ended_at = case when p_status = 'ended' then now() else ended_at end
     where id = p_id;
    if p_status = 'active' then
        update cold_email.emails m
           set due_at = m.due_at + s.shift
          from (select x.lead_id, now() - min(x.due_at) as shift
                  from cold_email.emails x
                  join cold_email.campaign_leads cl on cl.lead_id = x.lead_id and cl.campaign_id = p_id
                 where x.status = 'pending'
                 group by x.lead_id
                having min(x.due_at) < now()) s
         where m.lead_id = s.lead_id and m.status = 'pending';
    end if;
    if p_status = 'ended' then
        for r in select cl.lead_id from cold_email.campaign_leads cl
                  where cl.campaign_id = p_id
                    and not exists (select 1 from cold_email.campaign_leads o
                                      join cold_email.campaigns oc on oc.id = o.campaign_id
                                     where o.lead_id = cl.lead_id and o.campaign_id <> p_id
                                       and oc.status <> 'ended') loop
            if cold_email.remove_from_sequence(r.lead_id, 'campaign "' || v_name || '" ended') = 'removed' then
                v_stopped := v_stopped + 1;
            end if;
        end loop;
    end if;
    return v_stopped;
end;
$$;

do $$
declare
    f text;
begin
    foreach f in array array[
        'cold_email._campaign_joinable(text)',
        'cold_email.campaign_save(uuid, text, jsonb, jsonb, boolean, text, jsonb, jsonb, jsonb)',
        'cold_email.campaign_audience(jsonb, text[], int, int, uuid, boolean)',
        'cold_email.campaign_enroll(uuid, text, text[], boolean)',
        'cold_email.campaigns_for_lead(uuid)',
        'cold_email.campaign_for_lead(uuid)',
        'cold_email._campaign_holds(uuid)',
        'cold_email.campaign_set_status(uuid, text)'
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

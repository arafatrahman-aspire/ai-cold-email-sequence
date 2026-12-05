-- Deliverability: statistics, campaign health, and emails held for a person
--
--   emails      3 NEW columns: held_reason / held_at (a held email is not sent
--               until a person releases it) and reviewed_by / reviewed_at
--   campaigns   2 NEW columns: paused_reason, auto_paused_at (paused by the
--               deliverability check)
--
--   deliverability_report  sent / delivered / opened / clicked / bounced /
--                          invalid / spam / unsubscribed / replied /
--                          interested, in total, per campaign, per email of
--                          the sequence (step) and per persona
--   link_clicks            which links were clicked, how often, by whom
--   delivery_problems      bounces, invalid addresses, blocks, spam
--                          complaints, unsubscribes and send errors, newest first
--   review_queue           held, failed or upcoming cold emails with their lead
--   release_email / hold_email
--   campaign_auto_pause    pause a campaign and hold its unsent emails
--   campaign_set_status    as in 0021; starting clears the pause reason
--   claim_due_steps / claim_next_emails  as in 0017, plus: held emails are not
--                          sent, nor the steps after them (marked -- NEW)
--
-- Changes no existing data. Safe to run more than once. Run after 0021.

begin;

alter table cold_email.emails    add column if not exists held_reason text;
alter table cold_email.emails    add column if not exists held_at     timestamptz;
alter table cold_email.emails    add column if not exists reviewed_by text;
alter table cold_email.emails    add column if not exists reviewed_at timestamptz;
alter table cold_email.campaigns add column if not exists paused_reason  text;
alter table cold_email.campaigns add column if not exists auto_paused_at timestamptz;

create index if not exists emails_held_idx on cold_email.emails (lead_id) where held_reason is not null;
create index if not exists emails_sent_at_idx on cold_email.emails (sent_at) where status = 'sent';
create index if not exists email_events_at_idx on cold_email.email_events (at);

-- An email waits while it, or an earlier email of the same sequence, is held.
create or replace function cold_email._held(p_lead_id uuid, p_version int, p_step int)
returns boolean
language sql stable security definer set search_path = ''
as $$
    select exists (select 1 from cold_email.emails h
                    where h.lead_id = p_lead_id and h.version = p_version
                      and h.step_number <= p_step and h.status = 'pending'
                      and h.held_reason is not null);
$$;

create or replace function cold_email.claim_due_steps(p_limit int)
returns table (id uuid, lead_id uuid, step_number int,
               subject text, body text, attempts int)
language sql security definer set search_path = ''
as $$
    with claimed as (
        select m.id
          from cold_email.emails m
          join cold_email.enrollments e on e.lead_id = m.lead_id
         where m.status = 'pending'
           and m.due_at <= now()
           and e.status in ('sequence_ready','sending')
           and not cold_email.is_suppressed(e.email)
           and not cold_email._campaign_holds(m.lead_id)
           and not cold_email._held(m.lead_id, m.version, m.step_number)   -- NEW
         order by m.due_at
         limit p_limit
         for update of m skip locked
    )
    update cold_email.emails em
       set status = 'sending', locked_at = now(), attempts = em.attempts + 1
      from claimed c
     where em.id = c.id
    returning em.id, em.lead_id, em.step_number, em.subject, em.body, em.attempts;
$$;

create or replace function cold_email.claim_next_emails(
    p_lead_id       uuid default null,
    p_limit         int  default 25,
    p_min_gap_hours int  default 24
)
returns table (id uuid, lead_id uuid, step_number int,
               subject text, body text, attempts int)
language sql security definer set search_path = ''
as $$
    with next_per_lead as (
        select distinct on (m.lead_id) m.id
          from cold_email.emails m
          join cold_email.enrollments e on e.lead_id = m.lead_id
         where m.status = 'pending'
           and e.status in ('sequence_ready','sending')
           and (p_lead_id is null or m.lead_id = p_lead_id)
           and not cold_email.is_suppressed(e.email)
           and not cold_email._campaign_holds(m.lead_id)
           and not cold_email._held(m.lead_id, m.version, m.step_number)   -- NEW
           and not exists (
                 select 1 from cold_email.emails s
                  where s.lead_id = m.lead_id
                    and (s.status = 'sending'
                         or s.sent_at > now() - make_interval(hours => p_min_gap_hours)))
         order by m.lead_id, m.step_number
    ), claimed as (
        select m.id
          from cold_email.emails m
          join next_per_lead n on n.id = m.id
         where m.status = 'pending'
         order by m.due_at
         limit least(greatest(p_limit, 1), 100)
         for update of m skip locked
    )
    update cold_email.emails em
       set status = 'sending', locked_at = now(), attempts = em.attempts + 1
      from claimed c
     where em.id = c.id
    returning em.id, em.lead_id, em.step_number, em.subject, em.body, em.attempts;
$$;

-- ---------------------------------------------------------------------------
-- Statistics. Cold emails sent since p_since, each with what happened to it
-- (Brevo events matched by Message-ID; a bounce read from the mailbox counts
-- against the lead's last email before it; a reply counts for the last email
-- the lead got before replying).
-- ---------------------------------------------------------------------------
create or replace function cold_email._delivery_rows(p_since timestamptz)
returns table (email_id uuid, lead_id uuid, step_number int, persona text, sent_at timestamptz,
               campaign_ids uuid[], delivered boolean, opened boolean, clicked boolean,
               bounced boolean, invalid boolean, soft_bounce boolean, spam boolean,
               unsubscribed boolean, replied boolean, interested boolean)
language sql stable security definer set search_path = ''
as $$
    with sent as (
        select m.id, m.lead_id, m.step_number, m.message_id, m.sent_at, en.persona
          from cold_email.emails m
          join cold_email.enrollments en on en.lead_id = m.lead_id
         where m.status = 'sent' and m.sent_at >= p_since
    ), ev as (
        select x.message_id,
               bool_or(x.event = 'delivered') as delivered,
               bool_or(x.event = 'opened') as opened,
               bool_or(x.event = 'clicked') as clicked,
               bool_or(x.event in ('hard_bounce','blocked','invalid')) as bounced,
               bool_or(x.event = 'invalid') as invalid,
               bool_or(x.event = 'soft_bounce') as soft_bounce,
               bool_or(x.event = 'spam') as spam,
               bool_or(x.event = 'unsubscribed') as unsubscribed
          from cold_email.email_events x
         where x.source = 'cold' and x.at >= p_since - interval '1 day'
         group by x.message_id
    ), mailbox_bounce as (
        select distinct (select s.id from sent s
                          where s.lead_id = b.lead_id and s.sent_at <= b.received_at
                          order by s.sent_at desc limit 1) as email_id
          from cold_email.inbox_events b
         where b.event_type = 'bounce' and b.lead_id is not null and b.received_at >= p_since
    ), replied as (
        select (select s.id from sent s
                 where s.lead_id = r.lead_id and s.sent_at <= r.received_at
                 order by s.sent_at desc limit 1) as email_id,
               bool_or(coalesce(r.human_category, r.category) = 'interested') as interested
          from cold_email.inbox_events r
         where r.event_type = 'reply' and r.lead_id is not null and r.received_at >= p_since
         group by 1
    )
    select s.id, s.lead_id, s.step_number, coalesce(s.persona, 'unknown'), s.sent_at,
           coalesce(array(select cl.campaign_id from cold_email.campaign_leads cl
                           where cl.lead_id = s.lead_id), '{}'),
           coalesce(ev.delivered, false), coalesce(ev.opened, false), coalesce(ev.clicked, false),
           coalesce(ev.bounced, false) or exists (select 1 from mailbox_bounce mb where mb.email_id = s.id),
           coalesce(ev.invalid, false), coalesce(ev.soft_bounce, false),
           coalesce(ev.spam, false), coalesce(ev.unsubscribed, false),
           rp.email_id is not null, coalesce(rp.interested, false)
      from sent s
      left join ev on ev.message_id = s.message_id
      left join replied rp on rp.email_id = s.id;
$$;

create or replace function cold_email.deliverability_report(p_since timestamptz)
returns jsonb
language sql stable security definer set search_path = ''
as $$
    with r as (
        select * from cold_email._delivery_rows(p_since)
    ), per_campaign as (
        select c.campaign_id, r.*
          from r
          cross join lateral unnest(case when cardinality(r.campaign_ids) = 0
                                         then array[null::uuid] else r.campaign_ids end) as c(campaign_id)
    ), failed as (
        -- Open problems whatever their age: until a person releases them
        -- (or the lead's sequence is rewritten or removed).
        select cl.campaign_id, m.step_number, m.id
          from cold_email.emails m
          join cold_email.enrollments en on en.lead_id = m.lead_id and en.sequence_version = m.version
          left join cold_email.campaign_leads cl on cl.lead_id = m.lead_id
         where m.status = 'failed'
    ), held as (
        select cl.campaign_id, m.id
          from cold_email.emails m
          left join cold_email.campaign_leads cl on cl.lead_id = m.lead_id
         where m.status = 'pending' and m.held_reason is not null
    )
    select jsonb_build_object(
        'since', p_since,
        'totals', (select jsonb_build_object(
                     'sent', count(*), 'delivered', count(*) filter (where delivered),
                     'opened', count(*) filter (where opened), 'clicked', count(*) filter (where clicked),
                     'bounced', count(*) filter (where bounced), 'invalid', count(*) filter (where invalid),
                     'soft_bounce', count(*) filter (where soft_bounce), 'spam', count(*) filter (where spam),
                     'unsubscribed', count(*) filter (where unsubscribed),
                     'replied', count(*) filter (where replied), 'interested', count(*) filter (where interested),
                     'failed', (select count(distinct id) from failed),
                     'held', (select count(distinct id) from held))
                     from r),
        'by_campaign', coalesce((select jsonb_agg(x order by x->>'name') from (
                select jsonb_build_object(
                     'campaign_id', k.campaign_id,
                     'name', coalesce(c.name, 'General'),
                     'status', coalesce(c.status, 'active'),
                     'paused_reason', c.paused_reason,
                     'sent', count(p.email_id), 'delivered', count(*) filter (where p.delivered),
                     'opened', count(*) filter (where p.opened), 'clicked', count(*) filter (where p.clicked),
                     'bounced', count(*) filter (where p.bounced), 'invalid', count(*) filter (where p.invalid),
                     'soft_bounce', count(*) filter (where p.soft_bounce), 'spam', count(*) filter (where p.spam),
                     'unsubscribed', count(*) filter (where p.unsubscribed),
                     'replied', count(*) filter (where p.replied), 'interested', count(*) filter (where p.interested),
                     'failed', (select count(*) from failed f where f.campaign_id is not distinct from k.campaign_id),
                     'held', (select count(*) from held h where h.campaign_id is not distinct from k.campaign_id),
                     'meetings', (select count(*) from cold_email.meetings mt
                                   where mt.status <> 'cancelled' and mt.created_at >= p_since
                                     and (case when k.campaign_id is null
                                               then not exists (select 1 from cold_email.campaign_leads cl
                                                                 where cl.lead_id = mt.lead_id)
                                               else exists (select 1 from cold_email.campaign_leads cl
                                                             where cl.lead_id = mt.lead_id
                                                               and cl.campaign_id = k.campaign_id) end))
                ) as x
                  from (select distinct campaign_id from per_campaign
                        union select id from cold_email.campaigns where status <> 'ended') k
                  left join cold_email.campaigns c on c.id = k.campaign_id
                  left join per_campaign p on p.campaign_id is not distinct from k.campaign_id
                 group by k.campaign_id, c.name, c.status, c.paused_reason) s), '[]'::jsonb),
        'by_step', coalesce((select jsonb_agg(jsonb_build_object(
                     'step', step_number, 'sent', n, 'delivered', d, 'opened', o, 'clicked', cl,
                     'bounced', b, 'spam', sp, 'replied', rp, 'interested', i) order by step_number)
                   from (select step_number, count(*) n, count(*) filter (where delivered) d,
                                count(*) filter (where opened) o, count(*) filter (where clicked) cl,
                                count(*) filter (where bounced) b, count(*) filter (where spam) sp,
                                count(*) filter (where replied) rp, count(*) filter (where interested) i
                           from r group by step_number) s), '[]'::jsonb),
        'by_persona', coalesce((select jsonb_agg(jsonb_build_object(
                     'persona', persona, 'sent', n, 'bounced', b, 'spam', sp, 'replied', rp,
                     'interested', i) order by persona)
                   from (select persona, count(*) n, count(*) filter (where bounced) b,
                                count(*) filter (where spam) sp, count(*) filter (where replied) rp,
                                count(*) filter (where interested) i
                           from r group by persona) s), '[]'::jsonb)
    );
$$;

-- Clicked links, most clicked first. Campaign names are those of the leads
-- who clicked (General when none).
create or replace function cold_email.link_clicks(p_since timestamptz, p_limit int default 100)
returns table (link text, clicks bigint, leads bigint, emails bigint, sources text[],
               campaigns text[], last_at timestamptz)
language sql stable security definer set search_path = ''
as $$
    select x.link, count(*), count(distinct x.lead_id), count(distinct x.message_id),
           array_agg(distinct x.source),
           coalesce(array(select distinct coalesce(c.name, 'General')
                            from cold_email.email_events y
                            left join cold_email.campaign_leads cl on cl.lead_id = y.lead_id
                            left join cold_email.campaigns c on c.id = cl.campaign_id
                           where y.event = 'clicked' and y.link = x.link and y.at >= p_since), '{}'),
           max(x.at)
      from cold_email.email_events x
     where x.event = 'clicked' and x.link is not null and x.at >= p_since
     group by x.link
     order by count(*) desc, max(x.at) desc
     limit least(greatest(p_limit, 1), 500);
$$;

-- Everything that went wrong with an email, newest first. p_kinds filters:
-- bounced, invalid, blocked, soft_bounce, spam, unsubscribed, send_failed,
-- mailbox_bounce (null = all).
create or replace function cold_email.delivery_problems(
    p_since timestamptz, p_kinds text[] default null, p_limit int default 200
)
returns table (kind text, at timestamptz, email text, reason text, source text, lead_id uuid,
               lead_name text, campaigns text[], step_number int, subject text, email_id uuid)
language sql stable security definer set search_path = ''
as $$
    with p as (
        select case x.event when 'hard_bounce' then 'bounced' else x.event end as kind,
               x.at, x.email, x.reason, x.source, x.lead_id, m.step_number, m.subject, m.id as email_id
          from cold_email.email_events x
          left join cold_email.emails m on m.message_id = x.message_id
         where x.at >= p_since
           and x.event in ('hard_bounce','invalid','blocked','soft_bounce','spam','unsubscribed')
        union all
        select 'send_failed', coalesce(m.locked_at, m.due_at), m.to_email, m.last_error, 'cold',
               m.lead_id, m.step_number, m.subject, m.id
          from cold_email.emails m
          join cold_email.enrollments en on en.lead_id = m.lead_id and en.sequence_version = m.version
         where m.status = 'failed'
        union all
        select 'mailbox_bounce', b.received_at, b.from_email, left(b.snippet, 300), 'cold',
               b.lead_id, null, b.subject, null
          from cold_email.inbox_events b
         where b.event_type = 'bounce' and b.received_at >= p_since
    )
    select p.kind, p.at, coalesce(p.email, en.email), p.reason, p.source, p.lead_id,
           nullif(trim(concat_ws(' ', l.first_name, l.last_name)), ''),
           coalesce(array(select c.name from cold_email.campaign_leads cl
                            join cold_email.campaigns c on c.id = cl.campaign_id
                           where cl.lead_id = p.lead_id order by cl.added_at), '{}'),
           p.step_number, p.subject, p.email_id
      from p
      left join cold_email.enrollments en on en.lead_id = p.lead_id
      left join public.leads l on l.id = p.lead_id
     where p_kinds is null or p.kind = any(p_kinds)
     order by p.at desc
     limit least(greatest(p_limit, 1), 1000);
$$;

-- ---------------------------------------------------------------------------
-- A person reviews emails: held ones (deliverability), failed ones (could not
-- be sent), or any upcoming one.
-- p_kind: held | failed | upcoming
-- ---------------------------------------------------------------------------
create or replace function cold_email.review_queue(
    p_kind text, p_campaign_id uuid default null, p_search text default null,
    p_limit int default 50, p_offset int default 0
)
returns table (id uuid, lead_id uuid, step_number int, steps int, subject text, body text,
               due_at timestamptz, status text, held_reason text, held_at timestamptz,
               last_error text, attempts int, reviewed_by text, reviewed_at timestamptz,
               lead_name text, email text, company text, job_title text, persona text,
               timezone text, campaigns text[], last_problem text, total bigint)
language sql stable security definer set search_path = ''
as $$
    select m.id, m.lead_id, m.step_number,
           (select count(*)::int from cold_email.emails a where a.lead_id = m.lead_id and a.version = m.version),
           m.subject, m.body, m.due_at, m.status, m.held_reason, m.held_at, m.last_error, m.attempts,
           m.reviewed_by, m.reviewed_at,
           nullif(trim(concat_ws(' ', l.first_name, l.last_name)), ''), e.email,
           coalesce(e.company, lp.company), e.job_title, e.persona, e.timezone,
           coalesce(array(select c.name from cold_email.campaign_leads cl
                            join cold_email.campaigns c on c.id = cl.campaign_id
                           where cl.lead_id = m.lead_id order by cl.added_at), '{}'),
           (select x.event || coalesce(': ' || x.reason, '') from cold_email.email_events x
             where x.lead_id = m.lead_id and x.event in ('hard_bounce','invalid','blocked','soft_bounce','spam')
             order by x.at desc limit 1),
           count(*) over ()
      from cold_email.emails m
      join cold_email.enrollments e on e.lead_id = m.lead_id and e.sequence_version = m.version
      left join public.leads l on l.id = m.lead_id
      left join public.lead_profiles lp on lp.lead_id = l.lead_id
     where case p_kind
             when 'held' then m.status = 'pending' and m.held_reason is not null
             when 'failed' then m.status = 'failed'
             else m.status = 'pending' and m.held_reason is null
                  and e.status in ('sequence_ready','sending')
           end
       and (p_campaign_id is null or exists (select 1 from cold_email.campaign_leads cl
                                              where cl.lead_id = m.lead_id and cl.campaign_id = p_campaign_id))
       and (coalesce(p_search, '') = ''
            or e.email ilike '%' || p_search || '%'
            or concat_ws(' ', l.first_name, l.last_name) ilike '%' || p_search || '%'
            or coalesce(e.company, lp.company, '') ilike '%' || p_search || '%'
            or m.subject ilike '%' || p_search || '%')
     order by case when p_kind = 'upcoming' then m.due_at end asc,
              coalesce(m.held_at, m.due_at) desc, m.step_number
     limit least(greatest(p_limit, 1), 200) offset greatest(p_offset, 0);
$$;

-- Approve a held or failed email (optionally with new text): it is sent at
-- its time again (a failed one gets fresh attempts). False if it is no
-- longer held, failed or pending.
create or replace function cold_email.release_email(
    p_id uuid, p_subject text, p_body text, p_user text
)
returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
    update cold_email.emails
       set subject = coalesce(nullif(trim(p_subject), ''), subject),
           body = coalesce(nullif(trim(p_body), ''), body),
           held_reason = null, held_at = null,
           status = 'pending',
           attempts = case when status = 'failed' then 0 else attempts end,
           last_error = case when status = 'failed' then null else last_error end,
           due_at = greatest(due_at, now()),
           reviewed_by = left(p_user, 200), reviewed_at = now()
     where id = p_id and status in ('pending','failed');
    return found;
end;
$$;

create or replace function cold_email.hold_email(p_id uuid, p_reason text, p_user text)
returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
    update cold_email.emails
       set held_reason = left(coalesce(nullif(trim(p_reason), ''), 'held by ' || coalesce(p_user, 'someone')), 500),
           held_at = now()
     where id = p_id and status = 'pending' and held_reason is null;
    return found;
end;
$$;

-- Pause a running campaign because of its deliverability, and hold the
-- unsent emails of its leads for a person to review. Returns how many emails
-- were held, or -1 when the campaign is not running.
create or replace function cold_email.campaign_auto_pause(p_id uuid, p_reason text)
returns int
language plpgsql security definer set search_path = ''
as $$
declare
    v_held int;
begin
    update cold_email.campaigns
       set status = 'paused', paused_reason = left(p_reason, 500), auto_paused_at = now(), updated_at = now()
     where id = p_id and status = 'active';
    if not found then
        return -1;
    end if;
    update cold_email.emails m
       set held_reason = left('campaign paused: ' || p_reason, 500), held_at = now()
     where m.status = 'pending' and m.held_reason is null
       and exists (select 1 from cold_email.campaign_leads cl
                    where cl.lead_id = m.lead_id and cl.campaign_id = p_id);
    get diagnostics v_held = row_count;
    return v_held;
end;
$$;

-- As in 0021; starting (or resuming) also clears the pause reason. Held
-- emails stay held until a person releases them.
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
           ended_at = case when p_status = 'ended' then now() else ended_at end,
           paused_reason = case when p_status = 'active' then null else paused_reason end,
           auto_paused_at = case when p_status = 'active' then null else auto_paused_at end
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
        'cold_email._held(uuid, int, int)',
        'cold_email.claim_due_steps(int)',
        'cold_email.claim_next_emails(uuid, int, int)',
        'cold_email._delivery_rows(timestamptz)',
        'cold_email.deliverability_report(timestamptz)',
        'cold_email.link_clicks(timestamptz, int)',
        'cold_email.delivery_problems(timestamptz, text[], int)',
        'cold_email.review_queue(text, uuid, text, int, int)',
        'cold_email.release_email(uuid, text, text, text)',
        'cold_email.hold_email(uuid, text, text)',
        'cold_email.campaign_auto_pause(uuid, text)',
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

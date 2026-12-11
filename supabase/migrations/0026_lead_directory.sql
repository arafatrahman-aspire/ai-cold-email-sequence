-- One Leads page for everything: the lead directory and a richer lead page.
--
--   lead_directory          every shared lead with its whole state in one row
--                           (cold sequence, Email Nurture, replies, meetings,
--                           opens and clicks, campaigns), a single "stage",
--                           search, filters, sorting, and each stage's size
--   lead_directory_options  the values the filters offer (sources, countries,
--                           industries, campaigns, scores)
--   lead_profile            what the shared tables know about one lead
--                           (prospect / Apollo data, company profile, score),
--                           for the lead page
--
-- Read only: nothing is written anywhere. Replaces the separate lead lists of
-- the cold sequence (0009 browse_leads) and Email Nurture (0012
-- nurture_browse) in the console; those functions stay for scripts.
-- Safe to run more than once. Run after 0025.

begin;

-- Stage, from the most to the least telling:
--   dnc         DNC, suppressed, unsubscribed or bounced
--   handed_off  Email Nurture handed the lead to sales
--   meeting     a meeting was booked
--   replied     wrote back (a real reply, not an auto-reply)
--   nurturing   in Email Nurture now
--   in_sequence in the cold sequence now
--   finished    was in a sequence, nothing is running now
--   new         never contacted
--
-- p_filters (every key optional):
--   stage      ["new","replied",...]      tier    ["Hot","Warm","Cold"]
--   cold       not_enrolled | in_sequence | finished
--   nurture    not_in | in_nurture | finished
--   source, country, industry, persona (ciso|it|hr), campaign_id (uuid)
--   replied    true: wrote back at least once
--   attention  true: something waits for a person (review, failed, a reply
--              that needs a person, an answer to approve)
--   ready      cold | nurture: may be enrolled there now
--   active_days n: something happened in the last n days
-- p_sort: activity (default) | newest | name | score
create or replace function cold_email.lead_directory(
    p_search           text,
    p_filters          jsonb,
    p_sort             text,
    p_limit            int,
    p_offset           int,
    p_contactable      text[],
    p_skip_nurture     boolean,
    p_cooldown_days    int,
    p_blocked_statuses text[],
    p_skip_external    boolean
)
returns jsonb
language sql stable security definer set search_path = ''
as $$
    with f as (
        select coalesce(p_filters, '{}'::jsonb) as j
    ), cold_sent as (
        select m.lead_id, count(*) filter (where m.status = 'sent') as sent,
               max(m.sent_at) as last_sent,
               min(m.due_at) filter (where m.status in ('pending','sending')
                                       and m.version = e.sequence_version) as next_at
          from cold_email.emails m
          join cold_email.enrollments e on e.lead_id = m.lead_id
         group by m.lead_id
    ), nurture_last as (
        select distinct on (n.lead_id) n.lead_id, n.id, n.status, n.persona, n.temperature, n.step,
               n.next_send_at, n.needs_review, n.exit_reason
          from cold_email.nurture_enrollments n
         order by n.lead_id, n.enrolled_at desc
    ), nurture_sent as (
        select n.lead_id, max(m.sent_at) as last_sent
          from cold_email.nurture_messages m
          join cold_email.nurture_enrollments n on n.id = m.enrollment_id
         where m.status = 'sent'
         group by n.lead_id
    ), inbound as (
        select coalesce(ev.lead_id, n.lead_id) as lead_id, ev.event_type, ev.received_at,
               coalesce(ev.human_category, ev.category) as category, ev.triage_status
          from cold_email.inbox_events ev
          left join cold_email.nurture_enrollments n on n.id = ev.nurture_enrollment_id
         where coalesce(ev.lead_id, n.lead_id) is not null
    ), replies as (
        select i.lead_id,
               count(*) filter (where i.event_type = 'reply') as replies,
               max(i.received_at) as last_in,
               (array_agg(i.category order by i.received_at desc)
                    filter (where i.event_type = 'reply' and i.category is not null))[1] as last_category,
               count(*) filter (where i.triage_status in ('needs_human','failed')) as needs_person
          from inbound i
         group by i.lead_id
    ), answers as (
        select d.lead_id, count(*) filter (where d.status = 'pending') as waiting,
               max(coalesce(d.sent_at, d.created_at)) as last_at
          from cold_email.reply_drafts d
         group by d.lead_id
    ), meets as (
        select mt.lead_id, count(*) filter (where mt.status <> 'cancelled') as meetings,
               min(mt.start_at) filter (where mt.status <> 'cancelled' and mt.start_at > now()) as next_meeting,
               max(mt.created_at) as last_at
          from cold_email.meetings mt
         where mt.lead_id is not null
         group by mt.lead_id
    ), engage as (
        select ee.lead_id,
               count(*) filter (where ee.event = 'opened') as opens,
               count(*) filter (where ee.event = 'clicked') as clicks,
               max(ee.at) filter (where ee.event in ('opened','clicked')) as last_at
          from cold_email.email_events ee
         where ee.lead_id is not null
         group by ee.lead_id
    ), camps as (
        select cl.lead_id, array_agg(c.id order by c.name) as ids,
               jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.name) as list
          from cold_email.campaign_leads cl
          join cold_email.campaigns c on c.id = cl.campaign_id
         group by cl.lead_id
    ), base as (
        select l.id, l.lead_id as lead_ref,
               coalesce(l.first_name, lp.first_name) as first_name,
               coalesce(l.last_name, lp.last_name) as last_name,
               lower(trim(coalesce(nullif(trim(l.email), ''), lp.email, ''))) as email,
               coalesce(e.job_title, p.title) as job_title,
               coalesce(e.company, lp.company, cp.name, p.company_name) as company,
               coalesce(p.country, cp.location->>'country') as country,
               coalesce(p.industry, cp.industry) as industry,
               l.source, coalesce(l.status, 'New') as lead_status, l.created_at,
               initcap(lower(coalesce(ls.tier, l.lead_score))) as tier,
               e.status as cold_status, e.persona as cold_persona, e.last_error as cold_note,
               coalesce(cs.sent, 0) as cold_sent, cs.next_at as cold_next_at,
               nl.id as nurture_id, nl.status as nurture_status, nl.persona as nurture_persona,
               nl.temperature, nl.step as nurture_step, nl.next_send_at as nurture_next_at,
               coalesce(nl.needs_review, false) as nurture_review, nl.exit_reason,
               coalesce(r.replies, 0) as replies, r.last_category, coalesce(r.needs_person, 0) as needs_person,
               coalesce(a.waiting, 0) as answers_waiting,
               coalesce(mt.meetings, 0) as meetings, mt.next_meeting,
               coalesce(g.opens, 0) as opens, coalesce(g.clicks, 0) as clicks,
               coalesce(cm.list, '[]'::jsonb) as campaigns, cm.ids as campaign_ids,
               greatest(cs.last_sent, ns.last_sent, r.last_in, a.last_at, mt.last_at, g.last_at) as last_activity,
               cold_email.is_suppressed(lower(trim(coalesce(nullif(trim(l.email), ''), lp.email, '')))) as suppressed,
               exists (select 1 from public.email_nurture_state s
                        where s.lead_id = l.lead_id and s.email_journey_started_at is not null) as in_external_nurture
          from public.leads l
          left join public.lead_profiles lp    on lp.lead_id = l.lead_id
          left join public.company_profiles cp on cp.id = lp.company_profile_id
          left join public.lead_scores ls      on ls.lead_id = l.lead_id
          left join lateral (select pr.title, pr.company_name, pr.country, pr.industry
                               from public.prospects pr
                              where pr.lead_id = l.lead_id
                              order by pr.updated_at desc nulls last limit 1) p on true
          left join cold_email.enrollments e on e.lead_id = l.id
          left join cold_sent cs    on cs.lead_id = l.id
          left join nurture_last nl on nl.lead_id = l.id
          left join nurture_sent ns on ns.lead_id = l.id
          left join replies r       on r.lead_id = l.id
          left join answers a       on a.lead_id = l.id
          left join meets mt        on mt.lead_id = l.id
          left join engage g        on g.lead_id = l.id
          left join camps cm        on cm.lead_id = l.id
    ), staged as (
        select b.*,
               case when b.lead_status = 'DNC' or b.suppressed or b.cold_status in ('unsubscribed','bounced') then 'dnc'
                    when b.nurture_status = 'handed_off' then 'handed_off'
                    when b.meetings > 0 or b.cold_status = 'meeting_booked' then 'meeting'
                    when b.replies > 0 or b.cold_status = 'replied' then 'replied'
                    when b.nurture_status in ('active','paused','held') then 'nurturing'
                    when b.cold_status in ('ready_for_outreach','processing','sequence_ready','sending',
                                           'manual_review','failed','snoozed') then 'in_sequence'
                    when b.cold_status is not null or b.nurture_status is not null then 'finished'
                    else 'new'
               end as stage,
               (b.cold_status in ('manual_review','failed') or b.nurture_review
                or b.needs_person > 0 or b.answers_waiting > 0) as attention,
               -- The same checks enroll_lead makes (0009, 0011), so the button matches the outcome.
               case when b.cold_status is not null then 'already_enrolled'
                    when b.email = '' then 'no_email'
                    when not (b.lead_status = any(coalesce(p_contactable, '{}'))) then 'not_contactable (' || b.lead_status || ')'
                    when p_skip_nurture and b.in_external_nurture then 'in_email_nurture'
                    when b.nurture_status in ('active','paused','held') then 'in_nurture'
                    when b.suppressed then 'suppressed'
                    when exists (select 1 from cold_email.enrollments e2 where lower(e2.email) = b.email)
                        then 'email_already_enrolled'
               end as cold_blocked
          from base b
    ), filtered as (
        -- Every filter except the stage, so the stage counts answer "of these".
        select s.* from staged s, f
         where (nullif(trim(p_search), '') is null
                or concat_ws(' ', s.lead_ref, s.first_name, s.last_name, s.email, s.job_title,
                             s.company, s.country, s.industry, s.source)
                   ilike '%' || trim(p_search) || '%')
           and (f.j->'tier' is null or jsonb_array_length(f.j->'tier') = 0 or f.j->'tier' ? coalesce(s.tier, ''))
           and (nullif(f.j->>'source', '') is null or s.source = f.j->>'source')
           and (nullif(f.j->>'country', '') is null or s.country = f.j->>'country')
           and (nullif(f.j->>'industry', '') is null or s.industry = f.j->>'industry')
           and (nullif(f.j->>'persona', '') is null
                or f.j->>'persona' in (s.cold_persona, s.nurture_persona))
           and (nullif(f.j->>'campaign_id', '') is null
                or (f.j->>'campaign_id')::uuid = any(coalesce(s.campaign_ids, '{}')))
           and (coalesce(f.j->>'cold', '') = ''
                or (f.j->>'cold' = 'not_enrolled' and s.cold_status is null)
                or (f.j->>'cold' = 'in_sequence' and s.cold_status in
                        ('ready_for_outreach','processing','sequence_ready','sending','manual_review','failed','snoozed'))
                or (f.j->>'cold' = 'finished' and s.cold_status in
                        ('sent','replied','meeting_booked','bounced','unsubscribed','stopped')))
           and (coalesce(f.j->>'nurture', '') = ''
                or (f.j->>'nurture' = 'not_in' and s.nurture_status is null)
                or (f.j->>'nurture' = 'in_nurture' and s.nurture_status in ('active','paused','held'))
                or (f.j->>'nurture' = 'finished' and s.nurture_status in ('handed_off','completed','exited')))
           and (coalesce((f.j->>'replied')::boolean, false) = false or s.replies > 0)
           and (coalesce((f.j->>'attention')::boolean, false) = false or s.attention)
           and (nullif(f.j->>'active_days', '') is null
                or s.last_activity > now() - make_interval(days => (f.j->>'active_days')::int))
           and (coalesce(f.j->>'ready', '') = ''
                or (f.j->>'ready' = 'cold' and s.cold_blocked is null)
                or (f.j->>'ready' = 'nurture'
                    and coalesce(s.nurture_status, '') not in ('active','paused','held')
                    and coalesce(s.tier, '') in ('Warm','Cold')
                    and cold_email.nurture_why_not(s.id, p_cooldown_days, p_blocked_statuses, p_skip_external) is null))
    ), viewed as (
        select fl.* from filtered fl, f
         where f.j->'stage' is null or jsonb_array_length(f.j->'stage') = 0 or f.j->'stage' ? fl.stage
    ), ranked as (
        select v.*, row_number() over (order by
             case when p_sort = 'name' then lower(coalesce(v.first_name, '') || ' ' || coalesce(v.last_name, '') || ' ' || v.email) end,
             case when p_sort = 'score' then case v.tier when 'Hot' then 0 when 'Warm' then 1 when 'Cold' then 2 else 3 end end,
             case when p_sort = 'newest' then v.created_at end desc nulls last,
             v.last_activity desc nulls last, v.created_at desc nulls last, v.id) as ord
          from viewed v
    ), page as (
        select r.* from ranked r
         where r.ord >  greatest(coalesce(p_offset, 0), 0)
           and r.ord <= greatest(coalesce(p_offset, 0), 0) + least(greatest(coalesce(p_limit, 50), 1), 200)
    )
    select jsonb_build_object(
        'total', (select count(*) from viewed),
        'stages', (select coalesce(jsonb_object_agg(x.stage, x.n), '{}'::jsonb)
                     from (select stage, count(*) as n from filtered group by stage) x),
        'attention', (select count(*) from filtered where attention),
        'leads', coalesce((
            select jsonb_agg(jsonb_build_object(
                'id', p.id, 'lead_ref', p.lead_ref, 'first_name', p.first_name, 'last_name', p.last_name,
                'email', nullif(p.email, ''), 'job_title', p.job_title, 'company', p.company,
                'country', p.country, 'industry', p.industry, 'source', p.source,
                'lead_status', p.lead_status, 'created_at', p.created_at, 'tier', p.tier,
                'stage', p.stage, 'attention', p.attention, 'last_activity', p.last_activity,
                'cold', case when p.cold_status is null then null else jsonb_build_object(
                    'status', p.cold_status, 'persona', p.cold_persona, 'sent', p.cold_sent,
                    'next_at', p.cold_next_at, 'note', p.cold_note) end,
                'cold_blocked', p.cold_blocked,
                'nurture', case when p.nurture_status is null then null else jsonb_build_object(
                    'id', p.nurture_id, 'status', p.nurture_status, 'persona', p.nurture_persona,
                    'temperature', p.temperature, 'step', p.nurture_step, 'next_at', p.nurture_next_at,
                    'needs_review', p.nurture_review, 'exit_reason', p.exit_reason) end,
                -- Why the lead may not join nurture now (null: it may). Only for this page's rows.
                'nurture_blocked', case
                    when p.nurture_status in ('active','paused','held') then 'in_nurture'
                    when coalesce(p.tier, '') not in ('Warm','Cold')
                        then 'not_warm_or_cold (' || coalesce(p.tier, 'no score') || ')'
                    else cold_email.nurture_why_not(p.id, p_cooldown_days, p_blocked_statuses, p_skip_external) end,
                'replies', p.replies, 'last_category', p.last_category, 'needs_person', p.needs_person,
                'answers_waiting', p.answers_waiting, 'meetings', p.meetings, 'next_meeting', p.next_meeting,
                'opens', p.opens, 'clicks', p.clicks, 'campaigns', p.campaigns)
                order by p.ord)
              from page p), '[]'::jsonb));
$$;

-- What the directory's filters can offer, most common first.
create or replace function cold_email.lead_directory_options()
returns jsonb
language sql stable security definer set search_path = ''
as $$
    with info as (
        select l.source,
               coalesce(p.country, cp.location->>'country') as country,
               coalesce(p.industry, cp.industry) as industry,
               initcap(lower(coalesce(ls.tier, l.lead_score))) as tier
          from public.leads l
          left join public.lead_profiles lp    on lp.lead_id = l.lead_id
          left join public.company_profiles cp on cp.id = lp.company_profile_id
          left join public.lead_scores ls      on ls.lead_id = l.lead_id
          left join lateral (select pr.country, pr.industry from public.prospects pr
                              where pr.lead_id = l.lead_id
                              order by pr.updated_at desc nulls last limit 1) p on true
    )
    select jsonb_build_object(
        'sources',    coalesce((select jsonb_agg(v order by n desc, v) from (
                          select source as v, count(*) as n from info where nullif(source, '') is not null
                           group by source limit 100) x), '[]'::jsonb),
        'countries',  coalesce((select jsonb_agg(v order by n desc, v) from (
                          select country as v, count(*) as n from info where nullif(country, '') is not null
                           group by country order by count(*) desc limit 150) x), '[]'::jsonb),
        'industries', coalesce((select jsonb_agg(v order by n desc, v) from (
                          select industry as v, count(*) as n from info where nullif(industry, '') is not null
                           group by industry order by count(*) desc limit 150) x), '[]'::jsonb),
        'tiers',      coalesce((select jsonb_object_agg(coalesce(tier, 'None'), n) from (
                          select tier, count(*) as n from info group by tier) x), '{}'::jsonb),
        'campaigns',  coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'status', c.status)
                                                 order by c.created_at desc)
                                  from cold_email.campaigns c), '[]'::jsonb));
$$;

-- What the shared tables know about one lead. Whole rows, so new columns
-- (more Apollo fields, say) show up without changing this function. Payment
-- links and raw import payloads are left out.
create or replace function cold_email.lead_profile(p_lead_id uuid)
returns jsonb
language sql stable security definer set search_path = ''
as $$
    select jsonb_build_object(
        'lead', to_jsonb(l) - 'stripe_link',
        'profile', (select to_jsonb(lp) from public.lead_profiles lp where lp.lead_id = l.lead_id),
        'prospect', (select to_jsonb(pr) - 'payload' from public.prospects pr
                      where pr.lead_id = l.lead_id order by pr.updated_at desc nulls last limit 1),
        'company', (select to_jsonb(cp) - 'report_path' from public.lead_profiles lp
                      join public.company_profiles cp on cp.id = lp.company_profile_id
                     where lp.lead_id = l.lead_id),
        'score', (select to_jsonb(s) from public.lead_scores s where s.lead_id = l.lead_id))
      from public.leads l
     where l.id = p_lead_id;
$$;

do $$
declare
    f text;
begin
    foreach f in array array[
        'cold_email.lead_directory(text, jsonb, text, int, int, text[], boolean, int, text[], boolean)',
        'cold_email.lead_directory_options()',
        'cold_email.lead_profile(uuid)'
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

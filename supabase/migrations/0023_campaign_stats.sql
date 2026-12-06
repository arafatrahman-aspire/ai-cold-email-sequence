-- Campaign statistics: one campaign (or all cold email) at a glance, day by
-- day, and the list of a campaign's leads.
--
--   cold_overview(p_since, p_campaign_id)  totals (sent -> delivered -> opened
--        -> replied -> interested -> meetings, bounced, spam), each email of the
--        sequence, activity per day (UTC), and where its leads are now.
--        p_campaign_id null: all cold email.
--   campaign_lead_list(p_id, p_search, p_limit, p_offset)  a campaign's leads
--        with their sequence state, emails sent, last reply and next email.
--
-- Read only; adds two functions. Safe to run more than once. Run after 0022.

begin;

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
                     'meetings', (select count(*) from cold_email.meetings mt
                                   join leads l on l.lead_id = mt.lead_id
                                  where mt.status <> 'cancelled' and mt.created_at >= p_since),
                     'leads', (select count(*) from leads))
                     from r),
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

create or replace function cold_email.campaign_lead_list(
    p_id uuid, p_search text default null, p_limit int default 50, p_offset int default 0
)
returns table (lead_id uuid, name text, email text, company text, job_title text, status text,
               added_at timestamptz, emails_sent bigint, last_sent_at timestamptz, next_due_at timestamptz,
               last_reply_at timestamptz, last_reply_category text, has_meeting boolean, total bigint)
language sql stable security definer set search_path = ''
as $$
    select e.lead_id,
           nullif(trim(concat_ws(' ', l.first_name, l.last_name)), ''),
           e.email, coalesce(e.company, lp.company), e.job_title, e.status, cl.added_at,
           (select count(*) from cold_email.emails m where m.lead_id = e.lead_id and m.status = 'sent'),
           (select max(m.sent_at) from cold_email.emails m where m.lead_id = e.lead_id),
           (select min(m.due_at) from cold_email.emails m where m.lead_id = e.lead_id and m.status = 'pending'),
           rp.received_at, rp.category,
           exists (select 1 from cold_email.meetings mt where mt.lead_id = e.lead_id and mt.status <> 'cancelled'),
           count(*) over ()
      from cold_email.campaign_leads cl
      join cold_email.enrollments e on e.lead_id = cl.lead_id
      left join public.leads l on l.id = e.lead_id
      left join public.lead_profiles lp on lp.lead_id = l.lead_id
      left join lateral (select ev.received_at, coalesce(ev.human_category, ev.category) as category
                           from cold_email.inbox_events ev
                          where ev.lead_id = e.lead_id and ev.event_type = 'reply'
                          order by ev.received_at desc limit 1) rp on true
     where cl.campaign_id = p_id
       and (coalesce(p_search, '') = ''
            or e.email ilike '%' || p_search || '%'
            or concat_ws(' ', l.first_name, l.last_name) ilike '%' || p_search || '%'
            or coalesce(e.company, lp.company, '') ilike '%' || p_search || '%')
     order by coalesce(rp.received_at, cl.added_at) desc
     limit least(greatest(p_limit, 1), 200) offset greatest(p_offset, 0);
$$;

do $$
declare
    f text;
begin
    foreach f in array array[
        'cold_email.cold_overview(timestamptz, uuid)',
        'cold_email.campaign_lead_list(uuid, text, int, int)'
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

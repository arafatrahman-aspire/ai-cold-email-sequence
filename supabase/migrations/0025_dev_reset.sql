-- Dev reset: wipe one lead's whole history so it can be enrolled and tested
-- again from scratch.
--
-- cold_email.dev_reset_lead(lead_id) removes, in one transaction:
--   * the cold enrollment, which cascades (0018 / 0019) to its emails,
--     replies, AI answers and their edits, meetings, campaign memberships,
--     engagement events and nurture enrollments (with messages and events);
--   * nurture enrollments of a lead that was never in the cold sequence;
--   * replies, meetings and engagement events from the lead's address that
--     were never matched to any lead;
--   * the lead's address on the suppression list (unsubscribed, bounced);
--   * public.leads.status 'DNC' goes back to 'New', but only when this project
--     set it (an unsubscribe or spam complaint on the suppression list).
--
-- Kept: the shared lead itself (public.leads and the other shared tables), a
-- referred contact's own record, campaigns, inboxes, settings and the
-- per-company research cache. Bookings in the calendar provider (Cal.com,
-- Bookings) are not cancelled there.
--
-- The service calls this only when APP_ENV=dev, for an admin. Nothing calls
-- it otherwise. Adds one function; no data is changed by running this file.
-- Safe to run more than once. Run after 0024.

begin;

create or replace function cold_email.dev_reset_lead(p_lead_id uuid)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
    v_emails   text[];
    v_contact  cold_email.contacts%rowtype;
    v_had_contact boolean := false;
    v_counts   jsonb;
    v_unsub    boolean := false;
    v_dnc      boolean := false;
    v_n        int;
    v_extra    int := 0;
    v_suppr    int := 0;
begin
    -- Lock the cold enrollment (if any) so no worker changes it under us.
    perform 1 from cold_email.enrollments where lead_id = p_lead_id for update;

    -- Mid-draft or mid-send: a worker holds the lead. Try again in a moment.
    if exists (select 1 from cold_email.enrollments where lead_id = p_lead_id and status = 'processing')
       or exists (select 1 from cold_email.emails where lead_id = p_lead_id and status = 'sending')
       or exists (select 1 from cold_email.nurture_messages m
                    join cold_email.nurture_enrollments n on n.id = m.enrollment_id
                   where n.lead_id = p_lead_id and m.status = 'sending') then
        return jsonb_build_object('outcome', 'busy');
    end if;

    -- Every address the lead is known by.
    select coalesce(array_agg(distinct lower(trim(x))) filter (where nullif(trim(x), '') is not null), '{}')
      into v_emails
      from (
          select email as x from cold_email.enrollments where lead_id = p_lead_id
          union all select email from cold_email.nurture_enrollments where lead_id = p_lead_id
          union all select email from public.leads where id = p_lead_id
          union all select email from cold_email.contacts where id = p_lead_id
      ) a;

    -- What will go, for the person who asked.
    select jsonb_build_object(
        'cold_enrollment', (select count(*) from cold_email.enrollments where lead_id = p_lead_id),
        'cold_emails',     (select count(*) from cold_email.emails where lead_id = p_lead_id),
        'replies',         (select count(*) from cold_email.inbox_events
                             where lead_id = p_lead_id
                                or nurture_enrollment_id in (select id from cold_email.nurture_enrollments where lead_id = p_lead_id)),
        'answers',         (select count(*) from cold_email.reply_drafts where lead_id = p_lead_id),
        'meetings',        (select count(*) from cold_email.meetings where lead_id = p_lead_id),
        'nurture_enrollments', (select count(*) from cold_email.nurture_enrollments where lead_id = p_lead_id),
        'nurture_emails',  (select count(*) from cold_email.nurture_messages m
                              join cold_email.nurture_enrollments n on n.id = m.enrollment_id
                             where n.lead_id = p_lead_id),
        'engagement_events', (select count(*) from cold_email.email_events where lead_id = p_lead_id)
    ) into v_counts;

    -- A referred contact's record IS the lead: the delete trigger would remove
    -- it, so keep a copy and put it back.
    select * into v_contact from cold_email.contacts where id = p_lead_id;
    v_had_contact := found;

    -- 1. The cold enrollment and everything that cascades from it.
    delete from cold_email.enrollments where lead_id = p_lead_id;

    -- 2. Nurture without a cold enrollment (messages and events cascade).
    delete from cold_email.inbox_events
     where nurture_enrollment_id in (select id from cold_email.nurture_enrollments where lead_id = p_lead_id);
    delete from cold_email.nurture_enrollments where lead_id = p_lead_id;
    delete from cold_email.email_events where lead_id = p_lead_id;

    if v_had_contact and not exists (select 1 from cold_email.contacts where id = p_lead_id) then
        insert into cold_email.contacts select v_contact.*;
    end if;

    -- 3. Unmatched leftovers from the lead's address.
    if cardinality(v_emails) > 0 then
        delete from cold_email.inbox_events
         where lead_id is null and nurture_enrollment_id is null and lower(from_email) = any(v_emails);
        get diagnostics v_n = row_count; v_extra := v_extra + v_n;
        delete from cold_email.meetings
         where lead_id is null and lower(attendee_email) = any(v_emails);
        get diagnostics v_n = row_count; v_extra := v_extra + v_n;
        delete from cold_email.email_events
         where lead_id is null and lower(email) = any(v_emails);
        get diagnostics v_n = row_count; v_extra := v_extra + v_n;

        -- 4. Suppression list. Was it an opt-out this project recorded?
        select exists (select 1 from cold_email.suppression_list
                        where lower(email) = any(v_emails) and reason in ('unsubscribed', 'complaint'))
          into v_unsub;
        delete from cold_email.suppression_list where lower(email) = any(v_emails);
        get diagnostics v_suppr = row_count;
    end if;

    -- 5. Undo our own DNC (mark_dnc), never one another project set.
    if v_unsub then
        update public.leads set status = 'New', updated_at = now()
         where id = p_lead_id and status = 'DNC';
        v_dnc := found;
    end if;

    return v_counts || jsonb_build_object(
        'outcome', 'reset',
        'unmatched_records', v_extra,
        'unsuppressed', v_suppr,
        'dnc_cleared', v_dnc);
end;
$$;

revoke all on function cold_email.dev_reset_lead(uuid) from public;
do $$
begin
    if exists (select 1 from pg_roles where rolname = 'anon') then
        revoke all on function cold_email.dev_reset_lead(uuid) from anon;
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
        revoke all on function cold_email.dev_reset_lead(uuid) from authenticated;
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
        grant execute on function cold_email.dev_reset_lead(uuid) to service_role;
    end if;
end $$;

commit;

notify pgrst, 'reload schema';

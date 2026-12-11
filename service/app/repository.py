"""Every database operation the workers need, in one place.

Each function here is a thin call to a ``cold_email.*`` Postgres function over
the Supabase REST API (see :mod:`app.db`). The SQL itself — including the
``FOR UPDATE SKIP LOCKED`` claims that let several workers run without
double-sending — lives in supabase/migrations/0001_init.sql.

The database is shared with other projects. This service writes only to the
``cold_email`` schema; the ``public`` lead tables are read, never written.
A "lead id" throughout is ``public.leads.id``, which is also the primary key
of ``cold_email.enrollments``.
"""

from __future__ import annotations

import logging
import time
from datetime import date, datetime
from typing import Any, Optional

from app import db, regions
from app.mail.base import Inbox

log = logging.getLogger(__name__)


def _with_timezone(lead: dict[str, Any]) -> dict[str, Any]:
    """Add the lead's resolved ``timezone`` (and where it came from)."""
    lead["timezone"], lead["timezone_source"] = regions.resolve_lead_timezone(lead)
    return lead


# ---------------------------------------------------------------------------
# Enrollment (the only way a shared lead enters cold outreach)
# ---------------------------------------------------------------------------

async def enroll_lead(
    ref: str,
    contactable_statuses: list[str],
    skip_if_in_nurture: bool,
    job_title: str | None = None,
    company: str | None = None,
    source: str = "api",
    timezone: str | None = None,
) -> tuple[str, Optional[str]]:
    """Enroll one shared lead, identified by ``leads.id`` or ``leads.lead_id``.

    Returns ``(outcome, lead_uuid)``. Outcome is ``enrolled`` or the reason it
    was refused, so the caller can report per-lead results.
    """
    result = await db.rows(
        "enroll_lead",
        p_ref=ref,
        p_contactable=contactable_statuses,
        p_skip_nurture=skip_if_in_nurture,
        p_job_title=job_title,
        p_company=company,
        p_source=source,
        p_timezone=timezone,
    )
    row = result[0]
    return row["outcome"], row["lead_id"]


LEAD_VIEWS = ("all", "not_enrolled", "available", "in_sequence", "finished")


async def browse_leads(
    search: str | None, view: str, source: str | None, contactable_statuses: list[str],
    skip_if_in_nurture: bool, limit: int = 50, offset: int = 0,
) -> tuple[list[dict[str, Any]], int]:
    """A page of public.leads with their cold-sequence state. Returns (rows, total)."""
    rows = await db.rows(
        "browse_leads", p_search=search, p_view=view, p_source=source,
        p_contactable=contactable_statuses, p_skip_nurture=skip_if_in_nurture,
        p_limit=limit, p_offset=offset,
    )
    total = int(rows[0]["total"]) if rows else 0
    return [{k: v for k, v in r.items() if k != "total"} for r in rows], total


async def remove_from_sequence(lead_id: str, reason: str) -> str:
    """removed | not_enrolled | busy | not_active"""
    return str(await db.rpc("remove_from_sequence", p_lead_id=lead_id, p_reason=reason))


LEAD_STAGES = ("new", "in_sequence", "nurturing", "replied", "meeting", "handed_off", "finished", "dnc")


async def lead_directory(search: Optional[str], filters: dict[str, Any], sort: str, limit: int, offset: int,
                         contactable: list[str], skip_nurture: bool, cooldown_days: int,
                         blocked_statuses: list[str], skip_external: bool) -> dict[str, Any]:
    """Every lead with its whole state, filtered (0026_lead_directory.sql).
    {"leads": [...], "total": n, "stages": {stage: n}, "attention": n}"""
    return dict(await db.rpc(
        "lead_directory", p_search=search, p_filters=filters, p_sort=sort, p_limit=limit, p_offset=offset,
        p_contactable=contactable, p_skip_nurture=skip_nurture, p_cooldown_days=cooldown_days,
        p_blocked_statuses=blocked_statuses, p_skip_external=skip_external) or {})


async def lead_directory_options() -> dict[str, Any]:
    return dict(await db.rpc("lead_directory_options") or {})


async def lead_profile(lead_id: str) -> Optional[dict[str, Any]]:
    """What the shared tables know about the lead (prospect, company, score)."""
    return await db.rpc("lead_profile", p_lead_id=lead_id)


async def dev_reset_lead(lead_id: str) -> dict[str, Any]:
    """APP_ENV=dev only: wipe one lead's cold, reply and nurture history
    (0025_dev_reset.sql). {"outcome": "reset" | "busy", counts...}"""
    return dict(await db.rpc("dev_reset_lead", p_lead_id=lead_id) or {})


async def lead_emails(lead_id: str) -> list[dict[str, Any]]:
    """The lead's current sequence, sent emails included (0013_cold_email_edit.sql)."""
    return await db.rows("lead_emails", p_lead_id=lead_id)


async def edit_email(email_id: str, subject: str, body: str) -> bool:
    """False once it is no longer waiting (being sent, sent or cancelled)."""
    return bool(await db.rpc("edit_email", p_id=email_id, p_subject=subject, p_body=body))


async def lead_journey(lead_id: str) -> dict[str, Any]:
    """Everything that happened with one lead, newest first (0014_lead_journey.sql)."""
    return await db.rpc("lead_journey", p_lead_id=lead_id) or {}


# --- campaigns (0017_campaigns.sql) -------------------------------------------

async def campaign_for_lead(lead_id: str) -> Optional[dict[str, Any]]:
    """The lead's campaign ({id, name, status, playbook}), or None for General.
    Before 0017 is run every lead is in General."""
    try:
        return await db.rpc("campaign_for_lead", p_lead_id=lead_id)
    except db.DatabaseError as exc:
        if not _not_installed(exc):
            raise
        return None


async def campaigns_for_lead(lead_id: str) -> list[dict[str, Any]]:
    """All of the lead's campaigns, first joined first; [] for General.
    Before 0021 a lead has at most one (0017's campaign_for_lead)."""
    try:
        rows = await db.rpc("campaigns_for_lead", p_lead_id=lead_id)
        return [r for r in (rows or []) if isinstance(r, dict)]
    except db.DatabaseError as exc:
        if not _not_installed(exc):
            raise
    one = await campaign_for_lead(lead_id)
    return [one] if one else []


async def campaign_list() -> list[dict[str, Any]]:
    return await db.rows("campaign_list")


async def campaign_get(campaign_id: str) -> Optional[dict[str, Any]]:
    return await db.rpc("campaign_get", p_id=campaign_id)


async def campaign_save(campaign_id: Optional[str], name: str, audience: dict, playbook: dict,
                        auto_add: bool, user: str, resources: Optional[list] = None,
                        library_ids: Optional[list] = None,
                        step_gaps: Optional[list[int]] = None) -> Optional[str]:
    """Resources, library picks and own send days need 0021."""
    result = await db.rpc("campaign_save", p_id=campaign_id, p_name=name, p_audience=audience,
                          p_playbook=playbook, p_auto_add=auto_add, p_user=user,
                          p_resources=resources or [], p_library_ids=library_ids or [],
                          p_step_gaps=step_gaps or None)
    return str(result) if result else None


async def campaign_set_status(campaign_id: str, status: str) -> int:
    """Sequences stopped (ending), 0, or -1 when the change is not allowed."""
    return int(await db.rpc("campaign_set_status", p_id=campaign_id, p_status=status))


async def campaign_audience(audience: dict, contactable: list[str], limit: int = 50,
                            offset: int = 0, campaign_id: Optional[str] = None,
                            include_enrolled: bool = False) -> tuple[list[dict[str, Any]], int]:
    """Matching shared leads not in the campaign. Without include_enrolled
    only leads in no cold sequence yet; with it (and a campaign_id) also
    leads already in a sequence, which may join another campaign (0021)."""
    rows = await db.rows("campaign_audience", p_audience=audience, p_contactable=contactable,
                         p_limit=limit, p_offset=offset, p_campaign_id=campaign_id,
                         p_include_enrolled=include_enrolled)
    total = int(rows[0]["total"]) if rows else 0
    return [{k: v for k, v in r.items() if k != "total"} for r in rows], total


async def campaign_enroll(campaign_id: str, ref: str, contactable: list[str],
                          skip_if_in_nurture: bool) -> tuple[str, Optional[str]]:
    rows = await db.rows("campaign_enroll", p_campaign_id=campaign_id, p_ref=ref,
                         p_contactable=contactable, p_skip_nurture=skip_if_in_nurture)
    row = rows[0] if rows else {"outcome": "not_found", "lead_id": None}
    return row["outcome"], (str(row["lead_id"]) if row.get("lead_id") else None)


async def campaign_results() -> list[dict[str, Any]]:
    return await db.rows("campaign_results")


async def list_enrollments(
    statuses: list[str] | None = None, limit: int = 100
) -> list[dict[str, Any]]:
    """Enrollments, most recently updated first (needs 0003_review.sql)."""
    return await db.rows("list_enrollments", p_statuses=statuses, p_limit=limit)


async def retry_enrollment(
    lead_id: str,
    job_title: str | None = None,
    company: str | None = None,
    timezone: str | None = None,
) -> bool:
    """Send a manual_review / failed / stopped enrollment back to intake."""
    return bool(await db.rpc(
        "retry_enrollment",
        p_lead_id=lead_id,
        p_job_title=job_title,
        p_company=company,
        p_timezone=timezone,
    ))


# ---------------------------------------------------------------------------
# Intake
# ---------------------------------------------------------------------------

async def claim_leads_for_intake(limit: int) -> list[dict[str, Any]]:
    """Atomically move up to ``limit`` ready enrollments into 'processing'.

    Returns the lead details for each claimed enrollment.
    """
    return [_with_timezone(r) for r in await db.rows("claim_leads_for_intake", p_limit=limit)]


async def mark_lead(lead_id: str, status: str, error: str | None = None) -> None:
    await db.rpc("mark_lead", p_lead_id=lead_id, p_status=status, p_error=error)


async def set_lead_persona(lead_id: str, persona: str) -> None:
    await db.rpc("set_lead_persona", p_lead_id=lead_id, p_persona=persona)


# ---------------------------------------------------------------------------
# Sequence persistence
# ---------------------------------------------------------------------------

async def store_sequence(
    lead_id: str,
    persona: str,
    routing_mode: str,
    provider: str | None,
    model: str | None,
    emails: list[dict[str, Any]],
    due_dates: list[datetime],
) -> str:
    """Write a sequence and its steps, then flip the lead to 'sequence_ready'.

    One server-side transaction: a lead is never left claiming to have a
    sequence that was only half-written.
    """
    steps = [
        {
            "step_number": e["step_number"],
            "subject": e["subject"],
            "body": e["body"],
            "due_at": due,
        }
        for e, due in zip(emails, due_dates)
    ]
    return str(await db.rpc(
        "store_sequence",
        p_lead_id=lead_id,
        p_persona=persona,
        p_routing_mode=routing_mode,
        p_provider=provider,
        p_model=model,
        p_steps=steps,
    ))


# ---------------------------------------------------------------------------
# Sending
# ---------------------------------------------------------------------------

async def claim_due_steps(limit: int) -> list[dict[str, Any]]:
    """Claim steps that are due, skipping leads that are no longer contactable.

    The suppression check happens here *and* again immediately before the send,
    per OUT-01's requirement that every send verify suppression independently.
    """
    return await db.rows("claim_due_steps", p_limit=limit)


async def claim_next_emails(
    lead_id: str | None, limit: int, min_gap_hours: int = 24
) -> list[dict[str, Any]]:
    """Claim each sendable lead's next unsent email regardless of due time,
    for "send now"; leads emailed within ``min_gap_hours`` are skipped
    (needs 0004_send_now.sql)."""
    return await db.rows(
        "claim_next_emails", p_lead_id=lead_id, p_limit=limit, p_min_gap_hours=min_gap_hours
    )


async def list_inbox_events(
    types: list[str] | None = None, limit: int = 50, categories: list[str] | None = None
) -> list[dict[str, Any]]:
    """Incoming replies / opt-outs / bounces with their lead and triage
    result, newest first (needs 0006_triage.sql)."""
    return await db.rows(
        "list_inbox_events", p_types=types, p_limit=limit, p_categories=categories
    )


async def upcoming_emails(limit: int = 10) -> list[dict[str, Any]]:
    """The next scheduled emails, soonest first (needs 0004_send_now.sql)."""
    return await db.rows("upcoming_emails", p_limit=limit)


async def lead_for_step(lead_id: str) -> Optional[dict[str, Any]]:
    """Current lead details, or None if the lead was never enrolled.

    ``lead_exists`` is false when the lead has since been deleted from the
    shared ``public.leads`` table.
    """
    result = await db.rows("lead_for_step", p_lead_id=lead_id)
    return _with_timezone(result[0]) if result else None


async def thread_anchor(lead_id: str) -> Optional[str]:
    """Message-ID of the first email sent to this lead, to thread follow-ups."""
    return await db.rpc("thread_anchor", p_lead_id=lead_id)


async def is_suppressed(email: str) -> bool:
    return bool(await db.rpc("is_suppressed", p_email=email))


# Inboxes change rarely (they are edited in the database, not the console), so
# every worker shares a copy refreshed once an hour (or on restart). The
# poller's cursor writes are applied to the copy too, so it stays current.
_INBOX_CACHE_TTL_SECONDS = 3600.0
_inbox_cache: list[Inbox] | None = None
_inbox_cache_loaded_at: float = 0.0


async def active_inboxes() -> list[Inbox]:
    """The active inboxes, read from the database (current poll cursors)."""
    global _inbox_cache, _inbox_cache_loaded_at
    inboxes = [
        Inbox(
            id=str(r["id"]),
            email=r["email"],
            display_name=r["display_name"],
            provider=r["provider"],
            credential_ref=r["credential_ref"],
            daily_cap=r["daily_cap"],
            poll_cursor=r["poll_cursor"],
            config=r["config"] or {},
        )
        for r in await db.rows("active_inboxes")
    ]
    _inbox_cache, _inbox_cache_loaded_at = inboxes, time.monotonic()
    return inboxes


async def cached_inboxes() -> list[Inbox]:
    """The active inboxes, at most an hour old (poll cursors kept current)."""
    if _inbox_cache is not None and time.monotonic() - _inbox_cache_loaded_at < _INBOX_CACHE_TTL_SECONDS:
        return _inbox_cache
    return await active_inboxes()


async def reserve_inbox_slot(email_id: str, inbox_id: str, day: date, cap: int) -> bool:
    """Reserve today's slot on ``inbox_id`` for a claimed email, within ``cap``.

    A failed, deferred or cancelled send gives the slot back automatically.
    """
    return bool(await db.rpc(
        "reserve_inbox_slot",
        p_email_id=email_id, p_inbox_id=inbox_id, p_day=day, p_cap=cap,
    ))


async def record_send(
    email_id: str,
    to_email: str,
    message_id: str | None,
    thread_id: str | None,
) -> None:
    """Mark the email sent and advance the enrollment, in one transaction."""
    await db.rpc(
        "record_send",
        p_email_id=email_id,
        p_to_email=to_email,
        p_message_id=message_id,
        p_thread_id=thread_id,
    )


async def fail_step(step_id: str, error: str, permanent: bool, max_attempts: int) -> None:
    """Return a step to 'pending' for another try, or bury it as failed."""
    await db.rpc(
        "fail_step",
        p_step_id=step_id,
        p_error=error,
        p_permanent=permanent,
        p_max_attempts=max_attempts,
    )


async def defer_step(step_id: str, due_at: datetime) -> None:
    """Push a claimed step back to pending with a later due time (cap hit)."""
    await db.rpc("defer_step", p_step_id=step_id, p_due_at=due_at)


async def reclaim_stuck_steps(stale_minutes: int = 30) -> int:
    """Recover steps left in 'sending' by a crashed worker."""
    return int(await db.rpc("reclaim_stuck_steps", p_stale_minutes=stale_minutes))


# ---------------------------------------------------------------------------
# Inbound handling
# ---------------------------------------------------------------------------

async def update_inbox_cursor(inbox_id: str, cursor: int) -> None:
    await db.rpc("update_inbox_cursor", p_inbox_id=inbox_id, p_cursor=cursor)
    # The database never rewinds a cursor; neither does the cached copy.
    for inbox in _inbox_cache or []:
        if inbox.id == inbox_id:
            inbox.poll_cursor = max(inbox.poll_cursor, cursor)


async def match_lead_by_message_ids(message_ids: list[str]) -> Optional[str]:
    """Find the lead a reply belongs to via In-Reply-To / References."""
    if not message_ids:
        return None
    return await db.rpc("match_lead_by_message_ids", p_message_ids=message_ids)


async def match_lead_by_email(address: str) -> Optional[str]:
    """Find an enrolled lead by address. Only leads we have enrolled match:
    mail from anyone else in the shared leads table is not ours to act on."""
    if not address:
        return None
    return await db.rpc("match_lead_by_email", p_address=address)


async def record_inbox_event(
    inbox_id: str,
    lead_id: str | None,
    event_type: str,
    from_email: str,
    to_email: str,
    subject: str,
    message_id: str | None,
    in_reply_to: str | None,
    snippet: str,
    received_at: datetime,
) -> bool:
    """Insert an event. Returns False if it was already recorded."""
    return bool(await db.rpc(
        "record_inbox_event",
        p_inbox_id=inbox_id,
        p_lead_id=lead_id,
        p_event_type=event_type,
        p_from_email=from_email,
        p_to_email=to_email,
        p_subject=subject,
        p_message_id=message_id,
        p_in_reply_to=in_reply_to,
        p_snippet=snippet,
        p_received_at=received_at,
    ))


async def cancel_sequence(lead_id: str, lead_status: str, reason: str) -> int:
    """Stop everything outstanding for a lead. Returns steps cancelled."""
    return int(await db.rpc(
        "cancel_sequence",
        p_lead_id=lead_id,
        p_lead_status=lead_status,
        p_reason=reason,
    ))


async def suppress(email: str, reason: str) -> None:
    await db.rpc("suppress", p_email=email, p_reason=reason)


# ---------------------------------------------------------------------------
# Settings and reporting
# ---------------------------------------------------------------------------

async def get_settings() -> list[dict[str, Any]]:
    return await db.rows("get_settings")


async def set_setting(key: str, value: Any, description: str | None = None) -> None:
    await db.rpc("set_setting", p_key=key, p_value=value, p_description=description)


async def stats() -> dict[str, Any]:
    return await db.rpc("stats")


async def ping() -> bool:
    return await db.rpc("ping") == "ok"


# ---------------------------------------------------------------------------
# Reply triage (needs 0006_triage.sql)
# ---------------------------------------------------------------------------

async def claim_untriaged(limit: int = 10) -> list[dict[str, Any]]:
    return await db.rows("claim_untriaged", p_limit=limit)


async def triage_context(lead_id: str) -> dict[str, Any]:
    return await db.rpc("triage_context", p_lead_id=lead_id) or {}


async def save_triage(
    event_id: str, category: str, confidence: float, summary: str,
    extracted: dict[str, Any], status: str, error: str | None = None,
) -> None:
    await db.rpc(
        "save_triage", p_event_id=event_id, p_category=category, p_confidence=confidence,
        p_summary=summary, p_extracted=extracted, p_status=status, p_error=error,
    )


async def mark_event_handled(event_id: str | None = None, draft_id: str | None = None) -> bool:
    """A reply that needed a person is done (0020). False, never an error,
    before that migration is run."""
    try:
        return bool(await db.rpc("mark_event_handled", p_event_id=event_id, p_draft_id=draft_id))
    except db.DatabaseError as exc:
        if _not_installed(exc):
            return False
        raise


async def retriage_event(event_id: str, category: str | None = None) -> bool:
    return bool(await db.rpc("retriage_event", p_event_id=event_id, p_category=category))


async def snooze_lead(lead_id: str, until: datetime, reason: str) -> None:
    await db.rpc("snooze_lead", p_lead_id=lead_id, p_until=until, p_reason=reason)


async def wake_snoozed(limit: int = 50) -> int:
    return int(await db.rpc("wake_snoozed", p_limit=limit) or 0)


async def pause_sequence_until(lead_id: str, until: datetime) -> int:
    return int(await db.rpc("pause_sequence_until", p_lead_id=lead_id, p_until=until) or 0)


async def add_referral(
    from_lead_id: str, email: str, first_name: str | None, last_name: str | None,
    job_title: str | None, company: str | None, timezone: str | None, referred_by_name: str | None,
) -> tuple[str, Optional[str]]:
    [row] = await db.rows(
        "add_referral", p_from_lead_id=from_lead_id, p_email=email,
        p_first_name=first_name, p_last_name=last_name, p_job_title=job_title,
        p_company=company, p_timezone=timezone, p_referred_by_name=referred_by_name,
    )
    return row["outcome"], row["lead_id"]


async def conversation_history(
    lead_id: str, before: datetime | str, exclude_event: str | None = None, limit: int = 4
) -> list[dict[str, Any]]:
    """The last ``limit`` messages with the lead before ``before``, oldest
    first, both directions (needs 0007_conversation.sql)."""
    return await db.rows(
        "conversation_history", p_lead_id=lead_id, p_before=before,
        p_exclude_event=exclude_event, p_limit=limit,
    )


async def referral_names(lead_ids: list[str]) -> dict[str, str]:
    """lead_id -> name of whoever referred them, for referred leads only."""
    if not lead_ids:
        return {}
    rows = await db.rows("referral_names", p_ids=lead_ids)
    return {str(r["lead_id"]): r["referred_by_name"] for r in rows}


async def mark_dnc(lead_id: str) -> bool:
    """Sets public.leads.status = 'DNC' (the only write to a shared table)."""
    return bool(await db.rpc("mark_dnc", p_lead_id=lead_id))


async def record_meeting(
    lead_id: str, event_id: str | None, provider: str, external_id: str,
    start_at: datetime, end_at: datetime | None, attendee_email: str, meeting_url: str | None,
) -> str:
    return str(await db.rpc(
        "record_meeting", p_lead_id=lead_id, p_event_id=event_id, p_provider=provider,
        p_external_id=external_id, p_start_at=start_at, p_end_at=end_at,
        p_attendee_email=attendee_email, p_meeting_url=meeting_url,
    ))


async def create_draft(
    event_id: str, lead_id: str, inbox_id: str, kind: str, to_email: str,
    subject: str, body: str, offered_slots: list[dict], in_reply_to: str | None,
    references: list[str], auto_send_at: datetime | None,
) -> str:
    return str(await db.rpc(
        "create_draft", p_event_id=event_id, p_lead_id=lead_id, p_inbox_id=inbox_id,
        p_kind=kind, p_to_email=to_email, p_subject=subject, p_body=body,
        p_offered_slots=offered_slots, p_in_reply_to=in_reply_to,
        p_references=references, p_auto_send_at=auto_send_at,
    ))


async def cancel_lead_drafts(lead_id: str, reason: str) -> int:
    return int(await db.rpc("cancel_lead_drafts", p_lead_id=lead_id, p_reason=reason) or 0)


async def list_drafts(statuses: list[str] | None, limit: int = 50) -> list[dict[str, Any]]:
    return await db.rows("list_drafts", p_statuses=statuses, p_limit=limit)


async def update_draft(draft_id: str, subject: str, body: str) -> bool:
    return bool(await db.rpc("update_draft", p_id=draft_id, p_subject=subject, p_body=body))


def _not_installed(exc: Exception) -> bool:
    """A function from a migration that has not been run yet."""
    return "PGRST202" in str(exc)


async def edit_draft(draft_id: str, subject: str, body: str, user: str) -> bool:
    """Edit a waiting answer, keeping the AI's original for learning
    (0015_triage_tools.sql). Before 0015 is run: a plain edit, as before."""
    try:
        return bool(await db.rpc("edit_draft", p_id=draft_id, p_subject=subject, p_body=body, p_user=user))
    except db.DatabaseError as exc:
        if not _not_installed(exc):
            raise
        return await update_draft(draft_id, subject, body)


async def draft_examples(kind: str, limit: int = 3) -> list[dict[str, Any]]:
    """Answers of this kind people edited and sent. Never fails: no examples
    just means the AI writes as before."""
    try:
        return await db.rows("draft_examples", p_kind=kind, p_limit=limit)
    except Exception as exc:
        log.warning("draft examples unavailable (%s)", exc)
        return []


async def inbox_event(event_id: str) -> Optional[dict[str, Any]]:
    rows = await db.rows("inbox_event", p_id=event_id)
    return rows[0] if rows else None


async def set_lead_timezone(lead_id: str, timezone_name: str) -> bool:
    return bool(await db.rpc("set_lead_timezone", p_lead_id=lead_id, p_timezone=timezone_name))


async def decide_draft(draft_id: str, decision: str, user: str) -> bool:
    return bool(await db.rpc("decide_draft", p_id=draft_id, p_decision=decision, p_user=user))


async def claim_drafts_to_send(limit: int = 10) -> list[dict[str, Any]]:
    return await db.rows("claim_drafts_to_send", p_limit=limit)


async def finish_draft(
    draft_id: str, status: str, message_id: str | None = None, error: str | None = None
) -> None:
    await db.rpc("finish_draft", p_id=draft_id, p_status=status, p_message_id=message_id, p_error=error)


async def newer_reply_exists(lead_id: str, since: datetime | str) -> bool:
    return bool(await db.rpc("newer_reply_exists", p_lead_id=lead_id, p_since=since))


async def list_meetings(limit: int = 100) -> list[dict[str, Any]]:
    return await db.rows("list_meetings", p_limit=limit)


async def sync_meeting(
    provider: str, external_id: str, start_at: datetime, end_at: datetime | None, status: str,
    attendee_email: str | None, attendee_name: str | None, meeting_url: str | None, ours: bool,
) -> dict[str, Any]:
    """Record a booking read from the calendar. Returns {outcome, lead_id}."""
    return await db.rpc(
        "sync_meeting", p_provider=provider, p_external_id=external_id, p_start_at=start_at,
        p_end_at=end_at, p_status=status, p_attendee_email=attendee_email,
        p_attendee_name=attendee_name, p_meeting_url=meeting_url, p_ours=ours,
    ) or {}


async def meetings_overview(limit: int = 100) -> list[dict[str, Any]]:
    return await db.rows("meetings_overview", p_limit=limit)


async def upcoming_meeting(lead_id: str, now: datetime) -> Optional[dict[str, Any]]:
    """The lead's next booked meeting (the one a reschedule moves), or None."""
    def start(m: dict[str, Any]) -> datetime:
        v = m.get("start_at")
        return v if isinstance(v, datetime) else datetime.fromisoformat(str(v).replace("Z", "+00:00"))
    rows = [m for m in await meetings_overview(500)
            if str(m.get("lead_id")) == lead_id and m.get("status") == "booked" and start(m) > now]
    return min(rows, key=start) if rows else None


async def open_offers(limit: int = 50) -> list[dict[str, Any]]:
    return await db.rows("open_offers", p_limit=limit)


async def list_snoozed(limit: int = 100) -> list[dict[str, Any]]:
    return await db.rows("list_snoozed", p_limit=limit)


async def triage_stats() -> dict[str, Any]:
    return await db.rpc("triage_stats") or {}


# --- meeting reminders and Brevo engagement (0019) ------------------------------

async def meetings_due_reminder(until: datetime) -> list[dict[str, Any]]:
    """Booked meetings starting before ``until`` that have had no reminder.
    Empty until 0019_reminders_and_engagement.sql is run."""
    try:
        return await db.rows("meetings_due_reminder", p_until=until)
    except db.DatabaseError as exc:
        if _not_installed(exc):
            return []
        raise


async def mark_meeting_reminded(meeting_id: str, sent: bool) -> bool:
    """Claim (sent=True) or release (False) a meeting's reminder."""
    return bool(await db.rpc("mark_meeting_reminded", p_id=meeting_id, p_sent=sent))


async def record_email_event(message_id: str, email: str | None, event: str, link: str | None,
                             reason: str | None, at: datetime) -> dict[str, Any]:
    """Store what Brevo reported about one of our emails: {outcome: new |
    seen | unknown, lead_id, source}."""
    return await db.rpc("record_email_event", p_message_id=message_id, p_email=email or "",
                        p_event=event, p_link=link or "", p_reason=reason or "", p_at=at) or {}


async def lead_engagement(lead_id: str, limit: int = 200) -> list[dict[str, Any]]:
    """One lead's email events, newest first. Empty before 0019 is run."""
    try:
        return await db.rows("lead_engagement", p_lead_id=lead_id, p_limit=limit)
    except db.DatabaseError as exc:
        if _not_installed(exc):
            return []
        raise


# --- deliverability (0022_deliverability.sql) ---------------------------------

async def deliverability_report(since: datetime) -> dict[str, Any]:
    return await db.rpc("deliverability_report", p_since=since) or {}


async def link_clicks(since: datetime, limit: int = 100) -> list[dict[str, Any]]:
    return await db.rows("link_clicks", p_since=since, p_limit=limit)


async def delivery_problems(since: datetime, kinds: Optional[list[str]] = None,
                            limit: int = 200) -> list[dict[str, Any]]:
    return await db.rows("delivery_problems", p_since=since, p_kinds=kinds, p_limit=limit)


async def review_queue(kind: str, campaign_id: Optional[str] = None, search: Optional[str] = None,
                       limit: int = 50, offset: int = 0) -> tuple[list[dict[str, Any]], int]:
    rows = await db.rows("review_queue", p_kind=kind, p_campaign_id=campaign_id, p_search=search,
                         p_limit=limit, p_offset=offset)
    total = int(rows[0]["total"]) if rows else 0
    return [{k: v for k, v in r.items() if k != "total"} for r in rows], total


async def release_email(email_id: str, subject: Optional[str], body: Optional[str], user: str) -> bool:
    return bool(await db.rpc("release_email", p_id=email_id, p_subject=subject, p_body=body, p_user=user))


async def hold_email(email_id: str, reason: str, user: str) -> bool:
    return bool(await db.rpc("hold_email", p_id=email_id, p_reason=reason, p_user=user))


async def campaign_auto_pause(campaign_id: str, reason: str) -> int:
    """Emails held, or -1 when the campaign was not running."""
    return int(await db.rpc("campaign_auto_pause", p_id=campaign_id, p_reason=reason))


# --- statistics (0023_campaign_stats.sql) ---------------------------------------

async def cold_overview(since: datetime, campaign_id: Optional[str] = None) -> dict[str, Any]:
    return await db.rpc("cold_overview", p_since=since, p_campaign_id=campaign_id) or {}


async def campaign_lead_list(campaign_id: str, search: Optional[str] = None, limit: int = 50,
                             offset: int = 0) -> tuple[list[dict[str, Any]], int]:
    rows = await db.rows("campaign_lead_list", p_id=campaign_id, p_search=search, p_limit=limit, p_offset=offset)
    total = int(rows[0]["total"]) if rows else 0
    return [{k: v for k, v in r.items() if k != "total"} for r in rows], total


# --- research and meeting outcomes (0024) ----------------------------------------

async def campaign_set_insights(campaign_id: str, insights: Optional[dict], status: str,
                                error: Optional[str] = None) -> bool:
    """Store a campaign's AI insights. status 'researching' claims the
    campaign (False when it is being researched already)."""
    return bool(await db.rpc("campaign_set_insights", p_id=campaign_id, p_insights=insights,
                             p_status=status, p_error=error))


async def company_research_get(key: str, max_age) -> Optional[dict[str, Any]]:
    return await db.rpc("company_research_get", p_key=key, p_max_age=f"{int(max_age.total_seconds())} seconds")


async def company_research_save(key: str, company: Optional[str], domain: Optional[str],
                                signals: list, sources: list, status: str) -> None:
    await db.rpc("company_research_save", p_key=key, p_company=company, p_domain=domain,
                 p_signals=signals, p_sources=sources, p_status=status)


async def set_lead_research(lead_id: str, research: dict) -> None:
    try:
        await db.rpc("set_lead_research", p_lead_id=lead_id, p_research=research)
    except db.DatabaseError as exc:
        if not _not_installed(exc):
            raise


async def lead_research(lead_id: str) -> Optional[dict[str, Any]]:
    """What was found about the lead's company for email 1. None before 0024."""
    try:
        return await db.rpc("lead_research", p_lead_id=lead_id)
    except db.DatabaseError as exc:
        if _not_installed(exc):
            return None
        raise


async def set_meeting_outcome(meeting_id: str, outcome: Optional[str], user: str) -> bool:
    return bool(await db.rpc("set_meeting_outcome", p_id=meeting_id, p_outcome=outcome, p_user=user))


async def meetings_noshow_due(grace_minutes: int) -> list[dict[str, Any]]:
    """No-shows waiting for their reschedule email. Empty before 0024."""
    try:
        return await db.rows("meetings_noshow_due", p_grace=f"{max(0, int(grace_minutes))} minutes")
    except db.DatabaseError as exc:
        if _not_installed(exc):
            return []
        raise


async def mark_noshow_followup(meeting_id: str, sent: bool) -> bool:
    return bool(await db.rpc("mark_noshow_followup", p_id=meeting_id, p_sent=sent))

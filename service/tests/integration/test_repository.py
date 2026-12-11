"""Integration test: every repository call through a real PostgREST server.

This is the same path production uses (Supabase's REST API is PostgREST), so
it exercises the migration's functions, their privileges and the HTTP client
together. It writes and deletes data (including in public.leads) — never
point it at the shared Supabase database.

Skipped unless INTEGRATION_DATABASE_URL and INTEGRATION_REST_URL are set:

    docker run -d --rm --name out01-pgtest -e POSTGRES_PASSWORD=test \\
        -p 55432:5432 postgres:16-alpine
    docker exec out01-pgtest psql -U postgres -c "create role anon nologin; \\
        create role authenticated nologin; create role service_role nologin; \\
        create role authenticator login noinherit password 'test'; \\
        grant anon, authenticated, service_role to authenticator;"
    docker run -d --rm --name out01-rest --network host \\
        -e PGRST_DB_URI=postgres://authenticator:test@localhost:55432/postgres \\
        -e PGRST_DB_SCHEMAS=public,cold_email -e PGRST_DB_ANON_ROLE=anon \\
        -e PGRST_JWT_SECRET=integration-test-secret-at-least-32-chars \\
        -e PGRST_SERVER_PORT=3917 postgrest/postgrest
    INTEGRATION_DATABASE_URL=postgresql://postgres:test@localhost:55432/postgres \\
    INTEGRATION_REST_URL=http://localhost:3917 \\
        python -m pytest tests/integration -q

The roles must exist before PostgREST starts (it exits if it cannot log in).
The fixture then creates a stand-in for the shared public tables and applies
the migration before each test.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

DB_URL = os.environ.get("INTEGRATION_DATABASE_URL")
REST_URL = os.environ.get("INTEGRATION_REST_URL")
JWT_SECRET = os.environ.get(
    "INTEGRATION_JWT_SECRET", "integration-test-secret-at-least-32-chars"
)
MIGRATIONS_DIR = Path(__file__).resolve().parents[3] / "supabase" / "migrations"
# Every schema migration in order; the seed (0002) is left out on purpose.
MIGRATIONS = [p for p in sorted(MIGRATIONS_DIR.glob("*.sql")) if "seed" not in p.name]

pytestmark = pytest.mark.skipif(
    not (DB_URL and REST_URL),
    reason="set INTEGRATION_DATABASE_URL and INTEGRATION_REST_URL to run integration tests",
)


def _jwt(role: str) -> str:
    """An HS256 token like Supabase's legacy anon / service_role keys."""
    def b64(data: bytes) -> str:
        return base64.urlsafe_b64encode(data).rstrip(b"=").decode()

    header = b64(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    payload = b64(json.dumps({"role": role}).encode())
    signature = hmac.new(
        JWT_SECRET.encode(), f"{header}.{payload}".encode(), hashlib.sha256
    ).digest()
    return f"{header}.{payload}.{b64(signature)}"


if DB_URL and REST_URL:
    os.environ["SUPABASE_URL"] = REST_URL
    os.environ["SUPABASE_SERVICE_ROLE_KEY"] = _jwt("service_role")


@pytest.fixture(scope="module")
def anyio_backend():
    return "asyncio"


SUPABASE_ROLES = """
do $$
begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then
        create role anon nologin;
    end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then
        create role authenticated nologin;
    end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then
        create role service_role nologin;
    end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticator') then
        create role authenticator login noinherit password 'test';
    end if;
end $$;
grant anon, authenticated, service_role to authenticator;
"""

# The subset of the shared public schema (supabase/existing_schema.sql) that
# the service reads. Stands in for the real tables on a throwaway database.
SHARED_SCHEMA_STUB = """
create table if not exists public.leads (
    id uuid primary key default gen_random_uuid(),
    lead_id text unique,
    first_name text, last_name text, email text,
    timezone text default 'America/New_York',
    state text,
    source text,
    status text default 'New',
    created_at timestamptz default now(),
    updated_at timestamptz default now()
);
create table if not exists public.company_profiles (
    id uuid primary key default gen_random_uuid(),
    name text not null,
    location jsonb not null default '{}'::jsonb
);
create table if not exists public.lead_profiles (
    id uuid primary key default gen_random_uuid(),
    lead_id text not null unique references public.leads(lead_id),
    first_name text, last_name text, email text, company text,
    company_profile_id uuid references public.company_profiles(id)
);
create table if not exists public.prospects (
    id uuid primary key default gen_random_uuid(),
    title text, company_name text, country text, state text,
    lead_id text references public.leads(lead_id),
    updated_at timestamptz default now()
);
create table if not exists public.email_nurture_state (
    id uuid primary key default gen_random_uuid(),
    lead_id text not null unique references public.leads(lead_id),
    email_journey_started_at timestamptz
);
-- Read by campaign audiences (0017).
alter table public.prospects add column if not exists industry text;
alter table public.company_profiles add column if not exists industry text;
-- Read by Email Nurture (0010).
alter table public.leads add column if not exists lead_score text default 'Warm';
alter table public.leads add column if not exists payment_status text default 'none';
create table if not exists public.lead_scores (
    id uuid primary key default gen_random_uuid(),
    lead_id text not null unique references public.leads(lead_id),
    tier text not null,
    scored_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);
"""


@pytest.fixture
async def database():
    import asyncpg

    from app import db

    pg = await asyncpg.connect(DB_URL)
    await pg.execute(SUPABASE_ROLES)
    await pg.execute(SHARED_SCHEMA_STUB)
    for migration in MIGRATIONS:
        await pg.execute(migration.read_text())
    # Start from a clean slate so the test is repeatable.
    await pg.execute(
        "truncate cold_email.meetings, cold_email.reply_drafts, cold_email.inbox_events,"
        " cold_email.emails, cold_email.enrollments, cold_email.contacts,"
        " cold_email.suppression_list, cold_email.inboxes,"
        " cold_email.nurture_enrollments, cold_email.campaigns,"
        " public.lead_scores,"
        " public.email_nurture_state, public.prospects, public.lead_profiles,"
        " public.company_profiles, public.leads restart identity cascade"
    )

    client = await db.connect()
    # Standalone PostgREST serves at the root; Supabase serves it at /rest/v1.
    client.base_url = REST_URL
    # The migration notifies PostgREST to reload; wait until it has (a
    # function from the newest migration answers).
    for _ in range(50):
        try:
            await db.rpc("campaign_results")
            break
        except Exception:
            await asyncio.sleep(0.2)

    yield pg
    await db.disconnect()
    await pg.close()


CONTACTABLE = ["New", "No Answer"]


async def _seed(pg):
    inbox_id = await pg.fetchval(
        """
        insert into cold_email.inboxes (email, display_name, provider, credential_ref, daily_cap)
        values ('outreach1@example.com', 'Alex', 'smtp', 'INBOX_A', 15)
        returning id
        """
    )
    await pg.execute(
        """
        insert into public.leads (lead_id, email, first_name, timezone, source, status)
        values ('L-1', 'CISO@example.com', 'Dana', 'Europe/London', 'apollo', 'New'),
               ('L-2', 'dnc@example.com',  'Sam',  'UTC',           'apollo', 'DNC'),
               ('L-3', 'nurture@example.com', 'Riley', 'UTC',       'apollo', 'New'),
               ('L-4', null,               'Ash',  'UTC',           'apollo', 'New'),
               ('L-5', 'auto@example.com', 'Kim',  'UTC',           'apollo', 'New'),
               ('L-6', 'other@example.com','Lee',  'UTC',           'webform','New'),
               ('L-7', 'dhaka@example.com','Nadia','America/New_York','apollo','New');
        insert into public.company_profiles (name) values ('Northwind Holdings');
        insert into public.lead_profiles (lead_id, company, company_profile_id)
        select 'L-1', null, id from public.company_profiles;
        insert into public.prospects (lead_id, title, company_name, country, state)
        values ('L-1', 'CISO', 'Northwind', null, null),
               ('L-7', 'IT Manager', 'Padma Tech', 'Bangladesh', 'Dhaka Division');
        insert into public.email_nurture_state (lead_id, email_journey_started_at)
        values ('L-3', now());
        """
    )
    return str(inbox_id)


@pytest.mark.anyio
async def test_full_lifecycle(database):
    from app import repository as repo

    pg = database
    inbox_id = await _seed(pg)
    now = datetime.now(timezone.utc)
    leads_before = await pg.fetch("select * from public.leads order by lead_id")

    # Enrollment guards: every refusal names its reason.
    assert (await repo.enroll_lead("L-1", CONTACTABLE, True))[0] == "enrolled"
    assert (await repo.enroll_lead("L-1", CONTACTABLE, True))[0] == "already_enrolled"
    assert (await repo.enroll_lead("L-2", CONTACTABLE, True))[0] == "not_contactable (DNC)"
    assert (await repo.enroll_lead("L-3", CONTACTABLE, True))[0] == "in_email_nurture"
    assert (await repo.enroll_lead("L-4", CONTACTABLE, True))[0] == "no_email"
    assert (await repo.enroll_lead("nope", CONTACTABLE, True)) == ("not_found", None)

    # Intake claims exactly once, and details are assembled from shared tables.
    leads = await repo.claim_leads_for_intake(10)
    assert len(leads) == 1
    assert await repo.claim_leads_for_intake(10) == []

    lead = leads[0]
    lead_id = lead["id"]
    assert lead["email"] == "CISO@example.com"
    assert lead["job_title"] == "CISO"
    assert lead["company"] == "Northwind Holdings"
    assert lead["timezone"] == "Europe/London"
    assert lead["lead_exists"] is True

    # Region data beats the shared America/New_York column default, and an
    # enrollment override beats everything. Checked on throwaway enrollments.
    assert (await repo.enroll_lead("L-7", CONTACTABLE, True))[0] == "enrolled"
    dhaka_id = await pg.fetchval("select id::text from public.leads where lead_id='L-7'")
    dhaka = await repo.lead_for_step(dhaka_id)
    assert (dhaka["timezone"], dhaka["timezone_source"]) == ("Asia/Dhaka", "prospects country")
    await pg.execute("delete from cold_email.enrollments where lead_id=$1::uuid", dhaka_id)
    assert (await repo.enroll_lead("L-7", CONTACTABLE, True, timezone="Asia/Tokyo"))[0] == "enrolled"
    assert (await repo.lead_for_step(dhaka_id))["timezone"] == "Asia/Tokyo"
    await pg.execute("delete from cold_email.enrollments where lead_id=$1::uuid", dhaka_id)

    # Regenerating a sequence bumps the version and cancels the old emails.
    emails = [{"step_number": i, "subject": f"s{i}", "body": f"b{i}"} for i in range(1, 5)]
    dues = [
        now - timedelta(minutes=5),
        now + timedelta(days=3),
        now + timedelta(days=7),
        now + timedelta(days=12),
    ]
    first = await repo.store_sequence(lead_id, "ciso", "keyword", "gemini", "m", emails, dues)
    second = await repo.store_sequence(lead_id, "it", "llm", "gemini", "m", emails, dues)
    assert (first, second) == ("1", "2")
    assert await pg.fetchval(
        "select count(*) from cold_email.emails where lead_id=$1::uuid and status='cancelled'",
        lead_id,
    ) == 4

    # "Send now": upcoming lists the schedule; claiming takes only the next
    # email of each lead, and never a second one while the first is sending.
    assert [e["step_number"] for e in await repo.upcoming_emails(10)] == [1, 2, 3, 4]
    [nxt] = await repo.claim_next_emails(None, 25)
    assert nxt["step_number"] == 1
    assert await repo.claim_next_emails(None, 25) == []
    assert await repo.claim_next_emails(lead_id, 25) == []
    await repo.defer_step(nxt["id"], now - timedelta(minutes=5))
    # ...and a lead emailed in the last 24 hours is left alone.
    await pg.execute(
        "update cold_email.emails set sent_at = now() - interval '1 hour'"
        " where lead_id = $1::uuid and version = 1 and step_number = 1", lead_id)
    assert await repo.claim_next_emails(None, 25) == []
    assert len(await repo.claim_next_emails(None, 25, min_gap_hours=0)) == 1
    await pg.execute(
        "update cold_email.emails set sent_at = null, status = 'pending', due_at = now() - interval '5 minutes'"
        " where lead_id = $1::uuid and version = 2 and step_number = 1", lead_id)
    await pg.execute(
        "update cold_email.emails set sent_at = null where lead_id = $1::uuid and version = 1", lead_id)

    # Only the due step is claimable.
    steps = await repo.claim_due_steps(25)
    assert len(steps) == 1
    step_id = steps[0]["id"]
    assert steps[0]["step_number"] == 1

    # The daily cap counts the inbox's reserved and sent emails for the day;
    # deferring gives the slot back.
    today = now.date()
    assert await repo.reserve_inbox_slot(step_id, inbox_id, today, 0) is False
    assert await repo.reserve_inbox_slot(step_id, inbox_id, today, 1) is True
    assert (await repo.stats())["inboxes"][0]["sent_today"] == 1
    await repo.defer_step(step_id, now - timedelta(minutes=1))
    assert (await repo.stats())["inboxes"][0]["sent_today"] == 0
    [step] = await repo.claim_due_steps(25)
    assert await repo.reserve_inbox_slot(step["id"], inbox_id, today, 1) is True

    # Sending advances the lead and records a threadable message id.
    await repo.record_send(step_id, lead["email"], "<mid-1@x>", None)
    assert (await repo.stats())["inboxes"][0]["sent_today"] == 1
    assert (await repo.lead_for_step(lead_id))["status"] == "sending"
    assert await repo.thread_anchor(lead_id) == "<mid-1@x>"

    # Suppression is idempotent, case-insensitive, and blocks future claims.
    await repo.suppress(lead["email"], "unsubscribed")
    await repo.suppress(lead["email"], "unsubscribed")
    assert await repo.is_suppressed(lead["email"].upper()) is True
    assert await repo.claim_due_steps(25) == []

    # Domain-level suppression covers every address at that domain.
    await pg.execute(
        "insert into cold_email.suppression_list (domain, reason)"
        " values ('blocked.example','manual')"
    )
    assert await repo.is_suppressed("anyone@blocked.example") is True

    # Inbound events dedupe and thread back to the lead.
    assert await repo.record_inbox_event(
        inbox_id, lead_id, "reply", "a@b.c", "outreach1@example.com",
        "Re: s1", "<in-1@x>", "<mid-1@x>", "hello", now,
    ) is True
    assert await repo.record_inbox_event(
        inbox_id, lead_id, "reply", "a@b.c", "outreach1@example.com",
        "Re: s1", "<in-1@x>", "<mid-1@x>", "hello", now,
    ) is False
    assert await repo.match_lead_by_message_ids(["<mid-1@x>"]) == lead_id
    [event] = await repo.list_inbox_events(["reply"])
    assert (event["lead_id"], event["lead_email"], event["snippet"], event["inbox_email"]) == (
        lead_id, "ciso@example.com", "hello", "outreach1@example.com")
    assert await repo.list_inbox_events(["bounce"]) == []
    assert len(await repo.list_inbox_events(None)) == 1

    # Cancellation stops everything outstanding.
    assert await repo.cancel_sequence(lead_id, "replied", "human reply") == 3
    assert (await repo.lead_for_step(lead_id))["status"] == "replied"
    remaining = await pg.fetchval(
        "select count(*) from cold_email.emails"
        " where lead_id=$1 and status in ('pending','sending')",
        lead_id,
    )
    assert remaining == 0

    # Review & retry: only stuck enrollments can go back to intake.
    assert await repo.retry_enrollment(lead_id) is False  # 'replied' is final
    await repo.mark_lead(lead_id, "manual_review", "email 2: body is too short; llm call failed")
    stuck = await repo.list_enrollments(["manual_review", "failed"])
    assert [(e["lead_id"], e["last_error"]) for e in stuck] == [
        (lead_id, "email 2: body is too short; llm call failed")
    ]
    assert await repo.list_enrollments(["sent"]) == []
    assert len(await repo.list_enrollments()) == 1
    assert await repo.retry_enrollment(lead_id, job_title="Head of IT") is True
    [again] = await repo.list_enrollments()
    assert (again["status"], again["job_title"], again["last_error"]) == (
        "ready_for_outreach", "Head of IT", None)
    assert (await repo.claim_leads_for_intake(10))[0]["job_title"] == "Head of IT"
    await repo.cancel_sequence(lead_id, "replied", "human reply")

    # The IMAP cursor never rewinds.
    await repo.update_inbox_cursor(inbox_id, 42)
    await repo.update_inbox_cursor(inbox_id, 7)
    assert (await repo.active_inboxes())[0].poll_cursor == 42

    # Inbound mail matches enrolled leads only.
    assert await repo.match_lead_by_email("ciso@EXAMPLE.com") == lead_id
    assert await repo.match_lead_by_email("other@example.com") is None

    # Settings and reporting round-trip.
    await repo.set_setting("auto_enroll", {"enabled": True, "sources": ["x"]})
    settings = {s["key"]: s["value"] for s in await repo.get_settings()}
    assert settings["auto_enroll"] == {"enabled": True, "sources": ["x"]}
    stats = await repo.stats()
    assert stats["enrollments"] == {"replied": 1}
    by_region = {s["key"]: s["value"] for s in await repo.get_settings()}["business_hours_by_region"]
    assert by_region["BD"] == {"weekdays": [6, 0, 1, 2, 3]}
    assert {s["key"]: s["value"] for s in await repo.get_settings()}["reply_alert_email"] == ""
    assert stats["inboxes"][0]["sent_today"] == 1
    assert stats["emails"] == {"sent": 1, "cancelled": 7}
    assert await repo.reclaim_stuck_steps() == 0
    assert await repo.ping() is True

    # Nothing in the shared leads table was touched.
    assert await pg.fetch("select * from public.leads order by lead_id") == leads_before


@pytest.mark.anyio
async def test_publishable_key_is_locked_out(database):
    """anon (the publishable key) and authenticated users get nothing."""
    import httpx

    for token in (None, _jwt("anon"), _jwt("authenticated")):
        headers = {"Content-Profile": "cold_email", "Accept-Profile": "cold_email"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        async with httpx.AsyncClient(base_url=REST_URL, headers=headers) as c:
            for fn, body in (("ping", {}), ("stats", {}), ("list_enrollments", {}), ("list_inbox_events", {}),
                             ("suppress", {"p_email": "x@y.z", "p_reason": "x"})):
                r = await c.post(f"/rpc/{fn}", json=body)
                assert r.status_code in (401, 403, 404), (token, fn, r.status_code, r.text)
            r = await c.get("/enrollments")
            assert r.status_code in (401, 403, 404), (token, r.status_code, r.text)


@pytest.mark.anyio
async def test_triage_database_functions(database):
    """Every OUT-05 function: queue, drafts, actions, referrals, meetings."""
    from app import repository as repo

    pg = database
    inbox_id = await _seed(pg)
    now = datetime.now(timezone.utc)
    lead_before = dict(await pg.fetchrow("select * from public.leads where lead_id='L-1'"))
    assert (await repo.enroll_lead("L-1", CONTACTABLE, True))[0] == "enrolled"
    lead_id = str(lead_before["id"])

    # A reply recorded by the poller is queued for triage; a bounce is not.
    assert await repo.record_inbox_event(inbox_id, lead_id, "reply", "ciso@example.com", "o@x",
                                         "Re: hi", "<r1@x>", "<m1@x>", "Sounds good", now)
    assert await repo.record_inbox_event(inbox_id, lead_id, "bounce", "mailer@x", "o@x",
                                         "Undeliverable", "<b1@x>", None, "", now)
    [ev] = await repo.claim_untriaged(10)
    assert (ev["event_type"], ev["snippet"]) == ("reply", "Sounds good")
    assert await repo.claim_untriaged(10) == []
    event_id = str(ev["id"])

    ctx = await repo.triage_context(lead_id)
    assert ctx == {"last_sent": None, "offered_slots": [], "has_meeting": False}

    await repo.save_triage(event_id, "interested", 0.9, "wants a call", {"actions": ["x"]}, "done")
    [listed] = await repo.list_inbox_events(["reply"], 10, ["interested"])
    assert (listed["category"], listed["triage_status"], listed["extracted"]) == ("interested", "done", {"actions": ["x"]})
    assert await repo.list_inbox_events(["reply"], 10, ["objection"]) == []

    # A person's correction re-queues it with their category.
    assert await repo.retriage_event(event_id, "not_now") is True
    [again] = await repo.claim_untriaged(10)
    assert again["human_category"] == "not_now"

    # Drafts: a newer draft supersedes; approve / reject / edit rules.
    slot = {"start": "2026-10-06T10:00:00+00:00", "end": "2026-10-06T10:30:00+00:00"}
    d1 = await repo.create_draft(event_id, lead_id, inbox_id, "meeting_offer", "ciso@example.com",
                                 "Re: hi", "body 1", [slot], "<r1@x>", ["<m1@x>", "<r1@x>"], None)
    d2 = await repo.create_draft(event_id, lead_id, inbox_id, "meeting_offer", "ciso@example.com",
                                 "Re: hi", "body 2", [slot], "<r1@x>", ["<m1@x>", "<r1@x>"],
                                 now - timedelta(minutes=1))
    statuses = {r["id"]: r["status"] for r in await repo.list_drafts(None)}
    assert (statuses[d1], statuses[d2]) == ("cancelled", "pending")
    # Times count as offered only once the reply has gone out.
    assert (await repo.triage_context(lead_id))["offered_slots"] == []
    assert await repo.update_draft(d2, "Re: hi", "edited") is True

    # d2 is past its auto-send time, so it is claimed exactly once.
    [claimed] = await repo.claim_drafts_to_send(10)
    assert (claimed["id"], claimed["status_before"], claimed["body"]) == (d2, "pending", "edited")
    assert claimed["references_ids"] == ["<m1@x>", "<r1@x>"]
    assert await repo.claim_drafts_to_send(10) == []
    await repo.finish_draft(d2, "sent", message_id="<sent-d2@x>")
    assert (await repo.triage_context(lead_id))["offered_slots"] == [slot]
    assert await repo.update_draft(d2, "x", "y") is False
    assert await repo.decide_draft(d2, "approve", "me") is False
    # Replies to our draft thread back to the lead.
    assert await repo.match_lead_by_message_ids(["<sent-d2@x>"]) == lead_id
    assert (await repo.triage_context(lead_id))["last_sent"]["body"] == "edited"

    d3 = await repo.create_draft(event_id, lead_id, inbox_id, "objection_reply", "ciso@example.com",
                                 "Re: hi", "b", [], "<r1@x>", [], None)
    assert await repo.claim_drafts_to_send(10) == []          # waits for a person
    assert await repo.decide_draft(d3, "approve", "arafat@x") is True
    [approved] = await repo.claim_drafts_to_send(10)
    assert approved["status_before"] == "approved"
    await repo.finish_draft(d3, "failed", error="smtp down")
    assert await repo.decide_draft(d3, "approve", "arafat@x") is True  # a failed send can be retried
    d4 = await repo.create_draft(event_id, lead_id, inbox_id, "not_now_ack", "ciso@example.com",
                                 "Re: hi", "b", [], None, [], None)
    assert await repo.decide_draft(d4, "reject", "arafat@x") is True
    assert await repo.cancel_lead_drafts(lead_id, "test") == 0     # d3 already superseded by d4
    assert await repo.newer_reply_exists(lead_id, now - timedelta(minutes=5)) is True
    assert await repo.newer_reply_exists(lead_id, now + timedelta(minutes=5)) is False

    # Meetings: booking marks the lead, and a later reply keeps that state.
    m = await repo.record_meeting(lead_id, event_id, "fake", "bk-1", now + timedelta(days=1),
                                  now + timedelta(days=1, minutes=30), "ciso@example.com", "https://meet/x")
    assert m and (await repo.triage_context(lead_id))["has_meeting"] is True
    assert (await repo.lead_for_step(lead_id))["status"] == "meeting_booked"
    await repo.cancel_sequence(lead_id, "replied", "another reply")
    assert (await repo.lead_for_step(lead_id))["status"] == "meeting_booked"
    [meeting] = await repo.list_meetings()
    assert (meeting["external_id"], meeting["meeting_url"]) == ("bk-1", "https://meet/x")

    # Not now: snooze, then wake into a fresh intake.
    await repo.snooze_lead(lead_id, now - timedelta(minutes=1), "not now")
    [snoozed] = await repo.list_snoozed()
    assert snoozed["lead_id"] == lead_id
    assert await repo.wake_snoozed() == 1
    assert (await repo.lead_for_step(lead_id))["status"] == "ready_for_outreach"

    # Out of office: remaining emails move so the next lands on the return day.
    emails = [{"step_number": i, "subject": f"s{i}", "body": "b"} for i in (1, 2)]
    await repo.store_sequence(lead_id, "ciso", "keyword", "g", "m", emails,
                              [now + timedelta(hours=1), now + timedelta(days=3, hours=1)])
    back = now + timedelta(days=7)
    assert await repo.pause_sequence_until(lead_id, back) == 2
    dues = [r["due_at"] for r in await pg.fetch(
        "select due_at from cold_email.emails where lead_id=$1::uuid and status='pending' order by step_number", lead_id)]
    assert abs((dues[0] - back).total_seconds()) < 1 and abs((dues[1] - dues[0]) - timedelta(days=3)).total_seconds() < 1
    assert await repo.pause_sequence_until(lead_id, now) == 0      # never pulls emails earlier

    # Referrals: a new person becomes a cold_email contact with lead details.
    outcome, contact_id = await repo.add_referral(lead_id, "Priya.Shah@Northwind.com", "Priya", "Shah",
                                                  "IT Security Lead", "Northwind", None, "Dana")
    assert outcome == "enrolled"
    contact = await repo.lead_for_step(contact_id)
    assert (contact["email"], contact["first_name"], contact["job_title"], contact["company"]) == (
        "priya.shah@northwind.com", "Priya", "IT Security Lead", "Northwind")
    assert (contact["lead_exists"], contact["lead_status"]) == (True, "New")
    assert await repo.referral_names([contact_id, lead_id]) == {contact_id: "Dana"}
    assert (await repo.add_referral(lead_id, "priya.shah@northwind.com", None, None, None, None, None, None))[0] == "already_enrolled"
    # Someone already in the shared leads table is enrolled as that lead.
    outcome, existing = await repo.add_referral(lead_id, "auto@example.com", None, None, None, None, None, "Dana")
    assert outcome == "enrolled" and existing == str(await pg.fetchval("select id from public.leads where lead_id='L-5'"))
    assert (await repo.add_referral(lead_id, "not-an-email", None, None, None, None, None, None))[0] == "invalid_email"
    await repo.suppress("blocked@example.com", "manual")
    assert (await repo.add_referral(lead_id, "blocked@example.com", None, None, None, None, None, None))[0] == "suppressed"

    # Unsubscribe everywhere: only public.leads.status (and updated_at) change.
    assert await repo.mark_dnc(lead_id) is True
    assert await repo.mark_dnc(lead_id) is False
    after = dict(await pg.fetchrow("select * from public.leads where lead_id='L-1'"))
    assert after["status"] == "DNC"
    assert {k: v for k, v in after.items() if k not in ("status", "updated_at")} == \
           {k: v for k, v in lead_before.items() if k not in ("status", "updated_at")}
    assert await repo.mark_dnc(contact_id) is False                # contacts have no shared row

    stats = await repo.triage_stats()
    assert stats["meeting_leads"] == 1 and stats["replied_leads"] == 1
    # The person's correction (not_now) wins over the model's "interested".
    assert stats["drafts"]["sent"] == 1 and stats["categories"] == {"not_now": 1}


@pytest.mark.anyio
async def test_conversation_history(database):
    """The thread before a reply: oldest first, both directions, sent only."""
    from app import repository as repo

    pg = database
    inbox_id = await _seed(pg)
    assert (await repo.enroll_lead("L-1", CONTACTABLE, True))[0] == "enrolled"
    lead_id = str(await pg.fetchval("select id from public.leads where lead_id='L-1'"))
    t0 = datetime(2026, 10, 1, 9, 0, tzinfo=timezone.utc)

    emails = [{"step_number": i, "subject": f"cold {i}", "body": f"cold body {i}"} for i in (1, 2, 3)]
    await repo.store_sequence(lead_id, "ciso", "keyword", "g", "m", emails,
                              [t0, t0 + timedelta(days=3), t0 + timedelta(days=7)])
    # Emails 1 and 2 were sent; 3 is still scheduled and must not appear.
    await pg.execute(
        "update cold_email.emails set status='sent', sent_at = due_at"
        " where lead_id=$1::uuid and step_number < 3", lead_id)
    await repo.record_inbox_event(inbox_id, lead_id, "reply", "ciso@example.com", "o@x",
                                  "Re: cold 2", "<in-1@x>", None, "What does it cost?", t0 + timedelta(days=4))
    [first_reply] = await repo.list_inbox_events(["reply"], 10)
    draft = await repo.create_draft(first_reply["id"], lead_id, inbox_id, "objection_reply", "ciso@example.com",
                                    "Re: cold 2", "About EUR 8 per seat.", [], "<in-1@x>", [], None)
    await pg.execute("update cold_email.reply_drafts set status='sent', sent_at=$2 where id=$1::uuid",
                     draft, t0 + timedelta(days=5))
    await repo.record_inbox_event(inbox_id, lead_id, "reply", "ciso@example.com", "o@x",
                                  "Re: cold 2", "<in-2@x>", None, "Still too much.", t0 + timedelta(days=6))
    newest = next(e for e in await repo.list_inbox_events(["reply"], 10) if e["snippet"] == "Still too much.")

    history = await repo.conversation_history(lead_id, newest["received_at"], newest["id"], 10)
    assert [(h["direction"], h["body"]) for h in history] == [
        ("out", "cold body 1"), ("out", "cold body 2"), ("in", "What does it cost?"),
        ("out", "About EUR 8 per seat."),
    ]
    # Only the most recent N, still oldest first.
    last2 = await repo.conversation_history(lead_id, newest["received_at"], newest["id"], 2)
    assert [h["body"] for h in last2] == ["What does it cost?", "About EUR 8 per seat."]
    assert await repo.conversation_history(lead_id, newest["received_at"], newest["id"], 0) == []


@pytest.mark.anyio
async def test_meetings_booked_through_the_link(database):
    """Calendar sync: a lead's own booking stops their sequence; cancellations
    and strangers are handled; triage's own bookings are not duplicated."""
    from app import repository as repo

    pg = database
    inbox_id = await _seed(pg)
    now = datetime.now(timezone.utc)
    for lid in ("L-1", "L-5"):
        assert (await repo.enroll_lead(lid, CONTACTABLE, True))[0] == "enrolled"
    lead = str(await pg.fetchval("select id from public.leads where lead_id='L-1'"))
    other = str(await pg.fetchval("select id from public.leads where lead_id='L-5'"))
    emails = [{"step_number": i, "subject": f"s{i}", "body": "b"} for i in (1, 2)]
    await repo.store_sequence(lead, "ciso", "keyword", "g", "m", emails,
                              [now + timedelta(hours=1), now + timedelta(days=3)])

    # The lead was offered times; the offer is open until they act.
    await repo.record_inbox_event(inbox_id, lead, "reply", "ciso@example.com", "o@x",
                                  "Re: hi", "<r1@x>", None, "Interested", now - timedelta(hours=2))
    [ev] = await repo.list_inbox_events(["reply"], 10)
    slot = {"start": (now + timedelta(days=1)).isoformat(), "end": (now + timedelta(days=1, minutes=30)).isoformat()}
    offer = await repo.create_draft(ev["id"], lead, inbox_id, "meeting_offer", "ciso@example.com",
                                    "Re: hi", "times", [slot], None, [], None)
    await pg.execute("update cold_email.reply_drafts set status='sent', sent_at=now() - interval '1 hour'"
                     " where id=$1::uuid", offer)
    pending = await repo.create_draft(ev["id"], lead, inbox_id, "objection_reply", "ciso@example.com",
                                      "Re: hi", "b", [], None, [], None)
    [open_offer] = await repo.open_offers()
    assert (open_offer["lead_id"], open_offer["offered_slots"]) == (lead, [slot])

    start, end = now + timedelta(days=2), now + timedelta(days=2, minutes=15)
    # They book through the link (address in a different case).
    r = await repo.sync_meeting("calcom", "uid-1", start, end, "booked", "CISO@Example.com", "Dana O",
                                "https://app.cal.com/video/uid-1", False)
    assert r == {"outcome": "new", "lead_id": lead}
    assert (await repo.lead_for_step(lead))["status"] == "meeting_booked"
    assert await pg.fetchval("select count(*) from cold_email.emails where lead_id=$1::uuid and status='pending'", lead) == 0
    assert await pg.fetchval("select status from cold_email.reply_drafts where id=$1::uuid", pending) == "cancelled"
    assert await repo.open_offers() == []
    assert (await repo.triage_context(lead))["has_meeting"] is True
    again = await repo.sync_meeting("calcom", "uid-1", start, end, "booked", "ciso@example.com", "Dana O",
                                    "https://app.cal.com/video/uid-1", False)
    assert again["outcome"] == "unchanged"

    # Strangers are kept only for our own event type; unseen cancellations are skipped.
    assert (await repo.sync_meeting("calcom", "uid-2", start, end, "booked", "x@y.com", "X", None, False))["outcome"] == "ignored"
    assert (await repo.sync_meeting("calcom", "uid-3", start, end, "booked", "x@y.com", "X", None, True))["outcome"] == "new"
    assert (await repo.sync_meeting("calcom", "uid-4", start, end, "cancelled", "auto@example.com", "K", None, True))["outcome"] == "ignored"
    assert (await repo.lead_for_step(other))["status"] != "meeting_booked"

    # Triage books, the sync sees it too: one row, credited to the reply.
    await repo.record_meeting(lead, ev["id"], "calcom", "uid-5", start + timedelta(days=1),
                              end + timedelta(days=1), "ciso@example.com", None)
    assert (await repo.sync_meeting("calcom", "uid-5", start + timedelta(days=1), end + timedelta(days=1),
                                    "booked", "ciso@example.com", "Dana O", "https://v/5", True))["outcome"] == "updated"

    rows = {m["external_id"]: m for m in await repo.meetings_overview()}
    assert set(rows) == {"uid-1", "uid-3", "uid-5"}
    assert (rows["uid-1"]["source"], rows["uid-1"]["attendee_name"], rows["uid-1"]["lead_status"]) == ("link", "Dana O", "meeting_booked")
    assert (rows["uid-5"]["source"], str(rows["uid-5"]["event_id"]), rows["uid-5"]["meeting_url"]) == ("reply", str(ev["id"]), "https://v/5")
    assert rows["uid-3"]["lead_id"] is None

    # Cancelling one keeps the lead booked while another is still coming up...
    assert (await repo.sync_meeting("calcom", "uid-1", start, end, "cancelled", "ciso@example.com", None, None, False))["outcome"] == "cancelled"
    assert (await repo.lead_for_step(lead))["status"] == "meeting_booked"
    # ...and the last cancellation puts them back to "replied".
    await repo.sync_meeting("calcom", "uid-5", start + timedelta(days=1), end + timedelta(days=1), "cancelled",
                            "ciso@example.com", None, None, True)
    assert (await repo.lead_for_step(lead))["status"] == "replied"
    assert (await repo.triage_context(lead))["has_meeting"] is False
    stats = await repo.triage_stats()
    assert (stats["meeting_leads"], stats["meetings_upcoming"]) == (0, 1)   # uid-3 (a stranger) remains


@pytest.mark.anyio
async def test_lead_browser_enroll_and_remove(database):
    """The Enroll page: every shared lead with its state, why the blocked ones
    cannot be enrolled, and removing / re-adding a lead."""
    from app import repository as repo

    pg = database
    inbox_id = await _seed(pg)
    browse = lambda view="all", search=None, limit=50, offset=0: repo.browse_leads(  # noqa: E731
        search, view, None, CONTACTABLE, True, limit, offset)

    rows, total = await browse()
    assert total == 7 and len(rows) == 7
    by_ref = {r["lead_ref"]: r for r in rows}
    assert by_ref["L-2"]["blocked"] == "not_contactable (DNC)"
    assert by_ref["L-3"]["blocked"] == "in_email_nurture"
    assert by_ref["L-4"]["blocked"] == "no_email" and by_ref["L-4"]["email"] is None
    assert (by_ref["L-1"]["email"], by_ref["L-1"]["job_title"], by_ref["L-1"]["company"]) == (
        "ciso@example.com", "CISO", "Northwind Holdings")
    assert (await browse("available"))[1] == 4                     # L-1, 5, 6, 7
    assert [r["lead_ref"] for r in (await browse(search="northwind"))[0]] == ["L-1"]
    page, total = await browse(limit=3, offset=6)
    assert (len(page), total) == (1, 7)

    assert (await repo.enroll_lead("L-1", CONTACTABLE, True))[0] == "enrolled"
    lead = str(await pg.fetchval("select id from public.leads where lead_id='L-1'"))
    emails = [{"step_number": i, "subject": f"s{i}", "body": "b"} for i in (1, 2)]
    now = datetime.now(timezone.utc)
    await repo.store_sequence(lead, "ciso", "keyword", "g", "m", emails,
                              [now + timedelta(hours=1), now + timedelta(days=3)])
    [row], _ = await browse("in_sequence")
    assert (row["lead_ref"], row["enrollment_status"], row["blocked"], row["emails_sent"]) == (
        "L-1", "sequence_ready", None, 0)
    assert row["next_email_at"] is not None
    assert (await browse("available"))[1] == 3

    # Removing cancels what is unsent, including a reply waiting to auto-send.
    await repo.record_inbox_event(inbox_id, lead, "reply", "ciso@example.com", "o@x",
                                  "Re: s1", "<r@x>", None, "hm", now)
    [ev] = await repo.list_inbox_events(["reply"], 5)
    draft = await repo.create_draft(ev["id"], lead, inbox_id, "objection_reply", "ciso@example.com",
                                    "Re: s1", "b", [], None, [], now + timedelta(hours=2))
    await pg.execute("update cold_email.enrollments set status='sequence_ready' where lead_id=$1::uuid", lead)
    await pg.execute("update cold_email.emails set status='pending' where lead_id=$1::uuid", lead)

    await pg.execute("update cold_email.enrollments set status='processing' where lead_id=$1::uuid", lead)
    assert await repo.remove_from_sequence(lead, "x") == "busy"
    await pg.execute("update cold_email.enrollments set status='sequence_ready' where lead_id=$1::uuid", lead)

    assert await repo.remove_from_sequence(lead, "removed from the sequence by me@x") == "removed"
    assert await pg.fetchval("select count(*) from cold_email.emails where lead_id=$1::uuid"
                             " and status='pending'", lead) == 0
    assert await pg.fetchval("select status from cold_email.reply_drafts where id=$1::uuid", draft) == "cancelled"
    [row], _ = await browse("finished")
    assert (row["enrollment_status"], row["enrollment_note"]) == ("stopped", "removed from the sequence by me@x")
    assert await repo.remove_from_sequence(lead, "again") == "not_active"
    other = str(await pg.fetchval("select id from public.leads where lead_id='L-5'"))
    assert await repo.remove_from_sequence(other, "x") == "not_enrolled"

    # Enrolling again starts a fresh sequence.
    assert await repo.retry_enrollment(lead) is True
    assert (await repo.lead_for_step(lead))["status"] == "ready_for_outreach"
    assert (await pg.fetchrow("select status from public.leads where lead_id='L-1'"))["status"] == "New"


@pytest.mark.anyio
async def test_lead_directory_stages_filters_and_profile(database):
    """0026: one Leads page. Every lead with its cold, nurture, reply and
    meeting state, a stage, filters, stage counts and the lead page profile."""
    from app import repository as repo

    pg = database
    inbox_id = await _seed(pg)
    ids = {r["lead_id"]: str(r["id"]) for r in await pg.fetch("select id, lead_id from public.leads")}
    now = datetime.now(timezone.utc)

    async def directory(filters=None, search=None, sort="activity", limit=50, offset=0):
        return await repo.lead_directory(search, filters or {}, sort, limit, offset,
                                         CONTACTABLE, True, 30, ["DNC"], True)

    # L-1: cold sequence, one email sent, then a reply that needs a person.
    assert (await repo.enroll_lead("L-1", CONTACTABLE, True))[0] == "enrolled"
    await repo.store_sequence(ids["L-1"], "ciso", "keyword", "g", "m",
                              [{"step_number": i, "subject": f"s{i}", "body": "b"} for i in (1, 2)],
                              [now - timedelta(hours=1), now + timedelta(days=3)])
    await pg.execute("update cold_email.emails set status='sent', sent_at=now() - interval '1 hour'"
                     " where lead_id=$1::uuid and step_number=1", ids["L-1"])
    await repo.record_inbox_event(inbox_id, ids["L-1"], "reply", "ciso@example.com", "o@x",
                                  "Re: s1", "<r@x>", None, "tell me more", now)
    await pg.execute("update cold_email.inbox_events set category='interested', triage_status='needs_human'")
    # L-5: in Email Nurture, scored Warm.
    await pg.execute("insert into public.lead_scores (lead_id, tier) values ('L-5', 'warm'), ('L-6', 'HOT')")
    await pg.execute("""insert into cold_email.nurture_enrollments (lead_id, email, persona, temperature, status, step, started_at)
                        values ($1::uuid, 'auto@example.com', 'it', 'warm', 'active', 2, now())""", ids["L-5"])
    # L-6: a meeting was booked.
    assert (await repo.enroll_lead("L-6", CONTACTABLE, True))[0] == "enrolled"
    await pg.execute("""insert into cold_email.meetings (lead_id, provider, external_id, start_at, attendee_email)
                        values ($1::uuid, 'fake', 'm1', now() + interval '2 days', 'other@example.com')""", ids["L-6"])

    d = await directory()
    assert d["total"] == 7
    by = {x["lead_ref"]: x for x in d["leads"]}
    assert {k: by[k]["stage"] for k in by} == {
        "L-1": "replied", "L-2": "dnc", "L-3": "new", "L-4": "new", "L-5": "nurturing",
        "L-6": "meeting", "L-7": "new"}
    assert d["stages"] == {"replied": 1, "dnc": 1, "new": 3, "nurturing": 1, "meeting": 1}
    l1 = by["L-1"]
    assert (l1["cold"]["status"], l1["cold"]["sent"], l1["replies"], l1["last_category"],
            l1["needs_person"], l1["attention"]) == ("sequence_ready", 1, 1, "interested", 1, True)
    assert l1["cold"]["next_at"] is not None and l1["last_activity"] is not None
    assert l1["cold_blocked"] == "already_enrolled"
    assert (by["L-5"]["nurture"]["status"], by["L-5"]["nurture"]["step"], by["L-5"]["tier"]) == ("active", 2, "Warm")
    assert by["L-5"]["nurture_blocked"] == "in_nurture"
    assert by["L-6"]["meetings"] == 1 and by["L-6"]["next_meeting"] is not None
    assert by["L-4"]["cold_blocked"] == "no_email" and by["L-7"]["cold_blocked"] is None
    assert by["L-7"]["country"] == "Bangladesh"
    # Most recent activity first: L-6's meeting was booked after L-1's reply.
    assert [x["lead_ref"] for x in d["leads"][:2]] == ["L-6", "L-1"]

    async def refs(**kw):
        return sorted(x["lead_ref"] for x in (await directory(**kw))["leads"])

    assert await refs(filters={"stage": ["new"]}) == ["L-3", "L-4", "L-7"]
    assert (await directory({"stage": ["new"]}))["stages"]["replied"] == 1   # counts ignore the stage filter
    assert await refs(filters={"attention": True}) == ["L-1"]
    assert await refs(filters={"replied": True}) == ["L-1"]
    assert await refs(filters={"cold": "in_sequence"}) == ["L-1", "L-6"]
    assert await refs(filters={"cold": "not_enrolled", "nurture": "not_in"}) == ["L-2", "L-3", "L-4", "L-7"]
    assert await refs(filters={"nurture": "in_nurture"}) == ["L-5"]
    assert await refs(filters={"tier": ["Hot"]}) == ["L-6"]      # everyone else is Warm (the default)
    assert await refs(filters={"persona": "ciso"}) == ["L-1"]
    assert await refs(filters={"country": "Bangladesh"}) == ["L-7"]
    assert await refs(filters={"source": "webform"}) == ["L-6"]
    # L-2 DNC, L-3 in the other nurture system, L-4 no email, L-5 in our nurture.
    assert by["L-5"]["cold_blocked"] == "in_nurture" and by["L-3"]["cold_blocked"] == "in_email_nurture"
    assert await refs(filters={"ready": "cold"}) == ["L-7"]
    assert await refs(filters={"active_days": 1}) == ["L-1", "L-6"]
    assert await refs(search="dhaka") == ["L-7"]
    page = await directory(sort="name", limit=2, offset=1)
    assert page["total"] == 7 and len(page["leads"]) == 2

    opts = await repo.lead_directory_options()
    assert set(opts["sources"]) == {"apollo", "webform"} and opts["countries"] == ["Bangladesh"]
    assert opts["tiers"] == {"Warm": 6, "Hot": 1}

    prof = await repo.lead_profile(ids["L-7"])
    assert prof["lead"]["lead_id"] == "L-7" and prof["prospect"]["title"] == "IT Manager"
    assert "payload" not in prof["prospect"] and "stripe_link" not in prof["lead"]
    assert await repo.lead_profile("00000000-0000-0000-0000-000000000000") is None


@pytest.mark.anyio
async def test_dev_reset_wipes_a_leads_history(database):
    """0025: APP_ENV=dev "Reset" makes a lead fresh: cold sequence, replies,
    answers, meetings, nurture, engagement and suppression all go; our own DNC
    is undone; the shared lead and other leads are untouched."""
    from app import repository as repo

    pg = database
    inbox_id = await _seed(pg)
    lead = str(await pg.fetchval("select id from public.leads where lead_id='L-1'"))
    other = str(await pg.fetchval("select id from public.leads where lead_id='L-5'"))
    now = datetime.now(timezone.utc)
    for ref, who in (("L-1", lead), ("L-5", other)):
        assert (await repo.enroll_lead(ref, CONTACTABLE, True))[0] == "enrolled"
        await repo.store_sequence(who, "ciso", "keyword", "g", "m",
                                  [{"step_number": 1, "subject": "s", "body": "b"}], [now + timedelta(hours=1)])
    await repo.record_inbox_event(inbox_id, lead, "reply", "ciso@example.com", "o@x",
                                  "Re: s", "<r1@x>", None, "stop", now)
    # A stray reply from the same address that was never matched to the lead.
    await repo.record_inbox_event(inbox_id, None, "unknown", "CISO@example.com", "o@x",
                                  "hello", "<r2@x>", None, "hi", now)
    [ev] = [e for e in await repo.list_inbox_events(["reply"], 5) if str(e["lead_id"]) == lead]
    await repo.create_draft(ev["id"], lead, inbox_id, "objection_reply", "ciso@example.com",
                            "Re: s", "b", [], None, [], None)
    await pg.execute("""insert into cold_email.meetings (lead_id, provider, external_id, start_at, attendee_email)
                        values ($1::uuid, 'fake', 'm1', now() + interval '1 day', 'ciso@example.com')""", lead)
    nid = await pg.fetchval("""insert into cold_email.nurture_enrollments (lead_id, email, persona, temperature, status, started_at)
                               values ($1::uuid, 'ciso@example.com', 'ciso', 'warm', 'exited', now()) returning id""", lead)
    await pg.execute("insert into cold_email.nurture_events (enrollment_id, kind) values ($1, 'enrolled')", nid)
    await pg.execute("""insert into cold_email.email_events (message_id, email, lead_id, source, event, at)
                        values ('<m@x>', 'ciso@example.com', $1::uuid, 'cold', 'opened', now())""", lead)
    await repo.suppress("ciso@example.com", "unsubscribed")
    await repo.suppress("auto@example.com", "unsubscribed")
    await pg.execute("update public.leads set status='DNC' where lead_id in ('L-1', 'L-5')")

    # Busy while a worker drafts.
    await pg.execute("update cold_email.enrollments set status='processing' where lead_id=$1::uuid", lead)
    assert (await repo.dev_reset_lead(lead))["outcome"] == "busy"
    await pg.execute("update cold_email.enrollments set status='sequence_ready' where lead_id=$1::uuid", lead)

    r = await repo.dev_reset_lead(lead)
    assert r["outcome"] == "reset"
    assert (r["cold_enrollment"], r["cold_emails"], r["replies"], r["answers"], r["meetings"],
            r["nurture_enrollments"], r["engagement_events"]) == (1, 1, 1, 1, 1, 1, 1)
    assert (r["unmatched_records"], r["unsuppressed"], r["dnc_cleared"]) == (1, 1, True)
    for table in ("enrollments", "emails", "reply_drafts", "meetings", "nurture_enrollments", "email_events"):
        assert await pg.fetchval(f"select count(*) from cold_email.{table} where lead_id=$1::uuid", lead) == 0
    assert await pg.fetchval("select count(*) from cold_email.inbox_events where lower(from_email)='ciso@example.com'") == 0
    assert await pg.fetchval("select count(*) from cold_email.suppression_list where email='ciso@example.com'") == 0
    assert await pg.fetchval("select status from public.leads where lead_id='L-1'") == "New"
    # The other lead is untouched.
    assert await pg.fetchval("select count(*) from cold_email.emails where lead_id=$1::uuid", other) == 1
    assert await pg.fetchval("select count(*) from cold_email.suppression_list where email='auto@example.com'") == 1
    assert await pg.fetchval("select status from public.leads where lead_id='L-5'") == "DNC"

    # Fresh: it can be enrolled again; a reset of a lead with no history is harmless.
    assert (await repo.enroll_lead("L-1", CONTACTABLE, True))[0] == "enrolled"
    assert (await repo.dev_reset_lead(str(await pg.fetchval("select id from public.leads where lead_id='L-6'"))))[
        "outcome"] == "reset"
    # A DNC nobody here recorded stays.
    sam = str(await pg.fetchval("select id from public.leads where lead_id='L-2'"))
    assert (await repo.dev_reset_lead(sam))["dnc_cleared"] is False
    assert await pg.fetchval("select status from public.leads where lead_id='L-2'") == "DNC"


@pytest.mark.anyio
async def test_view_and_edit_drafted_emails(database):
    """The Enroll page's Emails panel: the current sequence in step order, and
    edits only while an email is still waiting to be sent."""
    from app import repository as repo

    pg = database
    await _seed(pg)
    assert (await repo.enroll_lead("L-1", CONTACTABLE, True))[0] == "enrolled"
    lead = str(await pg.fetchval("select id from public.leads where lead_id='L-1'"))
    now = datetime.now(timezone.utc)
    dues = [now + timedelta(hours=1), now + timedelta(days=3), now + timedelta(days=6)]
    old = [{"step_number": i, "subject": f"old{i}", "body": "b"} for i in (1, 2, 3)]
    await repo.store_sequence(lead, "ciso", "keyword", "g", "m", old, dues)
    await pg.execute("update cold_email.emails set status='sent', sent_at=now()"
                     " where lead_id=$1::uuid and step_number=1", lead)
    new = [{"step_number": i, "subject": f"new{i}", "body": "b"} for i in (1, 2, 3)]
    await repo.store_sequence(lead, "ciso", "keyword", "g", "m", new, dues)

    # Sent email of the old version stays; its unsent ones (cancelled) do not show.
    rows = await repo.lead_emails(lead)
    assert [(r["step_number"], r["subject"], r["status"]) for r in rows] == [
        (1, "old1", "sent"), (1, "new1", "pending"), (2, "new2", "pending"), (3, "new3", "pending")]

    pending = rows[2]["id"]
    assert await repo.edit_email(pending, "Edited subject", "Edited body") is True
    row = await pg.fetchrow("select subject, body from cold_email.emails where id=$1::uuid", pending)
    assert (row["subject"], row["body"]) == ("Edited subject", "Edited body")
    # The sender sends what is stored, so the edit is what goes out.
    await pg.execute("update cold_email.emails set due_at=now() - interval '1 minute' where id=$1::uuid", pending)
    claimed = [r for r in await repo.claim_due_steps(10) if str(r["id"]) == pending]
    assert claimed and claimed[0]["subject"] == "Edited subject"

    # Too late: being sent, sent, or cancelled.
    assert await repo.edit_email(pending, "x", "y") is False
    assert await repo.edit_email(rows[0]["id"], "x", "y") is False
    assert await repo.remove_from_sequence(lead, "x") == "removed"
    assert await repo.edit_email(rows[3]["id"], "x", "y") is False


@pytest.mark.anyio
async def test_lead_journey_and_triage_card_tools(database):
    """0014 (one lead's whole story) and 0015 (learning from edits, one reply,
    correcting a timezone)."""
    from app import repository as repo

    pg = database
    inbox_id = await _seed(pg)
    assert (await repo.enroll_lead("L-1", CONTACTABLE, True))[0] == "enrolled"
    lead = str(await pg.fetchval("select id from public.leads where lead_id='L-1'"))
    now = datetime.now(timezone.utc)
    emails = [{"step_number": i, "subject": f"s{i}", "body": f"b{i}"} for i in (1, 2)]
    await repo.store_sequence(lead, "ciso", "keyword", "g", "m", emails, [now - timedelta(days=1), now + timedelta(days=3)])
    await pg.execute("update cold_email.emails set status='sent', sent_at=now() - interval '1 day'"
                     " where lead_id=$1::uuid and step_number=1", lead)
    await repo.record_inbox_event(inbox_id, lead, "reply", "ciso@example.com", "o@x",
                                  "Re: s1", "<r1@x>", None, "Tell me more", now)
    [ev] = await repo.list_inbox_events(["reply"], 5)
    draft = await repo.create_draft(ev["id"], lead, inbox_id, "meeting_offer", "ciso@example.com",
                                    "Re: s1", "AI text", [], "<r1@x>", ["<r1@x>"], None)

    # One reply by id, for booking from its card.
    one = await repo.inbox_event(ev["id"])
    assert (one["lead_id"], one["inbox_id"], one["message_id"]) == (lead, inbox_id, "<r1@x>")
    assert await repo.inbox_event("00000000-0000-0000-0000-000000000000") is None

    # Editing keeps the AI's original once; the edited, sent answer becomes an example.
    assert await repo.edit_draft(draft, "Re: s1", "Our edit", "me@x") is True
    assert await repo.edit_draft(draft, "Re: s1", "Our second edit", "you@x") is True
    row = await pg.fetchrow("select ai_body, edited_by from cold_email.draft_edits where draft_id=$1::uuid", draft)
    assert (row["ai_body"], row["edited_by"]) == ("AI text", "you@x")
    assert await repo.draft_examples("meeting_offer") == []          # not sent yet
    await repo.finish_draft(draft, "sent", "<ours@x>")
    assert await repo.draft_examples("meeting_offer") == [{"subject": "Re: s1", "body": "Our second edit"}]
    assert await repo.draft_examples("objection_reply") == []
    assert await repo.edit_draft(draft, "x", "y", "me@x") is False   # sent: too late

    # A meeting, then the whole journey.
    await repo.record_meeting(lead, ev["id"], "fake", "b-1", now + timedelta(days=2),
                              now + timedelta(days=2, minutes=30), "ciso@example.com", "https://meet/x")
    journey = await repo.lead_journey(lead)
    assert journey["lead"]["email"] == "ciso@example.com" and journey["cold"]["status"] == "meeting_booked"
    types = [i["type"] for i in journey["items"]]
    assert sorted(types) == sorted(["cold_sent", "cold_scheduled", "inbound", "answer", "meeting"])
    assert types[0] == "cold_scheduled"            # newest first: the email still due in 3 days
    inbound = next(i for i in journey["items"] if i["type"] == "inbound")
    assert (inbound["source"], inbound["snippet"]) == ("cold", "Tell me more")
    unknown = await repo.lead_journey("00000000-0000-0000-0000-000000000000")
    assert unknown["lead"] is None and unknown["items"] == []

    # Timezone: only for an enrolled lead, nothing else changes.
    assert await repo.set_lead_timezone(lead, "Asia/Dhaka") is True
    assert (await repo.lead_for_step(lead))["timezone"] == "Asia/Dhaka"
    assert await repo.set_lead_timezone("00000000-0000-0000-0000-000000000000", "UTC") is False
    assert await pg.fetchval("select status from cold_email.enrollments where lead_id=$1::uuid", lead) == "meeting_booked"


@pytest.mark.anyio
async def test_campaigns(database, monkeypatch):
    """0017: audience, enrolling into a campaign, start / pause / end, results,
    and the sender holding a paused campaign's emails."""
    from app import repository as repo, settings_store
    from app.config import get_settings
    from app.workers import sender

    pg = database
    await _seed(pg)
    await pg.execute("update public.prospects set industry='Healthcare', country='United States' where lead_id='L-1'")
    await pg.execute("insert into public.prospects (lead_id, title, company_name, industry) "
                     "values ('L-5', 'Chief Information Security Officer', 'Kim Co', 'Finance')")

    cid = await repo.campaign_save(None, "Q4 healthcare", {"titles": ["CISO"], "industries": ["health"]},
                                   {"angle": "HIPAA audits", "banned_claims": ["guaranteed"]}, False, "me@x")
    c = await repo.campaign_get(cid)
    assert (c["status"], c["playbook"]["angle"]) == ("draft", "HIPAA audits")

    # Audience: title AND industry; enrolled, DNC and no-email leads are left out.
    leads, total = await repo.campaign_audience(c["audience"], CONTACTABLE)
    assert (total, [l["lead_ref"] for l in leads]) == (1, ["L-1"])
    wide, _ = await repo.campaign_audience({"titles": ["chief information", "ciso"]}, CONTACTABLE)
    assert sorted(l["lead_ref"] for l in wide) == ["L-1", "L-5"]

    # Enrolling joins the campaign in the same step; General leads have none.
    assert (await repo.campaign_enroll(cid, "L-1", CONTACTABLE, True))[0] == "enrolled"
    assert (await repo.enroll_lead("L-5", CONTACTABLE, True))[0] == "enrolled"
    l1 = str(await pg.fetchval("select id from public.leads where lead_id='L-1'"))
    l5 = str(await pg.fetchval("select id from public.leads where lead_id='L-5'"))
    assert (await repo.campaign_for_lead(l1))["name"] == "Q4 healthcare"
    assert await repo.campaign_for_lead(l5) is None
    assert (await repo.campaign_enroll(cid, "L-1", CONTACTABLE, True))[0] == "already_in_campaign"
    assert (await repo.campaign_audience(c["audience"], CONTACTABLE))[1] == 0

    # A campaign not started holds its emails (not even claimed, so they never
    # block anyone else); General sends.
    monkeypatch.setattr(get_settings(), "dry_run", True)
    monkeypatch.setattr(settings_store, "_cache", {}, raising=False)
    now = datetime.now(timezone.utc)
    for lead in (l1, l5):
        await repo.store_sequence(lead, "ciso", "keyword", "g", "m",
                                  [{"step_number": 1, "subject": "s1", "body": "b1"},
                                   {"step_number": 2, "subject": "s2", "body": "b2"}],
                                  [now - timedelta(minutes=5), now + timedelta(days=3)])
    stats = await sender.send_now()
    assert (stats["sent"], stats.get("deferred_campaign")) == (1, None)
    assert await repo.claim_due_steps(10) == []      # held, not merely deferred
    status = lambda lead, step: pg.fetchval(  # noqa: E731
        "select status from cold_email.emails where lead_id=$1::uuid and step_number=$2"
        " order by version desc limit 1", lead, step)
    assert await status(l5, 1) == "sent" and await status(l1, 1) == "pending"

    # Start: the held emails move so the first is due now, keeping their spacing.
    await pg.execute("update cold_email.emails set due_at = due_at - interval '2 days' where lead_id=$1::uuid", l1)
    before = await pg.fetch("select step_number, due_at from cold_email.emails where lead_id=$1::uuid"
                            " and status='pending' order by step_number", l1)
    assert await repo.campaign_set_status(cid, "active") == 0
    after = await pg.fetch("select step_number, due_at from cold_email.emails where lead_id=$1::uuid"
                           " and status='pending' order by step_number", l1)
    assert after[1]["due_at"] - after[0]["due_at"] == before[1]["due_at"] - before[0]["due_at"]
    assert abs((after[0]["due_at"] - datetime.now(timezone.utc)).total_seconds()) < 60
    # Pause is only for a running campaign.
    assert (await repo.campaign_get(cid))["started_at"] is not None
    assert (await sender.send_now())["sent"] == 1 and await status(l1, 1) == "sent"
    assert await repo.campaign_set_status(cid, "paused") == 0
    assert await repo.campaign_set_status(cid, "paused") == -1

    # Results per campaign, General separately.
    await repo.record_inbox_event(str(await pg.fetchval("select id from cold_email.inboxes limit 1")), l1,
                                  "reply", "ciso@example.com", "o@x", "Re: s1", "<r@x>", None, "yes", now)
    await pg.execute("update cold_email.inbox_events set category='interested' where lead_id=$1::uuid", l1)
    results = {str(r["campaign_id"]) if r["campaign_id"] else None: r for r in await repo.campaign_results()}
    assert (results[cid]["leads"], results[cid]["emails_sent"], results[cid]["interested"]) == (1, 1, 1)
    assert (results[None]["leads"], results[None]["emails_sent"], results[None]["replied"]) == (1, 1, 0)

    # End: stops the campaign's sequences (not General's), and stays ended.
    await pg.execute("update cold_email.enrollments set status='sequence_ready' where lead_id=$1::uuid", l1)
    assert await repo.campaign_set_status(cid, "ended") == 1
    assert await pg.fetchval("select status from cold_email.enrollments where lead_id=$1::uuid", l1) == "stopped"
    assert await status(l1, 2) == "cancelled" and await status(l5, 2) == "pending"
    assert await repo.campaign_set_status(cid, "active") == -1
    assert await repo.campaign_save(cid, "renamed", {}, {}, False, "me@x") is None
    assert (await repo.campaign_enroll(cid, "L-7", CONTACTABLE, True))[0] == "campaign_not_open"
    # Names are unique (case-insensitive).
    with pytest.raises(Exception):
        await repo.campaign_save(None, "q4 HEALTHCARE", {}, {}, False, "me@x")


async def test_several_campaigns_per_lead(database, monkeypatch):
    """0021: resources and own send days are saved; a lead already in a
    sequence joins a second campaign; holding and ending follow every one of
    the lead's campaigns."""
    from app import campaigns, repository as repo, settings_store
    from app.config import get_settings
    from app.workers import sender

    pg = database
    await _seed(pg)
    res = [{"id": "r1", "title": "BB guideline explainer", "url": "https://x.example/bb",
            "kind": "blog", "summary": "What it asks for."}]
    a = await repo.campaign_save(None, "Banks BD", {"countries": ["Bangladesh"]}, {"angle": "BB guideline"},
                                 False, "me@x", resources=res, library_ids=["lib1"], step_gaps=[0, 2, 5])
    b = await repo.campaign_save(None, "Q4 push", {}, {"offer": "baseline test"}, False, "me@x")
    ca = await repo.campaign_get(a)
    assert (ca["resources"][0]["url"], ca["library_ids"], ca["step_gaps"]) == ("https://x.example/bb", ["lib1"], [0, 2, 5])
    assert (await repo.campaign_get(b))["step_gaps"] is None

    assert (await repo.campaign_enroll(a, "L-7", CONTACTABLE, True))[0] == "enrolled"
    l7 = str(await pg.fetchval("select id from public.leads where lead_id='L-7'"))
    # In a sequence already: listed for the other campaign, and joins it.
    leads, _ = await repo.campaign_audience({}, CONTACTABLE, 50, 0, campaign_id=b, include_enrolled=True)
    row = next(l for l in leads if l["lead_ref"] == "L-7")
    assert (row["in_sequence"], row["campaigns"]) == (True, ["Banks BD"])
    # Not listed again for the campaign it is already in.
    in_a, _ = await repo.campaign_audience({}, CONTACTABLE, 50, 0, campaign_id=a, include_enrolled=True)
    assert all(l["lead_ref"] != "L-7" for l in in_a)
    assert (await repo.campaign_enroll(b, "L-7", CONTACTABLE, True))[0] == "added_to_campaign"
    assert [c["name"] for c in await repo.campaigns_for_lead(l7)] == ["Banks BD", "Q4 push"]
    ctx = await campaigns.for_lead(l7)
    assert (ctx.playbook["angle"], ctx.playbook["offer"], ctx.step_gaps) == ("BB guideline", "baseline test", [0, 2, 5])
    assert ctx.status == "held"

    # Held while neither runs; sends once either one runs.
    monkeypatch.setattr(get_settings(), "dry_run", True)
    monkeypatch.setattr(settings_store, "_cache", {}, raising=False)
    now = datetime.now(timezone.utc)
    await repo.store_sequence(l7, "it", "keyword", "g", "m",
                              [{"step_number": 1, "subject": "s1", "body": "b1"},
                               {"step_number": 2, "subject": "s2", "body": "b2"}],
                              [now - timedelta(minutes=5), now + timedelta(days=3)])
    assert await repo.claim_due_steps(10) == []
    assert await repo.campaign_set_status(b, "active") == 0
    assert (await sender.send_now())["sent"] == 1

    # Ending one campaign leaves the sequence to the other; ending the last stops it.
    await repo.campaign_set_status(a, "active")
    assert await repo.campaign_set_status(a, "ended") == 0
    assert await pg.fetchval("select status from cold_email.enrollments where lead_id=$1::uuid", l7) != "stopped"
    assert await repo.campaign_set_status(b, "ended") == 1
    assert await pg.fetchval("select status from cold_email.enrollments where lead_id=$1::uuid", l7) == "stopped"
    # A stopped lead cannot join another campaign.
    c = await repo.campaign_save(None, "Later", {}, {}, False, "me@x")
    assert (await repo.campaign_enroll(c, "L-7", CONTACTABLE, True))[0] == "not_active (stopped)"


async def test_deliverability_and_held_emails(database):
    """0022: statistics per campaign and step, clicked links, problems,
    automatic pause holding unsent emails, and releasing them."""
    import json
    from app import repository as repo

    pg = database
    await _seed(pg)
    cid = await repo.campaign_save(None, "Banks BD", {}, {}, False, "me@x")
    await repo.campaign_set_status(cid, "active")
    assert (await repo.campaign_enroll(cid, "L-7", CONTACTABLE, True))[0] == "enrolled"
    assert (await repo.enroll_lead("L-5", CONTACTABLE, True))[0] == "enrolled"
    l7 = str(await pg.fetchval("select id from public.leads where lead_id='L-7'"))
    l5 = str(await pg.fetchval("select id from public.leads where lead_id='L-5'"))
    now = datetime.now(timezone.utc)
    for lead in (l7, l5):
        await repo.store_sequence(lead, "ciso", "keyword", "g", "m",
                                  [{"step_number": n, "subject": f"s{n}", "body": f"b{n}"} for n in (1, 2, 3)],
                                  [now - timedelta(days=2), now - timedelta(minutes=5), now + timedelta(days=3)])
        await pg.execute("update cold_email.emails set status='sent', sent_at=now()-interval '1 day', message_id=$2"
                         " where lead_id=$1::uuid and step_number=1", lead, f"<m-{lead}>")
    for lead, event, link, reason in ((l7, "delivered", None, None), (l7, "clicked", "https://x/bb", None),
                                      (l5, "invalid", None, "mailbox does not exist")):
        await repo.record_email_event(f"<m-{lead}>", "x@y", event, link, reason, now)

    since = now - timedelta(days=14)
    report = await repo.deliverability_report(since)
    assert (report["totals"]["sent"], report["totals"]["bounced"], report["totals"]["invalid"]) == (2, 1, 1)
    by_name = {c["name"]: c for c in report["by_campaign"]}
    assert (by_name["Banks BD"]["sent"], by_name["Banks BD"]["clicked"]) == (1, 1)
    assert (by_name["General"]["sent"], by_name["General"]["bounced"]) == (1, 1)
    assert [s["step"] for s in report["by_step"]] == [1]
    assert [(l["link"], l["clicks"], l["campaigns"]) for l in await repo.link_clicks(since)] == [("https://x/bb", 1, ["Banks BD"])]
    [problem] = await repo.delivery_problems(since, ["invalid"])
    assert (problem["reason"], problem["step_number"]) == ("mailbox does not exist", 1)

    # Pause: the campaign's unsent emails are held, and so are the ones after them.
    assert await repo.campaign_auto_pause(cid, "bounce rate 50%") == 2
    assert (await repo.campaign_get(cid))["paused_reason"] == "bounce rate 50%"
    held, total = await repo.review_queue("held")
    assert total == 2 and {h["step_number"] for h in held} == {2, 3}
    await repo.campaign_set_status(cid, "active")
    assert (await repo.campaign_get(cid))["paused_reason"] is None
    claimed = await repo.claim_due_steps(10)
    assert {str(c["lead_id"]) for c in claimed} == {l5}          # still held for the campaign's lead
    await pg.execute("update cold_email.emails set status='pending', locked_at=null where status='sending'")
    step2 = next(h for h in held if h["step_number"] == 2)
    assert await repo.release_email(str(step2["id"]), "new subject", None, "me@x")
    assert [(c["step_number"], c["subject"]) for c in await repo.claim_due_steps(10)
            if str(c["lead_id"]) == l7] == [(2, "new subject")]
    # A failed email comes back with fresh attempts.
    await pg.execute("update cold_email.emails set status='failed', last_error='550' where lead_id=$1::uuid and step_number=3", l5)
    [failed], _ = await repo.review_queue("failed")
    assert await repo.release_email(str(failed["id"]), None, None, "me@x")
    assert json.loads(json.dumps(dict(await pg.fetchrow(
        "select status, attempts, last_error from cold_email.emails where id=$1", failed["id"])))) == \
        {"status": "pending", "attempts": 0, "last_error": None}


async def test_cold_overview_and_campaign_leads(database):
    """0023: statistics for all cold email or one campaign, and its lead list."""
    from app import repository as repo

    pg = database
    await _seed(pg)
    cid = await repo.campaign_save(None, "Banks BD", {}, {}, False, "me@x")
    assert (await repo.campaign_enroll(cid, "L-7", CONTACTABLE, True))[0] == "enrolled"
    assert (await repo.enroll_lead("L-5", CONTACTABLE, True))[0] == "enrolled"
    l7 = str(await pg.fetchval("select id from public.leads where lead_id='L-7'"))
    l5 = str(await pg.fetchval("select id from public.leads where lead_id='L-5'"))
    now = datetime.now(timezone.utc)
    for lead in (l7, l5):
        await repo.store_sequence(lead, "ciso", "keyword", "g", "m",
                                  [{"step_number": n, "subject": f"s{n}", "body": "b"} for n in (1, 2)],
                                  [now - timedelta(days=2), now + timedelta(days=3)])
        await pg.execute("update cold_email.emails set status='sent', sent_at=now()-interval '2 days'"
                         " where lead_id=$1::uuid and step_number=1", lead)
    inbox = str(await pg.fetchval("select id from cold_email.inboxes limit 1"))
    await repo.record_inbox_event(inbox, l7, "reply", "x@y", "o@x", "Re: s1", "<r@x>", None, "yes", now)

    since = now - timedelta(days=7)
    every = await repo.cold_overview(since)
    assert (every["totals"]["sent"], every["totals"]["replied"], every["totals"]["leads"]) == (2, 1, 2)
    assert len(every["by_day"]) == 8 and sum(d["sent"] for d in every["by_day"]) == 2
    one = await repo.cold_overview(since, cid)
    assert (one["totals"]["sent"], one["totals"]["replied"], one["totals"]["leads"]) == (1, 1, 1)
    assert [s["step"] for s in one["by_step"]] == [1]
    leads, total = await repo.campaign_lead_list(cid)
    assert total == 1 and leads[0]["emails_sent"] == 1 and leads[0]["last_reply_at"] is not None


@pytest.mark.anyio
async def test_research_and_meeting_outcomes(database):
    """0024: campaign insights, company research cache, no-show follow-up."""
    from app import repository as repo

    pg = database
    await _seed(pg)
    cid = await repo.campaign_save(None, "Banks BD", {}, {}, False, "me@x")
    assert await repo.campaign_set_insights(cid, None, "researching")
    assert not await repo.campaign_set_insights(cid, None, "researching")
    await repo.campaign_set_insights(cid, {"pain_points": ["audit evidence"]}, "ready")
    c = await repo.campaign_get(cid)
    assert (c["insights_status"], c["insights"]["pain_points"]) == ("ready", ["audit evidence"])

    await repo.company_research_save("Padma.com", "Padma", "padma.com", [{"kind": "funding"}], [], "ok")
    assert (await repo.company_research_get("padma.com", timedelta(days=14)))["signals"] == [{"kind": "funding"}]
    assert await repo.company_research_get("padma.com", timedelta(seconds=0)) is None

    assert (await repo.campaign_enroll(cid, "L-7", CONTACTABLE, True))[0] == "enrolled"
    l7 = str(await pg.fetchval("select id from public.leads where lead_id='L-7'"))
    mid = str(await pg.fetchval(
        "insert into cold_email.meetings (lead_id, provider, external_id, start_at, attendee_email)"
        " values ($1::uuid, 'fake', 'm1', now() - interval '1 hour', 'dhaka@example.com') returning id", l7))
    assert await repo.set_meeting_outcome(mid, "no_show", "me@x")
    assert [str(m["id"]) for m in await repo.meetings_noshow_due(0)] == [mid]
    assert await repo.meetings_noshow_due(10) == []
    assert await repo.mark_noshow_followup(mid, True)
    assert not await repo.mark_noshow_followup(mid, True)
    stats = await repo.cold_overview(datetime.now(timezone.utc) - timedelta(days=7), cid)
    assert stats["meeting_outcomes"]["no_show"] == 1 and stats["meeting_outcomes"]["followups_sent"] == 1

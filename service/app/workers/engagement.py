"""Brevo engagement sync: what happened to the emails we sent through Brevo.

Every few minutes the transactional event log (GET /v3/smtp/statistics/events,
the last 2 days, so a missed run is caught up) is read and each event about
one of our emails (matched by Message-ID: cold step, nurture email or reply
answer) is stored once (0019's email_events). The Lead Journey shows them.

Brevo returns the whole two days every time, mostly events already handled
(or not ours at all). Each event goes to the database once: the worker
remembers what it has handled, and after a restart skips events older than
the last run (an hour of overlap catches late arrivals).

A new event can also act:
  hard bounce / invalid / blocked  the address is suppressed, the sequence stops
                                   (invalid: the address does not exist)
  spam complaint                   suppressed, the sequence stops, lead marked DNC
  unsubscribed                     suppressed, the sequence stops
Suppression also ends Email Nurture at its next send. Opens and clicks only
come in while open/click tracking is on in Brevo; bounces and complaints
always do.

Only runs with MAIL_SENDER=brevo.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

import httpx

from app import repository as repo, settings_store
from app.config import get_settings

log = logging.getLogger(__name__)

PAGE = 2500
MAX_PAGES = 8
LOOKBACK_DAYS = 2
SEEN_KEY = "engagement_seen_at"
OVERLAP = timedelta(hours=1)

# (messageId, event, time) of every event already sent to the database.
_handled: set[tuple[str, str, datetime]] = set()

# Brevo's event names -> ours. Anything else ("requests", "error") is skipped.
EVENTS = {
    "delivered": "delivered",
    "opened": "opened",
    "uniqueopened": "opened",
    "loadedbyproxy": "opened",
    "clicks": "clicked",
    "click": "clicked",
    "softbounces": "soft_bounce",
    "softbounce": "soft_bounce",
    "hardbounces": "hard_bounce",
    "hardbounce": "hard_bounce",
    "invalid": "invalid",          # the address does not exist
    "blocked": "blocked",
    "spam": "spam",
    "complaint": "spam",
    "unsubscribed": "unsubscribed",
    "deferred": "deferred",
}


def _when(value: Any) -> Optional[datetime]:
    try:
        at = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return at if at.tzinfo else at.replace(tzinfo=timezone.utc)


async def fetch_events(client: httpx.AsyncClient, api_key: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for page in range(MAX_PAGES):
        resp = await client.get(
            "/v3/smtp/statistics/events",
            params={"days": LOOKBACK_DAYS, "limit": PAGE, "offset": page * PAGE, "sort": "desc"},
            headers={"api-key": api_key, "accept": "application/json"},
        )
        if resp.status_code >= 400:
            raise RuntimeError(f"Brevo events {resp.status_code}: {resp.text[:300]}")
        batch = (resp.json() or {}).get("events") or []
        out.extend(batch)
        if len(batch) < PAGE:
            break
    return out


async def act(event: str, email: str, lead_id: Optional[str]) -> Optional[str]:
    """What a new bounce, complaint or unsubscribe does. Returns a label."""
    if event in ("hard_bounce", "blocked", "invalid"):
        await repo.suppress(email, "hard_bounce")
        if lead_id:
            why = {"invalid": "address does not exist (Brevo)", "blocked": "blocked by Brevo"}.get(
                event, "hard bounce (Brevo)")
            await repo.cancel_sequence(lead_id, "bounced", why)
        return "stopped_bounce"
    if event == "spam":
        await repo.suppress(email, "complaint")
        if lead_id:
            await repo.cancel_sequence(lead_id, "unsubscribed", "marked our email as spam (Brevo)")
            await repo.mark_dnc(lead_id)
        return "stopped_spam"
    if event == "unsubscribed":
        await repo.suppress(email, "unsubscribed")
        if lead_id:
            await repo.cancel_sequence(lead_id, "unsubscribed", "unsubscribed (Brevo)")
        return "stopped_unsubscribe"
    return None


async def run_once(transport: Optional[httpx.AsyncBaseTransport] = None) -> dict[str, int]:
    s = get_settings()
    if s.mail_sender != "brevo" or not s.brevo_api_key:
        return {}
    async with httpx.AsyncClient(base_url=s.brevo_base_url, timeout=30, transport=transport) as client:
        events = await fetch_events(client, s.brevo_api_key)

    now = datetime.now(timezone.utc)
    seen_at = _when(await settings_store.get(SEEN_KEY)) if not _handled else None
    _handled.difference_update({k for k in _handled if k[2] < now - timedelta(days=LOOKBACK_DAYS + 1)})

    stats: dict[str, int] = {}
    for ev in events:
        kind = EVENTS.get(str(ev.get("event") or "").replace("_", "").lower())
        message_id, at = ev.get("messageId"), _when(ev.get("date"))
        if not kind or not message_id or at is None:
            continue
        key = (message_id, kind, at)
        if key in _handled or (seen_at and at < seen_at - OVERLAP):
            continue
        result = await repo.record_email_event(message_id, ev.get("email"), kind, ev.get("link"),
                                               ev.get("reason"), at)
        _handled.add(key)
        if result.get("outcome") != "new":
            continue
        stats[kind] = stats.get(kind, 0) + 1
        try:
            done = await act(kind, (ev.get("email") or "").lower(), result.get("lead_id"))
        except Exception:
            log.exception("engagement: acting on %s for %s failed", kind, ev.get("email"))
            done = "failed"
        if done:
            stats[done] = stats.get(done, 0) + 1
            log.info("engagement: %s for %s -> %s", kind, ev.get("email"), done)
    try:
        await settings_store.set_value(SEEN_KEY, now.isoformat(), "When the Brevo engagement sync last ran.")
    except Exception as exc:
        log.warning("engagement: could not save %s (%s)", SEEN_KEY, exc)
    if stats:
        log.info("Brevo engagement: %s", stats)
    return stats

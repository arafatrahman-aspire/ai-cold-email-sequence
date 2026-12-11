"""Reads operator-tunable settings out of the ``cold_email.settings`` table.

Values are cached for half an hour so worker ticks do not hit the database
every time. A change saved through the console (set_value) refreshes the cache
at once; one made directly in the database takes effect within 30 minutes.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from app import regions, repository as repo

log = logging.getLogger(__name__)

_CACHE_TTL_SECONDS = 1800.0
_cache: dict[str, Any] = {}
_rows: list[dict[str, Any]] = []  # the full rows, for the console's settings list
_cache_loaded_at: float = 0.0

DEFAULTS: dict[str, Any] = {
    "business_hours": {"start_hour": 9, "end_hour": 17, "weekdays": [0, 1, 2, 3, 4]},
    "business_hours_by_region": {},
    "step_gaps_business_days": [0, 3, 7, 12],
    "default_daily_cap": 15,
    "intake_batch_size": 10,
    "send_batch_size": 25,
    "max_send_attempts": 3,
    "sequence_enabled": True,
    "llm_max_body_chars": 2200,
    "llm_min_body_chars": 120,
    "contactable_lead_statuses": ["New", "No Answer", "Busy", "Call Later", "In Progress"],
    "skip_if_in_email_nurture": True,
    "reply_alert_email": "",
    # Campaign health (app/deliverability.py): over the last window_days, once
    # a campaign has sent min_sent emails, a bounce rate (hard bounce, invalid
    # address, blocked) or spam-complaint rate above these pauses it, holds its
    # unsent emails for review and sends an alert.
    "deliverability": {
        "auto_pause": True, "window_days": 14, "min_sent": 20,
        "max_bounce_rate": 0.05, "max_spam_rate": 0.003,
    },
    "triage": {
        "enabled": True,
        "auto_send_delay_minutes": 120,
        "auto_send_kinds": [
            "meeting_offer", "booking_confirmation", "slot_unavailable",
            "objection_reply", "not_now_ack", "referral_ack", "referral_ask",
        ],
        "min_confidence": 0.7,
        "not_now_days": 60,
        "ooo_default_days": 7,
        "context_messages": 4,
        # reminder_hours: the reminder email goes this long before a meeting (0 = off).
        # noshow_email: a meeting marked "no-show" gets a short reschedule
        # email, noshow_grace_minutes after the click (time to undo it).
        "meeting": {"slots_to_offer": 2, "days_ahead": 7, "min_notice_hours": 12, "reminder_hours": 24,
                    "noshow_email": True, "noshow_grace_minutes": 10},
    },
    # How every email looks (app/mail/templates.py). The sender's name is the
    # inbox's display name unless "name" is set here.
    "email_style": {
        "name": "", "title": "", "company": "Aspire Tech", "website": "", "phone": "", "address": "",
        "sign_off": "Best,",
        "opt_out": "Not the right time? Just reply \"no thanks\" and I won't follow up.",
        "accent": "#2563eb", "html": True,
        # Cold emails and answers: "plain" (a bare personal email) or "card".
        "layout": "plain",
        # The List-Unsubscribe header on cold emails. Gmail shows it as an
        # "Unsubscribe" button and files the mail as bulk (Promotions); the
        # opt-out line in the body still lets people say no. Nurture always
        # sends its own unsubscribe link and header.
        "unsubscribe_header": False,
    },
    # Reply triage's answer library: [{"id", "title", "text"}], written by
    # marketing; the AI reuses this wording when a reply asks the same thing.
    "triage_snippets": [],
    # Email Nurture: stored overrides only; defaults in app.nurture.options
    # and app.nurture.content.
    "nurture": {},
    "nurture_briefs": {},
    "nurture_fallbacks": {},
    "nurture_resources": [],
    # Web research (app/research.py, needs SERPAPI_API_KEY): recent news about
    # a lead's company before email 1, cached per company for cache_days;
    # news older than max_age_months is ignored (regulations: 3x as long).
    "research": {"company_news": True, "cache_days": 14, "max_age_months": 12},
    # When lead scores were last checked (None until the first check).
    "nurture_scores_seen_at": None,
    # When the Brevo engagement sync last ran (None until the first run).
    "engagement_seen_at": None,
}


async def refresh() -> None:
    """Reload the cache from the database.

    A failure here is not fatal: callers fall back to the last known values, or
    to DEFAULTS. A transient database blip should slow the system down, not
    crash a worker tick.
    """
    global _cache, _rows, _cache_loaded_at
    try:
        rows = await repo.get_settings()
    except Exception as exc:
        log.warning("could not refresh cold_email.settings (%s); using cached/default values", exc)
        # Retry in a minute so a hard outage does not turn every settings
        # read into a failed query.
        _cache_loaded_at = time.monotonic() - _CACHE_TTL_SECONDS + 60.0
        return
    _cache = {r["key"]: r["value"] for r in rows}
    _rows = [dict(r) for r in rows]
    _cache_loaded_at = time.monotonic()


async def all_rows() -> list[dict[str, Any]]:
    """Every stored setting (key, value, description, updated_at), from the
    cache. Until the first successful load, straight from the database, so a
    database error reaches the caller rather than an empty list."""
    if time.monotonic() - _cache_loaded_at > _CACHE_TTL_SECONDS:
        await refresh()
    if not _rows:
        return await repo.get_settings()
    return [dict(r) for r in _rows]


async def get(key: str) -> Any:
    if time.monotonic() - _cache_loaded_at > _CACHE_TTL_SECONDS:
        await refresh()
    if key in _cache:
        return _cache[key]
    if key in DEFAULTS:
        return DEFAULTS[key]
    raise KeyError(f"unknown setting: {key}")


async def set_value(key: str, value: Any, description: str | None = None) -> None:
    await repo.set_setting(key, value, description)
    _cache[key] = value
    # The same change set_setting made to the row. Nothing loaded yet: the
    # next read loads every row, this one included.
    if not _rows:
        return
    row = next((r for r in _rows if r["key"] == key), None)
    if row is None:
        row = {"key": key, "description": None}
        _rows.append(row)
        _rows.sort(key=lambda r: r["key"])
    row["value"] = value
    if description is not None:
        row["description"] = description
    row["updated_at"] = datetime.now(timezone.utc).isoformat()


@dataclass(frozen=True)
class BusinessHours:
    start_hour: int
    end_hour: int
    weekdays: tuple[int, ...]  # 0 = Monday


def hours_for_timezone(
    default: dict[str, Any], by_region: dict[str, Any], timezone_name: str | None
) -> BusinessHours:
    """The business-hours window for a lead in ``timezone_name``.

    A regional entry (timezone key first, then the zone's country code) only
    replaces the fields it sets; everything else comes from ``default``.
    """
    raw = dict(default or {})
    by_region = by_region or {}
    country = regions.country_for_timezone(timezone_name)
    override = by_region.get(timezone_name or "") or by_region.get(country or "")
    if isinstance(override, dict):
        raw.update(override)
    return BusinessHours(
        start_hour=int(raw.get("start_hour", 9)),
        end_hour=int(raw.get("end_hour", 17)),
        weekdays=tuple(int(d) for d in raw.get("weekdays", [0, 1, 2, 3, 4])),
    )


async def business_hours(timezone_name: str | None = None) -> BusinessHours:
    """Business hours for a lead's timezone (the default window if None)."""
    return hours_for_timezone(
        await get("business_hours"),
        await get("business_hours_by_region"),
        timezone_name,
    )


async def step_gaps() -> list[int]:
    return [int(g) for g in await get("step_gaps_business_days")]


async def contactable_statuses() -> list[str]:
    return [str(x) for x in await get("contactable_lead_statuses")]


async def email_style() -> dict[str, Any]:
    """The email design settings over their defaults; never fails."""
    try:
        stored = await get("email_style")
    except Exception:
        stored = {}
    return {**DEFAULTS["email_style"], **(stored if isinstance(stored, dict) else {})}


async def deliverability_config() -> dict[str, Any]:
    """Campaign-health thresholds over their defaults; never fails."""
    try:
        stored = await get("deliverability")
    except Exception:
        stored = {}
    return {**DEFAULTS["deliverability"], **(stored if isinstance(stored, dict) else {})}


async def triage_snippets() -> list[dict[str, Any]]:
    """The answer library; never fails (an empty library changes nothing)."""
    try:
        value = await get("triage_snippets")
    except Exception:
        return []
    return [s for s in (value or []) if isinstance(s, dict) and s.get("title") and s.get("text")]


async def triage_config() -> dict[str, Any]:
    """The triage setting merged over its defaults (one level deep for 'meeting')."""
    default = DEFAULTS["triage"]
    stored = await get("triage")
    stored = stored if isinstance(stored, dict) else {}
    merged = {**default, **stored}
    merged["meeting"] = {**default["meeting"], **(stored.get("meeting") or {})}
    return merged

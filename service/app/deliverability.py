"""Deliverability: campaign health, automatic pause, alerts.

After every Brevo engagement sync, each campaign's emails of the last
``window_days`` are checked (0022's deliverability_report):

  bounce rate  (hard bounce + address does not exist + blocked) / sent
  spam rate    spam complaints / sent

Once a campaign has sent ``min_sent`` emails, a rate above its limit pauses
the campaign (``auto_pause``), holds its unsent emails for a person to review
(Drafts -> Held), and emails the alert address. Leads in General (no
campaign) cannot be paused this way: they only raise the alert. The console
shows the same health on the Deliverability page and in a banner.

Below ``min_sent`` the numbers are too small to judge: a problem shows as a
warning only.
"""

from __future__ import annotations

import logging
import os
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from app import repository as repo
from app import settings_store

log = logging.getLogger(__name__)

ALERT_EVERY_SECONDS = 24 * 3600
_last_alert: dict[str, float] = {}


def rate(part: Any, whole: Any) -> float:
    whole = int(whole or 0)
    return (int(part or 0) / whole) if whole else 0.0


def health(row: dict[str, Any], cfg: dict[str, Any]) -> dict[str, Any]:
    """{status: ok | warning | critical, bounce_rate, spam_rate, reasons}."""
    sent = int(row.get("sent") or 0)
    bounce, spam = rate(row.get("bounced"), sent), rate(row.get("spam"), sent)
    max_bounce, max_spam = float(cfg["max_bounce_rate"]), float(cfg["max_spam_rate"])
    reasons: list[str] = []
    if bounce > max_bounce:
        reasons.append(f"{bounce:.1%} of emails bounced or went to addresses that do not exist "
                       f"(limit {max_bounce:.1%})")
    if spam > max_spam:
        reasons.append(f"{spam:.1%} of emails were marked as spam (limit {max_spam:.1%})")
    enough = sent >= int(cfg["min_sent"])
    status = "critical" if reasons and enough else "warning" if reasons else "ok"
    if status == "ok" and (int(row.get("held") or 0) or int(row.get("failed") or 0)):
        status = "warning"
        reasons.append(f"{int(row.get('held') or 0)} held and {int(row.get('failed') or 0)} failed "
                       "email(s) wait for review")
    elif status == "warning" and not enough:
        reasons.append(f"only {sent} sent so far: too few to pause on (needs {int(cfg['min_sent'])})")
    return {"status": status, "bounce_rate": bounce, "spam_rate": spam, "reasons": reasons,
            "open_rate": rate(row.get("opened"), row.get("delivered") or sent),
            "click_rate": rate(row.get("clicked"), row.get("delivered") or sent),
            "reply_rate": rate(row.get("replied"), sent)}


def since(cfg: dict[str, Any], now: Optional[datetime] = None) -> datetime:
    return (now or datetime.now(timezone.utc)) - timedelta(days=int(cfg["window_days"]))


async def _alert(key: str, subject: str, body: str) -> bool:
    """Email the alert address, at most once a day per key. Never raises."""
    now = time.monotonic()
    if now - _last_alert.get(key, -ALERT_EVERY_SECONDS) < ALERT_EVERY_SECONDS:
        return False
    to = str(await settings_store.get("reply_alert_email") or "").strip()
    if not to:
        log.warning("deliverability alert not sent (no alert address in Settings): %s", subject)
        return False
    try:
        from app.nurture import alerts  # its internal-mail sender
        await alerts.send_internal(to, f"[Outreach] {subject}", body)
        _last_alert[key] = now
        return True
    except Exception:
        log.exception("could not send deliverability alert: %s", subject)
        return False


def _console(path: str) -> str:
    base = os.environ.get("APP_PUBLIC_URL", "").rstrip("/")
    return f"\n\nOpen in the console: {base}/#{path}" if base else ""


async def check(now: Optional[datetime] = None) -> dict[str, int]:
    """Pause campaigns over the limits and send alerts. Returns counts."""
    cfg = await settings_store.deliverability_config()
    report = await repo.deliverability_report(since(cfg, now))
    stats = {"paused": 0, "held": 0, "alerts": 0}
    for row in report.get("by_campaign") or []:
        h = health(row, cfg)
        if h["status"] != "critical":
            continue
        name, cid = row.get("name") or "General", row.get("campaign_id")
        reason = "; ".join(r for r in h["reasons"] if "too few" not in r)
        numbers = (f"Last {cfg['window_days']} days: {row.get('sent')} sent, {row.get('bounced')} bounced "
                   f"({row.get('invalid')} to addresses that do not exist), {row.get('spam')} marked as spam.")
        if cid and row.get("status") == "active" and cfg.get("auto_pause", True):
            held = await repo.campaign_auto_pause(str(cid), reason)
            if held < 0:
                continue
            stats["paused"] += 1
            stats["held"] += held
            log.warning("campaign %s paused for deliverability: %s (%d emails held)", name, reason, held)
            if await _alert(f"pause:{cid}", f'Campaign "{name}" was paused: {reason}',
                            f'The campaign "{name}" was paused automatically because {reason}.\n\n{numbers}\n\n'
                            f"{held} unsent email(s) of its leads are held. Review and fix them (Drafts -> "
                            "Held), check the lead list for bad addresses, then resume the campaign."
                            + _console("outreach/drafts/held")):
                stats["alerts"] += 1
        elif not cid or row.get("status") == "active":
            if await _alert(f"warn:{cid or 'general'}", f'Deliverability problem in "{name}": {reason}',
                            f'Emails in "{name}" have a deliverability problem: {reason}.\n\n{numbers}\n\n'
                            "Nothing was paused" + (" (leads outside any campaign cannot be paused this way)"
                                                    if not cid else " (automatic pause is off in Settings)")
                            + ". Check the Deliverability page." + _console("outreach/deliverability")):
                stats["alerts"] += 1
    return stats


async def tick() -> dict[str, Any]:
    """The engagement job: read Brevo's events, then check campaign health."""
    from app.workers import engagement
    result: dict[str, Any] = dict(await engagement.run_once() or {})
    try:
        checked = await check()
        result.update({f"health_{k}": v for k, v in checked.items() if v})
    except Exception:
        log.exception("deliverability check failed")
    return result

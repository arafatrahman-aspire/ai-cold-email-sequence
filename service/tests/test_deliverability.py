"""Campaign health, automatic pause and the review checks."""

import asyncio

from app import deliverability, settings_store
from app.graph.validate import deliverability_warnings, email_problems

CFG = {"auto_pause": True, "window_days": 14, "min_sent": 20, "max_bounce_rate": 0.05, "max_spam_rate": 0.003}


def test_health_levels():
    assert deliverability.health({"sent": 100, "bounced": 2, "spam": 0}, CFG)["status"] == "ok"
    bad = deliverability.health({"sent": 100, "bounced": 8, "spam": 0}, CFG)
    assert bad["status"] == "critical" and "8.0%" in bad["reasons"][0]
    assert deliverability.health({"sent": 100, "bounced": 0, "spam": 1}, CFG)["status"] == "critical"
    # Too few emails to judge: a warning, not a pause.
    few = deliverability.health({"sent": 5, "bounced": 2}, CFG)
    assert few["status"] == "warning" and any("too few" in r for r in few["reasons"])
    # Held or failed emails waiting: a warning.
    assert deliverability.health({"sent": 50, "held": 3}, CFG)["status"] == "warning"


def _patch(monkeypatch, rows, cfg=CFG):
    calls = {"paused": [], "alerts": []}

    async def report(since):
        return {"by_campaign": rows}

    async def pause(cid, reason):
        calls["paused"].append((cid, reason))
        return 7

    async def alert(key, subject, body):
        calls["alerts"].append(subject)
        return True

    async def conf():
        return cfg

    monkeypatch.setattr(deliverability.repo, "deliverability_report", report)
    monkeypatch.setattr(deliverability.repo, "campaign_auto_pause", pause)
    monkeypatch.setattr(deliverability, "_alert", alert)
    monkeypatch.setattr(settings_store, "deliverability_config", conf)
    return calls


def test_check_pauses_bad_running_campaign_and_alerts(monkeypatch):
    calls = _patch(monkeypatch, [
        {"campaign_id": "c1", "name": "Banks BD", "status": "active", "sent": 40, "bounced": 6, "invalid": 4, "spam": 0},
        {"campaign_id": "c2", "name": "Fine", "status": "active", "sent": 40, "bounced": 0, "spam": 0},
        {"campaign_id": "c3", "name": "Already paused", "status": "paused", "sent": 40, "bounced": 9, "spam": 0},
        {"campaign_id": None, "name": "General", "status": "active", "sent": 40, "bounced": 0, "spam": 1},
    ])
    stats = asyncio.run(deliverability.check())
    assert [c for c, _ in calls["paused"]] == ["c1"]
    assert stats == {"paused": 1, "held": 7, "alerts": 2}
    assert any("Banks BD" in s and "paused" in s for s in calls["alerts"])
    assert any("General" in s for s in calls["alerts"])


def test_check_alert_only_when_auto_pause_off(monkeypatch):
    calls = _patch(monkeypatch, [
        {"campaign_id": "c1", "name": "Banks BD", "status": "active", "sent": 40, "bounced": 6, "spam": 0},
    ], {**CFG, "auto_pause": False})
    asyncio.run(deliverability.check())
    assert calls["paused"] == [] and len(calls["alerts"]) == 1


def test_review_checks():
    good = "Most banks run phishing tests by hand.\n\nWould a short look be useful next week?"
    assert email_problems(2, "phishing tests", good, [], 20, 2000) == []
    assert any("link" in p for p in email_problems(2, "phishing tests", good + " https://x.y", [], 20, 2000))
    assert any("bans" in p for p in email_problems(2, "tests", good + " guaranteed", ["guaranteed"], 20, 2000))
    warn = deliverability_warnings("ACT NOW", "Click here for a FREE OFFER!!")
    assert any("spam-trigger" in w for w in warn) and any("capitals" in w for w in warn)
    assert any("exclamation" in w for w in warn)
    assert deliverability_warnings("phishing tests", good) == []

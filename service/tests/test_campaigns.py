"""Campaigns: merging several campaigns, resources in prompts, link rules."""

import asyncio

from app import campaigns
from app.graph.prompts import build_user_prompt, resources_section
from app.graph.validate import validate_node
from app.triage import drafting
from app.triage.drafting import DraftInput

LIB = [{"id": "lib1", "title": "Phishing benchmark 2026", "url": "https://aspire.example/bench",
        "description": "Click rates by industry.", "kind": "report"}]


def _c(name, status="active", **kw):
    return {"id": name, "name": name, "status": status, **kw}


def test_general_lead_has_empty_context():
    ctx = campaigns.merge([], LIB)
    assert ctx.status is None and not ctx.playbook and not ctx.resources and ctx.step_gaps is None


def test_merge_first_joined_wins_lists_combine():
    a = _c("Banks BD", playbook={"angle": "Bangladesh Bank cyber guideline", "proof": ["Used by 3 banks"],
                                 "banned_claims": ["guaranteed"]},
           resources=[{"title": "BB guideline explainer", "url": "https://aspire.example/bb",
                       "kind": "blog", "summary": "What the guideline asks for."}],
           step_gaps=[0, 2, 5, 9])
    b = _c("Q4 push", playbook={"angle": "year-end audits", "offer": "free baseline test",
                                "proof": ["used by 3 banks", "Cut clicks by half"],
                                "banned_claims": ["100% secure"]},
           library_ids=["lib1", "missing"], step_gaps=[0, 1])
    ctx = campaigns.merge([a, b], LIB)
    assert ctx.status == "active"
    assert ctx.playbook["angle"] == "Bangladesh Bank cyber guideline"
    assert ctx.playbook["offer"] == "free baseline test"
    assert ctx.playbook["proof"] == ["Used by 3 banks", "Cut clicks by half"]  # case-insensitive dedupe
    assert ctx.playbook["banned_claims"] == ["guaranteed", "100% secure"]
    assert [r["url"] for r in ctx.resources] == ["https://aspire.example/bb", "https://aspire.example/bench"]
    assert ctx.resources[1]["summary"] == "Click rates by industry."  # library description
    assert ctx.step_gaps == [0, 2, 5, 9]


def test_ended_campaigns_do_not_steer_and_status_rules():
    ended = _c("Old", "ended", playbook={"angle": "old angle"}, step_gaps=[0, 1, 2])
    paused = _c("Paused", "paused", playbook={"angle": "new angle"})
    ctx = campaigns.merge([ended, paused], [])
    assert ctx.status == "held"
    assert ctx.playbook["angle"] == "new angle" and ctx.step_gaps is None
    assert campaigns.merge([ended], []).status == "ended"
    assert campaigns.merge([ended, _c("Run")], []).status == "active"


def test_invalid_gaps_fall_back_to_default():
    assert campaigns.valid_gaps([0, 3, 3]) is None
    assert campaigns.valid_gaps([0, 91]) is None
    assert campaigns.valid_gaps([]) is None
    assert campaigns.valid_gaps([0, 4, 9]) == [0, 4, 9]


def test_resource_without_link_is_dropped():
    assert campaigns.resource_view({"title": "x", "url": "ftp://x"}) is None
    assert campaigns.resource_view({"title": "", "url": "https://x"}) is None


def test_cold_prompt_uses_resources_without_links():
    res = [{"title": "BB guideline explainer", "url": "https://aspire.example/bb", "kind": "case_study",
            "summary": "Three banks passed their audit."}]
    section = resources_section(res)
    assert "BB guideline explainer (case study): Three banks passed their audit." in section
    assert "https://" not in section and "Never include a link" in section
    lead = {"first_name": "Rahim", "company": "Dhaka Bank", "job_title": "CISO", "resources": res}
    assert "Campaign material" in build_user_prompt("ciso", lead, 4)
    assert "Campaign material" not in build_user_prompt("ciso", {**lead, "resources": []}, 4)


def _cold_state(body_extra=""):
    paras = ("Most banks I talk to run phishing simulations by hand and chase the results into a "
             "spreadsheet afterwards, which eats most of a week.\n\n"
             "We automate that end to end, so a test takes minutes and the report writes itself. "
             "Would a short look next week be useful?" + body_extra)
    emails = [{"step_number": n, "subject": f"phishing tests at the bank {n}",
               "body": ("Hi Rahim,\n\n" if n == 1 else "") + paras} for n in range(1, 5)]
    return {"lead": {"id": "t"}, "step_count": 4, "emails": emails, "draft_attempts": 1,
            "validation_errors": []}


def test_cold_email_with_link_is_rejected():
    assert asyncio.run(validate_node(_cold_state()))["status"] == "ok"
    result = asyncio.run(validate_node(_cold_state(" See https://aspire.example/bb")))
    assert any("contains a link" in e for e in result["validation_errors"])


def _draft(kind="objection_reply", **kw):
    base = dict(kind=kind, first_name="Rahim", sign_off="Alex", reply_subject="Re: hi",
                reply_body="We already have training.", slot_lines=[],
                resources=[{"title": "Case study", "url": "https://aspire.example/case", "kind": "case_study"},
                           {"title": "Blog", "url": "https://aspire.example/blog", "kind": "blog"}],
                proof=["Cut clicks by half"], banned_claims=["guaranteed"])
    base.update(kw)
    return DraftInput(**base)


def test_reply_may_link_one_given_resource():
    d = _draft()
    ok = "Hi Rahim,\n\nFair point. This short case study shows how one bank added it: https://aspire.example/case.\n\nAlex"
    assert drafting._ensure(ok, d)
    two = ok.replace("\n\nAlex", " Also https://aspire.example/blog\n\nAlex")
    assert drafting._ensure(two, d) is None
    made_up = ok.replace("https://aspire.example/case", "https://evil.example/x")
    assert drafting._ensure(made_up, d) is None


def test_resources_only_in_some_kinds_and_bans_apply():
    d = _draft(kind="not_now_ack")
    linked = "Hi Rahim,\n\nUnderstood. Here is something to read: https://aspire.example/case\n\nAlex"
    assert drafting._ensure(linked, d) is None
    assert "Material from our team" not in drafting._prompt(d)
    assert "Material from our team" in drafting._prompt(_draft())
    assert "Cut clicks by half" in drafting._prompt(_draft())
    banned = "Hi Rahim,\n\nFair point. Our results are guaranteed, honestly.\n\nAlex"
    assert drafting._ensure(banned, _draft()) is None


def test_booking_link_still_allowed():
    d = _draft(kind="meeting_offer", resources=[], booking_link="https://book.example/x")
    body = "Hi Rahim,\n\nThanks. What times suit you for a short call?\n\nAlex"
    assert "https://book.example/x" in drafting._ensure(body, d)

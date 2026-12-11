"""Web research (0024): SerpAPI results, checking findings, prompts, insights
edits, no-show email."""

import json
from datetime import date

import httpx
import pytest

from app import campaigns, research, search
from app.graph.prompts import build_user_prompt, insights_section, signals_section
from app.llm.base import Completion
from app.search import Result
from app.workers import reminders

TODAY = date(2026, 12, 7)
RESULTS = [
    Result("Phishing attacks on Bangladeshi banks rise", "https://www.thedailystar.net/a", "Banks report ...",
           "thedailystar.net", date(2026, 10, 20)),
    Result("Padma Bank appoints new CISO", "https://tbsnews.net/b", "Padma Bank PLC named ...",
           "tbsnews.net", date(2026, 11, 2)),
    Result("Some other bank hires CTO", "https://example.com/c", "Meghna Bank ...", "example.com", None),
]


def _sig(n, **kw):
    return {"source": n, "kind": "breach", "about": "sector", "headline": "Phishing on banks rose.",
            "use": "Open with the trend.", **kw}


@pytest.fixture
def anyio_backend():
    return "asyncio"


def test_google_dates_are_read():
    assert search.parse_date("3 days ago", TODAY) == date(2026, 12, 4)
    assert search.parse_date("2 weeks ago", TODAY) == date(2026, 11, 23)
    assert search.parse_date("Oct 26, 2026") == date(2026, 10, 26)
    assert search.parse_date("10/26/2026, 07:00 AM, +0000 UTC") == date(2026, 10, 26)
    assert search.parse_date("2026-10-26") == date(2026, 10, 26)
    assert search.parse_date("recently") is None and search.parse_date(None) is None


def test_findings_must_cite_a_real_result():
    kept = research.verify_signals([_sig(1), _sig(9), _sig("x"), _sig(1)], RESULTS, 12, "Padma Bank", None, TODAY)
    assert len(kept) == 1
    assert kept[0]["source_url"] == "https://www.thedailystar.net/a" and kept[0]["date"] == "2026-10-20"


def test_company_news_must_name_the_company():
    hire = _sig(2, kind="hiring", about="company", headline="Padma Bank appointed a new CISO.")
    other = _sig(3, kind="hiring", about="company", headline="A bank hired a CTO.", date="2026-11-01")
    kept = research.verify_signals([hire, other], RESULTS, 12, "Padma Bank PLC", None, TODAY)
    assert [s["source_title"] for s in kept] == ["tbsnews.net"]
    # Sector findings are only incidents and regulations.
    assert research.verify_signals([_sig(1, kind="funding")], RESULTS, 12, "Padma Bank", None, TODAY) == []


def test_findings_must_be_recent():
    old = [Result("Old breach", "https://x.com/o", "", "x.com", date(2024, 5, 1))]
    assert research.verify_signals([_sig(1)], old, 12, "", None, TODAY) == []
    # Regulations stay relevant three times as long.
    assert len(research.verify_signals([_sig(1, kind="regulation")], old, 12, "", None, TODAY)) == 1
    # No date on the result and none from the model: dropped.
    assert research.verify_signals([_sig(3, about="sector")], RESULTS, 12, "", None, TODAY) == []


def test_company_key_prefers_business_domain():
    assert research.company_key("Padma Tech Ltd", "nadia@padmatech.com.bd") == ("padmatech.com.bd", "padmatech.com.bd")
    assert research.company_key("Padma  Tech", "nadia@gmail.com") == ("padma tech", None)


def test_json_in_prose_is_read():
    assert research._json('Here you go:\n```json\n{"signals": []}\n```') == {"signals": []}
    with pytest.raises(ValueError):
        research._json("no idea")


def test_prompt_gets_insights_and_news():
    lead = {"first_name": "Nadia", "company": "Padma Bank", "job_title": "CISO",
            "insights": {"summary": "Banks face new BB rules.", "pain_points": ["Annual training evidence"]},
            "signals": research.verify_signals([_sig(1)], RESULTS, 12, "Padma Bank", None, TODAY)}
    prompt = build_user_prompt("ciso", lead, 4)
    assert "Annual training evidence" in prompt and "never state it as a fact" in prompt
    assert "Phishing on banks rose." in prompt and "ONE of these" in prompt
    assert insights_section({}) == "" and signals_section([]) == ""


def test_insights_merge_over_campaigns():
    a = {"id": "a", "name": "A", "status": "active", "audience": {"industries": ["Banking"]},
         "insights": {"summary": "S1", "pain_points": ["p1", "p2"]}}
    b = {"id": "b", "name": "B", "status": "active", "insights": {"summary": "S2", "pain_points": ["P1", "p3"]}}
    ctx = campaigns.merge([a, b], [])
    assert ctx.insights == {"summary": "S1", "pain_points": ["p1", "p2", "p3"]}
    assert ctx.industries == ["Banking"]


def test_a_person_edit_is_cleaned_and_signed():
    out = research.clean_insights({"summary": "  New  summary ", "pain_points": ["a", "", "A", "b [2]"],
                                   "sources": [{"title": "x", "url": "javascript:alert(1)"}]}, "me@x")
    assert out["summary"] == "New summary" and out["pain_points"] == ["a", "b"]
    assert out["sources"] == [] and out["edited_by"] == "me@x"


def test_noshow_email_is_friendly_and_offers_the_link():
    subject, body = reminders.noshow_text("Dana", "Tuesday 27 October, 15:00-15:30 (Asia/Dhaka)",
                                          "https://book.example/x")
    assert subject == "Sorry we missed each other"
    assert body.startswith("Hi Dana,") and "https://book.example/x" in body
    _, body = reminders.noshow_text(None, "Tuesday", None)
    assert body.startswith("Hi,") and "reply with a time" in body


@pytest.mark.anyio
async def test_research_is_off_without_a_serpapi_key(monkeypatch):
    monkeypatch.setattr(search, "available", lambda: False)
    assert await research.company_signals({"company": "Padma Tech", "email": "n@padma.com"}) is None
    with pytest.raises(RuntimeError, match="SERPAPI_API_KEY"):
        await research.campaign_insights({"name": "Banks"})


@pytest.mark.anyio
async def test_serpapi_results_are_read(monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.params["tbm"] == "nws" and request.url.params["gl"] == "bd"
        assert request.url.params["api_key"] == "k"
        return httpx.Response(200, json={"news_results": [
            {"title": "Padma Bank  appoints CISO", "link": "https://www.tbsnews.net/x", "snippet": "s",
             "date": "2 weeks ago", "source": {"name": "TBS"}},
            {"title": "Group", "stories": [{"title": "Story", "link": "https://a.com/1", "date": "Oct 26, 2026"}]},
            {"title": "no link"}]})

    monkeypatch.setattr(search, "_client", httpx.AsyncClient(base_url="https://serp.test",
                                                              transport=httpx.MockTransport(handler)))
    monkeypatch.setattr(search.get_settings(), "serpapi_api_key", "k")
    out = await search.google("Padma Bank", news=True, country="BD")
    assert [r.site for r in out] == ["tbsnews.net", "a.com"]
    assert out[0].title == "Padma Bank appoints CISO" and out[1].date == date(2026, 10, 26)
    await search.close_search()


class FakeLLM:
    def __init__(self, *answers):
        self.answers, self.prompts = list(answers), []

    async def complete_json(self, system, user, *, temperature):
        self.prompts.append(user)
        return Completion(text=json.dumps(self.answers.pop(0)), model="m", provider="omniroute")


@pytest.mark.anyio
async def test_campaign_insights_from_search_results(monkeypatch):
    queries = []

    async def fake_google(q, **kw):
        queries.append((q, kw.get("news"), kw.get("country")))
        return RESULTS[:2]

    llm = FakeLLM({"queries": ["bangladesh bank ict guideline training", "bank phishing bangladesh"]},
                  {"summary": "Banks worry [1].", "pain_points": ["Training evidence [1]"],
                   "regulations": ["BB ICT guideline"], "sources": [2, 2, 7]})
    monkeypatch.setattr(search, "available", lambda: True)
    monkeypatch.setattr(search, "google", fake_google)
    monkeypatch.setattr(research, "get_gateway", lambda: llm)
    out = await research.campaign_insights({"name": "Banks BD", "audience": {"countries": ["Bangladesh"], "industries": ["Banking"]}})
    assert out["summary"] == "Banks worry." and out["pain_points"] == ["Training evidence"]
    assert [s["url"] for s in out["sources"]] == ["https://tbsnews.net/b"]
    assert len(queries) == 3 and all(c == "BD" for _, _, c in queries) and queries[-1][1] is True
    # The results are deduplicated and numbered for the LLM.
    assert "[1] Phishing attacks on Bangladeshi banks rise" in llm.prompts[1] and "[3]" not in llm.prompts[1]


@pytest.mark.anyio
async def test_company_news_is_searched_checked_and_cached(monkeypatch):
    saved = {}

    async def fake_google(q, **kw):
        return RESULTS

    async def no_cache(key, age):
        return None

    async def save(key, company, domain, signals, sources, status):
        saved.update(key=key, signals=signals, status=status)

    llm = FakeLLM({"signals": [_sig(2, kind="hiring", about="company", headline="Padma Bank appointed a CISO."),
                               _sig(3, kind="hiring", about="company", headline="Made up.")]})
    monkeypatch.setattr(search, "available", lambda: True)
    monkeypatch.setattr(search, "google", fake_google)
    monkeypatch.setattr(research, "get_gateway", lambda: llm)
    monkeypatch.setattr(research.repo, "company_research_get", no_cache)
    monkeypatch.setattr(research.repo, "company_research_save", save)

    async def cfg():
        return {"company_news": True, "cache_days": 14, "max_age_months": 12}
    monkeypatch.setattr(research, "research_config", cfg)
    out = await research.company_signals({"company": "Padma Bank", "email": "n@padmabank.com.bd",
                                          "prospect_country": "Bangladesh", "industries": ["Banking"]})
    assert [s["headline"] for s in out["signals"]] == ["Padma Bank appointed a CISO."]
    assert saved["key"] == "padmabank.com.bd" and saved["status"] == "ok"

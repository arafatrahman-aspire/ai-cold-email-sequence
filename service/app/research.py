"""Web research for the writers (0024_research_and_noshows.sql).

SerpAPI finds the pages (app/search.py, SERPAPI_API_KEY); the LLM that
writes the emails (LLM_PROVIDER, e.g. OmniRoute) reads only those results.

* Campaign insights: when a campaign is created (or on "Research again"),
  the LLM turns the campaign's name, audience and brief into a few Google
  searches, then summarises what the results say about the market: pain
  points, buying triggers, regulations, likely objections, opening ideas,
  with the pages used. Stored on the campaign; a person can edit it. Every
  cold email of the campaign gets it as background.
* Company news: before a lead's email 1 is written, a news search about the
  company (and its sector in its country). The LLM picks at most 4 findings,
  each pointing at one numbered result. A finding is kept only if that result
  exists, is recent, and (for company news) names the company. Cached per
  company, so colleagues share one search; email 1 may mention one finding.

Research never blocks writing: on any failure the email is written without it.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from datetime import date, datetime, timedelta, timezone
from typing import Any, Optional

from app import regions, search
from app import repository as repo
from app import settings_store
from app.llm.factory import get_gateway
from app.search import Result

log = logging.getLogger(__name__)

LIST_KEYS = ("pain_points", "buying_triggers", "regulations", "objections", "angles")
SIGNAL_KINDS = ("breach", "regulation", "hiring", "funding", "audit", "expansion", "other")
FREE_MAIL = {
    "gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "outlook.com", "hotmail.com", "live.com",
    "msn.com", "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com", "gmx.com", "gmx.de",
    "yandex.com", "yandex.ru", "mail.com", "zoho.com", "qq.com", "163.com",
}
MAX_INSIGHT_SEARCHES = 5
MAX_RESULTS_SHOWN = 24


def available() -> bool:
    return search.available()


def _json(text: str) -> dict[str, Any]:
    """The JSON object in a model's answer (it may wrap it in prose or a fence)."""
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("no JSON object in the answer")
    data = json.loads(text[start:end + 1])
    if not isinstance(data, dict):
        raise ValueError("expected a JSON object")
    return data


def _strings(value: Any, cap: int, length: int = 300) -> list[str]:
    if isinstance(value, str):
        value = [value]
    out: list[str] = []
    for v in value or []:
        if isinstance(v, dict):  # {"name": ..., "note": ...} and the like
            v = " - ".join(str(x).strip() for x in v.values() if str(x).strip())
        # Citation marks like "[3]" are for us, not for the reader.
        v = re.sub(r"\s*\[\d+(?:\s*,\s*\d+)*\]", "", " ".join(str(v).split()))[:length].strip()
        if v and v.lower() not in {o.lower() for o in out}:
            out.append(v)
    return out[:cap]


def _numbered(results: list[Result]) -> str:
    """The results as the LLM sees them: [n] title (site, date) + snippet."""
    lines = []
    for n, r in enumerate(results, start=1):
        when = f", {r.date.isoformat()}" if r.date else ""
        lines.append(f"[{n}] {r.title} ({r.site}{when})\n    {r.snippet}")
    return "\n".join(lines)


def _dedupe(results: list[Result], cap: int = MAX_RESULTS_SHOWN) -> list[Result]:
    seen: set[str] = set()
    out = []
    for r in results:
        key = r.url.split("#")[0].rstrip("/")
        if key not in seen:
            seen.add(key)
            out.append(r)
    return out[:cap]


def _cited(numbers: Any, results: list[Result]) -> list[dict]:
    out, seen = [], set()
    for n in numbers if isinstance(numbers, list) else []:
        try:
            i = int(n)
        except (TypeError, ValueError):
            continue
        if 1 <= i <= len(results) and i not in seen:
            seen.add(i)
            r = results[i - 1]
            out.append({"title": r.title or r.site, "url": r.url, "site": r.site})
    return out[:12]


def _country_code(*values: Optional[str]) -> Optional[str]:
    for v in values:
        code = regions.country_code(v) if v else None
        if code:
            return code
    return None


async def _searches(queries: list[tuple[str, bool, bool]], country: Optional[str], num: int) -> list[Result]:
    """Run (query, news, past_year) searches at once; a failed one is skipped,
    all failing raises the first error."""
    outcomes = await asyncio.gather(
        *(search.google(q, news=news, past_year=recent, num=num, country=country) for q, news, recent in queries),
        return_exceptions=True)
    errors = [o for o in outcomes if isinstance(o, Exception)]
    if errors and len(errors) == len(outcomes):
        raise errors[0]
    for e in errors:
        log.warning("one search failed: %s", e)
    return _dedupe([r for o in outcomes if not isinstance(o, Exception) for r in o])


# ---------------------------------------------------------------------------
# Campaign insights
# ---------------------------------------------------------------------------

QUERIES_SYSTEM = """\
You plan Google searches for a B2B security awareness training company (phishing
simulation, staff training, compliance reporting) that is about to start a cold
email campaign. From the campaign below, write 4 short Google queries that find
current, specific facts about these buyers in their country and industry:
1. regulations or guidelines on cyber security / staff training that apply to them
2. recent cyber attacks, phishing or fraud hitting this sector there
3. what these buyers struggle with (security awareness, compliance, audits)
4. upcoming deadlines, audits or inspections for this sector
Use the country and industry words a local news site would use.

Answer with ONLY: {"queries": ["...", "...", "...", "..."]}
"""

INSIGHTS_SYSTEM = """\
You brief the sales team of a B2B security awareness training company (phishing
simulation, staff training, compliance reporting) before a cold email campaign.
You are given numbered Google results. Use ONLY what they say; do not add facts,
names or numbers from memory. Be concrete: name the regulation, the authority
and what it requires; name the kind of attack hitting this sector there; say
what the buyer is judged on. No generic statements that fit any company. If the
results say little about something, give fewer items rather than guessing.

Answer with ONLY a JSON object:
{"summary": "2-3 sentences on what this market worries about now",
 "pain_points": ["up to 8 specific problems these buyers have that training helps with"],
 "buying_triggers": ["up to 6 events that make them look for a solution now"],
 "regulations": ["regulations or guidelines that apply, each with what it asks for"],
 "objections": ["up to 5 likely objections to buying"],
 "angles": ["up to 5 ideas for how a cold email could open"],
 "sources": [numbers of the results you used]}
"""


def _campaign_brief(c: dict[str, Any]) -> str:
    a, p = c.get("audience") or {}, c.get("playbook") or {}
    lines = [f"Campaign name: {c.get('name')}"]
    for key, label in (("titles", "Job titles"), ("industries", "Industries"), ("countries", "Countries")):
        if a.get(key):
            lines.append(f"{label}: {', '.join(map(str, a[key]))}")
    for key, label in (("angle", "Angle"), ("offer", "Offer")):
        if str(p.get(key) or "").strip():
            lines.append(f"{label}: {p[key]}")
    if p.get("value_points"):
        lines.append("Points we want to make: " + "; ".join(_strings(p["value_points"], 8)))
    titles = [str(r.get("title")) for r in c.get("resources") or [] if r.get("title")]
    if titles:
        lines.append("Our material for it: " + "; ".join(titles[:8]))
    return "\n".join(lines)


def fallback_queries(c: dict[str, Any]) -> list[str]:
    """Searches built from the campaign alone, if the LLM cannot plan them."""
    a = c.get("audience") or {}
    where = " ".join(map(str, (a.get("countries") or [])[:1]))
    what = " ".join(map(str, (a.get("industries") or [])[:1])) or str(c.get("name") or "")
    return [q.strip() for q in (
        f"{what} {where} cyber security guideline staff training",
        f"{what} {where} phishing attack",
        f"{what} {where} security awareness challenges",
        f"{what} {where} cyber security audit deadline",
    )]


async def campaign_insights(c: dict[str, Any]) -> dict[str, Any]:
    """Research one campaign's market. Raises when research is unavailable or fails."""
    if not search.available():
        raise RuntimeError("web research needs SERPAPI_API_KEY in .env")
    brief = _campaign_brief(c)
    llm = get_gateway()
    try:
        planned = _strings(_json((await llm.complete_json(QUERIES_SYSTEM, brief, temperature=0.2)).text)
                           .get("queries"), MAX_INSIGHT_SEARCHES - 1, 200)
    except Exception as exc:
        log.warning("search planning failed (%s); using the campaign's own words", exc)
        planned = []
    queries = planned or fallback_queries(c)
    a = c.get("audience") or {}
    country = _country_code(*(a.get("countries") or []))
    # Regulations can be older; attacks and news should be recent.
    plan = [(q, False, False) for q in queries[:MAX_INSIGHT_SEARCHES - 1]]
    plan.append((fallback_queries(c)[1], True, True))
    results = await _searches(plan, country, 6)
    if not results:
        raise ValueError("the searches found nothing")

    completion = await llm.complete_json(
        INSIGHTS_SYSTEM, f"{brief}\n\nGoogle results:\n{_numbered(results)}", temperature=0.3)
    data = _json(completion.text)
    out: dict[str, Any] = {"summary": re.sub(r"\s*\[\d+(?:\s*,\s*\d+)*\]", "",
                                             " ".join(str(data.get("summary") or "").split()))[:800]}
    for key in LIST_KEYS:
        out[key] = _strings(data.get(key), 10)
    if not any(out[k] for k in LIST_KEYS):
        raise ValueError("the research found nothing usable")
    out["sources"] = _cited(data.get("sources"), results) or [
        {"title": r.title or r.site, "url": r.url, "site": r.site} for r in results[:8]]
    out["queries"] = [q for q, _, _ in plan]
    out["researched_at"] = datetime.now(timezone.utc).isoformat()
    out["model"] = completion.model
    return out


async def research_campaign(campaign_id: str, claimed: bool = False) -> str:
    """Research a campaign and store the result: 'ready', 'failed' or 'busy'
    (already being researched). Edits a person made are replaced. claimed:
    the caller has already marked it 'researching'."""
    if not claimed and not await repo.campaign_set_insights(campaign_id, None, "researching"):
        return "busy"
    try:
        c = await repo.campaign_get(campaign_id)
        if not c:
            return "failed"
        insights = await campaign_insights(c)
    except Exception as exc:
        log.warning("campaign %s research failed: %s", campaign_id, exc)
        await repo.campaign_set_insights(campaign_id, None, "failed", str(exc)[:500])
        return "failed"
    await repo.campaign_set_insights(campaign_id, insights, "ready")
    log.info("campaign %s researched: %d sources", campaign_id, len(insights["sources"]))
    return "ready"


def clean_insights(data: dict[str, Any], user: str) -> dict[str, Any]:
    """A person's edit, in the stored shape (sources kept as they were)."""
    out: dict[str, Any] = {"summary": " ".join(str(data.get("summary") or "").split())[:800]}
    for key in LIST_KEYS:
        out[key] = _strings(data.get(key), 15)
    out["sources"] = [s for s in (data.get("sources") or [])
                      if isinstance(s, dict) and str(s.get("url") or "").startswith("http")][:12]
    for key in ("researched_at", "model", "queries"):
        if data.get(key):
            out[key] = data[key]
    out["edited_by"] = user
    out["edited_at"] = datetime.now(timezone.utc).isoformat()
    return out


# ---------------------------------------------------------------------------
# Company news before email 1
# ---------------------------------------------------------------------------

SIGNALS_SYSTEM = """\
A sales rep from a security awareness training vendor is about to write to
someone at the company below. You are given numbered Google results. Pick at
most 4 that give a reason to talk about security awareness now, best first:
- "breach": a cyber attack, fraud or data breach at the company, or a trend in
  its sector in its country (for the sector, describe the trend; do not name
  other victims)
- "regulation": a new or changed regulation, guideline or deadline that applies
- "audit": an audit, certification (ISO 27001, PCI DSS, SOC 2) or compliance push
- "hiring": the company hiring or appointing security, IT or compliance people
- "funding" / "expansion": funding, IPO, merger, new market, fast growth
Use ONLY what the results say. "about": "company" only if the result is clearly
about THIS company (same name, country, website); otherwise "sector", and only
for breach or regulation. Skip anything older than {months} months. If nothing
qualifies, return an empty list: that is fine and common.

Answer with ONLY a JSON object:
{{"signals": [{{"source": <the result's number>,
   "kind": "breach|regulation|audit|hiring|funding|expansion|other",
   "about": "company|sector",
   "headline": "one factual sentence, as the result states it",
   "date": "YYYY-MM-DD if the result has no date",
   "use": "one sentence on how a rep could mention it naturally"}}]}}
"""


def company_key(company: Optional[str], email: Optional[str]) -> tuple[str, Optional[str]]:
    """(cache key, business domain or None): colleagues share one search."""
    domain = (email or "").rsplit("@", 1)[-1].strip().lower() if email and "@" in email else ""
    domain = domain if domain and domain not in FREE_MAIL else None
    name = re.sub(r"\s+", " ", (company or "").strip().lower())
    return (domain or name), domain


def _parse_date(value: str) -> Optional[date]:
    m = re.match(r"^\s*(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?", value or "")
    if not m:
        return None
    try:
        return date(int(m[1]), int(m[2] or 1), int(m[3] or 1))
    except ValueError:
        return None


_LEGAL = {"ltd", "limited", "plc", "inc", "llc", "corp", "co", "company", "group", "the", "pvt", "private", "bank"}


def names_company(result: Result, company: str, domain: Optional[str]) -> bool:
    """Does the result name this company (its website, or its distinctive words)?"""
    text = f"{result.title} {result.snippet} {result.url}".lower()
    if domain and (domain in text or result.site.endswith(domain)):
        return True
    words = [w for w in re.findall(r"[a-z0-9]+", company.lower()) if w not in _LEGAL and len(w) > 1]
    return bool(words) and all(w in text for w in words)


def verify_signals(raw: Any, results: list[Result], months: int, company: str = "",
                   domain: Optional[str] = None, today: Optional[date] = None) -> list[dict]:
    """Keep the findings the search backs: the cited result exists, it (or the
    model, if the result has no date) dates it recently, and company news
    names the company. Each kept finding gets its result's link."""
    today = today or datetime.now(timezone.utc).date()
    out: list[dict] = []
    used: set[int] = set()
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        try:
            n = int(item.get("source"))
        except (TypeError, ValueError):
            continue
        if not 1 <= n <= len(results) or n in used:
            continue
        r = results[n - 1]
        headline = " ".join(str(item.get("headline") or "").split())[:300]
        when = r.date or _parse_date(str(item.get("date") or ""))
        kind = str(item.get("kind") or "other")
        kind = kind if kind in SIGNAL_KINDS else "other"
        about = "sector" if item.get("about") == "sector" else "company"
        if not headline or when is None:
            continue
        # Regulations stay relevant longer than news.
        limit = months * 3 if kind == "regulation" else months
        if when < today - timedelta(days=31 * limit) or when > today + timedelta(days=2):
            continue
        if about == "company" and not names_company(r, company, domain):
            continue
        if about == "sector" and kind not in ("breach", "regulation"):
            continue
        used.add(n)
        out.append({
            "kind": kind, "about": about, "headline": headline, "date": when.isoformat(),
            "source_title": r.site, "source_url": r.url,
            "use": " ".join(str(item.get("use") or "").split())[:300],
        })
    return out[:4]


async def research_config() -> dict[str, Any]:
    try:
        stored = await settings_store.get("research")
    except Exception:
        stored = {}
    return {**settings_store.DEFAULTS["research"], **(stored if isinstance(stored, dict) else {})}


def company_queries(company: str, domain: Optional[str], sector: Optional[str],
                    country_name: Optional[str]) -> list[tuple[str, bool, bool]]:
    """(query, news, past year): the company in the news, the company and
    security, and its sector in its country."""
    name = f'"{company}"' if company else domain
    plan = [(name, True, True),
            (f"{name} cyber OR security OR breach OR CISO OR hiring OR funding OR audit", False, True)]
    if sector:
        plan.append((f"{sector} {country_name or ''} cyber attack OR phishing OR regulation".replace("  ", " "), True, True))
    return plan


async def company_signals(lead: dict[str, Any]) -> Optional[dict[str, Any]]:
    """Recent news for the lead's company: {"company", "signals": [...],
    "researched_at", "cached"}, or None when turned off, unavailable or failed."""
    cfg = await research_config()
    if not cfg.get("company_news") or not search.available():
        return None
    company = (lead.get("company") or "").strip()
    key, domain = company_key(company, lead.get("email"))
    if not key or (not company and not domain):
        return None

    try:
        cached = await repo.company_research_get(key, timedelta(days=int(cfg["cache_days"])))
    except Exception as exc:
        log.warning("company research cache unavailable (%s); run 0024", exc)
        return None
    if cached:
        return {"company": cached.get("company") or company, "signals": cached.get("signals") or [],
                "researched_at": cached.get("researched_at"), "cached": True}

    months = int(cfg["max_age_months"])
    country_name = lead.get("prospect_country") or lead.get("country") or ""
    code = _country_code(country_name, regions.country_for_timezone(lead.get("timezone")))
    sector = (lead.get("industries") or [None])[0]
    try:
        results = await _searches(company_queries(company, domain, sector, country_name), code, 8)
        signals: list[dict] = []
        if results:
            prompt = (f"Company: {company or '(name unknown)'}\n"
                      + (f"Website: {domain}\n" if domain else "")
                      + (f"Country: {country_name}\n" if country_name else "")
                      + (f"Sector: {sector}\n" if sector else "")
                      + f"Today: {datetime.now(timezone.utc).date().isoformat()}\n\n"
                      + f"Google results:\n{_numbered(results)}")
            completion = await get_gateway().complete_json(SIGNALS_SYSTEM.format(months=months), prompt, temperature=0.2)
            signals = verify_signals(_json(completion.text).get("signals"), results, months, company, domain)
    except Exception as exc:
        # Not cached: the next lead at this company tries again.
        log.warning("company research for %s failed: %s", key, exc)
        return None
    await _save(key, company, domain, signals, [r.to_json() for r in results[:12]], "ok" if signals else "none")
    log.info("company research for %s: %d finding(s) from %d result(s)", key, len(signals), len(results))
    return {"company": company, "signals": signals,
            "researched_at": datetime.now(timezone.utc).isoformat(), "cached": False}


async def _save(key: str, company: str, domain: Optional[str], signals: list, sources: list, status: str) -> None:
    try:
        await repo.company_research_save(key, company, domain, signals, sources, status)
    except Exception as exc:
        log.warning("could not cache company research for %s: %s", key, exc)

"""Google results through SerpAPI (SERPAPI_API_KEY), for app/research.py.

One function: ``google(query, news=..., ...)`` returns a list of
``Result`` (title, url, snippet, source site, date when Google shows one).
A news search (``news=True``) uses Google News results, by default from the
past year. Nothing here calls the LLM: the research module hands the results
to it.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Optional

import httpx

from app.config import get_settings

log = logging.getLogger(__name__)

_client: Optional[httpx.AsyncClient] = None


class SearchError(RuntimeError):
    """A search failed (no key, quota used up, network)."""


@dataclass(frozen=True)
class Result:
    title: str
    url: str
    snippet: str
    site: str
    date: Optional[date] = None

    def to_json(self) -> dict:
        return {"title": self.title, "url": self.url, "site": self.site,
                "date": self.date.isoformat() if self.date else None}


def available() -> bool:
    return bool(get_settings().serpapi_api_key)


def site_of(url: str) -> str:
    host = re.sub(r"^https?://", "", (url or "").lower()).split("/")[0].split(":")[0]
    return host[4:] if host.startswith("www.") else host


_UNITS = {"minute": 0, "hour": 0, "day": 1, "week": 7, "month": 30, "year": 365}


def parse_date(text: Optional[str], today: Optional[date] = None) -> Optional[date]:
    """Google's dates: "3 days ago", "Oct 26, 2026", "10/26/2026, 07:00 AM, +0000 UTC",
    "2026-10-26". None when it is not a date."""
    if not text:
        return None
    t = str(text).strip()
    today = today or datetime.now(timezone.utc).date()
    m = re.match(r"^(\d+)\s+(minute|hour|day|week|month|year)s?\s+ago", t, re.IGNORECASE)
    if m:
        return today - timedelta(days=int(m[1]) * _UNITS[m[2].lower()])
    if re.match(r"^yesterday", t, re.IGNORECASE):
        return today - timedelta(days=1)
    head = t.split(",")[0] if re.match(r"^\d{1,2}/\d{1,2}/\d{4}", t) else t
    for fmt in ("%m/%d/%Y", "%b %d, %Y", "%B %d, %Y", "%d %b %Y", "%d %B %Y", "%Y-%m-%d"):
        try:
            return datetime.strptime(head[:40].strip(), fmt).date()
        except ValueError:
            continue
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", t)
    if m:
        try:
            return date(int(m[1]), int(m[2]), int(m[3]))
        except ValueError:
            return None
    return None


def _client_for() -> httpx.AsyncClient:
    global _client
    if _client is None:
        s = get_settings()
        _client = httpx.AsyncClient(base_url=s.serpapi_base_url.rstrip("/"), timeout=s.serpapi_timeout_seconds)
    return _client


async def google(query: str, *, news: bool = False, num: int = 8, country: Optional[str] = None,
                 past_year: bool = True) -> list[Result]:
    """Up to ``num`` Google results for ``query``. ``country``: a two-letter
    code (e.g. "bd") to search as from there. Raises SearchError."""
    key = get_settings().serpapi_api_key
    if not key:
        raise SearchError("web research needs SERPAPI_API_KEY in .env")
    params = {"engine": "google", "q": query[:250], "api_key": key, "num": max(1, min(num, 20)), "hl": "en"}
    if news:
        params["tbm"] = "nws"
    if past_year:
        params["tbs"] = "qdr:y"
    if country and re.fullmatch(r"[A-Za-z]{2}", country):
        params["gl"] = country.lower()
    try:
        resp = await _client_for().get("/search.json", params=params)
    except httpx.HTTPError as exc:
        raise SearchError(f"search failed: {type(exc).__name__}") from exc
    if resp.status_code >= 400:
        try:
            detail = resp.json().get("error") or resp.text[:200]
        except ValueError:
            detail = resp.text[:200]
        raise SearchError(f"SerpAPI {resp.status_code}: {detail}")
    data = resp.json()
    if data.get("error") and "hasn't returned any results" not in str(data["error"]):
        raise SearchError(f"SerpAPI: {data['error']}")
    rows = data.get("news_results" if news else "organic_results") or []
    out: list[Result] = []
    for r in rows:
        # A news result can be a group of stories.
        for item in (r.get("stories") or [r]) if news else [r]:
            url = str(item.get("link") or "")
            if not url.startswith(("http://", "https://")):
                continue
            src = item.get("source")
            site = site_of(url)
            out.append(Result(
                title=" ".join(str(item.get("title") or "").split())[:200],
                url=url,
                snippet=" ".join(str(item.get("snippet") or "").split())[:400],
                site=site if site else (src.get("name") if isinstance(src, dict) else str(src or "")),
                date=parse_date(item.get("date")),
            ))
    return out[:num]


async def close_search() -> None:
    global _client
    if _client is not None:
        await _client.aclose()
        _client = None

"""What a lead's campaigns give the AI: one merged playbook, resources and send days.

A lead can be in several campaigns (0021_campaign_resources.sql). For writing,
only campaigns that have not ended count, first joined first:

* playbook: angle, offer, call to action and tone come from the first
  campaign that sets them; points, proof and "never say" lists are combined
  (never-say from every open campaign, so no campaign's ban is lost);
* resources: each campaign's own items plus the shared-library items it
  picked (the Email Nurture resource library), without duplicates;
* send days: the first campaign with its own days, else the default.

A lead in no campaign (General) gets an empty context, so it is written
exactly as before campaigns existed.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Optional

from app import repository as repo

# Enough for the AI to choose from without crowding the prompt.
MAX_RESOURCES = 12
MAX_LIST_ITEMS = 15


@dataclass
class CampaignContext:
    names: list[str] = field(default_factory=list)
    playbook: dict[str, Any] = field(default_factory=dict)
    resources: list[dict[str, Any]] = field(default_factory=list)
    step_gaps: Optional[list[int]] = None
    # What research found about the market (0024), merged like the playbook.
    insights: dict[str, Any] = field(default_factory=dict)
    # The audiences' industries (a hint for the company-news search).
    industries: list[str] = field(default_factory=list)
    # "active" | "held" (none running, one not started or paused) | "ended" | None (General)
    status: Optional[str] = None


def _items(value: Any) -> list[str]:
    if isinstance(value, str):
        value = [value]
    return [str(v).strip() for v in (value or []) if str(v).strip()]


def _union(lists: list[list[str]], cap: int) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for items in lists:
        for item in items:
            if item.lower() not in seen:
                seen.add(item.lower())
                out.append(item)
    return out[:cap]


def resource_view(r: dict[str, Any]) -> Optional[dict[str, Any]]:
    """The fields the writers use, or None for an item without a usable link."""
    url = str(r.get("url") or "").strip()
    title = str(r.get("title") or "").strip()
    if not title or not url.startswith(("https://", "http://")):
        return None
    return {
        "title": title,
        "url": url,
        "kind": str(r.get("kind") or "link"),
        # Campaign items have a summary; library items a description.
        "summary": str(r.get("summary") or r.get("description") or "").strip(),
    }


def campaign_resources(c: dict[str, Any], library: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_id = {str(r.get("id")): r for r in library}
    rows = [*(c.get("resources") or []),
            *(by_id[str(i)] for i in (c.get("library_ids") or []) if str(i) in by_id)]
    return [v for r in rows if isinstance(r, dict) and (v := resource_view(r))]


def valid_gaps(value: Any) -> Optional[list[int]]:
    """A campaign's own send days, or None when it uses the default."""
    if not isinstance(value, list) or not value:
        return None
    try:
        gaps = [int(g) for g in value]
    except (TypeError, ValueError):
        return None
    if any(g < 0 or g > 90 for g in gaps) or any(b <= a for a, b in zip(gaps, gaps[1:])):
        return None
    return gaps


def merge(campaigns: list[dict[str, Any]], library: list[dict[str, Any]]) -> CampaignContext:
    """One context from a lead's campaigns (first joined first)."""
    if not campaigns:
        return CampaignContext()
    statuses = {c.get("status") for c in campaigns}
    status = ("active" if "active" in statuses
              else "held" if statuses & {"draft", "paused"} else "ended")
    live = [c for c in campaigns if c.get("status") != "ended"]
    books = [c.get("playbook") or {} for c in live]

    def first(key: str) -> str:
        return next((str(b.get(key)).strip() for b in books if str(b.get(key) or "").strip()), "")

    playbook = {k: v for k, v in {
        "angle": first("angle"),
        "value_points": _union([_items(b.get("value_points")) for b in books], MAX_LIST_ITEMS),
        "proof": _union([_items(b.get("proof")) for b in books], MAX_LIST_ITEMS),
        "offer": first("offer"),
        "cta": first("cta"),
        "tone": first("tone"),
        "banned_claims": _union([_items(b.get("banned_claims")) for b in books], 60),
    }.items() if v}

    resources: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    for c in live:
        for r in campaign_resources(c, library):
            if r["url"] not in seen_urls:
                seen_urls.add(r["url"])
                resources.append(r)

    gaps = next((g for c in live if (g := valid_gaps(c.get("step_gaps")))), None)
    found = [c.get("insights") or {} for c in live if isinstance(c.get("insights"), dict)]
    insights = {k: v for k, v in {
        "summary": next((str(i.get("summary")).strip() for i in found if str(i.get("summary") or "").strip()), ""),
        **{key: _union([_items(i.get(key)) for i in found], 10)
           for key in ("pain_points", "buying_triggers", "regulations", "objections", "angles")},
    }.items() if v}
    return CampaignContext(
        names=[str(c.get("name")) for c in campaigns],
        playbook=playbook,
        resources=resources[:MAX_RESOURCES],
        step_gaps=gaps,
        insights=insights,
        industries=_union([_items((c.get("audience") or {}).get("industries")) for c in live], 5),
        status=status,
    )


def ended_note(names: list[str]) -> str:
    if len(names) == 1:
        return f'campaign "{names[0]}" ended'
    return "campaigns ended: " + ", ".join(f'"{n}"' for n in names)


async def library() -> list[dict[str, Any]]:
    """The shared resource library (Email Nurture -> Content -> Resources)."""
    from app.nurture import content  # imported late: nurture imports a lot
    return await content.resources()


async def for_lead(lead_id: str) -> CampaignContext:
    campaigns = await repo.campaigns_for_lead(lead_id)
    if not campaigns:
        return CampaignContext()
    needs_library = any(c.get("library_ids") for c in campaigns)
    return merge(campaigns, await library() if needs_library else [])


async def for_campaign(campaign: dict[str, Any]) -> CampaignContext:
    """One campaign alone (as if it were active), for previews."""
    lib = await library() if campaign.get("library_ids") else []
    return merge([{**campaign, "status": "active"}], lib)

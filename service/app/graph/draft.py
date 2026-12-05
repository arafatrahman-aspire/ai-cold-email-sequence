"""Draft node: generate the full email sequence in one LLM call."""

from __future__ import annotations

import json
import logging
import re

from app.config import get_settings
from app.graph.prompts import SYSTEM_PROMPT, build_user_prompt
from app.graph.state import DraftedEmail, SequenceState
from app.llm.factory import get_gateway

log = logging.getLogger(__name__)

_FENCE = re.compile(r"^\s*```(?:json)?\s*|\s*```\s*$", re.MULTILINE)


def _parse_emails(text: str, step_count: int) -> list[DraftedEmail]:
    """Parse the model's JSON, tolerating a stray markdown fence."""
    cleaned = _FENCE.sub("", text).strip()
    data = json.loads(cleaned)

    raw = data.get("emails") if isinstance(data, dict) else data
    if not isinstance(raw, list):
        raise ValueError("expected an 'emails' array")

    emails: list[DraftedEmail] = []
    for idx, item in enumerate(raw[:step_count], start=1):
        if not isinstance(item, dict):
            raise ValueError(f"email {idx} is not an object")
        emails.append(
            DraftedEmail(
                step_number=int(item.get("step_number") or idx),
                subject=str(item.get("subject") or "").strip(),
                body=str(item.get("body") or "").strip(),
            )
        )
    # Renumber defensively: the model occasionally repeats or skips a number.
    for i, email in enumerate(emails, start=1):
        email["step_number"] = i
    return emails


async def draft_node(state: SequenceState) -> SequenceState:
    settings = get_settings()
    lead = state.get("lead", {})
    persona = state.get("persona") or "ciso"
    step_count = state.get("step_count", 4)
    attempts = state.get("draft_attempts", 0) + 1

    user_prompt = build_user_prompt(persona, dict(lead), step_count)

    # On a retry, tell the model exactly what was wrong the first time.
    errors = state.get("validation_errors") or []
    if errors:
        user_prompt += (
            "\nYour previous attempt was rejected for these reasons. "
            "Fix every one of them:\n- " + "\n- ".join(errors) + "\n"
        )

    try:
        completion = await get_gateway().complete_json(
            SYSTEM_PROMPT, user_prompt, temperature=settings.llm_temperature
        )
    except Exception as exc:  # provider-level failure
        log.exception("draft call failed for lead %s", lead.get("id"))
        return {
            **state,
            "draft_attempts": attempts,
            "emails": [],
            "error": f"llm call failed: {exc}",
        }

    try:
        emails = _parse_emails(completion.text, step_count)
    except (json.JSONDecodeError, ValueError, TypeError) as exc:
        log.warning("draft output unparseable for lead %s: %s", lead.get("id"), exc)
        return {
            **state,
            "draft_attempts": attempts,
            "emails": [],
            "provider": completion.provider,
            "model": completion.model,
            "error": f"unparseable draft output: {exc}",
        }

    return {
        **state,
        "draft_attempts": attempts,
        "emails": emails,
        "provider": completion.provider,
        "model": completion.model,
        "error": None,
    }


REWRITE_TASK = """\
Rewrite ONLY email {n} of {steps} of this sequence ({job}). Keep its purpose and its
place in the thread{greeting}. Here is the current version:

Subject: {subject}
{body}

{why}{instructions}Return ONLY: {{"subject": "...", "body": "..."}}
"""

_JOBS = {1: "the opener", 2: "the first follow-up", 3: "the value nudge"}


async def rewrite_email(lead: dict, persona: str, step: int, steps: int, subject: str, body: str,
                        problems: list[str], instructions: str = "") -> dict:
    """A new version of one email of a lead's sequence, for a person to review.
    Returns {"subject", "body", "provider", "model"}; raises on provider or
    parse failure (the caller shows the error and keeps the current text)."""
    job = _JOBS.get(step, "the break-up email" if step == steps else f"follow-up {step}")
    why = ("It has these problems; fix every one:\n- " + "\n- ".join(problems) + "\n\n") if problems else ""
    extra = f"Instructions from our team:\n{instructions.strip()[:800]}\n\n" if instructions.strip() else ""
    prompt = (build_user_prompt(persona if persona in ("ciso", "it", "hr") else "ciso", dict(lead), steps)
              + "\n" + REWRITE_TASK.format(
                  n=step, steps=steps, job=job, subject=subject, body=body, why=why, instructions=extra,
                  greeting=" (start with the greeting line)" if step == 1 else " (no greeting: it is a reply in the thread)"))
    completion = await get_gateway().complete_json(SYSTEM_PROMPT, prompt, temperature=get_settings().llm_temperature)
    data = json.loads(_FENCE.sub("", completion.text).strip())
    if not isinstance(data, dict) or not str(data.get("body") or "").strip():
        raise ValueError("the AI returned no email")
    return {"subject": str(data.get("subject") or subject).strip(), "body": str(data["body"]).strip(),
            "provider": completion.provider, "model": completion.model}

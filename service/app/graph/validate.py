"""Validation node: structural checks, one retry, then manual review."""

from __future__ import annotations

import logging
import re
from typing import Optional

from app.graph.state import SequenceState
from app.settings_store import get as get_setting

log = logging.getLogger(__name__)

MAX_DRAFT_ATTEMPTS = 2  # initial attempt + one retry, per OUT-01

# Placeholders a model leaves behind when it has nothing real to say.
# Any short bracketed or braced phrase counts: in a cold email body these are
# effectively always an unfilled slot ("[First Name]", "{{company}}"), and the
# cost of a false positive is one retry, not a dropped lead.
_PLACEHOLDER = re.compile(
    r"\[[A-Za-z][A-Za-z0-9 ._/'-]{0,40}\]"
    r"|\{\{[^}]{0,60}\}\}"
    r"|<[A-Za-z][A-Za-z0-9 ._-]{0,40}>"
    r"|\bLorem ipsum\b"
    r"|\bTBD\b",
    re.IGNORECASE,
)

# Email 1 opens with a greeting on its own line ("Hi Dana,"), then a blank line.
_GREETING = re.compile(r"^(hi|hello|hey|dear|good (morning|afternoon))\b[^\n]{0,40}\n\s*\n", re.IGNORECASE)
MAX_PARAGRAPH_WORDS = 70


def layout_problem(n: int, body: str) -> str | None:
    """Why the body does not read like a real email, or None. One wall of
    text (the model's habit) looks careless and unprofessional."""
    if n == 1:
        if not _GREETING.match(body):
            return f'email {n}: start with a greeting alone on the first line (e.g. "Hi Dana,") and a blank line after it'
        body = _GREETING.sub("", body, count=1)
    paras = [p for p in re.split(r"\n\s*\n", body) if p.strip()]
    if len(paras) < 2 or max(len(p.split()) for p in paras) > MAX_PARAGRAPH_WORDS:
        return (f"email {n}: write the body as 2-3 short paragraphs separated by a blank line, "
                f"each under {MAX_PARAGRAPH_WORDS} words, not one block of text")
    return None


# Cold emails carry no links: they look like a personal note and land in the
# Primary inbox. Campaign resources are linked in reply answers instead.
_LINK = re.compile(r"https?://|\bwww\.[a-z0-9-]+\.[a-z]", re.IGNORECASE)

_BANNED_SUBJECT_WORDS = {
    "free", "guarantee", "guaranteed", "urgent", "act now", "limited time",
    "!!!", "$$$", "risk-free", "winner",
}


def email_problems(n: int, subject: str, body: str, banned: list[str],
                   min_body: int, max_body: int) -> list[str]:
    """The rules one cold email must meet (also used when a person edits or
    the AI rewrites a single email)."""
    errors: list[str] = []
    subject, body = (subject or "").strip(), (body or "").strip()
    if not subject:
        errors.append(f"email {n}: subject is empty")
    elif len(subject) > 120:
        errors.append(f"email {n}: subject is too long ({len(subject)} chars)")
    else:
        hits = [w for w in _BANNED_SUBJECT_WORDS if w in subject.lower()]
        if hits:
            errors.append(f"email {n}: subject contains spam-trigger wording: {', '.join(hits)}")

    if not body:
        errors.append(f"email {n}: body is empty")
    elif len(body) < min_body:
        errors.append(f"email {n}: body is too short ({len(body)} chars, minimum {min_body})")
    elif len(body) > max_body:
        errors.append(f"email {n}: body is too long ({len(body)} chars, maximum {max_body})")
    elif (problem := layout_problem(n, body)):
        errors.append(problem)

    if _LINK.search(f"{subject}\n{body}"):
        errors.append(f"email {n}: contains a link; cold emails carry no links or URLs")
    said = [b for b in banned if b and b.lower() in f"{subject}\n{body}".lower()]
    if said:
        errors.append(f"email {n}: uses a claim the campaign bans: {', '.join(said)}")
    placeholder = _PLACEHOLDER.search(f"{subject}\n{body}")
    if placeholder:
        errors.append(f"email {n}: contains an unfilled placeholder {placeholder.group(0)!r}")
    return errors


# Wording that spam filters weigh against an email. Advice for a person
# reviewing an email; the AI's own drafts are not rejected for it.
_SPAM_PHRASES = (
    "act now", "limited time", "click here", "buy now", "order now", "risk-free", "risk free",
    "100% free", "guarantee", "no obligation", "winner", "congratulations", "cash", "$$$",
    "earn money", "special promotion", "urgent", "100% secure", "dear friend", "once in a lifetime",
)
_SHOUT = re.compile(r"\b[A-Z]{4,}\b")


def deliverability_warnings(subject: str, body: str) -> list[str]:
    """Things in an email that tend to send it to spam."""
    text = f"{subject}\n{body}"
    lowered = text.lower()
    out = []
    if hits := [p for p in _SPAM_PHRASES if p in lowered]:
        out.append("spam-trigger wording: " + ", ".join(hits))
    shouting = [w for w in _SHOUT.findall(text) if w not in {"HIPAA", "GDPR", "SOC", "ISO", "NIST", "CISO", "HTTPS"}]
    if len(shouting) >= 2:
        out.append("words in capitals: " + ", ".join(sorted(set(shouting))[:5]))
    if text.count("!") >= 2:
        out.append(f"{text.count('!')} exclamation marks")
    if len(_LINK.findall(text)) >= 1:
        out.append("contains a link (cold emails should have none)")
    if len(body.split()) > 180:
        out.append(f"long for a cold email ({len(body.split())} words)")
    return out


async def check_email(n: int, subject: str, body: str, banned: Optional[list[str]] = None) -> dict:
    """Rule problems (must fix) and deliverability warnings (advice)."""
    min_body = int(await get_setting("llm_min_body_chars"))
    max_body = int(await get_setting("llm_max_body_chars"))
    return {
        "problems": email_problems(n, subject, body, list(banned or []), min_body, max_body),
        "warnings": deliverability_warnings(subject, body),
    }


async def validate_node(state: SequenceState) -> SequenceState:
    emails = state.get("emails") or []
    expected = state.get("step_count", 4)
    min_body = int(await get_setting("llm_min_body_chars"))
    max_body = int(await get_setting("llm_max_body_chars"))

    errors: list[str] = []

    if state.get("error"):
        errors.append(str(state["error"]))

    if len(emails) != expected:
        errors.append(f"expected {expected} emails, got {len(emails)}")

    # A campaign's banned claims (playbook) are checked like spam words.
    banned = [str(b).strip().lower() for b in
              (((state.get("lead") or {}).get("playbook") or {}).get("banned_claims") or [])
              if str(b).strip()]

    seen_subjects: set[str] = set()
    for email in emails:
        n = int(email.get("step_number") or 0)
        subject = (email.get("subject") or "").strip()
        errors.extend(email_problems(n, subject, email.get("body") or "", banned, min_body, max_body))
        if subject:
            if subject.lower() in seen_subjects:
                errors.append(f"email {n}: subject duplicates an earlier email")
            seen_subjects.add(subject.lower())

    if not errors:
        return {**state, "validation_errors": [], "status": "ok", "error": None}

    attempts = state.get("draft_attempts", 0)
    log.warning(
        "validation failed for lead %s (attempt %d): %s",
        state.get("lead", {}).get("id"), attempts, "; ".join(errors),
    )

    if attempts >= MAX_DRAFT_ATTEMPTS:
        return {
            **state,
            "validation_errors": errors,
            "status": "manual_review",
            "error": "; ".join(errors)[:1000],
        }

    # Leave status unset so the graph routes back to the draft node.
    return {**state, "validation_errors": errors}


def route_after_validation(state: SequenceState) -> str:
    status = state.get("status")
    if status in ("ok", "manual_review"):
        return "end"
    return "retry"

"""Process configuration, read once from the environment.

Anything that operators may want to change without a redeploy lives in the
``cold_email.settings`` table instead (see :mod:`app.settings_store`). This module is
only for wiring: connection strings, provider selection, and secrets.
"""

from __future__ import annotations

from functools import lru_cache
from typing import Literal

from dotenv import load_dotenv
from pydantic_settings import BaseSettings, SettingsConfigDict

# Settings below only covers the fixed fields. Per-inbox secrets are named at
# runtime (INBOX_A_SMTP_PASSWORD, ...) and read from os.environ, so .env must
# be loaded into the environment too, or they are missing when the service is
# started without Docker. Variables already set in the environment win.
load_dotenv(".env", override=False)


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env", env_file_encoding="utf-8", extra="ignore",
        # NAME= with no value means 'not set' (use the default), not ''.
        env_ignore_empty=True,
    )

    # --- Database (Supabase REST API) --------------------------------------
    # All access goes through cold_email.* functions over the REST API, so the
    # secret (service-role) key is what the service uses. The publishable key
    # is accepted for completeness but has no rights in cold_email.
    supabase_url: str
    supabase_service_role_key: str
    supabase_publishable_key: str = ""
    db_timeout_seconds: float = 30.0

    # --- LLM gateway --------------------------------------------------------
    # Which driver drafts the emails. Both are always importable; only the
    # selected one needs credentials.
    llm_provider: Literal["gemini", "omniroute"] = "gemini"
    llm_fallback_provider: Literal["gemini", "omniroute", "none"] = "none"

    gemini_api_key: str = ""
    gemini_model: str = "gemini-3.6-flash"
    gemini_base_url: str = "https://generativelanguage.googleapis.com/v1beta"

    # OmniRoute is addressed as an OpenAI-compatible gateway.
    omniroute_api_key: str = ""
    omniroute_base_url: str = ""
    omniroute_model: str = "gpt-4o"
    omniroute_fallback_model: str = "claude-sonnet-5"

    # --- Web research (app/search.py, app/research.py) ---------------------
    # SerpAPI finds pages; the LLM above reads them. Empty: no research.
    serpapi_api_key: str = ""
    serpapi_base_url: str = "https://serpapi.com"
    serpapi_timeout_seconds: float = 30.0

    llm_timeout_seconds: float = 90.0
    llm_temperature: float = 0.7
    # Output cap per LLM call. A 4-email sequence needs ~1-2k tokens; without
    # a cap, OpenRouter reserves credit for the model's maximum (65k) and
    # refuses the call when the balance is lower. Thinking models count their
    # reasoning against it too, so keep it well above the answer's size.
    llm_max_output_tokens: int = 8192

    # --- Mail transport -----------------------------------------------------
    # "smtp"  -> plain SMTP submission (VPS relay, Outlook, Zoho, anything)
    # "graph" -> Microsoft Graph /sendMail with an Entra app
    # "brevo" -> Brevo transactional API (BREVO_API_KEY); also used by nurture
    mail_sender: Literal["smtp", "graph", "brevo"] = "smtp"
    # "imap"  -> IMAP polling
    # "graph" -> Microsoft Graph /messages polling
    mail_reader: Literal["imap", "graph"] = "imap"

    # SMTP defaults; an inbox row may override host/port/tls in its config JSON.
    smtp_host: str = "localhost"
    smtp_port: int = 587
    smtp_starttls: bool = True
    smtp_ssl: bool = False
    smtp_timeout_seconds: float = 30.0

    # IMAP defaults, same override rule.
    imap_host: str = "localhost"
    imap_port: int = 993
    imap_ssl: bool = True
    imap_folder: str = "INBOX"
    imap_timeout_seconds: float = 60.0

    # Brevo (only needed when MAIL_SENDER is "brevo").
    brevo_api_key: str = ""
    brevo_base_url: str = "https://api.brevo.com"

    # Microsoft Graph (only needed when a provider is "graph").
    graph_tenant_id: str = ""
    graph_client_id: str = ""
    graph_client_secret: str = ""

    # --- Sending identity ---------------------------------------------------
    unsubscribe_mailto: str = ""
    reply_to: str = ""

    # --- Calendar (meeting booking for reply triage) -----------------------
    # "calcom" books through Cal.com; "microsoft" through Microsoft Bookings
    # (round robin over the service's staff); "fake" is an in-memory calendar
    # for testing; "none" offers no slots (drafts ask the lead for times).
    # Google slots in as a further provider (app/calendar/).
    calendar_provider: Literal["none", "fake", "calcom", "google", "microsoft"] = "none"
    calendar_timeout_seconds: float = 20.0
    calcom_api_key: str = ""
    # The event type's number (e.g. 1234567) or its slug (e.g. 30min). A slug
    # also needs the Cal.com username: CALCOM_USERNAME, or taken from
    # CALCOM_BOOKING_URL (https://cal.com/<username>/<slug>).
    calcom_event_type_id: str = ""
    calcom_username: str = ""
    # Public booking page to put in emails, e.g. https://cal.com/you/30min
    calcom_booking_url: str = ""
    calcom_base_url: str = "https://api.cal.com"
    calcom_slots_api_version: str = "2024-09-04"
    calcom_bookings_api_version: str = "2026-02-25"
    # Reading bookings back (meetings booked through the link).
    calcom_list_bookings_api_version: str = "2026-05-01"
    # Microsoft Bookings (CALENDAR_PROVIDER=microsoft). Signs in with the
    # GRAPH_* app above. The business id is its mailbox address, e.g.
    # Sales@yourco.onmicrosoft.com; GET /calendar/microsoft/discover lists
    # businesses, services and staff ids.
    msbookings_business_id: str = ""
    msbookings_service_id: str = ""
    # Comma-separated staff ids in round-robin order. Empty: the staff
    # assigned to the service in Bookings.
    msbookings_staff_ids: str = ""
    # Public booking page for emails. Empty: the service's own page.
    msbookings_booking_url: str = ""
    # The business's IANA timezone, used only when Graph names a zone in
    # Windows form that cannot be read.
    msbookings_timezone: str = "UTC"
    # Fake calendar: meeting length and the host's working timezone.
    fake_calendar_timezone: str = "UTC"
    fake_calendar_booking_url: str = "https://cal.example.com/demo/30min"

    # --- Scheduler ----------------------------------------------------------
    run_workers: bool = True
    intake_interval_seconds: int = 1800
    send_interval_seconds: int = 1800
    poll_interval_seconds: int = 600  # reply check: every 10 minutes
    # Also runs right after a poll that brought in mail.
    triage_interval_seconds: int = 1800
    calendar_sync_interval_seconds: int = 3600  # pick up meetings booked through the link
    # Day-before meeting reminders (the window is a Reply triage setting).
    reminder_interval_seconds: int = 900
    # Brevo engagement sync: opens, clicks, bounces, complaints (MAIL_SENDER=brevo).
    engagement_interval_seconds: int = 600

    # --- Email Nurture ------------------------------------------------------
    # Nurture sends from its own account, never from the cold inboxes, so
    # complaints about cold outbound cannot hurt nurture deliverability.
    # The password is NURTURE_SMTP_PASSWORD (and NURTURE_IMAP_PASSWORD if it
    # differs). Host/port/TLS default to the SMTP_* / IMAP_* values above.
    nurture_workers: bool = True
    nurture_from_email: str = ""
    nurture_from_name: str = ""
    nurture_smtp_host: str = ""
    nurture_smtp_port: int = 0
    nurture_imap_host: str = ""
    # Where replies go: an inbox Reply Triage already reads. Default: the
    # first active cold inbox.
    nurture_reply_to: str = ""
    # Public base for tracked links and the unsubscribe page, reachable
    # without login. Default: APP_PUBLIC_URL + "/api" (the console proxy).
    # Set it to your HTTPS subdomain once you have one.
    nurture_public_url: str = ""
    nurture_enroll_interval_seconds: int = 900
    nurture_generate_interval_seconds: int = 900
    nurture_send_interval_seconds: int = 900
    nurture_poll_interval_seconds: int = 900
    nurture_reconcile_interval_seconds: int = 3600

    # --- Misc ---------------------------------------------------------------
    # production: nurture emails go out automatically on schedule.
    # dev: they are written but only sent when you click "Send now" (Review).
    app_env: Literal["dev", "production"] = "production"
    dry_run: bool = False
    log_level: str = "INFO"
    # Optional bearer token for scripts/cron. The console itself signs in
    # through CMS (APP_PUBLIC_URL, CMS_PUBLIC_URL, SSO_CLIENT_SECRET; app/auth.py).
    api_key: str = ""


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()  # type: ignore[call-arg]

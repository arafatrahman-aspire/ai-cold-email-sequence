# Database migrations

Run them in the Supabase **SQL Editor**, in number order. Every file can be
run again safely. Everything this project owns lives in the `cold_email`
schema; the shared `public` tables (`existing_schema.sql`) are only read,
never altered. The single write to a shared table anywhere is setting
`public.leads.status = 'DNC'` when someone unsubscribes.

| File | What it does |
|---|---|
| `0001_init.sql` | Cold sequence: tables (enrollments, emails, inboxes, replies, suppression list, settings) and their functions |
| `0002_seed.sql` | Your sending inbox. **Edit the email address first.** |
| `0003_review.sql` | "Needs review" list and retry |
| `0004_send_now.sql` | "Send next email now" |
| `0005_replies.sql` | Replies list and reply alerts |
| `0006_triage.sql` | Reply Triage: categories, AI drafts, meetings, referrals, snooze |
| `0007_conversation.sql` | The last few emails of a thread, for the AI |
| `0008_meeting_sync.sql` | Meetings booked through the Cal.com link |
| `0009_lead_browser.sql` | Enroll page: list every lead, enroll or remove with one click |
| `0010_nurture.sql` | Email Nurture: 3 tables (enrollments, emails, timeline) and their functions. Briefs, fallback emails and resources live in the existing `settings` table |
| `0011_nurture_and_cold.sql` | One sequence at a time: three cold functions get one extra line each, marked `-- NEW` |
| `0012_nurture_lead_list.sql` | Nurture Leads tab (all leads, tick to enroll) and "Send now" for APP_ENV=dev |
| `0013_cold_email_edit.sql` | See and edit a lead's drafted cold emails before they are sent |
| `0014_lead_journey.sql` | One lead's whole story on one page (read only) |
| `0015_triage_tools.sql` | Reply cards: book a time, fix a lead's timezone; 1 new table (`draft_edits`) so the AI learns from edited answers |
| `0016_nurture_tools.sql` | Nurture calendar and plain-words hand-off reasons (read only) |
| `0017_campaigns.sql` | Campaigns: 2 new tables (`campaigns`, `campaign_leads`). Two sending functions get one extra line each, marked `-- NEW`, so a paused campaign's emails wait |
| `0018_cascading.sql` | Deleting an enrollment now deletes all of that lead's data (emails, replies, drafts, meetings, nurture, referred contact). The suppression list is kept. No data is changed when you run it |
| `0019_reminders_and_engagement.sql` | Day-before meeting reminders (`meetings.reminder_sent_at`), and Brevo engagement (1 new table, `email_events`: delivered, opened, clicked, bounced, spam). No data is changed |
| `0020_reply_handled.sql` | A reply that needed a person stops showing "Needs you" once its answer is approved or someone marks it handled |
| `0021_campaign_resources.sql` | Campaigns get resources, picks from the shared resource library and their own send days (3 columns). A lead can be in several campaigns (`campaign_leads` key becomes lead + campaign). No data is changed |
| `0022_deliverability.sql` | Deliverability statistics (per campaign, per email of the sequence, clicked links, problems), automatic campaign pause, and held emails a person reviews (`emails.held_reason`, `campaigns.paused_reason`). Two sending functions get one extra line each, marked `-- NEW`. No data is changed |
| `0023_campaign_stats.sql` | Statistics for one campaign or all cold email (funnel, each email, activity per day, where leads are) and a campaign's lead list. Read only |
| `0024_research_and_noshows.sql` | Campaign AI insights (web research, editable), a per-company news cache for email 1, and meeting outcomes (held / no-show) with the no-show reschedule email and its statistics |
| `0025_dev_reset.sql` | Test environments only (`APP_ENV=dev`): **Reset** on the Leads page deletes one lead's whole history (cold emails, replies, answers, meetings, nurture, engagement, suppression; clears a DNC this project set) so it can be enrolled as new. Adds one function; no data is changed by running it |
| `0026_lead_directory.sql` | One **Leads** page for everything: every lead with its cold sequence, Email Nurture, replies, meetings and engagement in one row, a stage, filters and search; and what the shared tables know about a lead (Apollo/prospect data, company profile, score) for the lead page. Read only |

`0017` replaces two functions first defined in `0001` and `0004`. If you ever
re-run `0001` or `0004`, run `0017` again afterwards. `0021` replaces several
of `0017`'s campaign functions, and `0022` replaces `0021`'s
`campaign_set_status` and `0017`'s two sending functions: when re-running an
older file, run the later ones again after it.

After running a file, nothing else is needed: each ends by telling the API to
reload. The first time only: Project Settings → Data API → Exposed schemas →
add `cold_email`.

To remove everything this project created: `../revert.sql` (read its header
first).

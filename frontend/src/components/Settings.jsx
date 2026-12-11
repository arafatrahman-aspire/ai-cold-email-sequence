import { useEffect, useMemo, useState } from 'react'
import { api } from '../api.js'
import {
  CheckList,
  GapsEditor,
  HourSelect,
  NumberInput,
  RegionsEditor,
  Row,
  Toggle,
  WeekdayPicker,
  describeDays,
  hourLabel,
  regionKeyError,
  regionsToRows,
  rowsToRegions,
} from './settingsControls.jsx'
import AlertSettings from './AlertSettings.jsx'
import { BlockAddress } from './Tools.jsx'
import { Badge, Card, ErrorNote, Spinner, useAction, toast } from './ui.jsx'

// Mirrors the backend's defaults, used when a setting is not in the table yet.
const DEFAULTS = {
  business_hours: { start_hour: 9, end_hour: 17, weekdays: [0, 1, 2, 3, 4] },
  // Same as the seed in supabase/migrations/0001_init.sql.
  business_hours_by_region: Object.fromEntries(
    ['BD', 'SA', 'IL', 'EG', 'QA', 'KW', 'OM', 'BH', 'JO', 'IQ', 'DZ'].map((c) => [c, { weekdays: [6, 0, 1, 2, 3] }]),
  ),
  step_gaps_business_days: [0, 3, 7, 12],
  default_daily_cap: 15,
  intake_batch_size: 10,
  send_batch_size: 25,
  max_send_attempts: 3,
  llm_max_body_chars: 2200,
  llm_min_body_chars: 120,
  contactable_lead_statuses: ['New', 'No Answer', 'Busy', 'Call Later', 'In Progress'],
  skip_if_in_email_nurture: true,
  deliverability: { auto_pause: true, window_days: 14, min_sent: 20, max_bounce_rate: 0.05, max_spam_rate: 0.003 },
  research: { company_news: true, cache_days: 14, max_age_months: 12 },
}
// Only these are edited (and saved) here; other settings have their own pages.
const KEYS = Object.keys(DEFAULTS)

// public.leads.status values (supabase/existing_schema.sql).
const LEAD_STATUSES = [
  'New', 'Interested', 'Not Interested', 'Busy', 'Call Later', 'Wrong Number',
  'Already Enrolled', 'Budget Issue', 'Wants Employer Approval', 'Payment Pending',
  'Paid', 'Escalated to Human', 'In Progress', 'No Answer', 'DNC',
  'Consultation Booked', 'Lost / Closed',
]

// Statuses that almost always mean "don't cold-email this person".
const RISKY_STATUSES = ['DNC', 'Not Interested', 'Wrong Number', 'Paid', 'Lost / Closed', 'Already Enrolled']

const HOUR_PRESETS = [
  ['Mon–Fri, 9–5', { start_hour: 9, end_hour: 17, weekdays: [0, 1, 2, 3, 4] }],
  ['Mon–Fri, 8–6', { start_hour: 8, end_hour: 18, weekdays: [0, 1, 2, 3, 4] }],
  ['Mornings only', { start_hour: 8, end_hour: 12, weekdays: [0, 1, 2, 3, 4] }],
]

const SECTIONS = [
  ['set-schedule', 'Schedule'],
  ['set-limits', 'Sending limits'],
  ['set-who', 'Who can be emailed'],
  ['set-deliverability', 'Deliverability'],
  ['set-ai', 'AI drafting'],
  ['set-notify', 'Alerts'],
  ['set-block', 'Block an address'],
]

const words = (chars) => Math.round((Number(chars) || 0) / 6)

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const isInt = (n, min, max) => Number.isInteger(n) && n >= min && n <= max

// The region map is edited as a list; everything else is edited as stored.
const toDraft = (values) => ({
  ...values,
  business_hours_by_region: regionsToRows(values.business_hours_by_region),
})
const fromDraft = (draft) => ({
  ...draft,
  business_hours_by_region: rowsToRegions(draft.business_hours_by_region),
})

function validate(d) {
  const e = {}
  const rs = d.research
  if (rs && !(Number.isInteger(Number(rs.cache_days)) && rs.cache_days >= 1 && rs.cache_days <= 180)) e.research_cache = 'Use 1 to 180 days.'
  if (rs && !(Number.isInteger(Number(rs.max_age_months)) && rs.max_age_months >= 1 && rs.max_age_months <= 36)) e.research_age = 'Use 1 to 36 months.'
  const bh = d.business_hours
  if (!(bh.start_hour < bh.end_hour)) e.business_hours = 'The end time must be after the start time.'
  else if (!bh.weekdays?.length) e.business_hours = 'Pick at least one work day.'

  const gaps = d.step_gaps_business_days
  if (!gaps.length) e.step_gaps_business_days = 'The sequence needs at least one email.'
  else if (!gaps.every((g) => isInt(g, 0, 90))) e.step_gaps_business_days = 'Use whole numbers from 0 to 90.'
  else if (gaps.some((g, i) => i > 0 && g <= gaps[i - 1]))
    e.step_gaps_business_days = 'Wait at least 1 business day between emails.'

  const rows = d.business_hours_by_region
  const keys = rows.map((r) => r.key)
  for (const { key, ov } of rows) {
    const keyErr = regionKeyError(key, keys)
    const start = ov.start_hour ?? bh.start_hour
    const end = ov.end_hour ?? bh.end_hour
    if (keyErr) e.business_hours_by_region = 'Fix the highlighted region.'
    else if (!(start < end)) e.business_hours_by_region = `${key}: the end time must be after the start time.`
    else if (Array.isArray(ov.weekdays) && !ov.weekdays.length)
      e.business_hours_by_region = `${key}: pick at least one work day.`
  }

  if (!isInt(d.default_daily_cap, 1, 2000)) e.default_daily_cap = 'Use a whole number from 1 to 2000.'
  if (!isInt(d.max_send_attempts, 1, 10)) e.max_send_attempts = 'Use a whole number from 1 to 10.'
  if (!isInt(d.send_batch_size, 1, 100)) e.send_batch_size = 'Use a whole number from 1 to 100.'
  if (!isInt(d.intake_batch_size, 1, 100)) e.intake_batch_size = 'Use a whole number from 1 to 100.'
  if (!isInt(d.llm_min_body_chars, 20, 5000) || !isInt(d.llm_max_body_chars, 50, 10000))
    e.body_chars = 'Use whole numbers (minimum 20, maximum up to 10000).'
  else if (d.llm_min_body_chars >= d.llm_max_body_chars) e.body_chars = 'The minimum must be below the maximum.'

  if (!d.contactable_lead_statuses.length) e.contactable_lead_statuses = 'Pick at least one, or nobody can be emailed.'

  const dl = d.deliverability
  if (!isInt(dl.window_days, 1, 90)) e.dl_window = 'Use 1 to 90 days.'
  if (!isInt(dl.min_sent, 1, 10000)) e.dl_min = 'Use a whole number from 1.'
  if (!(dl.max_bounce_rate > 0 && dl.max_bounce_rate <= 1)) e.dl_bounce = 'Use a percentage above 0.'
  if (!(dl.max_spam_rate > 0 && dl.max_spam_rate <= 1)) e.dl_spam = 'Use a percentage above 0.'
  return e
}

function KillSwitch({ enabled, onSaved }) {
  const [{ busy, error }, save] = useAction((value) => api.putSetting('sequence_enabled', value))
  return (
    <Card className={`kill-switch ${enabled ? '' : 'is-off'}`}>
      <div className="kill-row">
        <div>
          <div className="kill-title">
            <h2>Sending</h2>
            <Badge tone={enabled ? 'good' : 'warning'}>{enabled ? 'On' : 'Paused'}</Badge>
          </div>
          <p className="muted">
            {enabled
              ? 'Cold emails and approved reply answers go out on schedule. Turn off to stop both immediately; this saves right away.'
              : 'Cold emails and reply answers are paused. Drafting and reading replies still run. Turn on to resume.'}
          </p>
        </div>
        <Toggle
          label="Sending"
          checked={enabled}
          disabled={busy}
          onChange={async (v) => {
            if ((await save(v)) !== undefined) onSaved()
          }}
        />
      </div>
      <ErrorNote error={error} />
    </Card>
  )
}

function Section({ id, title, subtitle, children }) {
  return (
    <section id={id} className="set-anchor">
      <Card title={title} subtitle={subtitle} className="set-section">
        <div className="set-rows">{children}</div>
      </Card>
    </section>
  )
}

export default function Settings() {
  const [original, setOriginal] = useState(null)
  const [draft, setDraft] = useState(null)
  const [savedAt, setSavedAt] = useState(null)

  const [{ busy: loading, error: loadError }, load] = useAction(async () => {
    const res = await api.settings()
    const values = { ...DEFAULTS }
    for (const s of res.settings || []) {
      if (KEYS.includes(s.key) || s.key === 'sequence_enabled') values[s.key] = s.value
    }
    values.deliverability = { ...DEFAULTS.deliverability, ...(values.deliverability || {}) }
    values.research = { ...DEFAULTS.research, ...(values.research || {}) }
    setOriginal(values)
    setDraft(toDraft(values))
  })

  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const current = useMemo(() => (draft ? fromDraft(draft) : null), [draft])
  const dirtyKeys = useMemo(
    () =>
      current
        ? Object.keys(current).filter((k) => k !== 'sequence_enabled' && !same(current[k], original[k]))
        : [],
    [current, original],
  )
  const errors = useMemo(() => (draft ? validate(draft) : {}), [draft])
  const hasErrors = Object.keys(errors).length > 0

  const [{ busy: saving, error: saveError }, save] = useAction(async () => {
    for (const key of dirtyKeys) {
      await api.putSetting(key, current[key])
    }
    setSavedAt(new Date())
    toast.success('Settings saved')
    await load()
  })

  // Warn before leaving with unsaved changes.
  useEffect(() => {
    if (!dirtyKeys.length) return undefined
    const warn = (e) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirtyKeys.length])

  if (!draft) {
    return (
      <div className="stack">
        <div className="toolbar">
          <h1>Settings</h1>
          {loading && <Spinner />}
        </div>
        <ErrorNote error={loadError} onRetry={load} />
      </div>
    )
  }

  const set = (key) => (value) => setDraft((d) => ({ ...d, [key]: value }))
  // Offer "Reset to default" only when the current value differs.
  const resetter = (key) =>
    same(key === 'business_hours_by_region' ? rowsToRegions(draft[key]) : draft[key], DEFAULTS[key])
      ? undefined
      : () => set(key)(key === 'business_hours_by_region' ? regionsToRows(DEFAULTS[key]) : DEFAULTS[key])
  const riskyPicked = draft.contactable_lead_statuses.filter((x) => RISKY_STATUSES.includes(x))
  const bh = draft.business_hours
  const setBH = (patch) => set('business_hours')({ ...bh, ...patch })
  const gaps = draft.step_gaps_business_days
  const lastGap = Number(gaps[gaps.length - 1]) || 0
  const dl = draft.deliverability
  const setDL = (patch) => set('deliverability')({ ...dl, ...patch })
  const pctIn = (v) => (v === '' ? '' : Math.round(v * 1000) / 10)
  const pctOut = (v) => (v === '' ? '' : Number(v) / 100)

  return (
    <div className="stack settings-page">
      <div className="toolbar">
        <div>
          <h1>General settings</h1>
          <p className="muted">How cold emails are scheduled and checked. Changes apply within a minute of saving. No restart needed.</p>
        </div>
        {loading && <Spinner />}
      </div>
      <ErrorNote error={loadError} onRetry={load} />

      <KillSwitch enabled={original.sequence_enabled !== false} onSaved={load} />

      <nav className="set-nav" aria-label="Jump to section">
        {SECTIONS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            className="chip"
            onClick={() => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
          >
            {label}
          </button>
        ))}
      </nav>

      <Section id="set-schedule" title="Schedule" subtitle="When emails go out. Times are in each lead's own local time, so a lead in London gets London hours.">
        <Row
          label="Business hours"
          description={`Emails go out ${describeDays(bh.weekdays)}, ${hourLabel(bh.start_hour)}–${hourLabel(bh.end_hour)}.`}
          error={errors.business_hours}
          onReset={resetter('business_hours')}
        >
          <div className="presets">
            {HOUR_PRESETS.map(([label, value]) => (
              <button
                key={label}
                type="button"
                className={`chip chip-sm ${same(bh, value) ? 'is-active' : ''}`}
                onClick={() => set('business_hours')(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="hours">
            <HourSelect label="Start" value={bh.start_hour} onChange={(h) => setBH({ start_hour: h })} />
            <span className="muted">to</span>
            <HourSelect label="End" from={1} to={24} value={bh.end_hour} onChange={(h) => setBH({ end_hour: h })} />
          </div>
          <WeekdayPicker label="Work days" value={bh.weekdays} onChange={(d) => setBH({ weekdays: d })} />
        </Row>
        <Row
          label="Default send days"
          description={`${gaps.length} email${gaps.length === 1 ? '' : 's'} over ${lastGap} business day${lastGap === 1 ? '' : 's'}. A campaign can set its own days. A reply, bounce or unsubscribe stops the rest automatically.`}
          error={errors.step_gaps_business_days}
          onReset={resetter('step_gaps_business_days')}
        >
          <GapsEditor value={gaps} onChange={set('step_gaps_business_days')} weekdays={bh.weekdays} />
        </Row>
        <Row
          label="Regional differences"
          description="For countries with a different work week or hours, e.g. Bangladesh (Sun–Thu). Anything left on Default follows the business hours above."
          error={errors.business_hours_by_region}
          onReset={resetter('business_hours_by_region')}
        >
          <RegionsEditor rows={draft.business_hours_by_region} onChange={set('business_hours_by_region')} defaults={bh} />
        </Row>
      </Section>

      <Section id="set-limits" title="Sending limits" subtitle="Sending too much too fast lands you in spam. These keep each inbox's volume safe.">
        <Row
          label="Daily limit per inbox"
          description="Emails one inbox may send per day, unless the inbox has its own limit. Recommended: 10–20 for a new inbox, raised slowly over weeks."
          error={errors.default_daily_cap}
          warning={draft.default_daily_cap > 50 ? 'Over 50 a day from one inbox is risky unless it has been warmed up.' : null}
          onReset={resetter('default_daily_cap')}
        >
          <NumberInput value={draft.default_daily_cap} min={1} max={2000} suffix="emails / day" onChange={set('default_daily_cap')} />
        </Row>
        <Row label="Retries" description="If sending fails (e.g. a network hiccup), try this many times before giving up." error={errors.max_send_attempts} onReset={resetter('max_send_attempts')}>
          <NumberInput value={draft.max_send_attempts} min={1} max={10} suffix="attempts" onChange={set('max_send_attempts')} />
        </Row>
        <Row label="Emails per run" description="How many due emails one sending run (every 3 minutes) handles. Rarely needs changing." error={errors.send_batch_size} onReset={resetter('send_batch_size')}>
          <NumberInput value={draft.send_batch_size} min={1} max={100} suffix="per run" onChange={set('send_batch_size')} />
        </Row>
      </Section>

      <Section id="set-who" title="Who can be emailed" subtitle="Leads come from the shared leads table; these rules decide who is allowed in.">
        <Row
          label="Allowed lead statuses"
          description="Only leads with one of these statuses can be enrolled. If another project changes a lead to anything else (DNC, Paid, …), its emails stop."
          error={errors.contactable_lead_statuses}
          warning={
            riskyPicked.length
              ? `${riskyPicked.join(', ')} usually means the person should not get cold email.`
              : null
          }
          onReset={resetter('contactable_lead_statuses')}
        >
          <CheckList options={LEAD_STATUSES} value={draft.contactable_lead_statuses} onChange={set('contactable_lead_statuses')} />
        </Row>
        <Row
          label="Skip leads in another email journey"
          description="Don't enroll a lead who already has an email journey from another system, so nobody gets two at once. Applies to the cold sequence and Email Nurture."
        >
          <Toggle label="Skip leads in another email journey" checked={draft.skip_if_in_email_nurture === true} onChange={set('skip_if_in_email_nurture')} />
        </Row>
      </Section>

      <Section id="set-deliverability" title="Deliverability" subtitle="Protects your sending reputation. Numbers come from Brevo (bounces, addresses that do not exist, spam complaints).">
        <Row
          label="Pause a campaign automatically"
          description={dl.auto_pause
            ? 'A running campaign over a limit below is paused, its unsent emails are held for review (Drafts → Held), and an alert is sent.'
            : 'Off: a campaign over a limit only triggers an alert; it keeps sending.'}
        >
          <Toggle label="Pause a campaign automatically" checked={dl.auto_pause === true} onChange={(v) => setDL({ auto_pause: v })} />
        </Row>
        <Row label="Bounce limit" error={errors.dl_bounce}
          description="Hard bounces, addresses that do not exist and blocked emails, as a share of emails sent. 2–5% is the usual ceiling."
          warning={dl.max_bounce_rate > 0.08 ? 'Above 8% most providers start filtering your mail.' : null}>
          <NumberInput value={pctIn(dl.max_bounce_rate)} min={0.1} max={100} width={90} suffix="% of sent" onChange={(v) => setDL({ max_bounce_rate: pctOut(v) })} />
        </Row>
        <Row label="Spam limit" error={errors.dl_spam}
          description="Spam complaints as a share of emails sent. Gmail requires under 0.3%; aim for under 0.1%."
          warning={dl.max_spam_rate > 0.003 ? 'Above 0.3% Gmail may reject your mail.' : null}>
          <NumberInput value={pctIn(dl.max_spam_rate)} min={0.1} max={100} width={90} suffix="% of sent" onChange={(v) => setDL({ max_spam_rate: pctOut(v) })} />
        </Row>
        <Row label="Judged over" error={errors.dl_window || errors.dl_min}
          description="Recent emails only, and only once enough were sent to judge fairly. Fewer than that shows a warning but never pauses.">
          <div className="hours">
            <NumberInput value={dl.window_days} min={1} max={90} width={80} suffix="days," onChange={(v) => setDL({ window_days: v })} />
            <span className="muted">at least</span>
            <NumberInput value={dl.min_sent} min={1} max={10000} width={90} suffix="emails sent" onChange={(v) => setDL({ min_sent: v })} />
          </div>
        </Row>
      </Section>

      <Section id="set-ai" title="AI drafting" subtitle="Quality checks each drafted email must pass before it can be sent.">
        <Row label="Look up company news before email 1"
          description={draft.research.company_news
            ? 'A Google search (SerpAPI, needs SERPAPI_API_KEY; the AI model reads the results) looks for recent news about the lead’s company or sector: a breach in the sector, a new regulation, a security hire, funding, an audit. Email 1 may mention one item; only items that point at a real search result (and, for company news, name the company) are used. Shown on the lead’s page.'
            : 'Off: email 1 is written from the campaign and the lead’s title only.'}>
          <Toggle label="Look up company news before email 1" checked={draft.research.company_news === true}
            onChange={(v) => set('research')({ ...draft.research, company_news: v })} />
        </Row>
        {draft.research.company_news && (
          <Row label="News search" error={errors.research_cache || errors.research_age}
            description="Leads at the same company share one search for this long. Older news is ignored (regulations count for three times as long).">
            <div className="hours">
              <span className="muted">reuse for</span>
              <NumberInput value={draft.research.cache_days} min={1} max={180} width={80} suffix="days," onChange={(v) => set('research')({ ...draft.research, cache_days: v })} />
              <span className="muted">news from the last</span>
              <NumberInput value={draft.research.max_age_months} min={1} max={36} width={80} suffix="months" onChange={(v) => set('research')({ ...draft.research, max_age_months: v })} />
            </div>
          </Row>
        )}
        <Row
          label="Email length"
          description={`About ${words(draft.llm_min_body_chars)}–${words(draft.llm_max_body_chars)} words. Emails outside this range are rewritten, then flagged for review. Short emails get more replies.`}
          error={errors.body_chars}
          onReset={
            draft.llm_min_body_chars !== DEFAULTS.llm_min_body_chars || draft.llm_max_body_chars !== DEFAULTS.llm_max_body_chars
              ? () => setDraft((d) => ({ ...d, llm_min_body_chars: DEFAULTS.llm_min_body_chars, llm_max_body_chars: DEFAULTS.llm_max_body_chars }))
              : undefined
          }
        >
          <div className="hours">
            <NumberInput value={draft.llm_min_body_chars} min={20} max={5000} width={90} onChange={set('llm_min_body_chars')} />
            <span className="muted">to</span>
            <NumberInput value={draft.llm_max_body_chars} min={50} max={10000} width={90} suffix="characters" onChange={set('llm_max_body_chars')} />
          </div>
        </Row>
        <Row label="Leads per drafting run" description="How many new leads one drafting run (every 5 minutes) writes emails for. Each costs one AI call." error={errors.intake_batch_size} onReset={resetter('intake_batch_size')}>
          <NumberInput value={draft.intake_batch_size} min={1} max={100} suffix="per run" onChange={set('intake_batch_size')} />
        </Row>
      </Section>

      <section id="set-notify" className="set-anchor"><AlertSettings /></section>
      <section id="set-block" className="set-anchor"><BlockAddress /></section>

      {(dirtyKeys.length > 0 || saveError || savedAt) && (
        <div className={`save-bar ${dirtyKeys.length ? 'is-dirty' : ''}`} role="status">
          <span>
            {saveError ? (
              <span className="field-error">Could not save: {saveError.message}</span>
            ) : dirtyKeys.length ? (
              hasErrors ? (
                <span className="field-error">Fix the highlighted fields to save.</span>
              ) : (
                `${dirtyKeys.length} unsaved change${dirtyKeys.length === 1 ? '' : 's'}`
              )
            ) : (
              <>
                <Badge tone="good">Saved</Badge> {savedAt.toLocaleTimeString()}
              </>
            )}
          </span>
          {dirtyKeys.length > 0 && (
            <div className="save-actions">
              <button className="btn btn-ghost btn-sm" disabled={saving} onClick={() => setDraft(toDraft(original))}>
                Discard
              </button>
              <button className="btn btn-primary btn-sm" disabled={saving || hasErrors} onClick={() => save()}>
                {saving ? <Spinner /> : null} Save changes
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

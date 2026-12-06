import { useState } from 'react'
import { api } from '../api.js'
import { PERSONAS, formatNumber, shortDateTime } from '../labels.js'
import { StatTile } from './Dashboard.jsx'
import { LeadLink } from './LeadJourney.jsx'
import { Badge, Card, ErrorNote, Spinner, useAction, useAutoRefresh } from './ui.jsx'

const PERIODS = [[7, '7 days'], [14, '14 days'], [30, '30 days'], [90, '90 days']]

const pct = (n, d) => (d ? `${((n / d) * 100).toFixed(n && n / d < 0.1 ? 1 : 0)}%` : '—')
const rate = (r) => `${(r * 100).toFixed(r && r < 0.1 ? 1 : 0)}%`

const HEALTH = {
  ok: ['good', 'Healthy'],
  warning: ['warning', 'Watch'],
  critical: ['critical', 'Problem'],
}

// What happened to an email, in plain words.
export const PROBLEM_KINDS = {
  bounced: ['critical', 'Bounced'],
  invalid: ['critical', 'Address does not exist'],
  blocked: ['critical', 'Blocked by the receiver'],
  spam: ['critical', 'Marked as spam'],
  soft_bounce: ['warning', 'Temporary bounce'],
  unsubscribed: ['neutral', 'Unsubscribed'],
  send_failed: ['warning', 'Could not be sent'],
  mailbox_bounce: ['critical', 'Bounce notice in the inbox'],
}

function HealthBadge({ health }) {
  const [tone, label] = HEALTH[health?.status] || HEALTH.ok
  return <Badge tone={tone}>{label}</Badge>
}

function Campaigns({ rows }) {
  if (!rows.length) return <p className="muted">No cold emails were sent in this period.</p>
  // Best first: reply rate, then fewest problems.
  const sorted = [...rows].sort((a, b) => b.health.reply_rate - a.health.reply_rate || a.health.bounce_rate - b.health.bounce_rate)
  const best = sorted.find((r) => r.sent >= 10 && r.health.status === 'ok')
  return (
    <div className="table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th>Campaign</th><th>Health</th><th className="num">Sent</th><th className="num">Delivered</th>
            <th className="num">Opened</th><th className="num">Clicked</th><th className="num">Replied</th>
            <th className="num">Interested</th><th className="num">Meetings</th><th className="num">Bounced</th>
            <th className="num">Spam</th><th className="num">To review</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((r) => (
            <tr key={r.campaign_id || 'general'}>
              <td>
                {r.campaign_id ? <a className="lead-link" href={`#outreach/campaigns/${r.campaign_id}`}><strong>{r.name}</strong></a> : <strong>{r.name}</strong>}
                {best === r && <span className="tag tag-good">Best reply rate</span>}
                <div className="muted">
                  {r.campaign_id ? ({ active: 'Running', paused: 'Paused', draft: 'Not started', ended: 'Ended' }[r.status] || r.status) : 'Leads outside any campaign'}
                </div>
              </td>
              <td>
                <HealthBadge health={r.health} />
                {r.health.reasons.length > 0 && <div className="muted cell-note">{r.health.reasons.join('; ')}</div>}
              </td>
              <td className="num">{formatNumber(r.sent)}</td>
              <td className="num">{pct(r.delivered, r.sent)}</td>
              <td className="num">{rate(r.health.open_rate)}</td>
              <td className="num">{rate(r.health.click_rate)}</td>
              <td className="num"><strong>{rate(r.health.reply_rate)}</strong><div className="muted">{formatNumber(r.replied)}</div></td>
              <td className="num">{formatNumber(r.interested)}</td>
              <td className="num">{formatNumber(r.meetings)}</td>
              <td className={`num ${r.health.bounce_rate > 0 ? 'is-bad' : ''}`}>
                {rate(r.health.bounce_rate)}
                {r.invalid > 0 && <div className="muted">{formatNumber(r.invalid)} invalid</div>}
              </td>
              <td className={`num ${r.spam > 0 ? 'is-bad' : ''}`}>{rate(r.health.spam_rate)}</td>
              <td className="num">
                {r.held + r.failed > 0
                  ? <a href={`#outreach/drafts/${r.held ? 'held' : 'failed'}`}>{formatNumber(r.held + r.failed)}</a>
                  : <span className="muted">0</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Steps({ rows }) {
  if (!rows.length) return <p className="muted">Nothing sent yet.</p>
  const best = [...rows].filter((r) => r.sent >= 10).sort((a, b) => b.replied / b.sent - a.replied / a.sent)[0]
  return (
    <div className="table-wrap">
      <table className="data-table">
        <thead>
          <tr><th>Email</th><th className="num">Sent</th><th className="num">Opened</th><th className="num">Clicked</th>
            <th className="num">Replied</th><th className="num">Interested</th><th className="num">Bounced</th><th className="num">Spam</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.step}>
              <td><strong>Email {r.step}</strong>{best === r && <span className="tag tag-good">Most replies</span>}</td>
              <td className="num">{formatNumber(r.sent)}</td>
              <td className="num">{pct(r.opened, r.delivered || r.sent)}</td>
              <td className="num">{pct(r.clicked, r.delivered || r.sent)}</td>
              <td className="num"><strong>{pct(r.replied, r.sent)}</strong></td>
              <td className="num">{formatNumber(r.interested)}</td>
              <td className={`num ${r.bounced ? 'is-bad' : ''}`}>{pct(r.bounced, r.sent)}</td>
              <td className={`num ${r.spam ? 'is-bad' : ''}`}>{pct(r.spam, r.sent)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Personas({ rows }) {
  if (!rows.length) return null
  return (
    <div className="table-wrap">
      <table className="data-table">
        <thead><tr><th>Persona</th><th className="num">Sent</th><th className="num">Replied</th><th className="num">Interested</th><th className="num">Bounced</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.persona}>
              <td>{PERSONAS[r.persona] || 'Not yet classified'}</td>
              <td className="num">{formatNumber(r.sent)}</td>
              <td className="num">{pct(r.replied, r.sent)}</td>
              <td className="num">{formatNumber(r.interested)}</td>
              <td className={`num ${r.bounced ? 'is-bad' : ''}`}>{pct(r.bounced, r.sent)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Links({ rows }) {
  if (!rows.length) {
    return <p className="muted">No clicks recorded. Cold emails carry no links; clicks come from reply answers and Email Nurture (click tracking must be on in Brevo).</p>
  }
  return (
    <div className="table-wrap">
      <table className="data-table">
        <thead><tr><th>Link</th><th className="num">Clicks</th><th className="num">People</th><th>Campaigns</th><th>From</th><th>Last click</th></tr></thead>
        <tbody>
          {rows.map((l) => (
            <tr key={l.link}>
              <td className="cell-link"><a href={l.link} target="_blank" rel="noreferrer noopener">{l.link}</a></td>
              <td className="num"><strong>{formatNumber(l.clicks)}</strong></td>
              <td className="num">{formatNumber(l.leads)}</td>
              <td>{(l.campaigns || []).join(', ') || 'General'}</td>
              <td>{(l.sources || []).map((s) => ({ cold: 'Cold email', nurture: 'Nurture', answer: 'Reply answer' }[s] || s)).join(', ')}</td>
              <td className="muted">{shortDateTime(l.last_at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Problems({ days }) {
  const [kind, setKind] = useState('')
  const [rows, setRows] = useState(null)
  const [{ busy, error }, load] = useAction(async (k = kind) => setRows((await api.deliverabilityProblems(days, k)).problems))
  useAutoRefresh(() => load(kind), [days, kind])
  return (
    <div className="stack">
      <div className="chips" role="group" aria-label="Filter problems">
        {[['', 'All'], ...Object.entries(PROBLEM_KINDS).map(([k, [, label]]) => [k, label])].map(([k, label]) => (
          <button key={k} type="button" className={`chip ${kind === k ? 'is-active' : ''}`} aria-pressed={kind === k}
            onClick={() => setKind(k)}>{label}</button>
        ))}
      </div>
      <ErrorNote error={error} onRetry={() => load()} />
      {!rows ? (busy && <Spinner label="Loading…" />) : rows.length === 0 ? (
        <p className="muted">No problems in this period.</p>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead><tr><th>When</th><th>What</th><th>Lead</th><th>Why</th><th>Campaign</th><th>Email</th></tr></thead>
            <tbody>
              {rows.map((p, i) => {
                const [tone, label] = PROBLEM_KINDS[p.kind] || ['neutral', p.kind]
                return (
                  <tr key={`${p.kind}-${p.at}-${i}`}>
                    <td className="muted nowrap">{shortDateTime(p.at)}</td>
                    <td><Badge tone={tone}>{label}</Badge></td>
                    <td>
                      {p.lead_id ? <LeadLink leadId={p.lead_id}>{p.lead_name || p.email}</LeadLink> : (p.lead_name || p.email)}
                      {p.lead_name && <div className="muted">{p.email}</div>}
                    </td>
                    <td className="cell-note">{p.reason || <span className="muted">—</span>}</td>
                    <td>{(p.campaigns || []).join(', ') || 'General'}</td>
                    <td>
                      {p.step_number ? `Email ${p.step_number}` : ({ nurture: 'Nurture', answer: 'Reply answer' }[p.source] || '—')}
                      {p.subject && <div className="muted">{p.subject}</div>}
                      {p.kind === 'send_failed' && <div><a href="#outreach/drafts/failed">Review</a></div>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

export default function Deliverability() {
  const [days, setDays] = useState(null)
  const [data, setData] = useState(null)
  const [{ busy, error }, load] = useAction(async () => setData(await api.deliverability(days)))
  useAutoRefresh(load, [days])
  const missing = error?.message?.includes('deliverability_report')
  const t = data?.totals
  const window = data?.days

  return (
    <div className="stack">
      <div className="toolbar">
        <div>
          <h1>Deliverability</h1>
          <p className="muted">
            What happened to the cold emails: delivered, opened, clicked, replied, bounced or marked as spam.
            Events come from Brevo every 10 minutes.
          </p>
        </div>
        <div className="toolbar-actions">
          <select aria-label="Period" value={days || window || 14} onChange={(e) => setDays(Number(e.target.value))}>
            {PERIODS.map(([d, label]) => <option key={d} value={d}>Last {label}</option>)}
          </select>
          <button className="btn" onClick={load} disabled={busy}>{busy ? <Spinner /> : null} Refresh</button>
        </div>
      </div>
      {missing ? (
        <div className="note note-warning"><Badge tone="warning">Setup</Badge>
          <span>Run <code>supabase/migrations/0022_deliverability.sql</code> in the Supabase SQL Editor to turn on these statistics.</span></div>
      ) : <ErrorNote error={error} onRetry={load} />}
      {!data && busy && <Spinner label="Loading statistics…" />}

      {data && (
        <>
          <div className="stats">
            <StatTile label="Sent" value={t.sent} note={`${pct(t.delivered, t.sent)} delivered`} />
            <StatTile label="Opened" value={pct(t.opened, t.delivered || t.sent)} note={`${formatNumber(t.opened)} emails · approximate`} />
            <StatTile label="Replied" value={pct(t.replied, t.sent)} note={`${formatNumber(t.replied)} · ${formatNumber(t.interested)} interested`} />
            <StatTile label="Bounced" value={rate(t.health.bounce_rate)} note={`${formatNumber(t.bounced)} · ${formatNumber(t.invalid)} address does not exist`} />
            <StatTile label="Marked as spam" value={rate(t.health.spam_rate)} note={`${formatNumber(t.spam)} · ${formatNumber(t.unsubscribed)} unsubscribed`} />
          </div>
          <p className="muted">
            A running campaign is paused automatically when, over the last {data.config.window_days} days and at least {data.config.min_sent} emails,
            more than {rate(data.config.max_bounce_rate)} bounce or more than {rate(data.config.max_spam_rate)} are marked as spam
            {data.config.auto_pause ? '' : ' (automatic pause is off: only an alert is sent)'}. Change this in Settings → General.
          </p>

          <Card title="Campaigns" subtitle={`Last ${window} days, best reply rate first. A lead in two campaigns counts in both.`}>
            <Campaigns rows={data.by_campaign} />
          </Card>
          <div className="grid-2">
            <Card title="Each email of the sequence" subtitle="Which email gets replies. A reply counts for the last email before it.">
              <Steps rows={data.by_step} />
            </Card>
            <Card title="By persona">
              <Personas rows={data.by_persona} />
            </Card>
          </div>
          <Card title="Clicked links" subtitle="Which links people clicked, in any email.">
            <Links rows={data.links} />
          </Card>
          <Card title="Problems" subtitle="Every email that bounced, went to an address that does not exist, was blocked, marked as spam or could not be sent.">
            <Problems days={window} />
          </Card>
        </>
      )}
    </div>
  )
}

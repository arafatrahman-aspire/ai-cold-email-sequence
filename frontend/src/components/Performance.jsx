import { useState } from 'react'
import { api } from '../api.js'
import { ENROLLMENT_BADGE, formatNumber } from '../labels.js'
import { DailyColumns, Funnel } from './Charts.jsx'
import { Card, ErrorNote, Spinner, useAction, useAutoRefresh } from './ui.jsx'

const PERIODS = [[7, '7 days'], [30, '30 days'], [90, '90 days'], [365, '1 year']]
const rate = (n, d) => (d ? `${(Math.round((n / d) * 1000) / 10).toString()}%` : '—')

function Kpi({ label, value, note, tone }) {
  return (
    <div className={`kpi ${tone ? `kpi-${tone}` : ''}`}>
      <span className="kpi-label">{label}</span>
      <span className="kpi-value">{value}</span>
      {note && <span className="kpi-note">{note}</span>}
    </div>
  )
}

// How cold email is doing (all of it, or one campaign): headline rates, the
// funnel from sent to meeting, activity per day, and each email of the sequence.
export default function Performance({ campaignId, title = 'Performance' }) {
  const [days, setDays] = useState(30)
  const [data, setData] = useState(null)
  const [{ busy, error }, load] = useAction(async () => setData(await api.statsOverview(days, campaignId)))
  useAutoRefresh(load, [days, campaignId])
  const missing = error?.message?.includes('cold_overview')
  const t = data?.totals
  const mo = data?.meeting_outcomes

  return (
    <section className={`stack perf ${busy && data ? 'is-loading' : ''}`} aria-label={title}>
      <div className="perf-head">
        <h2>{title}</h2>
        <div className="seg views" role="group" aria-label="Period">
          {PERIODS.map(([d, label]) => (
            <button key={d} type="button" className={days === d ? 'is-active' : ''} aria-pressed={days === d} onClick={() => setDays(d)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      {missing ? (
        <p className="note note-info">Run <code>supabase/migrations/0023_campaign_stats.sql</code> in Supabase to see these statistics.</p>
      ) : <ErrorNote error={error} onRetry={load} />}
      {!data && busy && <Spinner label="Loading statistics…" />}
      {t && (
        <>
          <div className="kpis">
            <Kpi label="Emails sent" value={formatNumber(t.sent)} note={`to ${formatNumber(t.leads)} lead${t.leads === 1 ? '' : 's'}`} />
            <Kpi label="Reply rate" value={rate(t.replied, t.sent)} note={`${formatNumber(t.replied)} replies`} />
            <Kpi label="Interested" value={formatNumber(t.interested)} note={`${rate(t.interested, t.replied)} of replies`} />
            <Kpi label="Meetings" value={formatNumber(t.meetings)}
              note={mo && mo.held + mo.no_show ? `${rate(mo.held, mo.held + mo.no_show)} showed up` : `${rate(t.meetings, t.replied)} of replies`} />
            <Kpi label="Bounce rate" value={rate(t.bounced, t.sent)} tone={t.sent && t.bounced / t.sent > 0.05 ? 'bad' : null}
              note={`${formatNumber(t.invalid)} address${t.invalid === 1 ? '' : 'es'} do not exist`} />
            <Kpi label="Spam complaints" value={formatNumber(t.spam)} tone={t.spam ? 'bad' : null} note={`${formatNumber(t.unsubscribed)} unsubscribed`} />
          </div>
          <div className="perf-grid">
            <Card title="From email to meeting" subtitle={`Last ${data.days} days. Opens are approximate (some mail apps hide them).`}>
              <Funnel stages={[
                { label: 'Sent', value: t.sent },
                { label: 'Delivered', value: t.delivered, hint: 'Brevo confirmed delivery' },
                { label: 'Opened', value: t.opened },
                { label: 'Replied', value: t.replied },
                { label: 'Interested', value: t.interested },
                { label: 'Meeting booked', value: t.meetings },
              ]} />
            </Card>
            <Card title="Activity">
              <div className="stack">
                <DailyColumns rows={data.by_day} valueKey="sent" label="Emails sent" />
                <DailyColumns rows={data.by_day} valueKey="replied" label="Replies" />
              </div>
            </Card>
          </div>
          <Card title="Each email of the sequence" subtitle="Which email gets replies. A reply counts for the last email before it.">
              {data.by_step.length ? (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead><tr><th>Email</th><th className="num">Sent</th><th className="num">Opened</th><th className="num">Replied</th><th className="num">Reply rate</th><th className="num">Bounced</th></tr></thead>
                    <tbody>
                      {data.by_step.map((s) => (
                        <tr key={s.step}>
                          <td><strong>Email {s.step}</strong></td>
                          <td className="num">{formatNumber(s.sent)}</td>
                          <td className="num">{rate(s.opened, s.delivered || s.sent)}</td>
                          <td className="num">{formatNumber(s.replied)}</td>
                          <td className="num"><strong>{rate(s.replied, s.sent)}</strong></td>
                          <td className={`num ${s.bounced ? 'is-bad' : ''}`}>{rate(s.bounced, s.sent)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : <p className="muted">Nothing sent in this period.</p>}
          </Card>
          <div className="perf-grid">
            {mo && (
              <Card title="Meetings and no-shows" subtitle="Meetings that took place in this period. Mark each one on the Meetings page.">
                <dl className="mtg-stats">
                  <div><dt>Took place</dt><dd>{formatNumber(mo.took_place)}</dd></div>
                  <div><dt>Held</dt><dd>{formatNumber(mo.held)}</dd></div>
                  <div><dt>No-show</dt><dd className={mo.no_show ? 'is-bad' : ''}>{formatNumber(mo.no_show)}</dd></div>
                  <div><dt>Show rate</dt><dd>{rate(mo.held, mo.held + mo.no_show)}</dd></div>
                  <div><dt>Reschedule emails sent</dt><dd>{formatNumber(mo.followups_sent)}</dd></div>
                  <div><dt>No-shows booked again</dt><dd>{formatNumber(mo.rebooked)}{mo.no_show ? <small> ({rate(mo.rebooked, mo.no_show)})</small> : null}</dd></div>
                </dl>
                {mo.unmarked > 0 && (
                  <p className="muted">
                    {formatNumber(mo.unmarked)} meeting{mo.unmarked === 1 ? ' is' : 's are'} not marked yet. <a href="#replies/meetings">Mark them</a>
                  </p>
                )}
              </Card>
            )}
            <Card title="Where the leads are now">
              <ul className="status-list">
                {Object.entries(data.lead_statuses || {}).sort((a, b) => b[1] - a[1]).map(([status, n]) => {
                  const [, label] = ENROLLMENT_BADGE[status] || ['neutral', status.replace(/_/g, ' ')]
                  return (
                    <li key={status}>
                      <span>{label}</span>
                      <span className="meter-track"><span className="meter-fill" style={{ width: `${(n / Math.max(1, t.leads)) * 100}%` }} /></span>
                      <strong>{formatNumber(n)}</strong>
                    </li>
                  )
                })}
                {!Object.keys(data.lead_statuses || {}).length && <li className="muted">No leads yet.</li>}
              </ul>
            </Card>
          </div>
        </>
      )}
    </section>
  )
}

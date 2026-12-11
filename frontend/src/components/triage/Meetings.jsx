import { useEffect, useState } from 'react'
import { api } from '../../api.js'
import { formatNumber, relativeTime, shortDateTime } from '../../labels.js'
import { StatTile } from '../Dashboard.jsx'
import { Badge, Card, ErrorNote, Spinner, toast, useAction } from '../ui.jsx'
import { LeadLink } from '../LeadJourney.jsx'

const SOURCE = {
  reply: 'From a reply',
  link: 'Through the booking link',
}

const isPast = (m) => new Date(m.start_at) <= new Date()

function MeetingStatus({ m }) {
  if (m.status === 'cancelled') return <Badge tone="neutral">Cancelled</Badge>
  if (isPast(m)) {
    if (m.outcome === 'held') return <Badge tone="good">Held</Badge>
    if (m.outcome === 'no_show') {
      return (
        <>
          <Badge tone="warning">No-show</Badge>
          <div className="muted">
            {m.rebooked ? 'Booked again' : m.followup_sent_at ? `Reschedule email sent ${relativeTime(m.followup_sent_at)}` : 'Reschedule email goes out shortly'}
          </div>
        </>
      )
    }
    return <Badge tone="neutral">Past, not marked</Badge>
  }
  if (m.status === 'pending') return <Badge tone="warning">Awaiting your confirmation</Badge>
  return <Badge tone="good">Upcoming</Badge>
}

// "Did they show up?" for a meeting that has started. No-show sends the
// reschedule email after a few minutes; until then it can be undone.
function Outcome({ m, onChanged }) {
  const [{ busy, error }, mark] = useAction(async (outcome) => {
    await api.meetingOutcome(m.id, outcome)
    if (outcome === 'no_show') toast.success('Marked as no-show. The reschedule email goes out in about 10 minutes.')
    await onChanged()
  })
  if (m.status === 'cancelled' || !isPast(m)) return null
  if (m.outcome) {
    const locked = m.followup_sent_at
    return locked ? null : (
      <button type="button" className="link-btn" disabled={busy} onClick={() => mark(null)}>Undo</button>
    )
  }
  return (
    <div className="outcome-btns">
      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => mark('held')}>Showed up</button>
      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => mark('no_show')}>No-show</button>
      {error && <span className="field-error">{error.message}</span>}
    </div>
  )
}

function MeetingRow({ m, onChanged }) {
  return (
    <tr>
      <td>
        <strong>{shortDateTime(m.start_at)}</strong>
        <div className="muted">{relativeTime(m.start_at)}</div>
      </td>
      <td>
        {m.attendee_name ? <strong><LeadLink leadId={m.lead_id}>{m.attendee_name}</LeadLink></strong> : null}
        <div>{m.attendee_name ? m.attendee_email || '—' : <LeadLink leadId={m.lead_id}>{m.attendee_email || '—'}</LeadLink>}</div>
        <div className="muted">
          {m.lead_id
            ? [m.job_title, m.company].filter(Boolean).join(' · ') || 'Lead'
            : 'Not one of your leads'}
        </div>
      </td>
      <td>
        <MeetingStatus m={m} />
        <div className="muted">{SOURCE[m.source] || m.source}</div>
      </td>
      <td><Outcome m={m} onChanged={onChanged} /></td>
      <td>
        {m.meeting_url && m.status !== 'cancelled' && !isPast(m) ? (
          <a href={m.meeting_url} target="_blank" rel="noreferrer">Join link ↗</a>
        ) : (
          <span className="muted">—</span>
        )}
        <div className="muted">via {m.provider}</div>
      </td>
    </tr>
  )
}

function SyncNote({ sync, calendar }) {
  if (calendar && !calendar.ready) {
    return (
      <div className="note note-warning">
        <Badge tone="warning">No calendar</Badge>
        <span>
          {calendar.error ||
            'CALENDAR_PROVIDER is "none": meetings cannot be booked or read. Set it to calcom or microsoft in .env.'}
        </span>
      </div>
    )
  }
  if (!sync) return null
  if (sync.error) {
    return (
      <div className="note note-critical">
        <Badge tone="critical">Calendar check failed</Badge>
        <span>{sync.error}</span>
      </div>
    )
  }
  return (
    <p className="muted">
      Calendar checked {relativeTime(sync.at)}: {formatNumber(sync.seen)} booking{sync.seen === 1 ? '' : 's'} from
      yesterday on. Meetings booked through the link appear here within 5 minutes.
    </p>
  )
}

export function Meetings() {
  const [data, setData] = useState(null)
  const [{ busy, error }, load] = useAction(async () => {
    const [m, s, c, o] = await Promise.all([api.meetings(), api.triageStats(), api.calendarStatus().catch(() => null),
      api.statsOverview(90).catch(() => null)])
    setData({ meetings: m.meetings || [], offers: m.open_offers || [], sync: m.sync, stats: s, calendar: c,
      outcomes: o?.meeting_outcomes || null })
  })
  const [{ busy: syncing, error: syncError }, sync] = useAction(async () => {
    await api.syncCalendar()
    await load()
  })
  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const stats = data?.stats
  const rate = stats?.reply_to_meeting_rate
  const active = data ? data.meetings.filter((m) => m.status !== 'cancelled') : []
  const o = data?.outcomes
  // Meetings of the last two weeks that have taken place and are not marked.
  const unmarked = active.filter((m) => isPast(m) && !m.outcome && 'outcome' in m
    && Date.now() - new Date(m.start_at) < 14 * 864e5)
  return (
    <div className="stack">
      <div className="toolbar">
        <div>
          <h1>Meetings</h1>
          <p className="muted">
            Booked when a lead picks one of the offered times, or books through the link themselves. The calendar
            sends the invite.
          </p>
        </div>
        <div className="toolbar-actions">
          <button className="btn" onClick={() => sync()} disabled={syncing || busy}>
            {syncing ? <Spinner /> : null} Check calendar now
          </button>
          <button className="btn btn-ghost" onClick={() => load()} disabled={busy}>
            {busy ? <Spinner /> : null} Refresh
          </button>
        </div>
      </div>
      <ErrorNote error={error?.status === 0 ? null : error} onRetry={load} />
      <ErrorNote error={syncError} />
      {data && <SyncNote sync={data.sync} calendar={data.calendar} />}
      <div className="stats stats-4">
        <StatTile label="Reply → meeting rate" value={stats ? (rate == null ? '—' : `${Math.round(rate * 100)}%`) : null}
          note={stats && `${formatNumber(stats.meeting_leads)} of ${formatNumber(stats.replied_leads)} who replied`} />
        <StatTile label="Upcoming" value={stats?.meetings_upcoming}
          note={data && `${formatNumber(active.length)} booked in total, ${formatNumber(active.filter((m) => m.source === 'link').length)} through the link`} />
        <StatTile label="Show rate (90 days)"
          value={o ? (o.held + o.no_show ? `${Math.round((o.held / (o.held + o.no_show)) * 100)}%` : '—') : null}
          note={o && `${formatNumber(o.held)} held · ${formatNumber(o.no_show)} no-show${o.no_show === 1 ? '' : 's'}${o.unmarked ? ` · ${formatNumber(o.unmarked)} not marked` : ''}`} />
        <StatTile label="No-shows booked again" value={o ? (o.no_show ? `${formatNumber(o.rebooked)} of ${formatNumber(o.no_show)}` : '—') : null}
          note={o && `${formatNumber(o.followups_sent)} reschedule email${o.followups_sent === 1 ? '' : 's'} sent`} />
      </div>
      {unmarked.length > 0 && (
        <Card title="Did they show up?" subtitle="Mark each meeting that has taken place. A no-show gets a friendly email offering a new time (Settings → Meetings), and it all feeds the show-rate statistics.">
          <div className="table-wrap">
            <table>
              <thead><tr><th>When (your time)</th><th>With</th><th>Status</th><th>Outcome</th><th>Link</th></tr></thead>
              <tbody>{unmarked.map((m) => <MeetingRow key={m.id} m={m} onChanged={load} />)}</tbody>
            </table>
          </div>
        </Card>
      )}
      {data && (
        <Card title="Booked">
          {data.meetings.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>When (your time)</th><th>With</th><th>Status</th><th>Outcome</th><th>Link</th></tr>
                </thead>
                <tbody>
                  {data.meetings.map((m) => <MeetingRow key={m.id} m={m} onChanged={load} />)}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted">
              No meetings booked yet.
              {data.offers.length ? ' The leads below have been offered times and have not picked one.' : ''}
            </p>
          )}
        </Card>
      )}
      {data && data.offers.length > 0 && (
        <Card title="Waiting for them to pick a time"
          subtitle="Our last reply offered these times. Nothing is booked until they answer or use the link.">
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>Lead</th><th>Times offered (your time)</th><th>Sent</th></tr>
              </thead>
              <tbody>
                {data.offers.map((o) => (
                  <tr key={o.lead_id}>
                    <td>
                      {o.email}
                      <div className="muted">{[o.job_title, o.company].filter(Boolean).join(' · ')}</div>
                    </td>
                    <td>
                      {(o.offered_slots || []).length
                        ? o.offered_slots.map((s) => <div key={s.start}>{shortDateTime(s.start)}</div>)
                        : <span className="muted">Asked for their times (no calendar slots)</span>}
                    </td>
                    <td className="muted">{relativeTime(o.sent_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  )
}

export function FollowUps() {
  const [rows, setRows] = useState(null)
  const [{ busy, error }, load] = useAction(async () => setRows((await api.snoozed()).snoozed || []))
  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="stack">
      <div className="toolbar">
        <div>
          <h1>Follow-ups</h1>
          <p className="muted">
            Leads who said "not now". Each gets a fresh sequence automatically on the date shown, unless they have
            unsubscribed since.
          </p>
        </div>
        <button className="btn" onClick={() => load()} disabled={busy}>
          {busy ? <Spinner /> : null} Refresh
        </button>
      </div>
      <ErrorNote error={error?.status === 0 ? null : error} onRetry={load} />
      {rows && (
        <Card>
          {rows.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>Lead</th><th>Comes back</th><th>What they said</th></tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.lead_id}>
                      <td>
                        {r.email}
                        <div className="muted">{[r.job_title, r.company].filter(Boolean).join(' · ')}</div>
                      </td>
                      <td>
                        <strong>{new Date(r.snoozed_until).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}</strong>
                        <div className="muted">{relativeTime(r.snoozed_until)}</div>
                      </td>
                      <td className="muted">{(r.last_error || '').replace(/^not now:\s*/i, '')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted">Nobody is waiting to come back.</p>
          )}
        </Card>
      )}
    </div>
  )
}

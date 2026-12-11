import { Fragment, useEffect, useState } from 'react'
import { api } from '../api.js'
import { EMAIL_STATUSES, ENROLLMENT_BADGE, enrollOutcome, formatNumber, relativeTime, shortDateTime } from '../labels.js'
import { AutoTextarea, Badge, Card, ErrorNote, Field, Spinner, useAction, useIsAdmin, confirmDialog, toast } from './ui.jsx'
import { LeadLink } from './LeadJourney.jsx'
import EmailPreview from './EmailPreview.jsx'

const PAGE = 50

const VIEWS = [
  ['all', 'All'],
  ['available', 'Ready to enroll'],
  ['in_sequence', 'In sequence'],
  ['finished', 'Finished'],
  ['not_enrolled', 'Not enrolled'],
]

// Enrollment statuses a lead can be removed from (the sequence still has
// something to send). "processing" is a few seconds of drafting: wait.
const REMOVABLE = new Set(['ready_for_outreach', 'sequence_ready', 'sending', 'manual_review', 'failed', 'snoozed'])

function actionFor(lead) {
  const s = lead.enrollment_status
  if (!s) return lead.blocked ? null : 'enroll'
  if (s === 'stopped') return 'reenroll'
  if (REMOVABLE.has(s)) return 'remove'
  return null
}

const fullName = (l) => [l.first_name, l.last_name].filter(Boolean).join(' ')
const who = (l) => fullName(l) || l.email || l.lead_ref || 'this lead'

function SequenceState({ lead }) {
  if (!lead.enrollment_status) {
    if (!lead.blocked) return <span className="muted">Not enrolled</span>
    const [tone, label] = enrollOutcome(lead.blocked)
    return <Badge tone={tone}>{label}</Badge>
  }
  const [tone, label] = ENROLLMENT_BADGE[lead.enrollment_status] || ['neutral', lead.enrollment_status]
  const detail = [
    lead.emails_sent ? `${formatNumber(lead.emails_sent)} sent` : null,
    lead.next_email_at ? `next ${shortDateTime(lead.next_email_at)}` : null,
  ].filter(Boolean).join(' · ')
  return (
    <>
      <Badge tone={tone}>{label}</Badge>
      {detail && <div className="muted">{detail}</div>}
      {lead.enrollment_note && <div className="muted lead-note">{lead.enrollment_note}</div>}
    </>
  )
}

function RowAction({ lead, busy, onAct }) {
  const action = actionFor(lead)
  if (lead.enrollment_status === 'processing') {
    return <button className="btn btn-sm" disabled>Drafting…</button>
  }
  if (action === 'enroll') {
    return <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => onAct('enroll', [lead])}>Enroll</button>
  }
  if (action === 'reenroll') {
    return <button className="btn btn-sm" disabled={busy} onClick={() => onAct('reenroll', [lead])}>Enroll again</button>
  }
  if (action === 'remove') {
    return <button className="btn btn-ghost btn-sm btn-remove" disabled={busy} onClick={() => onAct('remove', [lead])}>Remove</button>
  }
  return null
}

// Leads whose sequence has been drafted: their emails can be read and,
// until each is sent, edited.
const HAS_EMAILS = (l) => l.enrollment_status && !['ready_for_outreach', 'processing'].includes(l.enrollment_status)

const EMAIL_LABEL = Object.fromEntries(EMAIL_STATUSES)
const EMAIL_TONE = { pending: 'neutral', sending: 'warning', sent: 'good', cancelled: 'neutral', failed: 'bad' }

function EmailCard({ m, onChanged }) {
  const [subject, setSubject] = useState(m.subject)
  const [body, setBody] = useState(m.body)
  useEffect(() => {
    setSubject(m.subject)
    setBody(m.body)
  }, [m.subject, m.body])
  const editable = m.status === 'pending'
  const dirty = subject !== m.subject || body !== m.body
  const [{ busy, error }, save] = useAction(async () => {
    await api.editEmail(m.id, subject.trim(), body.trim())
    await onChanged()
  })
  return (
    <li className="draft">
      <div className="reply-head">
        <strong>Email {m.step_number}</strong>
        <span className="badge-row">
          <Badge tone={EMAIL_TONE[m.status] || 'neutral'}>{EMAIL_LABEL[m.status] || m.status}</Badge>
        </span>
      </div>
      {editable ? (
        <div className="nurture-edit">
          <input aria-label="Subject" value={subject} onChange={(e) => setSubject(e.target.value)} />
          <AutoTextarea aria-label="Body" minRows={6} value={body} onChange={(e) => setBody(e.target.value)} />
        </div>
      ) : (
        <div className="nurture-edit">
          <strong>{m.subject}</strong>
          <div className="email-body">{m.body}</div>
        </div>
      )}
      <div className="reply-actions">
        <span className="muted">
          {m.status === 'sent' && m.sent_at && <>Sent {shortDateTime(m.sent_at)}</>}
          {editable && <>Sends automatically <strong>{relativeTime(m.due_at)}</strong> ({shortDateTime(m.due_at)}), as written here</>}
          {m.status === 'sending' && <>Being sent right now; it can no longer be changed</>}
          {m.status === 'failed' && <>Failed{m.last_error ? `: ${m.last_error}` : ''}</>}
          {m.status === 'cancelled' && <>Will not be sent{m.last_error ? ` (${m.last_error})` : ''}</>}
        </span>
        <EmailPreview label="Preview as sent" request={() => ({ kind: 'cold', subject, body })} />
        {editable && dirty && (
          <div className="draft-buttons">
            <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { setSubject(m.subject); setBody(m.body) }}>Undo edits</button>
            <button className="btn btn-primary btn-sm" disabled={busy || !subject.trim() || !body.trim()} onClick={() => save()}>
              {busy ? <Spinner /> : null} Save
            </button>
          </div>
        )}
      </div>
      <ErrorNote error={error} />
    </li>
  )
}

function LeadEmails({ lead }) {
  const [emails, setEmails] = useState(null)
  const [{ busy, error }, load] = useAction(async () => {
    setEmails((await api.leadEmails(lead.id)).emails)
  })
  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lead.id])
  if (!emails) return busy ? <Spinner label="Loading emails…" /> : <ErrorNote error={error} onRetry={load} />
  return (
    <div className="lead-emails">
      <ErrorNote error={error} onRetry={load} />
      {emails.length ? (
        <ul className="drafts">
          {emails.map((m) => <EmailCard key={m.id} m={m} onChanged={load} />)}
        </ul>
      ) : (
        <p className="muted">No emails drafted for {who(lead)} yet.</p>
      )}
    </div>
  )
}

function confirmText(action, leads) {
  const many = leads.length > 1
  const name = many ? `${leads.length} leads` : who(leads[0])
  if (action === 'remove') {
    return `Remove ${name} from the cold sequence?\n\nEmails not sent yet are cancelled. Nothing already sent is lost, and you can enroll ${many ? 'them' : 'this lead'} again later.`
  }
  if (action === 'reenroll') {
    return `Enroll ${name} again?\n\nA fresh sequence is drafted and starts from the first email.`
  }
  return null
}

// APP_ENV=dev: forget everything about a lead so it can be tested again from
// the start (service: POST /dev/leads/{id}/reset, 0025_dev_reset.sql).
const RESET_CONFIRM = (l) =>
  `Reset ${who(l)}? (test environment)\n\nThis permanently deletes the lead's cold sequence, sent and unsent emails, ` +
  'replies, AI answers, meetings, nurture emails, opens and clicks, and removes the address from the suppression ' +
  'list (an unsubscribe recorded here also clears DNC). The lead itself stays and can be enrolled as new.\n\n' +
  'Bookings in the calendar are not cancelled there.'

function resetSummary(l, r) {
  const parts = [
    [r.cold_emails, 'cold email', 'cold emails'], [r.replies, 'reply', 'replies'], [r.answers, 'answer', 'answers'],
    [r.meetings, 'meeting', 'meetings'], [r.nurture_emails, 'nurture email', 'nurture emails'],
    [r.engagement_events, 'open/click event', 'open/click events'],
  ].filter(([n]) => n > 0).map(([n, one, many]) => `${formatNumber(n)} ${n === 1 ? one : many}`)
  const extra = [r.unsuppressed ? 'unblocked' : null, r.dnc_cleared ? 'DNC cleared' : null].filter(Boolean)
  return `${who(l)} is fresh again.${parts.length ? ` Deleted ${parts.join(', ')}.` : ''}${extra.length ? ` ${extra.join(', ')}.` : ''}`
}

function LeadBrowser({ dev }) {
  const admin = useIsAdmin()
  const canReset = dev && admin
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [view, setView] = useState('all')
  const [offset, setOffset] = useState(0)
  const [data, setData] = useState(null)
  const [selected, setSelected] = useState(() => new Map())
  const [notice, setNotice] = useState(null)
  const [open, setOpen] = useState(() => new Set())
  const toggleOpen = (id) =>
    setOpen((o) => {
      const next = new Set(o)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })

  const [{ busy: loading, error }, load] = useAction(async () => {
    setData(await api.leads({ search: query, view, limit: PAGE, offset }))
  })

  // Search as you type, without a request per keystroke.
  useEffect(() => {
    const t = setTimeout(() => {
      setQuery(search.trim())
      setOffset(0)
    }, 300)
    return () => clearTimeout(t)
  }, [search])
  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, view, offset])

  const [{ busy: acting, error: actError }, act] = useAction(async (action, leads) => {
    const text = confirmText(action, leads)
    if (text && !(await confirmDialog(text))) return
    let done = 0
    const problems = []
    if (action === 'enroll') {
      const r = await api.enroll(leads.map((l) => ({ lead_id: l.id })))
      done = r.enrolled
      r.results.forEach((x, i) => x.outcome !== 'enrolled' && problems.push([leads[i], enrollOutcome(x.outcome)[1]]))
    } else if (action === 'remove') {
      const r = await api.removeFromSequence(leads.map((l) => l.id))
      done = r.removed
      const why = { busy: 'its sequence is being drafted; try again in a moment', not_active: 'it is no longer in the sequence', not_enrolled: 'it is not enrolled' }
      r.results.forEach((x, i) => x.outcome !== 'removed' && problems.push([leads[i], why[x.outcome] || x.outcome]))
    } else {
      for (const l of leads) {
        try {
          await api.retry(l.id)
          done += 1
        } catch (e) {
          problems.push([l, e.message || 'could not enroll again'])
        }
      }
    }
    const verb = { enroll: 'Enrolled', reenroll: 'Enrolled again', remove: 'Removed' }[action]
    const subject = leads.length === 1 ? who(leads[0]) : `${formatNumber(done)} of ${formatNumber(leads.length)}`
    const summary = done
      ? `${verb} ${subject}.${action === 'remove' ? '' : ' Sequences are drafted within 5 minutes.'}`
      : 'Nothing changed.'
    // A clean result is a toast; one with refusals stays on the page, with the reasons.
    if (done && !problems.length) {
      setNotice(null)
      toast.success(summary)
    } else {
      setNotice({ tone: 'warning', text: summary, problems })
    }
    setSelected(new Map())
    await load()
  })

  const [{ busy: resetting, error: resetError }, reset] = useAction(async (lead) => {
    if (!(await confirmDialog(RESET_CONFIRM(lead)))) return
    const r = await api.devResetLead(lead.id)
    setOpen((o) => { const next = new Set(o); next.delete(lead.id); return next })
    setSelected((m) => { const next = new Map(m); next.delete(lead.id); return next })
    toast.success(resetSummary(lead, r))
    await load()
  })

  const leads = data?.leads || []
  const actionable = leads.filter((l) => actionFor(l))
  const picked = [...selected.values()]
  const toEnroll = picked.filter((l) => actionFor(l) === 'enroll')
  const toReenroll = picked.filter((l) => actionFor(l) === 'reenroll')
  const toRemove = picked.filter((l) => actionFor(l) === 'remove')
  const allPicked = actionable.length > 0 && actionable.every((l) => selected.has(l.id))

  const toggle = (lead) =>
    setSelected((m) => {
      const next = new Map(m)
      next.has(lead.id) ? next.delete(lead.id) : next.set(lead.id, lead)
      return next
    })
  const toggleAll = () =>
    setSelected((m) => {
      const next = new Map(m)
      actionable.forEach((l) => (allPicked ? next.delete(l.id) : next.set(l.id, l)))
      return next
    })

  const total = data?.total ?? 0
  const busy = acting || loading || resetting
  return (
    <div className="stack">
      <div className="lead-filters">
        <input
          type="search"
          className="lead-search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search name, email, company, job title or lead ID"
          aria-label="Search leads"
        />
        <div className="chips" role="tablist" aria-label="Which leads">
          {VIEWS.map(([key, label]) => (
            <button
              key={key}
              role="tab"
              aria-selected={view === key}
              className={`chip ${view === key ? 'is-active' : ''}`}
              onClick={() => {
                setView(key)
                setOffset(0)
              }}
            >
              {label}
              {data?.counts ? <span className="chip-count">{formatNumber(data.counts[key])}</span> : null}
            </button>
          ))}
        </div>
      </div>

      {notice && (
        <div className={`note note-${notice.tone}`} role="status">
          <Badge tone={notice.tone}>{notice.tone === 'good' ? 'Done' : 'Partly done'}</Badge>
          <div>
            <div>{notice.text}</div>
            {notice.problems.map(([l, why]) => (
              <div key={l.id} className="muted">{who(l)}: {why}</div>
            ))}
          </div>
          <button className="btn btn-ghost btn-sm" onClick={() => setNotice(null)}>Dismiss</button>
        </div>
      )}
      <ErrorNote error={error} onRetry={load} />
      <ErrorNote error={actError} />
      <ErrorNote error={resetError} />

      {picked.length > 0 && (
        <div className="save-bar is-dirty" role="region" aria-label="Selected leads">
          <span>{formatNumber(picked.length)} selected</span>
          <div className="save-actions">
            {toEnroll.length > 0 && (
              <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => act('enroll', toEnroll)}>
                Enroll {formatNumber(toEnroll.length)}
              </button>
            )}
            {toReenroll.length > 0 && (
              <button className="btn btn-sm" disabled={busy} onClick={() => act('reenroll', toReenroll)}>
                Enroll again {formatNumber(toReenroll.length)}
              </button>
            )}
            {toRemove.length > 0 && (
              <button className="btn btn-sm btn-remove" disabled={busy} onClick={() => act('remove', toRemove)}>
                Remove {formatNumber(toRemove.length)}
              </button>
            )}
            <button className="btn btn-ghost btn-sm" onClick={() => setSelected(new Map())}>Clear</button>
          </div>
        </div>
      )}

      <Card>
        {!data && loading ? (
          <Spinner label="Loading leads…" />
        ) : leads.length ? (
          <div className="table-wrap">
            <table className="lead-table">
              <thead>
                <tr>
                  <th className="col-check">
                    <input type="checkbox" checked={allPicked} disabled={!actionable.length}
                      onChange={toggleAll} aria-label="Select every lead on this page" />
                  </th>
                  <th>Lead</th>
                  <th>Role</th>
                  <th>Source</th>
                  <th>Cold sequence</th>
                  <th aria-label="Action" />
                </tr>
              </thead>
              <tbody>
                {leads.map((l) => (
                  <Fragment key={l.id}>
                  <tr className={selected.has(l.id) ? 'is-selected' : undefined}>
                    <td className="col-check">
                      {actionFor(l) && (
                        <input type="checkbox" checked={selected.has(l.id)} onChange={() => toggle(l)}
                          aria-label={`Select ${who(l)}`} />
                      )}
                    </td>
                    <td>
                      <strong><LeadLink leadId={l.id}>{fullName(l) || '—'}</LeadLink></strong>
                      <div>{l.email || <span className="muted">No email</span>}</div>
                      <div className="muted"><code>{l.lead_ref || l.id.slice(0, 8)}</code></div>
                    </td>
                    <td>
                      {l.job_title || <span className="muted">No job title</span>}
                      <div className="muted">{l.company || 'No company'}</div>
                    </td>
                    <td>
                      {l.source || <span className="muted">—</span>}
                      <div className="muted">{l.lead_status}</div>
                    </td>
                    <td><SequenceState lead={l} /></td>
                    <td className="col-action">
                      {HAS_EMAILS(l) && (
                        <button className="btn btn-sm" aria-expanded={open.has(l.id)} onClick={() => toggleOpen(l.id)}>
                          {open.has(l.id) ? 'Hide emails' : 'Emails'}
                        </button>
                      )}{' '}
                      <RowAction lead={l} busy={busy} onAct={act} />
                      {canReset && (l.enrollment_status || l.blocked) && (
                        <button className="btn btn-ghost btn-sm btn-remove" disabled={busy || l.enrollment_status === 'processing'}
                          title="Test environment: delete this lead's whole history so it can be enrolled as new"
                          onClick={() => reset(l)}>Reset</button>
                      )}
                    </td>
                  </tr>
                  {open.has(l.id) && (
                    <tr className="lead-emails-row">
                      <td />
                      <td colSpan={5}><LeadEmails lead={l} /></td>
                    </tr>
                  )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        ) : data ? (
          <p className="muted">{query ? `No leads match "${query}".` : 'No leads in this view.'}</p>
        ) : null}

        {total > PAGE && (
          <div className="pager">
            <span className="muted">
              {formatNumber(offset + 1)}–{formatNumber(Math.min(offset + PAGE, total))} of {formatNumber(total)}
            </span>
            <button className="btn btn-sm" disabled={busy || offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
              Previous
            </button>
            <button className="btn btn-sm" disabled={busy || offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>
              Next
            </button>
          </div>
        )}
      </Card>
    </div>
  )
}

const emptyRow = () => ({ lead_id: '', job_title: '', company: '', timezone: '' })

// Enroll by ID, with corrections for leads whose shared data is missing or
// wrong (job title decides the persona, timezone decides send hours).
function EnrollById() {
  const [rows, setRows] = useState([emptyRow()])
  const [bulk, setBulk] = useState('')
  const [{ busy, error, result }, submit] = useAction((leads) => api.enroll(leads))

  const update = (i, key, value) =>
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [key]: value } : r)))

  const addBulk = () => {
    const ids = bulk.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)
    if (!ids.length) return
    setRows((rs) => [...rs.filter((r) => r.lead_id.trim()), ...ids.map((id) => ({ ...emptyRow(), lead_id: id }))])
    setBulk('')
  }

  const onSubmit = (e) => {
    e.preventDefault()
    const leads = rows
      .filter((r) => r.lead_id.trim())
      .map((r) => {
        const lead = { lead_id: r.lead_id.trim() }
        for (const k of ['job_title', 'company', 'timezone']) if (r[k].trim()) lead[k] = r[k].trim()
        return lead
      })
    if (leads.length) submit(leads)
  }

  const count = rows.filter((r) => r.lead_id.trim()).length

  return (
    <details className="card advanced">
      <summary>Enroll by ID, with corrections</summary>
      <p className="muted">
        For leads whose job title, company or timezone is missing or wrong in the shared tables: job title
        decides the persona, timezone decides send hours.
      </p>
      <div className="stack">
        <div className="inline-form">
          <textarea
            rows={3}
            value={bulk}
            onChange={(e) => setBulk(e.target.value)}
            placeholder={'Paste many IDs, separated by new lines, spaces or commas\nL-1042\nL-1043'}
          />
          <button type="button" className="btn" onClick={addBulk} disabled={!bulk.trim()}>
            Add to list
          </button>
        </div>

        <form onSubmit={onSubmit}>
          <div className="lead-rows">
            {rows.map((r, i) => (
              <div className="lead-row" key={i}>
                <Field label="Lead ID">
                  <input
                    required={i === 0}
                    value={r.lead_id}
                    onChange={(e) => update(i, 'lead_id', e.target.value)}
                    placeholder="lead_id or uuid"
                  />
                </Field>
                <Field label="Job title">
                  <input value={r.job_title} onChange={(e) => update(i, 'job_title', e.target.value)} placeholder="e.g. CISO" />
                </Field>
                <Field label="Company">
                  <input value={r.company} onChange={(e) => update(i, 'company', e.target.value)} />
                </Field>
                <Field label="Timezone">
                  <input value={r.timezone} onChange={(e) => update(i, 'timezone', e.target.value)} placeholder="e.g. Asia/Dhaka" />
                </Field>
                {rows.length > 1 ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon"
                    aria-label={`Remove row ${i + 1}`}
                    onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}
                  >
                    ×
                  </button>
                ) : (
                  <span className="btn-icon-spacer" aria-hidden="true" />
                )}
              </div>
            ))}
          </div>
          <div className="form-actions">
            <button type="button" className="btn btn-ghost" onClick={() => setRows((rs) => [...rs, emptyRow()])}>
              + Add row
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy || !count}>
              {busy ? <Spinner /> : null} Enroll {count > 1 ? `${count} leads` : 'lead'}
            </button>
          </div>
        </form>

        <ErrorNote error={error} />

        {result && (
          <div className="table-wrap">
            <p className="muted">
              {formatNumber(result.enrolled)} of {formatNumber(result.results.length)} enrolled.
            </p>
            <table>
              <thead>
                <tr>
                  <th>Lead</th>
                  <th>Outcome</th>
                </tr>
              </thead>
              <tbody>
                {result.results.map((r) => {
                  const [tone, label] = enrollOutcome(r.outcome)
                  return (
                    <tr key={r.lead_id}>
                      <td><code>{r.lead_id}</code></td>
                      <td><Badge tone={tone}>{label}</Badge></td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </details>
  )
}

export default function Enroll({ dev = false }) {
  return (
    <div className="stack">
      <div className="toolbar">
        <div>
          <h1>Leads</h1>
          <p className="muted">
            Everyone in your shared <code>leads</code> table. <strong>Enroll</strong> starts the cold sequence;{' '}
            <strong>Remove</strong> cancels the emails not sent yet. The shared tables are never changed.
          </p>
        </div>
      </div>
      {dev && (
        <div className="note note-warning" role="note">
          <Badge tone="warning">Test environment</Badge>
          <span>APP_ENV=dev: admins see <strong>Reset</strong> on leads with history. It deletes the lead's emails, replies, meetings and nurture so you can test again from the start.</span>
        </div>
      )}
      <LeadBrowser dev={dev} />
      <EnrollById />
    </div>
  )
}

// The cold sequence's per-lead pieces used on the Leads page and the lead page:
// a lead's drafted emails (read, and edit until sent) and enroll by lead ID.
import { useEffect, useState } from 'react'
import { api } from '../api.js'
import { EMAIL_STATUSES, enrollOutcome, formatNumber, relativeTime, shortDateTime } from '../labels.js'
import { AutoTextarea, Badge, ErrorNote, Field, Spinner, useAction } from './ui.jsx'
import EmailPreview from './EmailPreview.jsx'

const who = (l) => [l.first_name, l.last_name].filter(Boolean).join(' ') || l.email || l.lead_ref || 'this lead'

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

export function LeadEmails({ lead }) {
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


const emptyRow = () => ({ lead_id: '', job_title: '', company: '', timezone: '' })

// Enroll by ID, with corrections for leads whose shared data is missing or
// wrong (job title decides the persona, timezone decides send hours).
export function EnrollById() {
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


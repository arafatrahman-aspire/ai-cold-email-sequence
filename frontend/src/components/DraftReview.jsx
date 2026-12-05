import { useEffect, useState } from 'react'
import { api } from '../api.js'
import { PERSONAS, formatNumber, relativeTime, shortDateTime } from '../labels.js'
import { LeadLink } from './LeadJourney.jsx'
import { AutoTextarea, Badge, ErrorNote, Spinner, Views, confirmDialog, toast, useAction, useAutoRefresh } from './ui.jsx'

const PAGE = 25

const VIEWS = {
  held: {
    label: 'Held',
    intro: 'Not sent until someone approves them: their campaign was paused for deliverability, or a person held them. Fix what is flagged, then approve.',
    empty: 'Nothing is held. Emails land here when a campaign is paused for bounces or spam, or when someone holds one.',
  },
  failed: {
    label: 'Could not be sent',
    intro: 'The sending service refused these after several tries. Read the error, fix the email or the address, then retry.',
    empty: 'No failed emails.',
  },
  upcoming: {
    label: 'Upcoming',
    intro: 'Every cold email written by the AI and waiting for its send time. Edit any of them, or hold one to stop it going out.',
    empty: 'No cold emails are waiting to be sent.',
  },
}

function Issues({ check }) {
  if (!check) return null
  const { problems = [], warnings = [] } = check
  if (!problems.length && !warnings.length) return <div className="issues"><Badge tone="good">No problems found</Badge></div>
  return (
    <ul className="issues">
      {problems.map((p) => <li key={p} className="issue-bad"><Badge tone="critical">Must fix</Badge> {p.replace(/^email \d+: /, '')}</li>)}
      {warnings.map((w) => <li key={w} className="issue-warn"><Badge tone="warning">Spam risk</Badge> {w}</li>)}
    </ul>
  )
}

function EmailCard({ email, kind, onDone }) {
  const [subject, setSubject] = useState(email.subject)
  const [body, setBody] = useState(email.body)
  const [check, setCheck] = useState(email.check)
  const [instructions, setInstructions] = useState('')
  const [showAi, setShowAi] = useState(false)
  const [holding, setHolding] = useState(false)
  const [holdReason, setHoldReason] = useState('')
  const dirty = subject !== email.subject || body !== email.body
  const lead = { lead_id: email.lead_id }

  const [{ busy: checking, error: checkError }, runCheck] = useAction(async () => {
    setCheck(await api.reviewCheck(email.id, { ...lead, subject, body }))
  })
  const [{ busy: rewriting, error: aiError }, rewrite] = useAction(async () => {
    const out = await api.reviewRewrite(email.id, { ...lead, instructions })
    setSubject(out.subject); setBody(out.body); setCheck(out.check); setShowAi(false)
    toast.success('AI rewrite ready. Read it before approving.')
  })
  const [{ busy: saving, error: saveError }, act] = useAction(async (action) => {
    if (action === 'release') {
      const label = kind === 'failed' ? 'Retry sending this email?' : 'Approve this email? It goes out at its scheduled time (or as soon as possible if that has passed).'
      if (!(await confirmDialog(label))) return
      await api.reviewRelease(email.id, dirty ? { ...lead, subject, body } : {})
      toast.success(kind === 'failed' ? 'Will be retried' : 'Approved')
    } else if (action === 'force') {
      if (!(await confirmDialog('This email breaks a rule (see "Must fix"). Send it anyway?', { danger: true, confirmLabel: 'Send anyway' }))) return
      await api.reviewRelease(email.id, dirty ? { ...lead, subject, body, force: true } : {})
      toast.success('Approved')
    } else if (action === 'save') {
      await api.editEmail(email.id, subject.trim(), body.trim())
      toast.success('Saved')
    } else if (action === 'hold') {
      await api.reviewHold(email.id, holdReason.trim())
      toast.success('Held: it will not be sent until someone approves it')
    }
    onDone()
  })
  const blocked = (check?.problems || []).length > 0

  return (
    <li className="review-card">
      <div className="review-head">
        <div className="review-who">
          <strong><LeadLink leadId={email.lead_id}>{email.lead_name || email.email}</LeadLink></strong>
          <span className="muted">
            {email.email}{email.job_title ? ` · ${email.job_title}` : ''}{email.company ? ` · ${email.company}` : ''}
          </span>
        </div>
        <div className="review-meta">
          <Badge tone="neutral">Email {email.step_number} of {email.steps}</Badge>
          {(email.campaigns?.length ? email.campaigns : ['General']).map((c) => <span key={c} className="tag tag-plain">{c}</span>)}
          <span className="muted">{PERSONAS[email.persona] || ''}</span>
        </div>
      </div>

      {kind === 'held' && email.held_reason && <p className="review-why"><Badge tone="warning">Held</Badge> {email.held_reason}</p>}
      {kind === 'failed' && <p className="review-why"><Badge tone="critical">Error</Badge> {email.last_error || 'unknown error'} <span className="muted">({email.attempts} tries)</span></p>}
      {email.last_problem && <p className="review-why"><Badge tone="critical">This address</Badge> {email.last_problem.replace('_', ' ')}</p>}
      <p className="muted review-when">
        {kind === 'upcoming' ? `Goes out ${relativeTime(email.due_at)} (${shortDateTime(email.due_at)}, ${email.timezone || 'UTC'})`
          : `Was due ${shortDateTime(email.due_at)}`}
        {email.reviewed_by && ` · last reviewed by ${email.reviewed_by}`}
      </p>

      <div className="review-editor">
        <label className="field"><span className="field-label">Subject</span>
          <input value={subject} maxLength={300} onChange={(e) => setSubject(e.target.value)} />
        </label>
        <label className="field"><span className="field-label">Email</span>
          <AutoTextarea minRows={5} value={body} onChange={(e) => setBody(e.target.value)} />
        </label>
      </div>
      <Issues check={check} />
      <ErrorNote error={checkError || aiError || saveError} />

      {showAi && (
        <div className="review-ai">
          <label className="field"><span className="field-label">What should the AI change? (optional)</span>
            <input value={instructions} maxLength={800} onChange={(e) => setInstructions(e.target.value)}
              placeholder="e.g. shorter, softer ask, no mention of pricing" />
          </label>
          <div className="draft-buttons">
            <button className="btn btn-sm" onClick={() => setShowAi(false)}>Cancel</button>
            <button className="btn btn-primary btn-sm" disabled={rewriting} onClick={() => rewrite()}>
              {rewriting ? <Spinner /> : null} {rewriting ? 'Rewriting…' : 'Rewrite'}
            </button>
          </div>
          <p className="muted">The AI fixes the flagged problems too. Nothing is saved until you approve or save.</p>
        </div>
      )}

      {holding && (
        <div className="review-ai">
          <label className="field"><span className="field-label">Why hold it? (optional, shown to the team)</span>
            <input value={holdReason} maxLength={300} onChange={(e) => setHoldReason(e.target.value)}
              placeholder="e.g. check the company name first" />
          </label>
          <div className="draft-buttons">
            <button className="btn btn-sm" onClick={() => setHolding(false)}>Cancel</button>
            <button className="btn btn-primary btn-sm" disabled={saving} onClick={() => act('hold')}>Hold email</button>
          </div>
        </div>
      )}

      <div className="review-actions">
        <div className="draft-buttons">
          {!showAi && <button className="btn btn-sm" onClick={() => setShowAi(true)}>Rewrite with AI</button>}
          <button className="btn btn-sm" disabled={checking} onClick={() => runCheck()}>{checking ? <Spinner /> : null} Check again</button>
          {dirty && <button className="btn btn-ghost btn-sm" onClick={() => { setSubject(email.subject); setBody(email.body); setCheck(email.check) }}>Undo changes</button>}
        </div>
        <div className="draft-buttons">
          {kind === 'upcoming' ? (
            <>
              {!holding && <button className="btn btn-sm" disabled={saving} onClick={() => setHolding(true)}>Hold</button>}
              <button className="btn btn-primary btn-sm" disabled={saving || !dirty} onClick={() => act('save')}>Save changes</button>
            </>
          ) : (
            <>
              {blocked && <button className="btn btn-ghost btn-sm" disabled={saving} onClick={() => act('force')}>Send anyway</button>}
              <button className="btn btn-primary btn-sm" disabled={saving || blocked} onClick={() => act('release')}
                title={blocked ? 'Fix the problems marked "Must fix" first (or Rewrite with AI)' : undefined}>
                {saving ? <Spinner /> : null} {kind === 'failed' ? (dirty ? 'Save and retry' : 'Retry sending') : (dirty ? 'Save and approve' : 'Approve')}
              </button>
            </>
          )}
        </div>
      </div>
    </li>
  )
}

function Queue({ kind, counts }) {
  const [campaign, setCampaign] = useState('')
  const [search, setSearch] = useState('')
  const [offset, setOffset] = useState(0)
  const [data, setData] = useState(null)
  const [campaigns, setCampaigns] = useState([])
  const [{ busy, error }, load] = useAction(async () => {
    setData(await api.reviewEmails({ kind, campaign_id: campaign, search: search.trim(), limit: PAGE, offset }))
  })
  useAutoRefresh(load, [kind, campaign, offset])
  useEffect(() => { api.campaigns().then((c) => setCampaigns(c.campaigns)).catch(() => {}) }, [])
  useEffect(() => { setOffset(0) }, [kind, campaign])
  const done = () => { load(); counts.reload() }

  const [{ busy: approving }, approveClean] = useAction(async () => {
    const clean = data.emails.filter((e) => !(e.check?.problems || []).length)
    if (!clean.length) return
    if (!(await confirmDialog(`Approve the ${clean.length} email${clean.length === 1 ? '' : 's'} on this page that have no "Must fix" problems?`))) return
    for (const e of clean) await api.reviewRelease(e.id, {})
    toast.success(`Approved ${clean.length}`)
    done()
  })

  const view = VIEWS[kind]
  return (
    <div className="stack">
      <p className="muted">{view.intro}</p>
      <div className="review-filters">
        <select aria-label="Campaign" value={campaign} onChange={(e) => setCampaign(e.target.value)}>
          <option value="">All campaigns</option>
          {campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <form className="review-search" onSubmit={(e) => { e.preventDefault(); setOffset(0); load() }}>
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name, email, company or subject" />
          <button className="btn" type="submit">Search</button>
        </form>
        {kind === 'held' && data?.emails.length > 0 && (
          <button className="btn" disabled={approving} onClick={() => approveClean()}>Approve all without problems</button>
        )}
      </div>
      <ErrorNote error={error} onRetry={load} />
      {!data ? (busy && <Spinner label="Loading emails…" />) : data.emails.length === 0 ? (
        <div className="empty">{view.empty}</div>
      ) : (
        <>
          <ul className="review-list">
            {data.emails.map((e) => <EmailCard key={`${e.id}-${e.subject}-${e.body.length}`} email={e} kind={kind} onDone={done} />)}
          </ul>
          {data.total > PAGE && (
            <div className="pager">
              <button className="btn btn-sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Previous</button>
              <span className="muted">{offset + 1}–{Math.min(offset + PAGE, data.total)} of {formatNumber(data.total)}</span>
              <button className="btn btn-sm" disabled={offset + PAGE >= data.total} onClick={() => setOffset(offset + PAGE)}>Next</button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

export default function DraftReview({ view, onView }) {
  const [counts, setCounts] = useState({ held: 0, failed: 0 })
  const reload = async () => {
    try {
      const a = await api.deliverabilityAlerts()
      setCounts({ held: a.held || 0, failed: a.failed || 0 })
    } catch { /* counts are optional */ }
  }
  useEffect(() => { reload() }, [])
  const kind = VIEWS[view] ? view : (counts.held ? 'held' : counts.failed ? 'failed' : 'upcoming')
  const c = { ...counts, reload }
  return (
    <div className="stack">
      <div className="toolbar">
        <div>
          <h1>Drafts</h1>
          <p className="muted">The cold emails the AI wrote. A person checks and fixes them here before they go out.</p>
        </div>
      </div>
      <Views value={kind} onChange={onView} views={[
        ['held', VIEWS.held.label, <Queue key="held" kind="held" counts={c} />, counts.held],
        ['failed', VIEWS.failed.label, <Queue key="failed" kind="failed" counts={c} />, counts.failed],
        ['upcoming', VIEWS.upcoming.label, <Queue key="upcoming" kind="upcoming" counts={c} />],
      ]} />
    </div>
  )
}

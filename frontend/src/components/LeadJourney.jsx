import { useEffect, useState } from 'react'
import { api } from '../api.js'
import {
  CATEGORIES, DRAFT_KINDS, ENROLLMENT_BADGE, EXIT_REASONS, MESSAGE_STATUS, NURTURE_PERSONAS,
  NURTURE_STATUS, PERSONAS, TEMPERATURES, TIER_TONE, TRIAGE_STATUS, formatNumber, relativeTime, shortDateTime,
} from '../labels.js'
import { Badge, Card, ErrorNote, confirmDialog, toast, useAction, useIsAdmin } from './ui.jsx'
import { CompanyNews } from './CampaignInsights.jsx'
import { LeadEmails } from './Enroll.jsx'
import {
  Avatar, COLD_REMOVABLE, ICON, Icon, NURTURE_LIVE, StageBadge, fullName, runAction,
} from './leads/shared.jsx'

// Link to a lead's page from anywhere a lead is shown.
export const journeyHref = (leadId) => `#lead/${leadId}`
export function LeadLink({ leadId, children }) {
  if (!leadId) return children
  return <a className="lead-link" href={journeyHref(leadId)} title="See everything that happened with this lead">{children}</a>
}

const ANSWER_STATUS = {
  pending: ['warning', 'Waiting'], approved: ['good', 'Approved'], sending: ['neutral', 'Sending'],
  sent: ['good', 'Sent'], rejected: ['neutral', 'Rejected'], cancelled: ['neutral', 'Cancelled'],
  failed: ['critical', 'Failed'],
}
const COLD_STATUS = { pending: ['neutral', 'Scheduled'], sending: ['neutral', 'Sending'], failed: ['critical', 'Failed'] }
const INBOUND = { reply: 'Replied', bounce: 'Bounced', unsubscribe: 'Unsubscribed', auto_reply: 'Auto-reply', unknown: 'Email' }
const LINKS = { demo: 'the demo link', pricing: 'the pricing link', resource: 'a resource' }

// One line of the timeline: [who/what, badge, text, body].
function describe(it) {
  switch (it.type) {
    case 'cold_sent':
      return { side: 'out', title: `Cold email ${it.step} sent`, badge: null, subject: it.subject, body: it.body }
    case 'cold_scheduled':
      return { side: 'out', title: `Cold email ${it.step}`, badge: COLD_STATUS[it.status], subject: it.subject, body: it.body, note: it.error }
    case 'inbound': {
      const cat = CATEGORIES[it.category]
      return {
        side: 'in',
        title: `${INBOUND[it.event_type] || 'Email'}${it.source === 'nurture' ? ' (to a nurture email)' : ''}`,
        badge: cat ? [cat[0], cat[1] + (it.set_by_person ? ' (set by a person)' : '')] : TRIAGE_STATUS[it.triage_status],
        subject: it.subject, body: it.snippet, note: it.summary,
        actions: it.actions,
      }
    }
    case 'answer':
      return {
        side: 'out', title: `Our answer: ${DRAFT_KINDS[it.kind] || it.kind}`, badge: ANSWER_STATUS[it.status],
        subject: it.subject, body: it.body,
        note: it.status === 'pending' && it.auto_send_at ? `Sends ${relativeTime(it.auto_send_at)} unless someone acts` : it.error,
      }
    case 'meeting':
      return {
        side: 'event', title: `Meeting (booked through the ${it.how})`,
        badge: it.status === 'cancelled' ? ['neutral', 'Cancelled'] : new Date(it.at) > new Date() ? ['good', 'Upcoming'] : ['neutral', 'Past'],
        link: it.meeting_url,
      }
    case 'nurture_sent':
    case 'nurture_scheduled':
      return {
        side: 'out', title: `Nurture email ${it.step} of 6`, badge: it.type === 'nurture_sent' ? null : MESSAGE_STATUS[it.status],
        subject: it.subject, body: it.body, note: it.source === 'fallback' ? 'Standard text (the AI draft was not used)' : it.error,
      }
    case 'nurture_event': {
      const d = it.detail || {}
      const text = {
        enrolled: 'Joined Email Nurture',
        click: d.bot ? `Link scanned by a mail filter (${LINKS[d.link] || d.link})` : `Clicked ${LINKS[d.link] || d.link} in email ${d.step}`,
        handoff: `Handed to sales: ${EXIT_REASONS[d.trigger] || d.trigger}`,
        paused: 'Nurture paused', active: 'Nurture resumed', held: 'Nurture held for review',
        exited: `Left nurture${d.reason ? `: ${EXIT_REASONS[d.reason] || d.reason}` : ''}`,
        completed: 'Finished all nurture emails',
        unsubscribed: 'Unsubscribed from nurture',
        persona: `Persona changed to ${NURTURE_PERSONAS[d.to] || d.to}`,
        track: `Moved to the ${TEMPERATURES[d.to] || d.to} track`,
        sent_to_sales: `Sent to sales again (${d.to || ''}) by ${d.by || 'someone'}`,
      }[it.kind] || it.kind
      return { side: 'event', title: text, badge: it.kind === 'handoff' ? ['good', 'Hand-off'] : null }
    }
    default:
      return { side: 'event', title: it.type }
  }
}

function TimelineItem({ it }) {
  const [open, setOpen] = useState(false)
  const d = describe(it)
  const future = it.at && new Date(it.at) > new Date()
  return (
    <li className={`journey-item journey-${d.side}`}>
      <div className="journey-when">
        <span>{it.at ? shortDateTime(it.at) : '—'}</span>
        <span className="muted">{it.at ? relativeTime(it.at) : ''}</span>
      </div>
      <div className="journey-what">
        <div className="journey-head">
          <strong>{d.title}</strong>
          {d.badge && <Badge tone={d.badge[0]}>{d.badge[1]}</Badge>}
          {future && !d.badge && <Badge tone="neutral">Scheduled</Badge>}
        </div>
        {d.subject && <div className="journey-subject">{d.subject}</div>}
        {d.note && <div className="muted">{d.note}</div>}
        {d.actions?.length > 0 && <div className="muted">What we did: {d.actions.join(' · ')}</div>}
        {d.link && <a href={d.link} target="_blank" rel="noreferrer">Meeting link ↗</a>}
        {d.body && (
          <>
            <button className="btn btn-ghost btn-sm journey-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
              {open ? 'Hide text' : 'Show text'}
            </button>
            {open && <div className="email-body journey-body">{d.body}</div>}
          </>
        )}
      </div>
    </li>
  )
}

// What Brevo saw happen to our emails (0019: Brevo engagement sync).
const ENGAGEMENT = {
  delivered: ['neutral', 'Delivered'],
  opened: ['good', 'Opened'],
  clicked: ['good', 'Clicked'],
  deferred: ['warning', 'Delayed'],
  soft_bounce: ['warning', 'Soft bounce'],
  hard_bounce: ['critical', 'Bounced'],
  invalid: ['critical', 'Address does not exist'],
  blocked: ['critical', 'Blocked'],
  spam: ['critical', 'Marked as spam'],
  unsubscribed: ['critical', 'Unsubscribed'],
}

function Engagement({ events }) {
  const count = (k) => events.filter((e) => e.event === k).length
  const problems = events.filter((e) => ['hard_bounce', 'invalid', 'blocked', 'spam', 'unsubscribed'].includes(e.event))
  return (
    <Card title="Email engagement" subtitle="What Brevo saw happen to our emails. Opens and clicks appear only while tracking is on in Brevo.">
      {events.length ? (
        <>
          <div className="engage-counts">
            {['delivered', 'opened', 'clicked'].map((k) => (
              <div key={k} className="engage-count">
                <span className="stat-value">{count(k)}</span>
                <span className="stat-label">{ENGAGEMENT[k][1]}</span>
              </div>
            ))}
            {problems.length > 0 && (
              <div className="engage-count">
                <Badge tone="critical">{ENGAGEMENT[problems[0].event][1]}</Badge>
                <span className="stat-note">the sequence was stopped</span>
              </div>
            )}
          </div>
          <ul className="engage-list">
            {events.slice(0, 30).map((ev, i) => {
              const [tone, label] = ENGAGEMENT[ev.event] || ['neutral', ev.event]
              return (
                <li key={`${ev.event}-${ev.at}-${i}`}>
                  <Badge tone={tone}>{label}</Badge>
                  <span className="engage-what">
                    {ev.subject || '(email)'}
                    {ev.link && <> · <a href={ev.link} target="_blank" rel="noreferrer">{ev.link.replace(/^https?:\/\//, '').slice(0, 60)}</a></>}
                    {ev.reason && <span className="muted"> · {ev.reason}</span>}
                  </span>
                  <span className="muted">{shortDateTime(ev.at)}</span>
                </li>
              )
            })}
          </ul>
        </>
      ) : (
        <p className="muted">Nothing reported yet. Events from Brevo arrive within about 10 minutes of happening.</p>
      )}
    </Card>
  )
}

// ---------------------------------------------------------------------------
// The lead page: who the lead is, where they are, what they did.
// ---------------------------------------------------------------------------

const GROUP = {
  cold_sent: 'cold', cold_scheduled: 'cold', inbound: 'replies', answer: 'replies',
  meeting: 'meetings', nurture_sent: 'nurture', nurture_scheduled: 'nurture', nurture_event: 'nurture',
}
const TIMELINE_VIEWS = [['all', 'Everything'], ['cold', 'Cold sequence'], ['replies', 'Replies & answers'], ['nurture', 'Email Nurture'], ['meetings', 'Meetings']]
const DAY = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })

// Everything the page shows that is worked out from the journey.
function summarise(data) {
  const items = data.items || []
  const engagement = data.engagement || []
  const of = (t) => items.filter((i) => i.type === t)
  const at = (list) => list.map((i) => i.at).filter(Boolean).sort()
  const sent = [...of('cold_sent'), ...of('nurture_sent')]
  const replies = of('inbound').filter((i) => i.event_type === 'reply')
  const meetings = of('meeting').filter((i) => i.status !== 'cancelled')
  const nurture = data.nurture?.[0]
  const cold = data.cold
  const lead = data.lead || {}
  const now = new Date()
  const opens = engagement.filter((e) => e.event === 'opened')
  const clicks = [...engagement.filter((e) => e.event === 'clicked'),
    ...of('nurture_event').filter((e) => e.kind === 'click' && !e.detail?.bot)]
  const dnc = lead.lead_status === 'DNC' || ['unsubscribed', 'bounced'].includes(cold?.status)
    || of('inbound').some((i) => ['unsubscribe', 'bounce'].includes(i.event_type))
  const handedOff = nurture?.status === 'handed_off'
  const stage = dnc ? 'dnc' : handedOff ? 'handed_off' : meetings.length || cold?.status === 'meeting_booked' ? 'meeting'
    : replies.length || cold?.status === 'replied' ? 'replied' : NURTURE_LIVE.has(nurture?.status) ? 'nurturing'
    : cold && !['sent', 'stopped'].includes(cold.status) ? 'in_sequence' : cold || nurture ? 'finished' : 'new'
  const handoffAt = of('nurture_event').find((e) => e.kind === 'handoff')?.at
  return {
    stage, cold, nurture, lead,
    coldSent: of('cold_sent').length,
    coldNext: at(of('cold_scheduled').filter((i) => i.status === 'pending' && new Date(i.at) > now))[0],
    coldPlanned: of('cold_sent').length + of('cold_scheduled').filter((i) => ['pending', 'sending'].includes(i.status)).length,
    sent: sent.length,
    opens: opens.length,
    clicks: clicks.length,
    replies,
    lastReply: replies[0],
    needsPerson: of('inbound').filter((i) => ['needs_human', 'failed'].includes(i.triage_status)).length,
    answersWaiting: of('answer').filter((i) => i.status === 'pending').length,
    meetings,
    nextMeeting: meetings.filter((m) => new Date(m.at) > now).sort((a, b) => new Date(a.at) - new Date(b.at))[0],
    firstContact: at(sent)[0],
    firstEngaged: at([...opens, ...clicks, ...replies])[0],
    firstReply: at(replies)[0],
    firstMeeting: at(meetings.map((m) => ({ at: m.booked_at || m.at })))[0],
    handoffAt,
  }
}

// ---- hero -----------------------------------------------------------------
function ContactChip({ icon, children, href }) {
  const body = <><Icon d={icon} size={14} /><span>{children}</span></>
  return href
    ? <a className="contact-chip" href={href} target={href.startsWith('http') ? '_blank' : undefined} rel="noreferrer">{body}</a>
    : <span className="contact-chip">{body}</span>
}

function Hero({ data, s, leadId, busy, onAction, onRefresh, dev }) {
  const admin = useIsAdmin()
  const { lead } = s
  const p = data.profile || {}
  const pr = p.prospect || {}
  const shared = p.lead || {}
  const name = fullName(lead) || lead.email || 'Lead'
  const title = lead.job_title || pr.title
  const place = [pr.city, pr.state || shared.state, pr.country].filter(Boolean).join(', ')
  const phone = shared.phone || pr.phone || shared.whatsapp_number
  const linkedin = pr.linkedin || pr.linkedin_url
  // The row shape the shared actions expect.
  const row = { id: leadId, ...lead, cold: s.cold, nurture: s.nurture }
  const coldStoppable = COLD_REMOVABLE.has(s.cold?.status)
  return (
    <section className="card lead-hero">
      <div className="hero-top">
        <Avatar lead={lead} size="lg" />
        <div className="hero-id">
          <h2 className="hero-name">{name}</h2>
          <p className="hero-role">{[title, lead.company].filter(Boolean).join(' at ') || <span className="muted">No job title or company</span>}</p>
          <div className="hero-badges">
            <StageBadge stage={s.stage} />
            {lead.tier && <span title="Lead score"><Badge tone={TIER_TONE[lead.tier] || 'neutral'}>{lead.tier} lead</Badge></span>}
            {lead.lead_status && <Badge tone={lead.lead_status === 'DNC' ? 'critical' : 'neutral'}>Status: {lead.lead_status}</Badge>}
            {(s.needsPerson > 0 || s.answersWaiting > 0) && <Badge tone="warning">Needs a person</Badge>}
          </div>
        </div>
        <div className="hero-actions">
          {!s.cold && <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => onAction('startCold', row)}>Start cold sequence</button>}
          {s.cold?.status === 'stopped' && <button className="btn btn-sm" disabled={busy} onClick={() => onAction('enrollAgain', row)}>Enroll again</button>}
          {!NURTURE_LIVE.has(s.nurture?.status) && ['Warm', 'Cold'].includes(lead.tier) && (
            <button className={`btn btn-sm ${s.cold ? 'btn-primary' : ''}`} disabled={busy} onClick={() => onAction('startNurture', row)}>Start Email Nurture</button>
          )}
          {coldStoppable && <button className="btn btn-sm btn-remove" disabled={busy} onClick={() => onAction('stopCold', row)}>Stop cold sequence</button>}
          {dev && admin && <button className="btn btn-ghost btn-sm btn-remove" disabled={busy} onClick={() => onAction('reset', row)}>Reset (test)</button>}
          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={onRefresh} title="Refresh"><Icon d={ICON.refresh} size={14} /></button>
        </div>
      </div>
      <div className="hero-contacts">
        {lead.email && <ContactChip icon={ICON.mail} href={`mailto:${lead.email}`}>{lead.email}</ContactChip>}
        {phone && <ContactChip icon={ICON.phone} href={`tel:${phone}`}>{phone}</ContactChip>}
        {linkedin && <ContactChip icon={ICON.link} href={linkedin.startsWith('http') ? linkedin : `https://${linkedin}`}>LinkedIn</ContactChip>}
        {place && <ContactChip icon={ICON.pin}>{place}</ContactChip>}
        {lead.timezone && <ContactChip icon={ICON.clock}>{lead.timezone}</ContactChip>}
        {shared.lead_id && <ContactChip icon={ICON.user}>ID {shared.lead_id}</ContactChip>}
      </div>
    </section>
  )
}

// ---- where they are -----------------------------------------------------------
function JourneyPath({ s }) {
  const steps = [
    ['Added', true, null],
    ['Contacted', s.firstContact, s.firstContact],
    ['Engaged', s.firstEngaged, s.firstEngaged],
    ['Replied', s.firstReply, s.firstReply],
    ['Meeting', s.firstMeeting, s.firstMeeting],
    ['With sales', s.handoffAt, s.handoffAt],
  ]
  const reached = steps.map(([, ok]) => Boolean(ok))
  const last = reached.lastIndexOf(true)
  return (
    <section className="card journey-path" aria-label="Journey so far">
      <ol>
        {steps.map(([label, , when], i) => (
          <li key={label} className={`${reached[i] ? 'is-done' : ''} ${i === last ? 'is-current' : ''}`}>
            <span className="path-dot">{reached[i] ? <Icon d={ICON.check} size={12} /> : i + 1}</span>
            <span className="path-label">{label}</span>
            <span className="path-when muted">{when ? relativeTime(when) : i === 0 ? ' ' : '—'}</span>
          </li>
        ))}
      </ol>
      {s.stage === 'dnc' && (
        <div className="path-stop"><Badge tone="critical">Do not contact</Badge><span className="muted">Unsubscribed, bounced or marked DNC: no more emails.</span></div>
      )}
    </section>
  )
}

function Kpis({ s }) {
  const days = s.firstContact ? Math.max(0, Math.round((Date.now() - new Date(s.firstContact)) / 86_400_000)) : null
  const tiles = [
    ['Emails sent', s.sent, ICON.send, 'lilac'],
    ['Opened', s.opens, ICON.open, 'sky'],
    ['Clicked', s.clicks, ICON.click, 'butter'],
    ['Replies', s.replies.length, ICON.reply, 'mint'],
    ['Meetings', s.meetings.length, ICON.meeting, 'peach'],
    ['Days in journey', days ?? '—', ICON.clock, 'rose'],
  ]
  return (
    <div className="kpi-row">
      {tiles.map(([label, value, icon, tone]) => (
        <div key={label} className={`kpi tone-${tone}`}>
          <span className="stage-icon"><Icon d={icon} /></span>
          <span className="kpi-value">{typeof value === 'number' ? formatNumber(value) : value}</span>
          <span className="kpi-label">{label}</span>
        </div>
      ))}
    </div>
  )
}

// ---- the three programmes -----------------------------------------------------
function Facts({ rows }) {
  const shown = rows.filter(([, v]) => v !== null && v !== undefined && v !== '' && v !== false)
  if (!shown.length) return null
  return (
    <dl className="facts">
      {shown.map(([k, v]) => (<div key={k} className="fact"><dt>{k}</dt><dd>{v}</dd></div>))}
    </dl>
  )
}

function ColdCard({ data, s, leadId, busy, onAction }) {
  const [showEmails, setShowEmails] = useState(false)
  const cold = s.cold
  const [tone, label] = cold ? ENROLLMENT_BADGE[cold.status] || ['neutral', cold.status] : []
  const campaigns = data.campaigns?.length ? data.campaigns.map((c) => c.name).join(', ') : cold ? 'General (no campaign)' : null
  return (
    <section className="card module-card">
      <header className="module-head">
        <span className="stage-icon tone-lilac"><Icon d={ICON.send} /></span>
        <div><h3>Cold sequence</h3>{cold ? <Badge tone={tone}>{label}</Badge> : <span className="muted">Not enrolled</span>}</div>
      </header>
      {cold ? (
        <>
          {s.coldPlanned > 0 && (
            <div className="step-meter" title={`${s.coldSent} of ${s.coldPlanned} emails sent`}>
              {Array.from({ length: s.coldPlanned }, (_, i) => <span key={i} className={i < s.coldSent ? 'is-done' : ''} />)}
            </div>
          )}
          <Facts rows={[
            ['Sent', `${formatNumber(s.coldSent)}${s.coldPlanned ? ` of ${formatNumber(s.coldPlanned)}` : ''}`],
            ['Next email', s.coldNext ? `${shortDateTime(s.coldNext)} (${relativeTime(s.coldNext)})` : null],
            ['Persona', PERSONAS[cold.persona] || cold.persona],
            [data.campaigns?.length > 1 ? 'Campaigns' : 'Campaign', campaigns],
            ['Enrolled', cold.enrolled_at ? shortDateTime(cold.enrolled_at) : null],
            ['Snoozed until', cold.snoozed_until ? shortDateTime(cold.snoozed_until) : null],
            ['Note', cold.note],
          ]} />
          <div className="module-actions">
            {!['ready_for_outreach', 'processing'].includes(cold.status) && (
              <button className="btn btn-sm" aria-expanded={showEmails} onClick={() => setShowEmails(!showEmails)}>
                {showEmails ? 'Hide emails' : 'Read or edit the emails'}
              </button>
            )}
            {COLD_REMOVABLE.has(cold.status) && (
              <button className="btn btn-ghost btn-sm btn-remove" disabled={busy} onClick={() => onAction('stopCold', { id: leadId, ...s.lead, cold })}>Stop</button>
            )}
          </div>
          {showEmails && <LeadEmails lead={{ id: leadId, ...s.lead }} />}
        </>
      ) : (
        <p className="muted">Start it from the top of the page. Emails are drafted for this lead's persona and sent on the schedule.</p>
      )}
    </section>
  )
}

function NurtureCard({ s, busy, onChanged }) {
  const n = s.nurture
  const live = NURTURE_LIVE.has(n?.status)
  const [detail, setDetail] = useState(null)
  useEffect(() => {
    // Review notes and flags live on the enrollment itself.
    if (live) api.nurtureEnrollment(n.id).then((d) => setDetail(d.enrollment)).catch(() => setDetail(null))
    else setDetail(null)
  }, [n?.id, n?.status, live])
  const [{ busy: acting, error }, act] = useAction(async (action, body, confirm) => {
    if (confirm && !(await confirmDialog(confirm))) return
    await api.nurtureAction(n.id, action, body)
    toast.success('Saved.')
    await onChanged()
  })
  const [tone, label] = n ? NURTURE_STATUS[n.status] || ['neutral', n.status] : []
  const disabled = busy || acting
  return (
    <section className="card module-card">
      <header className="module-head">
        <span className="stage-icon tone-butter"><Icon d={ICON.heart} /></span>
        <div><h3>Email Nurture</h3>{n ? <Badge tone={tone}>{label}</Badge> : <span className="muted">Not in nurture</span>}</div>
      </header>
      {n ? (
        <>
          <div className="step-meter" title={`${n.step} of 6 nurture emails sent`}>
            {Array.from({ length: 6 }, (_, i) => <span key={i} className={i < n.step ? 'is-done' : ''} />)}
          </div>
          <Facts rows={[
            ['Sent', `${n.step} of 6`],
            ['Next email', live && n.next_send_at ? `${shortDateTime(n.next_send_at)} (${relativeTime(n.next_send_at)})` : null],
            ['Persona', NURTURE_PERSONAS[n.persona] || n.persona],
            ['Track', TEMPERATURES[n.temperature] || n.temperature],
            ['Joined', n.enrolled_at ? shortDateTime(n.enrolled_at) : null],
            ['Why it ended', !live && n.exit_reason ? EXIT_REASONS[n.exit_reason] || n.exit_reason : null],
            ['Note', detail?.note],
          ]} />
          {detail?.needs_review && (
            <div className="note note-warning">
              <Badge tone="warning">Review</Badge><span>{detail.note}</span>
              <button className="btn btn-ghost btn-sm" disabled={disabled} onClick={() => act('reviewed')}>Mark reviewed</button>
            </div>
          )}
          {live && (
            <div className="module-actions">
              {n.status === 'active'
                ? <button className="btn btn-sm" disabled={disabled} onClick={() => act('pause')}>Pause</button>
                : <button className="btn btn-sm" disabled={disabled} onClick={() => act('resume')}>Resume</button>}
              <select className="select-sm" value={n.persona} disabled={disabled} aria-label="Persona"
                onChange={(e) => act('persona', { persona: e.target.value }, `Change persona to ${NURTURE_PERSONAS[e.target.value]}? The next email is rewritten.`)}>
                {Object.entries(NURTURE_PERSONAS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
              <button className="btn btn-primary btn-sm" disabled={disabled}
                onClick={() => act('handoff', undefined, 'Hand this lead to sales now? Nurture emails stop and sales is notified.')}>Hand off to sales</button>
              <button className="btn btn-ghost btn-sm btn-remove" disabled={disabled}
                onClick={() => act('remove', undefined, 'Take this lead out of nurture? Unsent emails are cancelled.')}>Stop</button>
            </div>
          )}
          <ErrorNote error={error} />
        </>
      ) : (
        <p className="muted">Warm and Cold leads can join from the top of the page: 6 emails over a few weeks, handed to sales when they show interest.</p>
      )}
    </section>
  )
}

function RepliesCard({ s }) {
  const last = s.lastReply
  const cat = last && CATEGORIES[last.category]
  return (
    <section className="card module-card">
      <header className="module-head">
        <span className="stage-icon tone-mint"><Icon d={ICON.reply} /></span>
        <div><h3>Replies & meetings</h3><span className="muted">{s.replies.length ? `${s.replies.length} repl${s.replies.length === 1 ? 'y' : 'ies'}` : 'No reply yet'}</span></div>
      </header>
      {last && (
        <div className="last-reply">
          <div className="last-reply-head">
            <strong>Last reply</strong>
            {cat && <Badge tone={cat[0]}>{cat[1]}</Badge>}
            <span className="muted cell-small">{relativeTime(last.at)}</span>
          </div>
          {last.summary ? <p>{last.summary}</p> : last.snippet && <p className="muted">{last.snippet.slice(0, 220)}</p>}
        </div>
      )}
      <Facts rows={[
        ['Needs a person', s.needsPerson ? <a href="#replies/inbox">{s.needsPerson} in the inbox →</a> : null],
        ['Answers to approve', s.answersWaiting ? <a href="#replies/answers">{s.answersWaiting} waiting →</a> : null],
        ['Next meeting', s.nextMeeting ? <>{shortDateTime(s.nextMeeting.at)} ({relativeTime(s.nextMeeting.at)}){s.nextMeeting.meeting_url && <> · <a href={s.nextMeeting.meeting_url} target="_blank" rel="noreferrer">Join ↗</a></>}</> : null],
        ['Meetings', s.meetings.length ? formatNumber(s.meetings.length) : null],
      ]} />
      {!last && !s.meetings.length && <p className="muted">Replies are read by the AI and answered or passed to you; meetings booked through the link show here.</p>}
    </section>
  )
}

// ---- who they are ---------------------------------------------------------------
const pretty = (k) => k.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())

// Shared-table values come in many shapes; show each as readable text.
function show(v) {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  if (typeof v === 'number') return formatNumber(v)
  if (typeof v === 'string') return /^\d{4}-\d\d-\d\dT/.test(v) ? shortDateTime(v) : v
  if (Array.isArray(v)) {
    const parts = v.map((x) => (typeof x === 'object' && x ? x.name || x.title || x.headline || x.label || x.description || Object.values(x).filter((y) => typeof y === 'string')[0] : x)).filter(Boolean)
    return parts.length ? parts.join(', ') : null
  }
  if (typeof v === 'object') {
    const parts = Object.entries(v).filter(([, x]) => x !== null && x !== '' && typeof x !== 'object').map(([k, x]) => `${pretty(k)}: ${x}`)
    return parts.length ? parts.join(' · ') : null
  }
  return String(v)
}

function ProfileCard({ data }) {
  const p = data.profile || {}
  const lead = p.lead || {}
  const pr = p.prospect || {}
  const rows = [
    ['Source', lead.source],
    ['Added', lead.created_at],
    ['Lead status', lead.status],
    ['Title', pr.title],
    ['Seniority', pr.seniority],
    ['Department', pr.department || pr.departments],
    ['Email check', pr.email_status],
    ['Industry', pr.industry],
    ['Employees', pr.employees],
    ['Interest notes', lead.interest_notes],
    ['Objection', lead.objection_reason],
    ['Last outcome (calls)', lead.last_outcome],
    ['Apollo ID', pr.apollo_id],
  ].map(([k, v]) => [k, show(v)])
  if (!rows.some(([, v]) => v)) return null
  return (
    <Card title={<><Icon d={ICON.user} /> Profile</>} subtitle="From the shared lead tables (Apollo import, forms, calls).">
      <Facts rows={rows} />
    </Card>
  )
}

function CompanyCard({ data }) {
  const c = data.profile?.company
  if (!c) return null
  const tech = Array.isArray(c.technologies) ? c.technologies : []
  const lists = [['Recent funding', c.recent_funding], ['Hiring', c.recent_hiring], ['Company news', c.recent_company_events], ['Bids', c.recent_bids]]
    .filter(([, v]) => Array.isArray(v) && v.length)
  return (
    <Card title={<><Icon d={ICON.building} /> {c.brand_name || c.name}</>} subtitle={c.domain ? <a href={`https://${c.domain}`} target="_blank" rel="noreferrer">{c.domain} ↗</a> : 'Company profile'}>
      <Facts rows={[
        ['Industry', show(c.industry)], ['Stage', show(c.growth_stage)], ['Size', show(c.company_size)],
        ['Revenue', show(c.revenue)], ['Location', show(c.location)], ['Products', show(c.current_products_services)],
      ]} />
      {tech.length > 0 && (
        <div className="tag-list" aria-label="Technologies">
          {tech.slice(0, 18).map((t, i) => <span key={i} className="tag">{show([t])}</span>)}
          {tech.length > 18 && <span className="muted cell-small">+{tech.length - 18} more</span>}
        </div>
      )}
      {lists.map(([title, items]) => (
        <div key={title} className="company-list">
          <strong>{title}</strong>
          <ul>{items.slice(0, 4).map((x, i) => <li key={i}>{show(typeof x === 'object' ? x : [x]) || show([x])}</li>)}</ul>
        </div>
      ))}
    </Card>
  )
}

function ScoreCard({ data }) {
  const sc = data.profile?.score
  if (!sc) return null
  const bars = [['Fit', sc.fit], ['Behaviour', sc.behavior], ['Overall', sc.composite]].filter(([, v]) => v != null)
  return (
    <Card title={<><Icon d={ICON.sparkle} /> Score</>} subtitle={sc.scored_at ? `Scored ${relativeTime(sc.scored_at)}` : undefined}
      actions={sc.tier && <Badge tone={TIER_TONE[initcap(sc.tier)] || 'neutral'}>{initcap(sc.tier)}</Badge>}>
      <div className="score-bars">
        {bars.map(([label, v]) => (
          <div key={label} className="score-bar">
            <span>{label}</span>
            <span className="bar"><span style={{ width: `${Math.max(0, Math.min(100, v))}%` }} /></span>
            <strong>{v}</strong>
          </div>
        ))}
      </div>
      {sc.needs_review && <p className="muted">Some fit signals are missing; the score may change.</p>}
    </Card>
  )
}
const initcap = (t) => (t ? t[0].toUpperCase() + t.slice(1).toLowerCase() : t)

// ---- timeline -----------------------------------------------------------------
function Timeline({ items }) {
  const [view, setView] = useState('all')
  const counts = items.reduce((m, it) => ({ ...m, [GROUP[it.type]]: (m[GROUP[it.type]] || 0) + 1 }), {})
  const shown = view === 'all' ? items : items.filter((it) => GROUP[it.type] === view)
  const days = []
  for (const it of shown) {
    const key = it.at ? DAY.format(new Date(it.at)) : 'No date'
    if (!days.length || days[days.length - 1][0] !== key) days.push([key, []])
    days[days.length - 1][1].push(it)
  }
  return (
    <Card title="Timeline" subtitle="Newest first: every email we sent, what came back, and what happened in between."
      actions={(
        <div className="chips" role="tablist" aria-label="Show">
          {TIMELINE_VIEWS.map(([k, label]) => (k === 'all' || counts[k]) && (
            <button key={k} role="tab" aria-selected={view === k} className={`chip chip-sm ${view === k ? 'is-active' : ''}`} onClick={() => setView(k)}>
              {label}<span className="chip-count">{k === 'all' ? items.length : counts[k]}</span>
            </button>
          ))}
        </div>
      )}>
      {shown.length ? days.map(([day, list]) => (
        <div key={day} className="journey-day">
          <div className="journey-day-head">{day}</div>
          <ul className="journey">{list.map((it, i) => <TimelineItem key={`${it.type}-${it.id || i}`} it={it} />)}</ul>
        </div>
      )) : <p className="muted">Nothing has happened with this lead yet.</p>}
    </Card>
  )
}

export default function LeadJourney({ leadId, dev = false }) {
  const [data, setData] = useState(null)
  const [notice, setNotice] = useState(null)
  const [{ busy, error }, load] = useAction(async () => setData(await api.leadJourney(leadId)))
  useEffect(() => {
    setData(null)
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leadId])
  const [{ busy: acting, error: actError }, act] = useAction(async (key, row) => {
    const r = await runAction(key, [row])
    if (!r) return
    setNotice(r.problems.length ? r.problems.map(([, why]) => why).join('; ') : null)
    await load()
  })

  const back = (
    <a href="#leads" className="back-link" onClick={(e) => { if (window.history.length > 1) { e.preventDefault(); window.history.back() } }}>
      ← All leads
    </a>
  )
  if (!data) {
    return (
      <div className="stack">
        {back}
        <ErrorNote error={error} onRetry={load} />
        {busy && <div className="dir-skeleton" aria-label="Loading this lead">{Array.from({ length: 4 }, (_, i) => <span key={i} />)}</div>}
      </div>
    )
  }
  const s = summarise(data)
  const handoff = data.nurture?.find((n) => n.handoff_summary)?.handoff_summary
  return (
    <div className="stack lead-page">
      {back}
      <Hero data={data} s={s} leadId={leadId} busy={busy || acting} onAction={act} onRefresh={load} dev={dev} />
      {notice && (
        <div className="note note-warning" role="status">
          <Badge tone="warning">Not done</Badge><span>{notice}</span>
          <button className="btn btn-ghost btn-sm" onClick={() => setNotice(null)}>Dismiss</button>
        </div>
      )}
      <ErrorNote error={error} onRetry={load} />
      <ErrorNote error={actError} />
      <JourneyPath s={s} />
      <Kpis s={s} />
      <div className="lead-grid">
        <div className="stack">
          <div className="module-grid">
            <ColdCard data={data} s={s} leadId={leadId} busy={busy || acting} onAction={act} />
            <NurtureCard s={s} busy={busy || acting} onChanged={load} />
            <RepliesCard s={s} />
          </div>
          <Timeline items={data.items || []} />
          <Engagement events={data.engagement || []} />
        </div>
        <aside className="stack">
          {handoff && (
            <Card title={<><Icon d={ICON.flag} /> Summary sent to sales</>} className="card-highlight">
              <p className="email-body">{handoff}</p>
            </Card>
          )}
          <ScoreCard data={data} />
          <ProfileCard data={data} />
          <CompanyCard data={data} />
          {data.research && <Card><CompanyNews research={data.research} /></Card>}
        </aside>
      </div>
    </div>
  )
}

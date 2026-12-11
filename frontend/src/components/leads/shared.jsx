// Pieces the Leads page and the lead page share: names, badges, the avatar,
// and the actions (start / stop a sequence, dev reset) with their confirmations.
import { api } from '../../api.js'
import { LEAD_STAGES, TIER_TONE, enrollOutcome, formatNumber, nurtureOutcome } from '../../labels.js'
import { Badge, confirmDialog, toast } from '../ui.jsx'

export const fullName = (l) => [l?.first_name, l?.last_name].filter(Boolean).join(' ')
export const who = (l) => fullName(l) || l?.email || l?.lead_ref || 'this lead'

export function Icon({ d, size = 16 }) {
  return <svg className="icon" style={{ width: size, height: size }} viewBox="0 0 24 24" aria-hidden="true"><path d={d} /></svg>
}

export const ICON = {
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-5-5',
  filter: 'M4 5h16l-6 8v5l-4 2v-7z',
  mail: 'M4 6h16v12H4zM4 7l8 6 8-6',
  open: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  click: 'M9 3v9l2.5-2.5L14 15l2-1-2.5-5.5H17z',
  reply: 'M10 8V4L3 11l7 7v-4c5 0 8 1.5 11 5-1-6-4-11-11-11z',
  meeting: 'M5 5h14v15H5zM5 9h14M9 3v4M15 3v4',
  phone: 'M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  pin: 'M12 21s-7-6.5-7-12a7 7 0 0 1 14 0c0 5.5-7 12-7 12zM12 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  building: 'M4 21V5l8-3v19M12 8h8v13M8 9h.01M8 13h.01M8 17h.01M16 12h.01M16 16h.01',
  send: 'M21 3L10 14M21 3l-7 18-4-7-7-4z',
  heart: 'M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.5-7 10-7 10z',
  flag: 'M5 21V4h11l-2 4 2 4H5',
  check: 'M5 12.5l4.5 4.5L19 7',
  stop: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM5.6 5.6l12.8 12.8',
  sparkle: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z',
  alert: 'M12 3l10 18H2zM12 10v4M12 17.5h.01',
  people: 'M16 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM22 19v-1a4 4 0 0 0-3-3.9M16 5.1a3 3 0 0 1 0 5.8',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  x: 'M6 6l12 12M18 6L6 18',
}

export const STAGE_ICON = {
  new: ICON.sparkle, in_sequence: ICON.send, nurturing: ICON.heart, replied: ICON.reply,
  meeting: ICON.meeting, handed_off: ICON.flag, finished: ICON.check, dnc: ICON.stop,
}

// Initials on a colour picked from the name, so a lead keeps its colour.
const AVATAR_HUES = [262, 200, 160, 24, 330, 45, 290, 190]
export function Avatar({ lead, size = 'md' }) {
  const name = fullName(lead) || lead?.email || '?'
  const initials = (fullName(lead) || name).split(/[\s@.]+/).filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join('')
  let h = 0
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return (
    <span className={`avatar-lead avatar-${size}`} style={{ '--hue': AVATAR_HUES[h % AVATAR_HUES.length] }} aria-hidden="true">
      {initials || '?'}
    </span>
  )
}

export function StageBadge({ stage }) {
  const [tone, label, meaning] = LEAD_STAGES[stage] || ['neutral', stage]
  return <span title={meaning}><Badge tone={tone}>{label}</Badge></span>
}

export function TierBadge({ tier }) {
  if (!tier) return <span className="muted">—</span>
  return <Badge tone={TIER_TONE[tier] || 'neutral'}>{tier}</Badge>
}

// Cold enrollment statuses a lead can be removed from (the sequence still has
// something to send). "processing" is a few seconds of drafting: wait.
export const COLD_REMOVABLE = new Set(['ready_for_outreach', 'sequence_ready', 'sending', 'sent', 'manual_review', 'failed', 'snoozed'])
export const NURTURE_LIVE = new Set(['active', 'paused', 'held'])

const plural = (n, one, many) => `${formatNumber(n)} ${n === 1 ? one : many}`

// Each action takes leads shaped like a Leads page row ({id, cold, nurture, ...})
// and returns {done, problems: [[lead, why]]}, or null when the person cancelled.
export const ACTIONS = {
  startCold: {
    label: 'Start cold sequence',
    confirm: (ls) => `Start the cold sequence for ${ls.length === 1 ? who(ls[0]) : plural(ls.length, 'lead', 'leads')}?\n\nThe emails are drafted within 5 minutes and sent on the schedule.`,
    async run(ls) {
      const r = await api.enroll(ls.map((l) => ({ lead_id: l.id })))
      return { done: r.enrolled, problems: r.results.map((x, i) => x.outcome !== 'enrolled' && [ls[i], enrollOutcome(x.outcome)[1]]).filter(Boolean) }
    },
  },
  enrollAgain: {
    label: 'Enroll again',
    confirm: (ls) => `Enroll ${ls.length === 1 ? who(ls[0]) : plural(ls.length, 'lead', 'leads')} in the cold sequence again?\n\nA fresh sequence is drafted and starts from the first email.`,
    async run(ls) {
      const problems = []
      let done = 0
      for (const l of ls) {
        try { await api.retry(l.id); done += 1 } catch (e) { problems.push([l, e.message || 'could not enroll again']) }
      }
      return { done, problems }
    },
  },
  stopCold: {
    label: 'Stop cold sequence',
    confirm: (ls) => `Take ${ls.length === 1 ? who(ls[0]) : plural(ls.length, 'lead', 'leads')} out of the cold sequence?\n\nEmails not sent yet are cancelled. Nothing already sent is lost, and you can enroll again later.`,
    async run(ls) {
      const r = await api.removeFromSequence(ls.map((l) => l.id))
      const why = { busy: 'its sequence is being drafted; try again in a moment', not_active: 'it is no longer in the sequence', not_enrolled: 'it is not enrolled' }
      return { done: r.removed, problems: r.results.map((x, i) => x.outcome !== 'removed' && [ls[i], why[x.outcome] || x.outcome]).filter(Boolean) }
    },
  },
  startNurture: {
    label: 'Start Email Nurture',
    confirm: (ls) => `Enroll ${ls.length === 1 ? who(ls[0]) : plural(ls.length, 'lead', 'leads')} in Email Nurture?\n\nEach starts receiving the 6 nurture emails.`,
    async run(ls) {
      const r = await api.nurtureEnroll({ lead_ids: ls.map((l) => l.id) })
      const byId = Object.fromEntries(ls.map((l) => [l.id, l]))
      return {
        done: r.enrolled,
        problems: r.results.filter((x) => x.outcome !== 'enrolled').map((x) => [byId[x.lead_id] || { email: x.lead_id }, nurtureOutcome(x.outcome)]),
      }
    },
  },
  stopNurture: {
    label: 'Stop Email Nurture',
    confirm: (ls) => `Take ${ls.length === 1 ? who(ls[0]) : plural(ls.length, 'lead', 'leads')} out of Email Nurture?\n\nUnsent nurture emails are cancelled.`,
    async run(ls) {
      const problems = []
      let done = 0
      for (const l of ls) {
        try { await api.nurtureAction(l.nurture.id, 'remove'); done += 1 } catch (e) { problems.push([l, e.message || 'could not remove']) }
      }
      return { done, problems }
    },
  },
  reset: {
    label: 'Reset (test)',
    confirm: (ls) =>
      `Reset ${ls.length === 1 ? who(ls[0]) : plural(ls.length, 'lead', 'leads')}? (test environment)\n\n` +
      'This permanently deletes the cold sequence, sent and unsent emails, replies, AI answers, meetings, nurture emails, ' +
      'opens and clicks, and takes the address off the suppression list (an unsubscribe recorded here also clears DNC). ' +
      'The lead itself stays and can be enrolled as new.\n\nBookings in the calendar are not cancelled there.',
    async run(ls) {
      const problems = []
      let done = 0
      for (const l of ls) {
        try { await api.devResetLead(l.id); done += 1 } catch (e) { problems.push([l, e.message || 'could not reset']) }
      }
      return { done, problems }
    },
  },
}

// Which leads an action applies to.
export const APPLIES = {
  startCold: (l) => !l.cold && !l.cold_blocked,
  enrollAgain: (l) => l.cold?.status === 'stopped',
  stopCold: (l) => COLD_REMOVABLE.has(l.cold?.status),
  startNurture: (l) => !l.nurture_blocked,
  stopNurture: (l) => NURTURE_LIVE.has(l.nurture?.status),
  reset: (l) => Boolean(l.cold || l.nurture || l.replies || l.meetings || l.stage === 'dnc'),
}

// Confirm, run, and tell the person what happened. Returns the result, with
// the refusals for the caller to show; null if cancelled.
export async function runAction(key, leads) {
  const a = ACTIONS[key]
  if (!(await confirmDialog(a.confirm(leads), key === 'reset' || key.startsWith('stop') ? { danger: true } : undefined))) return null
  const r = await a.run(leads)
  const verb = { startCold: 'Started the cold sequence for', enrollAgain: 'Enrolled again', stopCold: 'Stopped the cold sequence for',
    startNurture: 'Enrolled in nurture', stopNurture: 'Took out of nurture', reset: 'Reset' }[key]
  const subject = leads.length === 1 ? who(leads[0]) : `${formatNumber(r.done)} of ${formatNumber(leads.length)}`
  r.summary = r.done ? `${verb} ${subject}.` : 'Nothing changed.'
  if (r.done && !r.problems.length) toast.success(r.summary)
  return r
}

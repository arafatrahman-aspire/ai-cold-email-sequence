// Thin client for the FastAPI service. Requests go to /api/* and the Vite dev
// server forwards them to the backend (see vite.config.js).

// Same-origin only: the session cookie and CSRF check depend on it.
const BASE = '/api'

// Sign-in is through CMS (see App.jsx); the backend keeps an HttpOnly session
// cookie. Changes also need this per-session CSRF token from /auth/me.
let csrfToken = ''

export function setCsrfToken(value) {
  csrfToken = value || ''
}

export class ApiError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

function describe(detail, fallback) {
  if (!detail) return fallback
  if (typeof detail === 'string') return detail
  // FastAPI validation errors: [{loc: [...], msg: "..."}]
  if (Array.isArray(detail)) {
    return detail
      .map((d) => `${(d.loc || []).filter((p) => p !== 'body').join('.')}: ${d.msg}`)
      .join('; ')
  }
  return JSON.stringify(detail)
}

async function request(method, path, body) {
  const headers = { Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (method !== 'GET' && csrfToken) headers['X-CSRF-Token'] = csrfToken

  let res
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
    })
  } catch {
    throw new ApiError('Cannot reach the backend. Is it running on port 8080?', 0)
  }

  let data = null
  const text = await res.text()
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
  }
  if (!res.ok) {
    if (res.status === 401) {
      window.dispatchEvent(new Event('session-expired'))
      throw new ApiError('Your session ended. Sign in through CMS to continue.', 401)
    }
    if (res.status === 403 && typeof data?.detail === 'string' && ['access_denied', 'invalid_csrf'].includes(data.detail)) {
      window.dispatchEvent(new Event('session-check'))
      throw new ApiError('Your access could not be confirmed. Reload the page and try again.', 403)
    }
    // The Vite proxy answers an empty 500 (or 502-504) when the backend is down.
    // A 503 with a JSON reason is the backend reporting a database error: show it.
    if (((res.status >= 502 && res.status <= 504) && data?.detail === undefined) || (res.status === 500 && !text)) {
      throw new ApiError('Cannot reach the backend. Is it running on port 8080?', 0)
    }
    throw new ApiError(describe(data?.detail, `Request failed (HTTP ${res.status})`), res.status)
  }
  return data
}

export const api = {
  health: () => request('GET', '/health'),
  stats: () => request('GET', '/stats'),
  settings: () => request('GET', '/settings'),
  putSetting: (key, value) =>
    request('PUT', `/settings/${encodeURIComponent(key)}`, { value }),
  enroll: (leads) => request('POST', '/enroll', { leads }),
  preview: (lead, stepCount) => request('POST', '/preview', { lead, step_count: stepCount }),
  route: (jobTitle) => request('GET', `/route?job_title=${encodeURIComponent(jobTitle)}`),
  suppress: (email, reason) =>
    request(
      'POST',
      `/suppress?email=${encodeURIComponent(email)}&reason=${encodeURIComponent(reason)}`,
    ),
  run: (job) => request('POST', `/run/${job}`),
  testAlert: () => request('POST', '/replies/test-alert'),
  sendNow: (leadId) => request('POST', `/send-now${leadId ? `?lead_id=${encodeURIComponent(leadId)}` : ''}`),
  upcoming: (limit = 8) => request('GET', `/upcoming?limit=${limit}`),
  enrollments: (statuses) =>
    request('GET', `/enrollments${statuses ? `?status=${encodeURIComponent(statuses.join(','))}` : ''}`),
  leads: ({ search = '', view = 'all', limit = 50, offset = 0 } = {}) =>
    request('GET', `/leads?${new URLSearchParams({ search, view, limit, offset })}`),
  removeFromSequence: (leadIds) => request('POST', '/enrollments/remove', { lead_ids: leadIds }),
  devResetLead: (leadId) => request('POST', `/dev/leads/${encodeURIComponent(leadId)}/reset`),
  campaigns: () => request('GET', '/campaigns'),
  campaign: (id) => request('GET', `/campaigns/${encodeURIComponent(id)}`),
  campaignLeads: (id, params) => request('GET', `/campaigns/${encodeURIComponent(id)}/leads?${query(params)}`),
  statsOverview: (days, campaignId) => request('GET', `/stats/overview?${query({ days, campaign_id: campaignId })}`),
  deliverability: (days) => request('GET', `/deliverability${days ? `?days=${days}` : ''}`),
  deliverabilityProblems: (days, kind) => request('GET', `/deliverability/problems?${query({ days, kind })}`),
  deliverabilityLinks: (days) => request('GET', `/deliverability/links?${query({ days })}`),
  deliverabilityAlerts: () => request('GET', '/deliverability/alerts'),
  reviewEmails: (params) => request('GET', `/review/emails?${query(params)}`),
  reviewCheck: (id, body) => request('POST', `/review/emails/${encodeURIComponent(id)}/check`, body),
  reviewRewrite: (id, body) => request('POST', `/review/emails/${encodeURIComponent(id)}/rewrite`, body),
  reviewRelease: (id, body) => request('POST', `/review/emails/${encodeURIComponent(id)}/release`, body),
  reviewHold: (id, reason) => request('POST', `/review/emails/${encodeURIComponent(id)}/hold`, { reason }),
  createCampaign: (c) => request('POST', '/campaigns', c),
  saveCampaign: (id, c) => request('PUT', `/campaigns/${encodeURIComponent(id)}`, c),
  campaignAction: (id, action) => request('POST', `/campaigns/${encodeURIComponent(id)}/${action}`),
  campaignAudience: (id) => request('GET', `/campaigns/${encodeURIComponent(id)}/audience`),
  enrollCampaign: (id, body) => request('POST', `/campaigns/${encodeURIComponent(id)}/enroll`, body),
  previewCampaign: (id) => request('POST', `/campaigns/${encodeURIComponent(id)}/preview`, {}),
  researchCampaign: (id) => request('POST', `/campaigns/${encodeURIComponent(id)}/research`),
  saveInsights: (id, insights) => request('PUT', `/campaigns/${encodeURIComponent(id)}/insights`, insights),
  emailDesign: () => request('GET', '/email-design'),
  saveEmailDesign: (style) => request('PUT', '/email-design', style),
  renderEmail: (body) => request('POST', '/email-design/render', body),
  leadJourney: (leadId) => request('GET', `/leads/${encodeURIComponent(leadId)}/journey`),
  leadEmails: (leadId) => request('GET', `/enrollments/${encodeURIComponent(leadId)}/emails`),
  editEmail: (id, subject, body) => request('PUT', `/emails/${encodeURIComponent(id)}`, { subject, body }),
  retry: (leadId, overrides) =>
    request('POST', `/enrollments/${encodeURIComponent(leadId)}/retry`, overrides || {}),

  // Reply triage (OUT-05)
  triageStats: () => request('GET', '/triage/stats'),
  triageEvents: (category, limit = 200) =>
    request('GET', `/triage/events?limit=${limit}${category ? `&category=${encodeURIComponent(category)}` : ''}`),
  retriage: (eventId, category) =>
    request('POST', `/triage/events/${encodeURIComponent(eventId)}/rerun`, category ? { category } : {}),
  drafts: (status, limit = 50) => request('GET', `/triage/drafts?status=${encodeURIComponent(status)}&limit=${limit}`),
  editDraft: (id, subject, body) => request('PUT', `/triage/drafts/${encodeURIComponent(id)}`, { subject, body }),
  approveDraft: (id) => request('POST', `/triage/drafts/${encodeURIComponent(id)}/approve`),
  rejectDraft: (id) => request('POST', `/triage/drafts/${encodeURIComponent(id)}/reject`),
  markHandled: (eventId) => request('POST', `/triage/events/${encodeURIComponent(eventId)}/handled`),
  redraft: (eventId, category, instructions) =>
    request('POST', `/triage/events/${encodeURIComponent(eventId)}/redraft`, { category: category || null, instructions: instructions || '' }),
  eventTimes: (id) => request('GET', `/triage/events/${encodeURIComponent(id)}/times`),
  bookFromCard: (id, start) => request('POST', `/triage/events/${encodeURIComponent(id)}/book`, { start }),
  setLeadTimezone: (leadId, timezone) => request('PUT', `/leads/${encodeURIComponent(leadId)}/timezone`, { timezone }),
  snippets: () => request('GET', '/triage/snippets'),
  saveSnippets: (snippets) => request('PUT', '/triage/snippets', { snippets }),
  meetings: () => request('GET', '/triage/meetings'),
  meetingOutcome: (id, outcome) => request('POST', `/triage/meetings/${encodeURIComponent(id)}/outcome`, { outcome }),
  syncCalendar: () => request('POST', '/run/calendar-sync'),
  snoozed: () => request('GET', '/triage/snoozed'),
  evaluate: () => request('POST', '/triage/evaluate'),
  evaluation: () => request('GET', '/triage/evaluation'),
  calendarStatus: () => request('GET', '/calendar/status'),
  calendarSlots: (tz) => request('GET', `/calendar/slots?timezone_name=${encodeURIComponent(tz)}`),

  // Email Nurture
  nurtureStatus: () => request('GET', '/nurture/status'),
  nurtureStats: (start, end) => request('GET', `/nurture/stats?${query({ start, end })}`),
  nurtureEnrollments: (params) => request('GET', `/nurture/enrollments?${query(params)}`),
  nurtureLeads: (params) => request('GET', `/nurture/leads?${query(params)}`),
  nurtureEnrollment: (id) => request('GET', `/nurture/enrollments/${encodeURIComponent(id)}`),
  nurtureAction: (id, action, body) =>
    request('POST', `/nurture/enrollments/${encodeURIComponent(id)}/${action}`, body),
  nurtureEligible: () => request('GET', '/nurture/eligible'),
  nurtureEnroll: (body) => request('POST', '/nurture/enroll', body),
  nurtureReview: () => request('GET', '/nurture/review'),
  nurtureEditMessage: (id, edit) => request('PUT', `/nurture/messages/${encodeURIComponent(id)}`, edit),
  nurtureSendNow: (id) => request('POST', `/nurture/messages/${encodeURIComponent(id)}/send-now`),
  nurtureDecide: (id, decision) => request('POST', `/nurture/messages/${encodeURIComponent(id)}/${decision}`),
  nurtureSchedule: (start, end) => request('GET', `/nurture/schedule?${query({ start, end })}`),
  nurtureSendToSales: (id) => request('POST', `/nurture/enrollments/${encodeURIComponent(id)}/send-to-sales`),
  nurtureHandoffs: () => request('GET', '/nurture/handoffs'),
  nurtureBriefs: () => request('GET', '/nurture/content/briefs'),
  nurtureSaveBrief: (brief) => request('PUT', '/nurture/content/briefs', brief),
  nurtureFallbacks: () => request('GET', '/nurture/content/fallbacks'),
  nurtureSaveFallback: (fallback) => request('PUT', '/nurture/content/fallbacks', fallback),
  nurtureResources: () => request('GET', '/nurture/content/resources'),
  nurtureAddResource: (r) => request('POST', '/nurture/content/resources', r),
  nurtureEditResource: (id, r) => request('PUT', `/nurture/content/resources/${encodeURIComponent(id)}`, r),
  nurtureDeleteResource: (id) => request('DELETE', `/nurture/content/resources/${encodeURIComponent(id)}`),
  nurtureAutoTag: () => request('POST', '/nurture/content/resources/auto-tag'),
  nurtureSettings: () => request('GET', '/nurture/settings'),
  nurtureSaveSettings: (changes) => request('PUT', '/nurture/settings', changes),
  nurtureRun: (job) => request('POST', `/nurture/run/${job}`),
}

// Query string from an object, leaving out empty values.
function query(params = {}) {
  const out = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') out.set(k, v)
  return out.toString()
}

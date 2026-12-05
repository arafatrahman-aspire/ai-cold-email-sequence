import { useCallback, useEffect, useState } from 'react'
import { api, setCsrfToken } from './api.js'
import LeadJourney from './components/LeadJourney.jsx'
import Campaigns from './components/Campaigns.jsx'
import Dashboard from './components/Dashboard.jsx'
import Deliverability from './components/Deliverability.jsx'
import Diagnostics from './components/Diagnostics.jsx'
import DraftReview from './components/DraftReview.jsx'
import EmailDesign from './components/EmailDesign.jsx'
import Enroll from './components/Enroll.jsx'
import Settings from './components/Settings.jsx'
import NurtureContent from './components/nurture/NurtureContent.jsx'
import NurtureCalendar from './components/nurture/NurtureCalendar.jsx'
import NurtureDashboard from './components/nurture/NurtureDashboard.jsx'
import NurtureLeads from './components/nurture/NurtureLeads.jsx'
import NurtureReview, { NurtureHandoffs } from './components/nurture/NurtureReview.jsx'
import NurtureSettings from './components/nurture/NurtureSettings.jsx'
import AnswerLibrary from './components/triage/AnswerLibrary.jsx'
import Drafts from './components/triage/Drafts.jsx'
import { FollowUps, Meetings } from './components/triage/Meetings.jsx'
import TriageReplies from './components/triage/TriageReplies.jsx'
import TriageSettings from './components/triage/TriageSettings.jsx'
import { Badge, ConfirmHost, Toaster, UserContext, Views, isAdminUser, toast, useAutoRefresh } from './components/ui.jsx'

// One sidebar, in sections. A page is addressed by the hash: #campaigns,
// #triage/replies, #nurture/leads; an optional last part picks a view inside
// the page (#triage/replies/drafts).
const ICONS = {
  overview: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  campaigns: 'M5 21V4h12l-2 4 2 4H5',
  enroll: 'M16 20a4 4 0 0 0-8 0M12 12a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM21 20a3.5 3.5 0 0 0-3-3.5M3 20a3.5 3.5 0 0 1 3-3.5',
  drafts: 'M6 3h9l4 4v14H6zM14 3v5h5M9 13h6M9 17h4',
  deliverability: 'M4 20V11M10 20V5M16 20v-6M21 20H3',
  inbox: 'M4 13l3-8h10l3 8v6H4zM4 13h5l1 2h4l1-2h5',
  meetings: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
  library: 'M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11M9 8h6',
  dashboard: 'M3 12h4l3-8 4 16 3-8h4',
  leads: 'M15 19a6 6 0 0 0-12 0M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM19 8v6M16 11h6',
  review: 'M4 4h16v16H4zM8 12l3 3 5-6',
  handoffs: 'M21 3L10 14M21 3l-7 18-4-7-7-4z',
  content: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5',
  settings: 'M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M9 10v4M17 16v4',
  design: 'M4 20l4-1 11-11-3-3L5 16l-1 4zM14 6l3 3',
  diagnostics: 'M14.5 5.5a4 4 0 0 0 4.9 4.9L10 19.8 5.2 15l9.3-9.5z',
}

// [route, label, icon, admin only]
const SECTIONS = [
  { title: null, pages: [['overview', 'Overview', 'overview']] },
  { title: 'Outreach', pages: [
    ['campaigns', 'Campaigns', 'campaigns'],
    ['enroll', 'Leads', 'enroll'],
    ['drafts', 'Drafts', 'drafts'],
    ['deliverability', 'Deliverability', 'deliverability'],
  ] },
  { title: 'Replies', pages: [
    ['triage/replies', 'Inbox', 'inbox'],
    ['triage/meetings', 'Meetings', 'meetings'],
    ['triage/library', 'Answer library', 'library'],
  ] },
  { title: 'Email Nurture', pages: [
    ['nurture/dashboard', 'Dashboard', 'dashboard'],
    ['nurture/leads', 'Leads', 'leads'],
    ['nurture/review', 'Review & schedule', 'review'],
    ['nurture/handoffs', 'Hand-offs', 'handoffs'],
    ['nurture/content', 'Content', 'content'],
  ] },
  { title: 'Settings', pages: [
    ['design', 'Email design', 'design'],
    ['settings', 'General', 'settings', 'admin'],
    ['triage/settings', 'Replies', 'inbox', 'admin'],
    ['nurture/settings', 'Email Nurture', 'review', 'admin'],
    ['diagnostics', 'Diagnostics', 'diagnostics', 'admin'],
  ] },
]

// Old addresses (bookmarks, alert emails) -> where that page lives now.
const ALIASES = {
  replies: 'triage/replies',
  triage: 'triage/replies',
  'triage/drafts': 'triage/replies/drafts',
  'triage/follow-ups': 'triage/replies/snoozed',
  'triage/accuracy': 'diagnostics/accuracy',
  nurture: 'nurture/dashboard',
  'nurture/calendar': 'nurture/review/calendar',
  preview: 'diagnostics/preview',
  tools: 'diagnostics/persona',
}

const sectionsFor = (admin) => SECTIONS
  .map((s) => ({ ...s, pages: s.pages.filter(([, , , only]) => admin || only !== 'admin') }))
  .filter((s) => s.pages.length)

function readHash(admin) {
  let hash = decodeURIComponent(window.location.hash.replace(/^#/, ''))
  for (const [old, now] of Object.entries(ALIASES)) {
    if (hash === old || hash.startsWith(`${old}/`)) { hash = now + hash.slice(old.length); break }
  }
  const parts = hash.split('/')
  // One lead's journey: #lead/<uuid>. Not in the menu; reached from any lead.
  if (parts[0] === 'lead' && /^[0-9a-f-]{36}$/i.test(parts[1] || '')) return { page: 'lead', view: parts[1] }
  const pages = sectionsFor(admin).flatMap((s) => s.pages)
  for (const len of [2, 1]) {
    const route = parts.slice(0, len).join('/')
    if (pages.some(([r]) => r === route)) return { page: route, view: parts[len] || '' }
  }
  return { page: 'overview', view: '' }
}

const go = (page, view) => { window.location.hash = view ? `${page}/${view}` : page }

function Icon({ d }) {
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d={d} /></svg>
}

const THEME_KEY = 'outreach.theme'
function readTheme() {
  try {
    return localStorage.getItem(THEME_KEY) || 'system'
  } catch {
    return 'system'
  }
}
const THEMES = [
  ['light', 'Light', 'M12 4V2M12 22v-2M4 12H2M22 12h-2M5.6 5.6 4.2 4.2M19.8 19.8l-1.4-1.4M5.6 18.4l-1.4 1.4M19.8 4.2l-1.4 1.4M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10z'],
  ['dark', 'Dark', 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z'],
  ['system', 'Match my device', 'M4 5h16v11H4zM9 20h6M12 16v4'],
]

function login() {
  const next = window.location.pathname + window.location.search + window.location.hash
  window.location.assign(`/api/auth/start?next=${encodeURIComponent(next)}`)
}

// CMS-linked login, same flow as the landing page: an HttpOnly session cookie
// from the backend (service/app/auth.py); signing out here also signs out of
// CMS, and signing out of CMS ends this session.
export default function App() {
  const [signedOut] = useState(() => new URLSearchParams(window.location.search).has('signedout'))
  const [user, setUser] = useState(null)
  const [csrf, setCsrf] = useState('')
  const [message, setMessage] = useState('Checking your session…')
  const [canLogin, setCanLogin] = useState(false)

  useEffect(() => {
    // Leftover from the old API-key prompt; the browser no longer holds a key.
    try { localStorage.removeItem('outreach.apiKey') } catch { /* ignore */ }
    let alive = true
    async function check(redirect, fresh = false) {
      try {
        const res = await fetch(fresh ? '/api/auth/me?fresh=1' : '/api/auth/me', { credentials: 'same-origin', cache: 'no-store' })
        if (!alive) return
        if (res.ok) {
          const data = await res.json()
          if (!alive) return
          setUser(data.user); setCsrfToken(data.csrfToken); setCsrf(data.csrfToken); setCanLogin(false)
          return
        }
        // A background re-check only acts on a definite sign-out, not an outage.
        if (fresh && res.status !== 401 && res.status !== 403) return
        setUser(null); setCsrfToken(''); setCanLogin(res.status === 401)
        if (res.status === 401 && redirect) { login(); return }
        setMessage(res.status === 403 ? 'Your CMS account does not have access to this console.'
          : res.status === 401 ? 'Sign in through CMS to continue.'
          : 'Cannot verify access right now. Please reload to retry.')
      } catch {
        if (alive && !fresh) { setUser(null); setMessage('Cannot reach the backend. Please reload to retry.') }
      }
    }
    if (signedOut) {
      window.history.replaceState(null, '', '/')
      setMessage('You are signed out.'); setCanLogin(true)
    } else check(true)
    const onExpired = () => { setUser(null); setCsrfToken(''); setCanLogin(true); setMessage('Your session ended. Sign in through CMS to continue.') }
    const onCheck = () => { check(false, true) }
    // Returning to this tab (e.g. after signing out in CMS) re-checks at once.
    const onVisible = () => { if (document.visibilityState === 'visible') check(false, true) }
    window.addEventListener('session-expired', onExpired)
    window.addEventListener('session-check', onCheck)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      window.removeEventListener('session-expired', onExpired)
      window.removeEventListener('session-check', onCheck)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [signedOut])

  useEffect(() => {
    if (!user) return
    // Interaction keeps the session alive (30-minute inactivity limit).
    let last = 0
    const activity = () => {
      if (Date.now() - last < 60_000) return
      last = Date.now()
      fetch('/api/auth/activity', { method: 'POST', headers: { 'X-CSRF-Token': csrf }, credentials: 'same-origin' })
        .then((r) => { if (r.status === 401 || r.status === 403) window.dispatchEvent(new Event('session-check')) })
        .catch(() => {})
    }
    window.addEventListener('pointerdown', activity)
    window.addEventListener('keydown', activity)
    return () => { window.removeEventListener('pointerdown', activity); window.removeEventListener('keydown', activity) }
  }, [user, csrf])

  async function logout() {
    try {
      const res = await fetch('/api/auth/logout', { method: 'POST', headers: { 'X-CSRF-Token': csrf }, credentials: 'same-origin' })
      if (!res.ok) throw new Error()
      // The server returns the CMS logout URL; CMS signs out and sends us back to /?signedout=1.
      const { redirect } = await res.json()
      setCsrfToken('')
      window.location.assign(typeof redirect === 'string' ? redirect : '/?signedout=1')
    } catch {
      toast.error('Sign out failed. Please retry.')
    }
  }

  if (!user) {
    return (
      <main className="auth-gate">
        <div className="card auth-card">
          <h1>Outreach Console</h1>
          <p role="status" className="muted">{message}</p>
          {canLogin && <button className="btn btn-primary" onClick={login}>Sign in through CMS</button>}
        </div>
      </main>
    )
  }
  return <Console user={user} onLogout={logout} />
}

// Campaigns paused for deliverability, and emails waiting for a person.
function DeliverabilityBanner({ alerts }) {
  if (!alerts) return null
  const waiting = (alerts.held || 0) + (alerts.failed || 0)
  if (!alerts.paused?.length && !waiting) return null
  return (
    <div className="alert-strip">
      {alerts.paused?.map((c) => (
        <div key={c.id} className="note note-critical" role="alert">
          <Badge tone="critical">Campaign paused</Badge>
          <span><strong>{c.name}</strong> was paused automatically: {c.reason}. Its unsent emails are held for review.</span>
          <a className="btn btn-sm" href="#drafts/held">Review held emails</a>
        </div>
      ))}
      {!alerts.paused?.length && waiting > 0 && (
        <div className="note note-warning" role="status">
          <Badge tone="warning">Needs review</Badge>
          <span>
            {alerts.held ? `${alerts.held} email${alerts.held === 1 ? ' is' : 's are'} held` : ''}
            {alerts.held && alerts.failed ? ' and ' : ''}
            {alerts.failed ? `${alerts.failed} could not be sent` : ''}. A person needs to check {waiting === 1 ? 'it' : 'them'} before {waiting === 1 ? 'it goes' : 'they go'} out.
          </span>
          <a className="btn btn-sm" href={alerts.held ? '#drafts/held' : '#drafts/failed'}>Open Drafts</a>
        </div>
      )}
    </div>
  )
}

function Console({ user, onLogout }) {
  const admin = isAdminUser(user)
  const [{ page, view }, setRoute] = useState(() => readHash(admin))
  const [theme, setTheme] = useState(readTheme)
  const [health, setHealth] = useState(null)
  const [healthError, setHealthError] = useState(null)
  const [alerts, setAlerts] = useState(null)
  const [navOpen, setNavOpen] = useState(false) // phones: the sidebar as a drawer

  useEffect(() => {
    const onHash = () => setRoute(readHash(admin))
    onHash() // the role can change while signed in (CMS re-checks it)
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [admin])

  useEffect(() => {
    const root = document.documentElement
    if (theme === 'system') delete root.dataset.theme
    else root.dataset.theme = theme
    try { localStorage.setItem(THEME_KEY, theme) } catch { /* ignore */ }
  }, [theme])

  const refreshHealth = useCallback(async () => {
    try {
      setHealth(await api.health())
      setHealthError(null)
    } catch (e) {
      setHealthError(e)
    }
  }, [])
  useEffect(() => { refreshHealth() }, [refreshHealth])
  useAutoRefresh(async () => { try { setAlerts(await api.deliverabilityAlerts()) } catch { /* banner is optional */ } }, [page])
  useEffect(() => { setNavOpen(false) }, [page, view])

  const sections = sectionsFor(admin)
  const current = sections.flatMap((s) => s.pages.map((p) => [...p, s.title])).find(([r]) => r === page)
  const title = page === 'lead' ? 'Lead journey' : current?.[1]
  const crumb = page === 'lead' ? null : current?.[4]
  const waiting = (alerts?.held || 0) + (alerts?.failed || 0)
  const setView = (v) => go(page, v)

  return (
    <UserContext.Provider value={user}>
    <div className={`shell ${navOpen ? 'nav-open' : ''}`}>
      <aside className="sidebar" aria-label="Pages">
        <a className="brand" href="#overview">
          <span className="brand-mark" aria-hidden="true"><i /><i /><i /><i /></span>
          <span>Outreach<span className="brand-sub">Aspire Tech</span></span>
        </a>
        <nav className="side-nav">
          {sections.map((s) => (
            <div key={s.title || 'top'} className="side-section">
              {s.title && <div className="side-title">{s.title}</div>}
              {s.pages.map(([route, label, icon]) => {
                const active = page === route
                return (
                  <a key={route} href={`#${route}`} className={`side-link ${active ? 'is-active' : ''}`}
                    aria-current={active ? 'page' : undefined}>
                    <Icon d={ICONS[icon]} />
                    <span>{label}</span>
                    {route === 'drafts' && waiting > 0 && <span className="side-count" title="Held or failed emails">{waiting}</span>}
                  </a>
                )
              })}
            </div>
          ))}
        </nav>
        <div className="side-foot">
          <div className="user-chip" title={`${user.email} (${user.role})`}>
            <span className="avatar" aria-hidden="true">{(user.email || '?')[0].toUpperCase()}</span>
            <span className="user-chip-text">
              <span className="user-chip-email">{user.email}</span>
              <span className="user-chip-role">{user.role}</span>
            </span>
          </div>
          <button className="btn btn-sm" onClick={onLogout}>Sign out</button>
        </div>
      </aside>
      <div className="scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />

      <div className="main">
        <header className="topbar">
          <button className="icon-btn nav-toggle" onClick={() => setNavOpen(!navOpen)} aria-label="Menu" aria-expanded={navOpen}>
            <Icon d="M4 7h16M4 12h16M4 17h16" />
          </button>
          <nav className="page-title" aria-label="You are here">
            {crumb && <><span className="crumb">{crumb}</span><span className="crumb-sep" aria-hidden="true">/</span></>}
            <span className="crumb-page">{title}</span>
          </nav>
          <div className="topbar-status">
            {healthError ? <Badge tone="critical">Backend offline</Badge>
              : health && health.database !== 'ok' ? <Badge tone="warning">Database unavailable</Badge> : null}
            {health?.dry_run && (
              <span className="badge badge-info" title="DRY_RUN=true: no email actually leaves">Test mode: nothing is sent</span>
            )}
            <div className="theme-switch" role="group" aria-label="Theme">
              {THEMES.map(([id, label, d]) => (
                <button key={id} type="button" aria-pressed={theme === id} title={label} aria-label={label} onClick={() => setTheme(id)}>
                  <Icon d={d} />
                </button>
              ))}
            </div>
          </div>
        </header>

        <main className="content">
          {healthError && (
            <div className="note note-critical" role="alert">
              <Badge tone="critical">Backend offline</Badge>
              <span>{healthError.message}</span>
              <button className="btn btn-sm" onClick={refreshHealth}>Retry</button>
            </div>
          )}
          <DeliverabilityBanner alerts={alerts} />

          {page === 'lead' && <LeadJourney leadId={view} />}
          {page === 'overview' && <Dashboard health={health} onRefreshHealth={refreshHealth} />}
          {page === 'campaigns' && <Campaigns />}
          {page === 'enroll' && <Enroll />}
          {page === 'drafts' && <DraftReview view={view} onView={setView} />}
          {page === 'deliverability' && <Deliverability />}
          {page === 'design' && <EmailDesign />}
          {page === 'settings' && <Settings />}
          {page === 'diagnostics' && <Diagnostics view={view} onView={setView} />}

          {page === 'triage/replies' && (
            <Views value={view || 'replies'} onChange={setView} views={[
              ['replies', 'Replies', <TriageReplies key="r" />],
              ['drafts', 'Answers to approve', <Drafts key="d" />],
              ['snoozed', 'Snoozed ("not now")', <FollowUps key="f" />],
            ]} />
          )}
          {page === 'triage/meetings' && <Meetings />}
          {page === 'triage/library' && <AnswerLibrary />}
          {page === 'triage/settings' && <TriageSettings />}

          {page === 'nurture/dashboard' && <NurtureDashboard />}
          {page === 'nurture/leads' && <NurtureLeads />}
          {page === 'nurture/review' && (
            <Views value={view || 'review'} onChange={setView} views={[
              ['review', 'To review', <NurtureReview key="r" />],
              ['calendar', 'Schedule', <NurtureCalendar key="c" />],
            ]} />
          )}
          {page === 'nurture/handoffs' && <NurtureHandoffs />}
          {page === 'nurture/content' && <NurtureContent />}
          {page === 'nurture/settings' && <NurtureSettings />}
        </main>
      </div>
      <Toaster />
      <ConfirmHost />
    </div>
    </UserContext.Provider>
  )
}

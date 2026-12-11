import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api, setCsrfToken } from './api.js'
import LeadJourney from './components/LeadJourney.jsx'
import Campaigns from './components/Campaigns.jsx'
import Dashboard from './components/Dashboard.jsx'
import Deliverability from './components/Deliverability.jsx'
import Diagnostics from './components/Diagnostics.jsx'
import DraftReview from './components/DraftReview.jsx'
import EmailDesign from './components/EmailDesign.jsx'
import LeadsPage from './components/leads/LeadsPage.jsx'
import Settings from './components/Settings.jsx'
import NurtureContent from './components/nurture/NurtureContent.jsx'
import NurtureCalendar from './components/nurture/NurtureCalendar.jsx'
import NurtureDashboard from './components/nurture/NurtureDashboard.jsx'
import NurtureReview, { NurtureHandoffs } from './components/nurture/NurtureReview.jsx'
import NurtureSettings from './components/nurture/NurtureSettings.jsx'
import AnswerLibrary from './components/triage/AnswerLibrary.jsx'
import Drafts from './components/triage/Drafts.jsx'
import { FollowUps, Meetings } from './components/triage/Meetings.jsx'
import TriageReplies from './components/triage/TriageReplies.jsx'
import TriageSettings from './components/triage/TriageSettings.jsx'
import { Badge, ConfirmHost, Toaster, UserContext, isAdminUser, toast, useAutoRefresh } from './components/ui.jsx'

// Five areas in the sidebar; each area's pages are tabs under its title.
// The hash holds both: #outreach/campaigns, #replies/inbox; an optional third
// part picks a view inside a page (#outreach/drafts/held).
const ICONS = {
  overview: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  leads: 'M16 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM22 19v-1a4 4 0 0 0-3-3.9M16 5.1a3 3 0 0 1 0 5.8',
  outreach: 'M21 3L10 14M21 3l-7 18-4-7-7-4z',
  replies: 'M4 13l3-8h10l3 8v6H4zM4 13h5l1 2h4l1-2h5',
  nurture: 'M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.5-7 10-7 10z',
  settings: 'M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M9 10v4M17 16v4',
  bell: 'M6 16V11a6 6 0 1 1 12 0v5l2 2H4zM10 20a2 2 0 0 0 4 0',
  plus: 'M12 5v14M5 12h14',
  logout: 'M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10',
  mark: 'M4 7l8 5.5L20 7M4 7v10h16V7',
}

// [id, title, icon, tabs: [[id, label, admin only]], admin only]
const AREAS = [
  ['overview', 'Overview', 'overview', []],
  ['leads', 'Leads', 'leads', []],
  ['outreach', 'Cold outreach', 'outreach', [
    ['campaigns', 'Campaigns'], ['drafts', 'Drafts'],
    ['deliverability', 'Deliverability'], ['design', 'Email design'],
  ]],
  ['replies', 'Replies', 'replies', [
    ['inbox', 'Inbox'], ['answers', 'Answers to approve'], ['snoozed', 'Snoozed'],
    ['meetings', 'Meetings'], ['library', 'Answer library'],
  ]],
  ['nurture', 'Email Nurture', 'nurture', [
    ['dashboard', 'Dashboard'], ['review', 'Review'], ['schedule', 'Schedule'],
    ['handoffs', 'Hand-offs'], ['content', 'Content'],
  ]],
  ['settings', 'Settings', 'settings', [
    ['general', 'General'], ['replies', 'Replies'], ['nurture', 'Email Nurture'], ['diagnostics', 'Diagnostics'],
  ], 'admin'],
]

// Old addresses (bookmarks, alert emails) -> where that page lives now.
const ALIASES = {
  campaigns: 'outreach/campaigns', enroll: 'leads', 'outreach/leads': 'leads', 'nurture/leads': 'leads', drafts: 'outreach/drafts',
  deliverability: 'outreach/deliverability', design: 'outreach/design', preview: 'settings/diagnostics/preview',
  tools: 'settings/diagnostics/persona', diagnostics: 'settings/diagnostics',
  'triage/replies/drafts': 'replies/answers', 'triage/replies/snoozed': 'replies/snoozed',
  'triage/replies': 'replies/inbox', 'triage/drafts': 'replies/answers', 'triage/follow-ups': 'replies/snoozed',
  'triage/meetings': 'replies/meetings', 'triage/library': 'replies/library', 'triage/accuracy': 'settings/diagnostics/accuracy',
  'triage/settings': 'settings/replies', triage: 'replies/inbox',
  'nurture/review/calendar': 'nurture/schedule', 'nurture/calendar': 'nurture/schedule', 'nurture/settings': 'settings/nurture',
}

const areasFor = (admin) => AREAS.filter((a) => admin || a[4] !== 'admin')

function readHash(admin) {
  let hash = decodeURIComponent(window.location.hash.replace(/^#/, ''))
  if (hash === 'settings') hash = 'settings/general'
  const keys = Object.keys(ALIASES).sort((x, y) => y.length - x.length)
  for (const old of keys) {
    if (hash === old || hash.startsWith(`${old}/`)) { hash = ALIASES[old] + hash.slice(old.length); break }
  }
  const parts = hash.split('/')
  const [first, second] = parts
  // One lead's journey: #lead/<uuid>. Not in the menu; reached from any lead.
  if (first === 'lead' && /^[0-9a-f-]{36}$/i.test(second || '')) return { area: 'lead', tab: second, view: '' }
  const area = areasFor(admin).find(([id]) => id === first)
  if (!area) return { area: 'overview', tab: '', view: '' }
  const tabs = area[3]
  if (!tabs.length) return { area: area[0], tab: '', view: '' }
  const tab = tabs.find(([id]) => id === second)
  return { area: area[0], tab: tab ? tab[0] : tabs[0][0], view: tab ? parts.slice(2).join('/') : '' }
}

const hrefFor = (area, tab, view) => `#${[area, tab, view].filter(Boolean).join('/')}`

function Icon({ d }) {
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d={d} /></svg>
}

// Underlined tabs; the line slides to the chosen one.
function Tabs({ area, tabs, current }) {
  const ref = useRef(null)
  const [bar, setBar] = useState(null)
  useLayoutEffect(() => {
    const el = ref.current?.querySelector('[aria-current="page"]')
    setBar(el ? { left: el.offsetLeft, width: el.offsetWidth } : null)
  }, [current, tabs.length])
  return (
    <nav className="tabs" ref={ref} aria-label="Pages">
      {tabs.map(([id, label]) => (
        <a key={id} href={hrefFor(area, id)} className="tab" aria-current={current === id ? 'page' : undefined}>{label}</a>
      ))}
      {bar && <span className="tab-bar" style={{ transform: `translateX(${bar.left}px)`, width: bar.width }} aria-hidden="true" />}
    </nav>
  )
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
          <a className="btn btn-sm" href="#outreach/drafts/held">Review held emails</a>
        </div>
      ))}
      {!alerts.paused?.length && waiting > 0 && (
        <div className="note note-info" role="status">
          <span>
            {alerts.held ? `${alerts.held} email${alerts.held === 1 ? ' is' : 's are'} held` : ''}
            {alerts.held && alerts.failed ? ' and ' : ''}
            {alerts.failed ? `${alerts.failed} could not be sent` : ''}. A person needs to check {waiting === 1 ? 'it' : 'them'} before {waiting === 1 ? 'it goes' : 'they go'} out.
          </span>
          <a className="btn btn-sm" href={alerts.held ? '#outreach/drafts/held' : '#outreach/drafts/failed'}>Open Drafts</a>
        </div>
      )}
    </div>
  )
}

function Console({ user, onLogout }) {
  const admin = isAdminUser(user)
  const [route, setRoute] = useState(() => readHash(admin))
  const { area, tab, view } = route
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
  useAutoRefresh(async () => { try { setAlerts(await api.deliverabilityAlerts()) } catch { /* banner is optional */ } }, [area, tab])
  useEffect(() => { setNavOpen(false); window.scrollTo({ top: 0 }) }, [area, tab])

  const areas = areasFor(admin)
  const current = areas.find(([id]) => id === area)
  const waiting = (alerts?.held || 0) + (alerts?.failed || 0) + (alerts?.paused?.length || 0)
  const setView = (v) => { window.location.hash = hrefFor(area, tab, v) }
  const page = `${area}/${tab}`
  const name = (user.name || user.email || '?').split('@')[0]

  return (
    <UserContext.Provider value={user}>
    <div className={`shell ${navOpen ? 'nav-open' : ''}`}>
      <aside className="sidebar" aria-label="Main menu">
        <div className="brand-row">
          <a className="brand" href="#overview">
            <span className="brand-mark" aria-hidden="true"><Icon d={ICONS.mark} /></span>
            <span className="brand-name">Aspire<br />Outreach</span>
          </a>
          <a className="bell" href="#outreach/drafts" title={waiting ? `${waiting} thing${waiting === 1 ? '' : 's'} need a person` : 'Nothing needs you'}
            aria-label={`Notifications: ${waiting}`}>
            <Icon d={ICONS.bell} />
            {waiting > 0 && <span className="bell-count">{waiting > 9 ? '9+' : waiting}</span>}
          </a>
        </div>
        <a className="btn btn-primary btn-block" href="#outreach/campaigns/new"><Icon d={ICONS.plus} /> New campaign</a>
        <nav className="side-nav">
          {areas.map(([id, title, icon, tabs]) => (
            <a key={id} href={hrefFor(id, tabs[0]?.[0])} className={`side-link ${area === id || (area === 'lead' && id === 'leads') ? 'is-active' : ''}`}
              aria-current={area === id ? 'page' : undefined}>
              <Icon d={ICONS[icon]} />
              <span>{title}</span>
            </a>
          ))}
        </nav>
        <div className="side-foot">
          <div className="theme-switch" role="group" aria-label="Theme">
            {THEMES.map(([id, label, d]) => (
              <button key={id} type="button" aria-pressed={theme === id} title={label} aria-label={label} onClick={() => setTheme(id)}>
                <Icon d={d} />
              </button>
            ))}
          </div>
          <div className="user-row">
            <span className="avatar" aria-hidden="true">{name[0].toUpperCase()}</span>
            <span className="user-text" title={user.email}>
              <span className="user-name">{name}</span>
              <span className="user-role">{user.role}</span>
            </span>
            <button className="icon-btn ghost" onClick={onLogout} title="Sign out" aria-label="Sign out"><Icon d={ICONS.logout} /></button>
          </div>
        </div>
      </aside>
      <div className="scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />

      <main className="main">
        <div className="mobile-bar">
          <button className="icon-btn" onClick={() => setNavOpen(!navOpen)} aria-label="Menu" aria-expanded={navOpen}>
            <Icon d="M4 7h16M4 12h16M4 17h16" />
          </button>
          <strong>Aspire Outreach</strong>
        </div>
        <header className="page-header">
          <div className="page-heading">
            <h1>{area === 'lead' ? 'Lead' : current?.[1]}</h1>
            <div className="page-status">
              {healthError ? <Badge tone="critical">Backend offline</Badge>
                : health && health.database !== 'ok' ? <Badge tone="warning">Database unavailable</Badge> : null}
              {health?.dry_run && <span className="badge badge-info" title="DRY_RUN=true: no email actually leaves">Test mode: nothing is sent</span>}
            </div>
          </div>
          {current?.[3].length > 0 && <Tabs area={area} tabs={current[3]} current={tab} />}
        </header>

        <div className="content">
          {healthError && (
            <div className="note note-critical" role="alert">
              <Badge tone="critical">Backend offline</Badge>
              <span>{healthError.message}</span>
              <button className="btn btn-sm" onClick={refreshHealth}>Retry</button>
            </div>
          )}
          <DeliverabilityBanner alerts={alerts} />

          <div className="page" key={area === 'lead' ? tab : page}>
            {area === 'lead' && <LeadJourney leadId={tab} dev={health?.environment === 'dev'} />}
            {area === 'leads' && <LeadsPage dev={health?.environment === 'dev'} />}
            {area === 'overview' && <Dashboard health={health} onRefreshHealth={refreshHealth} />}

            {page === 'outreach/campaigns' && <Campaigns view={view} />}
            {page === 'outreach/drafts' && <DraftReview view={view} onView={setView} />}
            {page === 'outreach/deliverability' && <Deliverability />}
            {page === 'outreach/design' && <EmailDesign />}

            {page === 'replies/inbox' && <TriageReplies />}
            {page === 'replies/answers' && <Drafts />}
            {page === 'replies/snoozed' && <FollowUps />}
            {page === 'replies/meetings' && <Meetings />}
            {page === 'replies/library' && <AnswerLibrary />}

            {page === 'nurture/dashboard' && <NurtureDashboard />}
            {page === 'nurture/review' && <NurtureReview />}
            {page === 'nurture/schedule' && <NurtureCalendar />}
            {page === 'nurture/handoffs' && <NurtureHandoffs />}
            {page === 'nurture/content' && <NurtureContent />}

            {page === 'settings/general' && <Settings />}
            {page === 'settings/replies' && <TriageSettings />}
            {page === 'settings/nurture' && <NurtureSettings />}
            {page === 'settings/diagnostics' && <Diagnostics view={view} onView={setView} />}
          </div>
        </div>
      </main>
      <Toaster />
      <ConfirmHost />
    </div>
    </UserContext.Provider>
  )
}

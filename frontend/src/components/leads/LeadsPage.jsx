// Leads: every lead in one place (cold sequence, Email Nurture, replies,
// meetings), searchable and filterable. A click opens the lead's page.
// Data: GET /lead-directory (0026_lead_directory.sql).
import { useEffect, useMemo, useState } from 'react'
import { api } from '../../api.js'
import {
  ENROLLMENT_BADGE, LEAD_STAGES, LEAD_STAGE_ORDER, NURTURE_PERSONAS, NURTURE_STATUS, PERSONAS,
  CATEGORIES, enrollOutcome, formatNumber, nurtureOutcome, relativeTime, shortDateTime,
} from '../../labels.js'
import { Badge, ErrorNote, Spinner, useAction, useIsAdmin } from '../ui.jsx'
import { journeyHref } from '../LeadJourney.jsx'
import { EnrollById } from '../Enroll.jsx'
import {
  ACTIONS, APPLIES, Avatar, ICON, Icon, STAGE_ICON, StageBadge, TierBadge, fullName, runAction, who,
} from './shared.jsx'

const PAGE = 50
const STORE = 'leads.directory'
const EMPTY = {
  stage: '', tier: '', cold: '', nurture: '', ready: '', source: '', country: '', industry: '',
  persona: '', campaign_id: '', replied: false, attention: false, active_days: '',
}
// Filters shown as chips under the search, with how each value reads.
const FILTER_LABELS = {
  tier: (v) => `Score: ${v}`,
  cold: (v) => `Cold: ${{ not_enrolled: 'not enrolled', in_sequence: 'in sequence', finished: 'finished' }[v]}`,
  nurture: (v) => `Nurture: ${{ not_in: 'not in', in_nurture: 'in nurture', finished: 'finished' }[v]}`,
  ready: (v) => `Can start: ${v === 'cold' ? 'cold sequence' : 'Email Nurture'}`,
  source: (v) => `Source: ${v}`,
  country: (v) => `Country: ${v}`,
  industry: (v) => `Industry: ${v}`,
  persona: (v) => `Persona: ${PERSONAS[v] || v}`,
  campaign_id: (v, opts) => `Campaign: ${opts?.campaigns?.find((c) => c.id === v)?.name || 'one campaign'}`,
  replied: () => 'Replied',
  attention: () => 'Needs a person',
  active_days: (v) => `Active in the last ${v} days`,
}
const SORTS = [['activity', 'Latest activity'], ['newest', 'Newest leads'], ['score', 'Score (Hot first)'], ['name', 'Name']]

function readStored() {
  try {
    const s = JSON.parse(sessionStorage.getItem(STORE) || '{}')
    return { filters: { ...EMPTY, ...(s.filters || {}) }, search: s.search || '', sort: s.sort || 'activity' }
  } catch {
    return { filters: { ...EMPTY }, search: '', sort: 'activity' }
  }
}

// ---------------------------------------------------------------------------
// Stage tiles: the pipeline at a glance; a click filters to that stage.
// ---------------------------------------------------------------------------
function StageBoard({ stages, attention, total, filters, onStage, onAttention }) {
  const all = LEAD_STAGE_ORDER.reduce((n, s) => n + (stages?.[s] || 0), 0)
  return (
    <div className="stage-board" role="group" aria-label="Leads by stage">
      <button type="button" className={`stage-tile tone-ink ${!filters.stage && !filters.attention ? 'is-active' : ''}`}
        onClick={() => { onStage(''); if (filters.attention) onAttention(false) }}>
        <span className="stage-icon"><Icon d={ICON.people} /></span>
        <span className="stage-count">{stages ? formatNumber(all) : '…'}</span>
        <span className="stage-name">All leads</span>
      </button>
      {LEAD_STAGE_ORDER.map((s) => {
        const [, label, meaning, tone] = LEAD_STAGES[s]
        return (
          <button key={s} type="button" title={meaning} aria-pressed={filters.stage === s}
            className={`stage-tile tone-${tone} ${filters.stage === s ? 'is-active' : ''}`}
            onClick={() => onStage(filters.stage === s ? '' : s)}>
            <span className="stage-icon"><Icon d={STAGE_ICON[s]} /></span>
            <span className="stage-count">{stages ? formatNumber(stages[s] || 0) : '…'}</span>
            <span className="stage-name">{label}</span>
          </button>
        )
      })}
      <button type="button" aria-pressed={filters.attention} title="A draft to review, a failed email, a reply that needs a person or an answer to approve"
        className={`stage-tile tone-amber ${filters.attention ? 'is-active' : ''}`} onClick={() => onAttention(!filters.attention)}>
        <span className="stage-icon"><Icon d={ICON.alert} /></span>
        <span className="stage-count">{attention == null ? '…' : formatNumber(attention)}</span>
        <span className="stage-name">Needs a person</span>
      </button>
      {total != null && <span className="sr" role="status">{formatNumber(total)} leads shown</span>}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------
function Select({ label, value, onChange, children }) {
  return (
    <label className="dir-field">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>{children}</select>
    </label>
  )
}

function FilterPanel({ filters, set, options }) {
  return (
    <div className="dir-filters">
      <Select label="Score" value={filters.tier} onChange={(v) => set('tier', v)}>
        <option value="">Any score</option>
        {['Hot', 'Warm', 'Cold'].map((t) => <option key={t} value={t}>{t}{options?.tiers?.[t] != null ? ` (${formatNumber(options.tiers[t])})` : ''}</option>)}
      </Select>
      <Select label="Cold sequence" value={filters.cold} onChange={(v) => set('cold', v)}>
        <option value="">Any</option>
        <option value="not_enrolled">Not enrolled</option>
        <option value="in_sequence">In sequence now</option>
        <option value="finished">Finished or stopped</option>
      </Select>
      <Select label="Email Nurture" value={filters.nurture} onChange={(v) => set('nurture', v)}>
        <option value="">Any</option>
        <option value="not_in">Never in nurture</option>
        <option value="in_nurture">In nurture now</option>
        <option value="finished">Finished, handed off or left</option>
      </Select>
      <Select label="Can start now" value={filters.ready} onChange={(v) => set('ready', v)}>
        <option value="">Any</option>
        <option value="cold">Cold sequence</option>
        <option value="nurture">Email Nurture</option>
      </Select>
      <Select label="Persona" value={filters.persona} onChange={(v) => set('persona', v)}>
        <option value="">Any persona</option>
        {Object.entries(PERSONAS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
      </Select>
      <Select label="Campaign" value={filters.campaign_id} onChange={(v) => set('campaign_id', v)}>
        <option value="">Any campaign</option>
        {(options?.campaigns || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </Select>
      <Select label="Source" value={filters.source} onChange={(v) => set('source', v)}>
        <option value="">Any source</option>
        {(options?.sources || []).map((s) => <option key={s} value={s}>{s}</option>)}
      </Select>
      <Select label="Country" value={filters.country} onChange={(v) => set('country', v)}>
        <option value="">Any country</option>
        {(options?.countries || []).map((s) => <option key={s} value={s}>{s}</option>)}
      </Select>
      <Select label="Industry" value={filters.industry} onChange={(v) => set('industry', v)}>
        <option value="">Any industry</option>
        {(options?.industries || []).map((s) => <option key={s} value={s}>{s}</option>)}
      </Select>
      <Select label="Last activity" value={filters.active_days} onChange={(v) => set('active_days', v)}>
        <option value="">Any time</option>
        <option value="1">Last 24 hours</option>
        <option value="7">Last 7 days</option>
        <option value="30">Last 30 days</option>
        <option value="90">Last 90 days</option>
      </Select>
      <label className="dir-check">
        <input type="checkbox" checked={filters.replied} onChange={(e) => set('replied', e.target.checked)} />
        Replied at least once
      </label>
    </div>
  )
}

// ---------------------------------------------------------------------------
// One row
// ---------------------------------------------------------------------------
function ColdCell({ l }) {
  if (!l.cold) {
    return l.cold_blocked
      ? <span className="muted cell-small" title="Why the cold sequence cannot start">{enrollOutcome(l.cold_blocked)[1]}</span>
      : <span className="muted cell-small">Not enrolled</span>
  }
  const [tone, label] = ENROLLMENT_BADGE[l.cold.status] || ['neutral', l.cold.status]
  return (
    <>
      <Badge tone={tone}>{label}</Badge>
      <div className="muted cell-small">
        {[l.cold.sent ? `${formatNumber(l.cold.sent)} sent` : null, l.cold.next_at ? `next ${shortDateTime(l.cold.next_at)}` : null]
          .filter(Boolean).join(' · ') || ' '}
      </div>
    </>
  )
}

function NurtureCell({ l }) {
  if (!l.nurture) {
    return <span className="muted cell-small">{l.nurture_blocked ? nurtureOutcome(l.nurture_blocked) : 'Can join'}</span>
  }
  const [tone, label] = NURTURE_STATUS[l.nurture.status] || ['neutral', l.nurture.status]
  return (
    <>
      <Badge tone={tone}>{label}</Badge>
      <div className="mini-progress" title={`${l.nurture.step} of 6 nurture emails sent`}>
        <span style={{ width: `${(Math.min(l.nurture.step, 6) / 6) * 100}%` }} />
      </div>
      <div className="muted cell-small">{NURTURE_PERSONAS[l.nurture.persona]} · {l.nurture.step}/6</div>
    </>
  )
}

function Signals({ l }) {
  const cat = CATEGORIES[l.last_category]
  const item = (icon, n, label) => (
    <span className={`signal ${n ? 'is-on' : ''}`} title={`${formatNumber(n)} ${label}`}>
      <Icon d={icon} size={14} />{formatNumber(n)}
    </span>
  )
  return (
    <div className="signals">
      {item(ICON.open, l.opens, 'opens')}
      {item(ICON.click, l.clicks, 'clicks')}
      {item(ICON.reply, l.replies, 'replies')}
      {item(ICON.meeting, l.meetings, 'meetings')}
      {cat && <div className="signal-cat"><Badge tone={cat[0]}>{cat[1]}</Badge></div>}
    </div>
  )
}

function Row({ l, selected, onToggle }) {
  const go = (e) => {
    if (e.target.closest('input, button, a, label')) return
    window.location.hash = journeyHref(l.id)
  }
  return (
    <tr className={`dir-row ${selected ? 'is-selected' : ''}`} onClick={go}>
      <td className="col-check">
        <input type="checkbox" checked={selected} onChange={() => onToggle(l)} aria-label={`Select ${who(l)}`} />
      </td>
      <td>
        <div className="lead-cell">
          <Avatar lead={l} />
          <div className="lead-cell-text">
            <a className="lead-name" href={journeyHref(l.id)}>{fullName(l) || l.email || l.lead_ref}</a>
            <span className="muted cell-small">{l.email || 'No email'}</span>
          </div>
          {l.attention && <span className="attn-dot" title="Something waits for a person" />}
        </div>
      </td>
      <td>
        <div className="cell-strong">{l.company || <span className="muted">No company</span>}</div>
        <div className="muted cell-small">{[l.job_title, l.country].filter(Boolean).join(' · ') || ' '}</div>
      </td>
      <td>
        <div className="stage-cell"><StageBadge stage={l.stage} />{l.tier && <TierBadge tier={l.tier} />}</div>
      </td>
      <td><ColdCell l={l} /></td>
      <td><NurtureCell l={l} /></td>
      <td><Signals l={l} /></td>
      <td className="col-when">
        {l.last_activity
          ? <span title={shortDateTime(l.last_activity)}>{relativeTime(l.last_activity)}</span>
          : <span className="muted cell-small" title={`Added ${shortDateTime(l.created_at)}`}>No activity</span>}
      </td>
    </tr>
  )
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------
export default function LeadsPage({ dev = false }) {
  const admin = useIsAdmin()
  const stored = useMemo(readStored, [])
  const [search, setSearch] = useState(stored.search)
  const [query, setQuery] = useState(stored.search.trim())
  const [filters, setFilters] = useState(stored.filters)
  const [sort, setSort] = useState(stored.sort)
  const [offset, setOffset] = useState(0)
  const [showFilters, setShowFilters] = useState(() => Object.entries(stored.filters).some(([k, v]) => v && !['stage', 'attention'].includes(k)))
  const [data, setData] = useState(null)
  const [options, setOptions] = useState(null)
  const [selected, setSelected] = useState(() => new Map())
  const [notice, setNotice] = useState(null)

  const [{ busy: loading, error }, load] = useAction(async () => {
    const params = { search: query, sort, limit: PAGE, offset }
    for (const [k, v] of Object.entries(filters)) if (v) params[k] = v === true ? 'true' : v
    setData(await api.leadDirectory(params))
  })
  useEffect(() => { api.leadDirectoryOptions().then(setOptions).catch(() => {}) }, [])
  useEffect(() => {
    const t = setTimeout(() => { setQuery(search.trim()); setOffset(0) }, 300)
    return () => clearTimeout(t)
  }, [search])
  useEffect(() => {
    try { sessionStorage.setItem(STORE, JSON.stringify({ filters, search: query, sort })) } catch { /* private mode */ }
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, filters, sort, offset])

  const set = (key, value) => { setFilters((f) => ({ ...f, [key]: value })); setOffset(0) }
  const clearAll = () => { setFilters({ ...EMPTY }); setSearch(''); setOffset(0) }
  const active = Object.entries(filters).filter(([k, v]) => v && FILTER_LABELS[k])

  const [{ busy: acting, error: actError }, act] = useAction(async (key, leads) => {
    const r = await runAction(key, leads)
    if (!r) return
    setNotice(r.problems.length ? { text: r.summary, problems: r.problems } : null)
    setSelected(new Map())
    await load()
  })

  const leads = data?.leads || []
  const picked = [...selected.values()]
  const allPicked = leads.length > 0 && leads.every((l) => selected.has(l.id))
  const toggle = (l) => setSelected((m) => { const n = new Map(m); n.has(l.id) ? n.delete(l.id) : n.set(l.id, l); return n })
  const toggleAll = () => setSelected((m) => {
    const n = new Map(m)
    leads.forEach((l) => (allPicked ? n.delete(l.id) : n.set(l.id, l)))
    return n
  })
  const actionKeys = ['startCold', 'enrollAgain', 'startNurture', 'stopCold', 'stopNurture', ...(dev && admin ? ['reset'] : [])]
  const total = data?.total ?? 0
  const busy = loading || acting

  return (
    <div className="stack leads-page">
      <div className="toolbar">
        <p className="muted lede">
          Every lead in one place: the cold sequence, replies, Email Nurture and meetings. Click a lead to see its whole journey.
        </p>
        <div className="toolbar-actions">
          <button className="btn btn-sm" onClick={load} disabled={busy}>
            {loading ? <Spinner /> : <Icon d={ICON.refresh} size={14} />} Refresh
          </button>
        </div>
      </div>

      {dev && admin && (
        <div className="note note-warning" role="note">
          <Badge tone="warning">Test environment</Badge>
          <span>APP_ENV=dev: select leads and use <strong>Reset (test)</strong> to delete their emails, replies, meetings and nurture, so you can test them again from the start.</span>
        </div>
      )}

      <StageBoard stages={data?.stages} attention={data?.attention} total={data?.total} filters={filters}
        onStage={(s) => set('stage', s)} onAttention={(v) => set('attention', v)} />

      <section className="card dir-card">
        <div className="dir-toolbar">
          <label className="dir-search">
            <Icon d={ICON.search} />
            <input type="search" value={search} onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, email, company, job title, country, industry or lead ID" aria-label="Search leads" />
          </label>
          <button type="button" className={`btn btn-sm ${showFilters ? 'is-on' : ''}`} aria-expanded={showFilters}
            onClick={() => setShowFilters(!showFilters)}>
            <Icon d={ICON.filter} size={14} /> Filters{active.filter(([k]) => k !== 'attention').length ? <span className="count-pill">{active.filter(([k]) => k !== 'attention').length}</span> : null}
          </button>
          <label className="dir-sort">
            <span className="muted">Sort</span>
            <select value={sort} onChange={(e) => { setSort(e.target.value); setOffset(0) }}>
              {SORTS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
        </div>

        {showFilters && <FilterPanel filters={filters} set={set} options={options} />}

        {(active.length > 0 || filters.stage || query) && (
          <div className="active-filters">
            {filters.stage && (
              <button type="button" className="filter-chip" onClick={() => set('stage', '')}>
                Stage: {LEAD_STAGES[filters.stage]?.[1]} <Icon d={ICON.x} size={12} />
              </button>
            )}
            {active.map(([k, v]) => (
              <button key={k} type="button" className="filter-chip" onClick={() => set(k, EMPTY[k])}>
                {FILTER_LABELS[k](v, options)} <Icon d={ICON.x} size={12} />
              </button>
            ))}
            <button type="button" className="link-btn" onClick={clearAll}>Clear all</button>
            <span className="muted cell-small">{formatNumber(total)} match{total === 1 ? '' : 'es'}</span>
          </div>
        )}

        {notice && (
          <div className="note note-warning" role="status">
            <Badge tone="warning">Partly done</Badge>
            <div>
              <div>{notice.text}</div>
              {notice.problems.map(([l, why], i) => <div key={l.id || i} className="muted">{who(l)}: {why}</div>)}
            </div>
            <button className="btn btn-ghost btn-sm" onClick={() => setNotice(null)}>Dismiss</button>
          </div>
        )}
        <ErrorNote error={error} onRetry={load} />
        <ErrorNote error={actError} />

        {picked.length > 0 && (
          <div className="bulk-bar" role="region" aria-label="Selected leads">
            <strong>{formatNumber(picked.length)} selected</strong>
            <div className="bulk-actions">
              {actionKeys.map((key) => {
                const fit = picked.filter(APPLIES[key])
                if (!fit.length) return null
                const danger = key === 'reset' || key.startsWith('stop')
                return (
                  <button key={key} className={`btn btn-sm ${key === 'startCold' || key === 'startNurture' ? 'btn-primary' : ''} ${danger ? 'btn-remove' : ''}`}
                    disabled={busy} onClick={() => act(key, fit)}>
                    {ACTIONS[key].label}{fit.length !== picked.length ? ` (${formatNumber(fit.length)})` : ''}
                  </button>
                )
              })}
              <button className="btn btn-ghost btn-sm" onClick={() => setSelected(new Map())}>Clear</button>
            </div>
          </div>
        )}

        {!data && loading ? (
          <div className="dir-skeleton" aria-label="Loading leads">{Array.from({ length: 6 }, (_, i) => <span key={i} />)}</div>
        ) : leads.length ? (
          <div className="table-wrap">
            <table className="dir-table">
              <thead>
                <tr>
                  <th className="col-check">
                    <input type="checkbox" checked={allPicked} onChange={toggleAll} aria-label="Select every lead on this page" />
                  </th>
                  <th>Lead</th>
                  <th>Company</th>
                  <th>Stage · score</th>
                  <th>Cold sequence</th>
                  <th>Email Nurture</th>
                  <th>Engagement</th>
                  <th>Last activity</th>
                </tr>
              </thead>
              <tbody className={loading ? 'is-loading' : undefined}>
                {leads.map((l) => <Row key={l.id} l={l} selected={selected.has(l.id)} onToggle={toggle} />)}
              </tbody>
            </table>
          </div>
        ) : data ? (
          <div className="empty-state">
            <Icon d={ICON.search} size={28} />
            <strong>No leads match</strong>
            <span className="muted">Try fewer filters or another search.</span>
            {(active.length > 0 || filters.stage || query) && <button className="btn btn-sm" onClick={clearAll}>Clear all filters</button>}
          </div>
        ) : null}

        {total > PAGE && (
          <div className="pager">
            <span className="muted">{formatNumber(offset + 1)}–{formatNumber(Math.min(offset + PAGE, total))} of {formatNumber(total)}</span>
            <button className="btn btn-sm" disabled={busy || offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Previous</button>
            <button className="btn btn-sm" disabled={busy || offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>Next</button>
          </div>
        )}
      </section>

      <EnrollById />
    </div>
  )
}

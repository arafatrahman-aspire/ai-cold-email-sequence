import { useEffect, useState } from 'react'
import { api } from '../api.js'
import { CATEGORIES, ENROLLMENT_BADGE, enrollOutcome, formatNumber, relativeTime, shortDateTime } from '../labels.js'
import { LeadLink } from './LeadJourney.jsx'
import { CheckList, GapsEditor, TagInput, Toggle } from './settingsControls.jsx'
import Performance from './Performance.jsx'
import CampaignInsights, { CompanyNews } from './CampaignInsights.jsx'
import { AutoTextarea, Badge, Card, ErrorNote, Field, Spinner, Views, useAction, confirmDialog, toast } from './ui.jsx'

const STATUS = {
  draft: ['neutral', 'Not started'],
  active: ['good', 'Running'],
  paused: ['warning', 'Paused'],
  ended: ['neutral', 'Ended'],
}
const TIERS = ['Hot', 'Warm', 'Cold']
const KIND_LABELS = {
  blog: 'Blog post', guide: 'Guide', case_study: 'Case study', checklist: 'Checklist',
  report: 'Report', webinar: 'Webinar', roi: 'ROI calculator', link: 'Link',
}
const kindLabel = (k) => KIND_LABELS[k] || k

const blank = () => ({
  name: '',
  audience: { titles: [], industries: [], countries: [], sources: [], tiers: [] },
  playbook: { angle: '', value_points: [], proof: [], offer: '', cta: '', tone: '', banned_claims: [] },
  auto_add: false,
  resources: [],
  library_ids: [],
  step_gaps: null,
})
const blankResource = () => ({ title: '', url: '', kind: 'blog', summary: '' })

// Why a campaign-only resource cannot be saved yet, or null.
function resourceError(r) {
  if (!r.title.trim()) return 'Give it a title.'
  if (!/^https?:\/\/\S+$/.test(r.url.trim())) return 'The link must start with https:// and have no spaces.'
  return null
}

function gapsError(gaps) {
  if (!gaps) return null
  if (!gaps.length) return 'The sequence needs at least one email.'
  if (!gaps.every((g) => Number.isInteger(g) && g >= 0 && g <= 90)) return 'Use whole numbers from 0 to 90.'
  if (gaps.some((g, i) => i > 0 && g <= gaps[i - 1])) return 'Wait at least 1 business day between emails.'
  return null
}

const describeGaps = (gaps) => gaps.map((g, i) => `email ${i + 1} on day ${g}`).join(', ')

// The shared library (Email Nurture -> Content -> Resources), ticked per campaign.
function LibraryPicker({ value, onChange }) {
  const [lib, setLib] = useState(null)
  const [{ error }, load] = useAction(async () => setLib((await api.nurtureResources()).resources || []))
  useEffect(() => { load() }, []) // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <ErrorNote error={error} onRetry={load} />
  if (!lib) return <Spinner label="Loading the shared library…" />
  if (!lib.length) return <p className="muted">The shared library is empty. Add items in Email Nurture → Content → Resources.</p>
  const picked = new Set(value)
  const missing = value.filter((id) => !lib.some((r) => r.id === id))
  return (
    <div className="resource-library">
      {lib.map((r) => (
        <label key={r.id} className={`resource-pick ${picked.has(r.id) ? 'is-on' : ''}`}>
          <input type="checkbox" checked={picked.has(r.id)}
            onChange={(e) => onChange(e.target.checked ? [...value, r.id] : value.filter((v) => v !== r.id))} />
          <span>
            <strong>{r.title}</strong> <span className="muted">· {kindLabel(r.kind)}</span>
            {r.description && <span className="muted resource-summary">{r.description}</span>}
          </span>
        </label>
      ))}
      {missing.length > 0 && (
        <p className="muted">{missing.length} picked item{missing.length === 1 ? ' was' : 's were'} removed from the library and {missing.length === 1 ? 'is' : 'are'} ignored.</p>
      )}
    </div>
  )
}

function ResourcesEditor({ value, onChange, kinds }) {
  const set = (i, patch) => onChange(value.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  return (
    <div className="stack">
      {value.map((r, i) => {
        const err = (r.title || r.url) ? resourceError(r) : null
        return (
          <div key={r.id || i} className="resource-row">
            <div className="resource-fields">
              <Field label="Title"><input value={r.title} maxLength={300} onChange={(e) => set(i, { title: e.target.value })}
                placeholder="e.g. What the Bangladesh Bank ICT guideline asks for" /></Field>
              <Field label="Link"><input value={r.url} maxLength={1000} onChange={(e) => set(i, { url: e.target.value })}
                placeholder="https://…" inputMode="url" /></Field>
              <Field label="Type">
                <select value={r.kind} onChange={(e) => set(i, { kind: e.target.value })}>
                  {kinds.map((k) => <option key={k} value={k}>{kindLabel(k)}</option>)}
                </select>
              </Field>
            </div>
            <Field label="What it says" hint="The facts the AI may use from it. Leave empty if it should only be linked.">
              <AutoTextarea minRows={2} maxLength={1000} value={r.summary} onChange={(e) => set(i, { summary: e.target.value })}
                placeholder="e.g. Three Dhaka banks passed their ICT audit after quarterly phishing tests." />
            </Field>
            {err && <p className="field-error">{err}</p>}
            <div className="form-actions">
              <button type="button" className="btn btn-ghost btn-sm btn-remove" onClick={() => onChange(value.filter((_, j) => j !== i))}>
                Remove
              </button>
            </div>
          </div>
        )
      })}
      <button type="button" className="btn btn-ghost btn-sm add-btn" disabled={value.length >= 20}
        onClick={() => onChange([...value, blankResource()])}>+ Add a resource</button>
    </div>
  )
}

// Lists edited as one item per line.
const toLines = (list) => (list || []).join('\n')
const fromLines = (text) => text.split('\n').map((s) => s.trim()).filter(Boolean)

function Group({ label, hint, children }) {
  return (
    <div className="field" role="group" aria-label={label}>
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </div>
  )
}

const pct = (n, d) => (d ? `${Math.round((n / d) * 100)}%` : '—')

function Editor({ campaign, defaults, onSaved, onCancel }) {
  const [d, setD] = useState(() => (campaign ? {
    name: campaign.name,
    audience: { ...blank().audience, ...campaign.audience },
    playbook: { ...blank().playbook, ...campaign.playbook },
    auto_add: campaign.auto_add,
    resources: (campaign.resources || []).map((r) => ({ ...blankResource(), ...r })),
    library_ids: campaign.library_ids || [],
    step_gaps: campaign.step_gaps?.length ? campaign.step_gaps : null,
  } : blank()))
  const setA = (k, v) => setD((x) => ({ ...x, audience: { ...x.audience, [k]: v } }))
  const setP = (k, v) => setD((x) => ({ ...x, playbook: { ...x.playbook, [k]: v } }))
  const defaultGaps = defaults.step_gaps
  const ownGaps = d.step_gaps !== null
  const resources = d.resources.filter((r) => r.title.trim() || r.url.trim())
  const problem = resources.map(resourceError).find(Boolean) || gapsError(d.step_gaps)
  const [{ busy, error }, save] = useAction(async () => {
    const body = { ...d, resources: resources.map((r) => ({ ...r, title: r.title.trim(), url: r.url.trim(), summary: r.summary.trim() })) }
    const saved = campaign ? await api.saveCampaign(campaign.id, body) : await api.createCampaign(body)
    onSaved(saved)
    return saved
  })
  const p = d.playbook
  return (
    <Card title={campaign ? `Edit “${campaign.name}”` : 'New campaign'}
      subtitle="Who it is for, and what the AI should say. Changes apply to emails written from now on.">
      <div className="campaign-form">
        <Field label="Name"><input value={d.name} maxLength={120} onChange={(e) => setD({ ...d, name: e.target.value })}
          placeholder="e.g. Q4 healthcare phishing push" /></Field>

        <h3>Audience</h3>
        <p className="muted">Leads matching all the filled-in filters (any of the values in each). Leave a filter empty to not filter on it.</p>
        <Group label="Job title contains"><TagInput value={d.audience.titles} onChange={(v) => setA('titles', v)} placeholder="CISO, Head of IT, Enter" /></Group>
        <Group label="Industry contains"><TagInput value={d.audience.industries} onChange={(v) => setA('industries', v)} placeholder="Healthcare, Finance, Enter" /></Group>
        <Group label="Country contains"><TagInput value={d.audience.countries} onChange={(v) => setA('countries', v)} placeholder="United States, Enter" /></Group>
        <Group label="Lead source is"><TagInput value={d.audience.sources} onChange={(v) => setA('sources', v)} placeholder="apollo, webform, Enter" /></Group>
        <Group label="Lead score"><CheckList options={TIERS} value={d.audience.tiers} onChange={(v) => setA('tiers', v)} /></Group>
        <div className="campaign-toggle">
          <Toggle label="Keep adding new matching leads while the campaign runs" checked={d.auto_add} onChange={(v) => setD({ ...d, auto_add: v })} />
          <span>Keep adding new matching leads while the campaign runs (up to 25 every 5 minutes)</span>
        </div>

        <h3>Playbook</h3>
        <p className="muted">The AI follows this on top of its usual rules (no invented facts, short plain emails). Leave anything empty to let it decide.</p>
        <Field label="Angle" hint="The one theme of this campaign.">
          <AutoTextarea minRows={2} maxLength={500} value={p.angle} onChange={(e) => setP('angle', e.target.value)}
            placeholder="e.g. HIPAA audit season: proving staff training without the spreadsheet chase" />
        </Field>
        <Field label="Points worth making" hint="One per line. The AI picks what fits each email.">
          <AutoTextarea minRows={3} value={toLines(p.value_points)} onChange={(e) => setP('value_points', fromLines(e.target.value))} />
        </Field>
        <Field label="Proof the AI may cite" hint="One per line: case studies, numbers you can stand behind. Nothing else is used as proof.">
          <AutoTextarea minRows={2} value={toLines(p.proof)} onChange={(e) => setP('proof', fromLines(e.target.value))} />
        </Field>
        <div className="campaign-row">
          <Field label="Offer"><input value={p.offer} maxLength={300} onChange={(e) => setP('offer', e.target.value)} placeholder="e.g. a free phishing baseline test" /></Field>
          <Field label="Call to action"><input value={p.cta} maxLength={300} onChange={(e) => setP('cta', e.target.value)} placeholder="e.g. a 20-minute call" /></Field>
          <Field label="Tone"><input value={p.tone} maxLength={300} onChange={(e) => setP('tone', e.target.value)} placeholder="e.g. calm, peer-to-peer" /></Field>
        </div>
        <Field label="Never say" hint="One per line. An email containing any of these is rewritten, then held for review.">
          <AutoTextarea minRows={2} value={toLines(p.banned_claims)} onChange={(e) => setP('banned_claims', fromLines(e.target.value))}
            placeholder={'guaranteed compliance\n100% secure'} />
        </Field>

        <h3>Resources</h3>
        <p className="muted">
          Blog posts, guides, case studies and links for this campaign. Cold emails use what they say but never
          include links, so they still land in the Primary inbox. Reply answers may link one when it helps
          (an interested lead, or an objection).
        </p>
        <Group label="From the shared library" hint="The resource library in Email Nurture → Content. Tick what fits this campaign.">
          <LibraryPicker value={d.library_ids} onChange={(v) => setD((x) => ({ ...x, library_ids: v }))} />
        </Group>
        <Group label="This campaign only">
          <ResourcesEditor value={d.resources} kinds={defaults.kinds} onChange={(v) => setD((x) => ({ ...x, resources: v }))} />
        </Group>

        <h3>Send days</h3>
        <div className="campaign-toggle">
          <Toggle label="Use the default send days" checked={!ownGaps}
            onChange={(v) => setD((x) => ({ ...x, step_gaps: v ? null : [...defaultGaps] }))} />
          <span>
            Use the default send days from Settings
            {defaultGaps?.length ? ` (${describeGaps(defaultGaps)})` : ''}
          </span>
        </div>
        {ownGaps && (
          <>
            <p className="muted">Business days after the lead is added, in the lead's own working week. Applies to sequences written from now on; emails already scheduled keep their dates.</p>
            <GapsEditor value={d.step_gaps} onChange={(v) => setD((x) => ({ ...x, step_gaps: v }))} />
          </>
        )}
      </div>
      {problem && <p className="field-error">{problem}</p>}
      <ErrorNote error={error} />
      <div className="form-actions">
        <button className="btn btn-ghost" onClick={onCancel}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !d.name.trim() || !!problem} onClick={() => save()}>
          {busy ? <Spinner /> : null} {campaign ? 'Save changes' : 'Create campaign'}
        </button>
      </div>
    </Card>
  )
}

function Preview({ campaign }) {
  const [{ busy, error, result }, run] = useAction(() => api.previewCampaign(campaign.id))
  return (
    <div className="campaign-preview">
      <button className="btn btn-sm" disabled={busy} onClick={() => run()}>
        {busy ? <Spinner /> : null} {busy ? 'Writing a sample…' : result ? 'Write another sample' : 'Preview a sample sequence'}
      </button>
      <ErrorNote error={error} />
      {result && (
        <div className="stack">
          <p className="muted">
            Sample for {[result.lead.first_name, result.lead.last_name].filter(Boolean).join(' ') || result.lead.email}
            {result.lead.job_title ? ` (${result.lead.job_title})` : ''}. Nothing is saved or sent.
            {result.status !== 'ok' && ' The AI could not meet every rule; a real lead would be held for review.'}
          </p>
          {result.research && <CompanyNews research={result.research} title="Recent news the AI could use" />}
          {result.validation_errors.length > 0 && <p className="field-error">{result.validation_errors.join(' · ')}</p>}
          {result.emails.map((e) => (
            <div key={e.step_number} className="journey-body">
              <strong>Email {e.step_number}: {e.subject}</strong>
              <div className="email-body">{e.body}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function Audience({ campaign, onChanged }) {
  const [data, setData] = useState(null)
  const [picked, setPicked] = useState(() => new Set())
  const [notice, setNotice] = useState(null)
  const [{ busy, error }, load] = useAction(async () => setData(await api.campaignAudience(campaign.id)))
  useEffect(() => { load() }, [campaign.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const [{ busy: adding, error: addError }, add] = useAction(async (all) => {
    const n = all ? data.total : picked.size
    if (!(await confirmDialog(`Add ${n} lead${n === 1 ? '' : 's'} to “${campaign.name}”?\n\nNew leads' emails are written within 5 minutes${campaign.status === 'active' ? ' and sent on schedule.' : ', and wait until you start the campaign.'} Leads already in a sequence join too: their emails already written stay as they are, and their replies use this campaign's material.`))) return null
    const r = await api.enrollCampaign(campaign.id, all ? { all_matching: true } : { lead_ids: [...picked] })
    const refused = r.results.filter((x) => !['enrolled', 'added_to_campaign'].includes(x.outcome))
    setNotice({ added: r.enrolled + (r.joined || 0), refused })
    setPicked(new Set())
    await load()
    onChanged()
    return r
  })
  if (!data) return busy ? <Spinner label="Finding matching leads…" /> : <ErrorNote error={error} onRetry={load} />
  const toggle = (id) => setPicked((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n })
  return (
    <div className="stack">
      {notice && (
        <div className={`note ${notice.refused.length ? 'note-warning' : 'note-good'}`} role="status">
          <Badge tone={notice.refused.length ? 'warning' : 'good'}>Added {notice.added}</Badge>
          <span>
            {notice.refused.length > 0 && `${notice.refused.length} could not join: `}
            {[...new Set(notice.refused.map((x) => enrollOutcome(x.outcome)[1]))].join(', ')}
          </span>
        </div>
      )}
      <ErrorNote error={addError} />
      <div className="reply-actions">
        <span className="muted">{formatNumber(data.total)} matching lead{data.total === 1 ? '' : 's'} not in this campaign yet</span>
        <div className="draft-buttons">
          <button className="btn btn-sm" disabled={adding || !picked.size} onClick={() => add(false)}>Add {picked.size || ''} selected</button>
          <button className="btn btn-primary btn-sm" disabled={adding || !data.total} onClick={() => add(true)}>
            {adding ? <Spinner /> : null} Add all {data.total > 500 ? 'first 500' : formatNumber(data.total)}
          </button>
        </div>
      </div>
      {data.leads.length > 0 && (
        <div className="table-wrap">
          <table className="lead-table">
            <thead><tr><th className="col-check" /><th>Lead</th><th>Role</th><th>Industry · country</th><th>Source · score</th></tr></thead>
            <tbody>
              {data.leads.map((l) => (
                <tr key={l.id} className={picked.has(l.id) ? 'is-selected' : undefined}>
                  <td className="col-check"><input type="checkbox" checked={picked.has(l.id)} onChange={() => toggle(l.id)} aria-label={`Select ${l.email}`} /></td>
                  <td>
                    <strong><LeadLink leadId={l.id}>{[l.first_name, l.last_name].filter(Boolean).join(' ') || l.email}</LeadLink></strong>
                    <div className="muted">{l.email}</div>
                    {l.in_sequence && (
                      <div className="muted">
                        <Badge tone="neutral">In a sequence</Badge>{' '}
                        {l.campaigns?.length ? `in ${l.campaigns.join(', ')}` : 'in General'}
                      </div>
                    )}
                  </td>
                  <td>{l.job_title || <span className="muted">—</span>}<div className="muted">{l.company || ''}</div></td>
                  <td>{[l.industry, l.country].filter(Boolean).join(' · ') || <span className="muted">—</span>}</td>
                  <td>{l.source || '—'}<div className="muted">{l.tier || ''}</div></td>
                </tr>
              ))}
            </tbody>
          </table>
          {data.total > data.leads.length && <p className="muted">Showing the newest {data.leads.length}. “Add all” adds every match (up to 500 at a time).</p>}
        </div>
      )}
    </div>
  )
}

const isId = (v) => /^[0-9a-f-]{36}$/i.test(v || '')
const go = (hash) => { window.location.hash = hash }

function CampaignActions({ c, onChanged }) {
  const [{ busy, error }, act] = useAction(async (action) => {
    const words = {
      start: `Start “${c.name}”? Its leads' emails go out on schedule from now on.`,
      pause: `Pause “${c.name}”? Nothing more is sent until you resume (except to leads also in another running campaign); replies are still handled.`,
      resume: c.paused_reason
        ? `Resume “${c.name}”? It was paused because ${c.paused_reason}. Held emails stay held until someone approves them in Drafts.`
        : `Resume “${c.name}”?`,
      end: `End “${c.name}” for good? Emails not sent yet are cancelled for its leads, unless a lead is also in another open campaign. Sent emails and replies stay.`,
    }[action]
    if (!(await confirmDialog(words))) return null
    const r = await api.campaignAction(c.id, action)
    toast.success({ start: 'Campaign started', pause: 'Campaign paused', resume: 'Campaign resumed', end: 'Campaign ended' }[action])
    onChanged()
    return r
  })
  return (
    <div className="draft-buttons">
      {c.status === 'draft' && <button className="btn btn-primary" disabled={busy} onClick={() => act('start')}>Start campaign</button>}
      {c.status === 'active' && <button className="btn" disabled={busy} onClick={() => act('pause')}>Pause</button>}
      {c.status === 'paused' && <button className="btn btn-primary" disabled={busy} onClick={() => act('resume')}>Resume</button>}
      {c.status !== 'ended' && <button className="btn btn-ghost btn-remove" disabled={busy} onClick={() => act('end')}>End</button>}
      <ErrorNote error={error} />
    </div>
  )
}

function CampaignLeads({ campaign }) {
  const [search, setSearch] = useState('')
  const [offset, setOffset] = useState(0)
  const [data, setData] = useState(null)
  const [{ busy, error }, load] = useAction(async () => setData(await api.campaignLeads(campaign.id, { search: search.trim(), limit: 50, offset })))
  useEffect(() => { load() }, [campaign.id, offset]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="stack">
      <form className="review-search" onSubmit={(e) => { e.preventDefault(); setOffset(0); load() }}>
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name, email or company" />
        <button className="btn" type="submit">Search</button>
      </form>
      <ErrorNote error={error} onRetry={load} />
      {!data ? (busy && <Spinner label="Loading leads…" />) : data.leads.length === 0 ? (
        <div className="empty">No leads in this campaign yet. Use <a href={`#outreach/campaigns/${campaign.id}/add`}>Add leads</a>.</div>
      ) : (
        <div className="table-wrap card table-card">
          <table className="data-table">
            <thead><tr><th>Lead</th><th>Status</th><th className="num">Emails sent</th><th>Last reply</th><th>Next email</th></tr></thead>
            <tbody>
              {data.leads.map((l) => {
                const [tone, label] = ENROLLMENT_BADGE[l.status] || ['neutral', l.status]
                const [ct, cl] = CATEGORIES[l.last_reply_category] || []
                return (
                  <tr key={l.lead_id}>
                    <td><strong><LeadLink leadId={l.lead_id}>{l.name || l.email}</LeadLink></strong>
                      <div className="muted">{[l.email, l.job_title, l.company].filter(Boolean).join(' · ')}</div></td>
                    <td><Badge tone={tone}>{label}</Badge>{l.has_meeting && <span className="tag tag-good">Meeting</span>}</td>
                    <td className="num">{formatNumber(l.emails_sent)}</td>
                    <td>{l.last_reply_at ? <><Badge tone={ct || 'neutral'}>{cl || 'Replied'}</Badge><div className="muted">{relativeTime(l.last_reply_at)}</div></> : <span className="muted">—</span>}</td>
                    <td className="muted">{l.next_due_at ? shortDateTime(l.next_due_at) : '—'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {data.total > 50 && (
            <div className="pager">
              <span className="muted">{offset + 1}–{Math.min(offset + 50, data.total)} of {formatNumber(data.total)}</span>
              <button className="btn btn-sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>Previous</button>
              <button className="btn btn-sm" disabled={offset + 50 >= data.total} onClick={() => setOffset(offset + 50)}>Next</button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

const DETAIL_VIEWS = [['overview', 'Overview'], ['insights', 'AI insights'], ['leads', 'Leads'], ['add', 'Add leads'], ['preview', 'Preview emails']]

function CampaignDetail({ id, sub, defaults }) {
  const [c, setC] = useState(null)
  const [{ busy, error }, load] = useAction(async () => setC(await api.campaign(id)))
  useEffect(() => { load() }, [id]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!c) return busy ? <Spinner label="Loading the campaign…" /> : <ErrorNote error={error} onRetry={load} />
  const [tone, label] = STATUS[c.status] || ['neutral', c.status]
  const view = sub === 'edit' || DETAIL_VIEWS.some(([v]) => v === sub) ? sub : 'overview'
  const open = (v) => go(`#outreach/campaigns/${c.id}/${v}`)
  const ended = c.status === 'ended'
  return (
    <div className="stack">
      <a className="back-link" href="#outreach/campaigns">← All campaigns</a>
      <div className="toolbar">
        <div className="detail-title">
          <h1>{c.name} <Badge tone={tone}>{label}</Badge></h1>
          <p className="muted">{c.playbook?.angle || 'No angle set: the AI uses each persona’s usual angle.'}</p>
          <p className="muted">
            {(() => {
              const n = (c.resources?.length || 0) + (c.library_ids?.length || 0)
              return `${n ? `${n} resource${n === 1 ? '' : 's'}` : 'No resources'} · ${c.step_gaps?.length ? `own send days (${c.step_gaps.join(', ')})` : 'default send days'}${c.auto_add ? ' · keeps adding new matching leads' : ''}`
            })()}
          </p>
        </div>
        <div className="toolbar-actions">
          {!ended && view !== 'edit' && <button className="btn" onClick={() => open('edit')}>Edit campaign</button>}
          {view === 'edit' && <button className="btn" onClick={() => open('overview')}>Back to overview</button>}
          <CampaignActions c={c} onChanged={load} />
        </div>
      </div>
      {c.status === 'paused' && c.paused_reason && (
        <div className="note note-critical" role="status">
          <Badge tone="critical">Paused automatically</Badge>
          <span>{c.paused_reason}. Its unsent emails are held: review them, fix the lead list, then resume.</span>
          <a className="btn btn-sm" href="#outreach/drafts/held">Review held emails</a>
        </div>
      )}
      {view !== 'edit' && <Views value={view} onChange={open} views={DETAIL_VIEWS.filter(([v]) => !ended || v !== 'add').map(([v, l]) => [v, l, null])} />}
      {view === 'overview' && <Performance campaignId={c.id} title="How this campaign is doing" />}
      {view === 'insights' && (
        <>
          <CampaignInsights campaign={c} available={defaults.research} onChanged={setC} />
          {sub === 'insights' && c.insights_status === 'researching' && !c.started_at && (
            <p className="muted">While it runs: <a href={`#outreach/campaigns/${c.id}/add`}>add leads</a> to the campaign.</p>
          )}
        </>
      )}
      {view === 'leads' && <CampaignLeads campaign={c} />}
      {view === 'add' && <Audience campaign={c} onChanged={load} />}
      {view === 'preview' && <Card><Preview campaign={c} /></Card>}
      {view === 'edit' && (ended
        ? <p className="note note-info">An ended campaign can no longer be changed.</p>
        : <Editor campaign={c} defaults={defaults} onCancel={() => open('overview')}
            onSaved={() => { toast.success('Campaign saved'); load(); open('overview') }} />)}
    </div>
  )
}

function CampaignRow({ c, general }) {
  const [tone, label] = general ? ['good', 'Always on'] : STATUS[c.status] || ['neutral', c.status]
  const r = c.results
  const open = () => !general && go(`#outreach/campaigns/${c.id}`)
  return (
    <tr className={general ? '' : 'is-link'} onClick={open} tabIndex={general ? undefined : 0}
      onKeyDown={(e) => { if (e.key === 'Enter') open() }}>
      <td>
        <strong>{general ? 'General' : c.name}</strong>
        <div className="muted cell-clamp">{general ? 'Leads enrolled outside a campaign' : (c.playbook?.angle || 'No angle set')}</div>
        {c.paused_reason && <div className="cell-note is-bad">Paused automatically: {c.paused_reason}</div>}
      </td>
      <td><Badge tone={tone}>{label}</Badge></td>
      <td className="num">{formatNumber(r.leads)}</td>
      <td className="num">{formatNumber(r.emails_sent)}</td>
      <td className="num"><strong>{pct(r.replied, r.leads)}</strong><div className="muted">{formatNumber(r.replied)}</div></td>
      <td className="num">{formatNumber(r.interested)}</td>
      <td className="num">{formatNumber(r.meetings)}</td>
      <td className={`num ${r.bounced ? 'is-bad' : ''}`}>{formatNumber(r.bounced)}</td>
      <td className="num">{!general && <span className="row-open" aria-hidden="true">›</span>}</td>
    </tr>
  )
}

export default function Campaigns({ view = '' }) {
  const [data, setData] = useState(null)
  const [id, sub] = view.split('/')
  const creating = view === 'new'
  const [{ busy, error }, load] = useAction(async () => setData(await api.campaigns()))
  useEffect(() => { load() }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const missing = error?.message?.includes('campaign') && error.message.includes('not found')
  const defaults = { step_gaps: data?.default_step_gaps || [0, 3, 7, 12], kinds: data?.resource_kinds || Object.keys(KIND_LABELS),
    research: data ? data.research_available !== false : true }

  if (isId(id)) return <CampaignDetail id={id} sub={sub} defaults={defaults} />
  if (creating) {
    return (
      <div className="stack">
        <a className="back-link" href="#outreach/campaigns">← All campaigns</a>
        <Editor campaign={null} defaults={defaults} onCancel={() => go('#outreach/campaigns')}
          onSaved={(saved) => { toast.success('Campaign created'); go(saved?.id ? `#outreach/campaigns/${saved.id}/insights` : '#outreach/campaigns') }} />
      </div>
    )
  }

  return (
    <div className="stack">
      <div className="toolbar">
        <div>
          <h1>Campaigns</h1>
          <p className="muted">Each campaign has its own audience, message, resources and send days. Open one to see how it is doing, its leads, or to edit it.</p>
        </div>
        <div className="toolbar-actions">
          <button className="btn" onClick={load} disabled={busy}>{busy ? <Spinner /> : null} Refresh</button>
          {!missing && <a className="btn btn-primary" href="#outreach/campaigns/new">New campaign</a>}
        </div>
      </div>
      {missing ? (
        <div className="note note-warning"><Badge tone="warning">Setup</Badge>
          <span>Run <code>supabase/migrations/0017_campaigns.sql</code> in the Supabase SQL Editor to turn on campaigns.</span></div>
      ) : <ErrorNote error={error} onRetry={load} />}

      {data && (
        <div className="table-wrap card table-card">
          <table className="data-table">
            <thead>
              <tr><th>Campaign</th><th>Status</th><th className="num">Leads</th><th className="num">Sent</th>
                <th className="num">Replied</th><th className="num">Interested</th><th className="num">Meetings</th><th className="num">Bounced</th><th /></tr>
            </thead>
            <tbody>
              {data.campaigns.map((c) => <CampaignRow key={c.id} c={c} />)}
              <CampaignRow c={{ results: data.general.results }} general />
            </tbody>
          </table>
          {data.campaigns.length === 0 && <p className="muted table-empty">No campaigns yet. <a href="#outreach/campaigns/new">Create the first one</a>.</p>}
        </div>
      )}
    </div>
  )
}

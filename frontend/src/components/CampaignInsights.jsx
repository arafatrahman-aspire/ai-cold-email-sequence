import { useEffect, useState } from 'react'
import { api } from '../api.js'
import { relativeTime } from '../labels.js'
import { AutoTextarea, Badge, Card, ErrorNote, Field, Spinner, confirmDialog, toast, useAction } from './ui.jsx'

// What web research found about a campaign's market. Written when the
// campaign is created, editable afterwards; every cold email of the campaign
// gets it as background.
const SECTIONS = [
  ['pain_points', 'Pain points', 'Problems these buyers have that training helps with.'],
  ['buying_triggers', 'What makes them buy now', 'Audits, deadlines, incidents.'],
  ['regulations', 'Regulations', 'What applies to them and what it asks for.'],
  ['objections', 'Likely objections', 'What they may push back with.'],
  ['angles', 'Opening ideas', 'Ways a first email could start.'],
]

const toLines = (list) => (list || []).join('\n')
const fromLines = (text) => text.split('\n').map((s) => s.trim()).filter(Boolean)

function Researching({ name }) {
  return (
    <div className="research-wait" role="status">
      <Spinner />
      <div>
        <strong>Researching “{name}”</strong>
        <p className="muted">
          Searching the web for this market’s pain points, regulations and buying triggers. This takes about a minute;
          you can leave this page.
        </p>
      </div>
    </div>
  )
}

function InsightsEditor({ insights, onCancel, onSave, busy }) {
  const [d, setD] = useState(() => ({
    summary: insights.summary || '',
    ...Object.fromEntries(SECTIONS.map(([k]) => [k, toLines(insights[k])])),
  }))
  const set = (k) => (e) => setD({ ...d, [k]: e.target.value })
  return (
    <form className="stack" onSubmit={(e) => {
      e.preventDefault()
      onSave({ summary: d.summary.trim(), ...Object.fromEntries(SECTIONS.map(([k]) => [k, fromLines(d[k])])) })
    }}>
      <Field label="Summary" hint="Two or three sentences on what this market worries about now.">
        <AutoTextarea value={d.summary} onChange={set('summary')} minRows={3} maxLength={800} />
      </Field>
      <div className="insights-grid">
        {SECTIONS.map(([k, label, hint]) => (
          <Field key={k} label={label} hint={`One per line. ${hint}`}>
            <AutoTextarea value={d[k]} onChange={set(k)} minRows={4} />
          </Field>
        ))}
      </div>
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? <Spinner /> : null} Save insights</button>
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </form>
  )
}

export default function CampaignInsights({ campaign, available, onChanged }) {
  const [c, setC] = useState(campaign)
  const [editing, setEditing] = useState(false)
  useEffect(() => setC(campaign), [campaign])
  const insights = c.insights || {}
  const status = c.insights_status
  const has = SECTIONS.some(([k]) => (insights[k] || []).length) || insights.summary
  const ended = c.status === 'ended'

  // While the research runs, check every few seconds.
  useEffect(() => {
    if (status !== 'researching') return undefined
    const t = setInterval(async () => {
      try {
        const fresh = await api.campaign(c.id)
        if (fresh.insights_status !== 'researching') {
          setC(fresh)
          onChanged?.(fresh)
          if (fresh.insights_status === 'ready') toast.success('Research finished')
        }
      } catch { /* try again on the next tick */ }
    }, 4000)
    return () => clearInterval(t)
  }, [status, c.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const [{ busy: starting, error: startError }, start] = useAction(async () => {
    if (has && !(await confirmDialog('Research again?\n\nThe current insights, and any edits made to them, are replaced by a new web search.', { confirmLabel: 'Research again' }))) return
    setC(await api.researchCampaign(c.id))
  })
  const [{ busy: saving, error: saveError }, save] = useAction(async (body) => {
    const fresh = await api.saveInsights(c.id, body)
    setC(fresh)
    onChanged?.(fresh)
    setEditing(false)
    toast.success('Insights saved')
  })

  const actions = !editing && status !== 'researching' && !ended && (
    <div className="toolbar-actions">
      {has && <button className="btn" onClick={() => setEditing(true)}>Edit</button>}
      <button className="btn" onClick={() => start()} disabled={starting || !available}
        title={available ? undefined : 'Web research needs SERPAPI_API_KEY in .env'}>
        {starting ? <Spinner /> : null} {has ? 'Research again' : 'Research now'}
      </button>
    </div>
  )

  return (
    <Card title="AI insights" actions={actions}
      subtitle="What a web search found about this market. Every cold email of the campaign uses it as background, never as a fact about the lead’s company.">
      <div className="stack">
        <ErrorNote error={startError || saveError} />
        {status === 'researching' && <Researching name={c.name} />}
        {status === 'failed' && (
          <div className="note note-warning" role="status">
            <Badge tone="warning">Research failed</Badge>
            <span>{c.insights_error || 'The web search did not work.'} Try again, or write the insights yourself.</span>
          </div>
        )}
        {!available && !has && status !== 'researching' && (
          <p className="note note-info">Web research needs <code>SERPAPI_API_KEY</code> in <code>.env</code>. You can still write the insights yourself.</p>
        )}
        {editing ? (
          <InsightsEditor insights={insights} busy={saving} onSave={save}
            onCancel={() => setEditing(false)} />
        ) : has ? (
          <>
            {insights.summary && <p className="insights-summary">{insights.summary}</p>}
            <div className="insights-grid">
              {SECTIONS.filter(([k]) => (insights[k] || []).length).map(([k, label]) => (
                <section key={k} className="insights-block">
                  <h3>{label}</h3>
                  <ul>{insights[k].map((item) => <li key={item}>{item}</li>)}</ul>
                </section>
              ))}
            </div>
            {(insights.sources || []).length > 0 && (
              <details className="insights-sources">
                <summary>{insights.sources.length} source{insights.sources.length === 1 ? '' : 's'} read</summary>
                <ul>
                  {insights.sources.map((s) => (
                    <li key={s.url}><a href={s.url} target="_blank" rel="noreferrer noopener">{s.title || s.url}</a></li>
                  ))}
                </ul>
              </details>
            )}
            <p className="muted insights-meta">
              {insights.researched_at && `Researched ${relativeTime(insights.researched_at)}`}
              {insights.edited_at && ` · edited by ${insights.edited_by} ${relativeTime(insights.edited_at)}`}
            </p>
          </>
        ) : status !== 'researching' && (
          <div className="stack">
            <p className="muted">No insights yet.</p>
            {!ended && <div><button className="btn" onClick={() => setEditing(true)}>Write them yourself</button></div>}
          </div>
        )}
      </div>
    </Card>
  )
}

const KIND = { breach: 'Security incident', regulation: 'Regulation', audit: 'Audit', hiring: 'Hiring',
  funding: 'Funding', expansion: 'Growth', other: 'News' }

// Recent news a web search found about the lead's company (or its sector)
// before email 1 was written.
export function CompanyNews({ research, title = 'Recent news found before email 1' }) {
  if (!research) return null
  const signals = research.signals || []
  return (
    <div className="company-news">
      <div className="company-news-head">
        <strong>{title}</strong>
        <span className="muted">
          {research.company ? `${research.company} · ` : ''}
          {research.researched_at ? `searched ${relativeTime(research.researched_at)}` : ''}
          {research.cached ? ' (shared with colleagues)' : ''}
        </span>
      </div>
      {signals.length ? (
        <ul>
          {signals.map((s) => (
            <li key={s.headline}>
              <span className="tag tag-plain">{KIND[s.kind] || s.kind}{s.about === 'sector' ? ' · sector' : ''}</span>
              <span>{s.headline}</span>
              <span className="muted">
                {s.date?.slice(0, 7)} · <a href={s.source_url} target="_blank" rel="noreferrer noopener">{s.source_title}</a>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">Nothing recent that could be checked against a source, so email 1 uses the campaign’s angle only.</p>
      )}
    </div>
  )
}

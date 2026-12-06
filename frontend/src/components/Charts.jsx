import { useState } from 'react'
import { formatNumber } from '../labels.js'

// Small, dependency-free charts in the console's style: one hue per chart
// (--chart-1, validated for both themes), thin marks, hover/focus tooltips,
// and a table view for every chart.

const pct = (n, d) => (d ? `${Math.round((n / d) * 1000) / 10}%` : '—')

// Stages in order (sent -> meeting): one bar per stage, the count at its tip,
// the share of the stage before it in the label.
export function Funnel({ stages }) {
  const max = Math.max(1, ...stages.map((s) => s.value))
  return (
    <ol className="funnel" aria-label="Funnel">
      {stages.map((s, i) => {
        const prev = i ? stages[i - 1].value : null
        const share = prev != null ? pct(s.value, prev) : null
        return (
          <li key={s.label} className="funnel-row" tabIndex={0}
            aria-label={`${s.label}: ${formatNumber(s.value)}${share ? `, ${share} of ${stages[i - 1].label.toLowerCase()}` : ''}`}>
            <span className="funnel-label">
              {s.label}
              {share && <span className="funnel-share">{share} of previous</span>}
            </span>
            <span className="funnel-track">
              <span className="funnel-bar" style={{ width: `${(s.value / max) * 100}%` }} />
              <span className="funnel-value">{formatNumber(s.value)}</span>
            </span>
            {s.hint && <span className="chart-tip" role="tooltip">{s.hint}</span>}
          </li>
        )
      })}
    </ol>
  )
}

const dayLabel = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString([], { day: 'numeric', month: 'short', timeZone: 'UTC' })

// One value per day as columns. Hover or arrow keys show the day; the axis
// gives 0 and the peak.
export function DailyColumns({ rows, valueKey, label, note }) {
  const [active, setActive] = useState(null)
  const [table, setTable] = useState(false)
  const values = rows.map((r) => Number(r[valueKey]) || 0)
  const max = Math.max(1, ...values)
  const total = values.reduce((a, b) => a + b, 0)
  const W = 600
  const H = 140
  const band = W / Math.max(1, rows.length)
  const bar = Math.min(24, Math.max(2, band - 2))
  const y = (v) => H - (v / max) * (H - 8)
  const shown = active != null ? rows[active] : null
  const onKey = (e) => {
    if (!rows.length) return
    if (e.key === 'ArrowRight') setActive((a) => Math.min(rows.length - 1, (a ?? -1) + 1))
    else if (e.key === 'ArrowLeft') setActive((a) => Math.max(0, (a ?? rows.length) - 1))
    else return
    e.preventDefault()
  }
  return (
    <figure className="chart">
      <figcaption className="chart-head">
        <span>
          <strong>{label}</strong>
          <span className="muted"> · {formatNumber(total)} in total{note ? ` · ${note}` : ''}</span>
        </span>
        <button type="button" className="link-btn" onClick={() => setTable(!table)}>{table ? 'Show chart' : 'Show as table'}</button>
      </figcaption>
      {table ? (
        <div className="table-wrap chart-table">
          <table className="data-table">
            <thead><tr><th>Day</th><th className="num">{label}</th></tr></thead>
            <tbody>{rows.map((r) => <tr key={r.day}><td>{dayLabel(r.day)}</td><td className="num">{formatNumber(r[valueKey])}</td></tr>)}</tbody>
          </table>
        </div>
      ) : (
        <div className="chart-plot">
          <span className="chart-y"><span>{formatNumber(max)}</span><span>0</span></span>
          <div className="chart-area">
            <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" tabIndex={0} onKeyDown={onKey}
              onBlur={() => setActive(null)} onMouseLeave={() => setActive(null)}
              aria-label={`${label} per day. Use the arrow keys to read each day.`}>
              <line x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} className="chart-axis" />
              <line x1="0" x2={W} y1="8.5" y2="8.5" className="chart-grid" />
              {rows.map((r, i) => {
                const v = values[i]
                const x = i * band + (band - bar) / 2
                const top = y(v)
                const h = H - top
                const radius = Math.min(4, bar / 2, h)
                return (
                  <g key={r.day} onMouseEnter={() => setActive(i)}>
                    <rect x={i * band} y="0" width={band} height={H} fill="transparent" />
                    {v > 0 && (
                      <path className={`chart-col ${active === i ? 'is-active' : ''}`}
                        d={`M${x},${H} V${top + radius} Q${x},${top} ${x + radius},${top} H${x + bar - radius} Q${x + bar},${top} ${x + bar},${top + radius} V${H} Z`} />
                    )}
                  </g>
                )
              })}
            </svg>
            {shown && (
              <span className="chart-tip is-on" role="status"
                style={{ left: `${((active + 0.5) / rows.length) * 100}%` }}>
                <strong>{formatNumber(values[active])}</strong> {dayLabel(shown.day)}
              </span>
            )}
            <span className="chart-x"><span>{rows[0] && dayLabel(rows[0].day)}</span><span>{rows.length > 1 && dayLabel(rows[rows.length - 1].day)}</span></span>
          </div>
        </div>
      )}
    </figure>
  )
}

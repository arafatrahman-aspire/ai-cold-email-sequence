import { Fragment, useState } from 'react'

// Plain-text email, shown the way a mail app shows it: the new text first, the
// quoted earlier message behind a toggle as its own small card (sender, date,
// body without the "> " marks), clean links instead of tracking URLs, *bold*.

// The new part of an email, without the quoted earlier messages below it
// ("On Mon … wrote:", "> " lines, "-----Original Message-----", Outlook's
// "From: … Sent: …" block). Returns [message, quoted].
export function splitQuoted(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n')
  const at = lines.findIndex((l, i) => {
    const t = l.trim()
    const next = (lines[i + 1] || '').trim()
    return /^>/.test(t)
      || (/^On\b.+/.test(t) && (/wrote:\s*$/.test(t) || /wrote:\s*$/.test(`${t} ${next}`)))
      || /^-{2,}\s*(Original Message|Forwarded message)\s*-{2,}/i.test(t)
      || /^_{8,}$/.test(t)
      || (/^From:\s/.test(t) && /^(Sent|Date):\s/.test(next))
  })
  if (at < 0) return [String(text || '').trim(), '']
  return [lines.slice(0, at).join('\n').trim(), lines.slice(at).join('\n').trim()]
}

const splitAddress = (s) => {
  const m = String(s || '').trim().match(/^"?(.*?)"?\s*<([^>]+)>$/)
  return m ? { name: m[1].trim() || m[2].trim(), email: m[2].trim() } : { name: String(s || '').trim(), email: '' }
}

// A quoted block -> who wrote it, when, and the body without "> " marks.
export function parseQuoted(quoted) {
  let lines = String(quoted || '').split('\n')
  let from = null
  let date = ''
  const first = (lines[0] || '').trim()

  const gmail = (() => {
    if (!/^On\b/.test(first)) return null
    const two = /wrote:\s*$/.test(first) ? 1 : 2
    const head = lines.slice(0, two).map((l) => l.trim()).join(' ').replace(/^On\s+/, '').replace(/\s*wrote:\s*$/, '')
    return { head, used: two }
  })()

  if (gmail) {
    lines = lines.slice(gmail.used)
    // "Mon, Oct 26, 2026 at 12:52 PM Aspire Sales <a@b.com>"
    const m = gmail.head.match(/^(.*?\d{1,2}[:.]\d{2}(?:\s?[AaPp]\.?[Mm]\.?)?)\s*,?\s*(.*)$/)
    if (m && m[2]) { date = m[1]; from = splitAddress(m[2]) } else from = splitAddress(gmail.head)
  } else {
    if (/^-{2,}|^_{8,}$/.test(first)) lines = lines.slice(1)
    // Outlook: From / Sent / To / Cc / Subject, then a blank line.
    let i = 0
    while (i < lines.length && /^(>\s*)?(From|Sent|Date|To|Cc|Subject):\s/i.test(lines[i].trim())) {
      const [, , key, value] = lines[i].trim().match(/^(>\s*)?(\w+):\s*(.*)$/)
      if (/^from$/i.test(key)) from = splitAddress(value.replace(/^\*|\*$/g, ''))
      if (/^(sent|date)$/i.test(key)) date = value
      i += 1
    }
    lines = lines.slice(i)
  }

  // Strip one level of "> " so deeper quotes keep theirs (and fold again).
  if (lines.filter((l) => l.trim()).every((l) => /^\s*>/.test(l))) {
    lines = lines.map((l) => l.replace(/^\s*> ?/, ''))
  }
  return { from, date, body: lines.join('\n').trim() }
}

const isUrl = (s) => /^https?:\/\/\S+$/.test(s)

// "bookings.cloud.microsoft/book/…" instead of a 300-character link.
function shortUrl(raw) {
  try {
    const u = new globalThis.URL(raw)
    const path = (u.pathname + u.search).replace(/\/$/, '')
    const shown = u.hostname.replace(/^www\./, '') + path
    return shown.length > 42 ? `${shown.slice(0, 40)}…` : shown
  } catch {
    return raw.length > 42 ? `${raw.slice(0, 40)}…` : raw
  }
}

// Plain-text mail writes a link as "label <url>" (sometimes the "<url>" on the
// next line). Turn those into one link; a label that is itself an address
// wins over the tracking redirect after it.
function linkLines(text) {
  const out = []
  for (const line of text.split('\n')) {
    const alone = line.trim().match(/^<(https?:\/\/[^>\s]+)>$/)
    const prev = out[out.length - 1]
    if (alone && prev != null && prev.trim() && !/\]\(/.test(prev)) {
      const label = prev.trim()
      out[out.length - 1] = isUrl(label) ? label
        : label.length <= 40 ? `[${label}](${alone[1]})` : `${prev} [link](${alone[1]})`
      continue
    }
    out.push(line.replace(/([^\s<>][^<>\n]*?)\s*<(https?:\/\/[^>\s]+)>/g, (_, label, url) => {
      const l = label.trim()
      if (isUrl(l)) return l
      return l.length <= 40 ? `[${l}](${url})` : `${l} [link](${url})`
    }))
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n')
}

function Inline({ text }) {
  // [label](url), bare URLs and *bold*, everything else as text (React escapes it).
  const re = /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s<>"')\]]+)|\*([^*\n\s][^*\n]*?)\*/g
  const out = []
  let last = 0
  for (const m of text.matchAll(re)) {
    let end = m.index + m[0].length
    if (m.index > last) out.push(text.slice(last, m.index))
    if (m[1]) {
      out.push(<a key={m.index} href={m[2]} target="_blank" rel="noreferrer noopener" title={m[2]} className="mail-link">{m[1]}</a>)
    } else if (m[3]) {
      const url = m[3].replace(/[.,;:!?]+$/, '')
      end = m.index + url.length
      out.push(<a key={m.index} href={url} target="_blank" rel="noreferrer noopener" title={url} className="mail-link">{shortUrl(url)}</a>)
    } else {
      out.push(<strong key={m.index}>{m[4]}</strong>)
    }
    last = end
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

// Text as paragraphs, with links and bold.
export function RichText({ text }) {
  const paragraphs = linkLines(String(text || '').trim()).split(/\n\s*\n/)
  return paragraphs.map((p, i) => {
    const lines = p.split('\n')
    if (lines.every((l) => /^\s*[-•*]\s+\S/.test(l))) {
      return (
        <ul key={i} className="mail-list">
          {lines.map((l, j) => <li key={j}><Inline text={l.replace(/^\s*[-•*]\s+/, '')} /></li>)}
        </ul>
      )
    }
    return (
    <p key={i} className="mail-p">
      {p.split('\n').map((line, j) => (
        <Fragment key={j}>{j > 0 && <br />}<Inline text={line} /></Fragment>
      ))}
    </p>
    )
  })
}

// Kept for callers that only want clickable links.
export function Linkified({ text }) {
  return <RichText text={text} />
}

function QuotedMessage({ quoted, depth }) {
  const { from, date, body } = parseQuoted(quoted)
  return (
    <div className="mail-quote">
      {(from || date) && (
        <div className="mail-quote-head">
          {from?.name && <strong title={from.email || undefined}>{from.name}</strong>}
          {date && <span className="muted">{date}</span>}
        </div>
      )}
      <EmailText text={body} depth={depth + 1} empty="" />
    </div>
  )
}

// An email body as a person reads it: the new text, the quoted history behind
// a toggle.
export default function EmailText({ text, empty = '(empty)', depth = 0 }) {
  const [message, quoted] = splitQuoted(text)
  // Nothing new above the quote (a bare forward): show the quote straight away.
  const [open, setOpen] = useState(!message)
  const showQuoted = quoted && depth < 4
  return (
    <div className="mail-text">
      {message ? <div className="mail-body"><RichText text={message} /></div>
        : empty && <div className="mail-body"><span className="muted">{empty}</span></div>}
      {showQuoted && (
        <>
          <button type="button" className="quote-toggle" onClick={() => setOpen(!open)} aria-expanded={open}
            title={open ? 'Hide the earlier message' : 'Show the earlier message quoted in this email'}>
            {open ? 'Hide earlier message' : '•••'}
          </button>
          {open && <QuotedMessage quoted={quoted} depth={depth} />}
        </>
      )}
    </div>
  )
}

import { useState } from 'react'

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
  if (at <= 0) return [String(text || '').trim(), '']
  return [lines.slice(0, at).join('\n').trim(), lines.slice(at).join('\n').trim()]
}

const URL = /\bhttps?:\/\/[^\s<>"')\]]+/g

// "bookings.cloud.microsoft/book/emailnurture…" instead of a 300-character
// tracking link. The full address is on hover and in the link itself.
function shortUrl(raw) {
  try {
    const u = new window.URL(raw)
    const path = (u.pathname + u.search).replace(/\/$/, '')
    const shown = u.hostname.replace(/^www\./, '') + path
    return shown.length > 48 ? `${shown.slice(0, 46)}…` : shown
  } catch {
    return raw.length > 48 ? `${raw.slice(0, 46)}…` : raw
  }
}

// Plain text with clickable, shortened links. React escapes the text; only
// http(s) addresses become links.
export function Linkified({ text }) {
  const out = []
  let last = 0
  for (const m of String(text || '').matchAll(URL)) {
    const url = m[0].replace(/[.,;:!?]+$/, '')
    if (m.index > last) out.push(text.slice(last, m.index))
    out.push(<a key={m.index} href={url} target="_blank" rel="noreferrer noopener" title={url} className="mail-link">{shortUrl(url)}</a>)
    last = m.index + url.length
  }
  if (last < String(text || '').length) out.push(String(text).slice(last))
  return out
}

// An email body as a person reads it: the new text, the quoted history behind
// a toggle.
export default function EmailText({ text, empty = '(empty)' }) {
  const [message, quoted] = splitQuoted(text)
  const [open, setOpen] = useState(false)
  return (
    <div className="mail-text">
      <div className="mail-body">{message ? <Linkified text={message} /> : <span className="muted">{empty}</span>}</div>
      {quoted && (
        <>
          <button type="button" className="quote-toggle" onClick={() => setOpen(!open)} aria-expanded={open}
            title={open ? 'Hide the earlier messages' : 'Show the earlier messages quoted in this email'}>
            {open ? 'Hide quoted text' : '•••'}
          </button>
          {open && <div className="mail-body quoted"><Linkified text={quoted} /></div>}
        </>
      )}
    </div>
  )
}

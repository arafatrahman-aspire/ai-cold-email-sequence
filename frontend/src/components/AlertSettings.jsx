import { useEffect, useState } from 'react'
import { api } from '../api.js'
import { Badge, Card, ErrorNote, Spinner, useAction, toast } from './ui.jsx'

// The one place the alert address (settings reply_alert_email) is edited.
export default function AlertSettings() {
  const [address, setAddress] = useState('')
  const [saved, setSaved] = useState(null)
  const [{ busy: loading }, load] = useAction(async () => {
    const res = await api.settings()
    const value = res.settings?.find((s) => s.key === 'reply_alert_email')?.value || ''
    setAddress(value)
    setSaved(value)
  })
  const [{ busy: saving, error: saveError }, save] = useAction(async () => {
    await api.putSetting('reply_alert_email', address.trim())
    setSaved(address.trim())
    toast.success('Alert address saved')
  })
  const [{ busy: testing, error: testError, result: testResult }, test] = useAction(() => api.testAlert())

  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const dirty = address.trim() !== (saved ?? '')
  return (
    <Card
      title="Alerts"
      subtitle="Where the platform emails you: every new reply (with the prospect's message), campaigns paused for bounces or spam, and Email Nurture problems (unless Email Nurture settings name their own address)."
    >
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <input
          type="email"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder={loading ? 'Loading…' : 'you@company.com (empty = no alerts)'}
          aria-label="Alert email address"
        />
        <button className="btn btn-primary" disabled={saving || !dirty}>
          {saving ? <Spinner /> : null} Save
        </button>
        <button type="button" className="btn" disabled={testing || dirty || !saved} onClick={() => test()}>
          {testing ? <Spinner /> : null} Send test alert
        </button>
      </form>
      <p className="muted alert-status">
        {saved ? (
          <>
            <Badge tone="good">On</Badge>
            <span>
              Alerts go to <strong>{saved}</strong>.
            </span>
          </>
        ) : (
          <>
            <Badge tone="neutral">Off</Badge>
            <span>No alert address set.</span>
          </>
        )}
      </p>
      <ErrorNote error={saveError || testError} />
      {testResult && (
        <div className="note note-good">
          <Badge tone="good">Sent</Badge>
          <span>
            Test alert sent to {testResult.sent_to} from {testResult.from}.
            {testResult.dry_run && ' Dry run is on, so it was not actually delivered.'}
          </span>
        </div>
      )}
    </Card>
  )
}

import Preview from './Preview.jsx'
import { PersonaCheck } from './Tools.jsx'
import Accuracy from './triage/Accuracy.jsx'
import { CalendarCard } from './triage/TriageSettings.jsx'
import { Views } from './ui.jsx'

// Admin checks that send nothing: try the AI on a made-up lead, see how a job
// title is routed, measure reply sorting, and test the calendar.
export default function Diagnostics({ view, onView }) {
  return (
    <div className="stack">
      <div className="toolbar">
        <div>
          <h1>Diagnostics</h1>
          <p className="muted">Checks for admins. Nothing here is saved or sent to leads.</p>
        </div>
      </div>
      <Views value={view || 'preview'} onChange={onView} views={[
        ['preview', 'Sample sequence', <Preview key="p" />],
        ['persona', 'Persona check', <div key="r" className="grid-2"><PersonaCheck /></div>],
        ['accuracy', 'Reply sorting accuracy', <Accuracy key="a" />],
        ['calendar', 'Calendar', <CalendarCard key="c" />],
      ]} />
    </div>
  )
}

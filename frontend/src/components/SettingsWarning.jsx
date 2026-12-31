// Says that a job's settings differ from those of recordings it would
// leave in the results folder as they are. `lines` is
// settingsDifferenceLines() from existingResultsUtils.js. Shown on the
// form and in the existing-results dialog, so the two read the same.
//
// Only a warning: nothing here stops the job or changes a setting.
export default function SettingsWarning({ lines }) {
  if (!lines || lines.length === 0) return null
  return (
    <div role="alert" className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 space-y-1">
      {lines.map(line => (
        <p key={line.setting}>
          <strong className="font-semibold">{line.title}</strong> {line.text}
        </p>
      ))}
    </div>
  )
}

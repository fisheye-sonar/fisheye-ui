import { useEffect, useRef, useState } from 'react'
import {
  choiceOptions,
  describeFinished,
  dialogTitle,
  finishedNote,
  isOverwriteConfirmed,
  NEW_FOLDER,
  OVERWRITE,
  OVERWRITE_WORD,
  overwriteLines,
  SETTINGS_DIFFER_NOTE,
  settingsDifferenceLines,
  showsSettingsWarning,
  unknownCountsLines,
} from './existingResultsUtils'

const PATH_CLASS = 'font-mono text-xs border rounded px-2 py-1.5 break-all'
const SECONDARY_BUTTON =
  'px-3 py-1.5 text-sm rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-white'
// Both steps scroll inside the window, so the buttons are never pushed
// off a short one by a long path or a long list of reasons.
const PANEL_CLASS = 'bg-white rounded-xl shadow-lg w-full p-6 space-y-4 max-h-[90vh] overflow-y-auto'

// Asks what to do about recordings that are already finished in the
// results folder. `found` is readExistingResults() of the server's answer.
// onStart(choice) sends the job again with the choice made.
//
// Overwrite takes a second step: a popup the user must type a word into.
//
// While `submitting`, the job has been sent and cannot be called back, so
// nothing here can be changed or dismissed: closing the dialog then would
// look like cancelling a job that still starts.
export default function ExistingResultsDialog({ found, submitting, onCancel, onStart }) {
  const [choice, setChoice] = useState(found.defaultChoice)
  const [confirmingOverwrite, setConfirmingOverwrite] = useState(false)
  const [typed, setTyped] = useState('')
  // The form behind is out of reach, so the keyboard starts here, and
  // comes back here from the overwrite popup.
  const panel = useRef(null)
  useEffect(() => {
    if (!confirmingOverwrite) panel.current?.focus()
  }, [confirmingOverwrite])

  function start() {
    if (choice === OVERWRITE) {
      setTyped('')
      setConfirmingOverwrite(true)
      return
    }
    onStart(choice)
  }

  if (confirmingOverwrite) {
    const confirmed = isOverwriteConfirmed(typed)
    return (
      <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50 px-4">
        <form
          role="dialog"
          aria-modal="true"
          aria-labelledby="overwrite-title"
          className={`${PANEL_CLASS} max-w-md`}
          onSubmit={event => {
            event.preventDefault()
            if (confirmed && !submitting) onStart(OVERWRITE)
          }}
        >
          <h2 id="overwrite-title" className="text-lg font-semibold text-gray-900">Overwrite existing results?</h2>
          <div className="text-sm text-gray-600 space-y-2">
            <p className={`${PATH_CLASS} bg-gray-50 border-gray-200`}>{found.existingOutputDir}</p>
            {overwriteLines(found).map(line => <p key={line}>{line}</p>)}
          </div>
          <div>
            <label htmlFor="overwrite-confirmation" className="block text-sm font-medium text-gray-700 mb-1">
              Type <span className="font-mono">{OVERWRITE_WORD}</span> to confirm
            </label>
            <input
              id="overwrite-confirmation"
              type="text"
              value={typed}
              onChange={event => setTyped(event.target.value)}
              readOnly={submitting}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              className="w-full text-sm rounded-lg border border-gray-300 px-3 py-1.5 text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-200 focus:border-blue-400"
            />
          </div>
          <div className="flex justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={() => setConfirmingOverwrite(false)}
              disabled={submitting}
              className={SECONDARY_BUTTON}
            >
              Back
            </button>
            <button
              type="submit"
              disabled={!confirmed || submitting}
              className="px-3 py-1.5 text-sm rounded-lg bg-red-600 hover:bg-red-700 disabled:bg-red-300 text-white font-medium transition-colors"
            >
              {submitting ? 'Starting…' : 'Overwrite'}
            </button>
          </div>
        </form>
      </div>
    )
  }

  const differenceLines = settingsDifferenceLines(found.settingsDifferences)
  const countsLines = unknownCountsLines(choice, found)

  return (
    <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50 px-4">
      <div
        ref={panel}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="existing-results-title"
        className={`${PANEL_CLASS} max-w-lg focus:outline-none`}
      >
        <h2 id="existing-results-title" className="text-lg font-semibold text-gray-900">{dialogTitle(found)}</h2>
        <div className="text-sm text-gray-600 space-y-2">
          <p className={`${PATH_CLASS} bg-gray-50 border-gray-200`}>{found.existingOutputDir}</p>
          <p>{describeFinished(found)}</p>
          <p className="text-xs text-gray-500">{finishedNote(found)}</p>
        </div>

        <fieldset className="space-y-2">
          <legend className="sr-only">What to do with the existing results</legend>
          {choiceOptions(found).map(option => (
            <label
              key={option.value}
              className={`flex gap-3 rounded-lg border px-3 py-2 cursor-pointer ${
                choice === option.value ? 'border-blue-400 bg-blue-50' : 'border-gray-200 hover:bg-gray-50'
              }`}
            >
              <input
                type="radio"
                name="existing-results"
                value={option.value}
                checked={choice === option.value}
                onChange={() => setChoice(option.value)}
                disabled={submitting}
                className="mt-1"
              />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-gray-900">{option.label}</span>
                <span className="block text-sm text-gray-600">{option.description}</span>
                {option.value === NEW_FOLDER && found.suggestedOutputDir && (
                  <span className={`block mt-1.5 ${PATH_CLASS} bg-white border-blue-200 text-blue-800`}>
                    {found.suggestedOutputDir}
                  </span>
                )}
              </span>
            </label>
          ))}
        </fieldset>

        {showsSettingsWarning(choice, found.settingsDifferences) && (
          <div role="alert" className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 space-y-1">
            <p>{SETTINGS_DIFFER_NOTE}</p>
            <ul className="list-disc pl-5">
              {differenceLines.map(line => <li key={line}>{line}</li>)}
            </ul>
          </div>
        )}

        {countsLines.length > 0 && (
          <div role="alert" className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 space-y-1">
            {countsLines.map(line => <p key={line}>{line}</p>)}
          </div>
        )}

        <div className="flex justify-end gap-3 pt-2">
          <button type="button" onClick={onCancel} disabled={submitting} className={SECONDARY_BUTTON}>
            Cancel
          </button>
          <button
            type="button"
            onClick={start}
            disabled={submitting}
            className="px-3 py-1.5 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-blue-400 text-white font-medium transition-colors"
          >
            {choice === OVERWRITE ? 'Continue' : submitting ? 'Starting…' : 'Start job'}
          </button>
        </div>
      </div>
    </div>
  )
}

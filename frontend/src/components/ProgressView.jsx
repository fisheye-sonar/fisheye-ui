import { useEffect, useReducer, useRef, useState } from 'react'
import { followJob } from './jobStream'
import {
  applyProgressEvent,
  cancelledMessage,
  deriveFileCounts,
  describeFileFailure,
  formatConfigLines,
  formatLogEntry,
  initialProgressState,
  INTERRUPTED,
  showsResults,
  skippedFilesMessage,
  unknownFolderCountsMessage,
  echotasticKeptMessage,
  recordWaitingMessage,
} from './progressUtils'
import { adviceForErrors } from './errorAdvice'
import ResultsPanel, { ExportFailureList } from './ResultsPanel'
import { MISSING_JOB_MESSAGE } from './resultsUtils'
import UpdateBanner from './UpdateBanner'

export default function ProgressView({ jobId, onBack }) {
  const [progress, dispatch] = useReducer(applyProgressEvent, initialProgressState())
  const [terminalJob, setTerminalJob] = useState(null)
  const [configLines, setConfigLines] = useState([])
  // The job's export_options, for saying what a cancelled job left behind.
  const [exportOptions, setExportOptions] = useState(null)
  // Whether the results panel managed to load the job: null until it has
  // tried, then true or false.
  const [resultsLoaded, setResultsLoaded] = useState(null)
  const [showDetails, setShowDetails] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const logRef = useRef(null)

  // The progress stream, plus the job itself for its settings and its
  // summary of what has happened to each file. See followJob.
  useEffect(
    () =>
      followJob(jobId, {
        onEvent: dispatch,
        onJob: (job, terminal) => {
          if (terminal) setTerminalJob(job)
          setConfigLines(formatConfigLines(job.config))
          setExportOptions(job.config?.export_options ?? null)
        },
      }),
    [jobId]
  )

  const {
    stage, detecting, detectPct, detectFrames,
    filesComplete, filesFailed, filesSkipped, folderFinished, folderUnknownCounts, echotasticKept, recordWaiting, filesTotal, fileFailures, exportFailures, errorType, logEntries,
    completed, cancelled, error,
  } = progress

  const { done, missing, connectionWarning } = progress
  const live = !done && !missing && !connectionWarning
  const showResults = showsResults(progress)
  const [otherJobActive, setOtherJobActive] = useState(false)

  // Same shared-GPU signal as the submit form, excluding this job itself so
  // it only flags when a *different* job is also running - otherwise this
  // job's own RUNNING status would always trip it.
  useEffect(() => {
    if (!live) return
    let cancelled = false
    const checkActive = () => {
      fetch(`/jobs/active?exclude_job_id=${encodeURIComponent(jobId)}`)
        .then(res => (res.ok ? res.json() : null))
        .then(data => { if (!cancelled && data) setOtherJobActive(data.active) })
        .catch(() => {})
    }
    checkActive()
    const interval = setInterval(checkActive, 5000)
    return () => { cancelled = true; clearInterval(interval) }
  }, [jobId, live])

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [logEntries])

  async function handleCancel() {
    setCancelling(true)
    try {
      await fetch(`/jobs/${jobId}`, { method: 'DELETE' })
    } catch {
      // WebSocket done event will report the outcome
    } finally {
      setCancelling(false)
    }
  }

  const { filesAttempted, filesSucceeded, filesNotCompleted } = deriveFileCounts(progress)

  // What to do about any known hardware errors (out of memory, unsupported
  // graphics card...), whether one ended the job or failed individual
  // files. Each piece of advice appears once.
  const advice = adviceForErrors([error, ...fileFailures.map(failure => failure.error)])

  if (missing) {
    return (
      <div className="max-w-xl mx-auto p-8 space-y-4">
        <h1 className="text-2xl font-semibold">Job unavailable</h1>
        <p role="alert">{MISSING_JOB_MESSAGE}</p>
        <button className="rounded-lg bg-blue-600 px-3 py-2 text-white" onClick={onBack}>New job</button>
      </div>
    )
  }

  const queued = live && otherJobActive && stage === 'Connecting'
  let headline = queued ? 'Waiting to start…' : 'Running inference…'
  if (connectionWarning) headline = 'Connection lost'
  else if (cancelled) headline = 'Job cancelled.'
  else if (error) headline = 'Job failed.'
  else if (completed) headline = 'Job complete.'

  return (
    <div className="min-h-screen bg-gray-50 flex items-start justify-center py-12 px-4">
      <div className="w-full max-w-4xl">
        <div className="mb-8 flex items-start justify-between">
          <div>
            <h1 className="text-2xl font-semibold text-gray-900">FishEye</h1>
            <p className="text-gray-500 mt-1">{headline}</p>
          </div>
          <button
            onClick={onBack}
            className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-700 transition-colors mt-1"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
            </svg>
            New job
          </button>
        </div>

        <UpdateBanner />

        <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-6 space-y-5">
          {connectionWarning ? (
            <div role="alert" className="rounded-lg bg-amber-50 p-4 text-amber-900 space-y-2">
              <p>{connectionWarning}</p>
              {filesTotal > 0 && <p>Counts show the last known progress.</p>}
              <button className="rounded-lg bg-blue-600 px-3 py-2 text-white" onClick={() => window.location.reload()}>
                Reload job
              </button>
            </div>
          ) : (
            <div>
              <div className="flex justify-between items-baseline text-sm mb-2">
                <span className="font-medium text-gray-700">{queued ? 'Waiting' : stage}</span>
                <span className="flex items-center gap-2 text-gray-400 tabular-nums">
                  {filesTotal > 1 && (
                    <span>
                      {Math.min(filesAttempted + (live ? 1 : 0), filesTotal)}/{filesTotal} files
                    </span>
                  )}
                  {detecting && detectFrames && (
                    <span>{detectFrames.current}/{detectFrames.total} frames</span>
                  )}
                </span>
              </div>

              {/* Fish + bar container — pt-5 reserves space for the fish above the bar */}
              <div className="relative pt-5">
                {live && (
                  <div
                    className="absolute top-0 pointer-events-none"
                    style={{
                      left: detecting ? `${detectPct}%` : '0%',
                      transform: detecting ? 'translateX(-50%)' : 'translateX(0)',
                      transition: 'left 0.4s ease-out',
                      animation: 'swim 0.9s ease-in-out infinite',
                    }}
                  >
                    <img src="/fisheye_blue_combined.svg" alt="" className="w-8 h-auto" />
                  </div>
                )}
                <div className="w-full bg-gray-100 rounded-full h-2 overflow-hidden">
                  {detecting ? (
                    <div
                      className="bg-blue-500 h-2 rounded-full transition-all duration-300"
                      style={{ width: `${detectPct}%` }}
                    />
                  ) : done ? (
                    <div className={`h-2 w-full rounded-full ${cancelled ? 'bg-gray-300' : error ? 'bg-red-400' : 'bg-blue-600'}`} />
                  ) : (
                    <div className="h-2 w-full rounded-full bg-blue-200 animate-pulse" />
                  )}
                </div>
              </div>
            </div>
          )}

          {filesComplete > 0 && filesTotal === 0 && (
            <p className="text-sm text-gray-500">
              {filesComplete} {filesComplete === 1 ? 'file' : 'files'} processed
            </p>
          )}

          {otherJobActive && live && (
            <p className="text-sm text-amber-700 bg-amber-50 rounded-lg px-3 py-2">
              {queued
                ? "Another job is currently processing on this computer. Yours will start automatically once it's done."
                : 'Another job is currently processing on this computer too. Processing time may increase since they\'re running at the same time.'}
            </p>
          )}

          {error && (
            <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</p>
          )}

          {filesSkipped > 0 && (
            <p className="text-sm text-amber-700 bg-amber-50 rounded-lg px-3 py-2">
              {skippedFilesMessage(filesSkipped)}
            </p>
          )}

          {folderUnknownCounts > 0 && (
            <p className="text-sm text-amber-700 bg-amber-50 rounded-lg px-3 py-2">
              {unknownFolderCountsMessage(folderFinished, folderUnknownCounts)}
            </p>
          )}

          {echotasticKept > 0 && (
            <p className="text-sm text-amber-700 bg-amber-50 rounded-lg px-3 py-2">
              {echotasticKeptMessage(echotasticKept)}
            </p>
          )}

          {recordWaiting && (
            <p className="text-sm text-amber-700 bg-amber-50 rounded-lg px-3 py-2">
              {recordWaitingMessage(done)}
            </p>
          )}

          {cancelled && (
            <p className="text-sm text-gray-500 bg-gray-50 rounded-lg px-3 py-2">
              {cancelledMessage(exportOptions)}
            </p>
          )}

          {(completed || error || connectionWarning) && filesTotal > 0 && (
            <div className="flex gap-3">
              <div className="flex-1 rounded-lg bg-green-50 px-3 py-2">
                <div className="text-lg font-semibold text-green-700 tabular-nums">{filesSucceeded}</div>
                <div className="text-xs text-green-700">successful</div>
              </div>
              <div className="flex-1 rounded-lg bg-gray-50 px-3 py-2">
                <div className="text-lg font-semibold text-gray-500 tabular-nums">{filesFailed}</div>
                <div className="text-xs text-gray-500">not successful</div>
              </div>
              {/* Without this a job stopped after 2 of 6 files reads
                  "2 successful, 0 not successful" and four go unmentioned. */}
              {errorType === INTERRUPTED && (
                <div className="flex-1 rounded-lg bg-amber-50 px-3 py-2">
                  <div className="text-lg font-semibold text-amber-700 tabular-nums">{filesNotCompleted}</div>
                  <div className="text-xs text-amber-700">not completed</div>
                </div>
              )}
            </div>
          )}

          {fileFailures.length > 0 && (
            <div className="rounded-lg bg-red-50 px-3 py-2">
              <p className="text-sm font-medium text-red-700">
                {fileFailures.length === 1
                  ? '1 file could not be processed'
                  : `${fileFailures.length} files could not be processed`}
              </p>
              <ul className="mt-1.5 max-h-40 overflow-y-auto space-y-1 text-xs text-red-700">
                {fileFailures.map((failure, i) => (
                  <li key={i} className="break-words">
                    {/* Named when the engine says which file it was. An
                        older engine names only a file it could not read. */}
                    <span className="font-medium">{failure.file ?? 'A file'}</span>
                    {`: ${describeFileFailure(failure)}`}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {exportFailures.length > 0 && (!showResults || resultsLoaded === false) && (
            <div className="text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2">
              <p>{exportFailures.length === 1 ? '1 output file could not be saved.' : `${exportFailures.length} output files could not be saved.`}</p>
              <ExportFailureList failures={exportFailures} />
            </div>
          )}

          {advice.length > 0 && (
            <div className="rounded-lg border border-blue-100 bg-blue-50 px-3 py-2 text-sm text-blue-900 space-y-1">
              <p className="font-medium">What to try</p>
              {advice.map(text => (
                <p key={text}>{text}</p>
              ))}
            </div>
          )}

          {showResults && <ResultsPanel key={jobId} jobId={jobId} terminalJob={terminalJob} onJobLoad={setResultsLoaded} />}

          {(configLines.length > 0 || logEntries.length > 0) && (
            <div>
              <button
                onClick={() => setShowDetails(v => !v)}
                className="text-xs text-gray-400 hover:text-gray-600 transition-colors"
              >
                {showDetails ? 'Hide log' : 'Show log'}
              </button>
              {showDetails && (
                <div ref={logRef} className="mt-2 max-h-56 overflow-y-auto space-y-1.5 text-xs bg-gray-50 rounded-lg p-3">
                  {configLines.length > 0 && (
                    <div className="pb-1.5 mb-1.5 border-b border-gray-200 space-y-1">
                      {configLines.map((line, i) => (
                        <div key={i} className="text-gray-600">{line}</div>
                      ))}
                    </div>
                  )}
                  {logEntries.map((entry, i) => (
                    <div
                      key={i}
                      className={
                        entry.level === 'warning' ? 'text-amber-600' :
                        entry.level === 'error' ? 'text-red-600' :
                        'text-gray-500'
                      }
                    >
                      {formatLogEntry(entry)}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {!done && (
            <div className="flex justify-end pt-1">
              <button
                onClick={handleCancel}
                disabled={cancelling || !live}
                className="px-3 py-1.5 text-sm rounded-lg border border-gray-300 text-gray-600 hover:bg-gray-50 hover:text-gray-900 disabled:opacity-50 transition-colors"
              >
                {cancelling ? 'Cancelling…' : 'Cancel job'}
              </button>
            </div>
          )}

          {done && (
            <div className="flex justify-end gap-2 pt-1">
              <button
                onClick={onBack}
                className="px-3 py-1.5 text-sm rounded-lg border border-gray-300 text-gray-600 hover:bg-gray-50 hover:text-gray-900 transition-colors"
              >
                Start new job
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
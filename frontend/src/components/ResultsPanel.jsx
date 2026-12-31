import { useEffect, useRef, useState } from 'react'
import {
  buildClips,
  computeTotals,
  describeExportFailureGroup,
  describeSavedExports,
  fetchOutput,
  filterOtherFiles,
  formatBytes,
  groupExportFailures,
  describeChangedOutputs,
  describeCounted,
  describeRecordingExports,
  describeExportOutcome,
  describeRun,
  findSummaryFile,
  interruptedCountsNote,
  labelForFile,
  LAST_SAVED_PROGRESS_NOTE,
  LEGACY_OUTPUTS_NOTE,
  folderUnavailableNote,
  loadFolderResults,
  loadJob,
  loadOutputFiles,
  otherOutputFiles,
  folderRuns,
  keptEchotasticNote,
  otherRunRecordings,
  outputSaveName,
  outputUrl,
  parseCsv,
  sharedExportFailureCause,
  showsFilter,
  showsFolderSection,
  unknownCountsNote,
  zipSaveName,
} from './resultsUtils'
import { INTERRUPTED } from './progressUtils'

// What the ZIP of every file is filed under among the downloads in flight.
// A single file is filed under its name, which is never empty.
const ALL_FILES = ''

const DOWNLOAD_LINK_CLASS =
  'px-3 py-1.5 text-sm rounded-lg border border-gray-300 text-gray-600 hover:bg-gray-50 hover:text-gray-900 transition-colors'

// Hands a fetched file to the browser to save, and returns the temporary
// address it was given under. The caller releases the address later.
function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  return url
}

// A Download control. It stays a real link, so "Save link as" still works,
// but a click is handled by the page (see fetchOutput) so that a failure
// can be shown.
function DownloadLink({ href, busy, onDownload, children }) {
  return (
    <a
      download
      href={href}
      aria-busy={busy || undefined}
      onClick={event => {
        event.preventDefault()
        onDownload()
      }}
      className={DOWNLOAD_LINK_CLASS}
    >
      {busy ? 'Preparing…' : children}
    </a>
  )
}

export function ExportFailureList({ failures }) {
  const groups = groupExportFailures(failures)
  const sharedCause = sharedExportFailureCause(groups)
  return (
    <>
      <ul className="space-y-1.5">
        {groups.map(group => (
          <li key={group.key} className="break-words">
            <p>{describeExportFailureGroup(group)}</p>
            {!sharedCause && group.hint && <p>{group.hint}</p>}
            {!sharedCause && group.error && (
              <p className="text-xs text-red-600">Error: {group.error}</p>
            )}
            {group.details.length > 0 && (
              <details className="text-xs">
                <summary className="cursor-pointer">File errors</summary>
                {group.details.map((detail, i) => <p key={i}>{detail}</p>)}
              </details>
            )}
          </li>
        ))}
      </ul>
      {sharedCause?.hint && <p>{sharedCause.hint}</p>}
      {sharedCause?.error && <p className="text-xs text-red-600">Error: {sharedCause.error}</p>}
    </>
  )
}

// `data` is the file's text once loaded. Until then it is { loading: true },
// or { error: message } if it could not be loaded.
function FilePreview({ filename, data }) {
  if (data.loading) return <p className="text-xs text-gray-400 mt-2 px-1">Loading…</p>
  if (data.error) return <p className="text-xs text-red-500 mt-2 px-1">{data.error}</p>

  if (!filename.endsWith('.csv')) {
    return (
      <pre className="mt-2 overflow-auto max-h-72 border border-gray-200 rounded-lg bg-gray-50 p-3 text-xs text-gray-700 whitespace-pre">
        {data}
      </pre>
    )
  }

  const { headers, rows } = parseCsv(data)
  return (
    <div className="mt-2 overflow-x-auto border border-gray-200 rounded-lg">
      <table className="text-xs w-full">
        <thead className="bg-gray-50">
          <tr>
            {headers.map(h => (
              <th key={h} className="text-left px-2 py-1.5 font-medium text-gray-600 whitespace-nowrap">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="border-t border-gray-100">
              {row.map((cell, j) => (
                <td key={j} className="px-2 py-1.5 text-gray-700 whitespace-nowrap">{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// `showName` adds the file's name under its label, for a row that stands
// under no recording's heading and would otherwise say only "FC file".
function OutputFileRow({ jobId, file, expandedData, onToggleView, downloading, onDownload, showName }) {
  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm text-gray-700">{labelForFile(file.filename, file.type)}</div>
          {showName && <div className="text-xs text-gray-500 break-all">{outputSaveName(file.filename)}</div>}
          <div className="text-xs text-gray-400">{formatBytes(file.size_bytes)}</div>
        </div>
        <div className="flex gap-2 shrink-0">
          <button
            onClick={() => onToggleView(file.filename)}
            className="px-3 py-1.5 text-sm rounded-lg border border-gray-300 text-gray-600 hover:bg-gray-50 hover:text-gray-900 transition-colors"
          >
            {expandedData !== undefined ? 'Hide' : 'View'}
          </button>
          <DownloadLink
            href={outputUrl(jobId, file.filename)}
            busy={downloading.has(file.filename)}
            onDownload={() => onDownload(file)}
          >
            Download
          </DownloadLink>
        </div>
      </div>
      {expandedData !== undefined && <FilePreview filename={file.filename} data={expandedData} />}
    </div>
  )
}

// onJobLoad(ok), if given, is told whether the job itself could be loaded,
// so the caller can keep its own summary on screen when it could not.
export default function ResultsPanel({ jobId, terminalJob, onJobLoad }) {
  // The job (counts, and what could not be saved) and the list of output
  // files load separately, and each is shown as soon as it arrives. The
  // listing reads the results folder, so it is the one that fails or hangs
  // when that folder's drive has gone - which must not take the counts
  // with it. See loadJob and loadOutputFiles.
  const [job, setJob] = useState(null)
  const [jobLoading, setJobLoading] = useState(true)
  const [jobError, setJobError] = useState(null)
  // null while the files are being listed, then { files } or { error }.
  const [listing, setListing] = useState(null)
  const [listingAttempt, setListingAttempt] = useState(0)
  // What else the results folder holds besides this job's recordings:
  // null until loaded, then { folder } or { error }. The job's own counts
  // do not depend on it, so a failure here only adds a note under them.
  const [folderLoad, setFolderLoad] = useState(null)
  const folder = folderLoad?.folder ?? null
  const [expanded, setExpanded] = useState({})
  const [openClips, setOpenClips] = useState(() => new Set())
  const [filter, setFilter] = useState('')
  // Downloads the page is fetching, by file name (ALL_FILES for the ZIP),
  // and the latest one that failed: { title, message } or null.
  const [downloading, setDownloading] = useState(() => new Set())
  const [downloadError, setDownloadError] = useState(null)
  // What the downloads hold until the panel closes: the requests still in
  // flight, and the temporary addresses of the files already handed to the
  // browser. An address is kept, not released after a set time, because the
  // desktop app's Save dialog can stay open for any length of time.
  const downloads = useRef({ inFlight: new Map(), urls: [], closed: false })
  // The View request in flight for each file, so that Hide can stop it.
  const views = useRef(new Map())

  useEffect(() => {
    const state = downloads.current
    const viewing = views.current
    state.closed = false
    return () => {
      state.closed = true
      viewing.forEach(controller => controller.abort())
      viewing.clear()
      state.inFlight.forEach(controller => controller.abort())
      state.inFlight.clear()
      state.urls.forEach(url => URL.revokeObjectURL(url))
      state.urls = []
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const request = terminalJob?.id === jobId ? Promise.resolve({ job: terminalJob }) : loadJob(jobId)
    request.then(({ job: loaded, error }) => {
      if (cancelled) return
      setJob(loaded ?? null)
      setJobError(error ?? null)
      setJobLoading(false)
      // Auto-expand when there's only one clip — collapsing it would just
      // add a click to reach a download that's otherwise front and center.
      const jobResults = loaded?.results ?? []
      if (jobResults.length === 1) {
        setOpenClips(new Set([jobResults[0]['Source.Name']]))
      }
      onJobLoad?.(!error)
    })
    return () => { cancelled = true }
  }, [jobId, terminalJob, onJobLoad])

  useEffect(() => {
    let cancelled = false
    loadOutputFiles(jobId).then(result => {
      if (!cancelled) setListing(result)
    })
    return () => { cancelled = true }
  }, [jobId, listingAttempt])

  useEffect(() => {
    let cancelled = false
    setFolderLoad(null)
    loadFolderResults(jobId).then(result => {
      if (!cancelled) setFolderLoad(result)
    })
    return () => { cancelled = true }
  }, [jobId])

  function retryListing() {
    setListing(null)
    setListingAttempt(attempt => attempt + 1)
  }

  // Lists the files again without clearing the list on screen first, for
  // when a download shows the list to be out of date.
  function refreshListing() {
    setListingAttempt(attempt => attempt + 1)
  }

  async function download(key, url, kind, saveAs, title) {
    const state = downloads.current
    if (state.inFlight.has(key)) return
    const controller = new AbortController()
    state.inFlight.set(key, controller)
    setDownloading(new Set(state.inFlight.keys()))
    setDownloadError(null)
    const result = await fetchOutput(url, kind, fetch, { signal: controller.signal })
    if (state.closed) return
    state.inFlight.delete(key)
    setDownloading(new Set(state.inFlight.keys()))
    if (result.cancelled) return
    if (result.blob) {
      state.urls.push(saveBlob(result.blob, saveAs))
      return
    }
    setDownloadError({ title, message: result.error })
    if (result.stale) refreshListing()
  }

  function downloadFile(file) {
    const name = outputSaveName(file.filename)
    download(file.filename, outputUrl(jobId, file.filename), 'file', name, `${name} was not downloaded`)
  }

  function downloadAll() {
    download(ALL_FILES, zipUrl, 'zip', zipSaveName(jobId), 'The ZIP of this job\'s files was not downloaded')
  }

  const outputFiles = listing?.files ?? []

  function toggleClip(sourceName) {
    setOpenClips(prev => {
      const next = new Set(prev)
      if (next.has(sourceName)) next.delete(sourceName)
      else next.add(sourceName)
      return next
    })
  }

  async function toggleView(filename) {
    if (expanded[filename] !== undefined) {
      // Hidden while its contents were still on the way: stop the request,
      // or its answer would open the preview again.
      views.current.get(filename)?.abort()
      views.current.delete(filename)
      setExpanded(prev => {
        const next = { ...prev }
        delete next[filename]
        return next
      })
      return
    }

    setExpanded(prev => ({ ...prev, [filename]: { loading: true } }))
    const action = 'Could not load this file'
    const controller = new AbortController()
    views.current.set(filename, controller)
    const result = await fetchOutput(outputUrl(jobId, filename), 'file', fetch, { action, signal: controller.signal })
    // Hidden, or hidden and opened again, since this request was made.
    const superseded = () => views.current.get(filename) !== controller
    if (result.cancelled || superseded()) return
    let shown = { error: result.error }
    if (result.blob) {
      try {
        shown = await result.blob.text()
      } catch {
        shown = { error: `${action}: its contents could not be read as text.` }
      }
      // Reading a large file takes a moment, and Hide can land in it.
      if (superseded()) return
    }
    views.current.delete(filename)
    setExpanded(prev => ({ ...prev, [filename]: shown }))
  }

  const summaryFile = findSummaryFile(outputFiles)
  const changedNote = describeChangedOutputs(listing?.changed)
  const results = job?.results ?? []
  const clips = buildClips(results, outputFiles, jobId)
  const otherFiles = otherOutputFiles(outputFiles, summaryFile, clips)
  const filteredOtherFiles = filterOtherFiles(otherFiles, filter)
  // A job that was running when FishEye stopped: it has no counts, and its
  // files are the ones on record when its progress was last saved.
  const interrupted = job?.error_type === INTERRUPTED
  const totals = computeTotals(results)
  const savedExports = describeSavedExports(job?.exports_saved)
  const exportOutcome = describeExportOutcome({ interrupted, savedExports, hasCounts: results.length > 0 })
  const zipUrl = `/jobs/${jobId}/outputs/download-all`
  const fileRowProps = { jobId, onToggleView: toggleView, downloading, onDownload: downloadFile }

  // Totals above always reflect every clip — only the row lists below are
  // narrowed by the filter, so the summary stays trustworthy while searching.
  const filterNeedle = filter.trim().toLowerCase()
  const filteredClips = filterNeedle
    ? clips.filter(clip => clip.sourceName?.toLowerCase().includes(filterNeedle))
    : clips

  const folderRecordings = otherRunRecordings(folder)
  const filteredFolderRecordings = filterNeedle
    ? folderRecordings.filter(recording => recording.name.toLowerCase().includes(filterNeedle))
    : folderRecordings
  const folderNote = unknownCountsNote(folder)
  const folderMissingNote = folderUnavailableNote(folderLoad)
  const keptNote = keptEchotasticNote(folder, true)
  const keptEarlierNote = keptEchotasticNote(folder, false)

  return (
    <div className="space-y-6">
      {jobLoading && <p className="text-sm text-gray-500">Loading results…</p>}

      {jobError && (
        <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{jobError}</p>
      )}

      {!jobLoading && !jobError && (
        <>
          {showsFilter(clips, otherFiles, filter) && (
            <input
              type="text"
              value={filter}
              onChange={e => setFilter(e.target.value)}
              placeholder="Filter results by ARIS or DDF name…"
              className="w-full text-sm rounded-lg border border-gray-300 px-3 py-1.5 text-gray-700 placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-200 focus:border-blue-400"
            />
          )}

          {job?.export_failures?.length > 0 && (
            <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 space-y-1.5">
              <p className="font-medium">{exportOutcome.title}</p>
              <ExportFailureList failures={job.export_failures} />
              {exportOutcome.note && <p>{exportOutcome.note}</p>}
              <p>
                If a file listed above is in the results folder anyway, it may be incomplete.
              </p>
            </div>
          )}

          <div>
            <h2 className="text-sm font-medium text-gray-700 mb-3">Counts</h2>
            {results.length > 0 ? (
              <div className="max-h-96 overflow-y-auto overflow-x-auto border border-gray-200 rounded-lg">
                <table className="text-sm w-full">
                  <thead className="bg-gray-50 sticky top-0">
                    <tr>
                      <th className="text-left px-3 py-2 font-medium text-gray-600">File</th>
                      <th className="text-right px-3 py-2 font-medium text-gray-600">Upstream</th>
                      <th className="text-right px-3 py-2 font-medium text-gray-600">Downstream</th>
                      <th className="text-right px-3 py-2 font-medium text-gray-600">Net</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredClips.map(clip => (
                      <tr key={clip.sourceName} className="border-t border-gray-100">
                        <td className="px-3 py-2 text-gray-700">{clip.sourceName}</td>
                        <td className="px-3 py-2 text-right text-gray-700 tabular-nums">{clip.upstream}</td>
                        <td className="px-3 py-2 text-right text-gray-700 tabular-nums">{clip.downstream}</td>
                        <td className="px-3 py-2 text-right text-gray-700 tabular-nums">{clip.net}</td>
                      </tr>
                    ))}
                    {filteredClips.length === 0 && (
                      <tr>
                        <td colSpan={4} className="px-3 py-2 text-gray-400">No clips match “{filter}”.</td>
                      </tr>
                    )}
                  </tbody>
                  <tfoot>
                    <tr className="border-t border-gray-200 bg-gray-50 font-medium sticky bottom-0">
                      <td className="px-3 py-2 text-gray-700">Total</td>
                      <td className="px-3 py-2 text-right text-gray-700 tabular-nums">{totals.upstream}</td>
                      <td className="px-3 py-2 text-right text-gray-700 tabular-nums">{totals.downstream}</td>
                      <td className="px-3 py-2 text-right text-gray-700 tabular-nums">{totals.net}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            ) : (
              <p className="text-sm text-gray-500">
                {interrupted ? interruptedCountsNote(listing) : 'No count summary is available for this run.'}
              </p>
            )}
          </div>

          {keptNote && (
            <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
              {keptNote}
            </p>
          )}

          {results.length > 0 && folderMissingNote && <p className="text-xs text-gray-500">{folderMissingNote}</p>}

          {showsFolderSection(folder) && (
            <div>
              <h2 className="text-sm font-medium text-gray-700 mb-1">Whole results folder</h2>
              <p className="text-xs text-gray-500 mb-3">
                When this job ended, these recordings in the folder still had the counts of earlier runs.
              </p>
              <div className="max-h-96 overflow-y-auto overflow-x-auto border border-gray-200 rounded-lg">
                <table className="text-sm w-full">
                  <thead className="bg-gray-50 sticky top-0">
                    <tr>
                      <th className="text-left px-3 py-2 font-medium text-gray-600">File</th>
                      <th className="text-right px-3 py-2 font-medium text-gray-600">Upstream</th>
                      <th className="text-right px-3 py-2 font-medium text-gray-600">Downstream</th>
                      <th className="text-right px-3 py-2 font-medium text-gray-600">Net</th>
                      <th className="text-left px-3 py-2 font-medium text-gray-600">Counted</th>
                      <th className="text-left px-3 py-2 font-medium text-gray-600">Files exported</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredFolderRecordings.map(recording => (
                      <tr key={recording.name} className="border-t border-gray-100" title={recording.note || undefined}>
                        <td className="px-3 py-2 text-gray-700">{recording.name}</td>
                        <td className="px-3 py-2 text-right text-gray-700 tabular-nums">{recording.absolute_up ?? '—'}</td>
                        <td className="px-3 py-2 text-right text-gray-700 tabular-nums">{recording.absolute_down ?? '—'}</td>
                        <td className="px-3 py-2 text-right text-gray-700 tabular-nums">{recording.net_count ?? '—'}</td>
                        <td className="px-3 py-2 text-gray-500 whitespace-nowrap">{describeCounted(recording)}</td>
                        <td className="px-3 py-2 text-gray-500">{describeRecordingExports(recording) || '—'}</td>
                      </tr>
                    ))}
                    {filteredFolderRecordings.length === 0 && (
                      <tr>
                        <td colSpan={6} className="px-3 py-2 text-gray-400">No recordings match “{filter}”.</td>
                      </tr>
                    )}
                  </tbody>
                  <tfoot className="sticky bottom-0">
                    <tr className="border-t border-gray-200 bg-gray-50">
                      <td className="px-3 py-2 text-gray-700">This run</td>
                      <td className="px-3 py-2 text-right text-gray-700 tabular-nums">{totals.upstream}</td>
                      <td className="px-3 py-2 text-right text-gray-700 tabular-nums">{totals.downstream}</td>
                      <td className="px-3 py-2 text-right text-gray-700 tabular-nums">{totals.net}</td>
                      <td colSpan={2} className="px-3 py-2 text-gray-500">
                        {results.length === 1 ? '1 recording' : `${results.length.toLocaleString()} recordings`}
                      </td>
                    </tr>
                    <tr className="border-t border-gray-200 bg-gray-50 font-medium">
                      <td className="px-3 py-2 text-gray-700">Folder total</td>
                      <td className="px-3 py-2 text-right text-gray-700 tabular-nums">{folder.folder.absolute_up}</td>
                      <td className="px-3 py-2 text-right text-gray-700 tabular-nums">{folder.folder.absolute_down}</td>
                      <td className="px-3 py-2 text-right text-gray-700 tabular-nums">{folder.folder.net_count}</td>
                      <td colSpan={2} className="px-3 py-2 text-gray-500 font-normal">
                        {folder.folder.recordings.toLocaleString()} recordings
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
              {folderNote && (
                <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mt-3">
                  {folderNote}
                </p>
              )}
              {keptEarlierNote && (
                <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mt-3">
                  {keptEarlierNote}
                </p>
              )}
              <ul className="text-xs text-gray-500 mt-3 space-y-1">
                {folderRuns(folder).map(run => (
                  <li key={run.job_id || 'unknown'}>{describeRun(run)}</li>
                ))}
              </ul>
            </div>
          )}

          <div>
            <div className="flex items-center justify-between mb-1">
              <h2 className="text-sm font-medium text-gray-700">Downloads</h2>
              {outputFiles.length > 1 && (
                <DownloadLink href={zipUrl} busy={downloading.has(ALL_FILES)} onDownload={downloadAll}>
                  Download all
                </DownloadLink>
              )}
            </div>

            {downloadError && (
              <div role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 space-y-1 mb-3">
                <p className="font-medium break-words">{downloadError.title}</p>
                <p>{downloadError.message}</p>
              </div>
            )}
            {interrupted && (
              <p className="text-xs text-gray-500 bg-gray-50 rounded-lg px-3 py-2 mb-3">{LAST_SAVED_PROGRESS_NOTE}</p>
            )}
            {listing === null && <p className="text-xs text-gray-400">Listing files…</p>}

            {listing?.error && (
              <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 space-y-2">
                <p>{listing.error}</p>
                <button
                  type="button"
                  onClick={retryListing}
                  className="px-3 py-1.5 text-sm rounded-lg border border-red-200 bg-white text-red-700 hover:bg-red-100 transition-colors"
                >
                  Try again
                </button>
              </div>
            )}

            {listing?.files && (
              <>
                <p className="text-xs text-gray-400 mb-3">
                  {outputFiles.length > 0
                    ? 'These files are already saved to your output folder — download a copy here only if you need one elsewhere.'
                    : 'This job has no output files to download.'}
                </p>
                {changedNote && (
                  <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3">
                    {changedNote}
                  </p>
                )}
                {listing.legacy && (
                  <p className="text-xs text-gray-500 bg-gray-50 rounded-lg px-3 py-2 mb-3">{LEGACY_OUTPUTS_NOTE}</p>
                )}
                <div className="space-y-3">
                  {summaryFile && (
                    <div className="rounded-lg border border-gray-200 px-3 py-2">
                      <OutputFileRow
                        {...fileRowProps}
                        file={summaryFile}
                        expandedData={expanded[summaryFile.filename]}
                      />
                    </div>
                  )}

                  <div className="max-h-96 overflow-y-auto space-y-3 pr-1">
                    {filteredClips.length === 0 && clips.length > 0 && (
                      <p className="text-xs text-gray-400">No clips match “{filter}”.</p>
                    )}

                    {filteredClips.map(clip => {
                      const isOpen = openClips.has(clip.sourceName)
                      return (
                        <div key={clip.sourceName} className="rounded-lg border border-gray-200 px-3 py-2">
                          <button
                            onClick={() => toggleClip(clip.sourceName)}
                            className="w-full flex items-center justify-between text-sm font-medium text-gray-700"
                          >
                            {clip.sourceName}
                            <svg
                              className={`w-4 h-4 text-gray-400 transition-transform ${isOpen ? 'rotate-180' : ''}`}
                              fill="none" stroke="currentColor" viewBox="0 0 24 24"
                            >
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                            </svg>
                          </button>
                          {isOpen && (
                            <div className="space-y-3 mt-2">
                              {clip.files.map(f => (
                                <OutputFileRow
                                  key={f.filename}
                                  {...fileRowProps}
                                  file={f}
                                  expandedData={expanded[f.filename]}
                                />
                              ))}
                              {clip.files.length === 0 && (
                                <p className="text-xs text-gray-400">No output files found for this clip.</p>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>

                  {/* Whatever has no other place above: the job's settings
                      file, and any output whose clip is not in the counts. */}
                  {otherFiles.length > 0 && (
                    <div className="rounded-lg border border-gray-200 px-3 py-2 space-y-3">
                      <div className="text-sm font-medium text-gray-700">Other files</div>
                      {/* Named, scrolling and filtered: for an interrupted
                          job this is every file it wrote. */}
                      <div className="max-h-96 overflow-y-auto space-y-3 pr-1">
                        {filteredOtherFiles.map(f => (
                          <OutputFileRow
                            key={f.filename}
                            {...fileRowProps}
                            file={f}
                            expandedData={expanded[f.filename]}
                            showName
                          />
                        ))}
                        {filteredOtherFiles.length === 0 && (
                          <p className="text-xs text-gray-400">No files match “{filter}”.</p>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </>
      )}
    </div>
  )
}
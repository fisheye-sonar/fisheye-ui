import {
  describeCaughtError,
  describeHttpFailure,
  describeNetworkFailure,
  describeResponseFailure,
  formatErrorDetail,
} from './errorUtils'
import { exportFileLabel } from './progressUtils'

// How long the results screen waits for the list of output files. Listing
// reads the results folder, which can sit on a drive that has stopped
// responding.
export const LISTING_TIMEOUT_MS = 20000

export const MISSING_JOB_MESSAGE =
  'This job is no longer on record, so its results cannot be listed here. Job records are kept for about a day. Check your local results folder for saved files. Hosted results can expire with the job.'

// The two things the results screen loads. They are separate on purpose:
// the job carries the counts and what could not be saved, and must show
// even when the results folder cannot be listed - which is most likely in
// exactly the case where the counts exist nowhere else. Neither function
// rejects; each resolves to its data or to { error }.

// { job } or { error }.
export async function loadJob(jobId, fetchFn = fetch) {
  const action = 'Could not load this job\'s results'
  try {
    const res = await fetchFn(`/jobs/${jobId}`)
    if (res.status === 404) return { error: MISSING_JOB_MESSAGE }
    if (!res.ok) return { error: await describeResponseFailure(action, res) }
    return { job: await res.json() }
  } catch (err) {
    return { error: describeCaughtError(action, err) }
  }
}

// { files, changed, legacy } or { error }. Gives up after timeoutMs, so the
// screen ends on an error the user can retry and not on a list that never
// arrives.
//
// `files` are the job's own files only, each { filename, size_bytes, type }.
// `changed` names files the job wrote that have since been replaced or
// changed, which are not offered; `legacy` says the job predates the record
// of which files it wrote. See fisheye_ui/job_outputs.py.
export async function loadOutputFiles(jobId, fetchFn = fetch, { timeoutMs = LISTING_TIMEOUT_MS } = {}) {
  const action = 'Could not list this job\'s output files'
  const controller = new AbortController()
  let timer
  const timedOut = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort()
      resolve({
        error:
          'Listing the files in the results folder is taking too long. The drive it is on may have stopped responding. The files themselves are not affected.',
      })
    }, timeoutMs)
  })
  const listed = (async () => {
    try {
      const res = await fetchFn(`/jobs/${jobId}/outputs`, { signal: controller.signal })
      if (!res.ok) return { error: await describeResponseFailure(action, res) }
      const data = await res.json()
      return { files: data.files ?? [], changed: data.changed ?? [], legacy: Boolean(data.legacy) }
    } catch (err) {
      return { error: describeCaughtError(action, err) }
    }
  })()
  try {
    // Whichever comes first. If the time limit wins, the aborted request's
    // own result is ignored.
    return await Promise.race([listed, timedOut])
  } finally {
    clearTimeout(timer)
  }
}

export const FILE_GONE_MESSAGE =
  'This file is no longer in the results folder. It may have been moved, renamed or deleted since the job finished.'

export const SIGNED_OUT_MESSAGE =
  'You are no longer signed in. Reload the page and sign in again, then try again.'

export const REDIRECTED_MESSAGE =
  'The server sent this request somewhere else, so the file was not fetched. Reload the page and try again.'

export const UNEXPECTED_ANSWER_MESSAGE =
  'The server did not send the file it was asked for. It may be starting up, or you may need to sign in again. Reload the page and try again.'

function contentType(res) {
  return String(res.headers?.get?.('content-type') ?? '').toLowerCase()
}

function redirectedToSignIn(res) {
  try {
    return new URL(res.url, 'http://localhost').pathname.startsWith('/login')
  } catch {
    return false
  }
}

// One of a job's output files, or all of them as a ZIP, fetched by the page
// so that a failure can be shown. A plain download link leaves the request
// to the browser, and the page never learns how it went.
//
// `kind` is 'file' or 'zip'. Never rejects. Resolves to { blob }, to
// { error, stale }, or to { cancelled: true } once `signal` has stopped it,
// however far the request had got. `stale` says the list of files on screen
// is out of date: the file has gone or changed since it was listed.
//
// A successful answer is checked before it is accepted. The hosted version
// answers an expired sign-in by redirecting to its sign-in page, which
// fetch() follows, and shows a page of its own while the server wakes up.
// Either would otherwise be saved under the file's name. The download
// routes never redirect, and no output file is a web page.
export async function fetchOutput(url, kind, fetchFn = fetch, { signal, action } = {}) {
  const result = await requestOutput(url, kind, fetchFn, { signal, action })
  return signal?.aborted ? { cancelled: true } : result
}

async function requestOutput(url, kind, fetchFn, { signal, action }) {
  const doing = action ?? (kind === 'zip' ? 'Could not download this job\'s files' : 'Could not download this file')
  try {
    const res = await fetchFn(url, { signal })
    if (res.redirected) {
      return { error: redirectedToSignIn(res) ? SIGNED_OUT_MESSAGE : REDIRECTED_MESSAGE, stale: false }
    }
    if (!res.ok) {
      let bodyText = ''
      try {
        bodyText = await res.text()
      } catch {
        // body unreadable: the status alone decides
      }
      let detail = null
      try {
        detail = formatErrorDetail(JSON.parse(bodyText)?.detail)
      } catch {
        // not JSON
      }
      if (res.status === 404 && detail === 'Job not found') return { error: MISSING_JOB_MESSAGE, stale: false }
      if (res.status === 404 && kind === 'file') return { error: FILE_GONE_MESSAGE, stale: true }
      return {
        error: describeHttpFailure(doing, res.status, res.statusText, bodyText),
        stale: res.status === 404 || res.status === 409,
      }
    }
    const type = contentType(res)
    if (type.startsWith('text/html') || (kind === 'zip' && !type.startsWith('application/zip'))) {
      return { error: UNEXPECTED_ANSWER_MESSAGE, stale: false }
    }
    return { blob: await res.blob() }
  } catch {
    // Thrown by fetch() itself (no answer) or while the body was arriving.
    return { error: describeNetworkFailure(doing), stale: false }
  }
}

// The name a downloaded output is saved under: the file's own name, without
// the folders it sits in below the results folder.
export function outputSaveName(filename) {
  return filename.split('/').pop()
}

export function zipSaveName(jobId) {
  return `${jobId}-outputs.zip`
}

export function fileStem(name) {
  return name.replace(/\.[^/.]+$/, '')
}

// file.filename is a path relative to output_dir and may contain "/" for
// nested clips — encode each segment separately so the slash survives as a
// path separator rather than being escaped to %2F.
export function outputUrl(jobId, filename) {
  return `/jobs/${jobId}/outputs/${filename.split('/').map(encodeURIComponent).join('/')}`
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes
  let unit = -1
  do {
    value /= 1024
    unit += 1
  } while (value >= 1024 && unit < units.length - 1)
  return `${value.toFixed(1)} ${units[unit]}`
}

// What each kind of output is called in the Downloads list, by the type
// the backend reports for it.
const OUTPUT_TYPE_LABELS = {
  summary_csv: 'Summary CSV',
  detailed_csv: 'Detailed CSV',
  fc: 'FC file',
  mot: 'MOT file',
  echotastic: 'Echotastic file',
  xml: 'XML file',
  // What FishEye predicted, kept apart from the FC and Echotastic files an
  // analyst corrects (see fisheye.export.predictions in the engine).
  predictions: 'FishEye predictions',
  settings: 'Job settings',
}

// The job's summary CSV among its output files, or undefined. Chosen by the
// type the backend reports, not by the file's name: a name ending in
// "_summary.csv" could be anyone's.
export function findSummaryFile(files) {
  return (files ?? []).find(file => file.type === 'summary_csv')
}

// One paragraph for Downloads about files the job wrote that are no longer
// as it wrote them, or null if there are none.
export function describeChangedOutputs(changed) {
  if (!changed || changed.length === 0) return null
  const names = listFileNames(changed.map(name => name.split('/').pop()))
  return changed.length === 1
    ? `1 file this job wrote has since been replaced or changed, so it is not offered here: ${names}. The file now in the results folder may belong to a later job that saved to the same folder.`
    : `${changed.length} files this job wrote have since been replaced or changed, so they are not offered here: ${names}. The files now in the results folder may belong to a later job that saved to the same folder.`
}

export const LEGACY_OUTPUTS_NOTE =
  'This job was run with an earlier version of FishEye, which did not record which files a job wrote. Only the files with the job\'s ID in their name are offered here: the summary CSV, the detailed CSVs and the settings file. Its other outputs, such as FC files, are in the results folder.'

// `type` is the output type the backend reports; the name is only a
// fallback for a listing without one.
export function labelForFile(filename, type) {
  if (OUTPUT_TYPE_LABELS[type]) return OUTPUT_TYPE_LABELS[type]
  const base = filename.split('/').pop()
  if (base.endsWith('_summary.csv')) return 'Summary CSV'
  if (base.endsWith('.csv')) return 'Detailed CSV'
  if (base.startsWith('FCe_') && base.endsWith('_ID_.txt')) return 'FC file'
  if (base.endsWith('.txt')) return 'MOT file'
  return filename
}

// Columns that are technical/internal and just crowd the table for a
// non-technical viewer — hidden from the preview, still present in the
// downloaded file.
export const HIDDEN_CSV_COLUMNS = ['beam_width_data']

// Single-pass scanner rather than a split-on-newline parser: some columns
// (e.g. beam_width_data) embed a serialized DataFrame with its own newlines
// inside a quoted field, which a line-first split would break mid-record.
export function parseCsv(text) {
  const rows = []
  let row = []
  let cur = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cur += '"'; i++ } else inQuotes = false
      } else {
        cur += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cur)
      cur = ''
    } else if (ch === '\r') {
      // skip — paired \n below ends the row
    } else if (ch === '\n') {
      row.push(cur)
      cur = ''
      rows.push(row)
      row = []
    } else {
      cur += ch
    }
  }
  if (cur !== '' || row.length > 0) {
    row.push(cur)
    rows.push(row)
  }

  if (rows.length === 0) return { headers: [], rows: [] }
  const [headers, ...dataRows] = rows

  const keep = headers.map((h, i) => (HIDDEN_CSV_COLUMNS.includes(h) ? -1 : i)).filter(i => i !== -1)
  return {
    headers: keep.map(i => headers[i]),
    rows: dataRows.map(row => keep.map(i => row[i])),
  }
}

// Include the job ID so the detailed CSV for site_A cannot also match clip A.
function belongsToClip(file, stem, jobId) {
  const base = file.filename.split('/').pop()
  const rules = {
    detailed_csv: () => (jobId ? base.endsWith(`_${jobId}_${stem}.csv`) : base.endsWith(`_${stem}.csv`)),
    fc: () => base === `FCe_${stem}_ID_.txt`,
    mot: () => base === `${stem}.txt`,
    echotastic: () => base === `${stem}.aris.txt`,
    xml: () => base === `FCe_${stem}_ID_.xml`,
    // Named after the whole recording: "<stem>.aris.json".
    predictions: () => base.endsWith('.json') && fileStem(fileStem(base)) === stem,
  }
  if (file.type) return rules[file.type]?.() ?? false
  // A listing without types: go by the name alone.
  return rules.detailed_csv() || rules.fc() || rules.mot()
}

// One entry per row of the job's counts, each with its own output files.
// `jobId` is part of a detailed CSV's name.
export function buildClips(results, outputFiles, jobId) {
  return results
    .map(row => {
      const sourceName = row['Source.Name']
      const stem = sourceName ? fileStem(sourceName) : null
      const files = stem
        ? outputFiles
            .filter(f => belongsToClip(f, stem, jobId))
            // Sort by the label shown on screen (Detailed CSV / FC file / MOT
            // file), not the raw filename — the filenames don't share a
            // prefix pattern, so a filename sort wouldn't look alphabetical
            // to someone reading the rendered list.
            .sort((a, b) => labelForFile(a.filename, a.type).localeCompare(labelForFile(b.filename, b.type)))
        : []
      return {
        sourceName,
        upstream: row['absolute_up'],
        downstream: row['absolute_down'],
        net: row['net_count'],
        files,
      }
    })
    .sort((a, b) => (a.sourceName ?? '').localeCompare(b.sourceName ?? ''))
}

// The job's files that are shown nowhere else in Downloads: not the summary
// and not under any clip. The job's settings file is always one of these,
// and it can be the only file a job has (one that could not save any
// results), so without this list it would have no link at all.
export function otherOutputFiles(outputFiles, summaryFile, clips) {
  const placed = new Set(clips.flatMap(clip => clip.files.map(file => file.filename)))
  if (summaryFile) placed.add(summaryFile.filename)
  return (outputFiles ?? []).filter(file => !placed.has(file.filename))
}

// "Other files" gets the filter once it is long enough to need one. That
// is the list an interrupted job's files all land in: files are grouped by
// recording using the job's counts, and an interrupted job has none.
export const OTHER_FILES_FILTER_FROM = 9

// It also stays for as long as it holds text. The lists can shrink while a
// filter is in force (a download finds a file gone, and the list is asked
// for again), and a filter that vanished while still narrowing them could
// not be cleared.
export function showsFilter(clips, otherFiles, filter = '') {
  return clips.length > 1 || otherFiles.length >= OTHER_FILES_FILTER_FROM || filter.length > 0
}

// "Other files" narrowed by the filter, which is matched against each
// file's name. An output's name carries its recording's name.
export function filterOtherFiles(otherFiles, filter) {
  const needle = (filter ?? '').trim().toLowerCase()
  return needle ? otherFiles.filter(file => file.filename.toLowerCase().includes(needle)) : otherFiles
}

// Shown with the downloads of a job that was interrupted. Its record is
// saved every so often while it runs, not after every file.
export const LAST_SAVED_PROGRESS_NOTE =
  'This shows the last saved progress. More recent files may also be available in the results folder.'

const INTERRUPTED_NO_COUNTS = 'This job stopped before it finished, so it has no count summary.'

// What stands in place of the counts for an interrupted job. `listing` is
// the results panel's list of files: null while loading, { error } if it
// could not be loaded, otherwise { files }. The sentence promises results
// in the files below only when there are some, and does not say that none
// were ever written: files the job recorded may since have been moved,
// deleted or replaced.
export function interruptedCountsNote(listing) {
  if (!listing?.files) return INTERRUPTED_NO_COUNTS
  return listing.files.some(file => file.type !== 'settings')
    ? `${INTERRUPTED_NO_COUNTS} The files below hold the results for the recordings it finished.`
    : `${INTERRUPTED_NO_COUNTS} No result files are currently available to download.`
}

// The heading and the closing sentence of the box that lists output files
// that could not be written. `savedExports` is describeSavedExports' text
// for what was written, or null; `hasCounts` says the job has counts to
// show.
//
// An interrupted job is worded apart. It can have exports that failed and
// exports that were saved, like any other job, but it has no counts: the
// sentences for a finished job call the counts complete.
export function describeExportOutcome({ interrupted, savedExports, hasCounts }) {
  if (interrupted) {
    return {
      title: 'Some output files could not be saved',
      note: savedExports
        ? `Some output files were saved before the interruption: ${savedExports}.`
        : 'No output files are on record as saved before the interruption.',
    }
  }
  if (savedExports) {
    return {
      title: 'Some results could not be saved',
      note: `The counts below are complete. Saved as normal: ${savedExports}.`,
    }
  }
  return {
    title: 'None of the results could be saved',
    note: hasCounts
      ? 'The counts below are complete, but they exist only on this page. Copy them down before you close it, or fix the problem and run the job again.'
      : null,
  }
}

export function computeTotals(results) {
  return results.reduce(
    (acc, row) => ({
      upstream: acc.upstream + Number(row['absolute_up'] ?? 0),
      downstream: acc.downstream + Number(row['absolute_down'] ?? 0),
      net: acc.net + Number(row['net_count'] ?? 0),
    }),
    { upstream: 0, downstream: 0, net: 0 }
  )
}

// What a failed write most likely means, from the operating system's error.
export function explainWriteFailure(error) {
  const text = String(error ?? '')
  if (/no space left|not enough space|disk (?:is )?full|quota exceeded/i.test(text)) {
    return 'The drive is full. Free up space, or choose a results folder on another drive, and run the job again.'
  }
  if (/permission denied|access is denied|operation not permitted/i.test(text)) {
    return 'FishEye was not allowed to write the file. It may be open in another program (such as Excel), or the folder may not allow changes. Close the file or choose another results folder, then run the job again.'
  }
  if (/read-only file system/i.test(text)) {
    return 'The results folder is read-only. Choose a results folder you can write to and run the job again.'
  }
  if (/no such file or directory|cannot find the (?:file|path)|network (?:name|path)|no longer available|device is not ready/i.test(text)) {
    return 'The results folder could not be reached. Its drive may have been disconnected. Reconnect it and run the job again.'
  }
  return null
}

// Python OSError appends the quoted destination. Keep unrecognised messages intact.
const WRITE_ERROR = /^(\[(?:Errno|WinError) \d+\] [^:]+): (?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")$/

export function groupExportFailures(failures) {
  const groups = new Map()
  for (const failure of failures ?? []) {
    const type = failure.export_type ?? failure.type ?? 'unknown'
    const raw = failure.error || null
    const error = raw?.match(WRITE_ERROR)?.[1] ?? raw
    const key = JSON.stringify([type, error])
    if (!groups.has(key)) {
      groups.set(key, { key, type, label: exportFileLabel(type), count: 0, files: new Set(), error, details: [] })
    }
    const group = groups.get(key)
    group.count += 1
    if (failure.file) group.files.add(failure.file)
    if (failure.file || raw !== error) group.details.push([failure.file, raw].filter(Boolean).join(' — '))
  }
  return [...groups.values()].map(group => ({ ...group, files: [...group.files], hint: explainWriteFailure(group.error) }))
}

// When every failure had the same error, that error (and its hint) is
// worth stating once rather than under each output type. Returns
// { error, hint }, or null when the causes differ and each group needs its
// own. A group holds one cause, so comparing groups compares every failure.
export function sharedExportFailureCause(groups) {
  if (groups.length < 2) return null
  const [first] = groups
  if (!groups.every(group => group.error === first.error)) return null
  return { error: first.error, hint: first.hint }
}

// "clipA.aris, clipB.aris and 3 more"
export function listFileNames(files, max = 3) {
  if (files.length <= max) return files.join(', ')
  return `${files.slice(0, max).join(', ')} and ${files.length - max} more`
}

// One sentence for a group from groupExportFailures.
export function describeExportFailureGroup(group) {
  const label = group.label.charAt(0).toUpperCase() + group.label.slice(1)
  if (group.files.length === 0) return `${label}: could not be saved.`
  const files = group.files.length === 1 ? '1 file' : `${group.files.length} files`
  return `${label}: could not be saved for ${files} (${listFileNames(group.files)}).`
}

// "detailed CSV (2 files), summary CSV" for the outputs that were written,
// or null if none were.
export function describeSavedExports(exportsSaved) {
  const parts = Object.entries(exportsSaved ?? {})
    .filter(([, count]) => count > 0)
    .map(([type, count]) => (count === 1 ? exportFileLabel(type) : `${exportFileLabel(type)} (${count} files)`))
  return parts.length > 0 ? parts.join(', ') : null
}

// --- The whole results folder -------------------------------------------
//
// A results folder is added to by more than one job: a run that stopped
// early is finished by a second, and a season's folder grows a few
// recordings at a time. The job's own counts are above; these describe
// what else the folder holds (see fisheye_ui/folder_results.py).

// { folder } or { error }. `folder` is { recordings, runs, this_job,
// folder, snapshot }: every finished recording the results folder held
// when the job ended, each marked as this job's or not. It is kept with
// the job, so it stays the same however the folder is changed later.
export async function loadFolderResults(jobId, fetchFn = fetch) {
  const action = 'Could not read the rest of the results folder'
  try {
    const res = await fetchFn(`/jobs/${jobId}/folder-results`)
    if (!res.ok) return { error: await describeResponseFailure(action, res) }
    return { folder: await res.json() }
  } catch (err) {
    return { error: describeCaughtError(action, err) }
  }
}

// The recordings in the folder that other runs counted.
export function otherRunRecordings(folder) {
  return (folder?.recordings ?? []).filter(recording => !recording.this_job)
}

// The folder is only worth a section of its own when it holds more than
// this job's recordings.
export function showsFolderSection(folder) {
  return otherRunRecordings(folder).length > 0
}

function localDateTime(date) {
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

// A time from the folder's record file ("2026-12-20T09:05:00-08:00") as
// the reader's own date and time, or '' if there is none.
export function formatRunTime(iso, format = localDateTime) {
  if (!iso) return ''
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : format(date)
}

// "FC file, Detailed CSV" for the kinds of file written for a recording.
export function describeExportKinds(kinds) {
  return (kinds ?? []).map(kind => OUTPUT_TYPE_LABELS[kind] ?? kind).join(', ')
}

// When a recording from another run was counted.
export function describeCounted(recording, format) {
  return formatRunTime(recording?.processed_at, format) || 'Time not recorded'
}

// One line for a run that counted recordings in the folder: when it
// started, how many of the folder's recordings it counted, what it
// exported, and whether it kept any Echotastic files.
export function describeRun(run, format) {
  const started = formatRunTime(run?.job_started_at, format)
  const count = run?.recordings ?? 0
  const kept = run?.echotastic_kept ?? 0
  let name = started ? `Run started ${started}` : 'An earlier run, time not recorded'
  if (run?.this_job) name = started ? `This run, started ${started}` : 'This run'
  const parts = [name, count === 1 ? '1 recording' : `${count.toLocaleString()} recordings`]
  const exported = describeExportKinds(run?.exports)
  if (exported) parts.push(exported)
  if (kept > 0) parts.push(kept === 1 ? '1 Echotastic file kept' : `${kept.toLocaleString()} Echotastic files kept`)
  return parts.join(' · ')
}

// Every run with recordings in the folder, this job's last.
export function folderRuns(folder) {
  const runs = folder?.runs ?? []
  return [...runs.filter(run => !run.this_job), ...runs.filter(run => run.this_job)]
}

// What a recording's row says was exported for it, with a flag when an
// Echotastic file that may hold an analyst's marks was kept.
export function describeRecordingExports(recording) {
  const exported = describeExportKinds(recording?.exports)
  if (!recording?.echotastic_kept) return exported
  return exported ? `${exported} · Echotastic file kept` : 'Echotastic file kept'
}

// Says which Echotastic files were kept and not replaced, for this job's
// recordings (thisJob true) or those of earlier runs, or null if none.
export function keptEchotasticNote(folder, thisJob) {
  const names = (folder?.recordings ?? [])
    .filter(recording => recording.echotastic_kept && Boolean(recording.this_job) === thisJob)
    .map(recording => recording.name)
  if (names.length === 0) return null
  const one = names.length === 1
  const shown = names.slice(0, 5).join(', ')
  const more = names.length > 5 ? ` and ${(names.length - 5).toLocaleString()} more` : ''
  const which = one ? `The Echotastic file of ${shown}` : `The Echotastic files of ${names.length.toLocaleString()} recordings (${shown}${more})`
  return thisJob
    ? `${which} ${one ? 'was' : 'were'} kept as ${one ? 'it was' : 'they were'}, because ${one ? 'it' : 'they'} may hold an analyst's marks. This job did not move or replace ${one ? 'it' : 'them'}, so ${one ? 'it is' : 'they are'} not among this job's files.`
    : `${which} ${one ? 'was' : 'were'} kept by an earlier run, because ${one ? 'it' : 'they'} may hold an analyst's marks.`
}

// Says when the page has only this job's counts to show because what else
// the results folder holds is not known, or null. `loaded` is what
// loadFolderResults gave: { error } when the request failed, and a folder
// with `snapshot` false when the folder was not read as the job ended.
// Either way the counts on the page are right; they are just not the
// whole folder's.
export function folderUnavailableNote(loaded) {
  if (loaded?.error) {
    return `The rest of the results folder could not be shown, so the counts above are this job's alone. ${loaded.error}`
  }
  if (loaded?.folder?.snapshot === false) {
    return 'The rest of the results folder was not read when this job ended, so the counts above are this job\'s alone. The folder may hold recordings from other runs.'
  }
  return null
}

// Says when the folder total is not of every recording, or null.
export function unknownCountsNote(folder) {
  const unknown = folder?.folder?.unknown_counts ?? 0
  if (!unknown) return null
  return unknown === 1
    ? 'The folder total leaves out 1 recording whose counts are not known: it was counted by an earlier version of FishEye, and no summary of it is in the folder.'
    : `The folder total leaves out ${unknown.toLocaleString()} recordings whose counts are not known: they were counted by an earlier version of FishEye, and no summary of them is in the folder.`
}

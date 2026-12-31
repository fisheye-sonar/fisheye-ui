export const STAGE_LABELS = {
  downloading_weights: 'Downloading model',
  weights_downloaded: 'Loading model',
  job_started: 'Starting',
  initialized_detector: 'Loading model',
  initialized_dataloader: 'Analyzing',
  initialized_tracker: 'Tracking',
  skip_length_estimation: 'Tracking',
  initialized_counter: 'Counting',
  processed_file_stats: 'Processing',
  exported_detailed_csv: 'Exporting',
  exported_summary_csv: 'Exporting',
  exported_fc_txt: 'Exporting',
  exported_mot_txt: 'Exporting',
  exported_echotastic_txt: 'Exporting',
  exported_xml: 'Exporting',
  exported_predictions: 'Exporting',
  job_finished: 'Finishing',
}

export const EXPORT_LABELS = {
  summary_csv: 'Summary CSV',
  detailed_csv: 'Detailed CSV',
  fc: 'FC',
  mot: 'MOT',
}

// What each export type's output file is called in a sentence.
export const EXPORT_FILE_LABELS = {
  summary_csv: 'summary CSV',
  detailed_csv: 'detailed CSV',
  fc: 'FC (ARISFish count) file',
  mot: 'MOT file',
  echotastic: 'Echotastic file',
  xml: 'XML file',
}

export function exportFileLabel(type) {
  return EXPORT_FILE_LABELS[type] ?? `${type ?? 'output'} file`
}

export const CONNECTION_LOST_MESSAGE =
  'Live updates stopped. The job may still be running. If FishEye offers to restart, let it. Otherwise reload this page to restore job controls.'

const PER_FILE_OUTPUTS_REMAIN =
  'Outputs that had already been written for finished files are still in the results folder.'

// What is left on disk after a job is cancelled depends on what it was
// asked to save: per-file outputs are written as each file finishes, the
// summary CSV once at the end. `exportOptions` is the job's export_options,
// or null when the page could not load the job's settings. Same cases as
// explain_interrupted_job in job_manager.py.
export function cancelledMessage(exportOptions) {
  const options = Array.isArray(exportOptions) ? exportOptions.filter(o => o !== 'none') : []
  const wantsSummary = options.includes('summary_csv')
  const wantsPerFile = options.some(o => o !== 'summary_csv')
  if (wantsPerFile && wantsSummary) {
    return `Job was cancelled. ${PER_FILE_OUTPUTS_REMAIN} The summary CSV is written at the end of a job, so it may be missing.`
  }
  if (wantsPerFile) return `Job was cancelled. ${PER_FILE_OUTPUTS_REMAIN}`
  if (wantsSummary) {
    return 'Job was cancelled. The summary CSV is written at the end of a job, so it may not have been saved. Check the results folder.'
  }
  return `Job was cancelled. ${PER_FILE_OUTPUTS_REMAIN} A summary CSV, if one was selected, is written at the end of a job, so it may be missing.`
}

export const DEVICE_LABELS = {
  mps: 'Apple Silicon (MPS)',
  'cuda:0': 'NVIDIA GPU (CUDA)',
  cpu: 'CPU',
}

export function formatConfigLines(config) {
  if (!config) return []
  const model = config.platform?.model ?? {}
  return [
    `Input file/folder: ${baseName(config.input_path) || '—'}`,
    `Results folder: ${config.output_dir || 'same folder as input'}`,
    `Model weights: ${model.weights ?? '—'}`,
    `Device: ${DEVICE_LABELS[model.device] ?? model.device ?? '—'}`,
    `Upstream direction: ${config.upstream_direction ?? '—'}`,
    `Distance offset: ${config.distance_offset ?? 0} m`,
    `Export options: ${(config.export_options ?? []).map(o => EXPORT_LABELS[o] ?? o).join(', ') || '—'}`,
  ]
}

export function parseDetectorProgress(event) {
  const match = event?.match(/Progress:\s+([\d.]+)%\s+\((\d+)\/(\d+)\)/)
  if (!match) return null
  return { pct: parseFloat(match[1]), current: parseInt(match[2], 10), total: parseInt(match[3], 10) }
}

// Last path segment, for either separator: paths in pipeline events come
// from the machine running the backend, which may be Windows.
export function baseName(path) {
  if (typeof path !== 'string') return null
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || null
}

// Exception text on one line, for places with limited room. The log keeps
// the full text.
export function summarizeError(text, maxLength = 300) {
  if (text == null) return ''
  const oneLine = String(text).replace(/\s+/g, ' ').trim()
  return oneLine.length > maxLength ? `${oneLine.slice(0, maxLength - 1).trimEnd()}…` : oneLine
}

function withReason(label, reason) {
  const text = summarizeError(reason, Infinity)
  return text ? `${label} · ${text}` : label
}

// When fisheye cannot open an input file it logs failed_to_load_file with
// the real cause, then raises "Could not load <path>". That second text is
// all the retry events carry.
export function isLoadFailure(error) {
  return typeof error === 'string' && /^Could not load /.test(error)
}

// The file an unreadable-file error is about, from the error's own text.
// This is the only failure whose file the pipeline states. Any other
// failure is left unnamed: the retry events don't carry the input file, and
// guessing it from the last file seen to open blames the previous file
// whenever the next one fails before it opens.
export function loadFailureFile(error) {
  return isLoadFailure(error) ? baseName(error.slice('Could not load '.length)) : null
}

// What an unreadable file most likely means, from the loader's own error.
export function explainLoadFailure(cause) {
  const text = String(cause ?? '')
  if (/no such file or directory|cannot find the (?:file|path)/i.test(text)) {
    return 'The file was not found when FishEye tried to open it. It may have been moved or renamed, or its drive may have been disconnected.'
  }
  if (/permission denied|access is denied|operation not permitted/i.test(text)) {
    return 'FishEye does not have permission to open it.'
  }
  if (/input\/output error|device is not ready|network (?:name|path|location)|no longer available|timed out|stale file handle/i.test(text)) {
    return 'The drive or network location it is on stopped responding. Check the connection and run the job again.'
  }
  return 'It may be damaged or incomplete (for example a recording that was cut short, or a copy that did not finish), or it may not be an ARIS or DIDSON recording.'
}

// How much of a failed file's reason the job page shows. fisheye writes
// some of these reasons for the user, names the results folder in them and
// puts what to do last ("Move or rename that file…", "Do not delete
// .fisheye_journal.json"), so they run well past summarizeError's usual
// length and must not be cut there. The list they are shown in scrolls.
// The limit is only for exception text that runs on without end.
export const FILE_FAILURE_MAX_LENGTH = 2000

// The reason shown beside a failed file's name on the job page.
export function describeFileFailure(failure) {
  if (failure.unreadable) {
    const cause = summarizeError(failure.cause)
    return `the file could not be read. ${explainLoadFailure(failure.cause)}${cause ? ` Cause: ${cause}` : ''}`
  }
  return failure.error
    ? summarizeError(failure.error, FILE_FAILURE_MAX_LENGTH)
    : 'no reason was reported. See the log below.'
}

// Internal event names look like `snake_case_identifiers`; anything with a
// space in it is a message someone wrote out in full.
const EVENT_NAME_PATTERN = /^[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*$/

// Last resort for an event name with no label and no message: at least
// don't show the underscores ("some_new_event" -> "Some new event").
export function humanizeEventName(name) {
  const words = String(name).replace(/_+/g, ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

// For events without a label of their own. A pipeline event is either a
// free-text sentence, which is shown as written, or an internal name, where
// its `message` field (when it has one) says what actually happened.
function formatUnlabelledEvent(data) {
  const event = data.event
  if (typeof event !== 'string' || event === '') {
    return typeof data.message === 'string' && data.message ? data.message : 'Unrecognized event'
  }
  if (!EVENT_NAME_PATTERN.test(event)) return event
  if (typeof data.message === 'string' && data.message.trim()) return data.message.trim()
  return humanizeEventName(event)
}

export function formatLogEntry(data) {
  switch (data.event) {
    case 'job_started':
      return data.detector_version
        ? `Job started · detector ${data.detector_version}`
        : 'Job started'
    case 'downloading_weights':
      return data.weights_file
        ? `Downloading model weights (${data.weights_file}) · this can take a few minutes`
        : 'Downloading model weights · this can take a few minutes'
    case 'weights_downloaded':
      return 'Model weights downloaded'
    case 'initialized_detector':
      return 'Detection model loaded'
    case 'initialized_dataloader':
      return `Loading ${data.dataset_size?.toLocaleString() ?? '?'} frames`
    case 'initialized_tracker':
      return 'Tracker ready'
    case 'initialized_counter':
      return 'Counter ready'
    case 'processed_file_stats':
      return `File complete · Total final count ${data.num_counts ?? 0}`
    // fisheye skips an input file whose FC output is already in the results
    // folder, before it starts on the rest.
    case 'FC_txt_exists_already':
      return `Skipped ${baseName(data.file) ?? 'a file'} · already processed (its results are in the results folder)`
    case 'folder_counts_unknown':
      return `Results folder · ${data.finished ?? 0} finished, counts unavailable for ${data.unknown ?? 0} (left out of the folder totals)`
    case 'echotastic_file_kept':
      return `Kept the Echotastic file of ${baseName(data.file) ?? 'a file'} · ${data.reason ?? "it may hold an analyst's marks"}`
    case 'replaced_results_moved':
      return `Moved the old results of ${baseName(data.file) ?? 'a file'} to ${baseName(data.replaced_dir) ?? 'a replaced folder'}`
    case 'results_folder_recovered':
      return `Finished saving ${baseName(data.recording) ?? 'a recording'}, which an earlier job was stopped in the middle of`
    case 'processed_files_record_not_written':
      return 'Could not add to fisheye_processed_files.csv (is it open in another program?) · the rows are kept and will be added when it can be written'
    case 'processed_files_record_written':
      return 'fisheye_processed_files.csv is up to date again'
    case 'processed_files_record_incomplete':
      return `fisheye_processed_files.csv is missing ${data.rows_missing ?? 'some'} rows · they are kept beside it and will be added by the next job`
    case 'no_counts':
      return `No fish detected · ${baseName(data.file_path) ?? 'file'}`
    // Length estimation is not set up in this app, so every length is
    // written as 0. Say so plainly: a 0 here is "not measured", not a
    // measurement.
    case 'no_weights_provided':
      return 'Fish lengths are not measured (no length model is set up) · lengths are written as 0'
    case 'weights_path_not_found':
      return withReason('Fish lengths are not measured (length model file not found) · lengths are written as 0', data.path)
    case 'initialized_length_estimator':
      return 'Length model ready'
    case 'length_estimator_weights_loaded':
      return 'Length model loaded'
    case 'failed_to_initialize_estimator':
      return withReason('Fish lengths are not measured (the length model could not be loaded) · lengths are written as 0', data.error)
    case 'length_estimation_complete':
      return `Length estimation · ${data.fish_with_valid_lengths}/${data.total_fish} fish measured`
    case 'skip_length_estimation':
      return data.message ?? 'Length estimation skipped'
    case 'exported_detailed_csv':
      return 'Exported detailed CSV'
    case 'exported_summary_csv':
      return 'Exported summary CSV'
    case 'exported_fc_txt':
      return 'Exported FC file'
    case 'exported_mot_txt':
      return 'Exported MOT file'
    case 'exported_echotastic_txt':
      return 'Exported Echotastic file'
    case 'exported_xml':
      return 'Exported XML file'
    case 'exported_predictions':
      return 'Saved FishEye predictions file'
    // fisheye logs a failed write and carries on with the next output, so
    // this line is the only sign that a result did not reach the disk.
    case 'export_failed':
      return withReason(
        data.source_file
          ? `Could not save the ${exportFileLabel(data.export_type)} for ${data.source_file}`
          : `Could not save the ${exportFileLabel(data.export_type)}`,
        data.error
      )
    // A newer engine: the recording's files are all saved or none are, so
    // a write that fails ends that attempt at the recording, which is then
    // tried again or reported as failed.
    case 'export_attempt_failed':
      return withReason(`Could not write the ${exportFileLabel(data.export_type)} on this attempt`, data.error)
    // Follows the failure it names the file of.
    case 'recording_failed':
      return `The file that failed was ${baseName(data.file) ?? 'not named'}`
    case 'no_data_to_export':
      return 'Nothing to export for this file'
    // Logged by the app itself (job_manager.py), not the pipeline.
    case 'params_json_write_failed':
      return withReason('Could not save the job settings file to the results folder', data.output_dir)
    case 'job_persist_failed':
      return 'Could not save this job\'s record · its results may not be listed after a restart'
    // The pipeline retries each file a few times before giving up on it.
    // Both events carry the exception text but not the input file, so a
    // failure is named only when its error text names the file, which is
    // the unreadable-file case (`_file`, added by applyProgressEvent).
    // An unreadable file is retried like any other failure, in case the
    // cause is temporary (a network or external drive dropping out). The
    // cause is on failed_to_load_file, so the retry line doesn't repeat it.
    // The loader's error can be empty (its own format checks fail without a
    // message), so there may be no reason to show.
    case 'failed_to_load_file':
      return withReason(
        `Could not read ${baseName(data.filepath) ?? 'the file'}`,
        summarizeError(data.error) || 'the file reader gave no reason'
      )
    case 'safe_execution_exception':
      if (isLoadFailure(data.error)) {
        return `${data._file ?? 'A file'} could not be read (attempt ${data.attempt ?? '?'})`
      }
      return withReason(`A file failed on attempt ${data.attempt ?? '?'}`, data.error)
    case 'safe_execution_failed':
      if (isLoadFailure(data.error)) {
        return withReason(
          `${data._file ?? 'A file'} could not be read after ${data.retries ?? 3} attempts and was skipped`,
          data._cause
        )
      }
      if (data.retries === 0) {
        // Not tried at all: its results could not have been saved.
        return withReason(`${baseName(data.file) ?? 'A file'} was not processed`, data.error)
      }
      return withReason(`A file failed after ${data.retries ?? 3} attempts and was skipped`, data.error)
    case 'job_finished':
      return data.duration_sec != null
        ? `Job complete · ${Math.round(data.duration_sec)}s`
        : 'Job complete'
    default:
      return formatUnlabelledEvent(data)
  }
}

export function initialProgressState() {
  return {
    stage: 'Connecting',
    detecting: false,
    detectPct: 0,
    detectFrames: null,
    summaryRevision: null,
    filesComplete: 0,
    filesFailed: 0,
    // Files left out because their results already exist. These are not
    // part of filesTotal, which counts only the files the job will attempt.
    filesSkipped: 0,
    // Finished recordings the results folder already held when the job
    // started, how many of them have no counts on record, and how many
    // Echotastic files were kept because they may hold an analyst's marks.
    folderFinished: 0,
    folderUnknownCounts: 0,
    echotasticKept: 0,
    // Rows for fisheye_processed_files.csv could not be written yet.
    recordWaiting: false,
    filesTotal: 0,
    // One { file, error, unreadable, cause } per file that exhausted its
    // retries. `file` is set only for a file that could not be read, and
    // `cause` is then the loader's error.
    fileFailures: [],
    // One { type, file, error } per output file that could not be written.
    // `file` is null for the summary CSV, which covers the whole job.
    exportFailures: [],
    jobFinished: false,
    // { file, error } from the most recent failed_to_load_file, kept so the
    // terminal failure for that same file can show the cause.
    lastLoadError: null,
    // The backend's name for why the job failed (job_manager.py), e.g.
    // 'ExportFailed' when files were processed but nothing could be saved.
    errorType: null,
    logEntries: [],
    completed: false,
    cancelled: false,
    error: null,
    done: false,
    connectionWarning: null,
    missing: false,
    datasetSize: null,
    batchSize: null,
  }
}

// HTTP and stream snapshots can arrive out of order. Each replaces the previous counts.
export function applySummary(state, summary) {
  if (!summary || typeof summary.revision !== 'number') return state
  if (state.summaryRevision !== null && summary.revision < state.summaryRevision) return state
  const fileFailures = (summary.file_failures ?? []).map(failure => ({
    file: failure.file ?? null,
    error: failure.error ?? null,
    unreadable: Boolean(failure.unreadable),
    cause: failure.cause ?? null,
  }))
  return {
    ...state,
    summaryRevision: summary.revision,
    filesTotal: summary.files_total ?? 0,
    filesComplete: summary.files_complete ?? 0,
    filesSkipped: summary.files_skipped ?? 0,
    folderFinished: summary.folder_finished ?? 0,
    folderUnknownCounts: summary.folder_unknown_counts ?? 0,
    echotasticKept: summary.echotastic_kept ?? 0,
    recordWaiting: Boolean(summary.record_waiting),
    filesFailed: fileFailures.length,
    fileFailures,
    exportFailures: (summary.export_failures ?? []).map(failure => ({
      type: failure.export_type ?? null,
      file: failure.file ?? null,
      error: failure.error ?? null,
    })),
    jobFinished: Boolean(summary.job_finished),
  }
}

// Pure reducer over the WebSocket progress stream: (state, event) -> next
// state. Events drive the progress bar, the stage label and the log. What
// happened to each file (counts, failures, skipped files) comes only from
// 'summary' messages; see applySummary.
export function applyProgressEvent(state, data) {
  if (data.event === 'summary') {
    return applySummary(state, data.summary)
  }

  if (data.event === '__missing_job') {
    return { ...state, missing: true, connectionWarning: null }
  }
  if (data.event === '__connection_lost') {
    return { ...state, connectionWarning: data.error }
  }

  if (data.event === 'done') {
    const next = { ...state, done: true, detecting: false, connectionWarning: null }
    if (data.status === 'completed') {
      next.stage = 'Complete'
      next.completed = true
    } else if (data.status === 'cancelled') {
      next.stage = 'Cancelled'
      next.cancelled = true
    } else {
      next.stage = 'Failed'
      next.errorType = data.error_type ?? null
      next.error = data.error || 'The job failed, but no reason was reported. Open the log below for details.'
    }
    return next
  }

  const next = applyPipelineEvent(state, data)
  if (!state.done) return next
  // The outcome is already on screen: the job was fetched over HTTP before
  // the stream had sent the log lines it had waiting (see followJob). What
  // arrives now is that log. It is added to the log, and the stage and the
  // progress bar stay as the outcome left them. A summary is not held back
  // (it is handled above): a newer one has the more recent counts, as when
  // a job is cancelled and records a last event on its way out.
  if (next.logEntries === state.logEntries && next.lastLoadError === state.lastLoadError) return state
  return { ...state, lastLoadError: next.lastLoadError, logEntries: next.logEntries }
}

// An event from the pipeline itself: the progress bar, the stage label and
// the log.
function applyPipelineEvent(state, data) {
  // Not shown in the log; the number is in the summary.
  if (data.event === 'files_discovered') {
    return state
  }

  // Detection progress — update the bar only, don't log. The (current/total)
  // in the debug message counts batches, not frames, so convert to a frame
  // count using the batch/dataset size from initialized_dataloader. Last
  // batch may be partial, so clamp to the dataset size rather than
  // overshooting.
  const progress = parseDetectorProgress(data.event)
  if (progress !== null) {
    const { datasetSize, batchSize } = state
    return {
      ...state,
      detecting: true,
      detectPct: progress.pct,
      detectFrames:
        datasetSize && batchSize
          ? { current: Math.min(progress.current * batchSize, datasetSize), total: datasetSize }
          : null,
    }
  }

  let next = state
  let entry = data

  if (data.event === 'failed_to_load_file') {
    next = { ...next, lastLoadError: { file: baseName(data.filepath), error: data.error ?? null } }
  } else if (data.event === 'initialized_dataloader') {
    next = { ...next, lastLoadError: null }
  }

  const isFailure = data.event === 'safe_execution_exception' || data.event === 'safe_execution_failed'
  // Named only when the error itself names the file; see loadFailureFile.
  const failedFile = isFailure ? loadFailureFile(data.error) : null
  const unreadable = isFailure && isLoadFailure(data.error)
  // The loader's own error, if it was logged for this same file.
  const loadCause =
    unreadable && next.lastLoadError && next.lastLoadError.file === failedFile ? next.lastLoadError.error : null

  if (isFailure) {
    entry = { ...data, _file: failedFile }
    if (unreadable) entry._cause = loadCause
  }

  // File completion resets the detection bar for the next file.
  if (data.event === 'processed_file_stats' || data.event === 'no_counts') {
    next = {
      ...next,
      detecting: false,
      detectPct: 0,
      detectFrames: null,
    }
  }

  // A file that exhausted its retries is done being attempted.
  if (data.event === 'safe_execution_failed' && data.function === '_run') {
    next = {
      ...next,
      lastLoadError: null,
      detecting: false,
      detectPct: 0,
      detectFrames: null,
    }
  }

  if (data.event === 'initialized_dataloader') {
    next = {
      ...next,
      detecting: false,
      detectPct: 0,
      detectFrames: null,
      datasetSize: data.dataset_size ?? null,
      batchSize: data.batch_size ?? null,
    }
  }

  if (STAGE_LABELS[data.event]) {
    next = { ...next, stage: STAGE_LABELS[data.event] }
  }

  if (data.level !== 'debug') {
    next = { ...next, logEntries: [...next.logEntries, entry] }
  }

  return next
}

// One line for the job page saying how many files were left out because
// they already had results, or null if none were.
export function skippedFilesMessage(filesSkipped) {
  if (!filesSkipped) return null
  const again = 'start the job again and choose Save to a new folder or Overwrite.'
  return filesSkipped === 1
    ? `Skipped 1 file that was already finished. Its existing results were left as they are. To process it again, ${again}`
    : `Skipped ${filesSkipped.toLocaleString()} files that were already finished. Their existing results were left as they are. To process them again, ${again}`
}

// One line for the job page when the results folder already held finished
// recordings with no counts on record, or null. It is the warning the
// existing-results dialog gives, for a job that started without one.
export function unknownFolderCountsMessage(folderFinished, folderUnknownCounts) {
  if (!folderUnknownCounts) return null
  const finished = folderFinished === 1 ? '1 recording' : `${folderFinished.toLocaleString()} recordings`
  return (
    `${finished} already in the results folder ${folderFinished === 1 ? 'is' : 'are'} finished. ` +
    `Counts are unavailable for ${folderUnknownCounts.toLocaleString()} of them. ` +
    `${folderUnknownCounts === 1 ? 'This 1 is' : `These ${folderUnknownCounts.toLocaleString()} are`} excluded from the folder totals, ` +
    'unless this job processes them again.'
  )
}

// One line for the job page when Echotastic files were left where they
// were, or null.
export function echotasticKeptMessage(echotasticKept) {
  if (!echotasticKept) return null
  return echotasticKept === 1
    ? "Kept 1 Echotastic file where it was, because it may hold an analyst's marks. It was not moved or replaced, and no new Echotastic file was written for that recording."
    : `Kept ${echotasticKept.toLocaleString()} Echotastic files where they were, because they may hold an analyst's marks. They were not moved or replaced, and no new Echotastic file was written for those recordings.`
}

// Shown on the job page when the results folder's record file cannot be
// added to. While the job runs it carries on and tries again with each
// recording. Once it has ended nothing tries again until another job saves
// to the folder: fisheye takes up the rows left in the pending file then.
export function recordWaitingMessage(jobEnded) {
  const problem =
    'FishEye could not add to fisheye_processed_files.csv in the results folder. If it is open in Excel or another program, close it. '
  return jobEnded
    ? problem +
        'Nothing is lost: the missing rows are kept beside it in fisheye_processed_files.pending.csv, and FishEye adds them the next time a job saves results to this folder.'
    : problem +
        'The job carries on and nothing is lost: the missing rows are kept beside it and added as soon as the file can be written.'
}

// filesComplete undercounts successes: the pipeline's per-file stats logging
// is wrapped in a bare except-pass, so a file can succeed and export without
// ever emitting processed_file_stats/no_counts. filesFailed (from the retry
// decorator's terminal safe_execution_failed log) doesn't have that gap, and
// job_finished guarantees every discovered file was attempted — so once
// we've seen it, derive successes from the total instead of counting them
// directly. All four inputs come from the server's summary (applySummary),
// which counts the same events for every viewer.
//
// filesNotCompleted is what is left of the total: files the job had not
// started, and the one it was on, when it stopped early. Because
// filesComplete can undercount, this can be one too high.
export function deriveFileCounts(state) {
  const filesAttempted = state.jobFinished
    ? Math.max(state.filesTotal, state.filesFailed)
    : state.filesComplete + state.filesFailed
  const filesSucceeded = state.jobFinished
    ? Math.max(state.filesTotal - state.filesFailed, 0)
    : state.filesComplete
  const filesNotCompleted = Math.max(state.filesTotal - filesSucceeded - state.filesFailed, 0)
  return { filesAttempted, filesSucceeded, filesNotCompleted }
}

// The backend's name (job_manager.py, INTERRUPTED) for the failure of a job
// that was running when FishEye stopped. Its record holds the progress and
// the files that had been saved by then.
export const INTERRUPTED = 'Interrupted'

// Whether the job page shows the results panel: for a completed job, and
// for two kinds of failed job that still have something to show. One that
// processed its files but could not save anything has counts that exist
// nowhere else. One that was interrupted has the files it had written.
export function showsResults(state) {
  return Boolean(state.completed) || state.errorType === 'ExportFailed' || state.errorType === INTERRUPTED
}

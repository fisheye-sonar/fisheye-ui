import { describe, expect, it } from 'vitest'
import {
  applyProgressEvent,
  applySummary,
  baseName,
  cancelledMessage,
  CONNECTION_LOST_MESSAGE,
  deriveFileCounts,
  describeFileFailure,
  explainLoadFailure,
  exportFileLabel,
  FILE_FAILURE_MAX_LENGTH,
  formatConfigLines,
  formatLogEntry,
  initialProgressState,
  parseDetectorProgress,
  showsResults,
  skippedFilesMessage,
  unknownFolderCountsMessage,
  echotasticKeptMessage,
  recordWaitingMessage,
  summarizeError,
} from './progressUtils'

function run(events) {
  return events.reduce(applyProgressEvent, initialProgressState())
}

// A summary as the backend sends it (job_manager.py, _ProgressQueue.summary).
function summary(changes = {}) {
  return {
    revision: 0,
    files_total: 0,
    files_complete: 0,
    files_skipped: 0,
    job_finished: false,
    file_failures: [],
    export_failures: [],
    ...changes,
  }
}

// What the page shows about the job's files.
function fileState(state) {
  const { filesTotal, filesComplete, filesFailed, filesSkipped, jobFinished } = state
  return { filesTotal, filesComplete, filesFailed, filesSkipped, jobFinished }
}

describe('parseDetectorProgress', () => {
  it('parses a detector progress debug message', () => {
    expect(parseDetectorProgress('Progress: 42.5% (17/40)')).toEqual({
      pct: 42.5,
      current: 17,
      total: 40,
    })
  })

  it('returns null for unrelated messages', () => {
    expect(parseDetectorProgress('job_started')).toBeNull()
  })

  it('returns null for undefined input', () => {
    expect(parseDetectorProgress(undefined)).toBeNull()
  })
})

describe('baseName', () => {
  it('returns the last segment of a POSIX path', () => {
    expect(baseName('/data/clips/clipA.aris')).toBe('clipA.aris')
  })

  it('returns the last segment of a Windows path', () => {
    expect(baseName('C:\\data\\clips\\clipA.aris')).toBe('clipA.aris')
  })

  it('returns null when there is no path', () => {
    expect(baseName(undefined)).toBeNull()
    expect(baseName('')).toBeNull()
  })
})

describe('summarizeError', () => {
  it('collapses a multi-line exception onto one line', () => {
    expect(summarizeError('CUDA out of memory.\n  Tried to allocate 2.00 GiB')).toBe(
      'CUDA out of memory. Tried to allocate 2.00 GiB'
    )
  })

  it('truncates long text with an ellipsis', () => {
    const text = summarizeError('x'.repeat(500), 50)
    expect(text).toHaveLength(50)
    expect(text.endsWith('…')).toBe(true)
  })

  it('returns an empty string for a missing error', () => {
    expect(summarizeError(null)).toBe('')
  })
})

describe('formatConfigLines', () => {
  it('returns an empty array when there is no config yet', () => {
    expect(formatConfigLines(null)).toEqual([])
  })

  it('shows only the name of a Windows input path, as the event lines do', () => {
    const [inputLine] = formatConfigLines({ input_path: 'C:\\data\\clips\\clipA.aris' })
    expect(inputLine).toBe('Input file/folder: clipA.aris')
    expect(formatConfigLines({ input_path: 'C:\\data\\clips\\' })[0]).toBe('Input file/folder: clips')
    expect(formatConfigLines({})[0]).toBe('Input file/folder: —')
  })

  it('formats the key fields from a job config', () => {
    const lines = formatConfigLines({
      input_path: '/data/clips/clipA.aris',
      output_dir: '/data/out',
      upstream_direction: 'left',
      distance_offset: 1.5,
      export_options: ['summary_csv', 'fc'],
      platform: { model: { weights: 'cfc_detect_yolov5s_v1.pt', device: 'cuda:0' } },
    })
    expect(lines).toEqual([
      'Input file/folder: clipA.aris',
      'Results folder: /data/out',
      'Model weights: cfc_detect_yolov5s_v1.pt',
      'Device: NVIDIA GPU (CUDA)',
      'Upstream direction: left',
      'Distance offset: 1.5 m',
      'Export options: Summary CSV, FC',
    ])
  })

  it('falls back to "same folder as input" when output_dir is unset', () => {
    const lines = formatConfigLines({ input_path: '/a/b.aris', platform: {} })
    expect(lines).toContain('Results folder: same folder as input')
  })
})

describe('formatLogEntry', () => {
  it('formats a known event', () => {
    expect(formatLogEntry({ event: 'initialized_tracker' })).toBe('Tracker ready')
  })

  it('prefers the message field of an unknown event over its internal name', () => {
    expect(
      formatLogEntry({
        event: 'invalid_model_type',
        message: 'Length estimator will not be used. Default lengths to 0.',
      })
    ).toBe('Length estimator will not be used. Default lengths to 0.')
  })

  it('never prints the raw name of an unknown event', () => {
    expect(formatLogEntry({ event: 'some_new_event' })).toBe('Some new event')
  })

  it('shows a free-text event as written', () => {
    expect(formatLogEntry({ event: 'No tracks available for counting.' })).toBe(
      'No tracks available for counting.'
    )
    // a free-text event keeps its own wording even if it also has a message
    expect(formatLogEntry({ event: 'Resetting start_frame to 0 and end_frame to 120.', message: 'x' })).toBe(
      'Resetting start_frame to 0 and end_frame to 120.'
    )
  })

  it('does not throw on an event with no name', () => {
    expect(formatLogEntry({})).toBe('Unrecognized event')
    expect(formatLogEntry({ message: 'something happened' })).toBe('something happened')
  })

  it('explains that an unmeasured length is written as 0', () => {
    expect(formatLogEntry({ event: 'no_weights_provided', message: 'Length estimator will not be used. Default lengths to 0.' })).toBe(
      'Fish lengths are not measured (no length model is set up) · lengths are written as 0'
    )
  })

  it('labels the model download', () => {
    expect(formatLogEntry({ event: 'downloading_weights', weights_file: 'cfc_detect_yolov5m_v0.pt' })).toBe(
      'Downloading model weights (cfc_detect_yolov5m_v0.pt) · this can take a few minutes'
    )
  })

  it('reads the file name from a Windows path', () => {
    expect(formatLogEntry({ event: 'no_counts', file_path: 'C:\\data\\clipA.aris' })).toBe(
      'No fish detected · clipA.aris'
    )
  })

  it('has a readable label for every event the pipeline is known to send', () => {
    const known = [
      'job_started', 'downloading_weights', 'weights_downloaded', 'initialized_detector',
      'initialized_dataloader', 'initialized_tracker', 'initialized_counter',
      'processed_file_stats', 'no_counts', 'length_estimation_complete', 'skip_length_estimation',
      'no_weights_provided', 'weights_path_not_found', 'initialized_length_estimator',
      'length_estimator_weights_loaded', 'failed_to_initialize_estimator',
      'exported_detailed_csv', 'exported_summary_csv', 'exported_fc_txt', 'exported_mot_txt',
      'exported_echotastic_txt', 'exported_xml', 'no_data_to_export',
      'safe_execution_exception', 'safe_execution_failed', 'job_finished',
      'params_json_write_failed', 'job_persist_failed',
    ]
    for (const event of known) {
      const text = formatLogEntry({ event })
      expect(text, event).not.toBe(event)
      expect(text, event).not.toMatch(/_/)
    }
  })

  it('shows the exception text on a retry', () => {
    expect(
      formatLogEntry({
        event: 'safe_execution_exception',
        attempt: 2,
        error: 'CUDA out of memory',
      })
    ).toBe('A file failed on attempt 2 · CUDA out of memory')
  })

  it('shows the exception text on a terminal failure', () => {
    expect(
      formatLogEntry({
        event: 'safe_execution_failed',
        retries: 3,
        error: 'CUDA out of memory',
      })
    ).toBe('A file failed after 3 attempts and was skipped · CUDA out of memory')
  })

  it('names a file that was not tried because its results could not be saved', () => {
    expect(
      formatLogEntry({
        event: 'safe_execution_failed',
        function: '_run',
        file: 'a.aris',
        retries: 0,
        error: 'a file named a.txt is already there',
      })
    ).toBe('a.aris was not processed · a file named a.txt is already there')
  })

  it('says which file it was when the engine names it afterwards', () => {
    expect(formatLogEntry({ event: 'recording_failed', file: '/data/a.aris', error: 'CUDA out of memory' })).toBe(
      'The file that failed was a.aris'
    )
  })

  it('reports a write that failed on one attempt as that, not as a lost file', () => {
    expect(
      formatLogEntry({ event: 'export_attempt_failed', export_type: 'detailed_csv', error: 'No space left on device' })
    ).toMatch(/^Could not write the .+ on this attempt · No space left on device$/)
  })

  it('still reads sensibly when the reason is unknown', () => {
    expect(formatLogEntry({ event: 'safe_execution_exception', attempt: 1 })).toBe(
      'A file failed on attempt 1'
    )
    expect(formatLogEntry({ event: 'safe_execution_failed' })).toBe(
      'A file failed after 3 attempts and was skipped'
    )
  })

  it('names a file that could not be read, which the error itself identifies', () => {
    expect(
      formatLogEntry({ event: 'safe_execution_exception', attempt: 1, error: 'Could not load /data/clipB.aris', _file: 'clipB.aris' })
    ).toBe('clipB.aris could not be read (attempt 1)')
    expect(formatLogEntry({ event: 'safe_execution_failed', error: 'Could not load /data/clipB.aris' })).toBe(
      'A file could not be read after 3 attempts and was skipped'
    )
  })

  it('explains a skipped file instead of printing FC_txt_exists_already', () => {
    expect(formatLogEntry({ event: 'FC_txt_exists_already', file: 'clipA.aris' })).toBe(
      'Skipped clipA.aris · already processed (its results are in the results folder)'
    )
  })

  it('includes the detector version when present', () => {
    expect(formatLogEntry({ event: 'job_started', detector_version: 'v3' })).toBe(
      'Job started · detector v3'
    )
  })
})

describe('applyProgressEvent', () => {
  it('sets stage from STAGE_LABELS and logs non-debug events', () => {
    const state = run([{ event: 'initialized_tracker', level: 'info' }])
    expect(state.stage).toBe('Tracking')
    expect(state.logEntries).toHaveLength(1)
  })

  it('does not log debug-level events', () => {
    const state = run([{ event: 'initialized_tracker', level: 'debug' }])
    expect(state.logEntries).toHaveLength(0)
  })

  it('tracks detection progress as a fraction of frames once dataset/batch size are known', () => {
    const state = run([
      { event: 'initialized_dataloader', level: 'info', dataset_size: 100, batch_size: 10 },
      { event: 'Progress: 20.0% (2/10)', level: 'debug' },
    ])
    expect(state.detecting).toBe(true)
    expect(state.detectPct).toBe(20)
    expect(state.detectFrames).toEqual({ current: 20, total: 100 })
  })

  it('clamps detection frame count to the dataset size on a partial final batch', () => {
    const state = run([
      { event: 'initialized_dataloader', level: 'info', dataset_size: 95, batch_size: 10 },
      { event: 'Progress: 100.0% (10/10)', level: 'debug' },
    ])
    expect(state.detectFrames).toEqual({ current: 95, total: 95 })
  })

  it('resets the detection bar when a file completes', () => {
    const state = run([
      { event: 'initialized_dataloader', level: 'debug', dataset_size: 100, batch_size: 10 },
      { event: 'Progress: 50.0% (5/10)', level: 'debug' },
      { event: 'processed_file_stats', level: 'info', num_counts: 3 },
    ])
    expect(state.detecting).toBe(false)
    expect(state.detectPct).toBe(0)
    expect(state.detectFrames).toBeNull()
    // processed_file_stats also falls through to update stage and log, same
    // event, not an early return.
    expect(state.stage).toBe('Processing')
    expect(state.logEntries).toHaveLength(1)
  })

  it('does not count files from the events themselves', () => {
    // Each event goes to one viewer only, and none of them arrive again
    // after a reload, so adding them up gave a page part of the picture.
    // The counts come from the summary alone.
    const state = run([
      { event: 'FC_txt_exists_already', level: 'warning', file: 'old.aris' },
      { event: 'files_discovered', num_files: 3 },
      { event: 'initialized_dataloader', level: 'info', filepath: '/data/clipA.aris' },
      { event: 'processed_file_stats', level: 'info', num_counts: 3 },
      { event: 'no_counts', level: 'warning', file_path: '/data/clipB.aris' },
      { event: 'export_failed', level: 'error', export_type: 'fc', error: 'Permission denied' },
      { event: 'safe_execution_exception', level: 'warning', function: '_run', attempt: 1, error: 'boom' },
      { event: 'safe_execution_failed', level: 'error', function: '_run', retries: 3, error: 'boom' },
      { event: 'job_finished', level: 'info', duration_sec: 3 },
    ])
    expect(fileState(state)).toEqual(fileState(initialProgressState()))
    expect(state.fileFailures).toEqual([])
    expect(state.exportFailures).toEqual([])
    // They still reach the log, the stage label and the progress bar.
    expect(state.logEntries).toHaveLength(8)
    expect(state.stage).toBe('Finishing')
  })

  it('records why a file failed, without guessing which file it was', () => {
    const state = run([
      { event: 'initialized_dataloader', level: 'info', filepath: '/data/clipA.aris' },
      { event: 'safe_execution_exception', level: 'error', function: '_run', attempt: 1, error: 'boom' },
      { event: 'safe_execution_exception', level: 'error', function: '_run', attempt: 2, error: 'boom' },
      { event: 'safe_execution_exception', level: 'error', function: '_run', attempt: 3, error: 'boom' },
      { event: 'safe_execution_failed', level: 'error', function: '_run', retries: 3, error: 'boom' },
    ])
    expect(state.logEntries.slice(1).map(formatLogEntry)).toEqual([
      'A file failed on attempt 1 · boom',
      'A file failed on attempt 2 · boom',
      'A file failed on attempt 3 · boom',
      'A file failed after 3 attempts and was skipped · boom',
    ])
  })

  it('does not blame the previous file when the next one fails before it opens', () => {
    // fisheye validates a file's frames and reads its metadata before it
    // logs initialized_dataloader, so a failure there arrives with the last
    // file to open still being the one before.
    const state = run([
      { event: 'initialized_dataloader', level: 'info', filepath: '/data/clipA.aris' },
      { event: 'no_counts', level: 'warning' },
      { event: 'exported_fc_txt', level: 'info' },
      { event: 'safe_execution_exception', level: 'error', function: '_run', attempt: 1, error: 'bad header' },
      { event: 'safe_execution_failed', level: 'error', function: '_run', retries: 3, error: 'bad header' },
    ])
    expect(state.logEntries.map(formatLogEntry).join('\n')).not.toMatch(/clipA\.aris (?:failed|could not)/)
  })

  it('takes an unreadable file\'s name from the error, not from the last file opened', () => {
    const state = run([
      { event: 'initialized_dataloader', level: 'info', filepath: '/data/clipA.aris' },
      { event: 'no_counts', level: 'warning' },
      { event: 'failed_to_load_file', level: 'error', filepath: 'C:\\data\\clipB.aris', error: 'bad header' },
      { event: 'safe_execution_failed', level: 'error', function: '_run', retries: 3, error: 'Could not load C:\\data\\clipB.aris' },
    ])
    expect(formatLogEntry(state.logEntries.at(-1))).toBe(
      'clipB.aris could not be read after 3 attempts and was skipped · bad header'
    )
  })

  it('does not give an unreadable file the loader error of a different file', () => {
    const state = run([
      { event: 'failed_to_load_file', level: 'error', filepath: '/data/clipA.aris', error: 'bad header' },
      { event: 'safe_execution_failed', level: 'error', function: '_run', retries: 3, error: 'Could not load /data/clipB.aris' },
    ])
    expect(formatLogEntry(state.logEntries.at(-1))).toBe(
      'clipB.aris could not be read after 3 attempts and was skipped'
    )
  })

  it('labels a file that could not be opened with its own name, not the previous file\'s', () => {
    const state = run([
      { event: 'initialized_dataloader', level: 'info', filepath: '/data/clipA.aris' },
      { event: 'processed_file_stats', level: 'info', num_counts: 2 },
      { event: 'failed_to_load_file', level: 'error', filepath: '/data/clipB.aris', error: 'bad header' },
      { event: 'safe_execution_failed', level: 'error', function: '_run', retries: 3, error: 'Could not load /data/clipB.aris' },
    ])
    expect(formatLogEntry(state.logEntries.at(-1))).toMatch(/^clipB\.aris could not be read after 3 attempts/)
  })

  it('gives an unreadable file a clear message with the loader\'s cause', () => {
    const attempt = n => [
      { event: 'failed_to_load_file', level: 'error', filepath: '/data/clipB.aris', error: 'unpack requires a buffer of 4 bytes', exc_info: true },
      { event: 'safe_execution_exception', level: 'error', function: '_run', attempt: n, error: 'Could not load /data/clipB.aris' },
    ]
    const state = run([
      ...attempt(1),
      ...attempt(2),
      ...attempt(3),
      { event: 'safe_execution_failed', level: 'error', function: '_run', retries: 3, error: 'Could not load /data/clipB.aris' },
    ])

    expect(state.logEntries.map(formatLogEntry)).toEqual([
      'Could not read clipB.aris · unpack requires a buffer of 4 bytes',
      'clipB.aris could not be read (attempt 1)',
      'Could not read clipB.aris · unpack requires a buffer of 4 bytes',
      'clipB.aris could not be read (attempt 2)',
      'Could not read clipB.aris · unpack requires a buffer of 4 bytes',
      'clipB.aris could not be read (attempt 3)',
      'clipB.aris could not be read after 3 attempts and was skipped · unpack requires a buffer of 4 bytes',
    ])
    // The failure list itself comes from the summary.
    const failure = {
      file: 'clipB.aris',
      error: 'Could not load /data/clipB.aris',
      unreadable: true,
      cause: 'unpack requires a buffer of 4 bytes',
    }
    const listed = applySummary(state, summary({ revision: 1, file_failures: [failure] })).fileFailures
    expect(listed).toEqual([failure])
    expect(describeFileFailure(listed[0])).toBe(
      'the file could not be read. It may be damaged or incomplete (for example a recording that was cut short, or a copy that did not finish), or it may not be an ARIS or DIDSON recording. Cause: unpack requires a buffer of 4 bytes'
    )
  })

  it('copes with a loader error that has no text', () => {
    // What fisheye sends for a file that is not a sonar recording at all.
    const state = run([
      { event: 'failed_to_load_file', level: 'error', filepath: '/data/notes.aris', error: '', exc_info: true },
      { event: 'safe_execution_failed', level: 'error', function: '_run', retries: 3, error: 'Could not load /data/notes.aris' },
    ])
    expect(state.logEntries.map(formatLogEntry)).toEqual([
      'Could not read notes.aris · the file reader gave no reason',
      'notes.aris could not be read after 3 attempts and was skipped',
    ])
    expect(
      describeFileFailure({ file: 'notes.aris', error: 'Could not load /data/notes.aris', unreadable: true, cause: '' })
    ).toBe(
      'the file could not be read. It may be damaged or incomplete (for example a recording that was cut short, or a copy that did not finish), or it may not be an ARIS or DIDSON recording.'
    )
  })

  it('does not blame a load error for a failure after the file opened on a retry', () => {
    const state = run([
      { event: 'failed_to_load_file', level: 'error', filepath: '/data/clipB.aris', error: 'Input/output error' },
      { event: 'safe_execution_exception', level: 'error', function: '_run', attempt: 1, error: 'Could not load /data/clipB.aris' },
      { event: 'initialized_dataloader', level: 'info', filepath: '/data/clipB.aris' },
      { event: 'safe_execution_exception', level: 'error', function: '_run', attempt: 2, error: 'CUDA out of memory' },
      { event: 'safe_execution_exception', level: 'error', function: '_run', attempt: 3, error: 'CUDA out of memory' },
      { event: 'safe_execution_failed', level: 'error', function: '_run', retries: 3, error: 'CUDA out of memory' },
    ])
    expect(formatLogEntry(state.logEntries.at(-1))).toBe(
      'A file failed after 3 attempts and was skipped · CUDA out of memory'
    )
  })

  it('logs each skipped file', () => {
    const state = run([
      { event: 'FC_txt_exists_already', level: 'warning', file: 'clipA.aris' },
      { event: 'FC_txt_exists_already', level: 'warning', file: 'clipB.aris' },
      { event: 'files_discovered', num_files: 3 },
    ])
    expect(state.logEntries).toHaveLength(2)
  })

  it('keeps files_discovered out of the log and the stage label', () => {
    const state = run([{ event: 'files_discovered', num_files: 5 }])
    expect(state.logEntries).toHaveLength(0)
    expect(state.stage).toBe('Connecting')
  })

  it('shows the finishing stage on job_finished without altering completion status', () => {
    const state = run([{ event: 'job_finished', level: 'info', duration_sec: 12.4 }])
    expect(state.completed).toBe(false)
    expect(state.stage).toBe('Finishing')
  })

  it('a completed done event sets stage/completed and stops detecting', () => {
    const state = run([
      { event: 'initialized_dataloader', level: 'info', dataset_size: 100, batch_size: 10 },
      { event: 'Progress: 50.0% (5/10)', level: 'debug' },
      { event: 'done', status: 'completed' },
    ])
    expect(state.stage).toBe('Complete')
    expect(state.completed).toBe(true)
    expect(state.detecting).toBe(false)
    expect(state.done).toBe(true)
  })

  it('a cancelled done event sets cancelled', () => {
    const state = run([{ event: 'done', status: 'cancelled' }])
    expect(state.stage).toBe('Cancelled')
    expect(state.cancelled).toBe(true)
  })

  it('a failed done event sets the error message', () => {
    const state = run([{ event: 'done', status: 'failed', error: 'pipeline exploded' }])
    expect(state.stage).toBe('Failed')
    expect(state.error).toBe('pipeline exploded')
  })

  it('a failed done event with no error says that no reason was reported', () => {
    const state = run([{ event: 'done', status: 'failed' }])
    expect(state.error).toBe('The job failed, but no reason was reported. Open the log below for details.')
    expect(run([{ event: 'done', status: 'failed', error: '' }]).error).toBe(state.error)
  })

  it('after the outcome, later events only add to the log', () => {
    // A job fetched over HTTP shows its outcome before the stream has sent
    // the log lines it had waiting.
    const state = run([
      { event: 'done', status: 'failed', error: 'None of the 2 files could be processed.', error_type: 'AllFilesFailed' },
      { event: 'initialized_dataloader', level: 'info', dataset_size: 100, batch_size: 10 },
      { event: 'Progress: 50.0% (5/10)', level: 'debug' },
      { event: 'failed_to_load_file', level: 'error', filepath: '/data/clipB.aris', error: 'unpack requires a buffer' },
      { event: 'safe_execution_failed', level: 'error', function: '_run', retries: 3, error: 'Could not load /data/clipB.aris' },
      { event: 'job_finished', level: 'info', duration_sec: 3 },
    ])
    expect(state).toMatchObject({
      done: true,
      stage: 'Failed',
      detecting: false,
      detectPct: 0,
      errorType: 'AllFilesFailed',
      error: 'None of the 2 files could be processed.',
    })
    expect(state.logEntries.map(entry => entry.event)).toEqual([
      'initialized_dataloader',
      'failed_to_load_file',
      'safe_execution_failed',
      'job_finished',
    ])
    // A late log line is still labelled with its file and cause.
    expect(formatLogEntry(state.logEntries[2])).toBe(
      'clipB.aris could not be read after 3 attempts and was skipped · unpack requires a buffer'
    )
  })

  it('after the outcome, a newer summary still updates the counts and nothing else', () => {
    const before = run([
      { event: 'summary', summary: summary({ revision: 4, files_total: 3, files_complete: 1 }) },
      { event: 'done', status: 'cancelled' },
    ])
    const after = applyProgressEvent(before, {
      event: 'summary',
      summary: summary({ revision: 5, files_total: 3, files_complete: 2 }),
    })
    expect(after).toMatchObject({ done: true, cancelled: true, stage: 'Cancelled', filesComplete: 2, summaryRevision: 5 })
    // An older one is ignored, as before the outcome.
    expect(applyProgressEvent(after, { event: 'summary', summary: summary({ revision: 4, files_complete: 1 }) })).toBe(after)
  })

  it('after the outcome, an event that is not logged leaves the state as it is', () => {
    const before = run([{ event: 'done', status: 'completed' }])
    expect(applyProgressEvent(before, { event: 'Progress: 50.0% (5/10)', level: 'debug' })).toBe(before)
    expect(applyProgressEvent(before, { event: 'files_discovered', num_files: 2 })).toBe(before)
  })

  it('a dropped connection warns without failing the job', () => {
    const state = run([
      { event: 'initialized_tracker', level: 'info' },
      { event: '__connection_lost', error: CONNECTION_LOST_MESSAGE },
    ])
    expect(state.error).toBeNull()
    expect(state.connectionWarning).toBe(CONNECTION_LOST_MESSAGE)
    // Says what to do, not just what happened.
    expect(state.connectionWarning).toMatch(/restart/)
    expect(state.connectionWarning).toMatch(/reload this page/)
    expect(state.stage).toBe('Tracking')
    expect(state.completed).toBe(false)
    expect(state.cancelled).toBe(false)
    expect(state.done).toBe(false)
  })

  it('shows the model download as its own stage', () => {
    const state = run([{ event: 'downloading_weights', level: 'info', weights_file: 'w.pt' }])
    expect(state.stage).toBe('Downloading model')
  })

  it('passes through an unknown event type without throwing', () => {
    const state = run([{ event: 'some_future_event_we_dont_know_about', level: 'info' }])
    expect(state.stage).toBe('Connecting')
    expect(state.logEntries).toHaveLength(1)
  })
})

describe('applySummary', () => {
  const MIXED = summary({
    revision: 5,
    files_total: 3,
    files_complete: 1,
    files_skipped: 2,
    job_finished: true,
    file_failures: [
      { file: null, error: 'CUDA out of memory', unreadable: false, cause: null },
      { file: 'clipC.aris', error: 'Could not load /data/clipC.aris', unreadable: true, cause: 'bad header' },
    ],
  })

  it('shows what the summary says happened to each file', () => {
    const state = applySummary(initialProgressState(), MIXED)
    expect(fileState(state)).toEqual({
      filesTotal: 3,
      filesComplete: 1,
      filesFailed: 2,
      filesSkipped: 2,
      jobFinished: true,
    })
    expect(state.fileFailures).toEqual([
      { file: null, error: 'CUDA out of memory', unreadable: false, cause: null },
      { file: 'clipC.aris', error: 'Could not load /data/clipC.aris', unreadable: true, cause: 'bad header' },
    ])
    expect(state.summaryRevision).toBe(5)
  })

  it('arrives through the reducer as a summary event', () => {
    const state = run([{ event: 'summary', summary: MIXED }])
    expect(state.filesFailed).toBe(2)
    // Not something to show in the log.
    expect(state.logEntries).toEqual([])
    expect(state.stage).toBe('Connecting')
  })

  it('replaces the counts and does not add to them', () => {
    const once = applySummary(initialProgressState(), MIXED)
    const twice = applySummary(once, MIXED)
    expect(fileState(twice)).toEqual(fileState(once))
    expect(twice.fileFailures).toHaveLength(2)

    const next = applySummary(twice, summary({ revision: 6, files_total: 3, files_complete: 2 }))
    expect(fileState(next)).toEqual({
      filesTotal: 3,
      filesComplete: 2,
      filesFailed: 0,
      filesSkipped: 0,
      jobFinished: false,
    })
    expect(next.fileFailures).toEqual([])
  })

  it('ignores an older summary that arrives after a newer one', () => {
    // A slow answer to the first GET /jobs/{id} can arrive after the
    // stream has already sent a newer summary.
    const newer = applySummary(initialProgressState(), summary({ revision: 7, files_total: 4, files_complete: 3 }))
    const after = applySummary(newer, summary({ revision: 2, files_total: 4, files_complete: 1 }))
    expect(after).toBe(newer)
    expect(after.filesComplete).toBe(3)
  })

  it('accepts a summary of the same revision', () => {
    const first = applySummary(initialProgressState(), summary({ revision: 3, files_total: 2 }))
    expect(applySummary(first, summary({ revision: 3, files_total: 2 })).filesTotal).toBe(2)
  })

  it('accepts revision 0 as the first summary', () => {
    const state = applySummary(initialProgressState(), summary({ revision: 0 }))
    expect(state.summaryRevision).toBe(0)
  })

  it('leaves the rest of the page state alone', () => {
    const before = run([
      { event: 'initialized_dataloader', level: 'info', filepath: '/data/clipA.aris', dataset_size: 100, batch_size: 10 },
      { event: 'Progress: 50.0% (5/10)', level: 'debug' },
    ])
    const after = applySummary(before, MIXED)
    expect(after.detectPct).toBe(50)
    expect(after.stage).toBe(before.stage)
    expect(after.logEntries).toBe(before.logEntries)
  })

  it('ignores a missing or malformed summary', () => {
    const state = initialProgressState()
    expect(applySummary(state, null)).toBe(state)
    expect(applySummary(state, undefined)).toBe(state)
    expect(applySummary(state, {})).toBe(state)
    expect(run([{ event: 'summary' }]).summaryRevision).toBeNull()
  })

  it('copes with a summary that has no lists', () => {
    const state = applySummary(initialProgressState(), { revision: 1, files_total: 2 })
    expect(state.fileFailures).toEqual([])
    expect(state.exportFailures).toEqual([])
    expect(state.filesFailed).toBe(0)
  })

  it('counts a file whose completion event went missing as successful once the job has finished', () => {
    // fisheye sometimes leaves out a file's completion event. Two files,
    // one completion event, no failures: both succeeded.
    const state = applySummary(
      initialProgressState(),
      summary({ revision: 4, files_total: 2, files_complete: 1, job_finished: true })
    )
    expect(deriveFileCounts(state)).toEqual({ filesAttempted: 2, filesSucceeded: 2, filesNotCompleted: 0 })
  })

  it('counts only the completion events seen while the job is still running', () => {
    const state = applySummary(initialProgressState(), summary({ revision: 4, files_total: 2, files_complete: 1 }))
    expect(deriveFileCounts(state).filesSucceeded).toBe(1)
  })
})

describe('explainLoadFailure', () => {
  it('recognizes a file that is no longer there', () => {
    expect(explainLoadFailure("[Errno 2] No such file or directory: '/Volumes/SONAR/clip.aris'")).toMatch(/not found/)
    expect(explainLoadFailure('[WinError 3] The system cannot find the path specified')).toMatch(/not found/)
  })

  it('recognizes a permissions problem', () => {
    expect(explainLoadFailure('[Errno 13] Permission denied')).toMatch(/permission/)
    expect(explainLoadFailure('[WinError 5] Access is denied')).toMatch(/permission/)
  })

  it('recognizes a drive or network share dropping out', () => {
    expect(explainLoadFailure('[Errno 5] Input/output error')).toMatch(/stopped responding/)
    expect(explainLoadFailure('[WinError 64] The specified network name is no longer available')).toMatch(/stopped responding/)
  })

  it('otherwise suggests the file is damaged or incomplete', () => {
    expect(explainLoadFailure('unpack requires a buffer of 4 bytes')).toMatch(/damaged or incomplete/)
    expect(explainLoadFailure(null)).toMatch(/damaged or incomplete/)
  })
})

describe('describeFileFailure', () => {
  it('shows the exception text for an ordinary failure', () => {
    expect(describeFileFailure({ file: 'a.aris', error: 'boom', unreadable: false })).toBe('boom')
  })

  it('shows a long reason whole, with what to do at the end of it', () => {
    const reason =
      'FishEye did not save the results of this recording: it would have to write 2026-07-01_120000.txt in ' +
      'D:\\Sonar\\Kenai 2026\\results, and a file of that name is already there that FishEye cannot tell is ' +
      'one of its own results. Nothing in the folder was changed. Move or rename that file, or choose a ' +
      'different results folder, and process the recording again.'
    expect(reason.length).toBeGreaterThan(300)
    expect(describeFileFailure({ file: '2026-07-01_120000.aris', error: reason })).toBe(reason)
  })

  it('still puts a long reason on one line', () => {
    const reason = `${'The results folder could not be changed.\n  '.repeat(10)}Do not delete .fisheye_journal.json.`
    const shown = describeFileFailure({ file: 'a.aris', error: reason })
    expect(shown).not.toMatch(/\n/)
    expect(shown.endsWith('Do not delete .fisheye_journal.json.')).toBe(true)
  })

  it('cuts off a reason far longer than any written for the user', () => {
    const shown = describeFileFailure({ file: 'a.aris', error: 'x'.repeat(FILE_FAILURE_MAX_LENGTH * 2) })
    expect(shown).toHaveLength(FILE_FAILURE_MAX_LENGTH)
    expect(shown.endsWith('…')).toBe(true)
  })

  it('says so when no reason was reported', () => {
    expect(describeFileFailure({ file: 'a.aris', error: null })).toBe('no reason was reported. See the log below.')
  })

  it('still explains an unreadable file when the loader gave no cause', () => {
    expect(describeFileFailure({ file: 'a.aris', error: 'Could not load a.aris', unreadable: true, cause: null })).toBe(
      'the file could not be read. It may be damaged or incomplete (for example a recording that was cut short, or a copy that did not finish), or it may not be an ARIS or DIDSON recording.'
    )
  })
})

describe('skippedFilesMessage', () => {
  it('is null when nothing was skipped', () => {
    expect(skippedFilesMessage(0)).toBeNull()
  })

  it('says how many files were skipped and why', () => {
    expect(skippedFilesMessage(1)).toBe(
      'Skipped 1 file that was already finished. Its existing results were left as they are. To process it again, start the job again and choose Save to a new folder or Overwrite.'
    )
    expect(skippedFilesMessage(12)).toBe(
      'Skipped 12 files that were already finished. Their existing results were left as they are. To process them again, start the job again and choose Save to a new folder or Overwrite.'
    )
  })
})

describe('deriveFileCounts', () => {
  it('before job_finished, successes come straight from filesComplete', () => {
    const state = { ...initialProgressState(), filesComplete: 2, filesFailed: 1, filesTotal: 5, jobFinished: false }
    expect(deriveFileCounts(state)).toEqual({ filesAttempted: 3, filesSucceeded: 2, filesNotCompleted: 2 })
  })

  it('after job_finished, successes are derived from the total minus failures', () => {
    // filesComplete undercounts (a success that never logged processed_file_stats),
    // so once job_finished is true, filesTotal - filesFailed is trusted instead.
    const state = { ...initialProgressState(), filesComplete: 2, filesFailed: 1, filesTotal: 5, jobFinished: true }
    expect(deriveFileCounts(state)).toEqual({ filesAttempted: 5, filesSucceeded: 4, filesNotCompleted: 0 })
  })

  it('never returns a negative success count', () => {
    const state = { ...initialProgressState(), filesComplete: 0, filesFailed: 5, filesTotal: 2, jobFinished: true }
    expect(deriveFileCounts(state)).toEqual({ filesAttempted: 5, filesSucceeded: 0, filesNotCompleted: 0 })
  })

  it('counts what an interrupted job did not complete, including the file it was on', () => {
    // As the page has it after a restart: the saved summary, then the outcome.
    const state = run([
      { event: 'summary', summary: summary({ revision: 7, files_total: 6, files_complete: 2 }) },
      { event: 'done', status: 'failed', error: 'This job was interrupted…', error_type: 'Interrupted' },
    ])
    expect(deriveFileCounts(state)).toEqual({ filesAttempted: 2, filesSucceeded: 2, filesNotCompleted: 4 })
  })

  it('does not count a failed file as not completed', () => {
    const state = { ...initialProgressState(), filesComplete: 2, filesFailed: 1, filesTotal: 6, jobFinished: false }
    expect(deriveFileCounts(state).filesNotCompleted).toBe(3)
  })

  it('has nothing left over when the total is not known', () => {
    const state = { ...initialProgressState(), filesComplete: 2, filesTotal: 0 }
    expect(deriveFileCounts(state).filesNotCompleted).toBe(0)
  })
})

describe('showsResults', () => {
  const done = fields => run([{ event: 'done', ...fields }])

  it('shows the results of a completed job', () => {
    expect(showsResults(done({ status: 'completed' }))).toBe(true)
  })

  it('shows them for a job that processed its files but could not save anything', () => {
    expect(showsResults(done({ status: 'failed', error: 'x', error_type: 'ExportFailed' }))).toBe(true)
  })

  it('shows them for a job that was interrupted, which has the files it had written', () => {
    expect(showsResults(done({ status: 'failed', error: 'x', error_type: 'Interrupted' }))).toBe(true)
  })

  it('does not show them for any other failure, a cancelled job or a running one', () => {
    expect(showsResults(done({ status: 'failed', error: 'x', error_type: 'AllFilesFailed' }))).toBe(false)
    expect(showsResults(done({ status: 'failed', error: 'x' }))).toBe(false)
    expect(showsResults(done({ status: 'cancelled' }))).toBe(false)
    expect(showsResults(initialProgressState())).toBe(false)
  })
})

describe('exportFileLabel', () => {
  it('names each export type in plain words', () => {
    expect(exportFileLabel('summary_csv')).toBe('summary CSV')
    expect(exportFileLabel('fc')).toBe('FC (ARISFish count) file')
  })

  it('falls back to the raw type for one it does not know', () => {
    expect(exportFileLabel('parquet')).toBe('parquet file')
    expect(exportFileLabel(undefined)).toBe('output file')
  })
})

describe('export failures', () => {
  const loaded = name => ({
    event: 'initialized_dataloader',
    level: 'info',
    filepath: `/data/in/${name}`,
    dataset_size: 10,
    batch_size: 5,
  })
  const failed = (type, error = "[Errno 13] Permission denied: '/data/out/x.csv'") => ({
    event: 'export_failed',
    level: 'error',
    export_type: type,
    error,
  })

  it('takes the list of failed writes from the summary', () => {
    const state = run([
      {
        event: 'summary',
        summary: summary({
          revision: 2,
          export_failures: [
            { export_type: 'detailed_csv', file: 'clipA.aris', error: "[Errno 13] Permission denied: '/data/out/x.csv'" },
            { export_type: 'summary_csv', file: null, error: 'No space left on device' },
          ],
        }),
      },
    ])
    expect(state.exportFailures).toEqual([
      { type: 'detailed_csv', file: 'clipA.aris', error: "[Errno 13] Permission denied: '/data/out/x.csv'" },
      { type: 'summary_csv', file: null, error: 'No space left on device' },
    ])
  })

  it('labels each failed write in the log with the file being processed', () => {
    const state = run([
      loaded('clipA.aris'),
      { ...failed('fc'), source_file: 'clipA.aris' },
      // Another viewer received clip B's loader event.
      { ...failed('fc'), source_file: 'clipB.aris' },
    ])
    const lines = state.logEntries.map(formatLogEntry).filter(line => line.startsWith('Could not save'))
    expect(lines.map(line => line.split(' · ')[0])).toEqual([
      'Could not save the FC (ARISFish count) file for clipA.aris',
      'Could not save the FC (ARISFish count) file for clipB.aris',
    ])
  })

  it('says in the log which output of which file was not saved, and why', () => {
    const state = run([{ ...failed('fc'), source_file: 'clipA.aris' }])
    const line = formatLogEntry(state.logEntries.at(-1))
    expect(line).toContain('Could not save the FC (ARISFish count) file for clipA.aris')
    expect(line).toContain('Permission denied')
    expect(line).not.toContain('export_failed')
  })

  it('words the summary CSV line without a file name', () => {
    const state = run([loaded('clipA.aris'), failed('summary_csv', '[Errno 28] No space left on device')])
    const line = formatLogEntry(state.logEntries.at(-1))
    expect(line).toContain('Could not save the summary CSV')
    expect(line).not.toContain('clipA.aris')
    expect(line).toContain('No space left on device')
  })

  it('keeps the reason a job failed, so a job that saved nothing can still show its counts', () => {
    const state = run([
      loaded('clipA.aris'),
      failed('detailed_csv'),
      { event: 'done', status: 'failed', error: 'could not save any results', error_type: 'ExportFailed' },
    ])
    expect(state.errorType).toBe('ExportFailed')
    expect(state.error).toBe('could not save any results')
  })

  it('has no failure type for a job that completed', () => {
    expect(run([{ event: 'done', status: 'completed', error: null }]).errorType).toBeNull()
  })

  it('starts with no export failures', () => {
    expect(initialProgressState().exportFailures).toEqual([])
  })
})

describe('cancelledMessage', () => {
  it('says per-file outputs remain and the summary may be missing when both were selected', () => {
    const message = cancelledMessage(['summary_csv', 'detailed_csv', 'fc'])
    expect(message).toContain('Outputs that had already been written for finished files are still in the results folder.')
    expect(message).toContain('The summary CSV is written at the end of a job, so it may be missing.')
  })

  it('does not mention a summary the job was not asked for', () => {
    const message = cancelledMessage(['detailed_csv', 'mot'])
    expect(message).toContain('Outputs that had already been written')
    expect(message.toLowerCase()).not.toContain('summary')
  })

  it('does not promise per-file outputs to a summary-only job', () => {
    const message = cancelledMessage(['summary_csv'])
    expect(message).toContain('so it may not have been saved. Check the results folder.')
    expect(message).not.toContain('already been written')
  })

  it('uses general wording when the job settings are not known', () => {
    for (const options of [null, undefined, [], ['none']]) {
      expect(cancelledMessage(options)).toContain('A summary CSV, if one was selected')
    }
  })

  it('never claims that nothing was saved', () => {
    for (const options of [null, ['summary_csv'], ['fc'], ['summary_csv', 'fc']]) {
      expect(cancelledMessage(options)).not.toMatch(/No output files were saved|will be missing/)
    }
  })
})

describe('unknownFolderCountsMessage', () => {
  it('is null when every count in the folder is known', () => {
    expect(unknownFolderCountsMessage(125, 0)).toBeNull()
    expect(unknownFolderCountsMessage(0, 0)).toBeNull()
  })

  it('says how many finished recordings the folder totals leave out', () => {
    expect(unknownFolderCountsMessage(125, 12)).toBe(
      '125 recordings already in the results folder are finished. Counts are unavailable for 12 of them. ' +
      'These 12 are excluded from the folder totals, unless this job processes them again.'
    )
    expect(unknownFolderCountsMessage(1, 1)).toBe(
      '1 recording already in the results folder is finished. Counts are unavailable for 1 of them. ' +
      'This 1 is excluded from the folder totals, unless this job processes them again.'
    )
  })
})

describe('echotasticKeptMessage', () => {
  it('is null when none was kept', () => {
    expect(echotasticKeptMessage(0)).toBeNull()
  })

  it('says how many were kept and that none was replaced', () => {
    expect(echotasticKeptMessage(1)).toMatch(/^Kept 1 Echotastic file where it was, because it may hold an analyst's marks\./)
    expect(echotasticKeptMessage(3)).toMatch(/^Kept 3 Echotastic files where they were/)
  })
})

describe('the folder figures in a summary', () => {
  it('are taken into the progress state', () => {
    const state = applySummary(initialProgressState(), {
      revision: 1,
      folder_finished: 125,
      folder_unknown_counts: 12,
      echotastic_kept: 2,
    })
    expect(state.folderFinished).toBe(125)
    expect(state.folderUnknownCounts).toBe(12)
    expect(state.echotasticKept).toBe(2)
    expect(state.recordWaiting).toBe(false)
  })

  it('say when rows for the record file are waiting', () => {
    const state = applySummary(initialProgressState(), { revision: 1, record_waiting: true })
    expect(state.recordWaiting).toBe(true)
    expect(applySummary(state, { revision: 2, record_waiting: false }).recordWaiting).toBe(false)
  })

  it('say the job carries on only while it is running', () => {
    const running = recordWaitingMessage(false)
    expect(running).toContain('The job carries on')
    expect(running).toContain('as soon as the file can be written')

    const ended = recordWaitingMessage(true)
    expect(ended).not.toContain('carries on')
    expect(ended).toContain('fisheye_processed_files.pending.csv')
    expect(ended).toContain('the next time a job saves results to this folder')

    for (const message of [running, ended]) {
      expect(message).toContain('close it')
      expect(message).toContain('othing is lost')
    }
  })

  it('are zero for a summary from before they were kept', () => {
    const state = applySummary(initialProgressState(), { revision: 1 })
    expect([state.folderFinished, state.folderUnknownCounts, state.echotasticKept]).toEqual([0, 0, 0])
  })
})

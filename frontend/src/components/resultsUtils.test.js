import { describe, expect, it } from 'vitest'
import {
  buildClips,
  computeTotals,
  describeExportFailureGroup,
  describeExportOutcome,
  describeSavedExports,
  explainWriteFailure,
  fetchOutput,
  FILE_GONE_MESSAGE,
  fileStem,
  filterOtherFiles,
  formatBytes,
  groupExportFailures,
  describeChangedOutputs,
  describeCounted,
  describeExportKinds,
  describeRecordingExports,
  describeRun,
  folderRuns,
  folderUnavailableNote,
  keptEchotasticNote,
  findSummaryFile,
  formatRunTime,
  loadFolderResults,
  otherRunRecordings,
  showsFolderSection,
  unknownCountsNote,
  interruptedCountsNote,
  labelForFile,
  LEGACY_OUTPUTS_NOTE,
  otherOutputFiles,
  listFileNames,
  loadJob,
  loadOutputFiles,
  MISSING_JOB_MESSAGE,
  outputSaveName,
  outputUrl,
  parseCsv,
  REDIRECTED_MESSAGE,
  sharedExportFailureCause,
  showsFilter,
  SIGNED_OUT_MESSAGE,
  UNEXPECTED_ANSWER_MESSAGE,
  zipSaveName,
} from './resultsUtils'

describe('fileStem', () => {
  it('strips the extension', () => {
    expect(fileStem('clipA.aris')).toBe('clipA')
  })

  it('leaves names with no extension alone', () => {
    expect(fileStem('clipA')).toBe('clipA')
  })
})

describe('outputUrl', () => {
  it('builds a download URL for a top-level file', () => {
    expect(outputUrl('job-1', 'summary.csv')).toBe('/jobs/job-1/outputs/summary.csv')
  })

  it('encodes each path segment separately so slashes survive', () => {
    expect(outputUrl('job-1', 'clip A/detail file.csv')).toBe(
      '/jobs/job-1/outputs/clip%20A/detail%20file.csv'
    )
  })
})

describe('formatBytes', () => {
  it('renders sub-1KB sizes as bytes', () => {
    expect(formatBytes(512)).toBe('512 B')
  })

  it('renders KB for sizes at or above 1024 bytes', () => {
    expect(formatBytes(2048)).toBe('2.0 KB')
  })

  it('renders MB once it crosses the next unit boundary', () => {
    expect(formatBytes(1024 * 1024 * 3)).toBe('3.0 MB')
  })

  it('caps at GB rather than continuing past the units list', () => {
    expect(formatBytes(1024 ** 4)).toBe('1024.0 GB')
  })
})

describe('labelForFile', () => {
  it('labels summary CSVs', () => {
    expect(labelForFile('clipA_job-1_summary.csv')).toBe('Summary CSV')
  })

  it('labels other CSVs as detailed', () => {
    expect(labelForFile('clipA.csv')).toBe('Detailed CSV')
  })

  it('labels FC files', () => {
    expect(labelForFile('FCe_clipA_ID_.txt')).toBe('FC file')
  })

  it('labels other txt files as MOT', () => {
    expect(labelForFile('clipA.txt')).toBe('MOT file')
  })

  it('falls back to the raw filename for unknown types', () => {
    expect(labelForFile('clipA.aris')).toBe('clipA.aris')
  })

  it('bases the label on the last path segment', () => {
    expect(labelForFile('nested/clipA_job-1_summary.csv')).toBe('Summary CSV')
  })
})

describe('parseCsv', () => {
  it('parses a simple CSV into headers and rows', () => {
    const result = parseCsv('a,b\n1,2\n3,4\n')
    expect(result).toEqual({ headers: ['a', 'b'], rows: [['1', '2'], ['3', '4']] })
  })

  it('handles quoted fields containing commas', () => {
    const result = parseCsv('a,b\n"1,2",3\n')
    expect(result).toEqual({ headers: ['a', 'b'], rows: [['1,2', '3']] })
  })

  it('handles quoted fields containing embedded newlines', () => {
    const result = parseCsv('a,b\n"line1\nline2",3\n')
    expect(result).toEqual({ headers: ['a', 'b'], rows: [['line1\nline2', '3']] })
  })

  it('unescapes doubled quotes inside a quoted field', () => {
    const result = parseCsv('a\n"say ""hi"""\n')
    expect(result).toEqual({ headers: ['a'], rows: [['say "hi"']] })
  })

  it('handles a trailing row with no final newline', () => {
    const result = parseCsv('a,b\n1,2')
    expect(result).toEqual({ headers: ['a', 'b'], rows: [['1', '2']] })
  })

  it('drops hidden columns from both headers and rows', () => {
    const result = parseCsv('a,beam_width_data,b\n1,junk,2\n')
    expect(result).toEqual({ headers: ['a', 'b'], rows: [['1', '2']] })
  })

  it('returns empty headers/rows for empty input', () => {
    expect(parseCsv('')).toEqual({ headers: [], rows: [] })
  })
})

describe('buildClips', () => {
  const JOB = '3f2b8c1e-aaaa-bbbb-cccc-1234567890ab'
  const outputFiles = [
    { filename: `2026-01-01_${JOB}_summary.csv`, type: 'summary_csv' },
    { filename: `2026-01-01_${JOB}_clipA.csv`, type: 'detailed_csv' },
    { filename: 'FCe_clipA_ID_.txt', type: 'fc' },
    { filename: 'clipA.txt', type: 'mot' },
    { filename: 'clipA.aris.txt', type: 'echotastic' },
    { filename: 'FCe_clipA_ID_.xml', type: 'xml' },
    { filename: `2026-01-01_${JOB}_clipB.csv`, type: 'detailed_csv' },
    { filename: `${JOB}_params.json`, type: 'settings' },
  ]
  const results = [
    { 'Source.Name': 'clipB.aris', absolute_up: '1', absolute_down: '0', net_count: '1' },
    { 'Source.Name': 'clipA.aris', absolute_up: '3', absolute_down: '1', net_count: '2' },
  ]
  const filesOf = (clips, name) => clips.find(c => c.sourceName === name).files.map(f => f.filename).sort()

  it('groups each clip with only its own output files', () => {
    const clips = buildClips(results, outputFiles, JOB)
    expect(filesOf(clips, 'clipA.aris')).toEqual(
      [`2026-01-01_${JOB}_clipA.csv`, 'FCe_clipA_ID_.txt', 'FCe_clipA_ID_.xml', 'clipA.aris.txt', 'clipA.txt'].sort()
    )
    expect(filesOf(clips, 'clipB.aris')).toEqual([`2026-01-01_${JOB}_clipB.csv`])
  })

  it('does not put a detailed CSV under a clip whose name is the end of another clip\'s name', () => {
    // "site_A" ends in "_A", so matching on "_A.csv" alone put site_A's
    // detailed CSV under clip A as well.
    const rows = [{ 'Source.Name': 'A.aris' }, { 'Source.Name': 'site_A.aris' }, { 'Source.Name': 'x_A.ddf' }]
    const files = [
      { filename: `2026-01-01_${JOB}_A.csv`, type: 'detailed_csv' },
      { filename: `2026-01-01_${JOB}_site_A.csv`, type: 'detailed_csv' },
      { filename: `2026-01-01_${JOB}_x_A.csv`, type: 'detailed_csv' },
    ]
    const clips = buildClips(rows, files, JOB)
    expect(filesOf(clips, 'A.aris')).toEqual([`2026-01-01_${JOB}_A.csv`])
    expect(filesOf(clips, 'site_A.aris')).toEqual([`2026-01-01_${JOB}_site_A.csv`])
    expect(filesOf(clips, 'x_A.ddf')).toEqual([`2026-01-01_${JOB}_x_A.csv`])
  })

  it('puts a predictions file under the recording it is named after', () => {
    const rows = [{ 'Source.Name': 'A.aris' }, { 'Source.Name': 'A.aris.aris' }, { 'Source.Name': 'B.ddf' }]
    const files = [
      { filename: `fisheye_predictions/${JOB}/A.aris.json`, type: 'predictions' },
      { filename: `fisheye_predictions/${JOB}/A.aris.aris.json`, type: 'predictions' },
      { filename: `fisheye_predictions/${JOB}/B.ddf.json`, type: 'predictions' },
      { filename: `${JOB}_params.json`, type: 'settings' },
    ]
    const clips = buildClips(rows, files, JOB)
    expect(filesOf(clips, 'A.aris')).toEqual([`fisheye_predictions/${JOB}/A.aris.json`])
    expect(filesOf(clips, 'A.aris.aris')).toEqual([`fisheye_predictions/${JOB}/A.aris.aris.json`])
    expect(filesOf(clips, 'B.ddf')).toEqual([`fisheye_predictions/${JOB}/B.ddf.json`])
    expect(labelForFile(files[0].filename, 'predictions')).toBe('FishEye predictions')
  })

  it('does not put the summary CSV under a clip called summary', () => {
    const rows = [{ 'Source.Name': 'summary.aris' }]
    const files = [{ filename: `2026-01-01_${JOB}_summary.csv`, type: 'summary_csv' }]
    expect(filesOf(buildClips(rows, files, JOB), 'summary.aris')).toEqual([])
  })

  it('matches the other outputs on their whole name', () => {
    const rows = [{ 'Source.Name': 'A.aris' }, { 'Source.Name': 'FCe_A.aris' }, { 'Source.Name': 'A.aris.aris' }]
    const files = [
      { filename: 'FCe_A_ID_.txt', type: 'fc' },
      { filename: 'FCe_FCe_A_ID_.txt', type: 'fc' },
      { filename: 'A.txt', type: 'mot' },
      { filename: 'A.aris.txt', type: 'echotastic' },
    ]
    const clips = buildClips(rows, files, JOB)
    expect(filesOf(clips, 'A.aris')).toEqual(['A.aris.txt', 'A.txt', 'FCe_A_ID_.txt'])
    expect(filesOf(clips, 'FCe_A.aris')).toEqual(['FCe_FCe_A_ID_.txt'])
    // An MOT file is never taken for the Echotastic file of a clip named "A.aris".
    expect(filesOf(clips, 'A.aris.aris')).toEqual([])
  })

  it('finds a clip\'s files in a subfolder of the results folder', () => {
    const files = [
      { filename: `nested/2026-01-01_${JOB}_clipA.csv`, type: 'detailed_csv' },
      { filename: 'nested/FCe_clipA_ID_.txt', type: 'fc' },
    ]
    expect(filesOf(buildClips(results, files, JOB), 'clipA.aris')).toEqual(files.map(f => f.filename).sort())
  })

  it('sorts clips by source name', () => {
    const clips = buildClips(results, outputFiles, JOB)
    expect(clips.map(c => c.sourceName)).toEqual(['clipA.aris', 'clipB.aris'])
  })

  it('carries the count fields through unchanged', () => {
    const clips = buildClips(results, [], JOB)
    const clipA = clips.find(c => c.sourceName === 'clipA.aris')
    expect(clipA).toMatchObject({ upstream: '3', downstream: '1', net: '2' })
  })

  describe('otherOutputFiles', () => {
    it('lists the files that are neither the summary nor any clip\'s', () => {
      const clips = buildClips(results, outputFiles, JOB)
      const others = otherOutputFiles(outputFiles, findSummaryFile(outputFiles), clips)
      expect(others.map(f => f.filename)).toEqual([`${JOB}_params.json`])
    })

    it('gives the settings file a row when it is the only download', () => {
      // A job that could not save any results still wrote its settings
      // file. With nothing else listed there was no link to it at all:
      // "Download all" needs two files.
      const only = [{ filename: `${JOB}_params.json`, size_bytes: 300, type: 'settings' }]
      const others = otherOutputFiles(only, findSummaryFile(only), buildClips(results, only, JOB))
      expect(others).toEqual(only)
    })

    it('lists an output whose clip has no row in the counts', () => {
      const files = [{ filename: 'FCe_clipZ_ID_.txt', type: 'fc' }]
      expect(otherOutputFiles(files, undefined, buildClips(results, files, JOB))).toEqual(files)
    })

    it('is empty when every file has a place', () => {
      const files = outputFiles.filter(f => f.type !== 'settings')
      expect(otherOutputFiles(files, findSummaryFile(files), buildClips(results, files, JOB))).toEqual([])
      expect(otherOutputFiles([], undefined, [])).toEqual([])
    })
  })
})

describe('computeTotals', () => {
  it('sums counts across all clips', () => {
    const results = [
      { absolute_up: '3', absolute_down: '1', net_count: '2' },
      { absolute_up: '1', absolute_down: '0', net_count: '1' },
    ]
    expect(computeTotals(results)).toEqual({ upstream: 4, downstream: 1, net: 3 })
  })

  it('treats missing fields as zero', () => {
    expect(computeTotals([{}])).toEqual({ upstream: 0, downstream: 0, net: 0 })
  })

  it('returns zeros for no results', () => {
    expect(computeTotals([])).toEqual({ upstream: 0, downstream: 0, net: 0 })
  })
})

describe('explainWriteFailure', () => {
  it('recognises a full disk', () => {
    expect(explainWriteFailure('[Errno 28] No space left on device')).toMatch(/drive is full/)
    expect(explainWriteFailure('[WinError 112] There is not enough space on the disk')).toMatch(/drive is full/)
  })

  it('recognises a file that is locked or a folder that cannot be written to', () => {
    expect(explainWriteFailure("[Errno 13] Permission denied: 'C:\\out\\summary.csv'")).toMatch(/open in another program/)
    expect(explainWriteFailure('[WinError 5] Access is denied')).toMatch(/open in another program/)
  })

  it('recognises a read-only folder', () => {
    expect(explainWriteFailure('[Errno 30] Read-only file system')).toMatch(/read-only/)
  })

  it('recognises a results folder that has gone away', () => {
    expect(explainWriteFailure("[Errno 2] No such file or directory: '/Volumes/usb/out/x.csv'")).toMatch(/could not be reached/)
    expect(explainWriteFailure('[WinError 3] The system cannot find the path specified')).toMatch(/could not be reached/)
  })

  it('offers nothing for an error it does not know', () => {
    expect(explainWriteFailure('something odd')).toBeNull()
    expect(explainWriteFailure(null)).toBeNull()
  })
})

describe('groupExportFailures', () => {
  it.each([
    ['[Errno 13] Permission denied', '/out/'],
    ['[WinError 5] Access is denied', 'C:\\out\\'],
  ])('groups %s across paths and keeps each original error', (reason, dir) => {
    const failures = ['a', 'b', 'summary'].map(file => ({
      file, export_type: file === 'summary' ? 'summary_csv' : 'fc', error: reason + ": '" + dir + file + "'",
    }))
    const groups = groupExportFailures(failures)
    expect(groups).toHaveLength(2)
    expect(groups[0]).toMatchObject({ files: ['a', 'b'], details: failures.slice(0, 2).map(f => `${f.file} — ${f.error}`) })
    expect(sharedExportFailureCause(groups).error).toBe(reason)
  })

  it('keeps every clip available when a shared error has no destination path', () => {
    const failures = ['a', 'b', 'c', 'd', 'e'].map(file => ({ file, type: 'fc', error: 'Disk full' }))
    const [group] = groupExportFailures(failures)
    expect(group.details).toEqual(failures.map(f => f.file + ' — Disk full'))
  })

  it('preserves unknown messages even with quoted suffixes', () => {
    expect(groupExportFailures([{ error: "invalid: 'a'" }, { error: "invalid: 'b'" }])).toHaveLength(2)
  })

  it('groups failures that share an output type and a cause', () => {
    const groups = groupExportFailures([
      { export_type: 'fc', file: 'clipA.aris', error: '[Errno 13] Permission denied' },
      { export_type: 'fc', file: 'clipB.aris', error: '[Errno 13] Permission denied' },
      { export_type: 'summary_csv', file: null, error: '[Errno 28] No space left on device' },
    ])
    expect(groups).toHaveLength(2)
    expect(groups[0]).toMatchObject({
      type: 'fc',
      label: 'FC (ARISFish count) file',
      count: 2,
      files: ['clipA.aris', 'clipB.aris'],
      error: '[Errno 13] Permission denied',
    })
    expect(groups[0].hint).toMatch(/open in another program/)
    expect(groups[1]).toMatchObject({ type: 'summary_csv', count: 1, files: [] })
    expect(groups[1].hint).toMatch(/drive is full/)
  })

  it('keeps failures of one output type apart when their causes differ', () => {
    const groups = groupExportFailures([
      { export_type: 'detailed_csv', file: 'clipA.aris', error: '[Errno 13] Permission denied' },
      { export_type: 'detailed_csv', file: 'clipB.aris', error: '[Errno 28] No space left on device' },
      { export_type: 'detailed_csv', file: 'clipC.aris', error: '[Errno 13] Permission denied' },
    ])
    expect(groups).toHaveLength(2)
    expect(groups[0]).toMatchObject({ type: 'detailed_csv', files: ['clipA.aris', 'clipC.aris'], count: 2 })
    expect(groups[0].hint).toMatch(/open in another program/)
    expect(groups[1]).toMatchObject({ type: 'detailed_csv', files: ['clipB.aris'], count: 1 })
    expect(groups[1].hint).toMatch(/drive is full/)
    // Both are rendered in one list, so each needs its own key.
    expect(groups[0].key).not.toBe(groups[1].key)
    expect(sharedExportFailureCause(groups)).toBeNull()
  })

  it('gives every group a distinct key', () => {
    const groups = groupExportFailures([
      { export_type: 'fc', file: 'a', error: 'x' },
      { export_type: 'fc', file: 'b', error: 'y' },
      { export_type: 'summary_csv', file: null, error: 'x' },
      { export_type: 'mot', file: 'a' },
    ])
    expect(new Set(groups.map(g => g.key)).size).toBe(groups.length)
  })

  it('returns nothing when there are no failures', () => {
    expect(groupExportFailures([])).toEqual([])
    expect(groupExportFailures(undefined)).toEqual([])
  })

  it('copes with a failure that has no type or error', () => {
    const [group] = groupExportFailures([{ file: 'clipA.aris' }])
    expect(group).toMatchObject({ type: 'unknown', error: null, hint: null })
  })
})

describe('listFileNames', () => {
  it('lists a few names in full', () => {
    expect(listFileNames(['a.aris', 'b.aris'])).toBe('a.aris, b.aris')
  })

  it('cuts a long list short and says how many are left', () => {
    expect(listFileNames(['a', 'b', 'c', 'd', 'e'])).toBe('a, b, c and 2 more')
  })
})

describe('describeExportFailureGroup', () => {
  it('names the files a per-file output failed for', () => {
    const [group] = groupExportFailures([
      { export_type: 'detailed_csv', file: 'clipA.aris', error: 'x' },
      { export_type: 'detailed_csv', file: 'clipB.aris', error: 'x' },
    ])
    expect(describeExportFailureGroup(group)).toBe(
      'Detailed CSV: could not be saved for 2 files (clipA.aris, clipB.aris).'
    )
  })

  it('uses the singular for one file', () => {
    const [group] = groupExportFailures([{ export_type: 'xml', file: 'clipA.aris', error: 'x' }])
    expect(describeExportFailureGroup(group)).toBe('XML file: could not be saved for 1 file (clipA.aris).')
  })

  it('does not mention files for the summary CSV', () => {
    const [group] = groupExportFailures([{ export_type: 'summary_csv', file: null, error: 'x' }])
    expect(describeExportFailureGroup(group)).toBe('Summary CSV: could not be saved.')
  })
})

describe('describeSavedExports', () => {
  it('lists what was written, with a count when there is more than one', () => {
    expect(describeSavedExports({ detailed_csv: 2, summary_csv: 1 })).toBe('detailed CSV (2 files), summary CSV')
  })

  it('returns null when nothing was written', () => {
    expect(describeSavedExports({})).toBeNull()
    expect(describeSavedExports(undefined)).toBeNull()
    expect(describeSavedExports({ fc: 0 })).toBeNull()
  })
})

describe('sharedExportFailureCause', () => {
  it('gives the one cause when every output failed the same way', () => {
    const groups = groupExportFailures([
      { export_type: 'detailed_csv', file: 'clipA.aris', error: '[Errno 28] No space left on device' },
      { export_type: 'fc', file: 'clipA.aris', error: '[Errno 28] No space left on device' },
    ])
    const cause = sharedExportFailureCause(groups)
    expect(cause.error).toBe('[Errno 28] No space left on device')
    expect(cause.hint).toMatch(/drive is full/)
  })

  it('gives nothing when the outputs failed in different ways', () => {
    const groups = groupExportFailures([
      { export_type: 'detailed_csv', file: 'clipA.aris', error: '[Errno 28] No space left on device' },
      { export_type: 'fc', file: 'clipA.aris', error: '[Errno 13] Permission denied' },
    ])
    expect(sharedExportFailureCause(groups)).toBeNull()
  })

  it('gives nothing for a single output type, which states its own cause', () => {
    const groups = groupExportFailures([{ export_type: 'fc', file: 'clipA.aris', error: 'x' }])
    expect(sharedExportFailureCause(groups)).toBeNull()
  })
})

// A fetch() Response, as far as the loaders use one.
function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

describe('loadJob', () => {
  it('returns the job', async () => {
    const fetchFn = async url => {
      expect(url).toBe('/jobs/abc')
      return response(200, { id: 'abc', results: [{ 'Source.Name': 'clipA.aris' }] })
    }
    expect(await loadJob('abc', fetchFn)).toEqual({ job: { id: 'abc', results: [{ 'Source.Name': 'clipA.aris' }] } })
  })

  it('explains a job record that has expired', async () => {
    const { job, error } = await loadJob('abc', async () => response(404, { detail: 'Job not found' }))
    expect(job).toBeUndefined()
    expect(error).toMatch(/no longer on record/)
  })

  it('reports a server error and a lost connection without throwing', async () => {
    expect((await loadJob('abc', async () => response(500, { detail: 'boom' }))).error).toBe('boom')
    const dropped = await loadJob('abc', async () => {
      throw new TypeError('Failed to fetch')
    })
    expect(dropped.error).toMatch(/could not reach the FishEye server/)
  })
})

describe('the job\'s own files', () => {
  const FILES = [
    { filename: 'older_summary.csv', size_bytes: 10, type: 'detailed_csv' },
    { filename: '20260101_job-1_summary.csv', size_bytes: 12, type: 'summary_csv' },
    { filename: 'FCe_clipA_ID_.txt', size_bytes: 30, type: 'fc' },
  ]

  it('picks the summary by its type, not by a name that ends in _summary.csv', () => {
    expect(findSummaryFile(FILES).filename).toBe('20260101_job-1_summary.csv')
  })

  it('finds no summary when the job did not write one', () => {
    // A file that only looks like one by name does not count.
    expect(findSummaryFile([{ filename: 'old_job_summary.csv', size_bytes: 1, type: null }])).toBeUndefined()
    expect(findSummaryFile([])).toBeUndefined()
    expect(findSummaryFile(undefined)).toBeUndefined()
  })

  it('labels a file by its type', () => {
    expect(labelForFile('clipA.aris.txt', 'echotastic')).toBe('Echotastic file')
    expect(labelForFile('FCe_clipA_ID_.xml', 'xml')).toBe('XML file')
    expect(labelForFile('job-1_params.json', 'settings')).toBe('Job settings')
    // The type wins over what the name suggests.
    expect(labelForFile('clipA.txt', 'fc')).toBe('FC file')
  })

  it('falls back to the name when there is no type', () => {
    expect(labelForFile('FCe_clipA_ID_.txt', undefined)).toBe('FC file')
    expect(labelForFile('FCe_clipA_ID_.txt', 'something_new')).toBe('FC file')
  })

  it('passes on which files have changed and whether the record is an older one', async () => {
    const fetchFn = async () => ({
      ok: true,
      json: async () => ({ files: FILES, changed: ['FCe_clipB_ID_.txt'], legacy: true }),
    })
    expect(await loadOutputFiles('abc', fetchFn)).toEqual({
      files: FILES,
      changed: ['FCe_clipB_ID_.txt'],
      legacy: true,
    })
  })

  it('says nothing about changed files when there are none', () => {
    expect(describeChangedOutputs([])).toBeNull()
    expect(describeChangedOutputs(undefined)).toBeNull()
  })

  it('names a file that has been replaced since the job wrote it', () => {
    expect(describeChangedOutputs(['nested/FCe_clipA_ID_.txt'])).toBe(
      '1 file this job wrote has since been replaced or changed, so it is not offered here: FCe_clipA_ID_.txt. The file now in the results folder may belong to a later job that saved to the same folder.'
    )
  })

  it('lists a few of many changed files and counts the rest', () => {
    const text = describeChangedOutputs(['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'])
    expect(text).toMatch(/^5 files this job wrote have since been replaced or changed/)
    expect(text).toContain('a.txt, b.txt, c.txt and 2 more')
  })

  it('tells the owner of an older job where its other files are', () => {
    expect(LEGACY_OUTPUTS_NOTE).toMatch(/earlier version of FishEye/)
    expect(LEGACY_OUTPUTS_NOTE).toMatch(/job's ID in their name/)
    expect(LEGACY_OUTPUTS_NOTE).toMatch(/in the results folder/)
  })
})

describe('loadOutputFiles', () => {
  it('returns the files', async () => {
    const fetchFn = async url => {
      expect(url).toBe('/jobs/abc/outputs')
      return response(200, { files: [{ filename: 'a.csv', size_bytes: 3 }] })
    }
    expect(await loadOutputFiles('abc', fetchFn)).toEqual({
      files: [{ filename: 'a.csv', size_bytes: 3 }],
      changed: [],
      legacy: false,
    })
  })

  it('reports a listing that the server could not produce', async () => {
    const { files, error } = await loadOutputFiles('abc', async () =>
      response(503, { detail: 'The results folder could not be read: /Volumes/usb/out (Input/output error)' })
    )
    expect(files).toBeUndefined()
    expect(error).toMatch(/results folder could not be read/)
  })

  it('reports a rejected request without throwing', async () => {
    const { error } = await loadOutputFiles('abc', async () => {
      throw new TypeError('Failed to fetch')
    })
    expect(error).toMatch(/Could not list this job's output files/)
  })

  it('gives up on a listing that never answers, and cancels the request', async () => {
    let signal
    const never = (_url, options) => {
      signal = options.signal
      return new Promise(() => {})
    }
    const { error } = await loadOutputFiles('abc', never, { timeoutMs: 20 })
    expect(error).toMatch(/taking too long/)
    expect(signal.aborted).toBe(true)
  })

  it('does not hold the job up: the job loads while the listing is still pending', async () => {
    const listing = loadOutputFiles('abc', () => new Promise(() => {}), { timeoutMs: 200 })
    let listingSettled = false
    listing.then(() => {
      listingSettled = true
    })
    const { job } = await loadJob('abc', async () => response(200, { id: 'abc', results: [] }))
    expect(job).toEqual({ id: 'abc', results: [] })
    expect(listingSettled).toBe(false)
    await listing
  })
})

// What fetch() resolves to for a download. `detail` makes it an error
// answer from the backend; otherwise `body` is the file.
function fileResponse({
  status = 200,
  type = 'text/csv; charset=utf-8',
  body = 'a,b\n',
  detail,
  redirected = false,
  url = 'http://fisheye.test/jobs/abc/outputs/a.csv',
} = {}) {
  const answer = {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    redirected,
    url,
    headers: { get: name => (name.toLowerCase() === 'content-type' ? type : null) },
    blobRead: false,
    text: async () => (detail === undefined ? body : JSON.stringify({ detail })),
    blob: async () => {
      answer.blobRead = true
      return new Blob([body], { type: type ?? '' })
    },
  }
  return answer
}

describe('fetchOutput', () => {
  it('returns one file as a blob', async () => {
    let asked
    const result = await fetchOutput('/jobs/abc/outputs/a.csv', 'file', async url => {
      asked = url
      return fileResponse()
    })
    expect(asked).toBe('/jobs/abc/outputs/a.csv')
    expect(await result.blob.text()).toBe('a,b\n')
    expect(result.error).toBeUndefined()
  })

  it('returns the ZIP as a blob', async () => {
    const result = await fetchOutput('/jobs/abc/outputs/download-all', 'zip', async () =>
      fileResponse({ type: 'application/zip', body: 'PK-zip-bytes' })
    )
    expect(await result.blob.text()).toBe('PK-zip-bytes')
  })

  it('says the sign-in has expired when the request was sent to the sign-in page, and saves nothing', async () => {
    // What the hosted gateway does: a 302 to /login, which fetch() follows
    // to a 200 holding the sign-in page.
    const answer = fileResponse({ type: 'text/html; charset=utf-8', body: '<html>Sign in</html>', redirected: true, url: 'https://fisheye.test/login' })
    const result = await fetchOutput('/jobs/abc/outputs/a.csv', 'file', async () => answer)
    expect(result).toEqual({ error: SIGNED_OUT_MESSAGE, stale: false })
    expect(answer.blobRead).toBe(false)
  })

  it('refuses a request that was redirected anywhere else', async () => {
    const answer = fileResponse({ redirected: true, url: 'https://fisheye.test/somewhere/else.csv' })
    const result = await fetchOutput('/jobs/abc/outputs/a.csv', 'file', async () => answer)
    expect(result).toEqual({ error: REDIRECTED_MESSAGE, stale: false })
    expect(answer.blobRead).toBe(false)
  })

  it('refuses a successful answer that is a web page, and saves nothing', async () => {
    const answer = fileResponse({ type: 'text/html; charset=utf-8', body: '<html>Waking up…</html>' })
    const result = await fetchOutput('/jobs/abc/outputs/a.csv', 'file', async () => answer)
    expect(result).toEqual({ error: UNEXPECTED_ANSWER_MESSAGE, stale: false })
    expect(answer.blobRead).toBe(false)
  })

  it.each([['text/plain; charset=utf-8'], ['application/json'], [null]])(
    'refuses a ZIP whose answer is of type %s',
    async type => {
      const answer = fileResponse({ type, body: 'not a zip' })
      const result = await fetchOutput('/jobs/abc/outputs/download-all', 'zip', async () => answer)
      expect(result).toEqual({ error: UNEXPECTED_ANSWER_MESSAGE, stale: false })
      expect(answer.blobRead).toBe(false)
    }
  )

  it('accepts a single file of any type that is not a web page', async () => {
    for (const type of ['text/plain; charset=utf-8', 'application/json', 'application/vnd.ms-excel', null]) {
      const result = await fetchOutput('/jobs/abc/outputs/a.csv', 'file', async () => fileResponse({ type }))
      expect(result.error).toBeUndefined()
      expect(await result.blob.text()).toBe('a,b\n')
    }
  })

  it('explains a job record that has expired, without refreshing the list', async () => {
    for (const kind of ['file', 'zip']) {
      const result = await fetchOutput('/jobs/abc/outputs/a.csv', kind, async () =>
        fileResponse({ status: 404, detail: 'Job not found' })
      )
      expect(result).toEqual({ error: MISSING_JOB_MESSAGE, stale: false })
    }
  })

  it('says a file has gone from the results folder, and that the list is out of date', async () => {
    const result = await fetchOutput('/jobs/abc/outputs/a.csv', 'file', async () =>
      fileResponse({ status: 404, detail: 'File not found' })
    )
    expect(result).toEqual({ error: FILE_GONE_MESSAGE, stale: true })
  })

  it('passes on why there is no ZIP, and that the list is out of date', async () => {
    const result = await fetchOutput('/jobs/abc/outputs/download-all', 'zip', async () =>
      fileResponse({ status: 404, detail: 'This job has no output files to download.' })
    )
    expect(result).toEqual({ error: 'This job has no output files to download.', stale: true })
  })

  it('passes on that a file has changed, and that the list is out of date', async () => {
    const replaced = 'a.csv has been replaced or changed since this job wrote it, so it is no longer this job\'s file.'
    expect(
      await fetchOutput('/jobs/abc/outputs/a.csv', 'file', async () => fileResponse({ status: 409, detail: replaced }))
    ).toEqual({ error: replaced, stale: true })

    const duringZip = 'a.csv changed during download. Refresh the results and retry.'
    expect(
      await fetchOutput('/jobs/abc/outputs/download-all', 'zip', async () => fileResponse({ status: 409, detail: duringZip }))
    ).toEqual({ error: duringZip, stale: true })
  })

  it('passes on a results folder that cannot be read, leaving the list as it is', async () => {
    const detail = 'The results folder could not be read: D:\\out (The device is not ready). Its drive may have been disconnected.'
    const result = await fetchOutput('/jobs/abc/outputs/a.csv', 'file', async () => fileResponse({ status: 503, detail }))
    expect(result).toEqual({ error: detail, stale: false })
  })

  it('describes a failure that comes with no explanation', async () => {
    const answer = { ...fileResponse({ status: 500 }), text: async () => '<html>Internal Server Error</html>' }
    const file = await fetchOutput('/jobs/abc/outputs/a.csv', 'file', async () => answer)
    expect(file.error).toMatch(/^Could not download this file: the server reported an internal error \(HTTP 500\)/)
    expect(file.stale).toBe(false)
    const zip = await fetchOutput('/jobs/abc/outputs/download-all', 'zip', async () => answer)
    expect(zip.error).toMatch(/^Could not download this job's files: /)
    const view = await fetchOutput('/jobs/abc/outputs/a.csv', 'file', async () => answer, { action: 'Could not load this file' })
    expect(view.error).toMatch(/^Could not load this file: /)
  })

  it('reports a request that got no answer', async () => {
    const result = await fetchOutput('/jobs/abc/outputs/a.csv', 'file', async () => {
      throw new TypeError('Failed to fetch')
    })
    expect(result.error).toMatch(/^Could not download this file: could not reach the FishEye server/)
    expect(result.stale).toBe(false)
    expect(result.blob).toBeUndefined()
  })

  it('reports a transfer that broke off part-way', async () => {
    const answer = {
      ...fileResponse(),
      blob: async () => {
        throw new TypeError('network error')
      },
    }
    const result = await fetchOutput('/jobs/abc/outputs/a.csv', 'file', async () => answer)
    expect(result.error).toMatch(/could not reach the FishEye server/)
    expect(result.blob).toBeUndefined()
  })

  it('resolves without an error when the request is cancelled', async () => {
    const controller = new AbortController()
    let seen
    const pending = fetchOutput(
      '/jobs/abc/outputs/a.csv',
      'file',
      (_url, options) => {
        seen = options.signal
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        })
      },
      { signal: controller.signal }
    )
    controller.abort()
    expect(await pending).toEqual({ cancelled: true })
    expect(seen).toBe(controller.signal)
  })

  it('stays cancelled when the cancel lands while an error answer is being read', async () => {
    const controller = new AbortController()
    const answer = {
      ...fileResponse({ status: 404, detail: 'File not found' }),
      text: async () => {
        controller.abort()
        throw new DOMException('Aborted', 'AbortError')
      },
    }
    const result = await fetchOutput('/jobs/abc/outputs/a.csv', 'file', async () => answer, { signal: controller.signal })
    expect(result).toEqual({ cancelled: true })
  })

  it('stays cancelled when the cancel lands after the file has arrived', async () => {
    const controller = new AbortController()
    const answer = fileResponse()
    const read = answer.blob
    answer.blob = async () => {
      const blob = await read()
      controller.abort()
      return blob
    }
    const result = await fetchOutput('/jobs/abc/outputs/a.csv', 'file', async () => answer, { signal: controller.signal })
    expect(result).toEqual({ cancelled: true })
  })
})

describe('the name a download is saved under', () => {
  it('is the file\'s own name, without the folders it sits in', () => {
    expect(outputSaveName('summary.csv')).toBe('summary.csv')
    expect(outputSaveName('site A/FCe_clipA_ID_.txt')).toBe('FCe_clipA_ID_.txt')
  })

  it('is the job\'s ID for the ZIP, as the server names it', () => {
    expect(zipSaveName('abc')).toBe('abc-outputs.zip')
  })
})


describe('an interrupted job', () => {
  const settings = { filename: 'abc_params.json', type: 'settings', size_bytes: 2 }
  const fc = name => ({ filename: `FCe_${name}_ID_.txt`, type: 'fc', size_bytes: 9 })

  describe('what stands in place of its counts', () => {
    it('says only that there are none while the files are still being listed, or could not be', () => {
      const plain = 'This job stopped before it finished, so it has no count summary.'
      expect(interruptedCountsNote(null)).toBe(plain)
      expect(interruptedCountsNote({ error: 'The results folder could not be read' })).toBe(plain)
    })

    it('points to the files below when there are results among them', () => {
      expect(interruptedCountsNote({ files: [settings, fc('clipA')] })).toMatch(
        /no count summary\. The files below hold the results for the recordings it finished\.$/
      )
    })

    it('does not promise results when only the settings file is listed, or nothing is', () => {
      for (const files of [[settings], []]) {
        const note = interruptedCountsNote({ files })
        expect(note).toMatch(/no count summary\. No result files are currently available to download\.$/)
        expect(note).not.toMatch(/files below/)
      }
    })
  })

  describe('output files that could not be saved', () => {
    const saved = describeSavedExports({ fc: 2, detailed_csv: 1 })

    it('never calls the counts complete: an interrupted job has none', () => {
      // Exports that failed and exports that were saved both survive an
      // interruption, so this is the mixed case a finished job words as
      // "The counts below are complete. Saved as normal: …".
      const mixed = describeExportOutcome({ interrupted: true, savedExports: saved, hasCounts: false })
      expect(mixed.title).toBe('Some output files could not be saved')
      expect(mixed.note).toBe(`Some output files were saved before the interruption: ${saved}.`)

      const noneSaved = describeExportOutcome({ interrupted: true, savedExports: null, hasCounts: false })
      expect(noneSaved.title).toBe('Some output files could not be saved')
      expect(noneSaved.note).toBe('No output files are on record as saved before the interruption.')

      for (const outcome of [mixed, noneSaved]) {
        expect(`${outcome.title} ${outcome.note}`).not.toMatch(/counts|complete/i)
      }
    })

    it('leaves a finished job worded as it was', () => {
      expect(describeExportOutcome({ interrupted: false, savedExports: saved, hasCounts: true })).toEqual({
        title: 'Some results could not be saved',
        note: `The counts below are complete. Saved as normal: ${saved}.`,
      })
      const noneSaved = describeExportOutcome({ interrupted: false, savedExports: null, hasCounts: true })
      expect(noneSaved.title).toBe('None of the results could be saved')
      expect(noneSaved.note).toMatch(/^The counts below are complete, but they exist only on this page\./)
      expect(describeExportOutcome({ interrupted: false, savedExports: null, hasCounts: false }).note).toBeNull()
    })
  })

  describe('its list of files', () => {
    const many = Array.from({ length: 9 }, (_, i) => fc(`clip${i}`))

    it('gets the filter once "Other files" is long, though no recording is listed', () => {
      expect(showsFilter([], many)).toBe(true)
      expect(showsFilter([], many.slice(0, 8))).toBe(false)
    })

    it('keeps the filter for a job with more than one recording, as before', () => {
      expect(showsFilter([{ sourceName: 'a.aris' }, { sourceName: 'b.aris' }], [settings])).toBe(true)
      expect(showsFilter([{ sourceName: 'a.aris' }], [settings])).toBe(false)
    })

    it('keeps the filter while it holds text, though the list has shrunk below the point it appears at', () => {
      // Nine files, a filter typed, then a download finds one file gone
      // and the refreshed list has eight. Without the filter on screen
      // its text would go on narrowing the list with no way to clear it.
      expect(showsFilter([], many, 'clip3')).toBe(true)
      expect(showsFilter([], many.slice(0, 8), 'clip3')).toBe(true)
      expect(showsFilter([], [], ' ')).toBe(true)
      expect(showsFilter([], many.slice(0, 8), '')).toBe(false)
    })

    it('is narrowed by file name, whatever the case', () => {
      const files = [settings, fc('Site_A_clip1'), fc('site_b_clip2')]
      expect(filterOtherFiles(files, ' site_a ').map(f => f.filename)).toEqual(['FCe_Site_A_clip1_ID_.txt'])
      expect(filterOtherFiles(files, 'params')).toEqual([settings])
      expect(filterOtherFiles(files, 'nothing-like-it')).toEqual([])
    })

    it('is left whole by an empty filter', () => {
      const files = [settings, fc('clipA')]
      expect(filterOtherFiles(files, '')).toBe(files)
      expect(filterOtherFiles(files, '   ')).toBe(files)
    })
  })
})

describe('the whole results folder', () => {
  const format = date => date.toISOString().slice(0, 16)
  const FOLDER = {
    recordings: [
      { name: 'a.aris', absolute_up: 4, absolute_down: 1, net_count: 3, job_id: 'earlier', job_started_at: '2026-12-20T17:00:00+00:00', processed_at: '2026-12-20T17:05:00+00:00', exports: ['fc', 'detailed_csv'], note: '', this_job: false },
      { name: 'old.aris', absolute_up: null, absolute_down: null, net_count: null, job_id: '', job_started_at: '', processed_at: '', exports: ['fc'], note: 'Counted earlier; its counts are not available', this_job: false },
      { name: 'b.aris', absolute_up: 2, absolute_down: 0, net_count: 2, job_id: 'abc', job_started_at: '', processed_at: '', exports: ['fc'], note: '', this_job: true },
    ],
    runs: [
      { job_id: 'earlier', job_started_at: '2026-12-20T17:00:00+00:00', recordings: 1, exports: ['fc', 'detailed_csv'], this_job: false },
      { job_id: '', job_started_at: '', recordings: 1, exports: ['fc'], this_job: false },
      { job_id: 'abc', job_started_at: '', recordings: 1, exports: ['fc'], this_job: true },
    ],
    this_job: { recordings: 1, absolute_up: 2, absolute_down: 0, net_count: 2, unknown_counts: 0 },
    folder: { recordings: 3, absolute_up: 6, absolute_down: 1, net_count: 5, unknown_counts: 1 },
  }

  it('loads the folder for a job', async () => {
    const fetchFn = async url => {
      expect(url).toBe('/jobs/abc/folder-results')
      return response(200, FOLDER)
    }
    expect(await loadFolderResults('abc', fetchFn)).toEqual({ folder: FOLDER })
  })

  it('reports a failure without throwing', async () => {
    expect((await loadFolderResults('abc', async () => response(500, { detail: 'boom' }))).error).toBe('boom')
    const dropped = await loadFolderResults('abc', async () => {
      throw new TypeError('Failed to fetch')
    })
    expect(dropped.error).toMatch(/could not reach the FishEye server/)
  })

  it('picks out the recordings that are not this job\'s', () => {
    expect(otherRunRecordings(FOLDER).map(recording => recording.name)).toEqual(['a.aris', 'old.aris'])
    expect(otherRunRecordings(null)).toEqual([])
  })

  it('says when only this job\'s counts can be shown', () => {
    expect(folderUnavailableNote({ folder: { ...FOLDER, snapshot: true } })).toBeNull()
    expect(folderUnavailableNote(null)).toBeNull()
    // The request failed: the reason is passed on.
    expect(folderUnavailableNote({ error: 'boom' })).toBe(
      'The rest of the results folder could not be shown, so the counts above are this job\'s alone. boom'
    )
    // The engine could not read the folder as the job ended.
    expect(folderUnavailableNote({ folder: { ...FOLDER, snapshot: false } })).toMatch(
      /was not read when this job ended.*this job's alone/
    )
  })

  it('has a section only when the folder holds more than this job counted', () => {
    expect(showsFolderSection(FOLDER)).toBe(true)
    expect(showsFolderSection({ ...FOLDER, recordings: FOLDER.recordings.slice(2) })).toBe(false)
    expect(showsFolderSection(null)).toBe(false)
  })

  it('shows a recorded time as a date and time, and nothing for none', () => {
    expect(formatRunTime('2026-12-20T09:05:00-08:00', format)).toBe('2026-12-20T17:05')
    expect(formatRunTime('', format)).toBe('')
    expect(formatRunTime('not a time', format)).toBe('')
    expect(formatRunTime('2026-12-20T09:05:00-08:00')).not.toBe('')
  })

  it('says when a recording was counted and what was exported for it', () => {
    const [counted, old] = FOLDER.recordings
    expect(describeCounted(counted, format)).toBe('2026-12-20T17:05')
    expect(describeCounted(old, format)).toBe('Time not recorded')
    expect(describeExportKinds(counted.exports)).toBe('FC file, Detailed CSV')
    expect(describeExportKinds([])).toBe('')
  })

  it('describes each other run by when it started and what it exported', () => {
    const [earlier, unknown] = folderRuns(FOLDER)
    expect(describeRun(earlier, format)).toBe('Run started 2026-12-20T17:00 · 1 recording · FC file, Detailed CSV')
    expect(describeRun(unknown, format)).toBe('An earlier run, time not recorded · 1 recording · FC file')
    expect(describeRun({ job_id: 'x', job_started_at: '', recordings: 12, exports: [] }, format)).toBe(
      'An earlier run, time not recorded · 12 recordings'
    )
  })

  it('lists every run, this job\'s last and named as such', () => {
    expect(folderRuns(FOLDER).map(run => run.job_id)).toEqual(['earlier', '', 'abc'])
    expect(folderRuns(null)).toEqual([])
    const [, , own] = folderRuns(FOLDER)
    expect(describeRun(own, format)).toBe('This run · 1 recording · FC file')
    expect(describeRun({ ...own, job_started_at: '2026-12-27T17:00:00+00:00' }, format)).toBe(
      'This run, started 2026-12-27T17:00 · 1 recording · FC file'
    )
  })

  it('flags Echotastic files that were kept', () => {
    const kept = name => ({ name, exports: ['fc'], echotastic_kept: true })
    expect(describeRun({ job_id: 'x', job_started_at: '', recordings: 3, exports: ['fc'], echotastic_kept: 2 }, format)).toBe(
      'An earlier run, time not recorded · 3 recordings · FC file · 2 Echotastic files kept'
    )
    expect(describeRecordingExports(kept('a.aris'))).toBe('FC file · Echotastic file kept')
    expect(describeRecordingExports({ exports: [], echotastic_kept: true })).toBe('Echotastic file kept')
    expect(describeRecordingExports({ exports: ['fc'] })).toBe('FC file')

    const folder = {
      recordings: [
        { ...kept('a.aris'), this_job: true },
        { ...kept('b.aris'), this_job: false },
        { name: 'c.aris', exports: ['fc'], this_job: true },
      ],
    }
    expect(keptEchotasticNote(folder, true)).toBe(
      "The Echotastic file of a.aris was kept as it was, because it may hold an analyst's marks. " +
      "This job did not move or replace it, so it is not among this job's files."
    )
    expect(keptEchotasticNote(folder, false)).toBe(
      "The Echotastic file of b.aris was kept by an earlier run, because it may hold an analyst's marks."
    )
    expect(keptEchotasticNote(FOLDER, true)).toBeNull()
    expect(keptEchotasticNote(null, false)).toBeNull()

    const many = { recordings: Array.from({ length: 7 }, (_, i) => ({ ...kept(`r${i}.aris`), this_job: true })) }
    expect(keptEchotasticNote(many, true)).toMatch(
      /^The Echotastic files of 7 recordings \(r0\.aris, r1\.aris, r2\.aris, r3\.aris, r4\.aris and 2 more\) were kept as they were/
    )
  })

  it('says when the folder total leaves recordings out', () => {
    expect(unknownCountsNote(FOLDER)).toMatch(/^The folder total leaves out 1 recording whose counts are not known/)
    expect(unknownCountsNote({ folder: { unknown_counts: 4 } })).toMatch(/leaves out 4 recordings/)
    expect(unknownCountsNote({ folder: { unknown_counts: 0 } })).toBeNull()
    expect(unknownCountsNote(null)).toBeNull()
  })
})

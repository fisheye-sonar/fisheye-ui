import { describe, expect, it } from 'vitest'

import { followJob } from './jobStream'
import { applyProgressEvent, CONNECTION_LOST_MESSAGE, deriveFileCounts, initialProgressState } from './progressUtils'

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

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

// Stands in for the browser's WebSocket: records what was opened and lets a
// test play the server's side.
function fakeSockets() {
  const sockets = []
  class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.closed = false
      sockets.push(this)
    }
    close() { this.closed = true }
    // The server's side.
    send(data) { this.onmessage?.({ data: JSON.stringify(data) }) }
    error() { this.onerror?.({}) }
    serverClose() { this.onclose?.({}) }
  }
  return { sockets, FakeWebSocket }
}

// Follows a job with fakes and reduces everything it reports into page state.
function follow({ jobs, location = { protocol: 'http:', host: 'localhost:8000' }, timeoutMs = 50 }) {
  const { sockets, FakeWebSocket } = fakeSockets()
  const events = []
  const jobsSeen = []
  const requests = []
  let state = initialProgressState()
  let call = 0
  const fetchFn = async url => {
    requests.push(url)
    const answer = jobs[Math.min(call++, jobs.length - 1)]
    if (answer === 'hang') return new Promise(() => {})
    if (answer === 'down') throw new TypeError('Failed to fetch')
    if (answer === 'busy') return { ok: false, status: 503 }
    if (answer === 'missing') return { ok: false, status: 404 }
    return { ok: true, status: 200, json: async () => answer }
  }
  const stop = followJob('job-1', {
    onEvent: event => {
      events.push(event)
      state = applyProgressEvent(state, event)
    },
    onJob: job => jobsSeen.push(job),
    fetchFn,
    WebSocketImpl: FakeWebSocket,
    location,
    timeoutMs,
  })
  return { stop, socket: sockets[0], sockets, events, jobsSeen, requests, state: () => state }
}

const RUNNING = { id: 'job-1', status: 'running', config: { export_options: ['fc'] }, summary: summary({ revision: 3, files_total: 4, files_complete: 1, files_skipped: 2 }) }

describe('followJob', () => {
  it('opens the job\'s progress stream', () => {
    const { socket } = follow({ jobs: [RUNNING] })
    expect(socket.url).toBe('ws://localhost:8000/jobs/job-1/stream')
  })

  it('uses a secure stream on a secure page', () => {
    const { socket } = follow({ jobs: [RUNNING], location: { protocol: 'https:', host: 'fisheye.example' } })
    expect(socket.url).toBe('wss://fisheye.example/jobs/job-1/stream')
  })

  it('fetches the job when it connects and shows its summary', async () => {
    const { requests, jobsSeen, state } = follow({ jobs: [RUNNING] })
    await tick()
    expect(requests).toEqual(['/jobs/job-1'])
    expect(jobsSeen).toEqual([RUNNING])
    expect(state()).toMatchObject({ filesTotal: 4, filesComplete: 1, filesSkipped: 2, summaryRevision: 3 })
  })

  it('passes on what the stream sends', async () => {
    const { socket, state } = follow({ jobs: [RUNNING] })
    await tick()
    socket.send({ event: 'job_started', level: 'info' })
    socket.send({ event: 'summary', summary: summary({ revision: 4, files_total: 4, files_complete: 2, files_skipped: 2 }) })
    expect(state().stage).toBe('Starting')
    expect(state().filesComplete).toBe(2)
  })

  it('is not put back by a slow first answer that arrives after a newer summary', async () => {
    // The stream is usually ahead of the first GET /jobs/{id} answer.
    let answer
    const { sockets, FakeWebSocket } = fakeSockets()
    let state = initialProgressState()
    followJob('job-1', {
      onEvent: event => { state = applyProgressEvent(state, event) },
      fetchFn: () => new Promise(resolve => { answer = resolve }),
      WebSocketImpl: FakeWebSocket,
      location: { protocol: 'http:', host: 'x' },
    })
    sockets[0].send({ event: 'summary', summary: summary({ revision: 9, files_total: 4, files_complete: 3 }) })
    answer({ ok: true, json: async () => RUNNING })
    await tick()
    expect(state.summaryRevision).toBe(9)
    expect(state.filesComplete).toBe(3)
  })

  it.each([
    [{ status: 'completed' }, { completed: true }],
    [{ status: 'cancelled' }, { cancelled: true }],
    [{ status: 'failed', error: 'No files saved', error_type: 'ExportFailed' }, { errorType: 'ExportFailed' }],
  ])('uses an initial %j response once even with a silent socket', async (outcome, expected) => {
    const job = { ...RUNNING, ...outcome, results: [{ 'Source.Name': 'clip.aris' }] }
    const { socket, state, events, requests, jobsSeen } = follow({ jobs: [job, 'busy'] })
    await tick()
    expect(state()).toMatchObject({ ...expected, done: true })
    expect(jobsSeen).toEqual([job])
    socket.serverClose()
    socket.send({ event: 'done', status: 'completed' })
    await tick()
    expect(requests).toHaveLength(1)
    expect(events.filter(e => e.event === 'done')).toHaveLength(1)
    expect(state().connectionWarning).toBeNull()
  })

  it('reports the outcome the stream sends', async () => {
    const { socket, state } = follow({ jobs: [RUNNING] })
    await tick()
    socket.send({ event: 'done', status: 'completed', error: null, error_type: null })
    expect(state()).toMatchObject({ completed: true, stage: 'Complete', error: null })
  })

  it('does not call the stream closing after the outcome a lost connection', async () => {
    const { socket, state, requests } = follow({ jobs: [RUNNING] })
    await tick()
    socket.send({ event: 'done', status: 'completed', error: null, error_type: null })
    socket.serverClose()
    await tick()
    expect(state().error).toBeNull()
    expect(requests).toHaveLength(1)
  })

  describe('when the stream ends before the outcome', () => {
    it('says the connection is lost if the job is still running', async () => {
      // A socket that simply closes used to leave the page waiting for ever.
      const { socket, state, requests } = follow({ jobs: [RUNNING] })
      await tick()
      socket.serverClose()
      await tick()
      expect(requests).toEqual(['/jobs/job-1', '/jobs/job-1'])
      expect(state().connectionWarning).toBe(CONNECTION_LOST_MESSAGE)
      expect(state().done).toBe(false)
    })

    it('says so after an error too, and only once for an error followed by a close', async () => {
      const { socket, events, requests } = follow({ jobs: [RUNNING] })
      await tick()
      socket.error()
      socket.serverClose()
      await tick()
      expect(events.filter(e => e.event === '__connection_lost')).toHaveLength(1)
      expect(requests).toHaveLength(2)
    })

    it('says so if the job cannot be fetched', async () => {
      const { socket, state } = follow({ jobs: [RUNNING, 'down'] })
      await tick()
      socket.error()
      await tick()
      expect(state().connectionWarning).toBe(CONNECTION_LOST_MESSAGE)
    })

    it.each([['missing'], [RUNNING, 'missing']])('stops on a missing job, starting with %j', async (...jobs) => {
      const { socket, state, events } = follow({ jobs })
      await tick()
      socket.serverClose()
      await tick()
      socket.send({ event: 'done', status: 'completed' })
      expect(socket.closed).toBe(true)
      expect(events.filter(e => e.event === '__missing_job')).toHaveLength(1)
      expect(state()).toMatchObject({ missing: true, connectionWarning: null, done: false, error: null })
    })

    it('keeps an initial 404 when the socket closes immediately and the retry fails', async () => {
      const { socket, state } = follow({ jobs: ['missing', 'down'] })
      socket.serverClose()
      await tick()
      expect(state()).toMatchObject({ missing: true, connectionWarning: null })
    })

    it.each(['busy', { status: 'pending' }])('accepts a late outcome after %j', async answer => {
      const { socket, state } = follow({ jobs: [RUNNING, answer] })
      await tick()
      socket.serverClose()
      await tick()
      expect(state()).toMatchObject({ connectionWarning: CONNECTION_LOST_MESSAGE, error: null })
      socket.send({ event: 'done', status: 'completed' })
      expect(state()).toMatchObject({ connectionWarning: null, completed: true })
    })

    it('says so if the request for the job gets no answer', async () => {
      const { socket, state } = follow({ jobs: [RUNNING, 'hang'], timeoutMs: 20 })
      await tick()
      socket.serverClose()
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(state().connectionWarning).toBe(CONNECTION_LOST_MESSAGE)
    })

    it('still shows the latest counts beside the lost-connection message', async () => {
      const later = { ...RUNNING, summary: summary({ revision: 6, files_total: 4, files_complete: 3, files_skipped: 2 }) }
      const { socket, state } = follow({ jobs: [RUNNING, later] })
      await tick()
      socket.serverClose()
      await tick()
      expect(state().filesComplete).toBe(3)
      expect(state().connectionWarning).toBe(CONNECTION_LOST_MESSAGE)
    })

    it('shows the outcome instead if the job has in fact finished', async () => {
      const finished = {
        ...RUNNING,
        status: 'completed',
        error: null,
        error_type: null,
        summary: summary({ revision: 8, files_total: 4, files_complete: 4, files_skipped: 2, job_finished: true }),
      }
      const { socket, state } = follow({ jobs: [RUNNING, finished] })
      await tick()
      socket.serverClose()
      await tick()
      expect(state()).toMatchObject({ completed: true, done: true, error: null, filesComplete: 4, jobFinished: true })
    })

    it('shows why the job failed, with its failure type', async () => {
      const failed = { ...RUNNING, status: 'failed', error: 'Nothing could be saved.', error_type: 'ExportFailed' }
      const { socket, state } = follow({ jobs: [RUNNING, failed] })
      await tick()
      socket.error()
      await tick()
      expect(state()).toMatchObject({ done: true, error: 'Nothing could be saved.', errorType: 'ExportFailed' })
    })

    it('shows a cancelled job as cancelled', async () => {
      const { socket, state } = follow({ jobs: [RUNNING, { ...RUNNING, status: 'cancelled' }] })
      await tick()
      socket.serverClose()
      await tick()
      expect(state()).toMatchObject({ cancelled: true, error: null })
    })
  })

  it('reports nothing after it has been stopped', async () => {
    const { socket, events, stop } = follow({ jobs: [RUNNING] })
    await tick()
    const before = events.length
    stop()
    expect(socket.closed).toBe(true)
    socket.send({ event: 'job_started', level: 'info' })
    socket.serverClose()
    await tick()
    expect(events).toHaveLength(before)
  })

  it('does not report a first answer that arrives after it was stopped', async () => {
    const { events, jobsSeen, stop } = follow({ jobs: [RUNNING] })
    stop()
    await tick()
    expect(events).toEqual([])
    expect(jobsSeen).toEqual([])
  })
})

describe('a job page that is reopened', () => {
  // What a reload of a finished job's page receives: the summary, then the
  // outcome. None of the events that built the summary arrive again.
  const OOM = 'CUDA out of memory. Tried to allocate 2.00 GiB.'
  const MIXED = summary({
    revision: 11,
    files_total: 3,
    files_complete: 1,
    files_skipped: 2,
    job_finished: true,
    file_failures: [
      { file: null, error: OOM, unreadable: false, cause: null },
      { file: 'clipC.aris', error: 'Could not load /data/clipC.aris', unreadable: true, cause: 'unpack requires a buffer' },
    ],
  })

  it('shows the failures, the skipped files and the counts of a mixed job', async () => {
    const job = { id: 'job-1', status: 'completed', config: {}, summary: MIXED }
    const { socket, state } = follow({ jobs: [job] })
    await tick()
    socket.send({ event: 'summary', summary: MIXED })
    socket.send({ event: 'done', status: 'completed', error: null, error_type: null })

    expect(state()).toMatchObject({ completed: true, filesTotal: 3, filesFailed: 2, filesSkipped: 2 })
    expect(state().fileFailures.map(f => f.file)).toEqual([null, 'clipC.aris'])
    expect(state().fileFailures[0].error).toBe(OOM)
    expect(deriveFileCounts(state())).toEqual({ filesAttempted: 3, filesSucceeded: 1, filesNotCompleted: 0 })
  })

  it('still shows the log of a job that ended while no page was open', async () => {
    // The first answer gives the outcome before the stream has sent the log
    // lines that were waiting for a reader. Its messages point to that log.
    const error = 'None of the 2 files could be processed. See the log for the reason given for each file.'
    const job = { id: 'job-1', status: 'failed', error, error_type: 'AllFilesFailed', config: {}, summary: MIXED }
    const { socket, state, events } = follow({ jobs: [job] })
    await tick()
    expect(state()).toMatchObject({ done: true, stage: 'Failed', error })
    expect(socket.closed).toBe(false)

    socket.send({ event: 'summary', summary: MIXED })
    socket.send({ event: 'initialized_dataloader', level: 'info', dataset_size: 100, batch_size: 10 })
    socket.send({ event: 'Progress: 50.0% (5/10)', level: 'debug' })
    socket.send({ event: 'safe_execution_failed', level: 'error', function: '_run', retries: 3, error: 'boom' })
    // The stream's last summary can be newer than the one that came with
    // the job, and then has the more recent counts.
    socket.send({ event: 'summary', summary: { ...MIXED, revision: 12, files_skipped: 3 } })
    socket.send({ event: 'done', status: 'failed', error, error_type: 'AllFilesFailed' })

    expect(state().logEntries.map(entry => entry.event)).toEqual(['initialized_dataloader', 'safe_execution_failed'])
    // The outcome stays as the first answer gave it.
    expect(state()).toMatchObject({ done: true, stage: 'Failed', detecting: false, error, filesFailed: 2 })
    expect(state()).toMatchObject({ summaryRevision: 12, filesSkipped: 3 })
    expect(events.filter(e => e.event === 'done')).toHaveLength(1)
    // The stream has nothing more to send.
    expect(socket.closed).toBe(true)
    socket.send({ event: 'job_started', level: 'info' })
    expect(state().logEntries).toHaveLength(2)
  })

  it('does not take the stream closing after that for a lost connection', async () => {
    const job = { id: 'job-1', status: 'completed', config: {}, summary: MIXED }
    const { socket, state, requests } = follow({ jobs: [job, 'down'] })
    await tick()
    socket.send({ event: 'job_finished', level: 'info', duration_sec: 3 })
    socket.serverClose()
    await tick()
    expect(requests).toHaveLength(1)
    expect(state()).toMatchObject({ completed: true, stage: 'Complete', connectionWarning: null })
    expect(state().logEntries).toHaveLength(1)
  })
})

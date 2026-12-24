// Following one job from the job page: the progress stream, plus the job
// itself over HTTP when the page connects and if the stream drops. Kept out
// of ProgressView so it can be tested without a browser.

import { CONNECTION_LOST_MESSAGE } from './progressUtils'

const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled']

// How long a request for the job may take. Only matters when the stream
// has dropped, where the page waits for the answer before saying so.
export const JOB_REQUEST_TIMEOUT_MS = 10000

const MISSING = Symbol('missing job')

// Returns the job on success, MISSING for HTTP 404, or null on timeout or other failure.
async function fetchJob(jobId, fetchFn, timeoutMs) {
  const controller = new AbortController()
  let timer
  const outOfTime = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(null)
    }, timeoutMs)
  })
  const request = (async () => {
    try {
      const res = await fetchFn(`/jobs/${jobId}`, { signal: controller.signal })
      if (res.status === 404) return MISSING
      return res.ok ? await res.json() : null
    } catch {
      return null
    }
  })()
  try {
    return await Promise.race([request, outOfTime])
  } finally {
    clearTimeout(timer)
  }
}

// Either HTTP response can settle a job, even when the socket never replies.
// The socket is still read after that, for the log lines it has waiting and
// for a summary newer than the one that came with the job.
export function followJob(
  jobId,
  {
    onEvent,
    onJob = () => {},
    fetchFn = fetch,
    WebSocketImpl = WebSocket,
    location = window.location,
    timeoutMs = JOB_REQUEST_TIMEOUT_MS,
  }
) {
  let stopped = false
  // The outcome has been reported: nothing after it is a lost connection.
  let finished = false
  // The stream has sent its own outcome, which is the last thing it sends.
  let streamEnded = false
  let dropped = false
  let fallbackFoundJob = false

  function receiveJob(job) {
    const terminal = TERMINAL_STATUSES.includes(job.status)
    onJob(job, terminal)
    if (job.summary) onEvent({ event: 'summary', summary: job.summary })
    if (terminal && !finished) {
      finished = true
      onEvent({ event: 'done', status: job.status, error: job.error ?? null, error_type: job.error_type ?? null })
      // The stream is left open. A job that ended while no page was open
      // still has its log waiting there, and this answer usually arrives
      // before the stream has sent it. The stream is closed once it has
      // sent its own outcome (see onmessage).
    }
  }

  fetchJob(jobId, fetchFn, timeoutMs).then(job => {
    if (stopped || !job) return
    if (fallbackFoundJob && (finished || !TERMINAL_STATUSES.includes(job.status))) return
    if (job === MISSING) {
      if (!finished) missingJob()
    } else {
      receiveJob(job)
    }
  })

  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocketImpl(`${protocol}//${location.host}/jobs/${jobId}/stream`)

  function missingJob() {
    stopped = true
    socket.close()
    onEvent({ event: '__missing_job' })
  }

  socket.onmessage = message => {
    if (stopped || streamEnded) return
    const data = JSON.parse(message.data)
    if (data.event === 'done') {
      streamEnded = true
      if (finished) {
        // The outcome was already reported from the job itself. The stream
        // was only still being read for the job's log, which ends here.
        socket.close()
        return
      }
      finished = true
    }
    // After an outcome reported from the job itself, these are the log
    // lines the stream had waiting, and its latest summary. The page adds
    // the lines to its log and takes the counts of a newer summary. The
    // stage and the progress bar stay as the outcome left them (see
    // applyProgressEvent).
    onEvent(data)
  }

  // An error is followed by a close, so both arrive for one drop.
  async function streamDropped() {
    if (stopped || finished || dropped) return
    dropped = true
    const job = await fetchJob(jobId, fetchFn, timeoutMs)
    if (stopped || finished) return
    if (job === MISSING) return missingJob()
    if (job) {
      fallbackFoundJob = true
      receiveJob(job)
    }
    if (!finished) {
      onEvent({ event: '__connection_lost', error: CONNECTION_LOST_MESSAGE })
    }
  }
  socket.onerror = streamDropped
  socket.onclose = streamDropped

  return () => {
    stopped = true
    socket.close()
  }
}

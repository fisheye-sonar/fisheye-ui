// Waiting for the backend to answer its first health check. Kept free of
// Electron imports so it can be tested with plain Node against a real
// local server.

const http = require('http')
const { BackendStartError } = require('./backendErrors')

// How long the backend gets to answer its first health check. Importing
// torch on a cold start, with antivirus scanning each file, can take a
// large part of this.
const HEALTH_TIMEOUT_MS = 120000

// How long one request may go without an answer before it is dropped and
// asked again. A healthy backend answers in milliseconds.
const REQUEST_TIMEOUT_MS = 5000

const RETRY_DELAY_MS = 250

// Resolves once GET /health on `port` answers 200. Rejects with a
// BackendStartError('timeout') when `timeoutMs` has passed, whatever state
// the check is in at that moment - including a request that connected and
// never got an answer.
//
// `signal` stops the checking: the request in flight is dropped and no
// timer is left behind. Stopping deliberately does NOT settle the promise.
// The caller races this against the backend exiting, and a rejection from
// here ("the check was stopped") must never be able to reach the user in
// place of the reason the backend exited.
function waitForHealth(
  port,
  { timeoutMs = HEALTH_TIMEOUT_MS, requestTimeoutMs = REQUEST_TIMEOUT_MS, retryDelayMs = RETRY_DELAY_MS, signal } = {}
) {
  return new Promise((resolve, reject) => {
    let stopped = false
    let request = null
    let retryTimer = null
    let deadlineTimer = null

    function stop() {
      stopped = true
      clearTimeout(deadlineTimer)
      clearTimeout(retryTimer)
      request?.destroy()
      signal?.removeEventListener('abort', stop)
    }

    if (signal?.aborted) return
    signal?.addEventListener('abort', stop, { once: true })

    // Its own timer, so the deadline holds even while a request is waiting.
    deadlineTimer = setTimeout(() => {
      stop()
      reject(new BackendStartError('timeout', { timeoutMs }))
    }, timeoutMs)

    function attempt() {
      if (stopped) return
      // Each request can ask for one retry only: a refused connection can
      // report more than one error.
      let answered = false
      const retryOnce = () => {
        if (answered || stopped) return
        answered = true
        retryTimer = setTimeout(attempt, retryDelayMs)
      }
      // agent: false gives each request its own connection, so nothing is
      // kept open once the check is over.
      const req = http.get(
        { host: '127.0.0.1', port, path: '/health', agent: false, timeout: requestTimeoutMs },
        res => {
          res.resume()
          if (stopped) return
          if (res.statusCode === 200) {
            stop()
            resolve()
          } else {
            retryOnce()
          }
        }
      )
      request = req
      req.on('timeout', () => req.destroy(new Error('The health check got no answer')))
      req.on('error', retryOnce)
    }

    attempt()
  })
}

module.exports = { waitForHealth, HEALTH_TIMEOUT_MS, REQUEST_TIMEOUT_MS }

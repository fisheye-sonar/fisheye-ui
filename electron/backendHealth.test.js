const test = require('node:test')
const assert = require('node:assert')
const http = require('http')
const net = require('net')
const path = require('path')
const { execFile } = require('child_process')

const { waitForHealth, HEALTH_TIMEOUT_MS } = require('./backendHealth')
const { BackendStartError } = require('./backendErrors')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// A local HTTP server whose answer to each request is decided by `handler`,
// which is given how many requests came before this one. `port`, `requests()`
// and `close()` are what the tests use.
async function serve(handler) {
  let count = 0
  const sockets = new Set()
  const server = http.createServer((req, res) => handler(count++, req, res))
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    requests: () => count,
    openSockets: () => sockets.size,
    close: () =>
      new Promise(resolve => {
        for (const socket of sockets) socket.destroy()
        server.close(resolve)
      }),
  }
}

// A port nothing is listening on.
async function unusedPort() {
  const server = net.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

// 'resolved', 'rejected' or 'pending', without waiting for the promise.
async function stateOf(promise) {
  const pending = Symbol('pending')
  try {
    return (await Promise.race([promise, Promise.resolve(pending)])) === pending ? 'pending' : 'resolved'
  } catch {
    return 'rejected'
  }
}

test('resolves once the backend answers its health check', async () => {
  const backend = await serve((_, req, res) => res.writeHead(200).end('ok'))
  try {
    await waitForHealth(backend.port, { timeoutMs: 2000 })
    assert.strictEqual(backend.requests(), 1)
  } finally {
    await backend.close()
  }
})

test('keeps asking while the backend answers that it is not ready', async () => {
  const backend = await serve((n, req, res) => res.writeHead(n < 2 ? 503 : 200).end())
  try {
    await waitForHealth(backend.port, { timeoutMs: 2000, retryDelayMs: 10 })
    assert.strictEqual(backend.requests(), 3)
  } finally {
    await backend.close()
  }
})

test('keeps asking while nothing is listening yet, then gives up at the deadline', async () => {
  const port = await unusedPort()
  const started = Date.now()
  await assert.rejects(
    waitForHealth(port, { timeoutMs: 300, retryDelayMs: 10 }),
    err => err instanceof BackendStartError && err.reason === 'timeout' && err.timeoutMs === 300
  )
  const took = Date.now() - started
  assert.ok(took >= 280 && took < 1500, `gave up after ${took} ms`)
})

test('gives up at the deadline when the backend accepts the connection and never answers', async () => {
  // The case the deadline exists for: a request that never comes back used
  // to mean the deadline was never looked at again.
  const backend = await serve(() => {})
  try {
    const started = Date.now()
    await assert.rejects(
      // The single request is allowed far longer than the deadline, so only
      // the deadline itself can end the wait.
      waitForHealth(backend.port, { timeoutMs: 300, requestTimeoutMs: 60000 }),
      err => err instanceof BackendStartError && err.reason === 'timeout' && err.timeoutMs === 300
    )
    const took = Date.now() - started
    assert.ok(took >= 280 && took < 1500, `gave up after ${took} ms`)
    // The request that was still waiting has been dropped, not left open.
    await sleep(50)
    assert.strictEqual(backend.openSockets(), 0)
  } finally {
    await backend.close()
  }
})

test('drops a request that gets no answer and asks again', async () => {
  const backend = await serve((n, req, res) => {
    if (n > 0) res.writeHead(200).end()
  })
  try {
    await waitForHealth(backend.port, { timeoutMs: 3000, requestTimeoutMs: 100, retryDelayMs: 10 })
    assert.strictEqual(backend.requests(), 2)
  } finally {
    await backend.close()
  }
})

test('stopping the check leaves its promise unsettled and sends nothing more', async () => {
  // startBackend races this promise against the backend exiting. If
  // stopping settled it, "the check was stopped" could beat the reason
  // the backend exited to the dialog.
  const backend = await serve((_, req, res) => res.writeHead(503).end())
  try {
    const stop = new AbortController()
    const waiting = waitForHealth(backend.port, { timeoutMs: 400, retryDelayMs: 10, signal: stop.signal })
    await sleep(80)
    stop.abort()
    const requestsWhenStopped = backend.requests()
    assert.ok(requestsWhenStopped > 0)
    // Well past the deadline: stopping cancelled that too.
    await sleep(600)
    assert.strictEqual(await stateOf(waiting), 'pending')
    assert.ok(backend.requests() <= requestsWhenStopped + 1, 'no more than a request already on its way')
  } finally {
    await backend.close()
  }
})

test('a check that was stopped before it began sends nothing', async () => {
  const backend = await serve((_, req, res) => res.writeHead(200).end())
  try {
    const waiting = waitForHealth(backend.port, { timeoutMs: 200, signal: AbortSignal.abort() })
    await sleep(300)
    assert.strictEqual(await stateOf(waiting), 'pending')
    assert.strictEqual(backend.requests(), 0)
  } finally {
    await backend.close()
  }
})

// Runs `script` in a new Node process with `port` as its argument and
// resolves with how long the process took to end by itself.
function runToExit(script, port) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['-e', script, String(port)], { cwd: __dirname, timeout: 10000 }, err => {
      if (err) reject(err)
      else resolve(Date.now() - started)
    })
  })
}

const MODULE = JSON.stringify(path.join(__dirname, 'backendHealth.js'))

test('leaves nothing running after giving up', async () => {
  const backend = await serve(() => {})
  try {
    const took = await runToExit(
      `require(${MODULE}).waitForHealth(+process.argv[1], { timeoutMs: 200 }).catch(() => {})`,
      backend.port
    )
    assert.ok(took < 5000, `the process took ${took} ms to end`)
  } finally {
    await backend.close()
  }
})

test('leaves nothing running after being stopped', async () => {
  // With the real two-minute deadline: a timer or request left behind
  // would keep this process alive until the test's own time limit.
  const backend = await serve(() => {})
  try {
    const took = await runToExit(
      `const stop = new AbortController()
       require(${MODULE}).waitForHealth(+process.argv[1], { signal: stop.signal })
       setTimeout(() => stop.abort(), 100)`,
      backend.port
    )
    assert.ok(took < 5000, `the process took ${took} ms to end`)
  } finally {
    await backend.close()
  }
})

test('the backend gets two minutes to start', () => {
  assert.strictEqual(HEALTH_TIMEOUT_MS, 120000)
})

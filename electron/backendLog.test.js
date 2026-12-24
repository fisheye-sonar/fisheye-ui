const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { stripAnsi, createLogTail, rotateLogs, openBackendLog } = require('./backendLog')

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fisheye-backend-log-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const read = file => fs.readFileSync(file, 'utf8')
const FIXED_TIME = { now: () => new Date('2026-01-02T03:04:05.000Z') }

test('stripAnsi removes colour codes and leaves the text', () => {
  assert.equal(stripAnsi('\u001b[31mERROR\u001b[0m:    boom'), 'ERROR:    boom')
  assert.equal(stripAnsi('\u001b[2m2026-01-02\u001b[0m [\u001b[32m\u001b[1minfo\u001b[0m] started'), '2026-01-02 [info] started')
  assert.equal(stripAnsi('plain text'), 'plain text')
})

test('stripAnsi removes terminal title sequences', () => {
  assert.equal(stripAnsi('\u001b]0;window title\u0007ready'), 'ready')
})

test('the tail joins a line that arrives in pieces', () => {
  const tail = createLogTail()
  tail.push('Traceback (most rec')
  tail.push('ent call last):\n  File "app.py"')
  tail.push(', line 3\nImportError: no torch\n')
  assert.deepEqual(tail.lines(), ['Traceback (most recent call last):', '  File "app.py", line 3', 'ImportError: no torch'])
})

test('the tail shows an unfinished last line', () => {
  const tail = createLogTail()
  tail.push('first\nstill being writ')
  assert.deepEqual(tail.lines(), ['first', 'still being writ'])
})

test('the tail keeps only the most recent lines', () => {
  const tail = createLogTail(3)
  tail.push('one\ntwo\nthree\nfour\nfive\n')
  assert.deepEqual(tail.lines(), ['three', 'four', 'five'])
})

test('the tail drops blank lines, Windows line endings and colour codes', () => {
  const tail = createLogTail()
  tail.push('\u001b[31mfirst\u001b[0m\r\n\r\n   \r\nsecond\r\n')
  assert.deepEqual(tail.lines(), ['first', 'second'])
})

test('the tail leaves out requests the backend answered normally', () => {
  const tail = createLogTail()
  tail.push('INFO:     127.0.0.1:52301 - "GET /jobs/active HTTP/1.1" 200 OK\n')
  tail.push('RuntimeError: CUDA error: out of memory\n')
  tail.push('INFO:     127.0.0.1:52301 - "GET /health HTTP/1.1" 200 OK\n')
  tail.push('INFO:     127.0.0.1:52301 - "POST /jobs HTTP/1.1" 201 Created\n')
  assert.deepEqual(tail.lines(), ['RuntimeError: CUDA error: out of memory'])
})

test('the tail keeps requests that failed', () => {
  const tail = createLogTail()
  tail.push('INFO:     127.0.0.1:52301 - "POST /jobs HTTP/1.1" 500 Internal Server Error\n')
  tail.push('INFO:     127.0.0.1:52301 - "GET /jobs/x HTTP/1.1" 404 Not Found\n')
  assert.equal(tail.lines().length, 2)
})

test('routine requests are still written to the log file', t => {
  const dir = tempDir(t)
  const log = openBackendLog(dir, FIXED_TIME)
  log.write('INFO:     127.0.0.1:52301 - "GET /jobs/active HTTP/1.1" 200 OK\n')
  log.close()
  assert.match(read(log.path), /GET \/jobs\/active/)
  assert.deepEqual(log.tail(), [])
})

test('the tail keeps indentation, which a traceback needs', () => {
  const tail = createLogTail()
  tail.push('    raise ValueError("x")\n')
  assert.deepEqual(tail.lines(), ['    raise ValueError("x")'])
})

test('the tail shortens a very long line', () => {
  const tail = createLogTail(5, 10)
  tail.push(`${'x'.repeat(50)}\n`)
  assert.deepEqual(tail.lines(), [`${'x'.repeat(10)}…`])
})

test('the tail does not hold an endless line in memory', () => {
  const tail = createLogTail(5, 10)
  for (let i = 0; i < 100; i++) tail.push('y'.repeat(30))
  const lines = tail.lines()
  assert.ok(lines.length <= 5)
  assert.ok(lines.every(line => line.length <= 11))
})

test('rotateLogs moves each log along and drops the oldest', t => {
  const dir = tempDir(t)
  fs.writeFileSync(path.join(dir, 'backend.log'), 'newest')
  fs.writeFileSync(path.join(dir, 'backend.1.log'), 'older')
  fs.writeFileSync(path.join(dir, 'backend.2.log'), 'oldest')

  rotateLogs(dir, 2)

  assert.equal(fs.existsSync(path.join(dir, 'backend.log')), false)
  assert.equal(read(path.join(dir, 'backend.1.log')), 'newest')
  assert.equal(read(path.join(dir, 'backend.2.log')), 'older')
  assert.equal(fs.existsSync(path.join(dir, 'backend.3.log')), false)
})

test('rotateLogs copes with a folder that has no logs yet', t => {
  const dir = tempDir(t)
  assert.doesNotThrow(() => rotateLogs(dir))
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('openBackendLog creates the folder and records output without colour codes', t => {
  const dir = path.join(tempDir(t), 'logs')
  const log = openBackendLog(dir, FIXED_TIME)
  log.write('\u001b[32mINFO\u001b[0m: starting\n')
  log.write('ImportError: no torch\n')
  log.close()

  assert.equal(log.path, path.join(dir, 'backend.log'))
  assert.equal(
    read(log.path),
    '[FishEye 2026-01-02T03:04:05.000Z] Backend starting\nINFO: starting\nImportError: no torch\n'
  )
  assert.deepEqual(log.tail(), ['INFO: starting', 'ImportError: no torch'])
})

test('notes go to the file but not into the tail quoted to the user', t => {
  const dir = tempDir(t)
  const log = openBackendLog(dir, FIXED_TIME)
  log.write('boom\n')
  log.note('Backend exited (code 1, signal null)')
  log.close()

  assert.match(read(log.path), /\[FishEye 2026-01-02T03:04:05\.000Z\] Backend exited \(code 1, signal null\)\n$/)
  assert.deepEqual(log.tail(), ['boom'])
})

test('each start gets a fresh log and keeps the previous ones', t => {
  const dir = tempDir(t)
  const first = openBackendLog(dir, FIXED_TIME)
  first.write('first run\n')
  first.close()
  const second = openBackendLog(dir, FIXED_TIME)
  second.write('second run\n')
  second.close()

  assert.match(read(path.join(dir, 'backend.log')), /second run/)
  assert.doesNotMatch(read(path.join(dir, 'backend.log')), /first run/)
  assert.match(read(path.join(dir, 'backend.1.log')), /first run/)
})

test('only the configured number of old logs is kept', t => {
  const dir = tempDir(t)
  for (let run = 1; run <= 5; run++) {
    const log = openBackendLog(dir, { ...FIXED_TIME, keep: 2 })
    log.write(`run ${run}\n`)
    log.close()
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), ['backend.1.log', 'backend.2.log', 'backend.log'])
  assert.match(read(path.join(dir, 'backend.log')), /run 5/)
  assert.match(read(path.join(dir, 'backend.1.log')), /run 4/)
  assert.match(read(path.join(dir, 'backend.2.log')), /run 3/)
})

test('a log that grows past the limit continues in a fresh file', t => {
  const dir = tempDir(t)
  const log = openBackendLog(dir, { ...FIXED_TIME, maxBytes: 200 })
  for (let i = 0; i < 10; i++) log.write(`${String(i).repeat(60)}\n`)
  log.close()

  const files = fs.readdirSync(dir).sort()
  assert.ok(files.includes('backend.1.log'), `expected a rotated log, got ${files}`)
  for (const file of files) {
    assert.ok(fs.statSync(path.join(dir, file)).size < 400, `${file} is too large`)
  }
  // The newest output is in the current file, and nothing was lost from the tail.
  assert.match(read(path.join(dir, 'backend.log')), /9{60}/)
  assert.equal(log.tail().length, 10)
})

test('a log folder that cannot be created leaves the tail working', t => {
  const dir = tempDir(t)
  const blocker = path.join(dir, 'not-a-folder')
  fs.writeFileSync(blocker, '')

  const log = openBackendLog(path.join(blocker, 'logs'))
  assert.equal(log.path, null)
  assert.doesNotThrow(() => {
    log.write('still captured\n')
    log.note('ignored')
    log.close()
  })
  assert.deepEqual(log.tail(), ['still captured'])
})

test('writing after close does nothing', t => {
  const dir = tempDir(t)
  const log = openBackendLog(dir, FIXED_TIME)
  log.close()
  assert.doesNotThrow(() => log.write('late\n'))
  assert.doesNotMatch(read(log.path), /late/)
})

test('a crash snapshot survives rotation and is replaced on the next crash', t => {
  const dir = tempDir(t)
  const first = openBackendLog(dir)
  first.write('first crash')
  const snapshot = first.saveCrash()
  first.close()
  const next = openBackendLog(dir)
  next.write('second crash')
  assert.match(read(snapshot), /first crash/)
  assert.equal(next.saveCrash(), snapshot)
  assert.match(read(snapshot), /second crash/)
  assert.doesNotMatch(read(snapshot), /first crash/)
  next.close()
})

test('a traceback that triggers rotation survives in the crash snapshot', t => {
  const log = openBackendLog(tempDir(t), { maxBytes: 200 })
  log.write('Traceback\n' + 'x'.repeat(200) + '\nFinal error\n')
  log.note('Backend exited')
  const contents = read(log.saveCrash())
  assert.match(contents, /Final error/)
  assert.match(contents, /Backend exited/)
  log.close()
})

test('a failed snapshot leaves the dialog tail available without a path', t => {
  const dir = tempDir(t)
  fs.mkdirSync(path.join(dir, 'last-crash.log'))
  const log = openBackendLog(dir)
  log.write('crashed\n')
  assert.equal(log.saveCrash(), null)
  assert.deepEqual(log.tail(), ['crashed'])
  log.close()
})

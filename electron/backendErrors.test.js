const test = require('node:test')
const assert = require('node:assert/strict')
const {
  BackendStartError,
  describeExit,
  explainBackendOutput,
  describeBackendStartFailure,
  describeBackendCrash,
  reloadUrl,
} = require('./backendErrors')

const LOG_PATH = '/Users/me/Library/Application Support/FishEye/logs/backend.log'

const IMPORT_TRACEBACK = [
  'Traceback (most recent call last):',
  '  File "fisheye_ui/app.py", line 12, in <module>',
  '    import torch',
  "ModuleNotFoundError: No module named 'torch'",
]

// An error as Node raises it when a program cannot be launched.
function spawnError(code, message) {
  return new BackendStartError('spawn-error', { cause: Object.assign(new Error(message), { code }) })
}

test('BackendStartError keeps a one-line summary for the console', () => {
  assert.equal(
    new BackendStartError('exited', { code: 1, signal: null }).message,
    'Backend exited before becoming healthy (code 1, signal null)'
  )
  assert.equal(new BackendStartError('timeout', { timeoutMs: 120000 }).message, 'Backend did not become healthy within 120s')
  assert.match(spawnError('ENOENT', 'spawn x ENOENT').message, /could not be launched: spawn x ENOENT/)
})

test('describeExit names plain exit codes and signals', () => {
  assert.equal(describeExit(1, null), 'exit code 1')
  assert.equal(describeExit(null, 'SIGKILL'), 'SIGKILL: stopped by the operating system')
  assert.equal(describeExit(null, 'SIGSEGV'), 'SIGSEGV: memory access error')
  assert.equal(describeExit(null, 'SIGUSR2'), 'SIGUSR2')
  assert.equal(describeExit(null, null), 'no exit code')
})

test('describeExit shows a Windows crash code the way Windows documents it', () => {
  assert.equal(describeExit(3221225477, null), 'exit code 0xC0000005: access violation')
  assert.equal(describeExit(3221225781, null), 'exit code 0xC0000135: a required DLL was not found')
  assert.equal(describeExit(0xc0000999, null), 'exit code 0xC0000999')
})

test('explainBackendOutput recognises common causes', () => {
  const cases = [
    ['ERROR:    [Errno 48] error while attempting to bind on address: address already in use', /network port/],
    ['OSError: [WinError 10048] Only one usage of each socket address is normally permitted', /network port/],
    ['OSError: [Errno 28] No space left on device', /disk is full/],
    ["ModuleNotFoundError: No module named 'torch'", /missing or damaged/],
    ['ImportError: DLL load failed while importing _C: The specified module could not be found.', /missing or damaged/],
    ["PermissionError: [Errno 13] Permission denied: '/data/settings.json'", /not allowed to read or write/],
    ['MemoryError', /ran out of memory/],
    ['OSError: [WinError 1455] The paging file is too small for this operation to complete', /ran out of memory/],
  ]
  for (const [line, expected] of cases) {
    assert.match(explainBackendOutput(['INFO: starting', line]), expected, line)
  }
})

test('explainBackendOutput goes by the most recent problem', () => {
  const advice = explainBackendOutput([
    "PermissionError: [Errno 13] Permission denied: 'x'",
    'OSError: [Errno 28] No space left on device',
  ])
  assert.match(advice, /disk is full/)
})

test('explainBackendOutput says nothing about output it does not recognise', () => {
  assert.equal(explainBackendOutput(['INFO: starting', 'ValueError: something odd']), null)
  assert.equal(explainBackendOutput([]), null)
  assert.equal(explainBackendOutput(undefined), null)
})

test('a backend that exits at startup is explained from its own output', () => {
  const error = new BackendStartError('exited', { code: 1, signal: null })
  const { title, message, detail } = describeBackendStartFailure(error, { tail: IMPORT_TRACEBACK, logPath: LOG_PATH })

  assert.equal(title, 'FishEye failed to start')
  assert.equal(message, "FishEye's processing engine stopped while it was starting up (exit code 1).")
  assert.match(detail, /^Part of FishEye's installation is missing or damaged\. Reinstall FishEye\./)
  assert.match(detail, /Last output from the engine:\nTraceback \(most recent call last\):/)
  assert.match(detail, /ModuleNotFoundError: No module named 'torch'/)
  assert.ok(detail.endsWith(`Full log: ${LOG_PATH}`))
  // The words written for the user, as opposed to the quoted output and path.
  assert.doesNotMatch(`${message} ${detail.split('\n\n')[0]}`, /[Bb]ackend|healthy/)
})

test('an unrecognised exit still quotes the output and points to the log', () => {
  const error = new BackendStartError('exited', { code: 3, signal: null })
  const { detail } = describeBackendStartFailure(error, { tail: ['ValueError: something odd'], logPath: LOG_PATH })
  assert.match(detail, /^Start FishEye again\. If it keeps happening, reinstall FishEye/)
  assert.match(detail, /ValueError: something odd/)
  assert.match(detail, /Full log: /)
})

test('a backend killed at startup is explained from how it died', () => {
  const error = new BackendStartError('exited', { code: null, signal: 'SIGKILL' })
  const { message, detail } = describeBackendStartFailure(error, { tail: [], logPath: LOG_PATH })
  assert.match(message, /\(SIGKILL: stopped by the operating system\)/)
  assert.match(detail, /ran out of memory/)
  assert.match(detail, /The engine printed nothing before this happened\./)
})

test('a missing Windows DLL is reported as a damaged installation', () => {
  const error = new BackendStartError('exited', { code: 3221225781, signal: null })
  const { message, detail } = describeBackendStartFailure(error, { tail: [], logPath: LOG_PATH })
  assert.match(message, /exit code 0xC0000135: a required DLL was not found/)
  assert.match(detail, /missing or damaged\. Reinstall FishEye\./)
})

test('only the last lines of a long output are quoted, and long lines are cut', () => {
  const tail = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`)
  tail.push('x'.repeat(400))
  const error = new BackendStartError('exited', { code: 1, signal: null })
  const { detail } = describeBackendStartFailure(error, { tail, logPath: LOG_PATH })
  assert.doesNotMatch(detail, /line 29\n/)
  assert.match(detail, /line 30\n/)
  assert.match(detail, new RegExp(`\\n${'x'.repeat(160)}…\\n`))
})

test('a start that times out says how long was waited and what usually causes it', () => {
  const error = new BackendStartError('timeout', { timeoutMs: 120000 })
  const { message, detail } = describeBackendStartFailure(error, { tail: ['INFO: loading models'], logPath: LOG_PATH })
  assert.equal(message, "FishEye's processing engine did not finish starting within 2 minutes.")
  assert.match(detail, /first start after installing or updating can be slow/)
  assert.match(detail, /INFO: loading models/)
  assert.match(detail, /Full log: /)
})

test('a missing backend program is reported as a damaged installation', () => {
  const { message, detail } = describeBackendStartFailure(spawnError('ENOENT', 'spawn /x/fisheye-ui-backend ENOENT'), {
    logPath: LOG_PATH,
    isPackaged: true,
  })
  assert.equal(message, "FishEye's processing engine is missing from this installation.")
  assert.match(detail, /quarantined a FishEye file, then reinstall FishEye/)
  assert.doesNotMatch(detail, /PyInstaller/)
})

test('in development a missing backend program points to the build step', () => {
  const { detail } = describeBackendStartFailure(spawnError('ENOENT', 'spawn ENOENT'), {
    isPackaged: false,
    backendPath: '/repo/packaging/pyinstaller/dist/fisheye-ui-backend/fisheye-ui-backend',
  })
  assert.match(detail, /build the backend with PyInstaller first/)
  assert.match(detail, /\/repo\/packaging\/pyinstaller\/dist\/fisheye-ui-backend\/fisheye-ui-backend/)
})

test('a blocked backend program points to security software', () => {
  for (const code of ['EACCES', 'EPERM']) {
    const { message, detail } = describeBackendStartFailure(spawnError(code, `spawn ${code}`), { logPath: LOG_PATH })
    assert.match(message, /was blocked from running \(spawn E/)
    assert.match(detail, /Security or antivirus software/)
  }
})

test('any other launch failure keeps the original error', () => {
  const { message, detail } = describeBackendStartFailure(spawnError('UNKNOWN', 'spawn UNKNOWN'), { logPath: LOG_PATH })
  assert.equal(message, "FishEye's processing engine could not be launched (spawn UNKNOWN).")
  assert.match(detail, /Start FishEye again/)
})

test('a log that could not be saved is said so, not shown as a blank path', () => {
  const error = new BackendStartError('exited', { code: 1, signal: null })
  const { detail } = describeBackendStartFailure(error, { tail: ['boom'], logPath: null })
  assert.doesNotMatch(detail, /Full log/)
  assert.match(detail, /could not be saved to a file/)
})

test('an unexpected error is reported as it is', () => {
  const { message, detail } = describeBackendStartFailure(new Error('listen EADDRNOTAVAIL'), { logPath: LOG_PATH })
  assert.equal(message, 'FishEye could not start.')
  assert.match(detail, /^listen EADDRNOTAVAIL/)
})

test('a crash says what happened to the job and how to carry on', () => {
  const { title, message, detail } = describeBackendCrash({
    code: 1,
    signal: null,
    tail: ['ValueError: something odd'],
    logPath: LOG_PATH,
  })
  assert.equal(title, 'FishEye stopped working')
  assert.equal(message, "FishEye's processing engine stopped unexpectedly (exit code 1).")
  assert.match(detail, /^If a job was running, it was interrupted\. Start it again after restarting FishEye\./)
  assert.match(detail, /Outputs that had already been written for finished files are still in its results folder\./)
  assert.match(detail, /A summary CSV, if one was selected, is written at the end of a job, so it may be missing\./)
  // Nothing about what was saved is certain after a crash.
  assert.doesNotMatch(detail, /will be missing|Results for the files it had already finished are/)
  assert.match(detail, /Restart FishEye to carry on\. Results of earlier jobs are kept\./)
  assert.match(detail, /Last output from the engine:\nValueError: something odd/)
  assert.ok(detail.endsWith(`Full log: ${LOG_PATH}`))
})

test('a crash is explained from the output when it is recognisable', () => {
  const { detail } = describeBackendCrash({
    code: 1,
    signal: null,
    tail: ['MemoryError'],
    logPath: LOG_PATH,
  })
  assert.match(detail, /^The computer ran out of memory\. Close other programs, then try again\./)
})

test('a crash is not explained from an older error that the dialog does not quote', () => {
  // An earlier job could not write a file and carried on. Much later the
  // engine dies of something else, with that line still in the kept output.
  const tail = [
    "PermissionError: [Errno 13] Permission denied: '/Volumes/USB/out/FCe_clip_ID_.txt'",
    ...Array.from({ length: 20 }, (_, i) => `[info     ] processing frame batch ${i + 1}`),
    'Fatal Python error: Segmentation fault',
  ]
  const { detail } = describeBackendCrash({ code: null, signal: 'SIGSEGV', tail, logPath: LOG_PATH })
  assert.doesNotMatch(detail, /not allowed to read or write/)
  assert.doesNotMatch(detail, /Permission denied/)
  assert.match(detail, /^If a job was running, it was interrupted\./)
  assert.match(detail, /Fatal Python error: Segmentation fault/)
})

test('advice from the output always refers to a line the dialog quotes', () => {
  const tail = [
    ...Array.from({ length: 30 }, (_, i) => `[info     ] line ${i + 1}`),
    'OSError: [Errno 28] No space left on device',
    ...Array.from({ length: 11 }, (_, i) => `[info     ] later line ${i + 1}`),
  ]
  const crash = describeBackendCrash({ code: 1, signal: null, tail, logPath: LOG_PATH })
  assert.match(crash.detail, /^The disk is full\./)
  assert.match(crash.detail, /Last output from the engine:\nOSError: \[Errno 28\] No space left on device\n/)

  // One line further back, it is no longer quoted and no longer advised on.
  const older = describeBackendCrash({ code: 1, signal: null, tail: [...tail, '[info     ] one more'], logPath: LOG_PATH })
  assert.doesNotMatch(older.detail, /disk is full|No space left/)
})

test('a start-up failure is not explained from output the dialog does not quote either', () => {
  const tail = [
    "PermissionError: [Errno 13] Permission denied: 'cache.lock'",
    ...Array.from({ length: 20 }, (_, i) => `[info     ] loading part ${i + 1}`),
  ]
  const exited = describeBackendStartFailure(new BackendStartError('exited', { code: 3, signal: null }), { tail, logPath: LOG_PATH })
  assert.match(exited.detail, /^Start FishEye again\. If it keeps happening, reinstall FishEye/)
  const timedOut = describeBackendStartFailure(new BackendStartError('timeout', { timeoutMs: 120000 }), { tail, logPath: LOG_PATH })
  assert.match(timedOut.detail, /^The first start after installing or updating can be slow/)
})

test('running out of graphics memory is not blamed on the computer\'s memory', () => {
  for (const line of [
    'RuntimeError: CUDA out of memory. Tried to allocate 2.00 GiB',
    'RuntimeError: CUDA error: out of memory',
    'RuntimeError: MPS backend out of memory (MPS allocated: 17.9 GB)',
  ]) {
    const { detail } = describeBackendCrash({ code: 1, signal: null, tail: [line], logPath: LOG_PATH })
    assert.match(detail, /^The graphics card ran out of memory\. When you run the job again, lower "Frames per batch"/, line)
  }
})

test('a backend killed by the operating system points to memory', () => {
  const { message, detail } = describeBackendCrash({ code: null, signal: 'SIGKILL', tail: [], logPath: LOG_PATH })
  assert.match(message, /stopped unexpectedly \(SIGKILL: stopped by the operating system\)/)
  assert.match(detail, /^This usually means the computer ran out of memory\./)
  assert.match(detail, /The engine printed nothing before this happened\./)
})

test('a Windows crash code is shown in the form Windows documents', () => {
  const { message } = describeBackendCrash({ code: 3221225477, signal: null })
  assert.match(message, /exit code 0xC0000005: access violation/)
})

test('a crash with nothing known about it still produces a usable dialog', () => {
  const { message, detail } = describeBackendCrash()
  assert.match(message, /stopped unexpectedly \(no exit code\)/)
  assert.match(detail, /Restart FishEye to carry on/)
  assert.match(detail, /could not be saved to a file/)
})

test('reloadUrl returns to the same page on the new port', () => {
  assert.equal(reloadUrl('http://127.0.0.1:51000/?job=abc123', 52000), 'http://127.0.0.1:52000/?job=abc123')
  assert.equal(reloadUrl('http://127.0.0.1:51000/', 52000), 'http://127.0.0.1:52000/')
  assert.equal(reloadUrl('http://127.0.0.1:51000', 52000), 'http://127.0.0.1:52000/')
  assert.equal(reloadUrl('http://127.0.0.1:51000/?job=a#log', 52000), 'http://127.0.0.1:52000/?job=a#log')
})

test('reloadUrl falls back to the start page when no page was loaded', () => {
  assert.equal(reloadUrl('', 52000), 'http://127.0.0.1:52000')
  assert.equal(reloadUrl(undefined, 52000), 'http://127.0.0.1:52000')
})

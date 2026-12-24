// main.js itself: how it starts the backend, what it does when the backend
// will not start or dies, and what it tells the user. Each test runs the
// real main.js in a process of its own (testing/runMain.js), with Electron
// replaced by a stand-in and the backend by a fake (testing/fakeBackend.js).
// The helper modules main.js calls have tests of their own; this is the
// order it calls them in.

const { describe, test } = require('node:test')
const assert = require('node:assert')
const path = require('path')
const { execFile } = require('child_process')

const HARNESS = path.join(__dirname, 'testing', 'runMain.js')
const PAGE = 'http://127.0.0.1:PORT'

// Runs one scenario to the end and returns what main.js did.
function runMain(scenario, env = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [HARNESS, scenario],
      { env: { ...process.env, ...env }, timeout: 30000 },
      (error, stdout, stderr) => {
        const events = stdout
          .split('\n')
          .filter(line => line.startsWith('@@'))
          .map(line => JSON.parse(line.slice(2)))
        if (error) {
          reject(new Error(`main.js did not finish (${scenario}): ${error.message}\n${stdout}\n${stderr}`))
          return
        }
        const values = label => events.filter(event => event.label === label).map(event => event.value)
        resolve({
          events,
          starts: values('SPAWN').length,
          pages: values('LOADURL'),
          dialogs: values('DIALOG'),
          backendStopped: values('KILL').length > 0,
          quit: values('QUIT').length === 1,
          log: values('LOG')[0],
          crashLog: values('CRASH_LOG')[0],
        })
      }
    )
  })
}

describe('main.js', { concurrency: true }, () => {
  test('starts the backend, opens its page, and stops it on quit', async () => {
    const run = await runMain('quit-normally')
    assert.strictEqual(run.starts, 1)
    assert.deepStrictEqual(run.pages, [PAGE])
    assert.deepStrictEqual(run.dialogs, [])
    assert.ok(run.backendStopped)
    assert.ok(run.quit)
  })

  test('says why when the backend exits while it is starting', async () => {
    const run = await runMain('crash-at-start')
    assert.deepStrictEqual(run.pages, [])
    assert.strictEqual(run.dialogs.length, 1)
    const [dialog] = run.dialogs
    assert.strictEqual(dialog.title, 'FishEye failed to start')
    assert.match(dialog.message, /stopped while it was starting up \(exit code 1\)/)
    // The last of what the backend printed, which arrives after its exit.
    assert.match(dialog.detail, /ImportError: DLL load failed/)
    assert.match(dialog.detail, /Full log: .*backend\.log/)
    assert.deepStrictEqual(dialog.buttons, ['Quit', 'Show the log file'])
    assert.ok(run.quit)
    // The same output is in the log file, with the colour codes removed.
    assert.match(run.log, /^INFO: {5}Started server process$/m)
    assert.match(run.log, /ImportError: DLL load failed/)
    assert.match(run.log, /Failed to start: Backend exited before becoming healthy/)
  })

  test('an exit beats a late health response while output is draining', async () => {
    const run = await runMain('exit-before-health')
    assert.deepStrictEqual(run.pages, [])
    assert.strictEqual(run.dialogs.length, 1)
    assert.match(run.dialogs[0].message, /stopped while it was starting up/)
    assert.match(run.dialogs[0].detail, /Late startup traceback/)
  })

  test('says so when the backend cannot be launched at all', async () => {
    const run = await runMain('cannot-launch')
    assert.deepStrictEqual(run.pages, [])
    assert.strictEqual(run.dialogs.length, 1)
    assert.strictEqual(run.dialogs[0].title, 'FishEye failed to start')
    assert.match(run.dialogs[0].message, /missing from this installation/)
    assert.ok(run.quit)
  })

  test('gives up on a backend that accepts the connection and never answers', async () => {
    // Without a deadline that holds, this is an app with no window and no
    // message, for ever.
    const run = await runMain('silent-backend', { HEALTH_MS: '1000' })
    assert.deepStrictEqual(run.pages, [])
    assert.strictEqual(run.dialogs.length, 1)
    assert.strictEqual(run.dialogs[0].title, 'FishEye failed to start')
    assert.match(run.dialogs[0].message, /did not finish starting/)
    // It is still running, so it has to be stopped.
    assert.ok(run.backendStopped)
    assert.ok(run.quit)
  })

  test('reports the exit, not a timeout, when a silent backend dies before the deadline', async () => {
    const run = await runMain('silent-then-crash', { HEALTH_MS: '10000' })
    assert.strictEqual(run.dialogs.length, 1)
    assert.match(run.dialogs[0].message, /stopped while it was starting up/)
    assert.match(run.dialogs[0].detail, /paging file is too small/)
  })

  test('offers to restart after a crash, and reopens the page that was showing', async () => {
    const run = await runMain('crash-then-restart')
    assert.strictEqual(run.dialogs.length, 1)
    const [dialog] = run.dialogs
    assert.strictEqual(dialog.title, 'FishEye stopped working')
    assert.match(run.crashLog, /CUDA error: out of memory/)
    assert.match(dialog.message, /stopped unexpectedly/)
    assert.match(dialog.detail, /graphics card ran out of memory/)
    assert.deepStrictEqual(dialog.buttons, ['Restart FishEye', 'Quit', 'Show the log file'])
    assert.strictEqual(dialog.clicked, 'Restart FishEye')
    assert.ok(run.events.some(e => e.label === 'RESTARTING'))
    assert.ok(dialog.hasParentWindow)
    // A second backend, and the job that was open, on its new address.
    assert.strictEqual(run.starts, 2)
    assert.deepStrictEqual(run.pages, [PAGE, `${PAGE}/?job=abc123`])
  })

  test('quits after a crash when asked to, without starting another backend', async () => {
    const run = await runMain('crash-then-quit')
    assert.strictEqual(run.dialogs.length, 1)
    assert.strictEqual(run.dialogs[0].clicked, 'Quit')
    assert.strictEqual(run.starts, 1)
    assert.deepStrictEqual(run.pages, [PAGE])
    assert.ok(run.quit)
    assert.match(run.log, /CUDA error: out of memory/)
  })

  for (const scenario of ['sync-EACCES', 'sync-EPERM', 'async-EACCES']) {
    test('explains blocked launch for ' + scenario, async () => {
      const run = await runMain(scenario)
      assert.match(run.dialogs[0].message, /blocked from running/)
      assert.deepStrictEqual(run.pages, [])
      assert.ok(run.quit)
    })
  }

  test('closing the macOS window during restart quietly stops the replacement', async () => {
    const run = await runMain('crash-then-close')
    assert.strictEqual(run.starts, 2)
    assert.deepStrictEqual(run.dialogs.map(d => d.title), ['FishEye stopped working'])
    assert.deepStrictEqual(run.pages, [PAGE])
    assert.ok(run.backendStopped && run.events.some(e => e.label === 'STOPPED'))
    assert.ok(!run.quit)
  })

  test('says why when the restart fails as well', async () => {
    const run = await runMain('crash-restart-fails')
    assert.strictEqual(run.starts, 2)
    assert.deepStrictEqual(
      run.dialogs.map(dialog => dialog.title),
      ['FishEye stopped working', 'FishEye failed to start']
    )
    assert.match(run.crashLog, /CUDA error: out of memory/)
    assert.match(run.dialogs[1].detail, /ImportError: DLL load failed/)
    assert.deepStrictEqual(run.pages, [PAGE])
    assert.ok(run.quit)
  })
})

// Runs the real main.js under plain Node for main.test.js: Electron itself
// is replaced by a stand-in that records what main.js asks of it, and the
// backend by fakeBackend.js. Everything else (starting the backend, the
// health check, the log file, the dialogs' wording) is the real code.
//
//   node runMain.js SCENARIO
//
// Reports what happened as lines of "@@" + JSON on stdout, among whatever
// main.js and the backend print themselves. HEALTH_MS shortens the
// start-up deadline so a backend that never answers need not take two
// minutes.
const Module = require('module')
const childProcess = require('child_process')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')

const scenario = process.argv[2]
if (scenario === 'crash-then-close') Object.defineProperty(process, 'platform', { value: 'darwin' })

// What the backend does each time it is started, in order.
const BACKEND_MODES = {
  'quit-normally': ['ok'],
  'crash-at-start': ['crash-at-start'],
  'exit-before-health': ['exit-before-health'],
  'async-EACCES': ['async-EACCES'],
  'sync-EACCES': ['EACCES'],
  'sync-EPERM': ['EPERM'],
  'crash-then-close': ['ok', 'silent'],
  'cannot-launch': ['cannot-launch'],
  'silent-backend': ['silent'],
  'silent-then-crash': ['silent-then-crash'],
  'crash-then-restart': ['ok', 'ok'],
  'crash-then-quit': ['ok'],
  'crash-restart-fails': ['ok', 'crash-at-start'],
}
// Which button is pressed in each dialog, in order. 0 unless listed.
const CLICKS = {
  'crash-then-quit': [1],
}

const modes = BACKEND_MODES[scenario]
if (!modes) {
  console.error(`Unknown scenario: ${scenario}`)
  process.exit(2)
}

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'fisheye-main-test-'))
const report = (label, value = null) => process.stdout.write(`\n@@${JSON.stringify({ label, value })}\n`)
const withoutPort = text => text.replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:PORT')

// The backend: a fake one in place of the PyInstaller binary.
let starts = 0
const realSpawn = childProcess.spawn
childProcess.spawn = (command, args, options) => {
  const mode = modes[Math.min(starts++, modes.length - 1)]
  report('SPAWN', { mode, command: path.basename(command) })
  if (mode === 'async-EACCES' || mode === 'exit-before-health') {
    const child = new childProcess.ChildProcess()
    child.stdout = new (require('stream').PassThrough)()
    child.stderr = new (require('stream').PassThrough)()
    if (mode === 'exit-before-health') {
      process.nextTick(() => {
        child.emit('exit', 1, null)
        setImmediate(() => {
          child.stderr.write('Late startup traceback\n')
          child.emit('close', 1, null)
        })
      })
    } else {
      process.nextTick(() => child.emit('error', Object.assign(new Error('blocked'), { code: 'EACCES' })))
    }
    return child
  }
  if (mode === 'EACCES' || mode === 'EPERM') throw Object.assign(new Error('blocked'), { code: mode })
  if (mode === 'cannot-launch') return realSpawn(path.join(userData, 'no-such-backend'), [], options)
  const child = realSpawn(process.execPath, [path.join(__dirname, 'fakeBackend.js')], {
    ...options,
    env: { ...options.env, FAKE_MODE: mode },
  })
  if (scenario === 'crash-then-close' && starts === 2) {
    child.stdout.once('data', () => {
      windows[0].destroyed = true
      for (const handler of handlers['window-all-closed']) handler()
    })
    child.once('close', () => {
      report('STOPPED')
      finish()
    })
  }
  return child
}

// Electron.
const handlers = {}
const windows = []
let dialogs = 0
let quitting = false

class BrowserWindow {
  constructor() {
    this.url = null
    this.webContents = {
      once: () => {},
      getURL: () => this.url,
      send: event => {
        if (event === 'backend-restarting') {
          report('RESTARTING')
          // Simulate a reload that already reached the dead port.
          this.url = ''
        }
      },
    }
    windows.push(this)
  }
  loadURL(url) {
    this.url = url
    report('LOADURL', withoutPort(url))
    pageLoaded(url)
  }
  isDestroyed() { return Boolean(this.destroyed) }
  setMenuBarVisibility() {}
  on() {}
}

function quit() {
  if (quitting) return
  quitting = true
  report('QUIT')
  for (const handler of handlers['before-quit'] ?? []) handler({ preventDefault() {} })
  finish()
}

let crashPath
function finish() {
  // A moment for the backend to be stopped and the log to be written.
  setTimeout(() => {
    if (crashPath) report('CRASH_LOG', fs.readFileSync(crashPath, 'utf8'))
    try {
      report('LOG', withoutPort(fs.readFileSync(path.join(userData, 'logs', 'backend.log'), 'utf8')))
    } catch {
      report('LOG', null)
    }
    fs.rmSync(userData, { recursive: true, force: true })
    process.exit(0)
  }, 400)
}

const electron = {
  app: {
    isPackaged: false,
    whenReady: () => Promise.resolve(),
    getPath: () => userData,
    setName: () => {},
    dock: { setIcon: () => {} },
    on: (event, handler) => { (handlers[event] ??= []).push(handler) },
    quit,
  },
  BrowserWindow,
  ipcMain: { handle: () => {} },
  shell: { openExternal: () => {}, showItemInFolder: () => {} },
  dialog: {
    showErrorBox: (title, content) => report('ERRORBOX', { title, content }),
    // Called as (options) or (window, options).
    showMessageBox: async (...args) => {
      const options = args[args.length - 1]
      const response = (CLICKS[scenario] ?? [])[dialogs++] ?? 0
      if (options.title === 'FishEye stopped working') crashPath = options.detail.match(/Full log: (.+)/)?.[1]
      report('DIALOG', {
        ...options,
        detail: options.detail?.replaceAll(userData, '<userData>'),
        hasParentWindow: args.length === 2,
        clicked: options.buttons[response],
      })
      return { response }
    },
  },
}

const stubs = {
  electron,
  'tree-kill': pid => {
    report('KILL')
    try { process.kill(pid) } catch { /* already gone */ }
  },
  'extract-zip': () => {},
  './updateCheck': { checkForUpdate: () => {} },
}
if (scenario === 'exit-before-health') {
  stubs['./backendHealth'] = { waitForHealth: () => new Promise(resolve => setImmediate(resolve)) }
} else if (process.env.HEALTH_MS) {
  const real = require('../backendHealth')
  stubs['./backendHealth'] = {
    ...real,
    waitForHealth: (port, options) =>
      real.waitForHealth(port, { ...options, timeoutMs: Number(process.env.HEALTH_MS) }),
  }
}
const realLoad = Module._load
Module._load = function (request, ...rest) {
  return Object.prototype.hasOwnProperty.call(stubs, request) ? stubs[request] : realLoad.call(this, request, ...rest)
}

// What the "user" does once the page is up.
let loads = 0
function pageLoaded(url) {
  loads++
  const crashes = scenario.startsWith('crash-then') || scenario === 'crash-restart-fails'
  if (crashes && loads === 1) {
    // A job is open, and then the backend dies.
    windows[0].url = `${url}/?job=abc123`
    setTimeout(() => http.get(`${url}/crash`).on('error', () => {}), 100)
  } else {
    setTimeout(quit, 300)
  }
}

setTimeout(() => {
  report('TIMED_OUT')
  fs.rmSync(userData, { recursive: true, force: true })
  process.exit(1)
}, 20000)

require('../main.js')

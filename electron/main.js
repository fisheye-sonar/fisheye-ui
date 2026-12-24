const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron')
const { spawn } = require('child_process')
const net = require('net')
const path = require('path')
const treeKill = require('tree-kill')
const { checkForUpdate } = require('./updateCheck')
const { isGpuRuntimeInstalled, runDownloadSetup, runFileSetup, describeSetupError } = require('./gpuSetup')
const { openBackendLog } = require('./backendLog')
const { waitForHealth } = require('./backendHealth')
const {
  BackendStartError,
  describeBackendStartFailure,
  describeBackendCrash,
  reloadUrl,
} = require('./backendErrors')

// Where installed apps send opt-in usage reports: the Lambda function URL
// from deploy/telemetry/README.md, baked in at build time by
// scripts/write-telemetry-config.js. Empty (any build without
// FISHEYE_TELEMETRY_URL, or `npm start` before a build) turns usage
// reporting off entirely. FISHEYE_TELEMETRY_URL also overrides it at
// runtime, for trying it out with `npm start`. Installed apps keep whatever
// URL they shipped with, so changing it only affects newer versions.
function telemetryUrl() {
  if (process.env.FISHEYE_TELEMETRY_URL) return process.env.FISHEYE_TELEMETRY_URL
  try {
    return require('./telemetry-config.json').url || ''
  } catch {
    return ''
  }
}
const TELEMETRY_URL = telemetryUrl()

// shell isn't reachable from the sandboxed preload script, so the renderer's
// "Download" click is routed through here instead (see preload.js).
ipcMain.handle('open-external', (_event, url) => shell.openExternal(url))

// Native pickers, replacing the backend's OS-specific AppleScript/zenity
// routes (fisheye_ui/routes/files.py) for anything running inside Electron.
// dialog.showOpenDialog is the same API on every platform, so this is what
// makes folder/file picking actually work on Windows (the backend route
// there just 501s - no equivalent to osascript/zenity exists) instead of
// only macOS/Linux. Registered against `win` so the dialog is a sheet/modal
// on macOS rather than a detached window.
ipcMain.handle('pick-file', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Select an ARIS or DDF file',
    properties: ['openFile'],
    filters: [{ name: 'ARIS/DDF files', extensions: ['aris', 'ddf'] }],
  })
  if (result.canceled || result.filePaths.length === 0) return null
  return result.filePaths[0]
})

ipcMain.handle('pick-directory', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Select a folder containing ARIS or DDF files',
    properties: ['openDirectory'],
  })
  if (result.canceled || result.filePaths.length === 0) return null
  return result.filePaths[0]
})

// --- Windows-only first-run GPU (CUDA) runtime setup, see gpuSetup.js ---

let gpuSetupWindow = null
let resolveGpuSetup = null

ipcMain.handle('pick-gpu-runtime-files', async () => {
  // The runtime ships as multiple zip parts (GitHub rejects release assets
  // over 2GB - see split_gpu_runtime.py), so this needs all of them
  // selected together, not just one file.
  const result = await dialog.showOpenDialog(gpuSetupWindow, {
    title: 'Select all FishEye GPU runtime part files',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'GPU runtime archive', extensions: ['zip'] }],
  })
  if (result.canceled || result.filePaths.length === 0) return null
  return result.filePaths
})

// mode is 'download' or 'files': which of the two setup routes is running,
// so a failure can be explained in terms of that route (see
// gpuSetupErrors.js).
async function runGpuSetupAction(mode, action, ...args) {
  const sendProgress = progress => gpuSetupWindow?.webContents.send('gpu-setup-progress', progress)
  try {
    await action(...args, sendProgress)
    gpuSetupWindow.webContents.send('gpu-setup-complete')
    const resolve = resolveGpuSetup
    resolveGpuSetup = null
    gpuSetupWindow.close()
    resolve()
  } catch (err) {
    console.error('GPU runtime setup failed:', err)
    // { message, detail, releaseUrl }: what happened and what to do, the
    // original error for a bug report, and the release page when the
    // message points the user to it.
    const sourcePaths = mode === 'files' && Array.isArray(args[0]) ? args[0] : []
    gpuSetupWindow?.webContents.send('gpu-setup-error', describeSetupError(err, mode, sourcePaths))
  }
}

ipcMain.handle('gpu-setup-download', () => runGpuSetupAction('download', runDownloadSetup))
ipcMain.handle('gpu-setup-from-files', (_event, filePaths) => runGpuSetupAction('files', runFileSetup, filePaths))

// Opens the setup window and resolves once runGpuSetupAction reports
// success. Closing the window before that (user quits mid-setup) rejects
// instead, since resolveGpuSetup is still set at that point.
function openGpuSetupWindow() {
  return new Promise((resolve, reject) => {
    resolveGpuSetup = resolve
    gpuSetupWindow = new BrowserWindow({
      width: 440,
      // Tall enough for the longest failure message with its buttons; the
      // page scrolls if one ever needs more.
      height: 440,
      resizable: false,
      webPreferences: { preload: path.join(__dirname, 'preload.js') },
    })
    gpuSetupWindow.setMenuBarVisibility(false)
    gpuSetupWindow.loadFile(path.join(__dirname, 'setup.html'))
    gpuSetupWindow.on('closed', () => {
      gpuSetupWindow = null
      if (resolveGpuSetup) {
        resolveGpuSetup = null
        reject(new Error('Setup was closed before finishing'))
      }
    })
  })
}

// app.getName() defaults to package.json's "name" field ("fisheye-ui-electron"),
// not the "FishEye" productName — override it so userData (where the backend's
// relative "logs/" dir ends up, see startBackend) uses the user-facing name.
app.setName('FishEye')

let backendProcess = null
// What the running (or last) backend printed: a log file under userData's
// logs/ plus its last lines in memory, for the failure dialogs. A packaged
// app has no console, so this is the only record. See backendLog.js.
let backendLog = null
// Backends this file stopped itself (quitting, closing the window, giving
// up on a slow start). Any other exit is a crash - see handleBackendCrash.
const stoppedOnPurpose = new WeakSet()
let quitting = false
let win = null
// Guards window-all-closed below: closing the GPU setup window (the only
// window open at that point) would otherwise fire window-all-closed and
// quit the app before createWindow() ever gets to open the real one - a
// real race, not just a hypothetical one, since app.quit()'s shutdown can
// get ahead of the still-pending createWindow() call.
let mainWindowOpened = false

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

function backendPath() {
  // PyInstaller names the Windows binary with a .exe suffix; spawn() there
  // needs the exact filename, unlike macOS/Linux which run it extension-less.
  const exeName = process.platform === 'win32' ? 'fisheye-ui-backend.exe' : 'fisheye-ui-backend'
  // Packaged app: PyInstaller's onedir output ships as an extraResource.
  // Dev mode: point straight at the local PyInstaller build output.
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'backend', exeName)
  }
  return path.join(
    __dirname,
    '..',
    'packaging',
    'pyinstaller',
    'dist',
    'fisheye-ui-backend',
    exeName
  )
}

// Resolves once everything a finished process printed has been read, or
// after `ms` if a child of its own is still holding the pipes open. 'exit'
// can arrive before the last of the output does, and those last lines are
// the ones a failure dialog needs.
function outputDrained(proc, ms = 500) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    proc.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function startBackend() {
  const port = await getFreePort()
  backendLog?.close()
  const log = openBackendLog(path.join(app.getPath('userData'), 'logs'))
  backendLog = log
  const options = {
    env: {
      ...process.env,
      FISHEYE_UI_NO_BROWSER: '1',
      PORT: String(port),
      // Keep the backend's persisted user settings (e.g. the telemetry
      // opt-in choice) in the same per-OS app data folder as
      // update-check.json and logs/, rather than its ~/.fisheye-ui
      // fallback for running from the repo.
      FISHEYE_UI_SETTINGS_DIR: app.getPath('userData'),
      ...(TELEMETRY_URL ? { FISHEYE_UI_TELEMETRY_URL: TELEMETRY_URL } : {}),
    },
    // The backend writes a relative "logs/" dir when a job runs. Without an
    // explicit cwd, a packaged/double-clicked .app inherits Electron's own
    // working directory — typically "/" — where that write fails with
    // EROFS. userData is guaranteed to exist and be writable.
    cwd: app.getPath('userData'),
    // stdio:'inherit' plus windowsHide alone doesn't suppress the console
    // window PyInstaller's console=True bootloader used to allocate on
    // Windows (fixed by building with console=False instead - see
    // packaging/pyinstaller/fisheye_ui.spec), since Electron's own GUI
    // process has no console of its own for the child to inherit in the
    // first place. Piping instead avoids needing a console handle at all;
    // forwarding the pipes below keeps `npm start`'s terminal output
    // working exactly like 'inherit' did.
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }
  const executable = backendPath()
  try {
    backendProcess = spawn(executable, [], options)
  } catch (cause) {
    throw new BackendStartError('spawn-error', { cause })
  }
  // Decoded as text here so a character split across two chunks is not
  // mangled on its way into the log.
  backendProcess.stdout.setEncoding('utf8')
  backendProcess.stderr.setEncoding('utf8')
  backendProcess.stdout.on('data', chunk => {
    process.stdout.write(chunk)
    log.write(chunk)
  })
  backendProcess.stderr.on('data', chunk => {
    process.stderr.write(chunk)
    log.write(chunk)
  })

  // Without a listener, an unhandled 'error' event on a ChildProcess
  // crashes the entire Electron process instantly - no dialog, no trace,
  // it just vanishes (e.g. a just-downloaded .exe carrying Windows'
  // "Mark of the Web" getting blocked/delayed by Defender at the exact
  // moment of spawn). Racing against waitForHealth surfaces that as a
  // normal rejection the caller's try/catch can show a real dialog for,
  // instead of silently waiting out the full health-check timeout for an
  // error that already happened.
  const proc = backendProcess
  let startupExit
  let draining
  const crashed = new Promise((_, reject) => {
    proc.once('error', cause => reject(new BackendStartError('spawn-error', { cause })))
    proc.once('exit', (code, signal) => {
      // Settle the race immediately. A late health response can arrive
      // while stderr still has the final traceback in its pipe.
      startupExit = new BackendStartError('exited', { code, signal })
      draining = outputDrained(proc)
      reject(startupExit)
    })
  })

  let started = false
  const healthCheck = new AbortController()
  try {
    await Promise.race([waitForHealth(port, { signal: healthCheck.signal }), crashed])
    if (startupExit) throw startupExit
    started = true
  } finally {
    healthCheck.abort()
    proc.removeAllListeners('error')
    proc.removeAllListeners('exit')
    // Keep listening for the rest of the process's life so a later crash
    // (mid-use, not just at startup) is reported instead of taking the
    // whole Electron app down with it the same way.
    proc.on('error', err => {
      console.error('Backend process error:', err)
      log.note(`Backend process error: ${err.message}`)
    })
    proc.on('exit', (code, signal) => {
      log.note(`Backend exited (code ${code}, signal ${signal})`)
      // The backend never exits by itself, so once it is up any exit this
      // file did not ask for is a crash - whatever the exit code, and
      // including being killed, which has no exit code at all.
      if (!started || stoppedOnPurpose.has(proc)) return
      console.error(`Backend exited unexpectedly (code ${code}, signal ${signal})`)
      outputDrained(proc).then(() => handleBackendCrash(proc, code, signal))
    })
    if (draining) await draining
  }
  return port
}

// The backend died while the app was in use. The window is still showing
// its page, but nothing on it can work any more: say what happened and
// offer to start a new backend and reload.
async function handleBackendCrash(proc, code, signal) {
  // A different backend is current already, or the app is on its way out.
  if (quitting || backendProcess !== proc) return
  backendProcess = null
  const owner = win
  const closed = () => quitting || !owner || owner.isDestroyed() || owner !== win
  if (closed()) return

  // Starting a replacement rotates backend.log, so preserve the path we show.
  const logPath = backendLog?.saveCrash() ?? null
  const { title, message, detail } = describeBackendCrash({
    code,
    signal,
    tail: backendLog?.tail() ?? [],
    logPath,
  })
  const RESTART = 0
  const QUIT = 1
  const SHOW_LOG = 2
  let response
  do {
    ;({ response } = await dialog.showMessageBox(owner, {
      type: 'error',
      title,
      message,
      detail,
      buttons: ['Restart FishEye', 'Quit', ...(logPath ? ['Show the log file'] : [])],
      defaultId: RESTART,
      // Closing the dialog restarts rather than quits: restarting loses
      // nothing, since the page it reloads is already dead.
      cancelId: RESTART,
      noLink: true,
    }))
    // Showing the log does not settle anything, so ask again afterwards.
    if (response === SHOW_LOG) shell.showItemInFolder(logPath)
  } while (response === SHOW_LOG && !closed())

  if (closed()) return
  if (response === QUIT) {
    app.quit()
    return
  }

  // Preserve the job even if a reload against the dead port changes the URL.
  const previousUrl = owner.webContents.getURL()
  owner.webContents.send('backend-restarting')
  try {
    const port = await startBackend()
    if (closed()) {
      // Closed while the backend was starting: nothing left to serve.
      stopBackend()
      return
    }
    owner.loadURL(reloadUrl(previousUrl, port))
  } catch (err) {
    // On macOS closing the window stops the backend without quitting the app.
    if (closed()) {
      stopBackend()
      return
    }
    console.error('Failed to restart backend:', err)
    await showBackendStartFailure(err)
    app.quit()
  }
}

// Says why the backend never came up: what happened, what to try, and the
// last of what the backend itself printed (see backendErrors.js).
async function showBackendStartFailure(err) {
  const { title, message, detail } = describeBackendStartFailure(err, {
    tail: backendLog?.tail() ?? [],
    logPath: backendLog?.path ?? null,
    isPackaged: app.isPackaged,
    backendPath: backendPath(),
  })
  backendLog?.note(`Failed to start: ${err?.message ?? err}`)
  // A backend that is merely slow is still running: stop it now rather
  // than leave it starting up behind the dialog.
  stopBackend()
  const logPath = backendLog?.path
  const { response } = await dialog.showMessageBox({
    type: 'error',
    title,
    message,
    detail,
    buttons: logPath ? ['Quit', 'Show the log file'] : ['Quit'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  })
  if (response === 1) shell.showItemInFolder(logPath)
}

function stopBackend() {
  if (backendProcess && backendProcess.pid) {
    stoppedOnPurpose.add(backendProcess)
    treeKill(backendProcess.pid)
    backendProcess = null
  }
}

async function createWindow() {
  const port = await startBackend()
  win = new BrowserWindow({
    width: 1100,
    height: 800,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
    },
  })
  mainWindowOpened = true
  win.loadURL(`http://127.0.0.1:${port}`)
  // Wait for the page (and its update-available IPC listener) to be ready
  // before sending, otherwise the event fires into nothing.
  win.webContents.once('did-finish-load', () => checkForUpdate(win))
}

app.whenReady().then(async () => {
  // Packaged builds get their icon from the .icns embedded by electron-builder
  // (build.mac.icon) — dev mode otherwise falls back to the generic Electron
  // icon in the Dock, so set it explicitly here too.
  if (!app.isPackaged && process.platform === 'darwin') {
    app.dock.setIcon(path.join(__dirname, 'build-resources', 'icon.png'))
  }

  // The CUDA libraries are kept out of the Windows installer (see
  // packaging/pyinstaller/split_gpu_runtime.py) to stay under NSIS's ~2GB
  // payload limit, and fetched here instead, once, before the backend ever
  // starts. Dev mode runs straight off the local PyInstaller output, which
  // isn't split, so this only applies to packaged Windows builds.
  if (process.platform === 'win32' && app.isPackaged && !isGpuRuntimeInstalled()) {
    try {
      await openGpuSetupWindow()
    } catch (err) {
      console.error('GPU runtime setup did not complete:', err)
      dialog.showErrorBox('FishEye setup did not finish', err.message)
      app.quit()
      return
    }
  }

  try {
    await createWindow()
  } catch (err) {
    // Silently quitting here means a slow/failed backend start looks
    // exactly like the app never opened at all, with no way to tell why -
    // show the real reason instead.
    // Quitting during start-up stops the backend, which looks just like a
    // failed start: there is nothing to report.
    if (quitting) return
    console.error('Failed to start backend:', err)
    await showBackendStartFailure(err)
    app.quit()
  }
})

app.on('window-all-closed', () => {
  // Guard against the GPU setup window (main.js's only open window at that
  // point) closing itself and firing this before createWindow() ever gets
  // to open the real one - see mainWindowOpened's declaration above. This
  // fires *asynchronously*, after native window teardown completes, by
  // which point createWindow() has typically already raced ahead and
  // called startBackend() - so stopBackend() here isn't just a premature
  // quit, it actively kills the backend startBackend() just spawned out
  // from under it. Setup failing/being aborted before mainWindowOpened
  // quits explicitly via its own try/catch in app.whenReady() instead,
  // which independently triggers stopBackend() through the 'before-quit'
  // handler below - so nothing legitimate is skipped by returning here.
  if (!mainWindowOpened) return

  stopBackend()
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  quitting = true
  stopBackend()
})

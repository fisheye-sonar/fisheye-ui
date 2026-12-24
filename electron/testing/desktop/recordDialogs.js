// Loaded by Electron before the app's own main.js (electron -r <this file>).
//
// An unattended run has nobody to answer a native dialog, so each one the
// app opens is recorded here and answered with its default button. Nothing
// else about the app is changed: main.js, preload.js, the page and the
// backend all run as they are.
//
// Every event is appended to FISHEYE_TEST_EVENTS as one JSON line, so the
// driver can read it even when the app quits straight after a dialog.
const { app, dialog, shell, session } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const eventsFile = process.env.FISHEYE_TEST_EVENTS
const downloadDir = process.env.FISHEYE_TEST_DOWNLOAD_DIR

function record(event) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...event })
  if (eventsFile) fs.appendFileSync(eventsFile, line + '\n')
}

// Paths the next file or folder pickers should return, oldest first.
const state = { openQueue: [] }
globalThis.__fisheyeTest = state

dialog.showOpenDialog = async (...args) => {
  const options = args[args.length - 1] ?? {}
  const chosen = state.openQueue.shift()
  record({ kind: 'openDialog', properties: options.properties, chosen: chosen ?? null })
  return chosen ? { canceled: false, filePaths: [chosen] } : { canceled: true, filePaths: [] }
}

dialog.showMessageBox = async (...args) => {
  const options = args[args.length - 1] ?? {}
  const response = options.defaultId ?? 0
  record({
    kind: 'messageBox',
    hasOwnerWindow: args.length > 1,
    type: options.type,
    title: options.title,
    message: options.message,
    detail: options.detail,
    buttons: options.buttons,
    answered: options.buttons?.[response] ?? response,
  })
  return { response, checkboxChecked: false }
}

dialog.showErrorBox = (title, content) => {
  record({ kind: 'errorBox', title, message: content })
}

shell.showItemInFolder = target => {
  record({ kind: 'showItemInFolder', target })
}

shell.openExternal = async url => {
  record({ kind: 'openExternal', url })
}

// Without a save path Electron asks where to save each download.
app.whenReady().then(() => {
  record({ kind: 'ready', userData: app.getPath('userData'), isPackaged: app.isPackaged, pid: process.pid })
  session.defaultSession.on('will-download', (_event, item) => {
    const name = `${Date.now()}-${item.getFilename()}`
    const savePath = path.join(downloadDir, name)
    item.setSavePath(savePath)
    const base = { url: item.getURL(), filename: item.getFilename(), mime: item.getMimeType(), savePath }
    record({ kind: 'downloadStarted', ...base, totalBytes: item.getTotalBytes() })
    item.once('done', (_e, result) => {
      record({ kind: 'downloadDone', ...base, result, receivedBytes: item.getReceivedBytes() })
    })
  })
})

app.on('will-quit', () => record({ kind: 'willQuit' }))

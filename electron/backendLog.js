// Keeps what the backend prints. A packaged app has no console, so without
// this the backend's own account of why it failed to start, or crashed, is
// lost. Everything goes to a log file under the app's data folder, and the
// last lines are held in memory for the failure dialogs (see
// backendErrors.js).
//
// No Electron imports, so `node --test` can run it.

const fs = require('fs')
const path = require('path')

const LOG_NAME = 'backend.log'
// backend.log plus this many older ones (backend.1.log is the newest).
const KEEP_OLD_LOGS = 4
// One start's log is cut off here and continued in a fresh file. The
// backend logs every request the page makes, so a long session adds up.
const MAX_LOG_BYTES = 5 * 1024 * 1024
const TAIL_LINES = 40
const MAX_LINE_LENGTH = 500

// Colour and cursor codes, which a log file and a dialog show as garbage:
// CSI sequences (ESC [ ... letter) and OSC sequences (ESC ] ... BEL).
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g

// A request the backend answered normally, as its web server logs it:
//   INFO:     127.0.0.1:52301 - "GET /jobs/active HTTP/1.1" 200 OK
// The page polls every few seconds, so these would push whatever went
// wrong out of the few lines a dialog can quote. They stay in the file.
const ROUTINE_REQUEST = /^INFO:\s+\S+ - "[A-Z]+ \S+ HTTP\/[\d.]+" [123]\d\d\b/

function stripAnsi(text) {
  return String(text).replace(ANSI_PATTERN, '')
}

// The last `maxLines` lines of a stream that arrives in arbitrary chunks,
// leaving out blank lines and routine requests.
function createLogTail(maxLines = TAIL_LINES, maxLineLength = MAX_LINE_LENGTH) {
  const lines = []
  let partial = ''

  function keep(line) {
    const text = line.replace(/\r$/, '').trimEnd()
    if (!text.trim() || ROUTINE_REQUEST.test(text)) return
    lines.push(text.length > maxLineLength ? `${text.slice(0, maxLineLength)}…` : text)
    if (lines.length > maxLines) lines.shift()
  }

  return {
    push(chunk) {
      const parts = (partial + stripAnsi(chunk)).split('\n')
      partial = parts.pop()
      // A line with no end in sight is cut here, not held forever.
      if (partial.length > maxLineLength * 4) {
        parts.push(partial)
        partial = ''
      }
      parts.forEach(keep)
    },
    // Complete lines plus whatever has been printed of the current one.
    lines() {
      const current = partial.trim() ? [partial.trimEnd().slice(0, maxLineLength)] : []
      return [...lines, ...current].slice(-maxLines)
    },
  }
}

function oldLogPath(dir, index) {
  const { name, ext } = path.parse(LOG_NAME)
  return path.join(dir, `${name}.${index}${ext}`)
}

// backend.log -> backend.1.log -> ... -> backend.<keep>.log, dropping the
// oldest. Each step is allowed to fail on its own: a log that cannot be
// moved (still open in an editor on Windows) is no reason to lose the rest.
function rotateLogs(dir, keep = KEEP_OLD_LOGS) {
  const attempt = action => {
    try {
      action()
    } catch {
      // missing file, or one that is locked
    }
  }
  attempt(() => fs.rmSync(oldLogPath(dir, keep), { force: true }))
  for (let index = keep - 1; index >= 1; index--) {
    attempt(() => fs.renameSync(oldLogPath(dir, index), oldLogPath(dir, index + 1)))
  }
  attempt(() => fs.renameSync(path.join(dir, LOG_NAME), oldLogPath(dir, 1)))
}

// Starts a fresh backend.log in `dir` (moving the previous ones along) and
// returns:
//   write(chunk)  record backend output
//   note(text)    record a line of our own, e.g. how the backend exited
//   tail()        the last lines, for a dialog
//   path          the log file, or null if it could not be created
//   close()
//
// Nothing here throws: failing to keep a log must never be what stops the
// app. If the file cannot be written the tail still works.
function openBackendLog(dir, { maxBytes = MAX_LOG_BYTES, keep = KEEP_OLD_LOGS, now = () => new Date() } = {}) {
  const tail = createLogTail()
  const file = path.join(dir, LOG_NAME)
  let fd = null
  let written = 0
  let rotated = false

  function open() {
    try {
      fs.mkdirSync(dir, { recursive: true })
      rotateLogs(dir, keep)
      // 'w', not 'a': if the old log could not be moved aside, start over
      // rather than mix two runs in one file.
      fd = fs.openSync(file, 'w')
      written = 0
    } catch {
      fd = null
    }
  }

  function append(text) {
    if (fd === null) return
    try {
      written += fs.writeSync(fd, text)
      if (written >= maxBytes) {
        rotated = true
        fs.closeSync(fd)
        fd = null
        open()
      }
    } catch {
      // Disk full, folder removed: stop writing, keep the tail.
      try {
        if (fd !== null) fs.closeSync(fd)
      } catch {
        // already closed
      }
      fd = null
    }
  }

  open()
  const log = {
    path: fd === null ? null : file,
    write(chunk) {
      const text = stripAnsi(chunk)
      tail.push(text)
      append(text)
    },
    note(text) {
      append(`[FishEye ${now().toISOString()}] ${text}\n`)
    },
    tail: () => tail.lines(),
    saveCrash() {
      if (fd === null) return null
      const snapshot = path.join(dir, 'last-crash.log')
      try {
        fs.copyFileSync(file, snapshot)
        // A final traceback can straddle a rotation, leaving only the
        // exit note in the current log. The bounded tail spans both files.
        if (rotated) fs.appendFileSync(snapshot, '\nLast backend output before exit\n' + tail.lines().join('\n') + '\n')
        return snapshot
      } catch {
        // Never point the dialog at a previous crash if the copy failed.
        return null
      }
    },
    close() {
      if (fd === null) return
      try {
        fs.closeSync(fd)
      } catch {
        // already closed
      }
      fd = null
    },
  }
  log.note('Backend starting')
  return log
}

module.exports = {
  LOG_NAME,
  KEEP_OLD_LOGS,
  stripAnsi,
  createLogTail,
  rotateLogs,
  openBackendLog,
}

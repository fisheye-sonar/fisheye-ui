// Turns a backend that failed to start, or stopped while in use, into a
// dialog that says what happened, what to try, and what the backend itself
// printed.
//
// "Backend exited before becoming healthy (code 1)" was all the old dialog
// said. The reason is nearly always in the backend's own output, which a
// packaged app has no console to show - so main.js now keeps that output
// (see backendLog.js) and this module quotes the end of it.
//
// Kept free of any Electron import so it can be tested with plain Node.

// Users never see the word "backend": to them it is the part of FishEye
// that does the processing.
const ENGINE = "FishEye's processing engine"

// How many lines of backend output a dialog quotes, and how wide. A Python
// traceback ends with the exception, so the last few lines are the ones
// that matter; the rest is in the log file.
const DIALOG_TAIL_LINES = 12
const DIALOG_LINE_LENGTH = 160

// Raised by main.js's startBackend. `reason` is one of:
//   'spawn-error'  the program could not be launched at all (`cause`)
//   'exited'       it started, then stopped before answering (`code`, `signal`)
//   'timeout'      it is running but never answered (`timeoutMs`)
class BackendStartError extends Error {
  constructor(reason, fields = {}) {
    super(BackendStartError.summary(reason, fields))
    this.name = 'BackendStartError'
    this.reason = reason
    Object.assign(this, fields)
  }

  // One line for the console and the log file.
  static summary(reason, { cause, code, signal, timeoutMs } = {}) {
    if (reason === 'spawn-error') return `Backend could not be launched: ${cause?.message ?? 'unknown error'}`
    if (reason === 'exited') return `Backend exited before becoming healthy (code ${code}, signal ${signal})`
    if (reason === 'timeout') return `Backend did not become healthy within ${Math.round((timeoutMs ?? 0) / 1000)}s`
    return `Backend failed to start (${reason})`
  }
}

// Windows reports a crash as an exit code: the NTSTATUS of the exception.
const WINDOWS_CRASH_CODES = {
  0xc0000005: 'access violation',
  0xc000001d: 'illegal instruction',
  0xc0000017: 'out of memory',
  0xc000012d: 'out of memory',
  0xc00000fd: 'stack overflow',
  0xc0000135: 'a required DLL was not found',
  0xc0000139: 'a required DLL is the wrong version',
  0xc0000142: 'a required DLL failed to start',
  0xc0000409: 'internal error',
}

const SIGNAL_MEANINGS = {
  SIGKILL: 'stopped by the operating system',
  SIGSEGV: 'memory access error',
  SIGBUS: 'memory access error',
  SIGABRT: 'aborted',
  SIGILL: 'illegal instruction',
  SIGTERM: 'asked to stop',
}

// "exit code 1", "exit code 0xC0000005: access violation",
// "SIGKILL: stopped by the operating system".
function describeExit(code, signal) {
  if (signal) {
    const meaning = SIGNAL_MEANINGS[signal]
    return meaning ? `${signal}: ${meaning}` : String(signal)
  }
  if (typeof code !== 'number') return 'no exit code'
  // NTSTATUS error codes all have the top bits set; Node reports them
  // unsigned, and nobody recognises 3221225477.
  if (code >= 0x80000000) {
    const hex = `0x${code.toString(16).toUpperCase()}`
    const meaning = WINDOWS_CRASH_CODES[code]
    return meaning ? `exit code ${hex}: ${meaning}` : `exit code ${hex}`
  }
  return `exit code ${code}`
}

// What the way it exited suggests, when that says anything.
function exitAdvice(code, signal) {
  if (signal === 'SIGKILL' || code === 0xc0000017 || code === 0xc000012d) {
    return 'This usually means the computer ran out of memory. Close other programs, then try again.'
  }
  if (signal === 'SIGILL' || code === 0xc000001d) {
    return "This computer's processor may not support something FishEye needs. If FishEye has never worked on this computer, report this with the log below."
  }
  if (code === 0xc0000135 || code === 0xc0000139 || code === 0xc0000142) {
    return "Part of FishEye's installation is missing or damaged. Reinstall FishEye."
  }
  return null
}

// Causes that can be recognised in what the backend printed. First match
// wins, so the more specific patterns come first.
const OUTPUT_ADVICE = [
  {
    id: 'port-in-use',
    pattern: /address already in use|only one usage of each socket address|WinError 10048|Errno (?:48|98)\b/i,
    advice: 'Another program was using the network port FishEye picked. Try again.',
  },
  {
    id: 'disk-full',
    pattern: /No space left on device|not enough space on the disk|Errno 28\b|WinError 112\b/i,
    advice: 'The disk is full. Free up some space, then try again.',
  },
  {
    // Memory on the graphics card, which closing programs frees little of.
    // Same advice as the job page gives (frontend's errorAdvice.js).
    id: 'gpu-out-of-memory',
    pattern: /CUDA out of memory|CUDA error: out of memory|MPS backend out of memory|CUBLAS_STATUS_ALLOC_FAILED|CUDNN_STATUS_ALLOC_FAILED/i,
    advice:
      'The graphics card ran out of memory. When you run the job again, lower "Frames per batch" under Advanced options. If it still fails, set Device to CPU, which is slower but works on any computer.',
  },
  {
    id: 'out-of-memory',
    pattern: /MemoryError|out of memory|Cannot allocate memory|paging file is too small|WinError 1455\b/i,
    advice: 'The computer ran out of memory. Close other programs, then try again.',
  },
  {
    id: 'installation-damaged',
    pattern: /DLL load failed|ModuleNotFoundError|No module named|ImportError|cannot open shared object file|Library not loaded|Failed to load Python (?:DLL|shared library)/i,
    advice: "Part of FishEye's installation is missing or damaged. Reinstall FishEye.",
  },
  {
    id: 'no-permission',
    pattern: /Permission denied|Access is denied|Read-only file system|Operation not permitted|WinError 5\b/i,
    advice:
      'FishEye was not allowed to read or write one of its own files; the output below names it. Security software can cause this. If it keeps happening, reinstall FishEye.',
  },
]

// Advice for the most recent recognisable problem in the backend's output,
// or null.
function explainBackendOutput(tail) {
  const lines = tail ?? []
  for (let index = lines.length - 1; index >= 0; index--) {
    const match = OUTPUT_ADVICE.find(({ pattern }) => pattern.test(lines[index]))
    if (match) return match.advice
  }
  return null
}

// The lines of the backend's output that a dialog quotes.
function quotedLines(tail) {
  return (tail ?? []).slice(-DIALOG_TAIL_LINES)
}

// Advice drawn from the lines a dialog quotes, and from no others. More of
// the backend's output is kept than a dialog shows, and the backend also
// prints the errors of jobs that failed and carried on. An older line could
// otherwise decide the advice for an unrelated crash, and the advice refers
// the reader to "the output below".
function adviceFromQuotedOutput(tail) {
  return explainBackendOutput(quotedLines(tail))
}

function quoteTail(tail) {
  const lines = quotedLines(tail)
  if (lines.length === 0) return 'The engine printed nothing before this happened.'
  const shown = lines.map(line => (line.length > DIALOG_LINE_LENGTH ? `${line.slice(0, DIALOG_LINE_LENGTH)}…` : line))
  return `Last output from the engine:\n${shown.join('\n')}`
}

function logLine(logPath) {
  return logPath ? `Full log: ${logPath}` : 'The log could not be saved to a file, so the lines above are all there is.'
}

function joinParagraphs(...paragraphs) {
  return paragraphs.filter(Boolean).join('\n\n')
}

const KEEPS_HAPPENING = 'If it keeps happening, reinstall FishEye, and send the log below when you report the problem.'

function describeSpawnError(cause, { isPackaged, backendPath }) {
  const code = cause?.code
  const raw = cause?.message ? ` (${cause.message})` : ''
  if (code === 'ENOENT') {
    return {
      message: `${ENGINE} is missing from this installation.`,
      advice: isPackaged
        ? 'The installation is incomplete or has been damaged. Antivirus software sometimes removes a program it has not seen before: check whether yours quarantined a FishEye file, then reinstall FishEye.'
        : `Development mode: build the backend with PyInstaller first (see electron/README.md). Expected it at ${backendPath}`,
    }
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return {
      message: `${ENGINE} was blocked from running${raw}.`,
      advice:
        'Security or antivirus software usually causes this when a program is newly installed. Allow FishEye in that software (or ask your IT support to), then start FishEye again.',
    }
  }
  return {
    message: `${ENGINE} could not be launched${raw}.`,
    advice: `Start FishEye again. ${KEEPS_HAPPENING}`,
  }
}

// The dialog for a backend that never came up:
//   { title, message, detail }
// `error` is the BackendStartError (anything else is reported as it is),
// `tail` the last lines the backend printed, `logPath` where the full
// output was saved (null if it could not be).
function describeBackendStartFailure(error, { tail = [], logPath = null, isPackaged = true, backendPath = null } = {}) {
  const title = 'FishEye failed to start'
  const output = joinParagraphs(quoteTail(tail), logLine(logPath))

  if (error?.reason === 'spawn-error') {
    const { message, advice } = describeSpawnError(error.cause, { isPackaged, backendPath })
    // Nothing ran, so there is no output to quote.
    return { title, message, detail: advice }
  }

  if (error?.reason === 'exited') {
    const advice =
      adviceFromQuotedOutput(tail) ?? exitAdvice(error.code, error.signal) ?? `Start FishEye again. ${KEEPS_HAPPENING}`
    return {
      title,
      message: `${ENGINE} stopped while it was starting up (${describeExit(error.code, error.signal)}).`,
      detail: joinParagraphs(advice, output),
    }
  }

  if (error?.reason === 'timeout') {
    const minutes = Math.max(1, Math.round((error.timeoutMs ?? 0) / 60000))
    const waited = minutes === 1 ? '1 minute' : `${minutes} minutes`
    return {
      title,
      message: `${ENGINE} did not finish starting within ${waited}.`,
      detail: joinParagraphs(
        adviceFromQuotedOutput(tail) ??
          'The first start after installing or updating can be slow, especially while antivirus software scans the new files. Start FishEye again: it is usually much faster the second time. If it keeps happening, restart the computer.',
        output
      ),
    }
  }

  return {
    title,
    message: 'FishEye could not start.',
    detail: joinParagraphs(error?.message ?? String(error), output),
  }
}

// The dialog for a backend that stopped while the app was in use:
//   { title, message, detail }
// The old behaviour was a line in a console nobody could see, and a page
// left showing "Lost connection to server" with nothing that would work.
function describeBackendCrash({ code = null, signal = null, tail = [], logPath = null } = {}) {
  return {
    title: 'FishEye stopped working',
    message: `${ENGINE} stopped unexpectedly (${describeExit(code, signal)}).`,
    detail: joinParagraphs(
      adviceFromQuotedOutput(tail) ?? exitAdvice(code, signal),
      // Per-file outputs are written as each file finishes, and the summary
      // CSV once at the end. The dialog does not know what the job was
      // asked to save, and the process may have stopped just before or just
      // after a write, so this says what may be there, not what is.
      'If a job was running, it was interrupted. Start it again after restarting FishEye. Outputs that had already been written for finished files are still in its results folder. A summary CSV, if one was selected, is written at the end of a job, so it may be missing.',
      'Restart FishEye to carry on. Results of earlier jobs are kept.',
      quoteTail(tail),
      logLine(logPath)
    ),
  }
}

// Where to point the window once the backend is running again on a new
// port: the page it was on (path, ?job=..., #...), so a restart returns to
// the job being viewed instead of an empty form.
function reloadUrl(currentUrl, port) {
  const base = `http://127.0.0.1:${port}`
  try {
    const { pathname, search, hash } = new URL(currentUrl)
    return `${base}${pathname}${search}${hash}`
  } catch {
    // No page was loaded yet.
    return base
  }
}

module.exports = {
  BackendStartError,
  describeExit,
  explainBackendOutput,
  describeBackendStartFailure,
  describeBackendCrash,
  reloadUrl,
}

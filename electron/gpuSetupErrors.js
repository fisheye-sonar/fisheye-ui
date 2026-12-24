// Turns a failure during the Windows first-run GPU setup (see gpuSetup.js)
// into a message that says what went wrong and what to do next.
//
// The setup window stays open after a failure and already offers two ways
// forward: "Try again", and "I already have the files…" for installing from
// files downloaded some other way. The raw errors ("Download failed: HTTP
// 404", "ECONNRESET", "ENOSPC: no space left on device, write") don't tell
// the user which of those will help.
//
// Kept free of any Electron import so it can be tested with plain Node.

const LOCAL_FILES_BUTTON = '"I already have the files…"'

// Raised by gpuSetup.js for failures that have no error code of their own.
class GpuSetupError extends Error {
  constructor(message, fields = {}) {
    super(message)
    this.name = 'GpuSetupError'
    Object.assign(this, fields)
  }
}

const NETWORK_UNREACHABLE = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'ECONNREFUSED'])
const CONNECTION_LOST = new Set(['ECONNRESET', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNABORTED', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'])
// What Node reports when it cannot verify the server's certificate. The
// usual cause is a network that inspects encrypted traffic and re-signs it
// with its own certificate.
const CERTIFICATE_PROBLEM = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_UNTRUSTED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])
const NO_PERMISSION = new Set(['EPERM', 'EACCES', 'EROFS'])

// How to get the files without the automatic download. Only worth saying
// for a download failure: someone already installing from local files has
// done this.
function manualDownloadHint({ mode, totalParts }) {
  if (mode !== 'download') return ''
  const files = totalParts > 1 ? `the ${totalParts} gpu-runtime files` : 'the gpu-runtime file'
  return ` Or download ${files} from the FishEye release page in a web browser, then choose ${LOCAL_FILES_BUTTON}.`
}

function describeHttpStatus(status, context) {
  const version = context.version ? ` ${context.version}` : ''
  if (status === 404) {
    return (
      `The GPU files for FishEye${version} were not found on GitHub (HTTP 404). ` +
      'They may not have been published for this version yet, or this version may have been withdrawn. ' +
      `Check the FishEye releases page for a newer version to install. If you already have this version's gpu-runtime files, choose ${LOCAL_FILES_BUTTON}.`
    )
  }
  if (status === 403 || status === 429) {
    return (
      `GitHub refused the download (HTTP ${status}). This can happen when many downloads come from the same network in a short time. ` +
      `Wait a few minutes and try again.${manualDownloadHint(context)}`
    )
  }
  if (status >= 500) {
    return `GitHub could not serve the download just now (HTTP ${status}). This is usually temporary. Wait a few minutes and try again.${manualDownloadHint(context)}`
  }
  return `GitHub answered the download request with HTTP ${status}, so the files could not be downloaded. Try again.${manualDownloadHint(context)}`
}

function describeChecksumMismatch(err, context) {
  const name = err.filename ?? 'A downloaded file'
  if (context.mode === 'download') {
    return (
      `${name} did not download correctly: its contents do not match the published file. ` +
      `The download was probably cut short or changed on the way. Try again.${manualDownloadHint(context)}`
    )
  }
  const version = context.version ? ` for FishEye ${context.version}` : ''
  return (
    `${name} does not match the file published${version}. It may be incomplete or damaged, or it may belong to a different version of FishEye. ` +
    'Download it again from the FishEye release page, then select the files again.'
  )
}

// A path as Windows compares them: either slash, any case.
function comparable(filePath) {
  return String(filePath ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function fileName(filePath) {
  return String(filePath ?? '').split(/[\\/]/).pop()
}

// Which part of setup a file-system error came from, so a permission error
// is explained in terms of the thing that could not be touched:
//   'read-archive'    a gpu-runtime archive could not be opened
//   'write-download'  the download could not be saved
//   'write-install'   the files could not be written into the installation
// gpuSetup.js tags the errors it can (`err.operation`); otherwise this goes
// by the path Node reports on the error. Returns { operation, path }.
function failedOn(err, context) {
  const failedPath = err?.archive ?? err?.path ?? null
  if (err?.operation) return { operation: err.operation, path: failedPath }
  const target = comparable(failedPath)
  if (!target) return { operation: null, path: null }
  if ((context.sourcePaths ?? []).some(source => comparable(source) === target)) {
    return { operation: 'read-archive', path: failedPath }
  }
  const inside = dir => dir && target.startsWith(`${comparable(dir)}/`)
  if (inside(context.installDir)) return { operation: 'write-install', path: failedPath }
  if (inside(context.tempDir)) return { operation: 'write-download', path: failedPath }
  return { operation: null, path: failedPath }
}

function describeNoPermission(err, context) {
  const { operation, path: failedPath } = failedOn(err, context)
  // In the download route the archive is FishEye's own temporary copy, so
  // being unable to read it is a problem with that folder, not with a file
  // the user chose.
  if (operation === 'read-archive' && context.mode === 'files') {
    return (
      `Windows did not let FishEye open ${fileName(failedPath) || 'one of the selected files'}. ` +
      'Check that the file has finished downloading and is not open in another program. ' +
      'Copying it to your Downloads folder and selecting it again from there often helps.'
    )
  }
  if (operation === 'read-archive' || operation === 'write-download') {
    return (
      "Windows did not let FishEye save the download to this computer's temporary folder. " +
      `Antivirus software may be blocking it. Try again.${manualDownloadHint(context)}`
    )
  }
  return (
    'Windows did not let FishEye write the files into its own installation folder. Close any other copy of FishEye and try again. ' +
    'If it keeps failing, antivirus software may be blocking it, or FishEye may need to be run as an administrator once to finish setup.'
  )
}

function describeByCode(code, err, context) {
  if (code === 'HTTP_STATUS') return describeHttpStatus(err.httpStatus, context)
  if (code === 'CHECKSUM_MISMATCH') return describeChecksumMismatch(err, context)

  if (code === 'MISSING_PARTS') {
    const missing = err.missing ?? []
    const total = context.totalParts
    return (
      `Not all of the gpu-runtime files were selected. Missing: ${missing.join(', ')}. ` +
      `Select ${total > 1 ? `all ${total} files` : 'the file'} together in the file picker (hold Ctrl to select more than one).`
    )
  }

  if (code === 'MANIFEST_UNREADABLE') {
    return 'FishEye could not read its own list of GPU files, which means this installation is incomplete or damaged. Reinstall FishEye and try again.'
  }

  if (NETWORK_UNREACHABLE.has(code)) {
    return (
      'FishEye could not reach GitHub to download the files. Check that this computer is connected to the internet, then try again. ' +
      `If this network blocks GitHub, use a different network.${manualDownloadHint(context)}`
    )
  }

  if (CONNECTION_LOST.has(code)) {
    return `The download was interrupted because the connection was lost. Check your internet connection and try again.${manualDownloadHint(context)}`
  }

  if (CERTIFICATE_PROBLEM.has(code)) {
    return (
      'FishEye could not make a secure connection to GitHub. This usually happens on a network that inspects encrypted traffic, as some workplace networks do, ' +
      `or when this computer's date and time are wrong. Check the date and time, or try a different network.${manualDownloadHint(context)}`
    )
  }

  if (code === 'ENOSPC') {
    return (
      'This computer ran out of disk space during setup. The files are about 3.1 GB to download and take at least as much again once unpacked. ' +
      'Free up space on the drive FishEye is installed on, then try again.'
    )
  }

  if (NO_PERMISSION.has(code)) return describeNoPermission(err, context)

  if (code === 'EBUSY' || code === 'EMFILE' || code === 'ENFILE') {
    return 'A file that setup needs is in use by another program. Close any other copy of FishEye, then try again.'
  }

  if (code === 'ENOENT') {
    return context.mode === 'files'
      ? 'One of the selected files could not be found. It may have been moved or deleted since you selected it. Select the files again.'
      : 'A file that setup needs could not be found. Try again. If it keeps failing, reinstall FishEye.'
  }

  return null
}

// extract-zip reports a file that is not a readable zip archive with one of
// these messages and no error code.
function looksLikeBadArchive(message) {
  return /end of central directory|central directory file header|invalid (?:local file header|comment length|zip64)|not a zip|unexpected end of file|invalid block type|invalid distance|incorrect header check/i.test(
    message
  )
}

// One line identifying the original error, for a bug report.
function technicalDetail(err, code) {
  const message = String(err?.message ?? err ?? '').trim()
  if (code && !message.includes(code)) return `${code}: ${message}`
  return message
}

// context: { mode: 'download' | 'files', version, totalParts, releaseUrl,
//            releasesUrl, sourcePaths, installDir, tempDir }
// releaseUrl is this version's release page and releasesUrl the list of
// all releases. sourcePaths are the files the user selected, installDir
// and tempDir where setup writes; these three are optional and let a
// permission error be explained in terms of what could not be touched.
// Returns { message, detail, releaseUrl }. `detail` is the original error,
// kept so it can still be quoted in a bug report. `releaseUrl` is set when
// the message sends the user to a release page: the list of releases when
// this version's own page may be the thing that is missing.
function describeGpuSetupError(err, context = {}) {
  const code = err?.code
  const rawMessage = String(err?.message ?? err ?? '')

  let message = code ? describeByCode(code, err, context) : null
  if (!message && looksLikeBadArchive(rawMessage)) {
    message =
      context.mode === 'download'
        ? `A downloaded file could not be unpacked because it is not a complete archive. Try again.${manualDownloadHint(context)}`
        : 'One of the selected files could not be unpacked because it is not a complete archive. Download it again from the FishEye release page, then select the files again.'
  }
  if (!message) {
    message =
      `Setup could not finish because of an unexpected error. Try again.${manualDownloadHint(context)} ` +
      'If it keeps failing, please report the details below to the FishEye team.'
  }

  return {
    message,
    detail: technicalDetail(err, code),
    releaseUrl: /releases page/.test(message)
      ? context.releasesUrl ?? context.releaseUrl ?? null
      : /release page/.test(message)
        ? context.releaseUrl ?? null
        : null,
  }
}

module.exports = { GpuSetupError, describeGpuSetupError }

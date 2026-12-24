const test = require('node:test')
const assert = require('node:assert/strict')
const { GpuSetupError, describeGpuSetupError } = require('./gpuSetupErrors')

const RELEASE_URL = 'https://github.com/fisheye-sonar/fisheye-ui/releases/tag/v1.0.2'
const RELEASES_URL = 'https://github.com/fisheye-sonar/fisheye-ui/releases'
const download = { mode: 'download', version: '1.0.2', totalParts: 3, releaseUrl: RELEASE_URL, releasesUrl: RELEASES_URL }
const files = { mode: 'files', version: '1.0.2', totalParts: 3, releaseUrl: RELEASE_URL, releasesUrl: RELEASES_URL }

test('a selected GPU archive removed before setup reports one read error', async t => {
  const Module = require('module')
  const path = require('path')
  const { parts } = require('./resources/gpu-runtime.manifest.json')
  const load = Module._load
  t.mock.method(Module, '_load', function (request, ...args) {
    if (request === 'electron' || request === 'extract-zip') return {}
    return load.call(this, request, ...args)
  })
  const { runFileSetup } = require('./gpuSetup')
  const paths = parts.map(part => path.join(__dirname, 'missing', part.filename))
  await assert.rejects(runFileSetup(paths, () => {}), { code: 'ENOENT', operation: 'read-archive' })
})

// An error as Node raises it for a failed system call or network request.
function nodeError(code, message) {
  return Object.assign(new Error(message), { code })
}

function httpError(status) {
  return new GpuSetupError(`Download failed: HTTP ${status}`, { code: 'HTTP_STATUS', httpStatus: status })
}

test('HTTP 404 says the files are not published and points to the local-files option', () => {
  const { message, detail, releaseUrl } = describeGpuSetupError(httpError(404), download)
  assert.match(message, /GPU files for FishEye 1\.0\.2 were not found on GitHub \(HTTP 404\)/)
  assert.match(message, /"I already have the files…"/)
  assert.equal(detail, 'HTTP_STATUS: Download failed: HTTP 404')
  assert.equal(releaseUrl, RELEASES_URL)
})

test('HTTP 403 and 429 are explained as GitHub refusing the download', () => {
  for (const status of [403, 429]) {
    const { message } = describeGpuSetupError(httpError(status), download)
    assert.match(message, new RegExp(`GitHub refused the download \\(HTTP ${status}\\)`))
    assert.match(message, /Wait a few minutes and try again/)
    assert.match(message, /"I already have the files…"/)
  }
})

test('HTTP 5xx is explained as temporary', () => {
  const { message } = describeGpuSetupError(httpError(503), download)
  assert.match(message, /could not serve the download just now \(HTTP 503\)/)
  assert.match(message, /usually temporary/)
})

test('a failed checksum after downloading suggests retrying, then local files', () => {
  const err = new GpuSetupError('part2.zip failed checksum verification', {
    code: 'CHECKSUM_MISMATCH',
    filename: 'part2.zip',
  })
  const { message, releaseUrl } = describeGpuSetupError(err, download)
  assert.match(message, /^part2\.zip did not download correctly/)
  assert.match(message, /Try again/)
  assert.match(message, /download the 3 gpu-runtime files from the FishEye release page/)
  assert.equal(releaseUrl, RELEASE_URL)
})

test('a failed checksum on a selected file says the file itself is wrong', () => {
  const err = new GpuSetupError('part2.zip failed checksum verification', {
    code: 'CHECKSUM_MISMATCH',
    filename: 'part2.zip',
  })
  const { message } = describeGpuSetupError(err, files)
  assert.match(message, /^part2\.zip does not match the file published for FishEye 1\.0\.2/)
  assert.match(message, /different version of FishEye/)
  // Already on the local-files route: don't send them back to it.
  assert.doesNotMatch(message, /I already have the files/)
})

test('missing parts are listed by name', () => {
  const err = new GpuSetupError('Missing file(s): b.zip, c.zip.', {
    code: 'MISSING_PARTS',
    missing: ['b.zip', 'c.zip'],
  })
  const { message } = describeGpuSetupError(err, files)
  assert.match(message, /Missing: b\.zip, c\.zip\./)
  assert.match(message, /Select all 3 files together/)
})

test('no route to GitHub is explained as a connection problem', () => {
  for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'ECONNREFUSED']) {
    const { message, detail } = describeGpuSetupError(nodeError(code, `getaddrinfo ${code} github.com`), download)
    assert.match(message, /could not reach GitHub/, code)
    assert.match(message, /connected to the internet/, code)
    assert.match(message, /"I already have the files…"/, code)
    assert.equal(detail, `getaddrinfo ${code} github.com`)
  }
})

test('a dropped connection is explained as an interrupted download', () => {
  for (const code of ['ECONNRESET', 'ETIMEDOUT', 'EPIPE']) {
    const { message } = describeGpuSetupError(nodeError(code, `read ${code}`), download)
    assert.match(message, /download was interrupted because the connection was lost/, code)
  }
})

test('certificate failures mention inspected networks and the clock', () => {
  for (const code of ['SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED']) {
    const { message } = describeGpuSetupError(nodeError(code, 'certificate problem'), download)
    assert.match(message, /could not make a secure connection to GitHub/, code)
    assert.match(message, /date and time/, code)
    assert.match(message, /"I already have the files…"/, code)
  }
})

test('a full disk says how much space is needed and does not suggest re-downloading', () => {
  const { message, detail, releaseUrl } = describeGpuSetupError(
    nodeError('ENOSPC', 'ENOSPC: no space left on device, write'),
    download
  )
  assert.match(message, /ran out of disk space/)
  assert.match(message, /3\.1 GB/)
  assert.doesNotMatch(message, /I already have the files/)
  assert.equal(detail, 'ENOSPC: no space left on device, write')
  assert.equal(releaseUrl, null)
})

test('a write that Windows refuses is explained', () => {
  for (const code of ['EPERM', 'EACCES']) {
    const { message } = describeGpuSetupError(nodeError(code, `${code}: operation not permitted, open 'C:\\x'`), files)
    assert.match(message, /Windows did not let FishEye write the files/, code)
    assert.match(message, /antivirus/, code)
  }
})

test('a file in use asks the user to close other copies', () => {
  const { message } = describeGpuSetupError(nodeError('EBUSY', 'EBUSY: resource busy or locked'), files)
  assert.match(message, /in use by another program/)
})

test('a selected file that has gone is reported as such', () => {
  const { message } = describeGpuSetupError(nodeError('ENOENT', "ENOENT: no such file or directory, stat 'C:\\part1.zip'"), files)
  assert.match(message, /selected files could not be found/)
})

test('an unreadable archive is recognized from the unzip library\'s message', () => {
  const err = new Error('end of central directory record signature not found')
  assert.match(describeGpuSetupError(err, files).message, /selected files could not be unpacked/)
  assert.match(describeGpuSetupError(err, download).message, /downloaded file could not be unpacked/)
})

test('an unreadable manifest is reported as a damaged installation', () => {
  const err = new GpuSetupError('Could not read the GPU runtime manifest: ENOENT', { code: 'MANIFEST_UNREADABLE' })
  assert.match(describeGpuSetupError(err, download).message, /installation is incomplete or damaged\. Reinstall FishEye/)
})

test('an unknown error keeps its original text as the detail', () => {
  const { message, detail } = describeGpuSetupError(new Error('something odd happened'), download)
  assert.match(message, /unexpected error/)
  assert.match(message, /report the details below/)
  assert.equal(detail, 'something odd happened')
})

test('never throws on a malformed error', () => {
  for (const value of [undefined, null, 'a string', {}, { code: 'HTTP_STATUS' }]) {
    const { message } = describeGpuSetupError(value, download)
    assert.equal(typeof message, 'string')
    assert.ok(message.length > 0)
  }
  assert.equal(typeof describeGpuSetupError(new Error('x')).message, 'string')
})

test('no message leaks a raw error code as its explanation', () => {
  const errors = [httpError(404), httpError(500), nodeError('ECONNRESET', 'read ECONNRESET'), nodeError('ENOSPC', 'ENOSPC: no space left on device, write')]
  for (const err of errors) {
    const { message } = describeGpuSetupError(err, download)
    assert.doesNotMatch(message, /E[A-Z]{4,}/, message)
    assert.doesNotMatch(message, /^Download failed/, message)
  }
})

test('HTTP 404 links to the list of releases, since this version\'s own page may be what is missing', () => {
  const { message, releaseUrl } = describeGpuSetupError(httpError(404), download)
  assert.equal(releaseUrl, RELEASES_URL)
  assert.match(message, /FishEye releases page for a newer version/)
})

test('other download failures still link to this version\'s release page', () => {
  const { releaseUrl } = describeGpuSetupError(nodeError('ECONNRESET', 'read ECONNRESET'), download)
  assert.equal(releaseUrl, RELEASE_URL)
})

// A file-system error as Node raises it, with the path it failed on.
function fsError(code, syscall, filePath) {
  return Object.assign(new Error(`${code}: operation not permitted, ${syscall} '${filePath}'`), {
    code,
    syscall,
    path: filePath,
  })
}

const SELECTED = ['C:\\Users\\me\\Downloads\\gpu-runtime-part1.zip', 'C:\\Users\\me\\Downloads\\gpu-runtime-part2.zip']
const withPaths = {
  ...files,
  sourcePaths: SELECTED,
  installDir: 'C:\\Program Files\\FishEye\\resources\\backend\\_internal\\torch\\lib',
  tempDir: 'C:\\Users\\me\\AppData\\Local\\Temp',
}

test('a selected file that cannot be opened gets advice about that file, not the installation', () => {
  for (const code of ['EPERM', 'EACCES']) {
    const { message } = describeGpuSetupError(fsError(code, 'open', SELECTED[1]), withPaths)
    assert.match(message, /Windows did not let FishEye open gpu-runtime-part2\.zip/)
    assert.match(message, /selecting it again from there/)
    assert.doesNotMatch(message, /installation folder|administrator/)
  }
})

test('a selected file is recognised whatever the case and slashes of its path', () => {
  const err = fsError('EACCES', 'open', 'c:/users/me/downloads/GPU-RUNTIME-PART1.ZIP')
  const { message } = describeGpuSetupError(err, withPaths)
  assert.match(message, /did not let FishEye open GPU-RUNTIME-PART1\.ZIP/)
})

test('a failure tagged as reading an archive is explained the same way without a path match', () => {
  const err = Object.assign(new Error('EPERM: operation not permitted, stat'), {
    code: 'EPERM',
    operation: 'read-archive',
    archive: 'D:\\usb\\gpu-runtime-part1.zip',
  })
  const { message } = describeGpuSetupError(err, files)
  assert.match(message, /did not let FishEye open gpu-runtime-part1\.zip/)
})

test('a permission error inside the installation keeps the installation advice', () => {
  const err = fsError('EPERM', 'open', `${withPaths.installDir}\\cudnn64_9.dll`)
  const { message } = describeGpuSetupError(err, withPaths)
  assert.match(message, /write the files into its own installation folder/)
})

test('a permission error with no path keeps the installation advice', () => {
  const { message } = describeGpuSetupError(nodeError('EPERM', 'EPERM: operation not permitted'), withPaths)
  assert.match(message, /installation folder/)
})

test('a download that cannot be saved to the temporary folder says so', () => {
  const context = { ...download, installDir: withPaths.installDir, tempDir: withPaths.tempDir }
  const err = fsError('EACCES', 'open', `${withPaths.tempDir}\\gpu-runtime-part1.zip`)
  const { message } = describeGpuSetupError(err, context)
  assert.match(message, /save the download to this computer's temporary folder/)
  assert.doesNotMatch(message, /installation folder/)
  assert.match(message, /"I already have the files…"/)
})

const { app } = require('electron')
const https = require('https')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const extract = require('extract-zip')
const { GITHUB_REPO } = require('./updateCheck')
const { GpuSetupError, describeGpuSetupError } = require('./gpuSetupErrors')

// Windows only: the CUDA/cuDNN libraries are kept out of the NSIS installer
// (electron-builder's bundled makensis can't compress a payload over ~2GB)
// and fetched into place here on first launch instead. See
// packaging/pyinstaller/split_gpu_runtime.py, which produces the manifest
// and archives this module consumes. The runtime is split into multiple
// zip parts because GitHub itself rejects release assets over 2GB - the
// whole thing zipped as one file is ~3.1GB.

function backendDir() {
  return path.join(process.resourcesPath, 'backend')
}

function torchLibDir() {
  return path.join(backendDir(), '_internal', 'torch', 'lib')
}

function markerPath() {
  return path.join(backendDir(), '_internal', '.gpu-runtime-installed')
}

function manifestPath() {
  return path.join(__dirname, 'resources', 'gpu-runtime.manifest.json')
}

function loadManifest() {
  try {
    return JSON.parse(fs.readFileSync(manifestPath(), 'utf8'))
  } catch (err) {
    throw new GpuSetupError(`Could not read the GPU runtime manifest: ${err.message}`, {
      code: 'MANIFEST_UNREADABLE',
    })
  }
}

// Where a user can get the runtime files by hand, for the "I already have
// the files…" route.
function releasePageUrl() {
  return `https://github.com/${GITHUB_REPO}/releases/tag/v${app.getVersion()}`
}

// The list of every release, for when this version's own page may be what
// is missing (its files answered 404).
function releasesIndexUrl() {
  return `https://github.com/${GITHUB_REPO}/releases`
}

// The message to show in the setup window for a failure in runDownloadSetup
// ('download') or runFileSetup ('files'). See gpuSetupErrors.js.
// sourcePaths: the files the user selected, for the 'files' route.
function describeSetupError(err, mode, sourcePaths = []) {
  let totalParts
  try {
    totalParts = loadManifest().parts.length
  } catch {
    totalParts = undefined
  }
  return describeGpuSetupError(err, {
    mode,
    version: app.getVersion(),
    totalParts,
    releaseUrl: releasePageUrl(),
    releasesUrl: releasesIndexUrl(),
    // So a permission error can be put down to the right place.
    sourcePaths,
    installDir: backendDir(),
    tempDir: app.getPath('temp'),
  })
}

function isGpuRuntimeInstalled() {
  try {
    const marker = JSON.parse(fs.readFileSync(markerPath(), 'utf8'))
    return marker.version === app.getVersion()
  } catch {
    return false
  }
}

function downloadToFile(url, destPath, onProgress) {
  return new Promise((resolve, reject) => {
    const request = requestUrl => {
      https
        .get(requestUrl, { headers: { 'User-Agent': 'FishEye' } }, res => {
          // GitHub release assets 302 to a signed storage URL - Node's
          // https.get doesn't follow redirects on its own.
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume()
            request(res.headers.location)
            return
          }
          if (res.statusCode !== 200) {
            res.resume()
            reject(
              new GpuSetupError(`Download failed: HTTP ${res.statusCode}`, {
                code: 'HTTP_STATUS',
                httpStatus: res.statusCode,
              })
            )
            return
          }
          const total = Number(res.headers['content-length']) || 0
          let downloaded = 0
          const file = fs.createWriteStream(destPath)
          res.on('data', chunk => {
            downloaded += chunk.length
            onProgress({ phase: 'downloading', downloaded, total })
          })
          res.pipe(file)
          file.on('finish', () => file.close(resolve))
          file.on('error', err => reject(Object.assign(err, { operation: 'write-download' })))
          res.on('error', reject)
        })
        .on('error', reject)
    }
    request(url)
  })
}

function verifySha256(filePath, expectedHex, onProgress) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    // If stat fails, there must be no open stream left to emit an error.
    const total = fs.statSync(filePath).size
    const stream = fs.createReadStream(filePath)
    let hashed = 0
    stream.on('data', chunk => {
      hash.update(chunk)
      hashed += chunk.length
      onProgress({ phase: 'verifying', downloaded: hashed, total })
    })
    stream.on('end', () => resolve(hash.digest('hex') === expectedHex))
    stream.on('error', reject)
  })
}

// Verifies and extracts a single part's zip into torchLibDir(). Does NOT
// write the marker file - that only happens once every part has succeeded,
// see runDownloadSetup/runFileSetup below.
async function installPart(zipPath, part, onProgress) {
  let ok
  try {
    ok = await verifySha256(zipPath, part.sha256, onProgress)
  } catch (err) {
    // Checking the archive only ever reads it.
    throw Object.assign(err, { operation: 'read-archive', archive: zipPath })
  }
  if (!ok) {
    throw new GpuSetupError(`${part.filename} failed checksum verification`, {
      code: 'CHECKSUM_MISMATCH',
      filename: part.filename,
    })
  }

  onProgress({ phase: 'extracting' })
  await extract(zipPath, { dir: torchLibDir() })
}

function markInstalled() {
  fs.writeFileSync(
    markerPath(),
    JSON.stringify({ version: app.getVersion(), installedAt: new Date().toISOString() })
  )
}

async function runDownloadSetup(onProgress) {
  const manifest = loadManifest()
  const { parts } = manifest

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    const url = `https://github.com/${GITHUB_REPO}/releases/download/v${app.getVersion()}/${part.filename}`
    const tmpPath = path.join(app.getPath('temp'), part.filename)
    const partProgress = p => onProgress({ ...p, partIndex: i + 1, totalParts: parts.length })

    try {
      await downloadToFile(url, tmpPath, partProgress)
      await installPart(tmpPath, part, partProgress)
    } finally {
      fs.rm(tmpPath, { force: true }, () => {})
    }
  }

  markInstalled()
}

// filePaths: array of local paths the user picked (order doesn't matter -
// each is matched back to its manifest part by filename), one per part.
async function runFileSetup(filePaths, onProgress) {
  const manifest = loadManifest()
  const { parts } = manifest

  const byFilename = new Map(filePaths.map(p => [path.basename(p), p]))
  const missing = parts.filter(part => !byFilename.has(part.filename))
  if (missing.length > 0) {
    throw new GpuSetupError(
      `Missing file(s): ${missing.map(p => p.filename).join(', ')}. ` +
        `Select all ${parts.length} gpu-runtime part files together.`,
      { code: 'MISSING_PARTS', missing: missing.map(p => p.filename) }
    )
  }

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    const filePath = byFilename.get(part.filename)
    const partProgress = p => onProgress({ ...p, partIndex: i + 1, totalParts: parts.length })
    await installPart(filePath, part, partProgress)
  }

  markInstalled()
}

module.exports = { isGpuRuntimeInstalled, runDownloadSetup, runFileSetup, describeSetupError }

// Drives the real FishEye desktop app (this Electron shell, the PyInstaller
// backend and the built page) and checks what a person at the keyboard
// would see: start-up, form errors, a GPU job, downloads, reload, crash
// recovery, a cancelled queued job and the start-up failure dialogs.
//
//   npm run test:desktop                  every scenario
//   npm run test:desktop -- startup quit  chosen scenarios
//   npm run test:desktop -- --list        scenario names
//
// Windows only for now. See README.md beside this file for what it needs
// and what it leaves behind.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync, spawn } = require('node:child_process')

const ELECTRON_DIR = path.resolve(__dirname, '..', '..')
const REPO = path.resolve(ELECTRON_DIR, '..')
const BACKEND_EXE = path.join(REPO, 'packaging', 'pyinstaller', 'dist', 'fisheye-ui-backend', 'fisheye-ui-backend.exe')
const STUB = path.join(__dirname, 'recordDialogs.js')

// Two short ARIS clips from the Kenai River with known fish crossings. They
// are not in the repository: FISHEYE_DESKTOP_TEST_CLIPS names their folder.
const CLIPS = process.env.FISHEYE_DESKTOP_TEST_CLIPS
// Near bank: 2 upstream. Far bank: 1 upstream.
const RN = '2018-06-10-JD161_RightNear_Stratum1_Set1_RN_2018-06-10_020003_03787_03887.aris'
const RO = '2018-06-03-JD154_RightFar_Stratum3_Set1_RO_2018-06-03_202000_00734_00854.aris'
// The device the form should pick on this machine, as /platform names it.
const DEVICE = process.env.FISHEYE_DESKTOP_TEST_DEVICE || 'cuda'
const MODEL_DEVICE = DEVICE === 'cuda' ? 'cuda:0' : DEVICE

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-')
const RUNS = process.env.FISHEYE_DESKTOP_TEST_RUNS || path.join(os.tmpdir(), 'fisheye-desktop-test')
const RUN = path.join(RUNS, `desktop-${stamp}`)
const DIRS = {
  userData: path.join(RUN, 'userdata'),
  uploads: path.join(RUN, 'state', 'uploads'),
  // Where the backend keeps its job records: beside the uploads folder.
  jobs: path.join(RUN, 'state', 'fisheye-ui-jobs'),
  inputs: path.join(RUN, 'inputs'),
  out: path.join(RUN, 'out'),
  downloads: path.join(RUN, 'downloads'),
  shots: path.join(RUN, 'shots'),
}
const EVENTS = path.join(RUN, 'events.jsonl')
const LOG = path.join(RUN, 'driver.log')

// Set in main(), once the run is known to be possible on this machine.
let electron = null
let ELECTRON_EXE = null

const wanted = process.argv.slice(2)
const results = []
let shotNumber = 0

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function log(...parts) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${parts.map(p => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}`
  console.log(line)
  fs.appendFileSync(LOG, line + '\n')
}

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail) })
  log(ok ? 'PASS' : 'FAIL', name, detail ? `- ${detail}` : '')
  return Boolean(ok)
}

// Something worth telling the reader that is not a pass or a fail.
function note(name, detail) {
  results.push({ name, ok: null, detail: String(detail) })
  log('NOTE', name, `- ${detail}`)
}

function readEvents() {
  if (!fs.existsSync(EVENTS)) return []
  return fs.readFileSync(EVENTS, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
}

async function waitEvent(predicate, { from = 0, timeout = 30000, what = 'event' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const events = readEvents()
    for (let i = from; i < events.length; i++) if (predicate(events[i])) return { event: events[i], index: i }
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeout} ms waiting for ${what}`)
    await sleep(200)
  }
}

// Backends started from this checkout's build only: matched on the full
// path of the program, so no other FishEye on the machine is touched.
function backendProcs() {
  let out = ''
  try {
    out = execFileSync('powershell', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='fisheye-ui-backend.exe'\" | Select-Object ProcessId,ParentProcessId,ExecutablePath | ConvertTo-Json -Compress"],
    { encoding: 'utf8' }).trim()
  } catch (err) {
    log('process query failed:', err.message)
    return []
  }
  if (!out) return []
  const parsed = JSON.parse(out)
  const list = Array.isArray(parsed) ? parsed : [parsed]
  return list.filter(p => (p.ExecutablePath || '').toLowerCase() === BACKEND_EXE.toLowerCase())
}

function killOwnBackends(reason) {
  for (const proc of backendProcs()) {
    log(`stopping leftover backend ${proc.ProcessId} (${reason})`)
    try { process.kill(proc.ProcessId) } catch (err) { log('  could not stop it:', err.message) }
  }
}

function copyClip(source, ...target) {
  const destination = path.join(DIRS.inputs, ...target)
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  fs.copyFileSync(path.join(CLIPS, source), destination)
  return destination
}

function zipEntries(buffer) {
  let i = buffer.length - 22
  while (i >= 0 && buffer.readUInt32LE(i) !== 0x06054b50) i--
  if (i < 0) return null
  const count = buffer.readUInt16LE(i + 10)
  let offset = buffer.readUInt32LE(i + 16)
  const entries = []
  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    entries.push({ name: buffer.toString('utf8', offset + 46, offset + 46 + nameLength), size: buffer.readUInt32LE(offset + 24) })
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

function listTree(dir) {
  if (!fs.existsSync(dir)) return []
  const found = []
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else found.push(path.relative(dir, full))
    }
  }
  walk(dir)
  return found.sort()
}

// ---------------------------------------------------------------------------
// The app under test

let app = null
let page = null

// A session with no real screen can decide the window is covered and stop
// painting it, which stalls clicks and screenshots. These switches turn that
// decision off; they change nothing else about the app.
const KEEP_PAINTING = [
  '--disable-features=CalculateNativeWinOcclusion',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
]

async function painting() {
  return page.evaluate(() => new Promise(resolve => {
    requestAnimationFrame(() => resolve(true))
    setTimeout(() => resolve(false), 3000)
  }))
}

async function launchApp(extraEnv = {}) {
  for (let attempt = 1; ; attempt++) {
    const ms = await launchOnce(extraEnv)
    if (await painting()) return ms
    const state = await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]
      return { visible: w.isVisible(), minimized: w.isMinimized(), focused: w.isFocused(), bounds: w.getBounds() }
    })
    log(`window is not painting on attempt ${attempt}:`, state)
    if (attempt === 3) throw new Error('The app window never started painting')
    await app.close().catch(() => {})
    app = null
    page = null
    await sleep(8000)
    killOwnBackends('relaunch')
  }
}

async function launchOnce(extraEnv = {}) {
  app = await electron.launch({
    executablePath: ELECTRON_EXE,
    args: ['-r', STUB, ELECTRON_DIR, `--user-data-dir=${DIRS.userData}`, ...KEEP_PAINTING],
    cwd: ELECTRON_DIR,
    env: {
      ...process.env,
      FISHEYE_UI_UPLOAD_DIR: DIRS.uploads,
      FISHEYE_TEST_EVENTS: EVENTS,
      FISHEYE_TEST_DOWNLOAD_DIR: DIRS.downloads,
      ...extraEnv,
    },
    timeout: 120000,
  })
  const output = fs.createWriteStream(path.join(RUN, 'electron-output.log'), { flags: 'a' })
  app.process().stdout?.pipe(output, { end: false })
  app.process().stderr?.pipe(output, { end: false })
  const started = Date.now()
  page = app.windows()[0] || await app.waitForEvent('window', { timeout: 300000 })
  await page.waitForSelector('h1:has-text("FishEye")', { timeout: 120000 })
  return Date.now() - started
}

async function shot(name) {
  shotNumber += 1
  const file = path.join(DIRS.shots, `${String(shotNumber).padStart(2, '0')}-${name}.png`)
  try {
    await page.screenshot({ path: file, fullPage: true })
  } catch (err) {
    log(`screenshot ${name} failed: ${err.message.split('\n')[0]}`)
  }
}

// fetch() from the page itself, so it goes to whichever backend the window
// is on. Retries while a reload is replacing the page.
async function api(pathname, options) {
  let lastError
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      return await page.evaluate(async ([url, init]) => {
        const res = await fetch(url, init)
        const text = await res.text()
        let body
        try { body = JSON.parse(text) } catch { body = text }
        return { status: res.status, body }
      }, [pathname, options ?? {}])
    } catch (err) {
      lastError = err
      await sleep(500)
    }
  }
  throw lastError
}

async function headline() {
  try {
    return (await page.locator('h1:has-text("FishEye") + p').first().innerText({ timeout: 2000 })).trim()
  } catch {
    return null
  }
}

async function waitHeadline(pattern, timeout, label) {
  const deadline = Date.now() + timeout
  let last = null
  for (;;) {
    const text = await headline()
    if (text !== last) {
      log(`  ${label}: headline "${text}"`)
      last = text
    }
    if (text && pattern.test(text)) return text
    if (Date.now() > deadline) throw new Error(`${label}: headline was "${text}" after ${timeout} ms, wanted ${pattern}`)
    await sleep(500)
  }
}

async function goToForm() {
  if (!(await page.getByRole('button', { name: 'Run inference' }).count())) {
    await page.getByRole('button', { name: 'New job' }).first().click()
    await page.getByRole('button', { name: 'Run inference' }).waitFor({ timeout: 15000 })
  }
  // The form picks its device once the backend has said what is available.
  await page.waitForFunction(
    device => document.querySelector(`select option[value="${device}"]`)?.textContent.includes('Recommended')
      && document.querySelector('select:has(option[value="cuda"])')?.value === device,
    DEVICE,
    { timeout: 30000 }
  )
}

async function pick(kind, target) {
  await app.evaluate((_electron, value) => { globalThis.__fisheyeTest.openQueue.push(value) }, target)
  await page.getByRole('button', { name: kind === 'directory' ? 'Select folder' : 'Select file' }).click()
  await page.waitForFunction(
    value => document.querySelector('input.sr-only[required]')?.value === value,
    target,
    { timeout: 15000 }
  )
}

async function openAdvanced() {
  const details = page.locator('details:has(summary:has-text("Advanced options"))')
  if (!(await details.evaluate(el => el.open))) await details.locator('summary').click()
}

async function fillForm({ kind, input, outputDir, weights, mot }) {
  await goToForm()
  if (await page.getByLabel('Clear selection').count()) await page.getByLabel('Clear selection').click()
  await pick(kind, input)
  if (outputDir || weights !== undefined) {
    await openAdvanced()
    if (outputDir) await page.locator('input[placeholder="Defaults to same folder as input file"]').fill(outputDir)
    if (weights !== undefined) await page.locator('input[placeholder="Overrides the selected model above"]').fill(weights)
  }
  if (mot) await page.getByLabel('Multi-Object Tracking (MOT)').check()
}

async function formError() {
  const error = page.locator('form p.text-red-600')
  await error.waitFor({ timeout: 30000 })
  return (await error.innerText()).trim()
}

async function submit(options) {
  await fillForm(options)
  await page.getByRole('button', { name: 'Run inference' }).click()
  await page.waitForFunction(() => new URLSearchParams(location.search).get('job'), null, { timeout: 60000 })
  return new URL(page.url()).searchParams.get('job')
}

async function countsTable() {
  const table = page.locator('table:has(th:has-text("Upstream"))')
  await table.waitFor({ timeout: 30000 })
  const rows = await table.locator('tbody tr').evaluateAll(trs => trs.map(tr => [...tr.cells].map(td => td.innerText.trim())))
  const total = await table.locator('tfoot tr').evaluateAll(trs => trs.map(tr => [...tr.cells].map(td => td.innerText.trim()))[0])
  return { rows, total }
}

async function cardText() {
  return (await page.locator('div.bg-white.rounded-xl').first().innerText()).trim()
}

// Clicks a download link and reports what the app did with it.
async function clickDownload(locator, timeout = 60000) {
  const from = readEvents().length
  const urlBefore = page.url()
  await locator.click()
  let done = null
  try {
    done = (await waitEvent(e => e.kind === 'downloadDone', { from, timeout, what: 'a finished download' })).event
  } catch {
    done = null
  }
  await sleep(500)
  return { done, started: readEvents().slice(from).find(e => e.kind === 'downloadStarted') ?? null, urlBefore, urlAfter: page.url() }
}

// ---------------------------------------------------------------------------
// Scenarios. Each leaves the window somewhere the next one can start from.

const shared = {}

async function scenarioStartup() {
  const before = backendProcs()
  check('no backend from this build was running before launch', before.length === 0, before.map(p => p.ProcessId).join(','))
  const ms = await launchApp()
  log(`window showing the form ${Math.round(ms / 1000)} s after launch`)
  await shot('form')

  const info = await app.evaluate(({ app: electronApp }) => ({
    userData: electronApp.getPath('userData'),
    name: electronApp.getName(),
    packaged: electronApp.isPackaged,
    version: electronApp.getVersion(),
    electron: process.versions.electron,
  }))
  log('app:', info)
  check('app keeps its data in the run folder, not the real profile', info.userData.toLowerCase() === DIRS.userData.toLowerCase(), info.userData)

  const url = new URL(page.url())
  check('window is served by the local backend', url.hostname === '127.0.0.1' && Boolean(url.port), page.url())

  const procs = backendProcs()
  check('exactly one backend from the branch build is running', procs.length === 1, JSON.stringify(procs.map(p => p.ProcessId)))
  shared.backendPid = procs[0]?.ProcessId

  const backendLog = path.join(DIRS.userData, 'logs', 'backend.log')
  check('backend.log is written under the app data folder', fs.existsSync(backendLog), backendLog)

  const platform = (await api('/platform')).body
  log('/platform:', platform)
  check(`backend reports ${DEVICE} as the recommended device`, platform.device === DEVICE && platform.available_devices?.includes(DEVICE), `${platform.device} of ${platform.available_devices}`)

  const device = page.locator('select:has(option[value="cuda"])')
  await page.waitForFunction(value => document.querySelector(`select option[value="${value}"]`)?.textContent.includes('Recommended'), DEVICE, { timeout: 20000 }).catch(() => {})
  const selected = await device.inputValue()
  const label = await device.locator(`option[value="${DEVICE}"]`).innerText()
  check(`form selects ${DEVICE} and marks it recommended`, selected === DEVICE && label.includes('Recommended'), `${selected}: ${label}`)

  const picker = await page.evaluate(() => typeof window.fisheyeElectron?.pickFile)
  check('page has the desktop file pickers', picker === 'function', picker)
  const version = await page.locator('span.select-none').innerText().catch(() => null)
  check('version tag is shown', /^v\d/.test(version ?? ''), version)
}

async function scenarioFormErrors() {
  // Two recordings with the same name in different subfolders.
  await fillForm({ kind: 'directory', input: path.join(DIRS.inputs, 'dup') })
  await page.getByRole('button', { name: 'Run inference' }).click()
  const duplicate = await formError()
  await shot('duplicate-names')
  check('duplicate recording names are refused before any processing', /would share a result name/.test(duplicate), duplicate)
  check('refused submission stays on the form', !new URL(page.url()).searchParams.get('job'), page.url())

  // Custom weights that do not exist.
  const missing = path.join(RUN, 'no-such-weights.pt')
  await fillForm({ kind: 'file', input: path.join(DIRS.inputs, 'single', RN), weights: missing })
  await page.getByRole('button', { name: 'Run inference' }).click()
  const weights = await formError()
  await shot('missing-weights')
  check('missing custom weights are refused with a reason', /weights/i.test(weights) && /not found|does not exist|could not/i.test(weights), weights)
  await page.locator('input[placeholder="Overrides the selected model above"]').fill('')
  const active = (await api('/jobs/active')).body
  log('/jobs/active after refused submissions:', active)
}

async function scenarioSingleJob() {
  const input = path.join(DIRS.inputs, 'single', RN)
  const started = Date.now()
  const jobId = await submit({ kind: 'file', input, mot: true })
  shared.single = { jobId }
  log(`single-file job ${jobId} submitted (all four exports, ${DEVICE}, default results folder)`)
  await sleep(1500)
  await shot('single-running')
  const final = await waitHeadline(/Job (complete|failed|cancelled)\./, 25 * 60 * 1000, 'single job')
  log(`single job finished in ${Math.round((Date.now() - started) / 1000)} s (includes the first model download)`)
  await sleep(1500)
  await shot('single-done')
  if (!check('single-file job completes', final === 'Job complete.', final)) {
    log('page says:', await cardText())
    log('job:', (await api(`/jobs/${jobId}`)).body)
    return
  }

  const counts = await countsTable()
  log('counts table:', counts)
  const row = counts.rows.find(r => r[0].startsWith(RN.replace(/\.aris$/, '')))
  check('counts table shows 2 upstream, 0 downstream, net 2 for the clip', row && row[1] === '2' && row[2] === '0' && row[3] === '2', JSON.stringify(row))
  check('counts total is 2 / 0 / 2', counts.total?.slice(1).join('/') === '2/0/2', JSON.stringify(counts.total))
  shared.single.counts = counts

  const job = (await api(`/jobs/${jobId}`)).body
  log('job record:', { status: job.status, output_dir: job.output_dir, exports_saved: job.exports_saved, export_failures: job.export_failures, summary: job.summary, model: job.config?.platform?.model })
  check(`job ran on ${MODEL_DEVICE} with the catalog weights`, job.config?.platform?.model?.device === MODEL_DEVICE, JSON.stringify(job.config?.platform?.model))
  check('no export failed', (job.export_failures ?? []).length === 0, JSON.stringify(job.export_failures))
  shared.single.outputDir = job.output_dir

  const outputs = (await api(`/jobs/${jobId}/outputs`)).body
  log('outputs:', outputs)
  shared.single.outputs = outputs.files
  const types = [...new Set(outputs.files.map(f => f.type))].sort()
  check('downloads list has summary, detailed, count-file and MOT outputs', ['summary', 'detailed', 'fc', 'mot'].every(prefix => types.some(type => (type ?? '').startsWith(prefix))), types.join(', '))
  const onDisk = outputs.files.map(f => {
    const full = path.join(job.output_dir, ...f.filename.split('/'))
    return { ...f, full, exists: fs.existsSync(full), size: fs.existsSync(full) ? fs.statSync(full).size : null }
  })
  check('every listed file is on disk with the listed size', onDisk.every(f => f.exists && f.size === f.size_bytes), onDisk.filter(f => !f.exists || f.size !== f.size_bytes).map(f => f.filename).join(', '))
  shared.single.files = onDisk

  // The detections themselves, for comparing with the known crossings.
  const detailed = onDisk.find(f => f.type === 'detailed_csv')
  if (detailed?.exists) log(`detailed CSV ${detailed.filename}:\n${fs.readFileSync(detailed.full, 'utf8')}`)
  const summary = onDisk.find(f => f.type === 'summary_csv')
  if (summary?.exists) log(`summary CSV ${summary.filename}:\n${fs.readFileSync(summary.full, 'utf8')}`)
  log('files in the results folder:', listTree(job.output_dir))
}

async function openClipSections() {
  // Per-clip files sit in collapsed sections named after the recording.
  const names = (shared.single.counts?.rows ?? []).map(r => r[0])
  for (const name of names) {
    const toggle = page.locator('button', { hasText: name }).first()
    if (await toggle.count()) {
      const open = await toggle.locator('svg.rotate-180').count()
      if (!open) await toggle.click()
    }
  }
}

async function scenarioDownloads() {
  if (!shared.single?.files) return check('downloads (needs the single-file job)', false, 'the job did not finish')
  const { jobId, files } = shared.single
  await openClipSections()
  await shot('downloads-open')
  const hrefs = await page.locator('a[download]').evaluateAll(links => links.map(a => a.getAttribute('href')))
  log('download links on the page:', hrefs)
  const hrefFor = f => `/jobs/${jobId}/outputs/${f.filename.split('/').map(encodeURIComponent).join('/')}`
  const unlinked = files.filter(f => !hrefs.includes(hrefFor(f)))
  check('page offers a Download link for every listed file, and "Download all"', unlinked.length === 0 && hrefs.some(h => h.endsWith('/download-all')), unlinked.length ? `no link for ${unlinked.map(f => f.filename).join(', ')}` : `${hrefs.length} links for ${files.length} files`)

  // One file.
  const summary = files.find(f => f.type === 'summary_csv') ?? files[0]
  const href = `/jobs/${jobId}/outputs/${summary.filename.split('/').map(encodeURIComponent).join('/')}`
  const single = await clickDownload(page.locator(`a[download][href="${href}"]`))
  log('single download:', single)
  const saved = single.done?.result === 'completed' && fs.existsSync(single.done.savePath)
  check('Download saves the file', saved, single.done ? `${single.done.result}, ${single.done.receivedBytes} bytes as ${single.done.filename}` : 'no download happened')
  if (saved) check('saved copy is identical to the file in the results folder', fs.readFileSync(single.done.savePath).equals(fs.readFileSync(summary.full)))
  // The page hands the file to the browser itself, so the name is the page's to get right.
  check('saved file has the output file\'s own name', single.done?.filename === summary.filename.split('/').pop(), `${single.done?.filename} for ${summary.filename}`)
  check('Download leaves the page where it was', single.urlAfter === single.urlBefore && (await headline()) === 'Job complete.', single.urlAfter)

  // Everything as a ZIP.
  const all = await clickDownload(page.locator('a[download]', { hasText: 'Download all' }))
  log('download all:', all.done)
  const zipOk = all.done?.result === 'completed' && fs.existsSync(all.done.savePath)
  check('"Download all" saves a ZIP', zipOk, all.done ? `${all.done.result}, ${all.done.receivedBytes} bytes as ${all.done.filename}` : 'no download happened')
  check('the ZIP is named after the job', all.done?.filename === `${jobId}-outputs.zip`, all.done?.filename)
  if (zipOk) {
    const entries = zipEntries(fs.readFileSync(all.done.savePath))
    log('zip entries:', entries)
    check('ZIP holds every listed file', entries?.length === files.length && files.every(f => entries.some(e => e.name.endsWith(f.filename.split('/').pop()) && e.size === f.size_bytes)), `${entries?.length} entries for ${files.length} files`)
  }
  check('"Download all" leaves the page where it was', all.urlAfter === all.urlBefore, all.urlAfter)
}

async function scenarioReload() {
  if (!shared.single?.counts) return check('reload (needs the single-file job)', false, 'the job did not finish')
  await page.reload()
  await waitHeadline(/Job complete\./, 60000, 'after reload')
  const counts = await countsTable()
  check('reloading a finished job shows the same counts', JSON.stringify(counts) === JSON.stringify(shared.single.counts), JSON.stringify(counts.total))
  await page.locator('h2:has-text("Downloads")').waitFor({ timeout: 30000 })
  await page.locator('a[download]').first().waitFor({ timeout: 30000 })
  const links = await page.locator('a[download]').count()
  check('reloading a finished job still offers its downloads', links >= 2, `${links} links before opening the clip sections`)
  await shot('reloaded')
}

async function scenarioMissingAndChanged() {
  if (!shared.single?.files) return check('missing/changed files (needs the single-file job)', false, 'the job did not finish')
  const { jobId, files } = shared.single

  // A file removed after the page listed it.
  await openClipSections()
  const victim = files.find(f => f.type === 'detailed_csv') ?? files[files.length - 1]
  const href = `/jobs/${jobId}/outputs/${victim.filename.split('/').map(encodeURIComponent).join('/')}`
  const moved = `${victim.full}.moved-by-test`
  fs.renameSync(victim.full, moved)
  try {
    const link = page.locator(`a[download][href="${href}"]`)
    const name = victim.filename.split('/').pop()
    const from = readEvents().length
    const urlBefore = page.url()
    await link.click()
    // The page fetches the file itself and reports what went wrong.
    const alert = page.locator('[role="alert"]', { hasText: 'was not downloaded' })
    const shown = await alert.waitFor({ timeout: 15000 }).then(() => true, () => false)
    // The list is out of date, so the page asks for it again by itself.
    const rowGone = await link.waitFor({ state: 'detached', timeout: 15000 }).then(() => true, () => false)
    await sleep(1000)
    // Read only now: the message has to outlast the refresh that removes the row.
    const alertText = shown && (await alert.isVisible()) ? (await alert.innerText()).replace(/\s+/g, ' ') : ''
    await shot('download-of-missing-file')
    const downloads = readEvents().slice(from).filter(e => e.kind === 'downloadStarted' || e.kind === 'downloadDone')
    log('download of a file that has gone:', { alertText, rowGone, downloads })
    const direct = await api(href)
    log('the same request made directly:', direct)
    check('backend answers 404 for a file that has gone', direct.status === 404, String(direct.status))
    check('Download of a file that has gone does not replace the page', page.url() === urlBefore && (await headline()) === 'Job complete.', page.url())
    check('Download of a file that has gone saves nothing', downloads.length === 0, JSON.stringify(downloads))
    check('page names the file and says it is no longer in the results folder, and still does after the list refreshes', alertText.includes(name) && /no longer in the results folder/.test(alertText), alertText || (shown ? 'the message appeared and then went' : 'no message on the page'))
    const linksLeft = await page.locator('a[download]').count()
    check('the file that has gone leaves the list without a reload, and the rest stay', rowGone && linksLeft >= 2, `${rowGone ? 'row gone' : 'row still listed'}, ${linksLeft} links left`)

    await page.reload()
    await waitHeadline(/Job complete\./, 60000, 'reload with a file missing')
    await page.locator('h2:has-text("Downloads")').waitFor({ timeout: 30000 })
    await sleep(1500)
    const listing = (await api(`/jobs/${jobId}/outputs`)).body
    log('listing with the file missing:', listing)
    check('a missing file is no longer offered after reload', !listing.files.some(f => f.filename === victim.filename), `${listing.files.length} files listed`)
  } finally {
    fs.renameSync(moved, victim.full)
  }

  // A file edited after the job wrote it.
  const summary = files.find(f => f.type === 'summary_csv') ?? files[0]
  fs.appendFileSync(summary.full, 'edited after the job,,,\r\n')
  await page.reload()
  await waitHeadline(/Job complete\./, 60000, 'reload with a file changed')
  await page.locator('h2:has-text("Downloads")').waitFor({ timeout: 30000 })
  await sleep(1500)
  const listing = (await api(`/jobs/${jobId}/outputs`)).body
  log('listing with the summary edited:', listing)
  check('an edited file is reported as changed and not offered', listing.changed?.some(name => name.endsWith(summary.filename.split('/').pop())) && !listing.files.some(f => f.filename === summary.filename), JSON.stringify(listing.changed))
  const amber = await page.locator('p.text-amber-800').allInnerTexts()
  await shot('changed-file-note')
  check('page says a file has been replaced or changed', amber.some(t => /has since been replaced or changed/.test(t)), JSON.stringify(amber))
  const counts = await countsTable()
  check('counts are still shown when a file has changed', JSON.stringify(counts) === JSON.stringify(shared.single.counts), JSON.stringify(counts.total))
}

// Stops the backend the way a crash would, lets the app's own dialog be
// answered "Restart FishEye", and waits for the window to come back.
async function crashAndRestart(label) {
  const procs = backendProcs()
  if (procs.length !== 1) throw new Error(`${label}: expected one backend, found ${procs.length}`)
  const pid = procs[0].ProcessId
  const oldUrl = new URL(page.url())
  const from = readEvents().length
  log(`${label}: stopping backend ${pid} (port ${oldUrl.port})`)
  process.kill(pid)
  const killedAt = Date.now()

  const { event: dialog } = await waitEvent(e => e.kind === 'messageBox', { from, timeout: 30000, what: 'the crash dialog' })
  log(`${label}: dialog after ${Date.now() - killedAt} ms:`, dialog)
  check(`${label}: crash dialog says FishEye stopped working`, dialog.title === 'FishEye stopped working' && dialog.hasOwnerWindow, `${dialog.title}: ${dialog.message}`)
  check(`${label}: dialog offers restart, quit and the log`, JSON.stringify(dialog.buttons) === JSON.stringify(['Restart FishEye', 'Quit', 'Show the log file']), JSON.stringify(dialog.buttons))
  check(`${label}: dialog was answered with Restart`, dialog.answered === 'Restart FishEye', dialog.answered)

  const deadline = Date.now() + 240000
  for (;;) {
    let url = null
    try { url = new URL(page.url()) } catch { /* mid-navigation */ }
    if (url && url.port && url.port !== oldUrl.port && await headline()) break
    if (Date.now() > deadline) throw new Error(`${label}: the window did not come back on a new backend`)
    await sleep(500)
  }
  const newUrl = new URL(page.url())
  log(`${label}: window back on port ${newUrl.port} after ${Math.round((Date.now() - killedAt) / 1000)} s`)
  check(`${label}: window returns to the same job`, newUrl.search === oldUrl.search, `${oldUrl.search} -> ${newUrl.search}`)
  const after = backendProcs()
  check(`${label}: one new backend is running and the old one is gone`, after.length === 1 && after[0].ProcessId !== pid, JSON.stringify(after.map(p => p.ProcessId)))
  const crashLog = path.join(DIRS.userData, 'logs', 'last-crash.log')
  const kept = fs.existsSync(crashLog)
  check(`${label}: last-crash.log is kept`, kept, crashLog)
  if (kept) log(`${label}: last-crash.log ends:\n${fs.readFileSync(crashLog, 'utf8').split('\n').slice(-6).join('\n')}`)
  return dialog
}

async function scenarioCrashIdle() {
  if (!shared.single?.counts) return check('crash while idle (needs the single-file job)', false, 'the job did not finish')
  await crashAndRestart('crash on a finished job')
  await waitHeadline(/Job complete\./, 60000, 'after restart')
  const counts = await countsTable()
  await shot('after-idle-crash')
  check('crash on a finished job: results are back after the restart', JSON.stringify(counts) === JSON.stringify(shared.single.counts), JSON.stringify(counts.total))
  check('logs folder has the rotated backend log', fs.existsSync(path.join(DIRS.userData, 'logs', 'backend.1.log')), fs.readdirSync(path.join(DIRS.userData, 'logs')).join(', '))
}

// A job's record as the backend last saved it, read from the file itself.
// null while it cannot be read: the backend replaces the file as it saves.
function savedRecord(jobId) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DIRS.jobs, `${jobId}.json`), 'utf8'))
  } catch {
    return null
  }
}

// One of a job's files as the backend serves it, for comparing with the
// file on disk byte for byte.
async function servedBytes(pathname) {
  const { status, base64 } = await page.evaluate(async url => {
    const res = await fetch(url)
    const bytes = new Uint8Array(await res.arrayBuffer())
    let binary = ''
    for (const byte of bytes) binary += String.fromCharCode(byte)
    return { status: res.status, base64: btoa(binary) }
  }, pathname)
  return { status, bytes: Buffer.from(base64, 'base64') }
}

async function scenarioCrashRunning() {
  const outputDir = path.join(DIRS.out, 'batch')
  const jobId = await submit({ kind: 'directory', input: path.join(DIRS.inputs, 'batch'), outputDir })
  log(`six-file job ${jobId} submitted; it will be interrupted once saved progress is on disk`)
  // Wait on the record file, not on the live job. What comes back after a
  // crash is what had been saved, and saves are several seconds apart, so
  // the live job can be ahead of its record.
  const resultFiles = record => (record?.output_files ?? []).filter(f => f.type !== 'settings')
  const deadline = Date.now() + 20 * 60 * 1000
  let job
  let kept
  for (;;) {
    job = (await api(`/jobs/${jobId}`)).body
    kept = savedRecord(jobId)
    if ((kept?.summary?.files_complete ?? 0) >= 1 && resultFiles(kept).length >= 1) break
    if (!['pending', 'running'].includes(job.status)) break
    if (Date.now() > deadline) throw new Error('the six-file job made no progress')
    await sleep(500)
  }
  await shot('batch-before-crash')
  // Once more, as late as possible, then stop the backend at once.
  kept = savedRecord(jobId) ?? kept
  const keptDone = kept?.summary?.files_complete ?? 0
  const total = kept?.summary?.files_total ?? 0
  log('record on disk just before the crash:', { status: kept?.status, summary: kept?.summary, files: (kept?.output_files ?? []).map(f => `${f.type} ${path.basename(f.path)}`) })
  const ready = kept?.status === 'running' && keptDone >= 1 && resultFiles(kept).length >= 1
  if (!check('saved progress reached the disk while the six-file job was still running', ready,
    ready ? `${keptDone} of ${total} files and ${resultFiles(kept).length} result files in the record` : `the job is ${job.status} with ${keptDone} files in its record: if it ended first, the clips are too short for this check`)) return

  await crashAndRestart('crash during a job')
  const final = await waitHeadline(/Job (failed|complete|cancelled)\.|Job unavailable/, 60000, 'interrupted job')
  await page.locator('h2:has-text("Downloads")').waitFor({ timeout: 30000 }).catch(() => {})
  await page.locator('a[download]').first().waitFor({ timeout: 30000 }).catch(() => {})
  await sleep(1500)
  await shot('after-running-crash')
  const text = await cardText()
  log(`page after the restart:\n${text}`)
  check('interrupted job is shown as failed after the restart', final === 'Job failed.', final)
  const after = (await api(`/jobs/${jobId}`)).body
  log('job after the restart:', { status: after.status, error: after.error, error_type: after.error_type, summary: after.summary })
  check('interrupted job explains that FishEye stopped while it ran', after.status === 'failed' && Boolean(after.error) && text.includes(after.error.split('.')[0]), after.error)
  check('interrupted job is labelled as interrupted', after.error_type === 'Interrupted', String(after.error_type))

  // "At least": a save can land between the last read and the stop. The
  // exact case is the backend's own test, with a clock it controls.
  const done = after.summary?.files_complete ?? -1
  check('it reports at least the progress that had been saved, and no more than the job had',
    done >= keptDone && done <= total && after.summary?.files_total === total,
    `${done} of ${after.summary?.files_total} after the restart; ${keptDone} of ${total} in the record before`)

  const outputs = (await api(`/jobs/${jobId}/outputs`)).body
  const offered = outputs.files ?? []
  const written = listTree(outputDir)
  log('files offered after the restart:', offered.map(f => f.filename))
  log('files in the results folder:', written)
  const keptNames = (kept.output_files ?? []).map(f => path.relative(outputDir, f.path).split(path.sep).join('/'))
  const notOffered = keptNames.filter(name => !offered.some(f => f.filename === name))
  check('every file in the saved record is offered', notOffered.length === 0, notOffered.length ? `not offered: ${notOffered.join(', ')}` : `${offered.length} offered, ${keptNames.length} in the record before, ${written.length} in the results folder`)
  check('result files are offered, not only the settings file', offered.some(f => f.type !== 'settings'), offered.map(f => f.type).join(', '))

  const wrong = []
  for (const file of offered) {
    const served = await servedBytes(`/jobs/${jobId}/outputs/${file.filename.split('/').map(encodeURIComponent).join('/')}`)
    const onDisk = path.join(outputDir, ...file.filename.split('/'))
    if (served.status !== 200 || !fs.existsSync(onDisk) || !served.bytes.equals(fs.readFileSync(onDisk))) wrong.push(`${file.filename} (${served.status})`)
  }
  check('each offered file is served with the bytes on disk', offered.length > 0 && wrong.length === 0, wrong.join(', ') || `${offered.length} files`)

  // The page itself.
  const links = await page.locator('a[download]').count()
  const expectedLinks = offered.length + (offered.length > 1 ? 1 : 0)
  check('page lists the interrupted job\'s downloads', links === expectedLinks, `${links} links for ${offered.length} files`)
  check('page says this is the last saved progress', text.includes('This shows the last saved progress'), text.slice(0, 200))
  check('page says how many files were not completed', /\d+\s*not completed/.test(text), (text.match(/\d+\s*successful[\s\S]{0,60}/) ?? [''])[0].replace(/\s+/g, ' '))
  const named = offered.filter(f => f.type !== 'settings').every(f => text.includes(f.filename.split('/').pop()))
  check('page names each result file, which has no recording heading to sit under', named, offered.map(f => f.filename.split('/').pop()).join(', '))
  const result = offered.find(f => f.type !== 'settings')
  if (result) {
    const href = `/jobs/${jobId}/outputs/${result.filename.split('/').map(encodeURIComponent).join('/')}`
    const saved = await clickDownload(page.locator(`a[download][href="${href}"]`))
    const same = saved.done?.result === 'completed' && fs.existsSync(saved.done.savePath) &&
      fs.readFileSync(saved.done.savePath).equals(fs.readFileSync(path.join(outputDir, ...result.filename.split('/'))))
    check('Download on the interrupted job\'s page saves the file as it is on disk', same, saved.done ? `${saved.done.result}, ${saved.done.receivedBytes} bytes as ${saved.done.filename}` : 'no download happened')
  }

  // Failed saves, from the log of the backend that ran the job. Starting
  // the replacement backend moved that log to backend.1.log.
  const rotated = path.join(DIRS.userData, 'logs', 'backend.1.log')
  const lines = fs.existsSync(rotated) ? fs.readFileSync(rotated, 'utf8').split(/\r?\n/) : null
  const count = name => lines.filter(line => line.includes(name)).length
  note('saves of the job record that failed while it ran',
    lines === null ? 'backend.1.log was not found'
      : `${count('job_checkpoint_failed')} runs of failed saves and ${count('job_checkpoint_recovered')} recoveries in backend.1.log. A run is logged once, however many attempts it held; a recovery line gives the number`)
}

async function scenarioAfterRestartJob() {
  const outputDir = path.join(DIRS.out, 'pair')
  const jobId = await submit({ kind: 'directory', input: path.join(DIRS.inputs, 'pair'), outputDir })
  log(`two-file job ${jobId} submitted on the restarted backend`)
  const final = await waitHeadline(/Job (complete|failed|cancelled)\./, 20 * 60 * 1000, 'two-file job')
  await sleep(1500)
  await shot('pair-done')
  if (!check('a new job completes on the restarted backend', final === 'Job complete.', final)) {
    log('page says:', await cardText())
    return
  }
  const counts = await countsTable()
  log('counts table:', counts)
  const near = counts.rows.find(r => r[0].startsWith(RN.replace(/\.aris$/, '')))
  const far = counts.rows.find(r => r[0].startsWith(RO.replace(/\.aris$/, '')))
  check('two-file job: near-bank clip counts 2 / 0 / 2', near?.slice(1).join('/') === '2/0/2', JSON.stringify(near))
  check('two-file job: far-bank clip counts 1 / 0 / 1', far?.slice(1).join('/') === '1/0/1', JSON.stringify(far))
  check('two-file job: total is 3 / 0 / 3', counts.total?.slice(1).join('/') === '3/0/3', JSON.stringify(counts.total))
  const text = await cardText()
  check('two-file job: page reports 2 successful files', /2\s*\n?\s*successful/.test(text), text.match(/\d+\s*\n?\s*successful/)?.[0] ?? '')
  const job = (await api(`/jobs/${jobId}`)).body
  check('two-file job: results went to the folder typed into the form', job.output_dir?.toLowerCase() === outputDir.toLowerCase(), job.output_dir)
  log('files in the results folder:', listTree(outputDir))
}

async function scenarioQueuedCancel() {
  const single = path.join(DIRS.inputs, 'single', RN)
  const first = await submit({ kind: 'directory', input: path.join(DIRS.inputs, 'batch'), outputDir: path.join(DIRS.out, 'q1') })
  const second = await submit({ kind: 'file', input: single, outputDir: path.join(DIRS.out, 'q2') })
  const secondHeadline = await headline()
  const third = await submit({ kind: 'file', input: single, outputDir: path.join(DIRS.out, 'q3') })
  log('queue:', { first, second, third })
  const statuses = async () => Object.fromEntries(await Promise.all([first, second, third].map(async id => [id.slice(0, 8), (await api(`/jobs/${id}`)).body.status])))
  log('statuses after submitting:', await statuses())

  // Cancel the middle one from its own page while it waits.
  await page.goto(`${new URL(page.url()).origin}/?job=${second}`)
  await waitHeadline(/Waiting to start|Running inference|Job /, 30000, 'second job')
  await shot('queued-job')
  const waiting = await headline()
  check('second job waits while the first runs', /Waiting to start/.test(waiting) || /Waiting to start/.test(secondHeadline ?? ''), `${secondHeadline} / ${waiting}`)
  await page.getByRole('button', { name: 'Cancel job' }).click()
  await waitHeadline(/Job cancelled\./, 60000, 'second job after Cancel')
  check('queued job can be cancelled from its page', (await api(`/jobs/${second}`)).body.status === 'cancelled')
  log('statuses after cancelling the second:', await statuses())

  // The third must still get its turn once the first finishes.
  await page.goto(`${new URL(page.url()).origin}/?job=${third}`)
  const final = await waitHeadline(/Job (complete|failed|cancelled)\./, 25 * 60 * 1000, 'third job')
  await sleep(1000)
  await shot('third-job-done')
  log('final statuses:', await statuses())
  check('job queued behind a cancelled one still runs and completes', final === 'Job complete.', final)
  if (final === 'Job complete.') {
    const counts = await countsTable()
    check('third job counts 2 / 0 / 2', counts.total?.slice(1).join('/') === '2/0/2', JSON.stringify(counts.total))
  }
  const firstJob = (await api(`/jobs/${first}`)).body
  check('first job in the queue completed all six files', firstJob.status === 'completed' && firstJob.summary?.files_complete === 6, `${firstJob.status}, ${firstJob.summary?.files_complete} of ${firstJob.summary?.files_total}`)
  check('cancelled job wrote nothing', listTree(path.join(DIRS.out, 'q2')).length === 0, listTree(path.join(DIRS.out, 'q2')).join(', '))
}

async function scenarioQuit() {
  if (!app) return
  const pids = backendProcs().map(p => p.ProcessId)
  await app.close().catch(err => log('close:', err.message))
  app = null
  page = null
  let left = []
  for (let i = 0; i < 40; i++) {
    left = backendProcs()
    if (left.length === 0) break
    await sleep(500)
  }
  check('closing the app stops its backend', left.length === 0, `was ${pids.join(',')}, left ${left.map(p => p.ProcessId).join(',') || 'none'}`)
}

// Starts the app with nothing attached and waits for it to quit by itself.
function runUntilExit(userData, extraEnv, timeout) {
  return new Promise(resolve => {
    const started = Date.now()
    const child = spawn(ELECTRON_EXE, ['-r', STUB, ELECTRON_DIR, `--user-data-dir=${userData}`], {
      cwd: ELECTRON_DIR,
      env: { ...process.env, FISHEYE_UI_UPLOAD_DIR: DIRS.uploads, FISHEYE_TEST_EVENTS: EVENTS, FISHEYE_TEST_DOWNLOAD_DIR: DIRS.downloads, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const output = fs.createWriteStream(path.join(RUN, 'electron-output.log'), { flags: 'a' })
    child.stdout.pipe(output, { end: false })
    child.stderr.pipe(output, { end: false })
    const timer = setTimeout(() => {
      log(`app ${child.pid} still running after ${timeout} ms; stopping it`)
      child.kill()
    }, timeout)
    child.on('exit', code => {
      clearTimeout(timer)
      resolve({ code, seconds: Math.round((Date.now() - started) / 1000), timedOut: Date.now() - started >= timeout })
    })
  })
}

async function scenarioStartupFailures() {
  // 1. The backend program is not there.
  const hidden = `${BACKEND_EXE}.hidden-by-test`
  let from = readEvents().length
  fs.renameSync(BACKEND_EXE, hidden)
  let run
  try {
    run = await runUntilExit(path.join(RUN, 'userdata-missing-backend'), {}, 90000)
  } finally {
    fs.renameSync(hidden, BACKEND_EXE)
  }
  let events = readEvents().slice(from)
  let dialog = events.find(e => e.kind === 'messageBox')
  log('missing backend:', run, dialog ?? 'no dialog')
  check('missing backend: a start-up failure dialog is shown', dialog?.title === 'FishEye failed to start', dialog ? `${dialog.message}` : 'no dialog')
  check('missing backend: the app then quits by itself', !run.timedOut && events.some(e => e.kind === 'willQuit'), `exit ${run.code} after ${run.seconds} s`)
  if (dialog) log(`dialog detail:\n${dialog.detail}`)

  // 2. The backend is stopped while it is still starting.
  from = readEvents().length
  let pending = runUntilExit(path.join(RUN, 'userdata-backend-killed'), {}, 150000)
  let stopped = null
  for (let i = 0; i < 60 && !stopped; i++) {
    const procs = backendProcs()
    if (procs.length) {
      stopped = procs[0].ProcessId
      process.kill(stopped)
    } else {
      await sleep(100)
    }
  }
  run = await pending
  killOwnBackends('after the stopped-while-starting run')
  events = readEvents().slice(from)
  dialog = events.find(e => e.kind === 'messageBox')
  log(`backend ${stopped} stopped while starting:`, run, dialog ?? 'no dialog')
  check('backend stopped while starting: reported at once as an exit during start-up', dialog?.title === 'FishEye failed to start' && /stopped while it was starting up/.test(dialog.message) && run.seconds < 60, dialog ? `${dialog.message} after ${run.seconds} s` : 'no dialog')
  check('backend stopped while starting: the app then quits by itself', !run.timedOut && events.some(e => e.kind === 'willQuit'), `exit ${run.code} after ${run.seconds} s`)
  if (dialog) log(`dialog detail:\n${dialog.detail}`)

  // 3. The backend hits an error of its own while starting. The entry
  // script (packaging/pyinstaller/entrypoint.py) has to print it and exit:
  // left uncaught, a windowed PyInstaller program shows its own error box
  // and stays alive, and the app waits out its two-minute start-up limit.
  from = readEvents().length
  const userData = path.join(RUN, 'userdata-backend-error')
  run = await runUntilExit(userData, { FISHEYE_UI_MAX_CONCURRENT_JOBS: 'not-a-number' }, 200000)
  killOwnBackends('after the start-up error run')
  events = readEvents().slice(from)
  dialog = events.find(e => e.kind === 'messageBox')
  log('backend with a start-up error:', run, dialog ?? 'no dialog')
  check('backend start-up error: reported promptly as an exit during start-up', dialog?.title === 'FishEye failed to start' && /stopped while it was starting up/.test(dialog.message) && run.seconds < 60, dialog ? `${dialog.message} after ${run.seconds} s` : 'no dialog')
  if (dialog) {
    log(`dialog detail:\n${dialog.detail}`)
    check('backend start-up error: the dialog includes the backend\'s own error', /ValueError|invalid literal/.test(dialog.detail ?? ''), (dialog.detail ?? '').split('\n').filter(l => /Error/.test(l)).join(' | '))
  }
  const logFile = path.join(userData, 'logs', 'backend.log')
  if (fs.existsSync(logFile)) {
    const text = fs.readFileSync(logFile, 'utf8')
    log(`backend.log of that run ends:\n${text.split('\n').slice(-6).join('\n')}`)
    check('backend start-up error: backend.log keeps the traceback', /Traceback \(most recent call last\)/.test(text) && /ValueError: invalid literal/.test(text))
  } else {
    check('backend start-up error: backend.log exists', false, logFile)
  }
  check('backend start-up error: the app then quits by itself', !run.timedOut && events.some(e => e.kind === 'willQuit'), `exit ${run.code} after ${run.seconds} s`)
}

// ---------------------------------------------------------------------------

const SCENARIOS = [
  ['startup', scenarioStartup],
  ['form-errors', scenarioFormErrors],
  ['single-job', scenarioSingleJob],
  ['downloads', scenarioDownloads],
  ['reload', scenarioReload],
  ['missing-and-changed', scenarioMissingAndChanged],
  ['crash-idle', scenarioCrashIdle],
  ['crash-running', scenarioCrashRunning],
  ['job-after-restart', scenarioAfterRestartJob],
  ['queued-cancel', scenarioQueuedCancel],
  ['quit', scenarioQuit],
  ['startup-failures', scenarioStartupFailures],
]

function usage(problem) {
  console.error(problem)
  console.error('See electron/testing/desktop/README.md.')
  process.exit(2)
}

async function main() {
  if (process.platform !== 'win32') usage('The desktop test runs on Windows only for now.')
  if (!CLIPS) usage('Set FISHEYE_DESKTOP_TEST_CLIPS to the folder holding the two sample clips.')
  for (const clip of [RN, RO]) {
    if (!fs.existsSync(path.join(CLIPS, clip))) usage(`Sample clip not found: ${path.join(CLIPS, clip)}`)
  }
  if (!fs.existsSync(BACKEND_EXE)) usage(`Backend not built: ${BACKEND_EXE}`)
  try {
    // Resolves to the path of the Electron program installed for this app.
    ELECTRON_EXE = require('electron')
    electron = require('playwright-core')._electron
  } catch (err) {
    usage(`Run "npm ci" in ${ELECTRON_DIR} first (${err.message.split('\n')[0]}).`)
  }

  for (const dir of Object.values(DIRS)) fs.mkdirSync(dir, { recursive: true })
  log(`run folder: ${RUN}`)
  log(`backend build: ${fs.statSync(BACKEND_EXE).mtime.toISOString()}`)
  try {
    log(`repo commit: ${execFileSync('git', ['-C', REPO, 'log', '-1', '--format=%h %s'], { encoding: 'utf8' }).trim()}`)
    const changed = execFileSync('git', ['-C', REPO, 'status', '--short', '--untracked-files=no'], { encoding: 'utf8' }).trim()
    if (changed) log(`uncommitted changes:\n${changed}`)
  } catch {
    log('repo commit: unknown (git not available)')
  }

  copyClip(RN, 'single', RN)
  copyClip(RN, 'dup', 'a', 'same-name.aris')
  copyClip(RN, 'dup', 'b', 'same-name.aris')
  copyClip(RN, 'pair', RN)
  copyClip(RO, 'pair', RO)
  for (let i = 1; i <= 6; i++) copyClip(i % 2 ? RN : RO, 'batch', `clip-${i}-${i % 2 ? 'near' : 'far'}.aris`)

  const run = wanted.length ? SCENARIOS.filter(([name]) => wanted.includes(name)) : SCENARIOS
  for (const [name, scenario] of run) {
    log(`=== ${name}`)
    try {
      await scenario()
    } catch (err) {
      check(`${name}: ran to the end`, false, err.message.split('\n')[0])
      log(err.stack)
      if (page) await shot(`error-${name}`)
    }
  }
}

if (wanted.includes('--list')) {
  console.log(SCENARIOS.map(([name]) => name).join('\n'))
  process.exit(0)
}
const unknown = wanted.filter(name => !SCENARIOS.some(([known]) => known === name))
if (unknown.length) usage(`Unknown scenario: ${unknown.join(', ')}. Use --list to see the names.`)

main()
  .catch(err => {
    check('driver', false, err.message)
    log(err.stack)
  })
  .finally(async () => {
    if (app) await app.close().catch(() => {})
    await sleep(2000)
    killOwnBackends('end of run')
    if (!fs.existsSync(RUN)) process.exit(2)
    const passed = results.filter(r => r.ok === true).length
    const failed = results.filter(r => r.ok === false)
    fs.writeFileSync(path.join(RUN, 'report.json'), JSON.stringify({ run: RUN, passed, failed: failed.length, results }, null, 2))
    log(`=== ${passed} passed, ${failed.length} failed, ${results.filter(r => r.ok === null).length} notes`)
    for (const f of failed) log(`FAILED: ${f.name} - ${f.detail}`)
    log(`report: ${path.join(RUN, 'report.json')}`)
    process.exit(failed.length ? 1 : 0)
  })

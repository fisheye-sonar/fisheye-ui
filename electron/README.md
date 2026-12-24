# FishEye Electron shell

Wraps the FishEye UI web app (FastAPI backend + React frontend) in a native
desktop shell. The Electron main process spawns the backend as a child
process, waits for it to become healthy, then opens a window pointed at it.

## Prerequisites (both dev and build)

The frontend must be built and the backend must be bundled with PyInstaller
before Electron can run — `main.js` looks for a real binary, it doesn't run
the Python source directly. From the repo root:

```bash
cd frontend && npm run build && cd ..

poetry run pyinstaller packaging/pyinstaller/fisheye_ui.spec --noconfirm \
  --distpath packaging/pyinstaller/dist \
  --workpath packaging/pyinstaller/build
```

Re-run the frontend build after any frontend change, and re-run PyInstaller
after any backend/Python change. Both are gitignored build outputs.

## Dev mode

Runs Electron directly against the local PyInstaller output (no packaging
step). Fastest way to iterate.

```bash
cd electron
npm install        # first time only
npm start
```

## Tests

The parts of the shell that don't need Electron itself (for example the
GPU setup error messages in `gpuSetupErrors.js`, and the backend log and
start-up failure messages in `backendLog.js` and `backendErrors.js`) have
tests that run with Node's built-in test runner, no install needed:

```bash
cd electron
npm test
```

`main.js` is tested too, in `main.test.js`: each test runs the real file in
a process of its own, with Electron replaced by a stand-in and the backend
by a fake (both in `testing/`). It covers how the backend is started, and
what the user is told when it will not start or stops while in use.

A new module that `main.js` requires must also be added to `build.files` in
`package.json`, or the packaged app fails to start.

The desktop app as a whole (this shell, the PyInstaller backend and the built
page running together) has a test of its own in `testing/desktop/`. It runs
on Windows, needs the backend built and two sample clips, and is started by
hand:

```bash
cd electron
npm run test:desktop
```

See `testing/desktop/README.md`. Run it before a release, and after any
change to how the backend is packaged or started: `npm test` cannot see
problems that only appear in the packaged backend.

## Backend log

Everything the backend prints is saved to `logs/backend.log` in the app's
data folder (`~/Library/Application Support/FishEye` on macOS,
`%APPDATA%\FishEye` on Windows). Each start begins a new file and keeps the
previous four as `backend.1.log` (newest) to `backend.4.log`. If the backend
fails to start, or stops while the app is in use, the dialog quotes the last
lines of this log and offers to show the file.

For a crash during use, the dialog points to a copy at `logs/last-crash.log`.
Restarting leaves that copy in place until the next crash. If the copy
cannot be saved, the dialog still shows the last lines.

The crash dialog also offers **Restart FishEye**,
which starts a new backend and reloads the window on the page it was showing
(so a job being viewed comes back, marked as interrupted). This is the only
way the app reopens a job. Every other start loads the form, nothing records
which job was open, and no screen lists earlier jobs, so after **Quit**, a
normal quit or a computer restart an interrupted job's page cannot be
reached. Its saved record is still read by the backend, which is what the
hosted version shows when the job's link is opened again.

## Usage reporting URL

Official release builds need the telemetry receiver's Lambda function URL
(find it in the AWS console: Lambda → the telemetry function →
Configuration → Function URL; setup in `deploy/telemetry/README.md`).
`npm run build:mac` / `build:win` bake it into `telemetry-config.json`
inside the app. It's deliberately not in the repo, so other people's builds
never report to the FishEye team's receiver.

Keep it in a git-ignored `electron/.env.release`, which the build reads
automatically:

```bash
# electron/.env.release
export FISHEYE_TELEMETRY_URL=https://<function-url>/
```

The build prints `Usage reporting URL: ...` when it found one. Without one
it still succeeds, but prints a warning and that release has usage
reporting turned off entirely (no opt-in dialog).

- **Build without usage reporting** (e.g. a test build for someone outside
  the team): `FISHEYE_TELEMETRY_URL= npm run build:mac`. An explicitly set
  variable, even an empty one, overrides `.env.release`.
- **Try usage reporting in dev:** `FISHEYE_TELEMETRY_URL=https://<function-url>/ npm start`,
  or set `FISHEYE_UI_TELEMETRY_URL` when running the backend directly with
  `poetry run fisheye-ui`. Real reports from your test jobs then reach the
  bucket.

## Building the final app (macOS)

Produces a signed-nothing, double-clickable
`.app`, plus a `.dmg` and `.zip` for distribution, in `electron/release/`.

```bash
cd electron
npm run build:mac
```

Output:
- `release/mac-arm64/FishEye.app` — run directly, e.g. to smoke-test:
  `release/mac-arm64/FishEye.app/Contents/MacOS/FishEye`
- `release/FishEye-<version>-arm64.dmg` — user build
- `release/FishEye-<version>-arm64-mac.zip`

The build embeds the PyInstaller backend as an `extraResource` (see the
`build.extraResources` field in `package.json`), landing at
`FishEye.app/Contents/Resources/backend/`. `main.js`'s `backendPath()`
already branches on `app.isPackaged` to find it there instead of the dev-mode
relative path — no changes needed between dev and packaged runs.

Currently unsigned: macOS Gatekeeper will show an "unidentified developer" or a corruption
warning on first launch (right-click → Open bypasses it). Code
signing/notarization is a later step (needs a paid Apple Developer
certificate). If that doesn't work, open the terminal and run: `xattr -cr /path/to/FishEye.app `

## Building the final app (Windows)

**Use Python 3.10 for Windows packaging.** The installer built with
Python 3.10.11 passed both Kenai recording tests. With Python 3.12,
PyInstaller omitted a compiled helper module required by `tomli`.
The packaged backend failed to import `fisheye.runner`, leaving jobs
pending without displaying an error.

The Windows PyInstaller build includes CUDA-enabled torch (GPU support),
which alone is ~4.4GB — well over the ~2GB payload limit of the NSIS
compiler electron-builder bundles (`makensis`; it fails with `Internal
compiler error #12345: error mmapping file ... is out of range` on
anything bigger). `split_gpu_runtime.py` pulls the CUDA/cuDNN libraries out
into separate zip parts before electron-builder ever runs, so the installer
itself stays small; `gpuSetup.js` downloads those archives (or loads them
from local files, for machines with no internet access) the first time the
packaged app launches. It's multiple parts, not one, because GitHub itself
rejects release assets over 2GB and the whole runtime zipped together is
~3.1GB.

```bash
cd frontend && npm run build && cd ..

poetry run pyinstaller packaging/pyinstaller/fisheye_ui.spec --noconfirm \
  --distpath packaging/pyinstaller/dist \
  --workpath packaging/pyinstaller/build

poetry run python packaging/pyinstaller/split_gpu_runtime.py

cd electron
npm run build:win
```

Output:
- `release/FishEye-<version>-win-setup.exe` — the installer, under ~1GB.
- `packaging/pyinstaller/dist/FishEye-<version>-gpu-runtime-win.part1-of-N.zip`
  (however many parts `split_gpu_runtime.py` printed) — the CUDA runtime,
  ~3.1GB combined, produced by the split step above.

**All of these files need to be uploaded as assets on the GitHub release**
(the installer downloads each part by exact filename match against the
release tag — see `gpuSetup.js`). Re-run `split_gpu_runtime.py` for every
release that touches the PyInstaller build, even if torch's version hasn't
changed, so the embedded checksums always match what's attached to that
tag.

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

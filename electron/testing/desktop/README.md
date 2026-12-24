# Desktop test

`run.js` starts the real desktop app and uses it the way a person would: it clicks through the page, runs jobs on real sonar clips, downloads results, stops the backend to see the crash dialogs, and reads what the window shows. The unit tests replace Electron and the backend with stand-ins. This test replaces neither, so it catches problems that only appear when the packaged backend, the shell and the page run together.

It runs on Windows only for now. It was written against the Windows GPU build, where the packaged backend behaves differently from a development run.

## What it needs

1. **The page, built.** In `frontend/`: `npm ci`, then `npm run build`.
2. **The backend, built with PyInstaller** from the same checkout, so it includes that page. From the repository root, with the project's Python environment active:

   ```bat
   python -m PyInstaller packaging\pyinstaller\fisheye_ui.spec --noconfirm --distpath packaging\pyinstaller\dist --workpath packaging\pyinstaller\build
   ```

   This takes 8 to 13 minutes. Rebuild after any change to Python code or to the page.
3. **The shell's dependencies.** In `electron/`: `npm ci`. If `node_modules\electron\dist\electron.exe` is missing afterwards, run `node node_modules\electron\install.js`.
4. **The two sample clips.** They are short ARIS recordings from the Kenai River with known fish crossings, and they are not in the repository. Put both in one folder and name it in `FISHEYE_DESKTOP_TEST_CLIPS`:

   - `2018-06-10-JD161_RightNear_Stratum1_Set1_RN_2018-06-10_020003_03787_03887.aris` (2 fish upstream)
   - `2018-06-03-JD154_RightFar_Stratum3_Set1_RO_2018-06-03_202000_00734_00854.aris` (1 fish upstream)

5. **An internet connection for the first job**, which downloads the model weights.

## Running it

```bat
cd electron
set FISHEYE_DESKTOP_TEST_CLIPS=C:\path\to\clips
npm run test:desktop
```

A full run takes about four minutes on a machine with an NVIDIA GPU. It exits with 0 when every check passes and 1 when any fails.

To run chosen scenarios, name them after `--`:

```bat
npm run test:desktop -- startup form-errors quit
npm run test:desktop -- --list
```

Most scenarios need `startup` first. `downloads`, `reload`, `missing-and-changed` and `crash-idle` also need `single-job`. `startup-failures` starts the app by itself.

| Setting | Default | Meaning |
|---|---|---|
| `FISHEYE_DESKTOP_TEST_CLIPS` | none, required | Folder holding the two sample clips |
| `FISHEYE_DESKTOP_TEST_RUNS` | `fisheye-desktop-test` in the temporary folder | Where each run's folder is created |
| `FISHEYE_DESKTOP_TEST_DEVICE` | `cuda` | The device the form should select on this machine (`cuda` or `cpu`) |

## What it checks

| Scenario | What it does |
|---|---|
| `startup` | The window opens on the local backend, the form selects the expected device, and the app's data stays in the run folder |
| `form-errors` | Two recordings with the same name, and a custom weights file that does not exist, are refused on the form |
| `single-job` | One clip is processed with all four exports; the counts and the files on disk are checked |
| `downloads` | One file and "Download all" are saved and compared with the results folder |
| `reload` | A finished job shows the same counts and downloads after a reload |
| `missing-and-changed` | Downloading a file that has been removed shows a message and saves nothing. A file removed or edited after the job is no longer offered, and the page says a file changed |
| `crash-idle` | The backend is stopped on a finished job's page: crash dialog, restart, same job, `last-crash.log` |
| `crash-running` | The backend is stopped while a six-clip job runs, once saved progress is on disk: the job comes back as interrupted with that progress and the files it had written |
| `job-after-restart` | A two-clip job completes on the restarted backend with the known counts |
| `queued-cancel` | Three jobs are queued and the middle one cancelled; the third must still run |
| `quit` | Closing the app stops its backend |
| `startup-failures` | A missing backend, a backend stopped while starting, and a backend that hits an error while starting are each reported promptly |

One note is recorded in the report without being checked: how many times saving the job's record failed while the interrupted job ran, read from `backend.1.log`. A few are harmless, because a failed save is tried again. Many would mean another program keeps the record file open.

## What a run leaves behind

Each run creates `desktop-<time>` in the runs folder:

| Path | Contents |
|---|---|
| `report.json` | Every check with pass, fail or note |
| `driver.log` | The same, with the values each check saw |
| `shots\` | Screenshots of the window at each step |
| `events.jsonl` | Each native dialog and download the app opened |
| `electron-output.log` | What the app and its backend printed |
| `userdata\` | The app's data folder for the run, including `logs\backend.log` and `logs\last-crash.log` |
| `state\` | Job records for the run |
| `inputs\`, `out\` | Copies of the sample clips, and the results |
| `downloads\` | Files saved by the Download links |

Nothing is written beside the original clips, and the installed FishEye's data and job history are not touched.

## How it differs from a person using the app

- It runs the app from source (`electron.exe` with this folder's `main.js`), not from the installer. The installer and the first-run GPU download window are not covered.
- Nobody is there to answer a native dialog. `recordDialogs.js` is loaded before `main.js` and replaces the file pickers, the message boxes and "save as" with versions that record what was asked and answer with the default button. Nothing else in the app is changed.
- The app is started with three Chromium switches that stop it pausing a window it believes is covered. Without them, a session with no real screen (for example over SSH) sometimes stops painting the window, and clicks time out.

## When a check fails

Read `driver.log` from the failing line upwards, then the screenshot taken at that step. If `startup-failures` reports "did not finish starting within 2 minutes" for a backend error, the backend is no longer exiting when it fails: see the comment in `packaging/pyinstaller/entrypoint.py`.

The test only stops backends that were started from this checkout's build, matched on the full path of the program.

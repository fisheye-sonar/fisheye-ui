# FishEye Output Files

After processing is complete, FishEye creates files containing your results,
saved to your output folder. You can choose which file types to generate under
**Export options** on the run screen: Summary CSV, Detailed CSV, and ARISFish
Count File are selected by default; MOT is optional.

For an explanation of the upstream/downstream counts themselves, see
[Understanding Your Results](01-understanding-results.md).

## Summary CSV

One CSV file with one row per ARIS or DIDSON file, showing its upstream,
downstream, and net fish counts. Open it in Excel or Google Sheets.

The summary lists **every finished recording in the results folder**, not only
those the job has just processed. If you process a folder a few recordings at a
time, the newest summary covers them all. Each row also says which job counted
the recording (`job_id`, `job_started_at`), when (`processed_at`), which files
were written for it (`exports`), and the model, upstream direction and distance
offset used. There are no total rows, so a column can be summed directly.

A recording counted by an earlier version of FishEye, whose counts cannot be
recovered, has empty counts and a `note` saying so.

Earlier summaries are left in place. Each one shows the folder as it was when
its job ended.

## Detailed CSV (per file)

One CSV file per ARIS or DIDSON file, with one row per fish FishEye detected
including its distance, direction, and other measurements. Use this if you need
to look at individual detections rather than just totals.

## ARISFish Count File

A text file compatible with Sound Metrics' ARISFish software, containing each
detected fish's distance, direction, and other measurements. This is the
**only** export format that can be opened in ARISFish to review and edit fish
markers.

## Multi-Object Tracking (MOT) File

Contains FishEye's fish tracks in the standard MOT format used by computer
vision research and evaluation tools. Most users won't need this. It's intended
for technical/research use.

Frames and track IDs in this file count from 1, as the MOT format does. Ticking
MOT does not change any other file. In earlier versions it did: with MOT ticked,
the frame numbers and track IDs in the other exports, such as the frame in the
Fish Count File, were one higher than without it. Fish counts were not affected.

## Other files FishEye keeps in the results folder

- **`fisheye_processed_files.csv`** records every attempt at every recording:
  whether it finished, its counts, and when. FishEye reads it to decide which
  recordings are already finished, so leave it in the folder. You can open it,
  but close it before starting a job: while it is open in Excel, FishEye
  cannot add to it, and keeps the new rows in
  `fisheye_processed_files.pending.csv` until it can.
- **`fisheye_predictions`** holds one file per recording with the marks FishEye
  predicted, written whenever an ARISFish Count File or an Echotastic file is.
  It is kept so that a file you have corrected can later be compared with what
  FishEye first predicted. FishEye never changes these files.
- **`replaced_` folders** hold results that an **Overwrite** replaced. They are
  safe to delete once you no longer need the old results.
- **`<job id>_params.json`** records the settings a job was run with.

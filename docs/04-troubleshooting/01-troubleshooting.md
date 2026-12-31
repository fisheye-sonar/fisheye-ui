# Troubleshooting

## FishEye won't open on macOS

This is almost always the Gatekeeper warning covered in
[Installing FishEye on macOS](../01-installation/02-macos-installation.md).
MacOS blocks the app because it isn't notarized yet, not because anything is
actually wrong with it. Follow the steps there (running
`/usr/bin/xattr -cr "/Applications/FishEye.app"` in Terminal) to fix it.

## FishEye failed to start

If FishEye shows a "FishEye failed to start" dialog (on macOS or Windows), its
processing engine didn't start correctly. The dialog says what went wrong and
what to try, and quotes the last lines the engine printed. Follow its advice
first; if it has none, try opening FishEye again, then restarting your computer.

If it keeps happening, [report a bug](../05-support/01-reporting-a-bug.md) and
include the message from the dialog.

If the dialog has a **Show the log file** button, click it and attach that file
(`backend.log`) to your report as well. The button is missing when FishEye
could not save a log; the message in the dialog is then all there is, so copy
it in full or take a screenshot.

The log can contain the names of your folders and sonar files, and your
computer's user name as part of those paths. Bug reports on GitHub are public,
so read through the log first and remove anything you would rather not share.

## Windows says the installer isn't trusted

This is Windows SmartScreen, and it's expected for now since the installer isn't
signed yet — see
[Installing FishEye on Windows](../01-installation/03-windows-installation.md)
for the "Keep" / "Keep anyway" steps to get past it.

## GPU acceleration isn't available

FishEye automatically detects the best available option on your computer and
picks it for you. You don't need to configure anything. If GPU acceleration
shows as unavailable in the device dropdown, it usually means:

- **Your computer doesn't have a supported GPU.** FishEye will fall back to CPU
  processing automatically. This still works, just slower.
- **(Windows only) The additional files haven't been installed yet.** The
  first time you launch FishEye on Windows (and again after each update),
  you'll be asked to download extra files FishEye needs to run (see step 5
  of [Installing FishEye on Windows](../01-installation/03-windows-installation.md)).
  If that download is closed before finishing or fails, FishEye won't run.
  Reopen it to be prompted again and complete the download.

## FishEye is running slowly

A few things affect processing speed:

- **Running on CPU instead of GPU.** If GPU acceleration isn't available on your
  computer (see above), FishEye still works, but processing takes longer.
- **Frames per batch is set low on CPU.** When running on CPU, FishEye defaults
  to processing one frame at a time ("Frames per batch" under Advanced options →
  Platform configuration), which is safe but slow. Try raising the batch size
  to 4 or 8 as a starting point and see if processing speeds up. Higher values
  use more memory, so if FishEye slows down, freezes, or crashes instead of
  speeding up, lower it back down.
- **Large files or large batches.** Bigger sonar files and folders with many
  files simply take more time to process.
- **Other demanding apps running at the same time.** Try closing other heavy
  applications while FishEye is processing.
- **Multithreading settings.** Under Advanced options, check that "Use
  multithreading" is turned on and a reasonable number of workers is selected.
  This lets FishEye use more of your computer's processing power at once.

## My file isn't recognized

FishEye only processes ARIS (`.aris`) and DIDSON (`.ddf`) sonar files. Any other
file type can't be selected in the file picker. If you're selecting a folder,
make sure it contains `.aris` or `.ddf` files with lowercase extensions.
FishEye reports when it finds no supported recordings.

## Two recordings would share a result name

FishEye uses each recording's filename to count fish, even in different
subfolders. Per-recording exports also drop the extension, so `clip.aris`
and `clip.ddf` can both produce `FCe_clip_ID_.txt`. Rename one recording
or run separate jobs with different results folders. For mixed extensions,
selecting only the summary CSV also avoids the export conflict.

FishEye makes this check within one job. It does not check against what an
earlier job left in the results folder. If `clip.aris` already has results in
a folder and a later job processes `clip.ddf` into the same folder, FishEye
takes the second recording for the first:

- It reports `clip.ddf` as already having results, and **Process remaining
  files** skips it.
- **Overwrite** moves the FC, MOT and XML files of `clip.aris` to the
  `replaced_` folder and writes those of `clip.ddf` in their place.

So give two recordings that share a name different results folders, in
separate jobs too.

## Processing failed

If a job fails, FishEye shows an error message on the progress screen explaining
what happened. Common causes include:

- **Low disk space** in your output folder's drive.
- **No files to process** — the input file or folder didn't contain any new
  `.aris`/`.ddf` files to run (for example, if everything in it already has
  results — see "FishEye found existing results" below).
- **FishEye stopped working** — if the processing engine stops mid-job,
  the page may show **Connection lost** and “Live updates stopped.”
  In the crash dialog, **Show the log file** opens the folder containing
  `last-crash.log` if FishEye could save it. Restarting preserves this file
  until the next crash. Choose **Restart FishEye**. FishEye reopens the page
  it was showing. If that was the job's page, it shows the job as
  interrupted, with its last saved progress and the output files it had
  written, which you can download from there. If you had gone back to the
  new job form, the form reopens and the job's page cannot be reached.
  FishEye periodically saves a job's progress, so the results folder may
  contain more recent files than the page lists. Run the job again and choose
  **Process remaining files** to carry on from where it stopped (see
  "Carrying on after a job stopped" below). The summary CSV may be missing
  because FishEye writes it at the end. If you choose
  **Quit** instead, that page cannot be reopened later. The output files stay
  in the results folder.
- **Connection lost** without a crash dialog — the job may still be running.
  Choose **Reload job** to check its status before starting another run.
- **FishEye was closed, or your computer restarted,** while a job was
  running. The job stops. FishEye opens on a new job the next time you start
  it, and the stopped job's page cannot be reopened. The output files written
  for the recordings it had finished are still in the results folder. To
  carry on, start the job again with the same input and results folder and
  choose **Process remaining files** (see "Carrying on after a job stopped"
  below). The summary CSV may be missing because FishEye writes it at the
  end.
- **No internet on first use of a model.** The first time you use a
  particular model, FishEye downloads it in the background. If there's no
  internet connection, that download fails and the job can't run. See
  ["No internet on this machine?"](../02-getting-started/02-choosing-a-model.md#no-internet-on-this-machine)
  to set the model up manually ahead of time.

Click **Show log** on the progress screen for more detail, and include it when
[reporting a bug](../05-support/01-reporting-a-bug.md) if the message doesn't
explain what went wrong.

Note this is different from individual files failing partway through a larger
batch — those are counted as "not successful" in the progress screen's file
counts, while the rest of the batch continues normally.

## FishEye found existing results

If some of the recordings you chose are already finished in the results folder,
FishEye asks what to do when you press **Run inference**:

- **Process remaining files** processes only the recordings that are not
  finished and adds them to the same folder. Recordings that are already finished are left
  exactly as they are. This is how to carry on with a job that stopped early,
  or to add new recordings to a folder you have used before. It is not offered
  when every recording is already finished.
- **Save to a new folder** processes every recording again into a new subfolder
  named with the date and time. Nothing in the original folder is touched.
- **Overwrite** processes every recording again in the same folder. FishEye
  asks you to type `overwrite` to confirm. As each new result is written, the
  old one is moved to a subfolder named `replaced_` followed by the date and
  time. Nothing is deleted. Every earlier export of a recording is moved,
  including kinds you have not ticked this time, so the folder is left with
  only what the new job writes for it.

**Cancel** returns to the form with nothing changed.

The dialog is about the job as it was when you pressed **Run inference**.
The form behind it cannot be changed while the dialog is open. If the results
folder turns out to be a different one by the time you answer, FishEye asks
again instead of applying your answer to it.

### Carrying on after a job stopped

Start the job again with the same input and the same results folder, and
choose **Process remaining files**. Two cases need more care:

- **The stopped job was saving to a new folder.** Its results are in the
  dated subfolder that **Save to a new folder** made, not in the folder you
  first chose. Enter that subfolder as the results folder under Advanced
  options. Otherwise FishEye looks at the original folder and offers to
  start over.
- **The stopped job was an Overwrite.** The recordings it had not reached
  still have their earlier results, and still count as finished. **Process
  remaining files** will not redo them, and is not offered at all when every
  recording has a result. Choose **Overwrite** again. The recordings the
  stopped job had already replaced are processed once more.

Things to know:

- A recording is finished once FishEye has counted it and written every file
  you asked for. One whose earlier attempt failed, or was cut short, is
  processed again.
- The exception is a recording that already had a result when a later attempt
  to replace it failed, for example during an **Overwrite**. Its earlier
  result is still in the folder and still counts, so **Process remaining
  files** skips it. Choose **Overwrite** again to redo it.
- A finished recording stays finished if its result files are later moved or
  deleted. FishEye goes by its record of what it has counted, the file
  `fisheye_processed_files.csv` in the results folder, not by which result
  files are there. So **Process remaining files** still skips that recording,
  and a job that finds every recording finished processes nothing. To make
  the files again, choose **Overwrite** or **Save to a new folder**.
- FishEye knows a recording by its file name. A different recording with the
  same name as one already finished in the folder is taken for that one:
  **Process remaining files** skips it, and **Overwrite** replaces the other
  recording's results with its own. Give it a results folder of its own. This
  includes two recordings whose names differ only in `.aris` and `.ddf` (see
  "Two recordings would share a result name" above).
- If a result file is open in another program when FishEye comes to replace
  it, for example a Fish Count File open in ARISFish during an **Overwrite**,
  Windows will not let it be moved. FishEye tries the save again a few times
  without processing the recording again. If the file is still open, the
  recording is reported as not processed and the message names the file. Its
  earlier results are left exactly as they were. Close the file, then select
  that recording alone and choose **Overwrite**.
- FishEye never writes over a file it cannot tell is one of its own results. A
  MOT file is named after its recording alone, such as `clip1.txt`, so notes
  saved under that name stop FishEye saving that recording when MOT is ticked.
  The recording is reported as not processed and the message names the file.
  Move or rename the file, or choose a different results folder, and run
  **Process remaining files**.
- **Process remaining files** does not add new file types to finished
  recordings. If you tick an export they lack, only the remaining recordings
  get it. Use **Overwrite** or **Save to a new folder** to redo them.
- If a job would leave recordings in the folder that were counted with a
  different model, upstream direction or distance offset, FishEye says so
  before the job starts. In this dialog the warning is shown for **Process
  remaining files** and for **Overwrite**. If none of the recordings you
  selected is finished, there is no dialog, and the warning is on the form
  above **Run inference** instead. It is only a warning: you can still start
  the job. It covers every finished recording the job leaves unchanged, not
  only the ones you selected, because the folder's totals and summary add
  them all up. **Overwrite** counts the recordings you selected again, so
  only the others are compared. **Save to a new folder** mixes nothing, so it
  gives no warning. Keep these limits in mind.
  - Older versions saved counts without the job settings in the summary
    CSV. FishEye compares only the settings it knows. If none are known,
    you won't see a settings warning. Before combining counts, look for
    the earlier job's [`<job id>_params.json`](../03-results/02-output-files.md)
    in the results folder. If it's there, check `upstream_direction`
    against the direction you selected.
  - Models are compared by file name. Two different model files with the same
    name, such as two custom `best.pt` files, are not told apart.
  - The warning on the form is worked out when you choose the input and the
    results folder, and follows the settings as you change them. It does not
    see recordings that another job finishes in the folder after that.
- If the folder holds recordings from an earlier version of FishEye whose counts
  cannot be recovered, FishEye says how many. They are left out of the folder's
  totals.
- An Echotastic file that may hold an analyst's marks is never moved or
  replaced, whichever option you choose. FishEye says when it has kept one.

## FishEye could not read the results folder

If the results folder is there but cannot be opened, for example because its
drive has disconnected or you do not have permission, FishEye says so and does
not start the job. It does not treat the folder as empty, because it would then
process again every recording already finished there. Reconnect the drive or
choose a different results folder, and start the job again.

If this happens at the end of a job, the recordings the job finished are saved
and on record, but the summary CSV is not written, and the job page lists it as
a file that could not be saved. The Results page then shows only that job's
counts, with a note that the rest of the folder was not read.

## Another job is writing to this folder

Only one job at a time can write to a results folder. If another FishEye job,
on this computer or another, is using the folder, FishEye says so and does not
start. Wait for that job to finish, or choose a different results folder.

The exception is a second job started from the same FishEye window. FishEye
runs one job at a time, so the second job is accepted and waits in the queue
until the first has finished. What the dialog told you about finished and
remaining recordings was true when you pressed **Run inference**. A
**Process remaining files** job checks the folder again when it starts, and
skips anything the first job finished in the meantime.

While a job runs, the folder holds a file named `fisheye_in_use.lock`. If no
job is running and the message still appears, delete that file and try again.

## FishEye says an earlier job was interrupted while saving results

FishEye puts each recording's results in place as one step, and keeps a note
of that step in a file named `.fisheye_journal.json` until it is complete. If
a job was stopped in the middle, the next job finishes the step before it does
anything else. You do not need to do anything.

FishEye stops and shows a message only when it cannot finish the step safely.
There are two cases, and the message says which:

- **The record could not be written.** The recording's results are in place,
  but FishEye could not add it to `fisheye_processed_files.csv`. Close that
  file if it is open in another program, check that the folder can be written
  to, and start the job again. Do not delete `.fisheye_journal.json`: it holds
  the row that is waiting to be recorded.
- **The folder is not as the job left it.** A file the job was moving has been
  changed, moved or replaced since. FishEye moves nothing rather than guess.
  Nothing has been deleted: old results are in a `replaced_` subfolder and new
  ones may be in `.fisheye_staging`.

  Leave the folder exactly as it is, hidden files included.
  `.fisheye_journal.json` and `.fisheye_staging` may hold the only copy of a
  result, and FishEye clears `.fisheye_staging` as soon as the journal is
  gone. Choose a different results folder for new jobs, and
  [report it](../05-support/01-reporting-a-bug.md) with the message FishEye
  showed.

  The folder can be used again only once you have worked out which files are
  the current results and which counts go with them. Copy the whole folder
  first, hidden files included. Deleting `.fisheye_journal.json` is the last
  step, not the first.

## I don't know where my results were saved

Unless you entered a custom output folder under Advanced options, FishEye saves
results in the **same folder as your input file (or input folder)**. The
progress screen also shows the exact results folder path under **Show log**.

If you'd rather not hunt for the folder, you can also download a copy of any
result file directly from the app once processing finishes, using the
**Download** or **Download all** buttons on the results screen.

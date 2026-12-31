import ctypes
import json
import os
import queue as _queue
import sys
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Union

import structlog
from fisheye.common.system import generate_job_id
from omegaconf import DictConfig, OmegaConf

from fisheye_ui import __version__, telemetry_upload
from fisheye_ui.enums import JobStatus
from fisheye_ui.job_outputs import SETTINGS_TYPE, record_written_file
from fisheye_ui.output_paths import InputDiscovery, discover_inputs
from fisheye_ui.paths import JOBS_DIR, UPLOAD_DIR
from fisheye_ui.schemas import FileCount, FileTrackStats, TelemetryPayload
from fisheye_ui.validation import fisheye_project_root, resolve_custom_weights

logger = structlog.get_logger()

# Limits how many jobs run concurrently. Jobs beyond this remain queued
# (PENDING) until a slot is available. Defaults to 1 since a single shared
# GPU typically performs better with serialized execution. Override with
# FISHEYE_UI_MAX_CONCURRENT_JOBS.
MAX_CONCURRENT_JOBS = int(os.environ.get("FISHEYE_UI_MAX_CONCURRENT_JOBS", "1"))

# A running job's record is saved again as the job goes, so that a job
# interrupted by a crash comes back with its progress and the files it had
# written (see _ProgressQueue._save_if_due). Two limits on how often:
# no sooner than SAVE_INTERVAL_SECONDS after the last save began, and no
# sooner than SAVE_COST_FACTOR times as long as that save took. The second
# aims to keep saving near 5% of the job's time as the record grows or the
# disk slows. It is a target, not a limit: a save that is suddenly slow has
# cost its time before the gap can widen.
SAVE_INTERVAL_SECONDS = 5.0
SAVE_COST_FACTOR = 20

# The error_type of a job that was running when FishEye stopped (see
# _reload_from_disk). The page offers such a job's saved files.
INTERRUPTED = "Interrupted"

# Logged when a save during a run fails, and when saving works again. Kept
# for the backend log only: _ProgressQueue.put does not queue them, so they
# never reach a viewer. A job page told every few seconds that the record
# could not be saved would read as results being lost, when the save is
# simply tried again.
_SAVE_FAILED_EVENT = "job_checkpoint_failed"
_SAVE_RECOVERED_EVENT = "job_checkpoint_recovered"
_NOT_FOR_VIEWERS = frozenset({_SAVE_FAILED_EVENT, _SAVE_RECOVERED_EVENT})


def _now() -> float:
    """The clock that saves during a run go by. Tests replace it."""
    return time.monotonic()


# Log events (and, per event, the only fields) captured into
# Job.telemetry_events. Fields are whitelisted rather than the whole event
_TELEMETRY_FIELDS: Dict[str, tuple] = {
    "job_started": ("app_version", "detector_version"),
    "job_finished": ("duration_sec",),
    "processed_file_stats": (
        "file_index",
        "num_tracks",
        "num_counts",
        "avg_bbox_width_meters",
        "median_bbox_width_meters",
        "std_bbox_width_meters",
    ),
}


# The event fisheye logs after writing each kind of output file, by export
# type. Counted per job so a mixed outcome can say which outputs were saved.
_EXPORT_SAVED_EVENTS: Dict[str, str] = {
    "exported_summary_csv": "summary_csv",
    "exported_detailed_csv": "detailed_csv",
    "exported_fc_txt": "fc",
    "exported_mot_txt": "mot",
    "exported_echotastic_txt": "echotastic",
    "exported_xml": "xml",
}

# Files fisheye writes that are the job's own but are not one of the export
# options: the predictions file kept with a recording's FC or Echotastic
# file. Offered among the job's downloads, but not counted as an export.
_OTHER_WRITTEN_EVENTS: Dict[str, str] = {
    "exported_predictions": "predictions",
}


def _raise_in_thread(tid: int, exc_type: type) -> None:
    """Inject an exception into a running thread at its next Python bytecode."""
    res = ctypes.pythonapi.PyThreadState_SetAsyncExc(
        ctypes.c_ulong(tid), ctypes.py_object(exc_type)
    )
    if res > 1:
        # Rolled back if something went wrong
        ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_ulong(tid), None)


def _describe_engine_load_error(exc: BaseException) -> str:
    """User-facing message for a failure to import the processing engine.

    The worker imports fisheye lazily (it pulls in torch), so a broken
    install only shows up when the first job starts. Names the missing
    module when there is one, since that is usually what identifies a
    packaging fault, and always keeps the original exception text.
    """
    detail = f"{type(exc).__name__}: {exc}"
    missing = getattr(exc, "name", None) if isinstance(exc, ImportError) else None
    if isinstance(exc, ModuleNotFoundError) and missing:
        cause = f"The module '{missing}' is missing from this installation."
    elif missing:
        cause = f"The module '{missing}' could not be loaded."
    else:
        cause = "One of its components could not be loaded."
    return (
        "FishEye's processing engine could not be loaded, so this job did "
        f"not start. {cause} Reinstalling FishEye may fix this; if it does "
        f"not, please report this message. Details: {detail}"
    )


def _base_name(path: Any) -> Optional[str]:
    """Last segment of a path from a pipeline event, for either separator."""
    if path is None:
        return None
    name = str(path).replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]
    return name or None


# What a job says after the process running it went away (a crash, the app
# being closed, the computer restarting) and FishEye was started again.
_PER_FILE_OUTPUTS_REMAIN = (
    "Outputs that had already been written for finished files are still "
    "in the results folder."
)


def explain_interrupted_job(export_options: Any) -> str:
    """Message for a job that was running when FishEye stopped.

    What is left on disk depends on what the job was asked to save. The
    per-file outputs are written as each file finishes; the summary CSV is
    written once, after the last file. Neither is certain either way (the
    process can stop just before or just after a write), so this says what
    may be there, and nothing about a summary the job was not asked for.
    """
    try:
        options = {str(getattr(o, "value", o)) for o in export_options or []}
    except TypeError:
        options = set()
    wants_summary = "summary_csv" in options
    wants_per_file = bool(options - {"summary_csv", "none"})

    if wants_per_file and wants_summary:
        saved = (
            f"{_PER_FILE_OUTPUTS_REMAIN} The summary CSV is written at the "
            "end of a job, so it may be missing."
        )
    elif wants_per_file:
        saved = _PER_FILE_OUTPUTS_REMAIN
    elif wants_summary:
        saved = (
            "The summary CSV is written at the end of a job, so it may not "
            "have been saved. Check the results folder."
        )
    else:
        # A record with no usable export settings.
        saved = (
            f"{_PER_FILE_OUTPUTS_REMAIN} A summary CSV, if one was selected, "
            "is written at the end of a job, so it may be missing."
        )
    return (
        "This job was interrupted because FishEye stopped while it was "
        f"running. {saved} Start the job again to finish it."
    )


_INTERRUPTED_WHILE_QUEUED = (
    "This job never started because FishEye stopped while it was waiting "
    "its turn. Start it again."
)


# How fisheye's loader words the error for a file it cannot open:
# "Could not load <path>" (fisheye/dataloaders/aris.py).
_COULD_NOT_LOAD = "Could not load "


class _ProgressQueue(_queue.Queue):
    """A job's progress queue that also records what the job manager needs
    from the event stream: whitelisted telemetry events, why each failed
    file failed, and a running summary of the job (see summary()).

    Captured here rather than in a structlog processor because run_job()
    calls fisheye's setup_logging(), which replaces the whole processor
    chain (including fisheye_ui.logging's router). fisheye's own
    _route_to_progress_queue survives that and puts every event onto this
    queue, so this is the one hook that sees every event for the job.
    """

    def __init__(
        self,
        telemetry_events: List[Dict],
        file_failures: Optional[List[Dict]] = None,
        export_failures: Optional[List[Dict]] = None,
        exports_saved: Optional[Dict[str, int]] = None,
        output_files: Optional[List[Dict]] = None,
        save: Optional[Callable[[], bool]] = None,
    ) -> None:
        super().__init__()
        # Saving the job's record while it runs: see _save_if_due. `save`
        # writes the record and says whether it managed to.
        self._save = save
        # Something has happened that the saved record does not have yet.
        self._unsaved = False
        self._next_save_at = 0.0
        # Held for the length of one save. Not waited for: a second caller
        # (or the same thread arriving back here through a log line written
        # during the save) leaves the save to whoever has it.
        self._save_lock = threading.Lock()
        self._telemetry_events = telemetry_events
        self._file_failures = file_failures
        self._export_failures = export_failures
        self._exports_saved = exports_saved
        self._output_files = output_files
        self._saved_paths = set()
        # The input file the pipeline is on, and the loader's error if it
        # could not open it. The failure events themselves carry neither.
        self._current_file: Optional[str] = None
        # (file name, loader's error) from the latest failed_to_load_file.
        self._load_error: Optional[tuple] = None
        # The running summary: see summary().
        #
        # The lock is for the threads that record events only: it keeps a
        # revision and the content it numbers together. Readers never take
        # it. They include the server's event loop, and recording an event
        # may come to involve something slow (looking at a file on a drive
        # that has stopped answering, say); a reader waiting for that would
        # stall every request the server has. So each change is published
        # as a finished summary (_published), swapped in with one
        # assignment, and that is what readers get.
        self._summary_lock = threading.Lock()
        self._revision = 0
        self._files_total = 0
        self._files_complete = 0
        self._failures_named = 0
        self._files_skipped = 0
        self._job_finished = False
        # Finished recordings already in the results folder when the job
        # started, and how many of them have no counts on record.
        self._folder_finished = 0
        self._folder_unknown_counts = 0
        # Recordings whose Echotastic file was left where it was, because
        # it may hold an analyst's marks. Names, as a retry reports the
        # same file again.
        self._echotastic_kept = set()
        # The results folder's record file could not be added to (open in
        # another program): its rows are waiting to be written.
        self._record_waiting = False
        self._published = self._build_summary()

    def put(
        self, item: Any, block: bool = True, timeout: Optional[float] = None
    ) -> None:
        save_at_once = False
        if isinstance(item, dict):
            if item.get("event") in _NOT_FOR_VIEWERS:
                return
            # The total has to survive an interruption that comes early.
            save_at_once = item.get("event") == "files_discovered"
            fields = _TELEMETRY_FIELDS.get(item.get("event"))
            if fields is not None:
                self._telemetry_events.append(
                    {
                        "event": item["event"],
                        **{k: item[k] for k in fields if k in item},
                    }
                )
            with self._summary_lock:
                before = self._summary_state()
                # Before _record_file_failure: an export belongs to the file
                # that function is about to move on from.
                if item.get("event") == "export_failed":
                    # Each viewer sees only some of the raw events. Label the
                    # failure here, where every loader event is available.
                    source = self._current_file
                    if item.get("export_type") == "summary_csv":
                        source = None
                    item = {**item, "source_file": source}
                self._record_export_outcome(item)
                self._record_file_failure(item)
                self._record_file_progress(item)
                if self._summary_state() != before:
                    self._revision += 1
                    self._published = self._build_summary()
                    self._unsaved = True
        # Recorded before the event is handed on, so whoever reads the
        # event finds it already in the summary.
        super().put(item, block, timeout)
        self._save_if_due(save_at_once)

    def stop_saving(self) -> None:
        """No more saves during the run: the engine has finished with the
        job, and what follows is the job's final save. Without this a late
        log line, such as a warning from that final save, would arrive in
        put() and start another."""
        self._save = None

    def _save_if_due(self, at_once: bool = False) -> None:
        """Save the job's record if there is something new and enough time
        has passed. Called after every event. Everything the engine reports
        arrives on the job's own thread, so that is where the saving is
        done.

        Nothing here may raise into the caller. put() runs inside the
        engine's logging calls, and the engine retries a file when an error
        is raised, so an error from a save would be counted as that file
        failing. SystemExit is let through: that is how Cancel stops the
        thread.

        A change that arrives too soon after the last save is saved by the
        first event after the wait is over, whenever that event comes. So
        the interval is not a promise about how much an interruption can
        lose: a quiet engine, a slow disk or a failed save all lengthen it.
        """
        save = self._save
        if save is None or not self._unsaved:
            return
        if not self._save_lock.acquire(blocking=False):
            return
        try:
            started = _now()
            if not at_once and started < self._next_save_at:
                return
            # Both before the attempt, not after. A failed save is logged,
            # the log line is an event, and the event arrives back in put().
            self._unsaved = False
            self._next_save_at = started + SAVE_INTERVAL_SECONDS
            try:
                saved = bool(save())
            except Exception:
                saved = False
            if not saved:
                # Still to be saved, by the first event after the wait,
                # whether or not anything else has changed by then.
                self._unsaved = True
            self._next_save_at = started + max(
                SAVE_INTERVAL_SECONDS, SAVE_COST_FACTOR * (_now() - started)
            )
        finally:
            self._save_lock.release()

    def _summary_state(self) -> tuple:
        """Changes whenever the summary's content does. The two lists are
        added to, so their lengths stand for their content, but for a
        failure's file name, which can follow it."""
        return (
            self._files_total,
            self._files_complete,
            self._files_skipped,
            self._job_finished,
            self._folder_finished,
            self._folder_unknown_counts,
            len(self._echotastic_kept),
            self._record_waiting,
            len(self._file_failures or ()),
            len(self._export_failures or ()),
            # A failure can be given its file's name after it is listed.
            self._failures_named,
        )

    def summary(self, *, since: Optional[int] = None) -> Optional[Dict[str, Any]]:
        """Copy the latest published snapshot without waiting for the writer.

        Each queue event reaches one reader. A complete snapshot lets every
        viewer recover counts after a reload. Revisions order snapshots that
        arrive over HTTP and WebSocket. Never send names or errors to telemetry.
        """
        published = self._published
        if published["revision"] == since:
            return None
        # Failure records contain only scalar fields. Copy each record
        # once for the reader, without recursively walking every value.
        return {
            **published,
            "file_failures": [f.copy() for f in published["file_failures"]],
            "export_failures": [f.copy() for f in published["export_failures"]],
        }

    def _build_summary(self) -> Dict[str, Any]:
        """The summary as it stands. Called only while recording an event
        (under _summary_lock), and once at the start."""
        return {
            "revision": self._revision,
            # The files fisheye will attempt. Skipped ones are not in it.
            "files_total": self._files_total,
            "files_complete": self._files_complete,
            # Left out because their results already exist.
            "files_skipped": self._files_skipped,
            # What the results folder already held: finished recordings,
            # and those of them whose counts are not known, which the
            # folder's totals leave out.
            "folder_finished": self._folder_finished,
            "folder_unknown_counts": self._folder_unknown_counts,
            # Echotastic files that may hold an analyst's marks, kept.
            "echotastic_kept": len(self._echotastic_kept),
            # Rows for fisheye_processed_files.csv are waiting to be
            # written, because the file could not be added to.
            "record_waiting": self._record_waiting,
            # fisheye reported the run over: every file was attempted.
            "job_finished": self._job_finished,
            # Entries are append-only. Freeze the list lengths here.
            "file_failures": list(self._file_failures or ()),
            "export_failures": list(self._export_failures or ()),
        }

    def _record_file_progress(self, item: Dict) -> None:
        event = item.get("event")
        if event == "files_discovered":
            try:
                self._files_total = int(item.get("num_files") or 0)
            except (TypeError, ValueError):
                pass
        elif event in ("processed_file_stats", "no_counts"):
            self._files_complete += 1
        elif event == "FC_txt_exists_already":
            self._files_skipped += 1
        elif event == "folder_counts_unknown":
            try:
                # One report per results folder: a job whose results sit
                # beside recordings in several folders gives several.
                self._folder_finished += int(item.get("finished") or 0)
                self._folder_unknown_counts += int(item.get("unknown") or 0)
            except (TypeError, ValueError):
                pass
        elif event == "echotastic_file_kept":
            self._echotastic_kept.add(str(item.get("file")))
        elif event in (
            "processed_files_record_not_written",
            "processed_files_record_incomplete",
        ):
            self._record_waiting = True
        elif event == "processed_files_record_written":
            self._record_waiting = False
        elif event == "job_finished":
            self._job_finished = True

    def _record_export_outcome(self, item: Dict) -> None:
        """Note each output file written, and each one that could not be.

        fisheye's save_to_disk logs export_failed and carries on when a
        write fails, so without this a job whose results never reached the
        disk looks exactly like one that saved everything."""
        event = item.get("event")
        saved_type = _EXPORT_SAVED_EVENTS.get(event)
        if saved_type is not None:
            # Retries can write the same MOT file several times. Keep the
            # latest metadata below, but count the destination only once.
            path = item.get("output_dir")
            key = (saved_type, str(path))
            if self._exports_saved is not None and key not in self._saved_paths:
                if path:
                    self._saved_paths.add(key)
                self._exports_saved[saved_type] = (
                    self._exports_saved.get(saved_type, 0) + 1
                )
            if self._output_files is not None:
                # fisheye logs these once the file is written and closed,
                # with the file's path in the field it calls output_dir.
                # Only a successful write gets here, so a file left
                # half-written by a failed export is never recorded.
                _add_output_file(
                    self._output_files,
                    record_written_file(item.get("output_dir"), saved_type),
                )
            # A written file changes the job's record but not its summary.
            self._unsaved = True
        elif event in _OTHER_WRITTEN_EVENTS:
            if self._output_files is not None:
                _add_output_file(
                    self._output_files,
                    record_written_file(
                        item.get("output_dir"), _OTHER_WRITTEN_EVENTS[event]
                    ),
                )
            self._unsaved = True
        elif event == "export_failed" and self._export_failures is not None:
            export_type = item.get("export_type")
            export_type = str(getattr(export_type, "value", export_type) or "unknown")
            self._export_failures.append(
                {
                    "export_type": export_type,
                    "file": item["source_file"],
                    "error": _one_line(item.get("error")),
                }
            )

    def _record_file_failure(self, item: Dict) -> None:
        """Note the reason when a file gives up after its retries (fisheye's
        safe_execution_failed, from the retry wrapper around each file).
        That event names the file only when it could not be read or was not
        tried. For any other failure the engine names it in the event that
        follows (recording_failed); an older engine does not."""
        event = item.get("event")
        if event == "initialized_dataloader":
            # Kept only to label a failed export (_record_export_outcome):
            # an output is written after its own file has opened.
            self._current_file = _base_name(item.get("filepath"))
            self._load_error = None
        elif event == "failed_to_load_file":
            self._load_error = (
                _base_name(item.get("filepath")),
                str(item.get("error") or ""),
            )
        elif event == "safe_execution_failed" and item.get("function") == "_run":
            failed_file, cause = None, None
            error = str(item.get("error") or "")
            unreadable = error.startswith(_COULD_NOT_LOAD)
            if unreadable:
                # The one failure whose file fisheye states, in the error
                # itself. The retry events carry no input file, and taking
                # it from the last file seen to open would blame the
                # previous file whenever the next one fails before opening.
                failed_file = _base_name(error[len(_COULD_NOT_LOAD) :])
                if self._load_error and self._load_error[0] == failed_file:
                    cause = self._load_error[1]
            elif item.get("file"):
                # A file that was not tried at all, because its results
                # could not have been saved: the engine names that one too.
                failed_file = _base_name(item.get("file"))
            if self._file_failures is not None:
                self._file_failures.append(
                    {
                        "file": failed_file,
                        "error": error,
                        "unreadable": unreadable,
                        "cause": cause,
                    }
                )
            self._current_file = None
            self._load_error = None
        elif event == "recording_failed" and item.get("file"):
            # Straight after the failure it is about, on the same thread.
            failures = self._file_failures
            if failures and failures[-1].get("file") is None:
                # A new record, not a change to the one a reader may hold.
                failures[-1] = {**failures[-1], "file": _base_name(item.get("file"))}
                self._failures_named += 1


def _add_output_file(output_files: List[Dict], record: Optional[Dict]) -> None:
    """Add a written file's record to a job's list, in place of an earlier
    record of the same path (a file written again on a retry)."""
    if record is None:
        return
    for index, existing in enumerate(output_files):
        if existing.get("path") == record["path"]:
            output_files[index] = record
            return
    output_files.append(record)


@dataclass
class Job:
    id: str
    status: JobStatus
    created_at: datetime
    config: Dict[str, Any]
    output_dir: Optional[str] = None
    results: Optional[List] = None
    error: Optional[str] = None
    # A short category for why the job failed, set alongside `error`: the
    # exception class name (e.g. "FileNotFoundError") when run_job raised,
    # or the outcome when it returned without one ("AllFilesFailed",
    # "NoInputFiles", "AllFilesSkipped", "NothingProcessed", "ExportFailed"),
    # or INTERRUPTED for a job that was running when FishEye stopped.
    # Kept separate from `error` because the opt-in telemetry payload (see
    # build_telemetry_payload) must never send the full message - it
    # frequently embeds the failing file's path.
    error_type: Optional[str] = None
    finished_at: Optional[datetime] = None
    # When the job left the queue and actually began running (created_at
    # is submission time, so it includes any wait for a free slot). Only
    # used for the telemetry payload's duration, so not persisted.
    started_at: Optional[datetime] = None
    progress_queue: Optional[Any] = field(default=None, repr=False)
    # Whitelisted structlog events captured during the run (job_started,
    # job_finished, processed_file_stats) - see _ProgressQueue and
    # _TELEMETRY_FIELDS.
    # Used only to build the opt-in telemetry payload; not persisted, not
    # shown in the UI.
    telemetry_events: List[Dict] = field(default_factory=list, repr=False)
    # One {file, error, unreadable, cause} per input file that failed after
    # its retries, captured from the event stream (see _ProgressQueue). file
    # is None unless the file could not be read. Used
    # to explain a job in which nothing could be processed. Holds file names
    # and error text, so it must never go into the telemetry payload. Not
    # persisted.
    file_failures: List[Dict] = field(default_factory=list, repr=False)
    # Output files that could not be written: one {export_type, file, error}
    # each, where file is None for the job-wide summary CSV. And how many
    # files of each export type were written. Both from the event stream
    # (see _ProgressQueue), and both shown with the job's results.
    export_failures: List[Dict] = field(default_factory=list)
    exports_saved: Dict[str, int] = field(default_factory=dict)
    # The summary saved with a job that ran in an earlier process, whose
    # queue is gone. None for a record saved before summaries existed. Read
    # it through job_summary(), which prefers the live one.
    summary: Optional[Dict[str, Any]] = field(default=None, repr=False)
    # Every file the job wrote to its results folder: one {path, type,
    # size, mtime_ns} each, recorded as it was written (see _ProgressQueue
    # and _write_params_json). Decides what the job's downloads offer; see
    # job_outputs.job_outputs for how, and for why None and an empty list
    # must not be confused: None is a record from before this list existed,
    # an empty list is a job that wrote nothing.
    output_files: Optional[List[Dict]] = field(default=None, repr=False)
    # Every finished recording in the results folder as it stood when the
    # job ended, this job's and earlier ones': one row each, as fisheye's
    # summary CSV lists them (fisheye.processed_files.RECORDING_COLUMNS).
    # Kept so the job's Results page shows the same rows and totals however
    # the folder is changed afterwards. None for a job that never had the
    # folder to itself, one still running, or a record from before this.
    folder_snapshot: Optional[List[Dict]] = field(default=None, repr=False)
    _thread_id: Optional[int] = field(default=None, repr=False)
    # Saves during the run that have failed in a row (see _persist). Only
    # the first of a run is logged, and the number when one works again.
    _failed_saves: int = field(default=0, repr=False)


def job_summary(job: Job, *, since: Optional[int] = None) -> Optional[Dict[str, Any]]:
    """What has happened to the job's files (see _ProgressQueue.summary):
    the live one while this process has the job's queue, otherwise the one
    saved in its record, otherwise None."""
    if isinstance(job.progress_queue, _ProgressQueue):
        return job.progress_queue.summary(since=since)
    if since is not None and job.summary and job.summary.get("revision") == since:
        return None
    return job.summary


class JobManager:
    def __init__(self) -> None:
        self._jobs: Dict[str, Job] = {}
        # Guards self._jobs
        self._lock = threading.Lock()
        # Guards writes to persisted job state. Concurrent persists (e.g. job
        # completion and cancellation) can race because they share the same
        # temporary file, causing one write to overwrite the other.
        self._persist_lock = threading.Lock()
        # Bounds how many jobs run their actual pipeline work at once (see
        # MAX_CONCURRENT_JOBS). A job still gets its own thread immediately
        # on creation same as always; past the cap, that thread just blocks
        # here before touching the GPU and checks for cancellation on wake.
        self._run_semaphore = threading.Semaphore(MAX_CONCURRENT_JOBS)
        # Tracks uploads streaming to disk (see routes/files.py's
        # upload_file) - no Job exists yet at that point (the job isn't
        # created until the user submits the form after the upload
        # finishes), so has_active_jobs() alone can't see it.
        # _active_uploads gates the idle-watcher's "never stop" check the
        # same way a pending/running job does; _last_upload_finished_at
        # extends idle_seconds' existing grace period to also cover the gap
        # between sequential uploads in a multi-file batch, not just the
        # instant a single upload is actively streaming.
        self._active_uploads = 0
        self._last_upload_finished_at: Optional[datetime] = None
        self._uploads_lock = threading.Lock()
        self._reload_from_disk()

    def upload_started(self) -> None:
        with self._uploads_lock:
            self._active_uploads += 1

    def upload_finished(self) -> None:
        with self._uploads_lock:
            self._active_uploads -= 1
            self._last_upload_finished_at = datetime.utcnow()

    def has_active_uploads(self) -> bool:
        with self._uploads_lock:
            return self._active_uploads > 0

    def create_job(self, config: Union[Dict, DictConfig]) -> str:
        if isinstance(config, DictConfig):
            config_dict = OmegaConf.to_container(config, resolve=True)
        else:
            config_dict = config

        job_id = generate_job_id()
        job = Job(
            id=job_id,
            status=JobStatus.PENDING,
            created_at=datetime.utcnow(),
            config=config_dict,
            output_dir=config_dict.get("output_dir"),
            output_files=[],
        )
        job.progress_queue = _ProgressQueue(
            job.telemetry_events,
            job.file_failures,
            job.export_failures,
            job.exports_saved,
            job.output_files,
            save=lambda: self._save_during_run(job),
        )
        with self._lock:
            self._jobs[job_id] = job
        self._persist(job)

        t = threading.Thread(target=self._run, args=(job,), daemon=True)
        t.start()
        job._thread_id = t.ident
        return job_id

    def get_job(self, job_id: str) -> Optional[Job]:
        return self._jobs.get(job_id)

    def drop_job(self, job_id: str) -> None:
        """Drop a job from the in-memory registry. Called by routes/files.py's
        sweep once its on-disk record has expired, so a long-running process
        doesn't keep accumulating finished jobs in memory forever."""
        with self._lock:
            self._jobs.pop(job_id, None)

    def _record_path(self, job_id: str) -> Path:
        return JOBS_DIR / f"{job_id}.json"

    def _persist(self, job: Job, *, during_run: bool = False) -> bool:
        """Write job to disk so it survives a process restart, and say
        whether that worked. Written temp-then-rename so a crash mid-write
        can never leave a corrupt record behind for _reload_from_disk to
        trip over.

        during_run is for the saves made while the job is running (see
        _save_during_run). One of those failing is not worth telling a
        viewer about, because it is tried again; a failed save at the
        start or the end of a job is."""
        try:
            JOBS_DIR.mkdir(parents=True, exist_ok=True)
            # Capture the state under the same lock as the write. A
            # delayed RUNNING save must not overwrite a cancellation.
            with self._persist_lock:
                self._write_record(job)
        except OSError as exc:
            if during_run:
                _note_failed_save(job, exc)
            else:
                logger.warning("job_persist_failed", job_id=job.id)
            return False
        if during_run and job._failed_saves:
            logger.info(
                _SAVE_RECOVERED_EVENT, job_id=job.id, failed_attempts=job._failed_saves
            )
            job._failed_saves = 0
        return True

    def _save_during_run(self, job: Job) -> bool:
        """Save a running job's record so far. Called from the job's queue
        as events arrive (_ProgressQueue._save_if_due), on the job's thread.

        Only while the job is running. Once it is cancelled or has ended,
        the save that records that outcome is the one that counts. Cancel
        can still land between this check and the write: _write_record
        reads the status inside the save lock, so the record then says
        cancelled."""
        if job.status != JobStatus.RUNNING:
            return True
        try:
            return self._persist(job, during_run=True)
        except Exception as exc:
            # Not the disk refusing, which _persist reports itself: a fault
            # in building the record. It still must not reach the engine.
            _note_failed_save(job, exc)
            return False

    def _write_record(self, job: Job) -> None:
        # Each copy below is made in one step, so it is whole even while
        # the job's thread is adding to the original. They are not copies of
        # one instant: the list of files can be an event newer than the
        # summary. Nothing reads them as a matched pair. Downloads go by
        # the list of files alone and progress by the summary alone. The
        # queue's lock is deliberately not taken to line them up: Cancel
        # saves from the server's event loop, which must never wait behind
        # an event being recorded (see _ProgressQueue).
        record = {
            "id": job.id,
            "status": job.status.value,
            "created_at": job.created_at.isoformat(),
            "config": job.config,
            "output_dir": job.output_dir,
            "results": job.results,
            "error": job.error,
            "error_type": job.error_type,
            "export_failures": list(job.export_failures),
            "exports_saved": dict(job.exports_saved),
            "summary": job_summary(job),
            "output_files": (
                list(job.output_files) if job.output_files is not None else None
            ),
            "finished_at": job.finished_at.isoformat() if job.finished_at else None,
            "folder_snapshot": job.folder_snapshot,
        }
        path = self._record_path(job.id)
        tmp_path = path.with_suffix(".json.tmp")
        with tmp_path.open("w") as f:
            json.dump(record, f)
        os.replace(tmp_path, path)

    def _reload_from_disk(self) -> None:
        """Restore job records left by a previous process (e.g. before a
        restart), so results stay reachable by job ID without the UI having
        stayed open. A job still PENDING/RUNNING when the process went down
        can't be resumed - its thread is gone - so it's surfaced as failed
        instead of left spinning forever."""
        if not JOBS_DIR.is_dir():
            return
        for path in JOBS_DIR.glob("*.json"):
            try:
                with path.open() as f:
                    record = json.load(f)
                job = Job(
                    id=record["id"],
                    status=JobStatus(record["status"]),
                    created_at=datetime.fromisoformat(record["created_at"]),
                    config=record["config"],
                    output_dir=record.get("output_dir"),
                    results=record.get("results"),
                    error=record.get("error"),
                    error_type=record.get("error_type"),
                    export_failures=record.get("export_failures") or [],
                    exports_saved=record.get("exports_saved") or {},
                    summary=record.get("summary"),
                    # Not "or []": a record with no list is an older one,
                    # which downloads treat differently from an empty list.
                    output_files=record.get("output_files"),
                    folder_snapshot=record.get("folder_snapshot"),
                    finished_at=(
                        datetime.fromisoformat(record["finished_at"])
                        if record.get("finished_at")
                        else None
                    ),
                    progress_queue=_queue.Queue(),
                )
            except (OSError, json.JSONDecodeError, KeyError, ValueError):
                logger.warning("job_record_reload_failed", path=str(path))
                continue

            if job.status in (JobStatus.PENDING, JobStatus.RUNNING):
                if job.status == JobStatus.RUNNING:
                    job.error = explain_interrupted_job(
                        (job.config or {}).get("export_options")
                    )
                    # What tells the page that the record holds progress
                    # and files worth showing. A job that was still queued
                    # wrote nothing, so it gets no such label.
                    job.error_type = INTERRUPTED
                else:
                    job.error = _INTERRUPTED_WHILE_QUEUED
                job.status = JobStatus.FAILED
                job.finished_at = datetime.utcnow()
                self._persist(job)

            self._jobs[job.id] = job

    def has_active_jobs(self, exclude_job_id: Optional[str] = None) -> bool:
        """Whether any job (other than exclude_job_id) is currently pending
        or running. Used by the remote-deployment idle-watcher, with no
        exclusion, so it never stops the GPU worker mid-job regardless of
        how long it's been since the last request. Also used by the frontend
        (excluding the job it's currently viewing) to warn that the shared
        GPU is busy with another job."""
        return any(
            job.status in (JobStatus.PENDING, JobStatus.RUNNING)
            for job in self._jobs.values()
            if job.id != exclude_job_id
        )

    def idle_seconds(self) -> Optional[float]:
        """Seconds since the most recent job finished (completed/failed/
        cancelled) or upload completed, whichever is later. None if neither
        has ever happened on this worker - the remote-deployment
        idle-watcher falls back to measuring from when the worker woke up
        in that case. This (not raw HTTP traffic) is the idle-watcher's
        activity signal: a user composing the form or just reading a
        completed job's results isn't "activity" for auto-sleep purposes,
        only job start/finish and upload activity are. Counting upload
        *completion* here (has_active_uploads covers the moment one is
        actively streaming) gives the gap between sequential uploads in a
        multi-file batch the same grace period a finished job gets, rather
        than an instantaneous cutoff the idle-watcher's poll could land in
        the middle of."""
        finished = [job.finished_at for job in self._jobs.values() if job.finished_at]
        with self._uploads_lock:
            if self._last_upload_finished_at:
                finished.append(self._last_upload_finished_at)
        if not finished:
            return None
        return (datetime.utcnow() - max(finished)).total_seconds()

    def get_job_queue(self, job_id: str) -> Optional[Any]:
        job = self._jobs.get(job_id)
        return job.progress_queue if job is not None else None

    def cancel_job(self, job_id: str) -> bool:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None or job.status not in (JobStatus.PENDING, JobStatus.RUNNING):
                return False
            # Interrupting a semaphore waiter can consume the wakeup meant
            # for the next job. Queued workers check the status on entry.
            running = job.status == JobStatus.RUNNING
            job.status = JobStatus.CANCELLED
            job.finished_at = datetime.utcnow()
        try:
            self._persist(job)
        finally:
            if running and job._thread_id is not None:
                _raise_in_thread(job._thread_id, SystemExit)
        return True

    def active_upload_dirs(self) -> set:
        """Per-job dirs under UPLOAD_DIR that a pending/running job's input
        still lives in - routes/files.py's sweep must not reclaim these out
        from under an in-progress job. Native file-picker inputs (outside
        UPLOAD_DIR) aren't included since the sweep never touches them."""
        dirs = set()
        for job in self._jobs.values():
            if job.status not in (JobStatus.PENDING, JobStatus.RUNNING):
                continue
            upload_dir = Path(job.config["input_path"]).parent
            if upload_dir.parent == UPLOAD_DIR:
                dirs.add(upload_dir)
        return dirs

    def _fail_job(
        self, job: Job, exc: BaseException, message: Optional[str] = None
    ) -> None:
        """Mark a job failed with the given exception and persist it. A job
        the user already cancelled stays cancelled: the cancellation is
        what they asked for, and a late error must not overwrite it."""
        if job.status == JobStatus.CANCELLED:
            return
        job.error = message if message is not None else str(exc)
        job.error_type = type(exc).__name__
        job.status = JobStatus.FAILED
        job.finished_at = datetime.utcnow()
        self._persist(job)

    def _run(self, job: Job) -> None:
        structlog.contextvars.clear_contextvars()
        structlog.contextvars.bind_contextvars(job_id=job.id)

        input_path = Path(job.config["input_path"])
        # Mirror PipelineRunner._save_summary_csv's fallback: when input_path is
        # itself a directory (batch mode), outputs land in that directory, not
        # its parent
        output_dir = job.config.get("output_dir") or str(
            input_path if input_path.is_dir() else input_path.parent
        )
        job.output_dir = output_dir

        try:
            if job.status == JobStatus.CANCELLED:
                return

            # Imported here rather than at module level because it pulls in
            # torch. If it fails (e.g. a packaged build missing a module),
            # the job has to be failed explicitly: an exception escaping
            # this thread would otherwise leave it PENDING forever.
            try:
                from fisheye.common.logging import progress_queue as pq_var
                from fisheye.runner import run_job
            except Exception as e:
                logger.exception("engine_load_failed", job_id=job.id)
                self._fail_job(job, e, _describe_engine_load_error(e))
                return

            # Jobs beyond MAX_CONCURRENT_JOBS wait here while remaining PENDING.
            # If cancelled while waiting, the cancellation is handled immediately after
            # acquiring the semaphore, releasing the slot without running the job.
            with self._run_semaphore:
                with self._lock:
                    if job.status == JobStatus.CANCELLED:
                        return
                    job.status = JobStatus.RUNNING
                    job.started_at = datetime.utcnow()
                self._persist(job)
                _write_params_json(output_dir, job)
                # Again, now that the settings file is on the job's list of
                # files: a job interrupted early then still offers it.
                self._persist(job)
                try:
                    try:
                        # A custom file may have disappeared while waiting
                        # for a slot. FishEye would try to download its
                        # basename.
                        if job.config.get("weights_source") == "custom":
                            resolve_custom_weights(
                                job.config["platform"]["model"]["weights"],
                                fisheye_project_root,
                            )
                        pq_var.set(job.progress_queue)
                        results = run_job(
                            job.config,
                            job_id=job.id,
                            configure_logging=True,
                            on_folder_snapshot=lambda rows: _keep_snapshot(job, rows),
                        )
                    finally:
                        # However the engine ended, the next save is the
                        # job's final one.
                        if isinstance(job.progress_queue, _ProgressQueue):
                            job.progress_queue.stop_saving()
                except (SystemExit, KeyboardInterrupt):
                    # Cancelled via _raise_in_thread. The record was saved
                    # when Cancel was pressed, before the engine had let go
                    # of the folder and said what it holds.
                    if job.folder_snapshot is not None:
                        self._persist(job)
                    return
                except Exception as e:
                    self._fail_job(job, e, _describe_folder_error(e))
                    return

                if job.status == JobStatus.CANCELLED:
                    return

                # The outcome comes from what the pipeline returned, not from
                # the summary CSV: that file is an optional export, so a run
                # with it switched off is just as successful.
                job.results = summarize_results(results) or None
                if job.results is None:
                    job.error, job.error_type = explain_nothing_processed(
                        input_path,
                        job.config.get("output_dir"),
                        attempted=len(results or []),
                        file_failures=job.file_failures,
                    )
                    job.status = JobStatus.FAILED
                elif job.export_failures and not job.exports_saved:
                    # Files were processed, but not one output file reached
                    # the disk. The counts are kept on the job, but with
                    # nothing saved the run did not do what was asked.
                    job.error = explain_nothing_saved(
                        len(job.results), output_dir, job.export_failures
                    )
                    job.error_type = "ExportFailed"
                    job.status = JobStatus.FAILED
                else:
                    job.status = JobStatus.COMPLETED
                job.finished_at = datetime.utcnow()
                self._persist(job)
        except Exception as e:
            # Safety net: nothing above should raise, but if something does
            # the job must still end up in a terminal state.
            logger.exception("job_run_failed", job_id=job.id)
            self._fail_job(job, e)
        finally:
            _cleanup_upload_input(job)
            _enqueue_telemetry(job)


def _keep_snapshot(job: Job, rows: List[Dict]) -> None:
    """Keep what the results folder held as the job ended (see
    Job.folder_snapshot). fisheye calls this once, on the job's thread."""
    job.folder_snapshot = rows


def _describe_folder_error(exc: BaseException) -> Optional[str]:
    """The message for a job that could not have its results folder: one
    another job is writing to, or one an interrupted job left in a state
    FishEye cannot put right by itself. fisheye words both for the user, so
    they are shown as they are. None for any other error."""
    if type(exc).__name__ in ("ResultsFolderBusy", "ResultsFolderNeedsAttention"):
        return str(exc)
    return None


def _note_failed_save(job: Job, exc: BaseException) -> None:
    """Log a save during the run that failed: the first of a run of
    failures only, so that a disk that stays full does not fill the log.
    _persist logs the number when a save works again."""
    job._failed_saves += 1
    if job._failed_saves == 1:
        logger.warning(_SAVE_FAILED_EVENT, job_id=job.id, error=_one_line(exc))


def _enqueue_telemetry(job: Job) -> None:
    """Queue the job's opt-in telemetry report for the next daily upload
    (telemetry_upload.enqueue checks the user's choice). Only jobs that
    actually started running are reported - one cancelled while still
    queued has nothing worth sending. Never raises."""
    if job.started_at is None or job.status not in (
        JobStatus.COMPLETED,
        JobStatus.FAILED,
        JobStatus.CANCELLED,
    ):
        return
    try:
        telemetry_upload.enqueue(build_telemetry_payload(job))
    except Exception:
        logger.warning("telemetry_enqueue_failed", job_id=job.id)


def _write_params_json(output_dir: str, job: Job) -> None:
    """Write the parameters used per job, so results stay traceable to the
    settings that produced them without having to keep the UI open.
    Written before run_job starts so it's there even if the job later fails."""
    try:
        Path(output_dir).mkdir(parents=True, exist_ok=True)
        dest = Path(output_dir) / f"{job.id}_params.json"
        with dest.open("w") as f:
            json.dump(job.config, f, indent=2)
        if job.output_files is not None:
            _add_output_file(job.output_files, record_written_file(dest, SETTINGS_TYPE))
    except OSError:
        logger.warning("params_json_write_failed", output_dir=output_dir)


def _cleanup_upload_input(job: Job) -> None:
    """Delete a job's raw input file once the job is done with it. Only
    touches files under UPLOAD_DIR (i.e. uploaded via /files/upload) - a
    native file-picker path on the user's own machine is left alone. Also
    removes the per-job upload dir if that leaves it empty; if outputs
    landed there too (output_dir wasn't overridden), the rmdir fails and
    routes/files.py's sweep reclaims it later once results have been
    downloaded."""
    input_path = Path(job.config["input_path"])
    upload_dir = input_path.parent
    if upload_dir.parent != UPLOAD_DIR:
        return
    try:
        input_path.unlink(missing_ok=True)
        upload_dir.rmdir()
    except OSError:
        pass


def _one_line(text: Any, max_length: int = 600) -> str:
    """Exception text on one line, capped so one error can't swamp the
    message it is quoted in."""
    line = " ".join(str(text or "").split())
    return line if len(line) <= max_length else line[: max_length - 1].rstrip() + "…"


def _failure_reason(failure: Dict) -> str:
    """Why one file failed, from a _ProgressQueue file_failures entry."""
    if failure.get("unreadable"):
        cause = _one_line(failure.get("cause"))
        reason = "the file could not be read"
        return f"{reason} ({cause})" if cause else reason
    return _one_line(failure.get("error"))


def explain_nothing_saved(
    files_processed: int, output_dir: str, export_failures: List[Dict]
) -> str:
    """Message for a run that processed files but could not write any of
    its output files (a full disk, a read-only or disconnected folder)."""
    files = "1 file" if files_processed == 1 else f"{files_processed} files"
    first_error = next((f["error"] for f in export_failures if f.get("error")), "")
    message = (
        f"FishEye processed {files} but could not save any results to {output_dir}."
    )
    if first_error:
        message += f" The first error was: {first_error}"
    return message


def _explain_all_failed(attempted: int, file_failures: List[Dict]) -> str:
    # Each file stays with its own reason: the first reason worth showing
    # is not always the first file's, which may have failed without one.
    explained = [
        (f.get("file"), reason)
        for f, reason in ((f, _failure_reason(f)) for f in file_failures)
        if reason
    ]
    reasons = [reason for _, reason in explained]
    if explained:
        first_file = explained[0][0]
    else:
        first_file = file_failures[0].get("file") if file_failures else None

    if attempted == 1:
        subject = (
            f"{first_file} could not be processed"
            if first_file
            else ("The file could not be processed")
        )
        return (
            f"{subject}: {reasons[0]}"
            if reasons
            else (f"{subject}. See the log for the reason.")
        )

    lead = f"None of the {attempted} files could be processed."
    if not reasons:
        return f"{lead} See the log for the reason given for each file."
    if len(reasons) >= attempted and len(set(reasons)) == 1:
        return f"{lead} Every file failed with the same error: {reasons[0]}"
    where = f" (on {first_file})" if first_file else ""
    return (
        f"{lead} The first error{where} was: {reasons[0]} "
        "The reason for each file is listed with it."
    )


def _explain_hidden_input_folder(input_path: Path, found: InputDiscovery) -> str:
    """The input folder is inside a folder fisheye never looks in, or is
    one itself, so none of its files were found."""
    count = len(found.hidden_files)
    files = "1 sonar file" if count == 1 else f"{count} sonar files"
    part = found.ignored_folder
    if part.startswith("."):
        why = (
            f'a folder whose name starts with a dot ("{part}"), which it '
            "treats as hidden"
        )
    else:
        why = f'a folder named "{part}", which it treats as a system folder'
    return (
        f"No files were processed. {input_path} holds {files}, but FishEye "
        f"skips everything inside {why}. Move the files to another folder "
        "and run the job again."
    )


def _explain_no_supported_files(input_path: Path, found: InputDiscovery) -> str:
    miscased = found.miscased
    if found.ignored_folder:
        return _explain_hidden_input_folder(input_path, found)
    rename = (
        "FishEye currently only recognizes these extensions in lower case "
        "(.aris, .ddf)."
    )
    if input_path.is_file():
        if miscased:
            fixed = input_path.with_suffix(input_path.suffix.lower()).name
            return (
                f"{input_path.name} was not processed because its extension is "
                f"not in lower case. {rename} Rename the file to {fixed} and "
                "run the job again."
            )
        return (
            f"{input_path.name} was not processed because it is not an ARIS "
            "(.aris) or DIDSON (.ddf) file."
        )

    if miscased:
        count = len(miscased)
        files = "1 sonar file" if count == 1 else f"{count} sonar files"
        return (
            f"No files were processed. The folder has {files} whose extension "
            f"is not in lower case (for example {miscased[0].name}). {rename} "
            f"Rename {'it' if count == 1 else 'them'} and run the job again."
        )
    return (
        f"No ARIS (.aris) or DIDSON (.ddf) files were found in {input_path} or "
        "its subfolders, so there was nothing to process. Files in hidden "
        "folders are not included."
    )


def explain_nothing_processed(
    input_path: Path,
    output_dir: Optional[str],
    attempted: int,
    file_failures: List[Dict],
) -> tuple:
    """(message, error_type) for a run that processed no files.

    These are different situations that used to share one message ("No
    files were processed. Output files may already exist in the output
    directory."), and only one of them has anything to do with existing
    output files:

    - every file the pipeline attempted failed (attempted > 0);
    - there were no supported files to attempt;
    - every file was skipped because its results already exist.

    error_type is a category name, not an exception class: nothing was
    raised. It keeps these apart in the opt-in usage reports, which carry
    the type but never the message.
    """
    if attempted > 0:
        return _explain_all_failed(attempted, file_failures), "AllFilesFailed"

    try:
        found = discover_inputs(input_path, Path(output_dir) if output_dir else None)
    except OSError:
        found = None

    if found is not None and not found.supported:
        return (
            _explain_no_supported_files(input_path, found),
            "NoInputFiles",
        )

    if found is not None and not found.remaining:
        count = len(found.already_processed)
        where = output_dir or "the folder they are in"
        it = "it" if count == 1 else "them"
        if count == 1:
            subject = f"{found.already_processed[0].name} is already finished"
        else:
            subject = f"All {count} recordings are already finished"
        # "Finished", not "has results": FishEye goes by its record of what
        # it has counted, so the files themselves may have been moved or
        # deleted since. Say so, or the folder looks empty and the message
        # wrong.
        return (
            f"Nothing was processed. {subject} in {where}, so FishEye skipped "
            f"{it}. A recording stays finished even if its result files have "
            f"since been moved or deleted. To process {it} again, start the "
            "job again and choose Overwrite or Save to a new folder.",
            "AllFilesSkipped",
        )

    return (
        "No files were processed, and the processing engine did not report "
        "why. See the log for details.",
        "NothingProcessed",
    )


def _is_missing(value: Any) -> bool:
    """None or NaN: how a crossing row marks "no fish" in its ID/Dir."""
    return value is None or (isinstance(value, float) and value != value)


def _as_int_or_none(value: Any) -> Optional[int]:
    if _is_missing(value):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def summarize_results(results: Any) -> List[Dict]:
    """Per-file upstream/downstream/net counts from run_job's return value.

    run_job returns one list per file it attempted: the file's crossing rows
    if it was processed (a single row with no ID/Dir if no fish crossed), or
    an empty list if it failed. So a file that failed contributes no row
    here, and an empty result means nothing was processed.

    The counting follows fisheye's SummaryCSVExporter exactly, so this table
    and the optional summary CSV always agree:

    - a fish (track ID) counts once per file: upstream if it crossed
      upstream more often than downstream, downstream if the reverse, and
      not at all if the two are equal;
    - net is upstream minus downstream;
    - every processed file gets a row, including one with no fish.

    Like the exporter, files are keyed by Source.Name (the file name),
    so submission rejects duplicate filenames before starting a batch.
    """
    file_index: Dict[str, Any] = {}
    crossings: Dict[str, Dict[Any, Dict[str, int]]] = {}

    for file_rows in results or []:
        for row in file_rows or []:
            if not isinstance(row, dict):
                continue
            name = row.get("Source.Name")
            if _is_missing(name):
                continue
            if name not in file_index:
                file_index[name] = row.get("file_index")
                crossings[name] = {}
            track_id, direction = row.get("ID"), row.get("Dir")
            if _is_missing(track_id) or _is_missing(direction):
                continue
            per_track = crossings[name].setdefault(track_id, {"Up": 0, "Down": 0})
            if direction in per_track:
                per_track[direction] += 1

    summary = []
    for name, index in file_index.items():
        tracks = crossings[name].values()
        up = sum(1 for t in tracks if t["Up"] > t["Down"])
        down = sum(1 for t in tracks if t["Down"] > t["Up"])
        summary.append(
            {
                "Source.Name": str(name),
                "file_index": _as_int_or_none(index),
                "absolute_up": up,
                "absolute_down": down,
                "net_count": up - down,
            }
        )
    return summary


def build_telemetry_payload(job: Job) -> TelemetryPayload:
    """Opt-in telemetry payload for a job.

    Deliberately never reads job.config's input_path/output_dir, or any
    filename field from job.results (e.g. summary CSV's Source.Name) -
    see the telemetry privacy spec for what's excluded and why.

    counts and track_stats are joined on file_index. If a source doesn't
    carry a real file_index (an older `fisheye` without the upstream
    per-file-key fix), that source's entries are left out entirely rather
    than guessed at by row/event position (a wrong join is worse than a
    missing one).
    """
    counts = []
    for row in job.results or []:
        file_index = row.get("file_index")
        if file_index in (None, "", "nan"):
            continue
        counts.append(
            FileCount(
                file_index=int(float(file_index)),
                absolute_up=int(float(row.get("absolute_up") or 0)),
                absolute_down=int(float(row.get("absolute_down") or 0)),
                net_count=int(float(row.get("net_count") or 0)),
            )
        )

    track_stats = []
    for event in job.telemetry_events:
        if event.get("event") != "processed_file_stats":
            continue
        file_index = event.get("file_index")
        if file_index is None:
            continue
        track_stats.append(
            FileTrackStats(
                file_index=file_index,
                num_tracks=event.get("num_tracks", 0),
                num_counts=event.get("num_counts", 0),
                avg_bbox_width_meters=event.get("avg_bbox_width_meters"),
                median_bbox_width_meters=event.get("median_bbox_width_meters"),
                std_bbox_width_meters=event.get("std_bbox_width_meters"),
            )
        )

    job_started = next(
        (e for e in job.telemetry_events if e.get("event") == "job_started"), {}
    )
    job_finished = next(
        (e for e in job.telemetry_events if e.get("event") == "job_finished"), {}
    )
    # The frontend sends the device under platform.model (see SubmitForm.jsx).
    model_cfg = ((job.config or {}).get("platform") or {}).get("model") or {}

    return TelemetryPayload(
        job_id=job.id,
        ui_version=__version__,
        app_version=job_started.get("app_version"),
        detector_version=job_started.get("detector_version"),
        os=sys.platform,
        device=model_cfg.get("device"),
        status=job.status,
        error_type=job.error_type,
        started_at=job.started_at,
        finished_at=job.finished_at,
        duration_seconds=(
            (job.finished_at - job.started_at).total_seconds()
            if job.started_at and job.finished_at
            else None
        ),
        processing_seconds=job_finished.get("duration_sec"),
        file_count=len(job.results or []),
        export_options=(job.config or {}).get("export_options", []),
        upstream_direction=(job.config or {}).get("upstream_direction"),
        distance_offset=(job.config or {}).get("distance_offset", 0.0),
        counts=counts,
        track_stats=track_stats,
    )


job_manager = JobManager()

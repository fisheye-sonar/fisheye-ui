import importlib.abc
import json
import sys
import threading
import time
from datetime import datetime
from pathlib import Path

import pytest
from fisheye.processed_files import ResultsFolderBusy, ResultsFolderNeedsAttention

from fisheye_ui import job_manager as job_manager_module
from fisheye_ui.enums import JobStatus
from fisheye_ui.job_outputs import job_outputs
from fisheye_ui.job_manager import (
    Job,
    JobManager,
    _ProgressQueue,
    explain_interrupted_job,
    explain_nothing_processed,
    explain_nothing_saved,
    job_summary,
    summarize_results,
)


def _wait_for_terminal_status(manager, job_id, timeout=5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = manager.get_job(job_id)
        if job.status in (JobStatus.COMPLETED, JobStatus.FAILED, JobStatus.CANCELLED):
            _wait_for_worker(job, deadline)
            return job
        time.sleep(0.01)
    raise AssertionError(f"job did not reach a terminal status within {timeout}s")


def _wait_for_worker(job, deadline):
    """Wait for the job's worker thread to end. The status is set a moment
    before the record is saved, so a test that reloads the job from disk
    straight after seeing the status can otherwise read the old record."""
    thread_id = getattr(job, "_thread_id", None)
    for thread in threading.enumerate():
        if thread.ident == thread_id and thread is not threading.current_thread():
            thread.join(max(deadline - time.time(), 0))


def _wait_until(predicate, timeout=5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return
        time.sleep(0.01)
    raise AssertionError(f"condition not met within {timeout}s")


def _crossing(name, file_index, track_id=None, direction=None):
    """A row as fisheye's format_single_crossing returns it. With no
    track_id it is the single placeholder row of a file with no fish."""
    return {
        "Source.Name": name,
        "Source.Path": f"/data/{name}",
        "file_index": file_index,
        "Frame#": None if track_id is None else 10,
        "Dir": direction,
        "ID": track_id,
        "bbox": None,
        "metadata": None,
        "global_coords_px": None,
        "L(cm)": None,
    }


# What run_job returns for a batch of four files: a busy one, one with no
# fish, one that failed (empty list), and one fish going each way.
_SAMPLE_RESULTS = [
    [
        _crossing("clipA.aris", 0, 1, "Up"),
        _crossing("clipA.aris", 0, 2, "Up"),
        _crossing("clipA.aris", 0, 3, "Down"),
        # fish 4 went up, came back, went up again: one upstream fish
        _crossing("clipA.aris", 0, 4, "Up"),
        _crossing("clipA.aris", 0, 4, "Down"),
        _crossing("clipA.aris", 0, 4, "Up"),
        # fish 5 went up and came back: counted in neither direction
        _crossing("clipA.aris", 0, 5, "Up"),
        _crossing("clipA.aris", 0, 5, "Down"),
    ],
    [_crossing("clipB.aris", 1)],
    [],
    [_crossing("clipD.aris", 3, 1, "Down"), _crossing("clipD.aris", 3, 2, "Up")],
]


class TestSummarizeResults:
    def test_counts_each_fish_once_by_its_net_direction(self):
        assert summarize_results(_SAMPLE_RESULTS) == [
            {
                "Source.Name": "clipA.aris",
                "file_index": 0,
                "absolute_up": 3,
                "absolute_down": 1,
                "net_count": 2,
            },
            {
                "Source.Name": "clipB.aris",
                "file_index": 1,
                "absolute_up": 0,
                "absolute_down": 0,
                "net_count": 0,
            },
            {
                "Source.Name": "clipD.aris",
                "file_index": 3,
                "absolute_up": 1,
                "absolute_down": 1,
                "net_count": 0,
            },
        ]

    def test_matches_fisheyes_summary_csv_exporter(self, tmp_path):
        """The Results table must agree with the summary CSV the same job
        can export, so check against the real exporter, not a copy of its
        rules."""
        import csv

        from fisheye.export.inference import SummaryCSVExporter

        SummaryCSVExporter(str(tmp_path), "job-123").export(_SAMPLE_RESULTS)
        (csv_path,) = tmp_path.glob("*job-123_summary.csv")
        with csv_path.open(newline="") as f:
            exported = {
                row["Source.Name"]: (
                    int(float(row["file_index"])),
                    int(float(row["absolute_up"])),
                    int(float(row["absolute_down"])),
                    int(float(row["net_count"])),
                )
                for row in csv.DictReader(f)
            }

        ours = {
            row["Source.Name"]: (
                row["file_index"],
                row["absolute_up"],
                row["absolute_down"],
                row["net_count"],
            )
            for row in summarize_results(_SAMPLE_RESULTS)
        }
        assert ours == exported

    @pytest.mark.parametrize("results", [None, [], [[]], [[], []]])
    def test_nothing_processed_gives_no_rows(self, results):
        assert summarize_results(results) == []

    def test_rows_are_json_serializable(self):
        json.dumps(summarize_results(_SAMPLE_RESULTS))

    def test_missing_file_index_is_none(self):
        row = _crossing("clip.aris", None, 1, "Up")
        assert summarize_results([[row]])[0]["file_index"] is None

    def test_nan_id_or_direction_is_not_a_crossing(self):
        rows = [_crossing("clip.aris", 0, float("nan"), "Up")]
        assert summarize_results([rows])[0]["absolute_up"] == 0

    def test_the_counting_is_fisheyes_own(self):
        """Each recording's rows go to the function the record file's
        counts come from, so the two cannot come to disagree."""
        from fisheye.processed_files import count_crossings

        for rows, summary in zip(
            [rows for rows in _SAMPLE_RESULTS if rows],
            summarize_results(_SAMPLE_RESULTS),
        ):
            up, down = count_crossings(rows)
            assert (summary["absolute_up"], summary["absolute_down"]) == (up, down)
            assert summary["net_count"] == up - down

    @pytest.mark.parametrize("missing", [None, float("nan"), "", "nan", "<NA>", "None"])
    def test_a_row_without_an_id_or_a_direction_is_not_a_crossing(self, missing):
        """What fisheye takes for missing, text included: a row read back
        from a CSV says "nan", not NaN."""
        rows = [
            _crossing("clip.aris", 0, missing, "Up"),
            _crossing("clip.aris", 0, 1, missing),
            _crossing("clip.aris", 0, 2, "Down"),
        ]
        assert summarize_results([rows]) == [
            {
                "Source.Name": "clip.aris",
                "file_index": 0,
                "absolute_up": 0,
                "absolute_down": 1,
                "net_count": -1,
            }
        ]

    def test_a_direction_that_is_neither_up_nor_down_is_not_counted(self):
        rows = [_crossing("clip.aris", 0, 1, "Sideways")]
        (row,) = summarize_results([rows])
        assert (row["absolute_up"], row["absolute_down"]) == (0, 0)

    def test_an_id_as_a_number_and_as_text_is_one_fish(self):
        """Fish 7 went up, and "7" came back: one fish that ended where it
        began, counted in neither direction."""
        rows = [
            _crossing("clip.aris", 0, 7, "Up"),
            _crossing("clip.aris", 0, "7", "Down"),
        ]
        (row,) = summarize_results([rows])
        assert (row["absolute_up"], row["absolute_down"], row["net_count"]) == (0, 0, 0)

    def test_the_same_id_in_two_recordings_is_two_fish(self):
        results = [
            [_crossing("clipA.aris", 0, 1, "Up")],
            [_crossing("clipB.aris", 1, 1, "Down")],
        ]
        assert [
            (row["Source.Name"], row["absolute_up"], row["absolute_down"])
            for row in summarize_results(results)
        ] == [("clipA.aris", 1, 0), ("clipB.aris", 0, 1)]


class TestCancelJob:
    def test_unknown_job_id_returns_false(self):
        manager = JobManager()
        assert manager.cancel_job("does-not-exist") is False

    @pytest.mark.parametrize(
        "status", [JobStatus.COMPLETED, JobStatus.FAILED, JobStatus.CANCELLED]
    )
    def test_non_cancellable_status_returns_false(self, status):
        manager = JobManager()
        job = Job(
            id="job-123", status=status, created_at=datetime(2026, 1, 1), config={}
        )
        manager._jobs["job-123"] = job
        assert manager.cancel_job("job-123") is False
        assert job.status == status

    @pytest.mark.parametrize("status", [JobStatus.PENDING, JobStatus.RUNNING])
    def test_cancellable_status_is_cancelled(self, status):
        manager = JobManager()
        job = Job(
            id="job-123", status=status, created_at=datetime(2026, 1, 1), config={}
        )
        manager._jobs["job-123"] = job
        assert manager.cancel_job("job-123") is True
        assert job.status == JobStatus.CANCELLED


class TestCreateJob:
    def test_successful_run_populates_results(self, tmp_path, monkeypatch):
        monkeypatch.setattr(
            "fisheye.runner.run_job",
            lambda config, job_id, configure_logging=True, **kwargs: _SAMPLE_RESULTS,
        )

        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path)}
        )
        job = _wait_for_terminal_status(manager, job_id)

        assert job.status == JobStatus.COMPLETED
        assert job.results == summarize_results(_SAMPLE_RESULTS)
        assert [row["Source.Name"] for row in job.results] == [
            "clipA.aris",
            "clipB.aris",
            "clipD.aris",
        ]
        assert job.error is None

    def test_run_without_a_summary_csv_still_completes(self, tmp_path, monkeypatch):
        """Regression: with "Summary CSV" switched off the run wrote no
        summary file, and the job was marked failed for that alone."""
        monkeypatch.setattr(
            "fisheye.runner.run_job",
            lambda config, job_id, configure_logging=True, **kwargs: _SAMPLE_RESULTS,
        )

        manager = JobManager()
        job_id = manager.create_job(
            {
                "input_path": str(tmp_path),
                "output_dir": str(tmp_path),
                "export_options": ["fc"],
            }
        )
        job = _wait_for_terminal_status(manager, job_id)

        assert not list(tmp_path.glob("*_summary.csv"))
        assert job.status == JobStatus.COMPLETED
        assert job.error is None
        assert len(job.results) == 3

        restored = JobManager().get_job(job_id)
        assert restored.status == JobStatus.COMPLETED
        assert restored.results == job.results

    def test_a_stray_summary_csv_does_not_make_a_job_succeed(
        self, tmp_path, monkeypatch
    ):
        def fake_run_job(config, job_id, configure_logging=True, **kwargs):
            out = Path(config["output_dir"]) / f"clip_{job_id}_summary.csv"
            out.write_text("absolute_up,absolute_down,net_count\n3,1,2\n")
            return []

        monkeypatch.setattr("fisheye.runner.run_job", fake_run_job)

        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path)}
        )
        job = _wait_for_terminal_status(manager, job_id)

        assert job.status == JobStatus.FAILED
        assert job.results is None

    @pytest.mark.parametrize("returned", [None, [], [[], []]])
    def test_nothing_processed_marks_job_failed(self, tmp_path, monkeypatch, returned):
        monkeypatch.setattr(
            "fisheye.runner.run_job",
            lambda config, job_id, configure_logging=True, **kwargs: returned,
        )

        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path)}
        )
        job = _wait_for_terminal_status(manager, job_id)

        assert job.status == JobStatus.FAILED
        assert job.error is not None
        assert job.results is None

    def test_exception_in_pipeline_marks_job_failed(self, tmp_path, monkeypatch):
        def raising_run_job(config, job_id, configure_logging=True, **kwargs):
            raise ValueError("boom")

        monkeypatch.setattr("fisheye.runner.run_job", raising_run_job)

        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path)}
        )
        job = _wait_for_terminal_status(manager, job_id)

        assert job.status == JobStatus.FAILED
        assert job.error == "boom"


class TestFolderSnapshot:
    """What the results folder held as the job ended, kept with the job."""

    ROWS = [
        {"Source.Name": "earlier.aris", "net_count": 3, "job_id": "earlier-job"},
        {"Source.Name": "clipA.aris", "net_count": 1, "job_id": "this"},
    ]

    def test_it_is_kept_and_survives_a_restart(self, tmp_path, monkeypatch):
        def fake_run_job(config, job_id, configure_logging=True, **kwargs):
            kwargs["on_folder_snapshot"](list(self.ROWS))
            return _SAMPLE_RESULTS

        monkeypatch.setattr("fisheye.runner.run_job", fake_run_job)
        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path)}
        )
        job = _wait_for_terminal_status(manager, job_id)

        assert job.folder_snapshot == self.ROWS
        assert JobManager().get_job(job_id).folder_snapshot == self.ROWS

    def test_a_job_that_was_never_given_one_has_none(self, tmp_path, monkeypatch):
        monkeypatch.setattr(
            "fisheye.runner.run_job",
            lambda config, job_id, configure_logging=True, **kwargs: _SAMPLE_RESULTS,
        )
        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path)}
        )
        _wait_for_terminal_status(manager, job_id)
        assert JobManager().get_job(job_id).folder_snapshot is None

    def test_a_failed_job_keeps_it_too(self, tmp_path, monkeypatch):
        def fake_run_job(config, job_id, configure_logging=True, **kwargs):
            kwargs["on_folder_snapshot"](list(self.ROWS))
            raise ValueError("boom")

        monkeypatch.setattr("fisheye.runner.run_job", fake_run_job)
        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path)}
        )
        job = _wait_for_terminal_status(manager, job_id)
        assert job.status == JobStatus.FAILED
        assert JobManager().get_job(job_id).folder_snapshot == self.ROWS


class TestResultsFolderErrors:
    @pytest.mark.parametrize("error", [ResultsFolderBusy, ResultsFolderNeedsAttention])
    def test_the_engines_own_words_are_shown(self, tmp_path, monkeypatch, error):
        message = "Another FishEye job is writing to this folder."

        def fake_run_job(config, job_id, configure_logging=True, **kwargs):
            raise error(message)

        monkeypatch.setattr("fisheye.runner.run_job", fake_run_job)
        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path)}
        )
        job = _wait_for_terminal_status(manager, job_id)

        assert job.status == JobStatus.FAILED
        assert job.error == message
        assert job.error_type == error.__name__


_OOM = "CUDA out of memory. Tried to allocate 2.00 GiB."


def _failed_file_events(path, error=_OOM):
    """The events fisheye sends for a file that fails all three attempts."""
    events = []
    for attempt in (1, 2, 3):
        events.append({"event": "initialized_dataloader", "filepath": path})
        events.append(
            {
                "event": "safe_execution_exception",
                "function": "_run",
                "attempt": attempt,
                "error": error,
            }
        )
    events.append(
        {
            "event": "safe_execution_failed",
            "function": "_run",
            "error": error,
            "retries": 3,
        }
    )
    return events


def _unreadable_file_events(path, cause):
    """The events fisheye sends for a file it cannot open."""
    events = []
    for attempt in (1, 2, 3):
        events.append(
            {"event": "failed_to_load_file", "filepath": path, "error": cause}
        )
        events.append(
            {
                "event": "safe_execution_exception",
                "function": "_run",
                "attempt": attempt,
                "error": f"Could not load {path}",
            }
        )
    events.append(
        {
            "event": "safe_execution_failed",
            "function": "_run",
            "error": f"Could not load {path}",
            "retries": 3,
        }
    )
    return events


class TestProgressQueueRecordsFileFailures:
    def _record(self, events):
        failures = []
        q = _ProgressQueue([], failures)
        for event in events:
            q.put(event)
        return failures, q

    def test_records_the_reason_once_retries_are_exhausted(self):
        failures, q = self._record(_failed_file_events("/data/clipA.aris"))

        # Not named: fisheye's failure events do not say which file failed,
        # and the last file seen to open is not always the one.
        assert failures == [
            {
                "file": None,
                "error": _OOM,
                "unreadable": False,
                "cause": None,
            }
        ]
        # every event still reaches the queue for the websocket stream
        assert q.qsize() == 7

    def test_names_a_file_that_was_not_tried_because_it_could_not_be_saved(self):
        failures, _ = self._record(
            [
                {
                    "event": "safe_execution_failed",
                    "function": "_run",
                    "file": "a.aris",
                    "error": "a file named a.txt is already there",
                    "retries": 0,
                }
            ]
        )

        assert failures == [
            {
                "file": "a.aris",
                "error": "a file named a.txt is already there",
                "unreadable": False,
                "cause": None,
            }
        ]

    def test_names_a_failed_file_when_the_engine_says_which_it_was(self):
        """A newer engine follows the failure with the recording's name."""
        events = _failed_file_events("/data/clipA.aris") + [
            {"event": "recording_failed", "file": "clipA.aris", "error": _OOM}
        ]
        failures = []
        q = _ProgressQueue([], failures)
        for event in events[:-1]:
            q.put(event)
        unnamed = q.summary()
        assert unnamed["file_failures"][0]["file"] is None

        q.put(events[-1])

        assert failures == [
            {"file": "clipA.aris", "error": _OOM, "unreadable": False, "cause": None}
        ]
        # Published again, and the copy a reader already held is as it was.
        named = q.summary()
        assert named["revision"] > unnamed["revision"]
        assert named["file_failures"][0]["file"] == "clipA.aris"
        assert unnamed["file_failures"][0]["file"] is None

    def test_a_name_is_not_given_to_a_failure_that_already_has_one(self):
        failures, _ = self._record(
            _unreadable_file_events("/data/broken.aris", "bad header")
            + [{"event": "recording_failed", "file": "other.aris", "error": "x"}]
        )

        assert [failure["file"] for failure in failures] == ["broken.aris"]

    def test_a_recording_tried_again_until_it_worked_is_one_file_done(self):
        """As a newer engine reports it: what went wrong on the way is in
        the log, the recording is done once, and nothing is listed as lost."""
        export_failures = []
        failures = []
        q = _ProgressQueue([], failures, export_failures=export_failures)
        for event in [
            {"event": "files_discovered", "num_files": 1},
            {"event": "initialized_dataloader", "filepath": "/data/a.aris"},
            {"event": "export_attempt_failed", "export_type": "detailed_csv"},
            {"event": "safe_execution_exception", "function": "_run", "attempt": 1},
            {"event": "initialized_dataloader", "filepath": "/data/a.aris"},
            {"event": "processed_file_stats", "file_index": 0},
        ]:
            q.put(event)

        summary = q.summary()
        assert summary["files_complete"] == 1
        assert summary["file_failures"] == []
        assert summary["export_failures"] == []
        assert failures == [] and export_failures == []

    def test_does_not_blame_the_previous_file_for_a_failure_before_opening(self):
        # fisheye validates frames and reads metadata before it logs
        # initialized_dataloader, so a failure there arrives while the last
        # file to open is still the one before.
        failures, _ = self._record(
            [
                {"event": "initialized_dataloader", "filepath": "/data/clipA.aris"},
                {"event": "no_counts"},
                {
                    "event": "safe_execution_failed",
                    "function": "_run",
                    "error": "bad header",
                    "retries": 3,
                },
            ]
        )

        assert [f["file"] for f in failures] == [None]

    def test_does_not_use_another_files_load_error_as_the_cause(self):
        failures, _ = self._record(
            [
                {
                    "event": "failed_to_load_file",
                    "filepath": "/data/clipA.aris",
                    "error": "bad header",
                },
                {
                    "event": "safe_execution_failed",
                    "function": "_run",
                    "error": "Could not load /data/clipB.aris",
                    "retries": 3,
                },
            ]
        )

        assert failures[0]["file"] == "clipB.aris"
        assert failures[0]["cause"] is None

    def test_records_the_loaders_cause_for_an_unreadable_file(self):
        failures, _ = self._record(
            _unreadable_file_events("C:\\data\\clipB.aris", "bad header")
        )

        assert failures == [
            {
                "file": "clipB.aris",
                "error": "Could not load C:\\data\\clipB.aris",
                "unreadable": True,
                "cause": "bad header",
            }
        ]

    def test_a_file_that_recovers_on_a_retry_is_not_a_failure(self):
        events = _failed_file_events("/data/clipA.aris")[:2] + [
            {"event": "initialized_dataloader", "filepath": "/data/clipA.aris"},
            {"event": "processed_file_stats", "file_index": 0, "num_counts": 1},
        ]
        failures, _ = self._record(events)

        assert failures == []

    def test_ignores_failures_of_other_wrapped_functions(self):
        failures, _ = self._record(
            [{"event": "safe_execution_failed", "function": "other", "error": "x"}]
        )

        assert failures == []

    def test_without_a_failure_list_it_only_queues(self):
        q = _ProgressQueue([])
        for event in _failed_file_events("/data/clipA.aris"):
            q.put(event)

        assert q.qsize() == 7


class TestExplainInterruptedJob:
    """Nothing about what was saved is certain after an interruption, and a
    job is never told about an output it was not asked for."""

    def test_per_file_outputs_and_summary(self):
        message = explain_interrupted_job(["summary_csv", "detailed_csv", "fc"])
        assert "Outputs that had already been written" in message
        assert "summary CSV is written at the end of a job, so it may be missing" in (
            message
        )
        assert message.endswith("Start the job again to finish it.")

    def test_summary_only(self):
        message = explain_interrupted_job(["summary_csv"])
        assert "so it may not have been saved. Check the results folder." in message
        # No per-file outputs were asked for, so none are promised.
        assert "already been written" not in message

    def test_no_summary_selected_says_nothing_about_a_summary(self):
        message = explain_interrupted_job(["detailed_csv", "mot"])
        assert "Outputs that had already been written" in message
        assert "summary" not in message.lower()

    @pytest.mark.parametrize("options", [None, [], "nonsense", 5, ["none"]])
    def test_unknown_settings_get_the_general_wording(self, options):
        message = explain_interrupted_job(options if options != "nonsense" else None)
        assert "A summary CSV, if one was selected" in message
        assert "may be missing" in message

    def test_accepts_the_enum_values_a_live_job_holds(self):
        from fisheye.enums import ExportType

        assert explain_interrupted_job(
            [ExportType.SUMMARY_CSV]
        ) == explain_interrupted_job(["summary_csv"])

    @pytest.mark.parametrize(
        "options", [["summary_csv"], ["fc"], ["summary_csv", "fc"], None]
    )
    def test_never_states_what_was_saved_as_certain(self, options):
        message = explain_interrupted_job(options)
        assert "will be missing" not in message
        assert "No output files" not in message
        assert "nothing was saved" not in message.lower()


class TestExplainNothingProcessed:
    """Each way a run can process nothing has its own message. They used to
    share "No files were processed. Output files may already exist in the
    output directory."."""

    def _failures(self, *events_per_file):
        failures = []
        q = _ProgressQueue([], failures)
        for events in events_per_file:
            for event in events:
                q.put(event)
        return failures

    def test_no_supported_files_in_folder(self, tmp_path):
        (tmp_path / "notes.txt").write_text("data")

        message, error_type = explain_nothing_processed(tmp_path, None, 0, [])

        assert error_type == "NoInputFiles"
        assert message.startswith(
            f"No ARIS (.aris) or DIDSON (.ddf) files were found in {tmp_path}"
        )
        assert "already" not in message

    def test_folder_with_upper_case_extensions(self, tmp_path):
        (tmp_path / "FILE.ARIS").write_text("data")
        (tmp_path / "OTHER.ARIS").write_text("data")

        message, error_type = explain_nothing_processed(tmp_path, None, 0, [])

        assert error_type == "NoInputFiles"
        assert "2 sonar files whose extension is not in lower case" in message
        assert "for example FILE.ARIS" in message
        assert "Rename them and run the job again." in message

    def test_upper_case_file_fisheye_would_ignore_gets_no_rename_advice(self, tmp_path):
        """Renaming it would change nothing: fisheye skips the folder."""
        (tmp_path / "Recovery").mkdir()
        (tmp_path / "Recovery" / "FILE.ARIS").write_text("data")

        message, error_type = explain_nothing_processed(tmp_path, None, 0, [])

        assert error_type == "NoInputFiles"
        assert "Rename" not in message
        assert message.startswith(
            f"No ARIS (.aris) or DIDSON (.ddf) files were found in {tmp_path}"
        )

    def test_input_folder_inside_a_hidden_folder(self, tmp_path):
        folder = tmp_path / ".sonar" / "clips"
        folder.mkdir(parents=True)
        (folder / "clipA.aris").write_text("data")
        (folder / "clipB.aris").write_text("data")

        message, error_type = explain_nothing_processed(folder, None, 0, [])

        assert error_type == "NoInputFiles"
        assert message == (
            f"No files were processed. {folder} holds 2 sonar files, but "
            "FishEye skips everything inside a folder whose name starts with "
            'a dot (".sonar"), which it treats as hidden. Move the files to '
            "another folder and run the job again."
        )

    def test_input_folder_inside_a_system_folder(self, tmp_path):
        folder = tmp_path / "Recovery"
        folder.mkdir()
        (folder / "FILE.ARIS").write_text("data")

        message, error_type = explain_nothing_processed(folder, None, 0, [])

        assert error_type == "NoInputFiles"
        assert message == (
            f"No files were processed. {folder} holds 1 sonar file, but "
            'FishEye skips everything inside a folder named "Recovery", '
            "which it treats as a system folder. Move the files to another "
            "folder and run the job again."
        )

    def test_hidden_input_folder_with_no_sonar_files(self, tmp_path):
        folder = tmp_path / ".sonar"
        folder.mkdir()
        (folder / "notes.txt").write_text("data")

        message, _ = explain_nothing_processed(folder, None, 0, [])

        assert message.startswith(
            f"No ARIS (.aris) or DIDSON (.ddf) files were found in {folder}"
        )

    def test_single_file_with_upper_case_extension(self, tmp_path):
        file = tmp_path / "FILE.ARIS"
        file.write_text("data")

        message, error_type = explain_nothing_processed(file, None, 0, [])

        assert error_type == "NoInputFiles"
        assert message.startswith("FILE.ARIS was not processed because its extension")
        assert "Rename the file to FILE.aris" in message

    def test_single_file_of_another_type(self, tmp_path):
        file = tmp_path / "notes.txt"
        file.write_text("data")

        message, error_type = explain_nothing_processed(file, None, 0, [])

        assert error_type == "NoInputFiles"
        assert message == (
            "notes.txt was not processed because it is not an ARIS (.aris) "
            "or DIDSON (.ddf) file."
        )

    def test_every_file_already_processed(self, tmp_path):
        out = tmp_path / "out"
        out.mkdir()
        for name in ("clipA", "clipB", "clipC"):
            (tmp_path / f"{name}.aris").write_text("data")
            (out / f"FCe_{name}_ID_.txt").write_text("marker")

        message, error_type = explain_nothing_processed(tmp_path, str(out), 0, [])

        assert error_type == "AllFilesSkipped"
        assert message == (
            f"Nothing was processed. All 3 recordings are already finished in {out}, "
            "so FishEye skipped them. A recording stays finished even if its "
            "result files have since been moved or deleted. To process them "
            "again, start the job again and choose Overwrite or Save to a new "
            "folder."
        )

    def test_the_one_file_already_processed(self, tmp_path):
        file = tmp_path / "clipA.aris"
        file.write_text("data")
        (tmp_path / "FCe_clipA_ID_.txt").write_text("marker")

        message, error_type = explain_nothing_processed(file, str(tmp_path), 0, [])

        assert error_type == "AllFilesSkipped"
        assert message.startswith(
            f"Nothing was processed. clipA.aris is already finished in {tmp_path}"
        )
        assert "skipped it" in message

    def test_every_attempted_file_failed_the_same_way(self, tmp_path):
        failures = self._failures(
            _failed_file_events("/data/clipA.aris"),
            _failed_file_events("/data/clipB.aris"),
        )

        message, error_type = explain_nothing_processed(tmp_path, None, 2, failures)

        assert error_type == "AllFilesFailed"
        assert message == (
            "None of the 2 files could be processed. Every file failed with "
            f"the same error: {_OOM}"
        )

    def test_every_attempted_file_failed_differently(self, tmp_path):
        failures = self._failures(
            _failed_file_events("/data/clipA.aris"),
            _unreadable_file_events("/data/clipB.aris", "bad header"),
        )

        message, error_type = explain_nothing_processed(tmp_path, None, 2, failures)

        assert error_type == "AllFilesFailed"
        assert message.startswith(
            f"None of the 2 files could be processed. The first error was: {_OOM}"
        )

    def test_first_error_is_reported_against_the_file_it_belongs_to(self, tmp_path):
        # The first file gave no reason; the reason shown is the second's,
        # so the file named beside it must be the second too.
        failures = [
            {"file": "clipA.aris", "error": "", "unreadable": False, "cause": None},
            {"file": "clipB.aris", "error": _OOM, "unreadable": False, "cause": None},
        ]

        message, _ = explain_nothing_processed(tmp_path, None, 2, failures)

        assert f"The first error (on clipB.aris) was: {_OOM}" in message
        assert "clipA.aris" not in message

    def test_first_error_is_left_unnamed_when_its_file_is_unknown(self, tmp_path):
        failures = [
            {"file": "clipA.aris", "error": "", "unreadable": False, "cause": None},
            {"file": None, "error": _OOM, "unreadable": False, "cause": None},
        ]

        message, _ = explain_nothing_processed(tmp_path, None, 2, failures)

        assert f"The first error was: {_OOM}" in message
        assert "clipA.aris" not in message

    def test_the_one_file_failed(self, tmp_path):
        failures = self._failures(_failed_file_events("/data/clipA.aris"))

        message, _ = explain_nothing_processed(tmp_path, None, 1, failures)

        assert message == f"The file could not be processed: {_OOM}"

    def test_the_one_file_could_not_be_read(self, tmp_path):
        failures = self._failures(
            _unreadable_file_events("/data/clipA.aris", "bad header")
        )

        message, _ = explain_nothing_processed(tmp_path, None, 1, failures)

        assert message == (
            "clipA.aris could not be processed: the file could not be read "
            "(bad header)"
        )

    def test_failures_with_no_recorded_reason_point_to_the_log(self, tmp_path):
        message, error_type = explain_nothing_processed(tmp_path, None, 3, [])

        assert error_type == "AllFilesFailed"
        assert message == (
            "None of the 3 files could be processed. See the log for the "
            "reason given for each file."
        )

    def test_a_long_multi_line_error_is_kept_to_one_bounded_line(self, tmp_path):
        failures = self._failures(
            _failed_file_events("/data/clipA.aris", "boom\n  " + "x" * 5000)
        )

        message, _ = explain_nothing_processed(tmp_path, None, 1, failures)

        assert "\n" not in message
        assert len(message) < 700

    def test_unexplained_empty_run_says_so(self, tmp_path):
        # a supported file that is neither skipped nor attempted
        (tmp_path / "clipA.aris").write_text("data")

        message, error_type = explain_nothing_processed(tmp_path, None, 0, [])

        assert error_type == "NothingProcessed"
        assert "did not report why" in message


class TestNothingProcessedEndToEnd:
    def _run(self, tmp_path, monkeypatch, fake_run_job):
        monkeypatch.setattr("fisheye.runner.run_job", fake_run_job)
        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path)}
        )
        return _wait_for_terminal_status(manager, job_id)

    def test_all_files_failing_reports_the_pipelines_error(self, tmp_path, monkeypatch):
        """What an unsupported GPU looked like (#167): every file failed its
        retries and the job said only "No files were processed. Output files
        may already exist in the output directory."."""

        def fake_run_job(config, job_id, configure_logging=True, **kwargs):
            from fisheye.common.logging import progress_queue

            q = progress_queue.get()
            for name in ("clipA.aris", "clipB.aris"):
                for event in _failed_file_events(f"/data/{name}"):
                    q.put(event)
            return [[], []]

        job = self._run(tmp_path, monkeypatch, fake_run_job)

        assert job.status == JobStatus.FAILED
        assert job.error_type == "AllFilesFailed"
        assert job.error == (
            "None of the 2 files could be processed. Every file failed with "
            f"the same error: {_OOM}"
        )
        assert JobManager().get_job(job.id).error == job.error

    def test_empty_folder_reports_no_input_files(self, tmp_path, monkeypatch):
        job = self._run(tmp_path, monkeypatch, lambda *a, **k: [])

        assert job.status == JobStatus.FAILED
        assert job.error_type == "NoInputFiles"
        assert "No ARIS (.aris) or DIDSON (.ddf) files were found" in job.error

    def test_all_skipped_reports_existing_results(self, tmp_path, monkeypatch):
        (tmp_path / "clipA.aris").write_text("data")
        (tmp_path / "FCe_clipA_ID_.txt").write_text("marker")

        job = self._run(tmp_path, monkeypatch, lambda *a, **k: [])

        assert job.status == JobStatus.FAILED
        assert job.error_type == "AllFilesSkipped"
        assert "clipA.aris is already finished" in job.error

    def test_failure_reasons_never_reach_the_telemetry_payload(
        self, tmp_path, monkeypatch
    ):
        from fisheye_ui.job_manager import build_telemetry_payload

        def fake_run_job(config, job_id, configure_logging=True, **kwargs):
            from fisheye.common.logging import progress_queue

            q = progress_queue.get()
            for event in _unreadable_file_events("/data/secret_site.aris", "bad"):
                q.put(event)
            return [[]]

        job = self._run(tmp_path, monkeypatch, fake_run_job)
        payload = json.dumps(build_telemetry_payload(job).model_dump(), default=str)

        assert job.file_failures[0]["file"] == "secret_site.aris"
        assert "secret_site" not in payload
        assert '"error_type": "AllFilesFailed"' in payload


def _export_failed(export_type, error="[Errno 13] Permission denied: '/out/x'"):
    return {"event": "export_failed", "export_type": export_type, "error": error}


def _mixed_job_events():
    """Two files skipped, then three attempted: one succeeds, one fails
    every attempt, one cannot be read."""
    return [
        {"event": "FC_txt_exists_already", "file": "old1.aris"},
        {"event": "FC_txt_exists_already", "file": "old2.aris"},
        {"event": "files_discovered", "num_files": 3},
        {"event": "initialized_dataloader", "filepath": "/data/clipA.aris"},
        {"event": "processed_file_stats", "file_index": 0, "num_counts": 3},
        *_failed_file_events("/data/clipB.aris"),
        *_unreadable_file_events("/data/clipC.aris", "unpack requires a buffer"),
        {"event": "job_finished", "duration_sec": 12.3},
    ]


_MIXED_JOB_SUMMARY = {
    "files_total": 3,
    "files_complete": 1,
    "files_skipped": 2,
    "folder_finished": 0,
    "folder_unknown_counts": 0,
    "echotastic_kept": 0,
    "record_waiting": False,
    "job_finished": True,
    "file_failures": [
        {"file": None, "error": _OOM, "unreadable": False, "cause": None},
        {
            "file": "clipC.aris",
            "error": "Could not load /data/clipC.aris",
            "unreadable": True,
            "cause": "unpack requires a buffer",
        },
    ],
    "export_failures": [],
}


def _without_revision(summary):
    return {k: v for k, v in summary.items() if k != "revision"}


class TestProgressQueueKeepsASummary:
    """The page used to add up the events it happened to receive, so one
    that reloaded part-way through showed part of the picture. The queue
    now keeps the totals itself, whoever reads the events afterwards."""

    def _queue(self):
        return _ProgressQueue([], [], [], {})

    def test_starts_empty_at_revision_zero(self):
        assert self._queue().summary() == {
            "revision": 0,
            "files_total": 0,
            "files_complete": 0,
            "files_skipped": 0,
            "folder_finished": 0,
            "folder_unknown_counts": 0,
            "echotastic_kept": 0,
            "record_waiting": False,
            "job_finished": False,
            "file_failures": [],
            "export_failures": [],
        }

    def test_keeps_what_the_folder_already_held(self):
        q = self._queue()
        q.put({"event": "folder_counts_unknown", "finished": 125, "unknown": 12})
        summary = q.summary()
        assert summary["folder_finished"] == 125
        assert summary["folder_unknown_counts"] == 12
        assert summary["revision"] == 1

    def test_says_while_rows_for_the_record_file_are_waiting(self):
        q = self._queue()
        assert q.summary()["record_waiting"] is False
        q.put({"event": "processed_files_record_not_written", "rows_waiting": 1})
        assert q.summary()["record_waiting"] is True
        # The file was closed and the rows went in.
        q.put({"event": "processed_files_record_written"})
        assert q.summary()["record_waiting"] is False
        # Still waiting when the job ended.
        q.put({"event": "processed_files_record_incomplete", "rows_missing": 2})
        assert q.summary()["record_waiting"] is True

    def test_counts_each_kept_echotastic_file_once(self):
        q = self._queue()
        reason = "it has been changed since FishEye wrote it"
        # The engine tries a recording again when putting it in place fails.
        q.put({"event": "echotastic_file_kept", "file": "a.aris", "reason": reason})
        q.put({"event": "echotastic_file_kept", "file": "a.aris", "reason": reason})
        q.put({"event": "echotastic_file_kept", "file": "b.aris", "reason": reason})
        assert q.summary()["echotastic_kept"] == 2

    def test_records_what_happened_to_each_file(self):
        q = self._queue()
        for event in _mixed_job_events():
            q.put(event)

        assert _without_revision(q.summary()) == _MIXED_JOB_SUMMARY

    def test_does_not_depend_on_anyone_reading_the_events(self):
        q = self._queue()
        for event in _mixed_job_events():
            q.put(event)
        while not q.empty():
            q.get()

        assert _without_revision(q.summary()) == _MIXED_JOB_SUMMARY

    def test_a_file_with_no_fish_counts_as_complete(self):
        q = self._queue()
        q.put({"event": "no_counts", "file_path": "/data/clip.aris", "file_index": 0})

        assert q.summary()["files_complete"] == 1

    def test_records_outputs_that_could_not_be_saved(self):
        q = self._queue()
        q.put({"event": "initialized_dataloader", "filepath": "/data/clipA.aris"})
        q.put(_export_failed("fc"))

        assert q.summary()["export_failures"] == [
            {
                "export_type": "fc",
                "file": "clipA.aris",
                "error": "[Errno 13] Permission denied: '/out/x'",
            }
        ]

    def test_a_missing_completion_event_leaves_the_total_to_go_on(self):
        """fisheye sometimes leaves out a file's completion event. The page
        allows for that from the total and the failures (deriveFileCounts),
        so those have to be right even when files_complete is short."""
        q = self._queue()
        q.put({"event": "files_discovered", "num_files": 2})
        q.put({"event": "processed_file_stats", "file_index": 0, "num_counts": 1})
        q.put({"event": "job_finished", "duration_sec": 3})

        summary = q.summary()
        assert summary["files_total"] == 2
        assert summary["files_complete"] == 1
        assert summary["file_failures"] == []
        assert summary["job_finished"] is True

    def test_revision_goes_up_with_every_change_and_never_down(self):
        q = self._queue()
        revisions = [q.summary()["revision"]]
        for event in _mixed_job_events():
            q.put(event)
            revisions.append(q.summary()["revision"])

        assert revisions == sorted(revisions)
        assert revisions[-1] > revisions[0]
        # Every change to the content came with a higher revision.
        q2 = self._queue()
        seen = {}
        for event in _mixed_job_events():
            q2.put(event)
            summary = q2.summary()
            content = json.dumps(_without_revision(summary), sort_keys=True)
            assert seen.setdefault(summary["revision"], content) == content

    def test_revision_stays_put_when_nothing_in_the_summary_changed(self):
        q = self._queue()
        q.put({"event": "files_discovered", "num_files": 2})
        before = q.summary()["revision"]
        q.put({"event": "initialized_tracker"})
        q.put({"event": "Progress: 50.0% (5/10)", "level": "debug"})
        q.put({"event": "exported_fc_txt", "output_dir": "/out/FCe_clip_ID_.txt"})
        q.put("not a dict")

        assert q.summary()["revision"] == before

    def test_summary_is_a_copy(self):
        q = self._queue()
        for event in _failed_file_events("/data/clip.aris"):
            q.put(event)
        summary = q.summary()
        summary["file_failures"][0]["error"] = "changed"
        summary["file_failures"].clear()

        assert q.summary()["file_failures"][0]["error"] == _OOM

    def test_reading_the_summary_never_waits_for_an_event_being_recorded(self):
        """The summary is read on the server's event loop (GET /jobs/{id},
        cancelling, the progress stream). If reading it waited for the
        job's thread, anything slow in recording an event - a results
        drive that has stopped answering, say - would stall every request
        the server has, for every job."""
        q = self._queue()
        q.put({"event": "files_discovered", "num_files": 2})
        recording, release = threading.Event(), threading.Event()
        real = q._record_export_outcome

        def stuck(item):
            recording.set()
            release.wait(10)
            real(item)

        q._record_export_outcome = stuck
        writer = threading.Thread(
            target=q.put, args=({"event": "processed_file_stats"},), daemon=True
        )
        writer.start()
        assert recording.wait(5)

        read = []
        reader = threading.Thread(target=lambda: read.append(q.summary()), daemon=True)
        reader.start()
        reader.join(2)
        try:
            assert not reader.is_alive(), "summary() waited for the event in progress"
            # The last summary that was complete: the event still being
            # recorded is not in it yet.
            assert read[0]["revision"] == 1
            assert read[0]["files_total"] == 2
            assert read[0]["files_complete"] == 0
        finally:
            release.set()
            writer.join(5)
        assert q.summary()["files_complete"] == 1
        assert q.summary()["revision"] == 2

    def test_events_recorded_from_several_threads_are_all_counted(self):
        q = self._queue()
        threads = [
            threading.Thread(
                target=lambda: [
                    q.put({"event": "processed_file_stats"}) for _ in range(200)
                ]
            )
            for _ in range(4)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()

        assert q.summary()["files_complete"] == 800
        assert q.summary()["revision"] == 800

    def test_works_without_lists_to_record_failures_in(self):
        q = _ProgressQueue([])
        for event in _mixed_job_events():
            q.put(event)

        summary = q.summary()
        assert summary["files_total"] == 3
        assert summary["file_failures"] == []


class TestJobSummaryEndToEnd:
    def _run(self, tmp_path, monkeypatch, events, results):
        def fake_run_job(config, job_id, configure_logging=True, **kwargs):
            from fisheye.common.logging import progress_queue

            q = progress_queue.get()
            for event in events:
                q.put(event)
            return results

        monkeypatch.setattr("fisheye.runner.run_job", fake_run_job)
        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path)}
        )
        return _wait_for_terminal_status(manager, job_id)

    def _mixed(self, tmp_path, monkeypatch):
        results = [[_crossing("clipA.aris", 0, 1, "Up")], [], []]
        return self._run(tmp_path, monkeypatch, _mixed_job_events(), results)

    def test_a_finished_job_has_its_summary(self, tmp_path, monkeypatch):
        job = self._mixed(tmp_path, monkeypatch)

        assert job.status == JobStatus.COMPLETED
        assert _without_revision(job_summary(job)) == _MIXED_JOB_SUMMARY

    def test_the_summary_is_saved_and_reloaded(self, tmp_path, monkeypatch):
        job = self._mixed(tmp_path, monkeypatch)
        saved = job_summary(job)

        reloaded = JobManager().get_job(job.id)

        assert reloaded is not job
        assert job_summary(reloaded) == saved
        assert saved["revision"] > 0

    def test_the_summary_never_reaches_the_telemetry_payload(
        self, tmp_path, monkeypatch
    ):
        from fisheye_ui.job_manager import build_telemetry_payload

        events = [
            {"event": "files_discovered", "num_files": 2},
            {"event": "initialized_dataloader", "filepath": "/data/clipA.aris"},
            {"event": "processed_file_stats", "file_index": 0, "num_counts": 3},
            *_unreadable_file_events("/data/secret_site.aris", "private cause"),
            {"event": "job_finished", "duration_sec": 1},
        ]
        results = [[_crossing("clipA.aris", 0, 1, "Up")], []]
        job = self._run(tmp_path, monkeypatch, events, results)
        payload = json.dumps(build_telemetry_payload(job).model_dump(), default=str)

        assert job_summary(job)["file_failures"][0]["file"] == "secret_site.aris"
        assert "secret_site" not in payload
        assert "private cause" not in payload
        assert "file_failures" not in payload
        assert "files_skipped" not in payload

    def test_a_record_from_before_summaries_reloads_without_one(self, isolated_dirs):
        manager = JobManager()
        job = Job(
            id="job-old",
            status=JobStatus.COMPLETED,
            created_at=datetime(2026, 1, 1),
            config={},
        )
        manager._persist(job)
        path = isolated_dirs["jobs_dir"] / "job-old.json"
        record = json.loads(path.read_text())
        assert record.pop("summary") is None
        path.write_text(json.dumps(record))

        assert job_summary(JobManager().get_job("job-old")) is None

    def test_a_cancelled_job_keeps_what_it_had_counted(self, tmp_path, monkeypatch):
        started = threading.Event()

        def fake_run_job(config, job_id, configure_logging=True, **kwargs):
            from fisheye.common.logging import progress_queue

            q = progress_queue.get()
            q.put({"event": "files_discovered", "num_files": 4})
            q.put({"event": "processed_file_stats", "file_index": 0})
            started.set()
            while True:
                time.sleep(0.01)

        monkeypatch.setattr("fisheye.runner.run_job", fake_run_job)
        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path)}
        )
        assert started.wait(5)
        manager.cancel_job(job_id)
        job = _wait_for_terminal_status(manager, job_id)

        reloaded = job_summary(JobManager().get_job(job.id))
        assert reloaded["files_total"] == 4
        assert reloaded["files_complete"] == 1
        assert reloaded["job_finished"] is False


class TestProgressQueueRecordsExportOutcomes:
    def test_stream_and_summary_agree_even_when_a_viewer_missed_the_loader(self):
        q = _ProgressQueue([], [], [], {})
        q.put({"event": "initialized_dataloader", "filepath": "/data/clip.aris"})
        q.get_nowait()  # consumed by another viewer
        q.put(_export_failed("fc"))
        q.put(_export_failed("summary_csv"))
        assert [q.get_nowait()["source_file"] for _ in range(2)] == ["clip.aris", None]
        snapshot = q.summary()
        assert [f["file"] for f in snapshot["export_failures"]] == ["clip.aris", None]
        assert q.summary(since=snapshot["revision"]) is None

    def test_repeated_mot_writes_count_once(self):
        _, saved = self._record(
            [{"event": "exported_mot_txt", "output_dir": "/out/clip.txt"}] * 3
        )
        assert saved == {"mot": 1}

    def _record(self, events):
        failures, saved = [], {}
        q = _ProgressQueue([], [], failures, saved)
        for event in events:
            q.put(event)
        return failures, saved

    def test_counts_saved_outputs_by_type(self):
        _, saved = self._record(
            [
                {"event": "exported_detailed_csv", "output_dir": "/out/a.csv"},
                {"event": "exported_fc_txt", "output_dir": "/out/FCe_a_ID_.txt"},
                {"event": "exported_detailed_csv", "output_dir": "/out/b.csv"},
                {"event": "exported_summary_csv", "output_dir": "/out/s.csv"},
            ]
        )

        assert saved == {"detailed_csv": 2, "fc": 1, "summary_csv": 1}

    def test_records_a_failed_export_against_the_file_being_processed(self):
        failures, saved = self._record(
            [
                {"event": "initialized_dataloader", "filepath": "/data/clipA.aris"},
                {"event": "exported_detailed_csv", "output_dir": "/out/a.csv"},
                _export_failed("fc"),
            ]
        )

        assert failures == [
            {
                "export_type": "fc",
                "file": "clipA.aris",
                "error": "[Errno 13] Permission denied: '/out/x'",
            }
        ]
        assert saved == {"detailed_csv": 1}

    def test_a_failed_summary_csv_belongs_to_no_single_file(self):
        failures, _ = self._record(
            [
                {"event": "initialized_dataloader", "filepath": "/data/clipA.aris"},
                _export_failed("summary_csv"),
            ]
        )

        assert failures[0]["file"] is None

    def test_reads_the_export_type_from_fisheyes_enum(self):
        from fisheye.enums import ExportType

        failures, _ = self._record([_export_failed(ExportType.DETAILED_CSV)])

        assert failures[0]["export_type"] == "detailed_csv"

    def test_real_fisheye_export_failure_is_recorded(self, tmp_path):
        """Drives fisheye's own save_to_disk into a write failure, to check
        the event it logs is the one recorded here."""
        import structlog
        from fisheye.common.logging import _route_to_progress_queue, progress_queue
        from fisheye.enums import ExportType
        from fisheye.export import save_to_disk

        failures, saved = [], {}
        q = _ProgressQueue([], [], failures, saved)
        missing_dir = tmp_path / "unplugged-drive" / "out"

        old_config = structlog.get_config()
        structlog.configure(
            processors=[
                _route_to_progress_queue,
                structlog.processors.KeyValueRenderer(),
            ],
            logger_factory=structlog.ReturnLoggerFactory(),
            cache_logger_on_first_use=False,
        )
        token = progress_queue.set(q)
        try:
            save_to_disk(
                [[_crossing("clipA.aris", 0, 1, "Up")]],
                str(missing_dir),
                export_types=[ExportType.SUMMARY_CSV],
                job_id="job-123",
                distance_offset=0.0,
                upstream_direction="left",
            )
        finally:
            progress_queue.reset(token)
            structlog.configure(**old_config)

        assert saved == {}
        assert len(failures) == 1
        assert failures[0]["export_type"] == "summary_csv"
        assert "No such file or directory" in failures[0]["error"]


def _sample_crossings():
    """Two fish in one clip, as fisheye hands them to its exporters (the
    sample its own exporter tests use)."""
    import numpy as np
    from fisheye.configs.datasets import ARISMetadata

    metadata = ARISMetadata(
        xdim=773,
        ydim=1568,
        image_meter_width=11.368606870117187,
        image_meter_height=23.060770468749997,
        pixel_meter_size=0.014707124023437499,
        x_meter_start=np.float64(-5.681702232746064),
        x_meter_stop=np.float64(5.686904637371122),
        y_meter_start=np.float64(23.8129820801439),
        y_meter_stop=np.float64(0.7522116113939034),
        sampleperiod=20,
        soundspeed=1470.71240234375,
        windowstart=0.7890372276306152,
        windowlength=10,
        samplesperbeam=1565,
        BeamCount=48,
        thesystemtype=2,
        numframes=500,
        largelens=0,
        unwarped_shape=(0, 0),
        beam_width_data=None,
        cycleperiod=3000,
        framerate=12.5,
    )

    def row(frame, track, direction, coords, length):
        return {
            "Source.Name": "2025-06-13_000000.aris",
            "file_index": 0,
            "Source.Path": "/tmp/2025-06-13_000000.aris",
            "Frame#": frame,
            "ID": track,
            "Dir": direction,
            "R (m)": 17,
            "Theta": 1.7,
            "global_coords_px": coords,
            "L(cm)": length,
            "bbox": [np.float64(v) for v in (0.471, 0.374, 0.06, 0.01)],
            "metadata": metadata,
        }

    return [
        [
            row(1, 1, "Up", [[466, 588], [502, 604]], 60),
            row(2, 2, "Down", [[600, 700], [703, 826]], 80),
        ]
    ]


class TestProgressQueueRecordsWrittenFiles:
    """What a job's downloads offer is decided from this record (see
    fisheye_ui/job_outputs.py)."""

    def _queue(self):
        output_files = []
        return _ProgressQueue([], [], [], {}, output_files), output_files

    def test_a_predictions_file_is_the_jobs_but_not_an_export(self, tmp_path):
        """It is offered among the downloads, in its own folder, and is not
        counted with the export options the user ticked."""
        exports_saved = {}
        output_files = []
        q = _ProgressQueue([], [], [], exports_saved, output_files)
        predictions = tmp_path / "fisheye_predictions" / "job" / "clipA.aris.json"
        predictions.parent.mkdir(parents=True)
        predictions.write_text("{}")

        q.put({"event": "exported_predictions", "output_dir": str(predictions)})

        assert [(f["path"], f["type"]) for f in output_files] == [
            (str(predictions), "predictions")
        ]
        assert exports_saved == {}

        job = Job(
            id="job",
            status=JobStatus.COMPLETED,
            created_at=datetime(2026, 1, 1),
            config={},
            output_dir=str(tmp_path),
            output_files=output_files,
        )
        [owned] = job_outputs(job).files
        assert owned.name == "fisheye_predictions/job/clipA.aris.json"

    def test_records_each_file_with_its_type_size_and_time(self, tmp_path):
        q, output_files = self._queue()
        fc = tmp_path / "FCe_clipA_ID_.txt"
        fc.write_text("fc file")
        summary = tmp_path / "20260101_job_summary.csv"
        # Bytes, not text: Windows would write the line ending as two.
        summary.write_bytes(b"a,b\n")

        q.put({"event": "exported_fc_txt", "output_dir": str(fc)})
        q.put({"event": "exported_summary_csv", "output_dir": summary})

        assert output_files == [
            {
                "path": str(fc),
                "type": "fc",
                "size": 7,
                "mtime_ns": fc.stat().st_mtime_ns,
            },
            {
                "path": str(summary),
                "type": "summary_csv",
                "size": 4,
                "mtime_ns": summary.stat().st_mtime_ns,
            },
        ]

    def test_a_file_written_again_is_recorded_once_as_it_is_now(self, tmp_path):
        """A file that fails after its outputs were written is retried,
        and writes them again."""
        q, output_files = self._queue()
        fc = tmp_path / "FCe_clipA_ID_.txt"
        fc.write_text("first attempt")
        q.put({"event": "exported_fc_txt", "output_dir": str(fc)})
        fc.write_text("second attempt, longer")
        q.put({"event": "exported_fc_txt", "output_dir": str(fc)})

        assert [f["size"] for f in output_files] == [len("second attempt, longer")]

    def test_a_relative_path_is_recorded_in_full(self, tmp_path, monkeypatch):
        q, output_files = self._queue()
        (tmp_path / "out").mkdir()
        (tmp_path / "out" / "FCe_clipA_ID_.txt").write_text("fc")
        monkeypatch.chdir(tmp_path)

        q.put({"event": "exported_fc_txt", "output_dir": "out/FCe_clipA_ID_.txt"})

        assert Path(output_files[0]["path"]).is_absolute()
        assert Path(output_files[0]["path"]).samefile(
            tmp_path / "out" / "FCe_clipA_ID_.txt"
        )

    @pytest.mark.parametrize("reported", [None, "", "/nowhere/FCe_x_ID_.txt"])
    def test_a_file_that_cannot_be_found_is_not_recorded(self, reported):
        q, output_files = self._queue()
        saved = {}
        q2 = _ProgressQueue([], [], [], saved, output_files)

        q.put({"event": "exported_fc_txt", "output_dir": reported})
        q2.put({"event": "exported_fc_txt", "output_dir": reported})

        assert output_files == []
        # It still counts as an output fisheye reported saving.
        assert saved == {"fc": 1}

    def test_a_failed_write_records_nothing(self, tmp_path):
        q, output_files = self._queue()
        (tmp_path / "half.csv").write_text("half a fi")
        q.put(_export_failed("detailed_csv"))

        assert output_files == []

    def test_works_without_a_list_to_record_in(self, tmp_path):
        saved = {}
        q = _ProgressQueue([], [], [], saved)
        fc = tmp_path / "FCe_clipA_ID_.txt"
        fc.write_text("fc")

        q.put({"event": "exported_fc_txt", "output_dir": str(fc)})

        assert saved == {"fc": 1}


class TestRealExportersReportTheFileTheyWrote:
    def test_every_export_event_carries_the_path_of_the_file(self, tmp_path):
        """The record of a job's files rests on fisheye's export events
        carrying the path of the file written, in the field it calls
        output_dir. This runs the real exporters, so a change to that in
        fisheye fails here and not silently in someone's Downloads."""
        from fisheye.common.logging import progress_queue as pq_var
        from fisheye.common.logging import setup_logging
        from fisheye.enums import ExportType
        from fisheye.export import MOTExporter, save_to_disk

        output_files, failures, saved = [], [], {}
        q = _ProgressQueue([], [], failures, saved, output_files)
        setup_logging(file_logging=False)
        token = pq_var.set(q)
        try:
            save_to_disk(
                _sample_crossings(),
                str(tmp_path),
                [
                    ExportType.SUMMARY_CSV,
                    ExportType.DETAILED_CSV,
                    ExportType.FC,
                    ExportType.ECHOTASTIC,
                    ExportType.XML,
                ],
                "job-xyz",
                0.0,
                "left",
            )
            MOTExporter(output_dir=str(tmp_path), filename="2025-06-13_000000").export(
                [{"frame": 1, "id": 1, "bb_left": 1, "bb_top": 2, "conf": 0.9}]
            )
        finally:
            pq_var.reset(token)

        assert failures == []
        recorded = {f["type"]: f for f in output_files}
        assert sorted(recorded) == [
            "detailed_csv",
            "echotastic",
            "fc",
            "mot",
            "summary_csv",
            "xml",
        ]
        assert len(output_files) == 6
        for record in output_files:
            path = Path(record["path"])
            assert path.is_file()
            assert path.parent.samefile(tmp_path)
            assert record["size"] == path.stat().st_size > 0
            assert record["mtime_ns"] == path.stat().st_mtime_ns
        # Every file the exporters left in the folder is accounted for.
        assert sorted(Path(f["path"]).name for f in output_files) == sorted(
            p.name for p in tmp_path.iterdir()
        )
        # The two the job's ID is in, which is all an older record can offer.
        assert "job-xyz" in Path(recorded["summary_csv"]["path"]).name
        assert "job-xyz" in Path(recorded["detailed_csv"]["path"]).name


class TestOutputFilesEndToEnd:
    def _run(self, tmp_path, monkeypatch, fake_run_job):
        monkeypatch.setattr("fisheye.runner.run_job", fake_run_job)
        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path / "out")}
        )
        return _wait_for_terminal_status(manager, job_id)

    def test_a_job_records_what_it_wrote_and_its_settings_file(
        self, tmp_path, monkeypatch
    ):
        def fake_run_job(config, job_id, configure_logging=True, **kwargs):
            from fisheye.common.logging import progress_queue

            q = progress_queue.get()
            fc = Path(config["output_dir"]) / "FCe_clipA_ID_.txt"
            fc.write_text("fc file")
            q.put({"event": "exported_fc_txt", "output_dir": str(fc)})
            return [[_crossing("clipA.aris", 0, 1, "Up")]]

        job = self._run(tmp_path, monkeypatch, fake_run_job)

        assert job.status == JobStatus.COMPLETED
        assert [(Path(f["path"]).name, f["type"]) for f in job.output_files] == [
            (f"{job.id}_params.json", "settings"),
            ("FCe_clipA_ID_.txt", "fc"),
        ]
        assert JobManager().get_job(job.id).output_files == job.output_files

    def test_a_job_that_saved_nothing_has_an_empty_list_not_a_missing_one(
        self, tmp_path, monkeypatch
    ):
        """Its settings file aside: the point is that the list exists, so
        its downloads never fall back to the rule for older records."""
        monkeypatch.setattr(
            job_manager_module, "_write_params_json", lambda *args: None
        )

        def fake_run_job(config, job_id, configure_logging=True, **kwargs):
            from fisheye.common.logging import progress_queue

            q = progress_queue.get()
            q.put(_export_failed("fc"))
            return [[_crossing("clipA.aris", 0, 1, "Up")]]

        job = self._run(tmp_path, monkeypatch, fake_run_job)

        assert job.error_type == "ExportFailed"
        assert job.output_files == []
        assert JobManager().get_job(job.id).output_files == []


class TestExportOutcomesEndToEnd:
    def _run(self, tmp_path, monkeypatch, events, results=None):
        def fake_run_job(config, job_id, configure_logging=True, **kwargs):
            from fisheye.common.logging import progress_queue

            q = progress_queue.get()
            for event in events:
                q.put(event)
            return results if results is not None else _SAMPLE_RESULTS

        monkeypatch.setattr("fisheye.runner.run_job", fake_run_job)
        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path)}
        )
        return _wait_for_terminal_status(manager, job_id)

    def test_mixed_outcome_completes_and_lists_what_failed(self, tmp_path, monkeypatch):
        job = self._run(
            tmp_path,
            monkeypatch,
            [
                {"event": "initialized_dataloader", "filepath": "/data/clipA.aris"},
                {"event": "exported_detailed_csv", "output_dir": "/out/a.csv"},
                _export_failed("fc"),
            ],
        )

        assert job.status == JobStatus.COMPLETED
        assert job.error is None
        assert job.exports_saved == {"detailed_csv": 1}
        assert [f["export_type"] for f in job.export_failures] == ["fc"]

        restored = JobManager().get_job(job.id)
        assert restored.export_failures == job.export_failures
        assert restored.exports_saved == job.exports_saved

    def test_nothing_saved_fails_the_job_with_the_write_error(
        self, tmp_path, monkeypatch
    ):
        job = self._run(
            tmp_path,
            monkeypatch,
            [
                {"event": "initialized_dataloader", "filepath": "/data/clipA.aris"},
                _export_failed("detailed_csv", "[Errno 28] No space left on device"),
                _export_failed("fc", "[Errno 28] No space left on device"),
            ],
            results=[[_crossing("clipA.aris", 0, 1, "Up")]],
        )

        assert job.status == JobStatus.FAILED
        assert job.error_type == "ExportFailed"
        assert job.error == (
            f"FishEye processed 1 file but could not save any results to {tmp_path}. "
            "The first error was: [Errno 28] No space left on device"
        )
        # the counts were still worked out
        assert job.results[0]["absolute_up"] == 1

    def test_no_export_events_at_all_still_completes(self, tmp_path, monkeypatch):
        job = self._run(tmp_path, monkeypatch, [])

        assert job.status == JobStatus.COMPLETED
        assert job.export_failures == []


class TestExplainNothingSaved:
    def test_counts_files_and_quotes_the_first_error(self):
        failures = [
            {"export_type": "fc", "file": "a.aris", "error": ""},
            {"export_type": "fc", "file": "b.aris", "error": "disk full"},
        ]

        assert explain_nothing_saved(4, "/data/out", failures) == (
            "FishEye processed 4 files but could not save any results to "
            "/data/out. The first error was: disk full"
        )

    def test_without_an_error_text(self):
        assert explain_nothing_saved(
            1, "/data/out", [{"export_type": "fc", "file": None, "error": ""}]
        ) == ("FishEye processed 1 file but could not save any results to /data/out.")


class _FailingEngineImport(importlib.abc.MetaPathFinder):
    """Makes `from fisheye.runner import run_job` raise, the way a packaged
    build missing a module does. Optionally runs a callback first, to
    simulate something happening while the import is in progress."""

    def __init__(self, exc, before_raise=None):
        self.exc = exc
        self.before_raise = before_raise

    def find_spec(self, fullname, path=None, target=None):
        if fullname != "fisheye.runner":
            return None
        if self.before_raise is not None:
            self.before_raise()
        raise self.exc


@pytest.fixture
def break_engine_import(monkeypatch):
    def _break(exc, before_raise=None):
        # Importing it for real first means monkeypatch restores a working
        # module afterwards, instead of leaving it missing for later tests.
        import fisheye.runner  # noqa: F401

        monkeypatch.delitem(sys.modules, "fisheye.runner")
        finder = _FailingEngineImport(exc, before_raise)
        monkeypatch.setattr(sys, "meta_path", [finder, *sys.meta_path])

    return _break


class TestEngineLoadFailure:
    """Regression: a worker that could not import fisheye.runner used to die
    silently and leave its job PENDING forever."""

    def test_missing_module_fails_job_and_names_it(self, tmp_path, break_engine_import):
        break_engine_import(
            ModuleNotFoundError("No module named 'tomli._parser'", name="tomli._parser")
        )

        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path)}
        )
        job = _wait_for_terminal_status(manager, job_id)

        assert job.status == JobStatus.FAILED
        assert job.finished_at is not None
        assert job.error_type == "ModuleNotFoundError"
        assert "processing engine could not be loaded" in job.error
        assert "'tomli._parser'" in job.error
        assert "No module named 'tomli._parser'" in job.error

    def test_failure_survives_reload_from_disk(self, tmp_path, break_engine_import):
        break_engine_import(
            ModuleNotFoundError("No module named 'tomli._parser'", name="tomli._parser")
        )

        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path)}
        )
        job = _wait_for_terminal_status(manager, job_id)

        restored = JobManager().get_job(job_id)
        assert restored.status == JobStatus.FAILED
        assert restored.error == job.error
        assert restored.error_type == "ModuleNotFoundError"
        assert restored.finished_at == job.finished_at

    def test_other_load_errors_also_fail_the_job(self, tmp_path, break_engine_import):
        # e.g. a native library that is present but will not load
        break_engine_import(OSError("DLL load failed while importing _C"))

        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path)}
        )
        job = _wait_for_terminal_status(manager, job_id)

        assert job.status == JobStatus.FAILED
        assert job.error_type == "OSError"
        assert "DLL load failed while importing _C" in job.error

    def test_job_cancelled_before_it_runs_stays_cancelled(
        self, tmp_path, break_engine_import
    ):
        break_engine_import(ModuleNotFoundError("No module named 'x'", name="x"))

        manager = JobManager()
        job = Job(
            id="job-123",
            status=JobStatus.CANCELLED,
            created_at=datetime(2026, 1, 1),
            config={"input_path": str(tmp_path)},
        )
        manager._run(job)

        assert job.status == JobStatus.CANCELLED
        assert job.error is None

    def test_job_cancelled_during_the_import_stays_cancelled(
        self, tmp_path, break_engine_import
    ):
        manager = JobManager()
        job = Job(
            id="job-123",
            status=JobStatus.PENDING,
            created_at=datetime(2026, 1, 1),
            config={"input_path": str(tmp_path)},
        )
        manager._jobs[job.id] = job
        break_engine_import(
            ModuleNotFoundError("No module named 'x'", name="x"),
            before_raise=lambda: manager.cancel_job(job.id),
        )
        manager._run(job)

        assert job.status == JobStatus.CANCELLED
        assert job.error is None
        assert JobManager().get_job(job.id).status == JobStatus.CANCELLED


class TestHasActiveJobsAndIdleSeconds:
    def test_no_jobs_is_not_active_and_idle_is_none(self):
        manager = JobManager()
        assert manager.has_active_jobs() is False
        assert manager.idle_seconds() is None

    @pytest.mark.parametrize("status", [JobStatus.PENDING, JobStatus.RUNNING])
    def test_pending_or_running_job_is_active(self, status):
        manager = JobManager()
        manager._jobs["job-123"] = Job(
            id="job-123", status=status, created_at=datetime(2026, 1, 1), config={}
        )
        assert manager.has_active_jobs() is True

    def test_exclude_job_id_ignores_that_job(self):
        manager = JobManager()
        manager._jobs["job-123"] = Job(
            id="job-123",
            status=JobStatus.RUNNING,
            created_at=datetime(2026, 1, 1),
            config={},
        )
        assert manager.has_active_jobs(exclude_job_id="job-123") is False

    def test_idle_seconds_measures_from_most_recent_finish(self):
        manager = JobManager()
        manager._jobs["older"] = Job(
            id="older",
            status=JobStatus.COMPLETED,
            created_at=datetime(2026, 1, 1),
            config={},
            finished_at=datetime.utcnow(),
        )
        manager._jobs["still-running"] = Job(
            id="still-running",
            status=JobStatus.RUNNING,
            created_at=datetime(2026, 1, 1),
            config={},
        )
        idle = manager.idle_seconds()
        assert idle is not None
        assert idle < 5

    def test_upload_in_progress_has_no_active_jobs_but_is_tracked_separately(self):
        manager = JobManager()
        manager.upload_started()
        assert manager.has_active_jobs() is False
        assert manager.has_active_uploads() is True

    def test_upload_finished_clears_active_uploads(self):
        manager = JobManager()
        manager.upload_started()
        manager.upload_finished()
        assert manager.has_active_uploads() is False

    def test_second_concurrent_upload_keeps_active_uploads_true_after_first_finishes(
        self,
    ):
        manager = JobManager()
        manager.upload_started()
        manager.upload_started()
        manager.upload_finished()
        assert manager.has_active_uploads() is True

    def test_idle_seconds_measures_from_most_recent_upload_finish(self):
        manager = JobManager()
        manager._jobs["older"] = Job(
            id="older",
            status=JobStatus.COMPLETED,
            created_at=datetime(2026, 1, 1),
            config={},
            finished_at=datetime(2026, 1, 1),
        )
        manager.upload_started()
        manager.upload_finished()
        idle = manager.idle_seconds()
        assert idle is not None
        assert idle < 5


class TestActiveUploadDirs:
    def test_includes_pending_job_input_under_upload_dir(self, isolated_dirs):
        upload_dir = isolated_dirs["upload_dir"]
        job_subdir = upload_dir / "abc123"
        manager = JobManager()
        manager._jobs["job-1"] = Job(
            id="job-1",
            status=JobStatus.PENDING,
            created_at=datetime(2026, 1, 1),
            config={"input_path": str(job_subdir / "clip.aris")},
        )
        assert manager.active_upload_dirs() == {job_subdir}

    def test_excludes_input_outside_upload_dir(self, tmp_path):
        manager = JobManager()
        manager._jobs["job-1"] = Job(
            id="job-1",
            status=JobStatus.RUNNING,
            created_at=datetime(2026, 1, 1),
            config={"input_path": str(tmp_path / "elsewhere" / "clip.aris")},
        )
        assert manager.active_upload_dirs() == set()

    def test_excludes_terminal_job(self, isolated_dirs):
        upload_dir = isolated_dirs["upload_dir"]
        manager = JobManager()
        manager._jobs["job-1"] = Job(
            id="job-1",
            status=JobStatus.COMPLETED,
            created_at=datetime(2026, 1, 1),
            config={"input_path": str(upload_dir / "abc123" / "clip.aris")},
        )
        assert manager.active_upload_dirs() == set()


class TestPersistAndReload:
    def test_cancel_save_does_not_serialize_live_export_collections(self, monkeypatch):
        manager = JobManager()
        job = Job(
            id="job",
            status=JobStatus.RUNNING,
            created_at=datetime.utcnow(),
            config={},
            output_files=[],
        )
        manager._jobs[job.id] = job
        dump = json.dump

        def add_export_then_dump(record, stream):
            job.exports_saved["fc"] = 1
            job.export_failures.append({"file": "x"})
            job.output_files.append({"path": "x"})
            dump(record, stream)

        monkeypatch.setattr(json, "dump", add_export_then_dump)
        assert manager.cancel_job(job.id)
        saved = JobManager().get_job(job.id)
        assert saved.status == JobStatus.CANCELLED
        assert saved.exports_saved == {}
        assert saved.export_failures == []
        assert saved.output_files == []

    def test_round_trips_job_to_disk(self, isolated_dirs):
        manager = JobManager()
        job = Job(
            id="job-123",
            status=JobStatus.COMPLETED,
            created_at=datetime(2026, 1, 1),
            config={"input_path": "/a/b.aris"},
            output_dir="/tmp/out",
            results=[{"absolute_up": "3"}],
        )
        manager._persist(job)

        reloaded = JobManager()
        restored = reloaded.get_job("job-123")
        assert restored is not None
        assert restored.status == JobStatus.COMPLETED
        assert restored.output_dir == "/tmp/out"
        assert restored.results == [{"absolute_up": "3"}]

    @pytest.mark.parametrize("status", [JobStatus.PENDING, JobStatus.RUNNING])
    def test_interrupted_job_is_marked_failed_on_reload(self, isolated_dirs, status):
        manager = JobManager()
        job = Job(
            id="job-123",
            status=status,
            created_at=datetime(2026, 1, 1),
            config={},
        )
        manager._persist(job)

        reloaded = JobManager()
        restored = reloaded.get_job("job-123")
        assert restored.status == JobStatus.FAILED
        assert "FishEye stopped while it was" in restored.error
        assert "Start" in restored.error
        if status == JobStatus.RUNNING:
            assert "interrupted" in restored.error
        else:
            assert "never started" in restored.error

    def test_interrupted_job_message_follows_the_jobs_export_settings(
        self, isolated_dirs
    ):
        manager = JobManager()
        job = Job(
            id="job-123",
            status=JobStatus.RUNNING,
            created_at=datetime(2026, 1, 1),
            config={"export_options": ["detailed_csv", "fc"]},
        )
        manager._persist(job)

        restored = JobManager().get_job("job-123")
        assert restored.error == explain_interrupted_job(["detailed_csv", "fc"])
        assert "summary" not in restored.error.lower()

    def test_terminal_job_status_is_preserved_on_reload(self, isolated_dirs):
        manager = JobManager()
        job = Job(
            id="job-123",
            status=JobStatus.CANCELLED,
            created_at=datetime(2026, 1, 1),
            config={},
            finished_at=datetime.utcnow(),
        )
        manager._persist(job)

        reloaded = JobManager()
        assert reloaded.get_job("job-123").status == JobStatus.CANCELLED

    def test_corrupt_record_is_skipped_not_fatal(self, isolated_dirs):
        jobs_dir = isolated_dirs["jobs_dir"]
        jobs_dir.mkdir(parents=True, exist_ok=True)
        (jobs_dir / "broken.json").write_text("{not valid json")

        reloaded = JobManager()
        assert reloaded.get_job("broken") is None

    def test_persist_writes_via_tmp_then_rename(self, isolated_dirs):
        manager = JobManager()
        job = Job(
            id="job-123",
            status=JobStatus.PENDING,
            created_at=datetime(2026, 1, 1),
            config={},
        )
        manager._persist(job)

        jobs_dir = isolated_dirs["jobs_dir"]
        assert (jobs_dir / "job-123.json").exists()
        assert not (jobs_dir / "job-123.json.tmp").exists()
        record = json.loads((jobs_dir / "job-123.json").read_text())
        assert record["id"] == "job-123"
        assert record["status"] == "pending"


class TestWriteParamsJson:
    def test_writes_config_before_run_completes(self, tmp_path):
        job = Job(
            id="job-123",
            status=JobStatus.RUNNING,
            created_at=datetime(2026, 1, 1),
            config={"input_path": "/a.aris", "platform": {"device": "cpu"}},
        )
        job_manager_module._write_params_json(str(tmp_path), job)

        written = json.loads((tmp_path / "job-123_params.json").read_text())
        assert written == job.config


class TestCleanupUploadInput:
    def test_removes_input_and_empty_upload_dir(self, isolated_dirs):
        upload_dir = isolated_dirs["upload_dir"]
        job_subdir = upload_dir / "abc123"
        job_subdir.mkdir(parents=True)
        input_file = job_subdir / "clip.aris"
        input_file.write_text("data")

        job = Job(
            id="job-1",
            status=JobStatus.COMPLETED,
            created_at=datetime(2026, 1, 1),
            config={"input_path": str(input_file)},
        )
        job_manager_module._cleanup_upload_input(job)

        assert not input_file.exists()
        assert not job_subdir.exists()

    def test_leaves_output_in_place_when_dir_not_empty(self, isolated_dirs):
        upload_dir = isolated_dirs["upload_dir"]
        job_subdir = upload_dir / "abc123"
        job_subdir.mkdir(parents=True)
        input_file = job_subdir / "clip.aris"
        input_file.write_text("data")
        (job_subdir / "clip_job-1_summary.csv").write_text("data")

        job = Job(
            id="job-1",
            status=JobStatus.COMPLETED,
            created_at=datetime(2026, 1, 1),
            config={"input_path": str(input_file)},
        )
        job_manager_module._cleanup_upload_input(job)

        assert not input_file.exists()
        assert job_subdir.exists()  # rmdir failed because it's non-empty

    def test_ignores_input_outside_upload_dir(self, tmp_path):
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")

        job = Job(
            id="job-1",
            status=JobStatus.COMPLETED,
            created_at=datetime(2026, 1, 1),
            config={"input_path": str(input_file)},
        )
        job_manager_module._cleanup_upload_input(job)

        assert input_file.exists()


class TestConcurrency:
    def test_custom_weights_removed_while_queued(self, tmp_path, monkeypatch):
        monkeypatch.setattr(job_manager_module, "MAX_CONCURRENT_JOBS", 1)
        calls = []
        monkeypatch.setattr("fisheye.runner.run_job", lambda *a, **kw: calls.append(kw))
        manager = JobManager()
        weights = tmp_path / "model.pt"
        weights.touch()
        with manager._run_semaphore:
            job_id = manager.create_job(
                {
                    "input_path": str(tmp_path),
                    "weights_source": "custom",
                    "platform": {"model": {"weights": str(weights)}},
                }
            )
            weights.unlink()
        job = _wait_for_terminal_status(manager, job_id)
        assert job.status == JobStatus.FAILED
        assert job.error_type == "WeightsPathError"
        assert "model.pt" in job.error
        assert not calls

    def _blocking_run_job(self, started_event, release_event):
        def fake_run_job(config, job_id, configure_logging=True, **kwargs):
            started_event.set()
            release_event.wait(timeout=5)
            return [[_crossing("clip.aris", 0, 1, "Up")]]

        return fake_run_job

    def test_second_job_stays_pending_until_slot_frees(self, tmp_path, monkeypatch):
        monkeypatch.setattr(job_manager_module, "MAX_CONCURRENT_JOBS", 1)
        started_event = threading.Event()
        release_event = threading.Event()
        monkeypatch.setattr(
            "fisheye.runner.run_job",
            self._blocking_run_job(started_event, release_event),
        )

        manager = JobManager()
        job1_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path / "out1")}
        )
        assert started_event.wait(timeout=5)

        job2_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path / "out2")}
        )
        # Give job2's thread a moment to reach (and block on) the semaphore.
        time.sleep(0.2)
        assert manager.get_job(job2_id).status == JobStatus.PENDING

        release_event.set()
        job1 = _wait_for_terminal_status(manager, job1_id)
        assert job1.status == JobStatus.COMPLETED

        job2 = _wait_for_terminal_status(manager, job2_id)
        assert job2.status == JobStatus.COMPLETED

    def test_queued_job_can_be_cancelled_before_it_starts(self, tmp_path, monkeypatch):
        monkeypatch.setattr(job_manager_module, "MAX_CONCURRENT_JOBS", 1)
        started_event = threading.Event()
        release_event = threading.Event()
        monkeypatch.setattr(
            "fisheye.runner.run_job",
            self._blocking_run_job(started_event, release_event),
        )

        manager = JobManager()
        job1_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path / "out1")}
        )
        assert started_event.wait(timeout=5)

        job2_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path / "out2")}
        )
        _wait_until(lambda: manager.get_job(job2_id).status == JobStatus.PENDING)

        job3_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path / "out3")}
        )
        monkeypatch.setattr(
            job_manager_module,
            "_raise_in_thread",
            lambda *args: pytest.fail("interrupted a waiter"),
        )
        assert manager.cancel_job(job2_id) is True
        assert manager.get_job(job2_id).status == JobStatus.CANCELLED

        release_event.set()
        job1 = _wait_for_terminal_status(manager, job1_id)
        assert job1.status == JobStatus.COMPLETED
        assert _wait_for_terminal_status(manager, job3_id).status == JobStatus.COMPLETED
        # job2 never actually ran, so it must stay CANCELLED rather than
        # being overwritten once its thread wakes up and acquires the slot.
        time.sleep(0.2)
        assert manager.get_job(job2_id).status == JobStatus.CANCELLED


# --- Saving a job's record while it runs -----------------------------------


class _Clock:
    """Stands in for job_manager._now, so a test decides when a save is due."""

    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


@pytest.fixture
def clock(monkeypatch):
    clock = _Clock()
    monkeypatch.setattr(job_manager_module, "_now", clock)
    return clock


_GAP = job_manager_module.SAVE_INTERVAL_SECONDS


def _total():
    return {"event": "files_discovered", "num_files": 6}


def _file_done():
    return {"event": "processed_file_stats", "num_counts": 1}


def _progress():
    """An event that changes nothing worth saving."""
    return {"event": "Progress: 50.0% (5/10)", "level": "debug"}


def _drain(q):
    events = []
    while not q.empty():
        events.append(q.get_nowait())
    return events


class TestProgressQueueSavesDuringTheRun:
    def _queue(self, clock, outcomes=(), took=0.0):
        """A queue whose save is recorded. `outcomes` are what the saves
        return in turn (an exception is raised instead); once they run out
        a save succeeds. Each save takes `took` seconds of the clock."""
        saves = []
        outcomes = list(outcomes)

        def save():
            saves.append(clock.now)
            clock.advance(took)
            outcome = outcomes.pop(0) if outcomes else True
            if isinstance(outcome, BaseException):
                raise outcome
            return outcome

        return _ProgressQueue([], [], [], {}, [], save=save), saves

    def test_the_first_change_is_saved(self, clock):
        q, saves = self._queue(clock)
        q.put(_file_done())
        assert len(saves) == 1

    def test_nothing_is_saved_while_nothing_has_changed(self, clock):
        q, saves = self._queue(clock)
        q.put(_progress())
        clock.advance(10 * _GAP)
        q.put(_progress())
        assert saves == []

    def test_a_change_inside_the_wait_is_not_saved_yet(self, clock):
        q, saves = self._queue(clock)
        q.put(_file_done())
        clock.advance(_GAP - 0.1)
        q.put(_file_done())
        assert len(saves) == 1

    def test_the_total_is_saved_at_once_even_inside_the_wait(self, clock):
        q, saves = self._queue(clock)
        q.put(_file_done())
        q.put(_total())
        assert len(saves) == 2

    def test_a_change_inside_the_wait_is_saved_by_the_first_event_after_it(self, clock):
        q, saves = self._queue(clock)
        q.put(_file_done())
        q.put(_file_done())  # inside the wait
        clock.advance(_GAP)
        q.put(_progress())  # changes nothing itself
        assert len(saves) == 2
        q.put(_progress())
        assert len(saves) == 2

    def test_a_written_file_alone_is_enough_to_save(self, clock, tmp_path):
        q, saves = self._queue(clock)
        q.put(_file_done())
        revision = q.summary()["revision"]
        clock.advance(_GAP)
        fc = tmp_path / "FCe_clipA_ID_.txt"
        fc.write_text("fc file")
        q.put({"event": "exported_fc_txt", "output_dir": str(fc)})
        assert q.summary()["revision"] == revision
        assert len(saves) == 2

    def test_a_slow_save_widens_the_wait(self, clock):
        # A save that took 2 seconds is not repeated for 40.
        q, saves = self._queue(clock, took=2.0)
        q.put(_file_done())
        first = saves[0]
        q.put(_file_done())
        clock.now = first + 39.9
        q.put(_progress())
        assert len(saves) == 1
        clock.now = first + 40.0
        q.put(_progress())
        assert len(saves) == 2

    def test_a_failed_save_is_tried_again_after_the_wait_and_not_before(self, clock):
        q, saves = self._queue(clock, outcomes=[False])
        q.put(_file_done())
        assert len(saves) == 1
        clock.advance(_GAP - 0.1)
        q.put(_progress())
        assert len(saves) == 1
        clock.advance(0.1)
        # Nothing else has changed: the progress that failed to save is
        # still owed.
        q.put(_progress())
        assert len(saves) == 2
        clock.advance(10 * _GAP)
        q.put(_progress())
        assert len(saves) == 2
        # Viewers got the events and nothing about the failed save.
        assert [e["event"] for e in _drain(q)] == [
            "processed_file_stats",
            "Progress: 50.0% (5/10)",
            "Progress: 50.0% (5/10)",
            "Progress: 50.0% (5/10)",
        ]

    def test_an_error_from_the_save_stays_out_of_the_engine(self, clock):
        q, saves = self._queue(clock, outcomes=[RuntimeError("boom")])
        q.put(_file_done())  # must not raise
        assert len(saves) == 1
        clock.advance(_GAP)
        q.put(_progress())
        assert len(saves) == 2  # treated as a failed save, so tried again

    def test_cancelling_the_thread_during_a_save_is_let_through(self, clock):
        q, saves = self._queue(clock, outcomes=[SystemExit()])
        with pytest.raises(SystemExit):
            q.put(_file_done())
        # The save is free for the next caller.
        assert q._save_lock.acquire(blocking=False)

    def test_a_log_line_written_by_the_save_does_not_start_another(self, clock):
        calls = []

        def save():
            calls.append(clock.now)
            # A failed save is logged, and the log line arrives back here.
            q.put({"event": "job_persist_failed", "level": "warning"})
            q.put(_file_done())
            return False

        q = _ProgressQueue([], [], [], {}, [], save=save)
        q.put(_file_done())
        assert len(calls) == 1

    @pytest.mark.parametrize(
        "event", ["job_checkpoint_failed", "job_checkpoint_recovered"]
    )
    def test_news_of_a_save_during_the_run_is_not_queued_for_viewers(
        self, clock, event
    ):
        q, saves = self._queue(clock)
        q.put({"event": event, "level": "warning", "job_id": "job"})
        assert q.empty()
        assert saves == []

    def test_once_saving_is_switched_off_no_event_starts_a_save(self, clock):
        q, saves = self._queue(clock)
        q.stop_saving()
        q.put(_total())
        q.put(_file_done())
        clock.advance(10 * _GAP)
        # Such as the warning from a final save that failed.
        q.put({"event": "job_persist_failed", "level": "warning"})
        assert saves == []
        assert q.summary()["files_complete"] == 1


def _finish_recording(q, out, clip):
    """What the engine reports for one finished recording, with the count
    file it writes."""
    q.put({"event": "initialized_dataloader", "filepath": f"/in/{clip}.aris"})
    q.put(_file_done())
    fc = out / f"FCe_{clip}_ID_.txt"
    fc.write_text("fc file")
    q.put({"event": "exported_fc_txt", "output_dir": str(fc)})


class TestInterruptedJobKeepsItsProgress:
    """A second JobManager started on the same folder sees what one started
    after a crash would: whatever the record on disk held."""

    def _start(self, tmp_path, monkeypatch, engine):
        reached, release = threading.Event(), threading.Event()

        def fake_run_job(config, job_id, configure_logging=True, **kwargs):
            from fisheye.common.logging import progress_queue

            engine(progress_queue.get(), Path(config["output_dir"]))
            reached.set()
            release.wait(10)
            return []

        monkeypatch.setattr("fisheye.runner.run_job", fake_run_job)
        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path / "out")}
        )
        assert reached.wait(5)

        def finish():
            release.set()
            _wait_for_terminal_status(manager, job_id)

        return job_id, finish

    def _names(self, files):
        return sorted(Path(f["path"]).name for f in files)

    def test_a_crash_between_two_saves_keeps_exactly_the_earlier_one(
        self, tmp_path, monkeypatch, clock
    ):
        # The engine moves the clock itself, so each save happens at a
        # known event and nothing here depends on real time.
        def engine(q, out):
            q.put(_total())  # saved at once
            _finish_recording(q, out, "clipA")  # inside the wait
            clock.advance(_GAP)
            q.put(_progress())  # saved: 1 of 6, with clipA's file
            _finish_recording(q, out, "clipB")  # inside the wait: not saved

        job_id, finish = self._start(tmp_path, monkeypatch, engine)
        try:
            restored = JobManager().get_job(job_id)

            assert restored.status == JobStatus.FAILED
            assert restored.error_type == "Interrupted"
            assert "interrupted" in restored.error
            summary = job_summary(restored)
            assert (summary["files_complete"], summary["files_total"]) == (1, 6)
            assert summary["job_finished"] is False
            assert restored.exports_saved == {"fc": 1}
            expected = sorted([f"{job_id}_params.json", "FCe_clipA_ID_.txt"])
            assert self._names(restored.output_files) == expected
            assert sorted(f.name for f in job_outputs(restored).files) == expected
            # clipB's file was written, but after the last save: it is in
            # the results folder and not on the job's list.
            assert (tmp_path / "out" / "FCe_clipB_ID_.txt").is_file()
        finally:
            finish()

    def test_progress_saved_before_the_crash_comes_back(
        self, tmp_path, monkeypatch, clock
    ):
        def engine(q, out):
            q.put(_total())
            _finish_recording(q, out, "clipA")
            clock.advance(_GAP)
            q.put(_progress())
            _finish_recording(q, out, "clipB")
            clock.advance(_GAP)
            q.put(_progress())  # saved: 2 of 6, with both files

        job_id, finish = self._start(tmp_path, monkeypatch, engine)
        try:
            restored = JobManager().get_job(job_id)

            summary = job_summary(restored)
            assert (summary["files_complete"], summary["files_total"]) == (2, 6)
            assert restored.exports_saved == {"fc": 2}
            assert sorted(f.name for f in job_outputs(restored).files) == sorted(
                [f"{job_id}_params.json", "FCe_clipA_ID_.txt", "FCe_clipB_ID_.txt"]
            )
        finally:
            finish()

    def test_exports_that_failed_and_exports_that_were_saved_both_come_back(
        self, tmp_path, monkeypatch, clock
    ):
        # The mixed outcome the page has to word without calling any
        # counts complete: an interrupted job has none.
        def engine(q, out):
            q.put(_total())
            _finish_recording(q, out, "clipA")
            q.put(_export_failed("detailed_csv"))
            clock.advance(_GAP)
            q.put(_progress())

        job_id, finish = self._start(tmp_path, monkeypatch, engine)
        try:
            restored = JobManager().get_job(job_id)

            assert restored.error_type == "Interrupted"
            assert restored.results is None
            assert restored.exports_saved == {"fc": 1}
            assert [f["export_type"] for f in restored.export_failures] == [
                "detailed_csv"
            ]
            assert restored.export_failures[0]["file"] == "clipA.aris"
            assert len(job_summary(restored)["export_failures"]) == 1
        finally:
            finish()

    def test_a_job_interrupted_before_any_progress_still_has_its_settings_file(
        self, tmp_path, monkeypatch, clock
    ):
        job_id, finish = self._start(tmp_path, monkeypatch, lambda q, out: None)
        try:
            restored = JobManager().get_job(job_id)

            assert restored.error_type == "Interrupted"
            assert job_summary(restored)["files_total"] == 0
            assert self._names(restored.output_files) == [f"{job_id}_params.json"]
        finally:
            finish()

    def test_saving_stops_when_the_engine_returns(self, tmp_path, monkeypatch, clock):
        def fake_run_job(config, job_id, configure_logging=True, **kwargs):
            return [[_crossing("clipA.aris", 0, 1, "Up")]]

        monkeypatch.setattr("fisheye.runner.run_job", fake_run_job)
        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path / "out")}
        )
        job = _wait_for_terminal_status(manager, job_id)

        assert job.status == JobStatus.COMPLETED
        assert job.progress_queue._save is None

    def test_saving_stops_when_the_engine_raises(self, tmp_path, monkeypatch, clock):
        def fake_run_job(config, job_id, configure_logging=True, **kwargs):
            raise RuntimeError("engine fell over")

        monkeypatch.setattr("fisheye.runner.run_job", fake_run_job)
        manager = JobManager()
        job_id = manager.create_job(
            {"input_path": str(tmp_path), "output_dir": str(tmp_path / "out")}
        )
        job = _wait_for_terminal_status(manager, job_id)

        assert job.status == JobStatus.FAILED
        assert job.progress_queue._save is None


class _Log:
    """Stands in for job_manager's logger and keeps what was logged."""

    def __init__(self):
        self.lines = []

    def _keep(self, level):
        return lambda event, **fields: self.lines.append((level, event, fields))

    def __getattr__(self, level):
        return self._keep(level)


def _fail_writes(manager, monkeypatch, error):
    def refuse(job):
        raise error

    monkeypatch.setattr(manager, "_write_record", refuse)


def _running_job(job_id="job"):
    return Job(
        id=job_id,
        status=JobStatus.RUNNING,
        created_at=datetime.utcnow(),
        config={},
        output_files=[],
    )


class TestSavesDuringTheRun:
    def test_persist_says_whether_the_record_was_written(self, monkeypatch):
        manager = JobManager()
        job = _running_job()
        assert manager._persist(job) is True
        with monkeypatch.context() as patch:
            _fail_writes(manager, patch, PermissionError(13, "Access is denied"))
            assert manager._persist(job) is False
            assert manager._persist(job, during_run=True) is False
        assert manager._persist(job, during_run=True) is True

    def test_a_failed_save_during_the_run_is_logged_once_and_not_for_viewers(
        self, monkeypatch
    ):
        log = _Log()
        monkeypatch.setattr(job_manager_module, "logger", log)
        manager = JobManager()
        job = _running_job()

        with monkeypatch.context() as patch:
            _fail_writes(manager, patch, PermissionError(13, "Access is denied"))
            assert manager._save_during_run(job) is False
            assert manager._save_during_run(job) is False
            assert manager._save_during_run(job) is False
        # One line for the run of three failures, under the name the queue
        # keeps from viewers.
        assert [(level, event) for level, event, _ in log.lines] == [
            ("warning", "job_checkpoint_failed")
        ]
        assert "Access is denied" in log.lines[0][2]["error"]

        assert manager._save_during_run(job) is True
        assert log.lines[-1] == (
            "info",
            "job_checkpoint_recovered",
            {"job_id": "job", "failed_attempts": 3},
        )
        # A later failure starts a new run, and is logged again.
        with monkeypatch.context() as patch:
            _fail_writes(manager, patch, OSError("disk full"))
            assert manager._save_during_run(job) is False
        assert log.lines[-1][:2] == ("warning", "job_checkpoint_failed")

    def test_a_failed_save_at_the_end_keeps_its_warning_for_viewers(self, monkeypatch):
        log = _Log()
        monkeypatch.setattr(job_manager_module, "logger", log)
        manager = JobManager()
        job = _running_job()
        job.status = JobStatus.COMPLETED
        _fail_writes(manager, monkeypatch, OSError("disk full"))

        assert manager._persist(job) is False
        assert log.lines == [("warning", "job_persist_failed", {"job_id": "job"})]

    def test_a_fault_in_building_the_record_stays_out_of_the_engine(self, monkeypatch):
        log = _Log()
        monkeypatch.setattr(job_manager_module, "logger", log)
        manager = JobManager()
        job = _running_job()
        _fail_writes(manager, monkeypatch, TypeError("not JSON serializable"))

        assert manager._save_during_run(job) is False
        assert log.lines[0][:2] == ("warning", "job_checkpoint_failed")

    @pytest.mark.parametrize(
        "status", [JobStatus.CANCELLED, JobStatus.COMPLETED, JobStatus.FAILED]
    )
    def test_nothing_is_saved_during_the_run_once_the_job_is_no_longer_running(
        self, isolated_dirs, status
    ):
        manager = JobManager()
        job = _running_job()
        job.status = status

        assert manager._save_during_run(job) is True
        assert not (isolated_dirs["jobs_dir"] / "job.json").exists()

    def test_cancel_landing_between_the_check_and_the_write_leaves_the_record_cancelled(
        self,
    ):
        manager = JobManager()
        job = _running_job()
        lock = manager._persist_lock

        class CancelJustBeforeTheWrite:
            def __enter__(self):
                job.status = JobStatus.CANCELLED
                return lock.__enter__()

            def __exit__(self, *exc):
                return lock.__exit__(*exc)

        manager._persist_lock = CancelJustBeforeTheWrite()
        assert manager._save_during_run(job) is True
        manager._persist_lock = lock

        assert JobManager().get_job("job").status == JobStatus.CANCELLED

    @pytest.mark.parametrize(
        "status, expected",
        [(JobStatus.RUNNING, "Interrupted"), (JobStatus.PENDING, None)],
    )
    def test_only_a_job_that_was_running_is_labelled_interrupted(
        self, status, expected
    ):
        manager = JobManager()
        job = _running_job()
        job.status = status
        manager._persist(job)

        restored = JobManager().get_job("job")
        assert restored.status == JobStatus.FAILED
        assert restored.error_type == expected
        # And the label is still there after another restart.
        assert JobManager().get_job("job").error_type == expected

    def test_a_half_written_record_left_by_a_crash_does_not_affect_the_reload(
        self, isolated_dirs
    ):
        manager = JobManager()
        job = _running_job()
        job.summary = None
        manager._persist(job)
        # What a crash in the middle of the next save leaves behind.
        (isolated_dirs["jobs_dir"] / "job.json.tmp").write_text('{"id": "job", "sta')

        restored = JobManager().get_job("job")
        assert restored.status == JobStatus.FAILED
        assert restored.error_type == "Interrupted"

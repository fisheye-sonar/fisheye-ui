import json
import os
import sys
import threading
import time
import zipfile
from datetime import datetime
from io import BytesIO
from pathlib import Path

import pytest
from fisheye.processed_files import (
    JOURNAL_FILE_NAME,
    LOCK_FILE_NAME,
    FolderLock,
    ProcessedFilesRecord,
    scan_folder,
)
from starlette.websockets import WebSocketDisconnect

from fisheye_ui.enums import JobStatus
from fisheye_ui.job_manager import _ProgressQueue, job_manager
from fisheye_ui.job_outputs import record_written_file
from fisheye_ui.output_paths import ExistingResults


_SETTINGS_CASES = json.loads(
    (Path(__file__).parents[1] / "fixtures" / "settings_comparison.json").read_text(
        encoding="utf-8"
    )
)


def _record_row(name, status="finished", up=1, down=0, **extra):
    """A row of a results folder's record file, as fisheye writes it."""
    finished = status == "finished"
    row = {
        "Source.Name": name,
        "status": status,
        "absolute_up": up if finished else None,
        "absolute_down": down if finished else None,
        "net_count": up - down if finished else None,
        "job_id": "earlier-job",
        "job_started_at": "2026-12-20T09:00:00-08:00",
        "processed_at": "2026-12-20T09:05:00-08:00",
        "exports": "fc",
        "note": "",
        "model": "model.pt",
        "upstream_direction": "left",
        "distance_offset": 0.0,
        "app_version": "1.1.0",
        "error": "" if finished else "boom",
    }
    row.update(extra)
    return row


# An Echotastic file as FishEye writes one: every mark carries its operator.
_ECHOTASTIC_FILE = (
    "Version = 2.0\n"
    "File Name = /data/a.aris\n"
    "Total Number Of Marks = 1\n"
    "Total Time = 9.998 minutes\n"
    "Date = 06/13/2025\n"
    "Start Time = 00:00:00\n"
    "\n"
    "Sample\tPing\tTime\tRange\tAmplitude\tXAngle\tYAngle\tDirection\tLength\tArea\tOperator\n"
    "100\t10\t1.00\t5.00\t0.00\t0.00\t0.00\t1\t60.00\t0.00\t<><\n"
)


def _wait_for_terminal_status(client, job_id, timeout=5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = client.get(f"/jobs/{job_id}").json()
        if job["status"] in ("completed", "failed", "cancelled"):
            return job
        time.sleep(0.01)
    raise AssertionError(f"job did not reach a terminal status within {timeout}s")


def _job_body(input_path, **overrides):
    body = {
        "input_path": str(input_path),
        "platform": {"model": {"device": "cpu"}},
    }
    body.update(overrides)
    return body


def _assert_named_for_about_the_same_time(made, suggested, seconds=5):
    """made is the folder a job was given, suggested the one an earlier
    request offered. A new folder is named for the second its own request
    arrives in, so the two names can differ when the clock ticks over
    between the requests: the same parent, and names a few seconds apart
    at most."""
    made, suggested = Path(made), Path(suggested)
    assert made.parent == suggested.parent
    made_at, suggested_at = (
        datetime.strptime(folder.name, "%Y%m%d_%H%M%S") for folder in (made, suggested)
    )
    assert abs((made_at - suggested_at).total_seconds()) <= seconds


class TestCreateJob:
    @pytest.fixture(autouse=True)
    def finish_workers(self, isolated_dirs, clean_job_registry):
        # A 201 arrives before the worker saves its final record. Don't
        # restore the real job directory or engine while it's still running.
        yield
        workers = {job._thread_id for job in job_manager._jobs.values()}
        for thread in threading.enumerate():
            if thread.ident in workers:
                thread.join(timeout=5)
                assert not thread.is_alive()

    def test_quota_is_rechecked_after_the_folder_scan(
        self, client, tmp_path, monkeypatch
    ):
        from fisheye_ui import usage
        from fisheye_ui.routes import jobs

        monkeypatch.setattr(usage, "MAX_JOBS_PER_USER", 1)

        def scan(*args, **kwargs):
            usage.record_job("alice")  # Another request took the final slot.
            return ExistingResults(files=[], finished=[], scan=scan_folder(tmp_path))

        monkeypatch.setattr(jobs, "find_existing_results", scan)
        res = client.post(
            "/jobs", json=_job_body(tmp_path), headers={"X-Fisheye-User": "alice"}
        )
        assert res.status_code == 403
        assert usage.jobs_used("alice") == 1

    @pytest.mark.parametrize("options", [["summary_csv"], ["fc"], ["none"]])
    def test_duplicate_names_are_rejected_even_on_rerun(
        self, client, tmp_path, options
    ):
        for folder in ("north", "south"):
            _write(tmp_path / folder / "clip.aris")
        _write(tmp_path / "FCe_clip_ID_.txt")
        body = _job_body(tmp_path, export_options=options, confirm_rerun=True)
        res = client.post("/jobs", json=body)
        assert res.status_code == 400
        for folder in ("north", "south"):
            assert str(Path(folder) / "clip.aris") in res.json()["detail"]

    def test_shared_stems_only_conflict_for_per_clip_exports(
        self, client, tmp_path, monkeypatch
    ):
        monkeypatch.setattr(job_manager, "create_job", lambda config: "test-job")
        _write(tmp_path / "clip.aris")
        _write(tmp_path / "clip.ddf")
        _write(tmp_path / ".ignored" / "clip.aris")
        res = client.post("/jobs", json=_job_body(tmp_path))
        assert res.status_code == 400
        assert "Rename" in res.json()["detail"]
        body = _job_body(tmp_path, export_options=["summary_csv"])
        assert client.post("/jobs", json=body).status_code == 201

    def test_detailed_csv_cannot_share_the_summary_name(self, client, tmp_path):
        res = client.post("/jobs", json=_job_body(_write(tmp_path / "summary.aris")))
        assert res.status_code == 400
        assert "summary CSV" in res.json()["detail"]

    def test_success_defaults_output_dir_to_input_parent(
        self, client, tmp_path, monkeypatch
    ):
        monkeypatch.setattr(
            "fisheye.runner.run_job",
            lambda config, job_id, configure_logging=True, **kwargs: None,
        )
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")

        res = client.post("/jobs", json=_job_body(input_file))
        assert res.status_code == 201
        body = res.json()
        assert body["output_dir"] == str(tmp_path)
        assert body["id"]

    def test_success_with_directory_input_uses_dir_as_output(
        self, client, tmp_path, monkeypatch
    ):
        monkeypatch.setattr(
            "fisheye.runner.run_job",
            lambda config, job_id, configure_logging=True, **kwargs: None,
        )
        input_dir = tmp_path / "batch"
        input_dir.mkdir()

        res = client.post("/jobs", json=_job_body(input_dir))
        assert res.status_code == 201
        assert res.json()["output_dir"] == str(input_dir)

    def test_explicit_output_dir_is_respected(self, client, tmp_path, monkeypatch):
        monkeypatch.setattr(
            "fisheye.runner.run_job",
            lambda config, job_id, configure_logging=True, **kwargs: None,
        )
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")
        output_dir = tmp_path / "custom-out"

        res = client.post(
            "/jobs", json=_job_body(input_file, output_dir=str(output_dir))
        )
        assert res.status_code == 201
        assert res.json()["output_dir"] == str(output_dir)

    def test_existing_predictions_returns_409_with_suggestion(self, client, tmp_path):
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")
        (tmp_path / "FCe_clip_ID_.txt").write_text("marker")

        res = client.post("/jobs", json=_job_body(input_file))
        assert res.status_code == 409
        detail = res.json()["detail"]
        assert detail["existing_output_dir"] == str(tmp_path)
        assert detail["suggested_output_dir"].startswith(str(tmp_path))
        assert detail["suggested_output_dir"] != str(tmp_path)

    def test_a_new_folder_job_writes_to_the_folder_the_dialog_showed(
        self, client, tmp_path, monkeypatch
    ):
        monkeypatch.setattr(
            "fisheye.runner.run_job",
            lambda config, job_id, configure_logging=True, **kwargs: None,
        )
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")
        (tmp_path / "FCe_clip_ID_.txt").write_text("marker")
        # Shown a while ago: the user read the dialog before choosing.
        shown = str(tmp_path / "20260101_080000")

        res = client.post(
            "/jobs",
            json=_job_body(
                input_file, existing_results="new_folder", new_folder_dir=shown
            ),
        )

        assert res.status_code == 201
        assert res.json()["output_dir"] == shown
        assert Path(shown).is_dir()

        # Confirmed twice (two windows): never the same folder for both.
        again = client.post(
            "/jobs",
            json=_job_body(
                input_file, existing_results="new_folder", new_folder_dir=shown
            ),
        )
        assert again.status_code == 201
        assert again.json()["output_dir"] != shown

    def test_an_older_client_confirming_a_rerun_gets_a_new_folder(
        self, client, tmp_path, monkeypatch
    ):
        monkeypatch.setattr(
            "fisheye.runner.run_job",
            lambda config, job_id, configure_logging=True, **kwargs: None,
        )
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")
        (tmp_path / "FCe_clip_ID_.txt").write_text("marker")

        first = client.post("/jobs", json=_job_body(input_file))
        suggested = first.json()["detail"]["suggested_output_dir"]

        res = client.post("/jobs", json=_job_body(input_file, confirm_rerun=True))
        assert res.status_code == 201
        _assert_named_for_about_the_same_time(res.json()["output_dir"], suggested)

    @pytest.fixture
    def partly_done(self, tmp_path, monkeypatch):
        """Three recordings and a results folder in which one is finished,
        one failed and one was never tried. No job really runs."""
        monkeypatch.setattr(
            "fisheye.runner.run_job",
            lambda config, job_id, configure_logging=True, **kwargs: None,
        )
        recordings = tmp_path / "recordings"
        results = tmp_path / "results"
        recordings.mkdir()
        results.mkdir()
        for name in ("a.aris", "b.aris", "c.aris"):
            (recordings / name).write_text("data")
        record = ProcessedFilesRecord(results)
        record.add(_record_row("a.aris"))
        record.add(_record_row("b.aris", status="failed"))
        return recordings, results

    def _body(self, folders, **overrides):
        recordings, results = folders
        platform = {"model": {"device": "cpu", "weights": "weights/model.pt"}}
        return _job_body(
            recordings, output_dir=str(results), platform=platform, **overrides
        )

    def test_the_409_says_what_is_finished_and_offers_three_choices(
        self, client, partly_done
    ):
        res = client.post("/jobs", json=self._body(partly_done))

        assert res.status_code == 409
        detail = res.json()["detail"]
        assert detail["existing_output_dir"] == str(partly_done[1])
        # A recording whose earlier attempt failed is still to be done.
        assert (detail["finished"], detail["remaining"]) == (1, 2)
        assert detail["choices"] == ["process_remaining", "new_folder", "overwrite"]
        assert detail["default_choice"] == "process_remaining"
        assert detail["settings_differences"] == []
        assert detail["overwrite_settings_differences"] == []
        assert job_manager._jobs == {}

    def test_the_409_says_how_many_counts_the_folders_totals_will_lack(
        self, client, partly_done
    ):
        recordings, results = partly_done
        # Counted by an older version: finished, but with no counts kept.
        (results / "FCe_c_ID_.txt").write_text("from an older version")
        (results / "FCe_elsewhere_ID_.txt").write_text("from an older version")

        detail = client.post("/jobs", json=self._body(partly_done)).json()["detail"]

        assert (detail["finished"], detail["remaining"]) == (2, 1)
        # Every finished recording in the folder, not only this job's.
        assert detail["folder_counts"] == {
            "finished": 3,
            "unknown": 2,
            # c.aris is one of the job's: an overwrite would count it again.
            "unknown_in_input": 1,
        }

    def test_the_409_says_how_many_echotastic_files_will_be_kept(
        self, client, partly_done
    ):
        recordings, results = partly_done
        assert client.post("/jobs", json=self._body(partly_done)).json()["detail"][
            "protected_echotastic"
        ] == {"count": 0, "reasons": []}

        (results / "a.aris.txt").write_text(_ECHOTASTIC_FILE)

        detail = client.post("/jobs", json=self._body(partly_done)).json()["detail"]
        # Every mark in it is FishEye's, but nothing says FishEye wrote it.
        assert detail["protected_echotastic"] == {
            "count": 1,
            "reasons": ["it is not on record as written by FishEye"],
        }

        (results / "a.aris.txt").write_text(_ECHOTASTIC_FILE.replace("<><", "MAH"))
        (results / "b.aris.txt").write_text("An analyst's notes\n")

        protected = client.post("/jobs", json=self._body(partly_done)).json()["detail"][
            "protected_echotastic"
        ]
        assert protected["count"] == 2
        assert protected["reasons"][0] == "it holds marks that FishEye did not make"
        assert protected["reasons"][1].startswith(
            "it does not read as an Echotastic file FishEye wrote"
        )

    def test_the_folder_can_be_checked_before_start(self, client, partly_done):
        recordings, results = partly_done
        query = {"input_path": str(recordings), "output_dir": str(results)}
        on_record = {
            "model": ["model.pt"],
            "upstream_direction": ["left"],
            "distance_offset": ["0.0"],
        }
        assert client.get("/jobs/folder-check", params=query).json() == {
            "finished": 1,
            "unknown": 0,
            "unknown_in_input": 0,
            "input_finished": 1,
            "known_settings": on_record,
        }

        # One from an older version has no settings on record to add.
        (results / "FCe_elsewhere_ID_.txt").write_text("from an older version")
        assert client.get("/jobs/folder-check", params=query).json() == {
            "finished": 2,
            "unknown": 1,
            "unknown_in_input": 0,
            "input_finished": 1,
            "known_settings": on_record,
        }

    def test_the_folder_check_gives_the_settings_on_record_for_the_form_to_compare(
        self, client, partly_done, tmp_path
    ):
        """New recordings for a folder that already holds others: Start
        would open no dialog, so the form warns from this."""
        recordings, results = partly_done
        ProcessedFilesRecord(results).add(
            _record_row("elsewhere.aris", upstream_direction="right", model="old.pt")
        )
        new = tmp_path / "new"
        new.mkdir()
        (new / "today.aris").write_text("data")

        check = client.get(
            "/jobs/folder-check",
            params={"input_path": str(new), "output_dir": str(results)},
        ).json()

        assert check["input_finished"] == 0
        # Each value once. b.aris failed, so its settings are not given.
        assert check["known_settings"] == {
            "model": ["model.pt", "old.pt"],
            "upstream_direction": ["left", "right"],
            "distance_offset": ["0.0"],
        }

    @pytest.mark.parametrize("quoted", ['"{}"', "'{}'", '"""{}"""', '  "{}"\n', '{}"'])
    def test_the_folder_check_reads_a_quoted_path_as_start_does(
        self, client, partly_done, quoted
    ):
        """A path pasted with quotes, as Windows' "Copy as path" gives it.
        Start takes the quotes off, so the check before it must too, or the
        form says nothing about a folder the job goes on to use."""
        recordings, results = partly_done
        plain = client.get(
            "/jobs/folder-check",
            params={"input_path": str(recordings), "output_dir": str(results)},
        ).json()
        assert plain["finished"] == 1 and plain["known_settings"]

        check = client.get(
            "/jobs/folder-check",
            params={
                "input_path": quoted.format(recordings),
                "output_dir": quoted.format(results),
            },
        ).json()

        assert check == plain
        # Start agrees about which folder that is.
        body = self._body(partly_done)
        body["input_path"] = quoted.format(recordings)
        body["output_dir"] = quoted.format(results)
        res = client.post("/jobs", json=body)
        assert res.status_code == 409
        assert res.json()["detail"]["existing_output_dir"] == str(results)

    def test_a_results_folder_of_only_quotes_is_the_default_one(
        self, client, partly_done
    ):
        """As for a job: results then sit beside the recordings."""
        recordings, results = partly_done
        ProcessedFilesRecord(recordings).add(_record_row("a.aris"))

        check = client.get(
            "/jobs/folder-check",
            params={"input_path": f'"{recordings}"', "output_dir": '""'},
        ).json()

        assert (check["finished"], check["input_finished"]) == (1, 1)

    def test_checking_the_folder_writes_nothing_and_never_fails(
        self, client, partly_done, tmp_path
    ):
        recordings, results = partly_done
        (results / JOURNAL_FILE_NAME).write_text("not a journal")
        before = sorted(p.name for p in results.iterdir())

        res = client.get(
            "/jobs/folder-check",
            params={"input_path": str(recordings), "output_dir": str(results)},
        )
        assert res.status_code == 200
        assert sorted(p.name for p in results.iterdir()) == before

        empty = {
            "finished": 0,
            "unknown": 0,
            "unknown_in_input": 0,
            "input_finished": 0,
            "known_settings": {},
        }
        assert client.get("/jobs/folder-check").json() == empty
        missing = {"input_path": str(tmp_path / "nowhere")}
        assert client.get("/jobs/folder-check", params=missing).json() == empty
        # With no results folder given, results sit beside the recordings.
        beside = client.get(
            "/jobs/folder-check", params={"input_path": str(recordings)}
        ).json()
        assert beside == empty

    def test_a_folder_another_job_is_writing_to_is_refused_before_anything_starts(
        self, client, partly_done
    ):
        recordings, results = partly_done
        (results / LOCK_FILE_NAME).write_text(
            json.dumps(
                {"pid": 1, "host": "another-computer", "job_id": "x", "started": ""}
            )
        )

        for choice in (None, "process_remaining", "overwrite", "new_folder"):
            body = self._body(partly_done)
            if choice:
                body["existing_results"] = choice
            res = client.post("/jobs", json=body)
            # Not 409, which would open the dialog.
            assert res.status_code == 423
            assert "Another FishEye job is writing to" in res.json()["detail"]
            assert "another-computer" in res.json()["detail"]
        assert job_manager._jobs == {}

    def test_a_folder_this_apps_own_job_has_is_queued_for(self, client, partly_done):
        """Jobs run one at a time, so a second job for the folder waits."""
        recordings, results = partly_done
        with FolderLock(results, "running-job"):
            res = client.post(
                "/jobs", json=self._body(partly_done, existing_results="overwrite")
            )
        assert res.status_code == 201

    def test_an_interrupted_change_is_finished_before_the_folder_is_read(
        self, client, partly_done
    ):
        """A job stopped while putting c.aris's results in place: the files
        were moved but its row was not yet added."""
        recordings, results = partly_done
        (results / "FCe_c_ID_.txt").write_text("new")
        journal = {
            "version": 2,
            "recording": "c.aris",
            "job_id": "stopped-job",
            "moves_out": [],
            "moves_in": [],
            # Every move had been made when the job was stopped: the
            # journal says so, and only the row is left to add.
            "moved": True,
            "row": {
                k: ("" if v is None else v)
                for k, v in _record_row("c.aris", up=6, job_id="stopped-job").items()
            },
        }
        (results / JOURNAL_FILE_NAME).write_text(json.dumps(journal))

        detail = client.post("/jobs", json=self._body(partly_done)).json()["detail"]

        assert (detail["finished"], detail["remaining"]) == (2, 1)
        assert detail["folder_counts"]["unknown"] == 0
        assert not (results / JOURNAL_FILE_NAME).exists()
        assert not (results / LOCK_FILE_NAME).exists()
        row = scan_folder(results).finished_rows["c.aris"]
        assert (row["job_id"], row["net_count"]) == ("stopped-job", "6")

    def test_a_change_that_cannot_be_finished_is_explained(self, client, partly_done):
        recordings, results = partly_done
        (results / JOURNAL_FILE_NAME).write_text("not a journal")

        res = client.post("/jobs", json=self._body(partly_done))

        assert res.status_code == 423
        assert "was interrupted while it was saving results" in res.json()["detail"]
        assert (results / JOURNAL_FILE_NAME).exists()
        assert job_manager._jobs == {}

    def test_a_folder_that_cannot_be_read_is_not_taken_for_an_empty_one(
        self, client, partly_done, monkeypatch
    ):
        """A drive that has dropped out, or a folder without permission:
        the job must not start and process again what is finished there."""
        recordings, results = partly_done
        real_scandir = os.scandir

        def scandir(path):
            if Path(path) == results:
                raise PermissionError(13, "Permission denied", str(path))
            return real_scandir(path)

        monkeypatch.setattr(os, "scandir", scandir)

        for choice in (None, "process_remaining", "overwrite"):
            body = self._body(partly_done)
            if choice:
                body["existing_results"] = choice
            res = client.post("/jobs", json=body)
            # Not 409, which would open the dialog, and not a job.
            assert res.status_code == 423
            assert "could not read the results folder" in res.json()["detail"]
            assert "Permission denied" in res.json()["detail"]
        assert job_manager._jobs == {}
        # The form's own look at the folder says nothing, as for anything
        # it cannot read: Start is where the problem is reported.
        check = client.get(
            "/jobs/folder-check",
            params={"input_path": str(recordings), "output_dir": str(results)},
        )
        assert check.status_code == 200 and check.json()["input_finished"] == 0

    @pytest.mark.skipif(
        os.name == "nt" or os.geteuid() == 0,
        reason="needs POSIX permissions and a non-root user",
    )
    def test_a_folder_without_permission_is_not_said_to_be_in_use(
        self, client, partly_done
    ):
        """Its lock file cannot be read either. That is not another job
        holding the folder: there is no job to wait for and no lock file
        to delete."""
        recordings, results = partly_done
        results.chmod(0)
        try:
            res = client.post("/jobs", json=self._body(partly_done))
        finally:
            results.chmod(0o700)

        assert res.status_code == 423
        detail = res.json()["detail"]
        assert "could not read the results folder" in detail
        assert "Permission denied" in detail
        assert "Another FishEye job" not in detail
        assert LOCK_FILE_NAME not in detail
        assert job_manager._jobs == {}

    @pytest.mark.skipif(
        os.name == "nt", reason="needs a path through a file to be an error"
    )
    def test_a_results_folder_under_a_file_is_not_said_to_be_in_use(
        self, client, partly_done, tmp_path
    ):
        (tmp_path / "notes.txt").write_text("not a folder")
        body = self._body(partly_done)
        body["output_dir"] = str(tmp_path / "notes.txt" / "results")

        res = client.post("/jobs", json=body)

        assert res.status_code == 423
        detail = res.json()["detail"]
        assert "could not read the results folder" in detail
        assert "Another FishEye job" not in detail
        assert job_manager._jobs == {}

    def test_a_lock_file_that_cannot_be_made_out_still_means_in_use(
        self, client, partly_done
    ):
        """In a folder that can be read, a lock file is somebody's even
        when it does not say whose: it may be being written this moment."""
        recordings, results = partly_done
        (results / LOCK_FILE_NAME).write_text("")

        res = client.post("/jobs", json=self._body(partly_done))

        assert res.status_code == 423
        assert "Another FishEye job is writing to" in res.json()["detail"]
        assert job_manager._jobs == {}

    def test_process_remaining_is_not_offered_when_nothing_remains(
        self, client, partly_done
    ):
        record = ProcessedFilesRecord(partly_done[1])
        record.add(_record_row("b.aris"))
        record.add(_record_row("c.aris"))

        detail = client.post("/jobs", json=self._body(partly_done)).json()["detail"]

        assert (detail["finished"], detail["remaining"]) == (3, 0)
        assert detail["choices"] == ["new_folder", "overwrite"]
        assert detail["default_choice"] == "new_folder"

        res = client.post(
            "/jobs", json=self._body(partly_done, existing_results="process_remaining")
        )
        assert res.status_code == 400
        assert "nothing left to process" in res.json()["detail"]

    def test_the_409_names_settings_that_differ_from_the_earlier_run(
        self, client, partly_done
    ):
        body = self._body(partly_done, upstream_direction="right", distance_offset=1.5)
        body["platform"]["model"]["weights"] = "C:/models/other.pt"

        detail = client.post("/jobs", json=body).json()["detail"]

        assert detail["settings_differences"] == [
            {"setting": "model", "new": "other.pt", "earlier": ["model.pt"]},
            {"setting": "upstream_direction", "new": "right", "earlier": ["left"]},
            {"setting": "distance_offset", "new": 1.5, "earlier": ["0.0"]},
        ]

    def test_the_409_names_for_an_overwrite_what_it_leaves_as_it_is(
        self, client, partly_done
    ):
        """elsewhere.aris is not one of the job's, so it stays as it is
        whichever is chosen."""
        recordings, results = partly_done
        ProcessedFilesRecord(results).add(_record_row("elsewhere.aris", model="old.pt"))

        detail = client.post(
            "/jobs", json=self._body(partly_done, upstream_direction="right")
        ).json()["detail"]

        both = [
            {"setting": "model", "new": "model.pt", "earlier": ["old.pt"]},
            {"setting": "upstream_direction", "new": "right", "earlier": ["left"]},
        ]
        assert detail["settings_differences"] == both
        assert detail["overwrite_settings_differences"] == both

    def test_the_409_leaves_out_for_an_overwrite_what_it_counts_again(
        self, client, partly_done
    ):
        """A difference confined to a recording being overwritten: a.aris is
        one of the job's, so the direction it was counted with before does
        not stay in the folder."""
        recordings, results = partly_done
        record = ProcessedFilesRecord(results)
        record.add(_record_row("elsewhere.aris", upstream_direction="right"))

        detail = client.post(
            "/jobs", json=self._body(partly_done, upstream_direction="right")
        ).json()["detail"]

        assert detail["settings_differences"] == [
            {"setting": "upstream_direction", "new": "right", "earlier": ["left"]},
        ]
        assert detail["overwrite_settings_differences"] == []

    @pytest.mark.parametrize("path", _SETTINGS_CASES["model_paths"])
    def test_a_model_is_compared_by_its_weights_files_name(self, path):
        """On this system's own style of path, which is also what fisheye
        writes the record with. The form, which does not know the system,
        is tested on both (see the fixture)."""
        from fisheye_ui.routes.jobs import _settings_to_compare
        from fisheye_ui.schemas import JobCreateRequest

        weights = path["windows" if os.name == "nt" else "posix"]
        request = JobCreateRequest(
            input_path="clip.aris", platform={"model": {"weights": weights}}
        )
        assert _settings_to_compare(request)["model"] == path["name"]

    @pytest.mark.parametrize("typed", _SETTINGS_CASES["quoted_model_paths"])
    def test_a_quoted_weights_path_is_the_same_model(self, typed):
        """The form reads the field the same way (see the fixture), so the
        two cannot disagree about a path pasted with quotes."""
        from fisheye_ui.routes.jobs import _settings_to_compare
        from fisheye_ui.schemas import JobCreateRequest

        weights = typed["windows" if os.name == "nt" else "posix"]
        request = JobCreateRequest(
            input_path="clip.aris", platform={"model": {"weights": weights}}
        )
        assert _settings_to_compare(request)["model"] == typed["name"]

    def test_process_remaining_keeps_the_folder_and_tells_the_engine_to_skip(
        self, client, partly_done
    ):
        res = client.post(
            "/jobs", json=self._body(partly_done, existing_results="process_remaining")
        )

        assert res.status_code == 201
        assert res.json()["output_dir"] == str(partly_done[1])
        config = job_manager.get_job(res.json()["id"]).config
        assert config["existing_results"] == "skip"
        assert config["existing_results_choice"] == "process_remaining"
        assert "confirm_rerun" not in config

    def test_new_folder_processes_into_the_suggested_folder(self, client, partly_done):
        suggested = client.post("/jobs", json=self._body(partly_done)).json()["detail"][
            "suggested_output_dir"
        ]

        res = client.post(
            "/jobs", json=self._body(partly_done, existing_results="new_folder")
        )

        assert res.status_code == 201
        _assert_named_for_about_the_same_time(res.json()["output_dir"], suggested)
        assert Path(suggested).parent == partly_done[1]
        config = job_manager.get_job(res.json()["id"]).config
        assert config["existing_results"] == "skip"
        assert config["existing_results_choice"] == "new_folder"

    def test_overwrite_keeps_the_folder_and_tells_the_engine_to_overwrite(
        self, client, partly_done
    ):
        res = client.post(
            "/jobs", json=self._body(partly_done, existing_results="overwrite")
        )

        assert res.status_code == 201
        assert res.json()["output_dir"] == str(partly_done[1])
        config = job_manager.get_job(res.json()["id"]).config
        assert config["existing_results"] == "overwrite"
        assert config["existing_results_choice"] == "overwrite"

    @pytest.mark.parametrize("choice", ["process_remaining", "overwrite"])
    def test_a_choice_means_nothing_where_no_recording_is_finished(
        self, client, partly_done, choice
    ):
        """The folder may have changed between the question and the answer."""
        recordings, results = partly_done
        (results / "fisheye_processed_files.csv").unlink()

        res = client.post(
            "/jobs", json=self._body(partly_done, existing_results=choice)
        )

        assert res.status_code == 201
        assert res.json()["output_dir"] == str(results)
        config = job_manager.get_job(res.json()["id"]).config
        assert config["existing_results"] == "skip"
        assert config["existing_results_choice"] is None

    def test_a_new_folder_is_still_used_where_no_recording_is_finished_any_more(
        self, client, partly_done
    ):
        """The user was told nothing in the folder would be touched."""
        recordings, results = partly_done
        suggested = client.post("/jobs", json=self._body(partly_done)).json()["detail"][
            "suggested_output_dir"
        ]
        (results / "fisheye_processed_files.csv").unlink()

        res = client.post(
            "/jobs",
            json=self._body(
                partly_done, existing_results="new_folder", new_folder_dir=suggested
            ),
        )

        assert res.status_code == 201
        assert res.json()["output_dir"] == suggested
        assert Path(suggested).parent == results
        config = job_manager.get_job(res.json()["id"]).config
        assert config["existing_results_choice"] == "new_folder"

    def test_an_older_clients_confirmation_writes_to_the_folder_when_it_is_clear(
        self, client, partly_done
    ):
        """As it always did: for it a new folder was only made when there
        were results to keep apart."""
        recordings, results = partly_done
        (results / "fisheye_processed_files.csv").unlink()

        res = client.post("/jobs", json=self._body(partly_done, confirm_rerun=True))

        assert res.status_code == 201
        assert res.json()["output_dir"] == str(results)

    @pytest.mark.parametrize("choice", ["process_remaining", "new_folder", "overwrite"])
    def test_a_choice_made_about_another_folder_is_asked_again(
        self, client, partly_done, tmp_path, choice
    ):
        """The dialog described one folder. The job would write to another
        that also holds results: the answer is not carried over to it."""
        recordings, results = partly_done
        described = tmp_path / "described"
        described.mkdir()

        res = client.post(
            "/jobs",
            json=self._body(
                partly_done,
                existing_results=choice,
                confirmed_output_dir=str(described),
            ),
        )

        assert res.status_code == 409
        assert res.json()["detail"]["existing_output_dir"] == str(results)
        assert not any(p.name.startswith("2") for p in results.iterdir())

    def test_a_choice_made_about_this_folder_is_kept(self, client, partly_done):
        recordings, results = partly_done

        res = client.post(
            "/jobs",
            json=self._body(
                partly_done,
                existing_results="overwrite",
                # However the folder was written: the same folder.
                confirmed_output_dir=str(results / ".." / results.name),
            ),
        )

        assert res.status_code == 201
        config = job_manager.get_job(res.json()["id"]).config
        assert config["existing_results"] == "overwrite"
        assert "confirmed_output_dir" not in config

    def test_an_unknown_choice_is_rejected(self, client, partly_done):
        res = client.post(
            "/jobs", json=self._body(partly_done, existing_results="delete")
        )
        assert res.status_code == 422

    def test_quoted_paths_are_unquoted(self, client, tmp_path, monkeypatch):
        monkeypatch.setattr(
            "fisheye.runner.run_job",
            lambda config, job_id, configure_logging=True, **kwargs: None,
        )
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")
        output_dir = tmp_path / "custom-out"

        res = client.post(
            "/jobs",
            json=_job_body(
                f'"{input_file}"',
                output_dir=f'  "{output_dir}" ',
                platform={"model": {"device": "cpu", "weights": '"/w/custom.pt"'}},
            ),
        )
        assert res.status_code == 201
        assert res.json()["output_dir"] == str(output_dir)
        config = job_manager.get_job(res.json()["id"]).config
        assert config["input_path"] == str(input_file)
        assert config["platform"]["model"]["weights"] == "/w/custom.pt"

    def _stub_run_job(self, monkeypatch):
        monkeypatch.setattr(
            "fisheye.runner.run_job",
            lambda config, job_id, configure_logging=True, **kwargs: None,
        )

    def test_custom_weights_that_do_not_exist_are_rejected(
        self, client, tmp_path, monkeypatch
    ):
        self._stub_run_job(monkeypatch)
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")
        missing = tmp_path / "typo.pt"

        res = client.post(
            "/jobs",
            json=_job_body(
                input_file,
                platform={"model": {"device": "cpu", "weights": str(missing)}},
                weights_source="custom",
            ),
        )

        assert res.status_code == 400
        detail = res.json()["detail"]
        assert f"Custom model weights file not found: {missing}." in detail
        assert "clear the custom weights field" in detail
        assert job_manager._jobs == {}

    def test_custom_weights_in_an_unknown_users_home_are_rejected(
        self, client, tmp_path, monkeypatch
    ):
        # Used to be a 500: expanding "~user" raised outside the check.
        self._stub_run_job(monkeypatch)
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")

        res = client.post(
            "/jobs",
            json=_job_body(
                input_file,
                platform={
                    "model": {
                        "device": "cpu",
                        "weights": "~nonexistent_user_9473/w.pt",
                    }
                },
                weights_source="custom",
            ),
        )

        assert res.status_code == 400
        # Windows expands "~name" to a guessed folder, so it reports the
        # file as missing where macOS and Linux report the path as invalid.
        expected = "not found" if os.name == "nt" else "not a valid path"
        assert expected in res.json()["detail"]

    def test_absolute_custom_weights_validate_without_the_engine_root(
        self, client, tmp_path, monkeypatch
    ):
        self._stub_run_job(monkeypatch)

        def unavailable():
            raise AttributeError("no spec")

        monkeypatch.setattr("fisheye_ui.routes.jobs.fisheye_project_root", unavailable)
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")
        weights = tmp_path / "mine.pt"
        weights.write_bytes(b"w")

        res = client.post(
            "/jobs",
            json=_job_body(
                input_file,
                platform={"model": {"device": "cpu", "weights": str(weights)}},
                weights_source="custom",
            ),
        )

        assert res.status_code == 201

    def test_custom_weights_folder_is_rejected(self, client, tmp_path, monkeypatch):
        self._stub_run_job(monkeypatch)
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")

        res = client.post(
            "/jobs",
            json=_job_body(
                input_file,
                platform={"model": {"device": "cpu", "weights": str(tmp_path)}},
                weights_source="custom",
            ),
        )

        assert res.status_code == 400
        assert "is a folder, not a file" in res.json()["detail"]

    def test_custom_source_without_a_path_is_rejected(
        self, client, tmp_path, monkeypatch
    ):
        self._stub_run_job(monkeypatch)
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")

        res = client.post("/jobs", json=_job_body(input_file, weights_source="custom"))

        assert res.status_code == 400
        assert "Enter the path" in res.json()["detail"]

    def test_custom_weights_are_checked_before_the_rerun_prompt(
        self, client, tmp_path, monkeypatch
    ):
        # Otherwise the user confirms the rerun only to be told about the
        # weights path afterwards.
        self._stub_run_job(monkeypatch)
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")
        (tmp_path / "FCe_clip_ID_.txt").write_text("")

        res = client.post(
            "/jobs",
            json=_job_body(
                input_file,
                platform={"model": {"device": "cpu", "weights": "/nope/typo.pt"}},
                weights_source="custom",
            ),
        )

        assert res.status_code == 400

    def test_custom_weights_that_exist_are_accepted(
        self, client, tmp_path, monkeypatch
    ):
        self._stub_run_job(monkeypatch)
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")
        weights = tmp_path / "mine.pt"
        weights.write_bytes(b"w")

        res = client.post(
            "/jobs",
            json=_job_body(
                input_file,
                # Quoted, as pasted from "Copy as path".
                platform={"model": {"device": "cpu", "weights": f'"{weights}"'}},
                weights_source="custom",
            ),
        )

        assert res.status_code == 201
        config = job_manager.get_job(res.json()["id"]).config
        assert config["platform"]["model"]["weights"] == str(weights.resolve())
        assert config["weights_source"] == "custom"

    def test_catalog_model_not_yet_downloaded_is_accepted(
        self, client, tmp_path, monkeypatch
    ):
        # fisheye downloads a catalog model on first use, so it is normal
        # for the file not to be there yet.
        self._stub_run_job(monkeypatch)
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")

        res = client.post(
            "/jobs",
            json=_job_body(
                input_file,
                platform={
                    "model": {"device": "cpu", "weights": "not_downloaded_yet.pt"}
                },
                weights_source="catalog",
            ),
        )

        assert res.status_code == 201
        config = job_manager.get_job(res.json()["id"]).config
        assert config["platform"]["model"]["weights"] == "not_downloaded_yet.pt"
        assert config["weights_source"] == "catalog"

    def test_request_without_a_weights_source_is_not_checked(
        self, client, tmp_path, monkeypatch
    ):
        # Older clients do not say where the weights came from.
        self._stub_run_job(monkeypatch)
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")

        res = client.post(
            "/jobs",
            json=_job_body(
                input_file,
                platform={"model": {"device": "cpu", "weights": "/nope/typo.pt"}},
            ),
        )

        assert res.status_code == 201
        config = job_manager.get_job(res.json()["id"]).config
        assert config["platform"]["model"]["weights"] == "/nope/typo.pt"
        assert "weights_source" not in config

    def test_unknown_weights_source_is_a_validation_error(self, client, tmp_path):
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")

        res = client.post(
            "/jobs", json=_job_body(input_file, weights_source="elsewhere")
        )

        assert res.status_code == 422

    def test_blank_output_dir_falls_back_to_default(
        self, client, tmp_path, monkeypatch
    ):
        monkeypatch.setattr(
            "fisheye.runner.run_job",
            lambda config, job_id, configure_logging=True, **kwargs: None,
        )
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")

        res = client.post("/jobs", json=_job_body(input_file, output_dir=' "" '))
        assert res.status_code == 201
        assert res.json()["output_dir"] == str(tmp_path)

    def test_missing_input_returns_400(self, client, tmp_path):
        res = client.post("/jobs", json=_job_body(tmp_path / "nope.aris"))
        assert res.status_code == 400
        assert "not found" in res.json()["detail"]

    def test_blank_input_returns_400(self, client):
        res = client.post("/jobs", json=_job_body('  ""  '))
        assert res.status_code == 400

    def test_output_dir_that_is_a_file_returns_400(self, client, tmp_path):
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")
        res = client.post(
            "/jobs", json=_job_body(input_file, output_dir=str(input_file))
        )
        assert res.status_code == 400
        assert "not a folder" in res.json()["detail"]


class TestEngineLoadFailure:
    """Regression: when the worker could not import fisheye.runner the job
    was accepted but stayed pending forever, with nothing shown in the UI."""

    @pytest.fixture(autouse=True)
    def broken_engine(self, monkeypatch):
        # None in sys.modules makes the import raise ModuleNotFoundError.
        import fisheye.runner  # noqa: F401

        monkeypatch.setitem(sys.modules, "fisheye.runner", None)

    def test_job_api_reports_failed_status_and_error(self, client, tmp_path):
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")

        res = client.post("/jobs", json=_job_body(input_file))
        assert res.status_code == 201
        job = _wait_for_terminal_status(client, res.json()["id"])

        assert job["status"] == "failed"
        assert "processing engine could not be loaded" in job["error"]
        assert "'fisheye.runner'" in job["error"]

    def test_stream_ends_with_the_error(self, client, tmp_path):
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")

        job_id = client.post("/jobs", json=_job_body(input_file)).json()["id"]
        _wait_for_terminal_status(client, job_id)

        with client.websocket_connect(f"/jobs/{job_id}/stream") as ws:
            while True:
                event = json.loads(ws.receive_text())
                if event["event"] == "done":
                    break
        assert event["status"] == "failed"
        assert "processing engine could not be loaded" in event["error"]


class TestGetJob:
    def test_not_found_returns_404(self, client):
        res = client.get("/jobs/does-not-exist")
        assert res.status_code == 404

    def test_found_returns_job_fields(self, client, make_job):
        make_job(
            id="job-123",
            status=JobStatus.COMPLETED,
            output_dir="/tmp/out",
            results=[{"absolute_up": "3"}],
        )
        res = client.get("/jobs/job-123")
        assert res.status_code == 200
        body = res.json()
        assert body["id"] == "job-123"
        assert body["status"] == "completed"
        assert body["output_dir"] == "/tmp/out"
        assert body["results"] == [{"absolute_up": "3"}]
        assert body["export_failures"] == []
        assert body["exports_saved"] == {}

    def test_reports_outputs_that_could_not_be_saved(self, client, make_job):
        failure = {
            "export_type": "fc",
            "file": "clipA.aris",
            "error": "[Errno 13] Permission denied: '/out/FCe_clipA_ID_.txt'",
        }
        make_job(
            id="job-123",
            status=JobStatus.COMPLETED,
            export_failures=[failure],
            exports_saved={"detailed_csv": 2},
        )

        body = client.get("/jobs/job-123").json()

        assert body["export_failures"] == [failure]
        assert body["exports_saved"] == {"detailed_csv": 2}


class TestCancelJob:
    def test_not_found_returns_404(self, client):
        res = client.delete("/jobs/does-not-exist")
        assert res.status_code == 404

    def test_pending_job_is_cancelled(self, client, make_job):
        job = make_job(id="job-123", status=JobStatus.PENDING)
        res = client.delete("/jobs/job-123")
        assert res.status_code == 204
        assert job.status == JobStatus.CANCELLED

    def test_running_job_is_cancelled(self, client, make_job):
        job = make_job(id="job-123", status=JobStatus.RUNNING)
        res = client.delete("/jobs/job-123")
        assert res.status_code == 204
        assert job.status == JobStatus.CANCELLED

    def test_already_completed_job_returns_404(self, client, make_job):
        job = make_job(id="job-123", status=JobStatus.COMPLETED)
        res = client.delete("/jobs/job-123")
        assert res.status_code == 404
        assert job.status == JobStatus.COMPLETED


class TestGetActive:
    def test_no_jobs_reports_inactive(self, client):
        res = client.get("/jobs/active")
        assert res.status_code == 200
        body = res.json()
        assert body["active"] is False
        assert body["idle_seconds"] is None

    def test_running_job_reports_active(self, client, make_job):
        make_job(id="job-123", status=JobStatus.RUNNING)
        res = client.get("/jobs/active")
        assert res.json()["active"] is True

    def test_exclude_job_id_ignores_that_job(self, client, make_job):
        make_job(id="job-123", status=JobStatus.RUNNING)
        res = client.get("/jobs/active", params={"exclude_job_id": "job-123"})
        assert res.json()["active"] is False

    def test_upload_in_progress_reports_active_with_no_jobs(self, client):
        job_manager.upload_started()
        try:
            res = client.get("/jobs/active")
            assert res.json()["active"] is True
        finally:
            job_manager.upload_finished()


def _write(path, content="data"):
    """Write a file as a job would and return the record the job keeps."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, newline="")
    return path


def _record(path, output_type, content="data"):
    return record_written_file(_write(path, content), output_type)


def _listing(client, job_id):
    res = client.get(f"/jobs/{job_id}/outputs")
    assert res.status_code == 200, res.text
    return res.json()


def _listed(client, job_id):
    return [f["filename"] for f in _listing(client, job_id)["files"]]


def _zipped(client, job_id):
    """Names in the job's ZIP, or None if it has nothing to download."""
    res = client.get(f"/jobs/{job_id}/outputs/download-all")
    if res.status_code == 404:
        return None
    assert res.status_code == 200, res.text
    with zipfile.ZipFile(BytesIO(res.content)) as zf:
        return sorted(zf.namelist())


def _fetch(client, job_id, name):
    return client.get(f"/jobs/{job_id}/outputs/{name}")


class TestListOutputs:
    def test_job_not_found_returns_404(self, client):
        res = client.get("/jobs/does-not-exist/outputs")
        assert res.status_code == 404

    def test_no_output_dir_returns_empty_list(self, client, make_job):
        make_job(id="job-123", output_dir=None, output_files=[])
        assert _listing(client, "job-123") == {
            "files": [],
            "changed": [],
            "legacy": False,
        }

    def test_missing_output_dir_of_a_job_that_wrote_nothing(
        self, client, make_job, tmp_path
    ):
        make_job(
            id="job-123", output_dir=str(tmp_path / "does-not-exist"), output_files=[]
        )
        assert _listing(client, "job-123")["files"] == []

    def test_lists_the_jobs_files_with_their_type_and_size(
        self, client, make_job, tmp_path
    ):
        files = [
            _record(tmp_path / "20260101_job-123_summary.csv", "summary_csv", "a,b\n"),
            _record(tmp_path / "clipA" / "FCe_clipA_ID_.txt", "fc", "fc file"),
            _record(tmp_path / "job-123_params.json", "settings", "{}"),
        ]
        make_job(id="job-123", output_dir=str(tmp_path), output_files=files)

        assert _listing(client, "job-123") == {
            "files": [
                {
                    "filename": "20260101_job-123_summary.csv",
                    "size_bytes": 4,
                    "type": "summary_csv",
                },
                {
                    "filename": "clipA/FCe_clipA_ID_.txt",
                    "size_bytes": 7,
                    "type": "fc",
                },
                {
                    "filename": "job-123_params.json",
                    "size_bytes": 2,
                    "type": "settings",
                },
            ],
            "changed": [],
            "legacy": False,
        }

    def test_leaves_out_a_file_that_has_been_deleted(self, client, make_job, tmp_path):
        kept = _record(tmp_path / "kept.csv", "detailed_csv")
        gone = _record(tmp_path / "gone.csv", "detailed_csv")
        (tmp_path / "gone.csv").unlink()
        make_job(id="job-123", output_dir=str(tmp_path), output_files=[kept, gone])

        listing = _listing(client, "job-123")

        assert [f["filename"] for f in listing["files"]] == ["kept.csv"]
        assert listing["changed"] == []

    def test_a_results_folder_that_has_gone_is_reported(
        self, client, make_job, tmp_path
    ):
        out = tmp_path / "out"
        files = [_record(out / "FCe_clipA_ID_.txt", "fc")]
        make_job(id="job-123", output_dir=str(out), output_files=files)
        (out / "FCe_clipA_ID_.txt").unlink()
        out.rmdir()

        res = client.get("/jobs/job-123/outputs")

        assert res.status_code == 503
        assert "results folder could not be found" in res.json()["detail"]
        assert str(out) in res.json()["detail"]

    def test_unreadable_folder_is_reported_not_raised(
        self, client, make_job, tmp_path, monkeypatch
    ):
        files = [_record(tmp_path / "FCe_clipA_ID_.txt", "fc")]
        make_job(id="job-123", output_dir=str(tmp_path), output_files=files)
        real_stat = Path.stat

        def stat(self, *args, **kwargs):
            if self.name == "FCe_clipA_ID_.txt":
                raise OSError(5, "Input/output error", str(self))
            return real_stat(self, *args, **kwargs)

        monkeypatch.setattr(Path, "stat", stat)

        res = client.get("/jobs/job-123/outputs")

        assert res.status_code == 503
        detail = res.json()["detail"]
        assert "results folder could not be read" in detail
        assert "Input/output error" in detail

    def test_unreadable_folder_of_an_older_job_is_reported(
        self, client, make_job, tmp_path, monkeypatch
    ):
        make_job(id="job-123", output_dir=str(tmp_path))

        def rglob(self, pattern):
            raise OSError(5, "Input/output error", str(self))

        monkeypatch.setattr(Path, "rglob", rglob)

        res = client.get("/jobs/job-123/outputs")

        assert res.status_code == 503
        assert "results folder could not be read" in res.json()["detail"]

    def test_download_routes_do_not_run_on_the_event_loop(self):
        # A drive that hangs would otherwise stall every other request,
        # including the one for the job's counts.
        import inspect

        from fisheye_ui.routes import jobs

        for route in (
            jobs.list_outputs,
            jobs.download_all_outputs,
            jobs.download_output,
        ):
            assert not inspect.iscoroutinefunction(route)


class TestDownloadOutput:
    def test_job_not_found_returns_404(self, client):
        res = client.get("/jobs/does-not-exist/outputs/foo.csv")
        assert res.status_code == 404

    def test_no_output_dir_returns_404(self, client, make_job):
        make_job(id="job-123", output_dir=None, output_files=[])
        res = client.get("/jobs/job-123/outputs/foo.csv")
        assert res.status_code == 404

    def test_missing_file_returns_404(self, client, make_job, tmp_path):
        make_job(id="job-123", output_dir=str(tmp_path), output_files=[])
        res = client.get("/jobs/job-123/outputs/foo.csv")
        assert res.status_code == 404

    def test_serves_a_file_the_job_wrote(self, client, make_job, tmp_path):
        files = [_record(tmp_path / "foo.csv", "detailed_csv", "a,b\n1,2\n")]
        make_job(id="job-123", output_dir=str(tmp_path), output_files=files)
        res = client.get("/jobs/job-123/outputs/foo.csv")
        assert res.status_code == 200
        assert res.text == "a,b\n1,2\n"

    def test_serves_nested_file(self, client, make_job, tmp_path):
        files = [_record(tmp_path / "clipA" / "detail.csv", "detailed_csv", "x\n1\n")]
        make_job(id="job-123", output_dir=str(tmp_path), output_files=files)
        res = client.get("/jobs/job-123/outputs/clipA/detail.csv")
        assert res.status_code == 200
        assert res.text == "x\n1\n"

    def test_path_traversal_outside_output_dir_is_rejected(
        self, client, make_job, tmp_path
    ):
        outside = tmp_path.parent / "secret.txt"
        outside.write_text("top secret")
        output_dir = tmp_path / "out"
        files = [_record(output_dir / "foo.csv", "detailed_csv")]
        make_job(id="job-123", output_dir=str(output_dir), output_files=files)

        res = client.get(f"/jobs/job-123/outputs/../{outside.name}")
        assert res.status_code in (400, 404)
        assert "top secret" not in res.text


class TestDownloadAllOutputs:
    @pytest.mark.parametrize("replacement, status", [(True, 409), (False, 503)])
    def test_change_during_zip_aborts_download(
        self, client, make_job, tmp_path, monkeypatch, replacement, status
    ):
        path = tmp_path / "clip.csv"
        files = [_record(path, "detailed_csv", "original")]
        make_job(id="job-123", output_dir=str(tmp_path), output_files=files)
        write = zipfile.ZipFile.write

        def change_then_write(archive, filename, **kwargs):
            if replacement:
                path.write_text("another job")
            else:
                path.unlink()
            write(archive, filename, **kwargs)

        monkeypatch.setattr(zipfile.ZipFile, "write", change_then_write)
        res = client.get("/jobs/job-123/outputs/download-all")
        assert res.status_code == status
        assert "clip.csv" in res.json()["detail"]

    def test_disconnected_results_folder(self, client, make_job, tmp_path):
        folder = tmp_path / "drive"
        files = [_record(folder / "clip.csv", "detailed_csv")]
        make_job(id="job-123", output_dir=str(folder), output_files=files)
        folder.rename(tmp_path / "gone")
        assert client.get("/jobs/job-123/outputs/download-all").status_code == 503

    def test_job_not_found_returns_404(self, client):
        res = client.get("/jobs/does-not-exist/outputs/download-all")
        assert res.status_code == 404

    def test_no_output_dir_returns_404(self, client, make_job):
        make_job(id="job-123", output_dir=None, output_files=[])
        res = client.get("/jobs/job-123/outputs/download-all")
        assert res.status_code == 404

    def test_zips_the_jobs_files_and_nothing_else(self, client, make_job, tmp_path):
        files = [
            _record(tmp_path / "summary.csv", "summary_csv", "a,b\n1,2\n"),
            _record(tmp_path / "clipA" / "detail.csv", "detailed_csv", "x\n1\n"),
        ]
        (tmp_path / "raw.aris").write_text("binary-ish")
        (tmp_path / "raw.ddf").write_text("binary-ish")
        make_job(id="job-123", output_dir=str(tmp_path), output_files=files)

        res = client.get("/jobs/job-123/outputs/download-all")
        assert res.status_code == 200
        with zipfile.ZipFile(BytesIO(res.content)) as zf:
            assert set(zf.namelist()) == {"summary.csv", "clipA/detail.csv"}
            assert zf.read("clipA/detail.csv") == b"x\n1\n"

    def test_a_job_with_nothing_to_download_says_so(self, client, make_job, tmp_path):
        make_job(id="job-123", output_dir=str(tmp_path), output_files=[])
        res = client.get("/jobs/job-123/outputs/download-all")
        assert res.status_code == 404
        assert res.json()["detail"] == "This job has no output files to download."


class TestDownloadsAreTheJobsOwnFiles:
    """A results folder is not one job's alone: another run can save to it,
    and people keep other files there. Each case is checked through all
    three routes - the list, the ZIP and the single file - since a file
    kept out of one and served by another is still offered."""

    def test_two_runs_into_one_folder_each_offer_only_their_own(
        self, client, make_job, tmp_path
    ):
        first = [
            _record(tmp_path / "20260101_job-a_summary.csv", "summary_csv", "first"),
            _record(tmp_path / "FCe_clipA_ID_.txt", "fc", "first run"),
        ]
        second = [
            _record(tmp_path / "20260102_job-b_summary.csv", "summary_csv", "second"),
            _record(tmp_path / "FCe_clipB_ID_.txt", "fc", "second run"),
        ]
        make_job(id="job-a", output_dir=str(tmp_path), output_files=first)
        make_job(id="job-b", output_dir=str(tmp_path), output_files=second)

        assert _listed(client, "job-a") == [
            "20260101_job-a_summary.csv",
            "FCe_clipA_ID_.txt",
        ]
        assert _zipped(client, "job-a") == _listed(client, "job-a")
        assert _listed(client, "job-b") == [
            "20260102_job-b_summary.csv",
            "FCe_clipB_ID_.txt",
        ]
        assert _zipped(client, "job-b") == _listed(client, "job-b")

        assert _fetch(client, "job-a", "FCe_clipA_ID_.txt").text == "first run"
        assert _fetch(client, "job-a", "FCe_clipB_ID_.txt").status_code == 404
        assert _fetch(client, "job-a", "20260102_job-b_summary.csv").status_code == 404
        assert _fetch(client, "job-b", "20260101_job-a_summary.csv").status_code == 404

    def test_a_file_overwritten_by_a_later_run_leaves_the_first_runs_downloads(
        self, client, make_job, tmp_path
    ):
        """FC files are named after the clip, so a second run on a clip of
        the same name replaces the first run's file."""
        fc = tmp_path / "FCe_clipA_ID_.txt"
        first = [
            _record(tmp_path / "20260101_job-a_summary.csv", "summary_csv"),
            _record(fc, "fc", "first run: 3 fish"),
        ]
        make_job(id="job-a", output_dir=str(tmp_path), output_files=first)
        assert _listed(client, "job-a") == [
            "20260101_job-a_summary.csv",
            "FCe_clipA_ID_.txt",
        ]

        second = [_record(fc, "fc", "second run: 12 fish, more text")]
        make_job(id="job-b", output_dir=str(tmp_path), output_files=second)

        listing = _listing(client, "job-a")
        assert [f["filename"] for f in listing["files"]] == [
            "20260101_job-a_summary.csv"
        ]
        assert listing["changed"] == ["FCe_clipA_ID_.txt"]
        assert _zipped(client, "job-a") == ["20260101_job-a_summary.csv"]
        refused = _fetch(client, "job-a", "FCe_clipA_ID_.txt")
        assert refused.status_code == 409
        assert "replaced or changed" in refused.json()["detail"]
        assert "second run" not in refused.text

        # The second run owns the file now in the folder.
        assert _listed(client, "job-b") == ["FCe_clipA_ID_.txt"]
        assert _fetch(client, "job-b", "FCe_clipA_ID_.txt").text.startswith(
            "second run"
        )

    def test_a_rewrite_of_the_same_size_is_noticed_by_its_time(
        self, client, make_job, tmp_path
    ):
        fc = tmp_path / "FCe_clipA_ID_.txt"
        record = _record(fc, "fc", "run 1")
        make_job(id="job-a", output_dir=str(tmp_path), output_files=[record])

        fc.write_text("run 2")
        stat = fc.stat()
        # One millisecond later: far less than a whole-second comparison
        # would notice.
        os.utime(fc, ns=(stat.st_atime_ns, record["mtime_ns"] + 1_000_000))

        assert fc.stat().st_size == record["size"]
        assert _listed(client, "job-a") == []
        assert _listing(client, "job-a")["changed"] == ["FCe_clipA_ID_.txt"]
        assert _zipped(client, "job-a") is None
        assert _fetch(client, "job-a", "FCe_clipA_ID_.txt").status_code == 409

    def test_a_file_left_by_a_failed_write_is_not_offered(
        self, client, make_job, tmp_path
    ):
        """Only a write fisheye reported as finished is recorded."""
        job = make_job(id="job-123", output_dir=str(tmp_path), output_files=[])
        queue = _ProgressQueue([], [], [], {}, job.output_files)
        _write(tmp_path / "20260101_job-123_clipA.csv", "half a fi")
        queue.put(
            {
                "event": "export_failed",
                "export_type": "detailed_csv",
                "error": "[Errno 28] No space left on device",
            }
        )
        good = _write(tmp_path / "FCe_clipA_ID_.txt", "complete")
        queue.put({"event": "exported_fc_txt", "output_dir": str(good)})

        assert _listed(client, "job-123") == ["FCe_clipA_ID_.txt"]
        assert _zipped(client, "job-123") == ["FCe_clipA_ID_.txt"]
        assert (
            _fetch(client, "job-123", "20260101_job-123_clipA.csv").status_code == 404
        )

    def test_an_unrelated_document_in_the_folder_is_not_offered(
        self, client, make_job, tmp_path
    ):
        files = [_record(tmp_path / "FCe_clipA_ID_.txt", "fc")]
        _write(tmp_path / "field notes.docx", "private")
        _write(tmp_path / "old" / "FCe_clipZ_ID_.txt", "an earlier season")
        make_job(id="job-123", output_dir=str(tmp_path), output_files=files)

        assert _listed(client, "job-123") == ["FCe_clipA_ID_.txt"]
        assert _zipped(client, "job-123") == ["FCe_clipA_ID_.txt"]
        for name in ("field notes.docx", "old/FCe_clipZ_ID_.txt"):
            res = _fetch(client, "job-123", name)
            assert res.status_code == 404
            assert "private" not in res.text

    def test_an_older_record_offers_only_files_named_with_its_job_id(
        self, client, make_job, tmp_path
    ):
        """A record from before jobs kept a list of their files. Whose the
        clip-named files are cannot be told, so they are not offered."""
        for name in (
            "20260101_120000_job-old_summary.csv",
            "20260101_120000_job-old_clipA.csv",
            "nested/20260101_120000_job-old_clipB.csv",
            "job-old_params.json",
            "FCe_clipA_ID_.txt",
            "clipA.txt",
            "field notes.docx",
            "20260102_120000_job-other_summary.csv",
            "job-other_params.json",
            "job-old_notes.txt",
        ):
            _write(tmp_path / name)
        make_job(id="job-old", output_dir=str(tmp_path))
        expected = [
            "20260101_120000_job-old_clipA.csv",
            "20260101_120000_job-old_summary.csv",
            "job-old_params.json",
            "nested/20260101_120000_job-old_clipB.csv",
        ]

        listing = _listing(client, "job-old")

        assert listing["legacy"] is True
        assert [f["filename"] for f in listing["files"]] == expected
        assert {f["filename"]: f["type"] for f in listing["files"]} == {
            "20260101_120000_job-old_clipA.csv": "detailed_csv",
            "20260101_120000_job-old_summary.csv": "summary_csv",
            "job-old_params.json": "settings",
            "nested/20260101_120000_job-old_clipB.csv": "detailed_csv",
        }
        assert _zipped(client, "job-old") == expected
        assert (
            _fetch(client, "job-old", "20260101_120000_job-old_summary.csv").status_code
            == 200
        )
        for name in (
            "FCe_clipA_ID_.txt",
            "field notes.docx",
            "20260102_120000_job-other_summary.csv",
        ):
            assert _fetch(client, "job-old", name).status_code == 404

    def test_an_older_record_serves_nothing_from_outside_the_results_folder(
        self, client, make_job, tmp_path
    ):
        """A link in the folder, named like one of the job's own files, is
        not a file in the folder. The rule for older records goes by name,
        so it has to check where each name leads."""
        out = tmp_path / "out"
        _write(out / "20260101_job-old_summary.csv", "the real summary")
        outside = tmp_path / "elsewhere"
        _write(outside / "secret.csv", "top secret")
        _write(outside / "20260101_job-old_clipB.csv", "also secret")
        try:
            (out / "20260101_job-old_clipA.csv").symlink_to(outside / "secret.csv")
            (out / "linked").symlink_to(outside, target_is_directory=True)
        except OSError:
            pytest.skip("this system cannot make symbolic links")
        make_job(id="job-old", output_dir=str(out))

        assert _listed(client, "job-old") == ["20260101_job-old_summary.csv"]
        assert _zipped(client, "job-old") == ["20260101_job-old_summary.csv"]
        for name in (
            "20260101_job-old_clipA.csv",
            "linked/20260101_job-old_clipB.csv",
            "linked/secret.csv",
        ):
            res = _fetch(client, "job-old", name)
            assert res.status_code == 404
            assert "secret" not in res.text
        res = client.get("/jobs/job-old/outputs/download-all")
        assert b"secret" not in res.content

    def test_an_older_record_follows_a_link_that_stays_inside_the_folder(
        self, client, make_job, tmp_path
    ):
        """Only as far as the file it leads to, and under that file's own
        name: the link is not a second copy to offer."""
        out = tmp_path / "out"
        _write(out / "runs" / "20260101_job-old_summary.csv", "the real summary")
        try:
            (out / "latest").symlink_to(out / "runs", target_is_directory=True)
            (out / "20260101_job-old_copy.csv").symlink_to(out / "field notes.txt")
        except OSError:
            pytest.skip("this system cannot make symbolic links")
        _write(out / "field notes.txt", "private")
        make_job(id="job-old", output_dir=str(out))

        assert _listed(client, "job-old") == ["runs/20260101_job-old_summary.csv"]
        assert _zipped(client, "job-old") == ["runs/20260101_job-old_summary.csv"]
        # A link named like the job's file, leading to a file that is not.
        assert _fetch(client, "job-old", "20260101_job-old_copy.csv").status_code == 404

    def test_a_results_folder_reached_through_a_link_still_works(
        self, client, make_job, tmp_path
    ):
        real = tmp_path / "real"
        _write(real / "20260101_job-old_summary.csv", "the real summary")
        recorded = [_record(real / "FCe_clipA_ID_.txt", "fc")]
        try:
            (tmp_path / "out").symlink_to(real, target_is_directory=True)
        except OSError:
            pytest.skip("this system cannot make symbolic links")
        make_job(id="job-old", output_dir=str(tmp_path / "out"))
        make_job(id="job-new", output_dir=str(tmp_path / "out"), output_files=recorded)

        assert _listed(client, "job-old") == ["20260101_job-old_summary.csv"]
        assert (
            _fetch(client, "job-old", "20260101_job-old_summary.csv").text
            == "the real summary"
        )
        assert _listed(client, "job-new") == ["FCe_clipA_ID_.txt"]

    def test_a_job_that_wrote_nothing_offers_nothing(self, client, make_job, tmp_path):
        """An empty list is not a missing one. A job that failed to save
        anything must never fall back to the rule for older records, even
        with files in the folder that rule would pick up."""
        for name in (
            "20260101_120000_job-new_summary.csv",
            "20260101_120000_job-new_clipA.csv",
            "job-new_params.json",
            "FCe_clipA_ID_.txt",
        ):
            _write(tmp_path / name)
        make_job(id="job-new", output_dir=str(tmp_path), output_files=[])

        assert _listing(client, "job-new") == {
            "files": [],
            "changed": [],
            "legacy": False,
        }
        assert _zipped(client, "job-new") is None
        assert (
            _fetch(client, "job-new", "20260101_120000_job-new_summary.csv").status_code
            == 404
        )

    def test_an_empty_list_survives_a_restart_as_an_empty_list(self, isolated_dirs):
        from fisheye_ui.job_manager import Job, JobManager

        manager = JobManager()
        for job_id, output_files in (("job-new", []), ("job-old", None)):
            manager._persist(
                Job(
                    id=job_id,
                    status=JobStatus.COMPLETED,
                    created_at=datetime(2026, 1, 1),
                    config={},
                    output_files=output_files,
                )
            )
        # An older record has no such field at all.
        path = isolated_dirs["jobs_dir"] / "job-old.json"
        record = json.loads(path.read_text())
        del record["output_files"]
        path.write_text(json.dumps(record))

        reloaded = JobManager()

        assert reloaded.get_job("job-new").output_files == []
        assert reloaded.get_job("job-old").output_files is None

    def test_a_recorded_path_outside_the_results_folder_is_refused(
        self, client, make_job, tmp_path
    ):
        out = tmp_path / "out"
        inside = _record(out / "FCe_clipA_ID_.txt", "fc")
        outside = _record(tmp_path / "elsewhere" / "secret.txt", "fc", "top secret")
        make_job(id="job-123", output_dir=str(out), output_files=[inside, outside])

        assert _listed(client, "job-123") == ["FCe_clipA_ID_.txt"]
        assert _zipped(client, "job-123") == ["FCe_clipA_ID_.txt"]
        for name in ("../elsewhere/secret.txt", "secret.txt", "elsewhere/secret.txt"):
            res = _fetch(client, "job-123", name)
            assert res.status_code in (400, 404)
            assert "top secret" not in res.text

    def test_a_record_that_makes_no_sense_is_skipped(self, client, make_job, tmp_path):
        good = _record(tmp_path / "FCe_clipA_ID_.txt", "fc")
        make_job(
            id="job-123",
            output_dir=str(tmp_path),
            output_files=[{"type": "fc"}, "not a record", good],
        )

        assert _listed(client, "job-123") == ["FCe_clipA_ID_.txt"]


def _summary(**changes):
    summary = {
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
    summary.update(changes)
    return summary


def _read_until_done(ws):
    messages = []
    while True:
        messages.append(json.loads(ws.receive_text()))
        if messages[-1]["event"] == "done":
            return messages


class TestJobSummary:
    def test_get_job_returns_the_summary(self, client, make_job):
        job = make_job(
            id="job-123",
            status=JobStatus.RUNNING,
            progress_queue=_ProgressQueue([], [], [], {}),
        )
        job.progress_queue.put({"event": "files_discovered", "num_files": 3})
        job.progress_queue.put({"event": "FC_txt_exists_already", "file": "a.aris"})

        body = client.get("/jobs/job-123").json()

        assert body["summary"] == _summary(revision=2, files_total=3, files_skipped=1)

    def test_requests_are_answered_while_an_event_is_being_recorded(
        self, client, make_job
    ):
        """These run on the event loop. Waiting there for the job's thread
        would stall the whole server, not just this request."""
        job = make_job(
            id="job-123",
            status=JobStatus.RUNNING,
            progress_queue=_ProgressQueue([], [], [], {}),
        )
        q = job.progress_queue
        q.put({"event": "files_discovered", "num_files": 3})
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

        answers = {}

        def ask():
            answers["job"] = client.get("/jobs/job-123").json()
            with client.websocket_connect("/jobs/job-123/stream") as ws:
                answers["stream"] = json.loads(ws.receive_text())

        asker = threading.Thread(target=ask, daemon=True)
        asker.start()
        asker.join(5)
        try:
            assert not asker.is_alive(), "a request waited for the event in progress"
            assert answers["job"]["summary"]["files_total"] == 3
            assert answers["stream"]["summary"]["files_total"] == 3
        finally:
            release.set()
            job.status = JobStatus.COMPLETED
            writer.join(5)

    def test_get_job_returns_a_saved_summary(self, client, make_job):
        saved = _summary(revision=7, files_total=2, job_finished=True)
        make_job(id="job-123", status=JobStatus.COMPLETED, summary=saved)

        assert client.get("/jobs/job-123").json()["summary"] == saved

    def test_get_job_has_no_summary_for_an_older_record(self, client, make_job):
        make_job(id="job-123", status=JobStatus.COMPLETED)

        assert client.get("/jobs/job-123").json()["summary"] is None

    def test_get_job_returns_the_error_type(self, client, make_job):
        make_job(
            id="job-123",
            status=JobStatus.FAILED,
            error="nothing saved",
            error_type="ExportFailed",
        )

        assert client.get("/jobs/job-123").json()["error_type"] == "ExportFailed"

    def test_stream_sends_the_summary_on_connection(self, client, make_job):
        job = make_job(
            id="job-123",
            status=JobStatus.RUNNING,
            progress_queue=_ProgressQueue([], [], [], {}),
        )
        job.progress_queue.put({"event": "files_discovered", "num_files": 3})
        # Read by an earlier viewer: this one never sees the event itself.
        job.progress_queue.get()

        with client.websocket_connect("/jobs/job-123/stream") as ws:
            first = json.loads(ws.receive_text())
            job.status = JobStatus.COMPLETED
            _read_until_done(ws)

        assert first == {
            "event": "summary",
            "summary": _summary(revision=1, files_total=3),
        }

    def test_stream_sends_the_summary_when_it_changes(self, client, make_job):
        job = make_job(
            id="job-123",
            status=JobStatus.RUNNING,
            progress_queue=_ProgressQueue([], [], [], {}),
        )

        with client.websocket_connect("/jobs/job-123/stream") as ws:
            assert json.loads(ws.receive_text())["summary"]["revision"] == 0

            job.progress_queue.put({"event": "files_discovered", "num_files": 3})
            assert json.loads(ws.receive_text()) == {
                "event": "files_discovered",
                "num_files": 3,
            }
            assert json.loads(ws.receive_text()) == {
                "event": "summary",
                "summary": _summary(revision=1, files_total=3),
            }

            # An event that changes nothing in the summary sends no new one.
            job.progress_queue.put({"event": "initialized_tracker"})
            assert json.loads(ws.receive_text()) == {"event": "initialized_tracker"}

            job.progress_queue.put({"event": "processed_file_stats", "file_index": 0})
            assert json.loads(ws.receive_text())["event"] == "processed_file_stats"
            assert json.loads(ws.receive_text())["summary"] == _summary(
                revision=2, files_total=3, files_complete=1
            )

            job.status = JobStatus.COMPLETED
            _read_until_done(ws)

    def test_stream_sends_the_summary_before_done(self, client, make_job):
        """Whatever was sent before, so a page that has just connected to a
        finished job has the final picture when it is told the outcome."""
        job = make_job(
            id="job-123",
            status=JobStatus.RUNNING,
            progress_queue=_ProgressQueue([], [], [], {}),
        )
        job.progress_queue.put({"event": "files_discovered", "num_files": 1})
        job.progress_queue.put({"event": "job_finished", "duration_sec": 2})
        job.status = JobStatus.COMPLETED

        with client.websocket_connect("/jobs/job-123/stream") as ws:
            messages = _read_until_done(ws)

        final = _summary(revision=2, files_total=1, job_finished=True)
        assert messages[-2] == {"event": "summary", "summary": final}
        assert messages[-1]["event"] == "done"

    def test_stream_of_a_reloaded_job_sends_its_saved_summary(self, client, make_job):
        saved = _summary(revision=9, files_total=2, files_skipped=1, job_finished=True)
        make_job(id="job-123", status=JobStatus.COMPLETED, summary=saved)

        with client.websocket_connect("/jobs/job-123/stream") as ws:
            messages = _read_until_done(ws)

        assert messages[0] == {"event": "summary", "summary": saved}
        assert messages[-2] == {"event": "summary", "summary": saved}

    def test_two_viewers_both_end_with_the_same_summary(self, client, make_job):
        """The events themselves go to whichever viewer reads them first;
        the summary must not depend on which one that was."""
        job = make_job(
            id="job-123",
            status=JobStatus.RUNNING,
            progress_queue=_ProgressQueue([], [], [], {}),
        )
        events = [
            {"event": "files_discovered", "num_files": 2},
            {"event": "processed_file_stats", "file_index": 0},
            {
                "event": "safe_execution_failed",
                "function": "_run",
                "error": "CUDA out of memory",
                "retries": 3,
            },
            {"event": "job_finished", "duration_sec": 4},
        ]

        with client.websocket_connect("/jobs/job-123/stream") as first:
            with client.websocket_connect("/jobs/job-123/stream") as second:
                assert json.loads(first.receive_text())["event"] == "summary"
                assert json.loads(second.receive_text())["event"] == "summary"
                for event in events:
                    job.progress_queue.put(event)
                    time.sleep(0.05)
                job.status = JobStatus.COMPLETED
                seen_by_first = _read_until_done(first)
                seen_by_second = _read_until_done(second)

        final = _summary(
            revision=4,
            files_total=2,
            files_complete=1,
            job_finished=True,
            file_failures=[
                {
                    "file": None,
                    "error": "CUDA out of memory",
                    "unreadable": False,
                    "cause": None,
                }
            ],
        )
        for messages in (seen_by_first, seen_by_second):
            assert messages[-2] == {"event": "summary", "summary": final}
            revisions = [
                m["summary"]["revision"] for m in messages if m["event"] == "summary"
            ]
            assert revisions == sorted(revisions)
        # Between them they saw each event exactly once.
        forwarded = [
            m
            for m in seen_by_first + seen_by_second
            if m["event"] not in ("summary", "done")
        ]
        assert sorted(m["event"] for m in forwarded) == sorted(
            e["event"] for e in events
        )


class TestStreamJobProgress:
    def test_unknown_job_closes_with_4004(self, client):
        with pytest.raises(WebSocketDisconnect) as exc_info:
            with client.websocket_connect("/jobs/does-not-exist/stream") as ws:
                ws.receive_text()
        assert exc_info.value.code == 4004

    def test_forwards_queued_events_then_sends_done(self, client, make_job):
        job = make_job(id="job-123", status=JobStatus.RUNNING)
        job.progress_queue.put({"event": "job_started"})

        with client.websocket_connect("/jobs/job-123/stream") as ws:
            first = json.loads(ws.receive_text())
            assert first == {"event": "job_started"}

            job.status = JobStatus.COMPLETED
            final = json.loads(ws.receive_text())
            assert final == {
                "event": "done",
                "status": "completed",
                "error": None,
                "error_type": None,
            }

    def test_done_event_reports_failure_error(self, client, make_job):
        job = make_job(id="job-123", status=JobStatus.RUNNING)
        job.status = JobStatus.FAILED
        job.error = "boom"
        job.error_type = "RuntimeError"

        with client.websocket_connect("/jobs/job-123/stream") as ws:
            final = json.loads(ws.receive_text())
            assert final == {
                "event": "done",
                "status": "failed",
                "error": "boom",
                "error_type": "RuntimeError",
            }


class TestInterruptedJobRoutes:
    """A job that was running when FishEye stopped, as the routes serve it
    once FishEye has started again."""

    def _reloaded(self, make_job, tmp_path):
        files = [
            _record(tmp_path / "job-123_params.json", "settings", "{}"),
            _record(tmp_path / "FCe_clipA_ID_.txt", "fc", "fc for clipA"),
        ]
        job = make_job(
            id="job-123",
            status=JobStatus.RUNNING,
            config={"export_options": ["fc"]},
            output_dir=str(tmp_path),
            output_files=files,
            summary={
                "revision": 4,
                "files_total": 6,
                "files_complete": 1,
                "files_skipped": 0,
                "job_finished": False,
                "file_failures": [],
                "export_failures": [],
            },
        )
        job_manager._persist(job)
        job_manager._jobs.clear()
        job_manager._reload_from_disk()

    def test_the_job_says_it_was_interrupted_and_how_far_it_got(
        self, client, make_job, tmp_path
    ):
        self._reloaded(make_job, tmp_path)

        body = client.get("/jobs/job-123").json()
        assert body["status"] == "failed"
        assert body["error_type"] == "Interrupted"
        assert "interrupted" in body["error"]
        assert body["summary"]["files_complete"] == 1
        assert body["summary"]["files_total"] == 6

    def test_the_files_it_had_written_are_listed_and_download(
        self, client, make_job, tmp_path
    ):
        self._reloaded(make_job, tmp_path)

        listed = client.get("/jobs/job-123/outputs").json()
        assert sorted(f["filename"] for f in listed["files"]) == [
            "FCe_clipA_ID_.txt",
            "job-123_params.json",
        ]

        one = client.get("/jobs/job-123/outputs/FCe_clipA_ID_.txt")
        assert one.status_code == 200
        assert one.text == "fc for clipA"

        everything = client.get("/jobs/job-123/outputs/download-all")
        assert everything.status_code == 200
        with zipfile.ZipFile(BytesIO(everything.content)) as zf:
            assert sorted(zf.namelist()) == ["FCe_clipA_ID_.txt", "job-123_params.json"]

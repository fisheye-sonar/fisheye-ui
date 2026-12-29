"""Every finished recording in a job's results folder, for the Results page
(fisheye_ui/folder_results.py)."""

from datetime import datetime

import pytest
from fisheye.processed_files import (
    NOTE_COUNTS_UNKNOWN,
    NOTE_ECHOTASTIC_KEPT,
    ProcessedFilesRecord,
)

from fisheye_ui.enums import JobStatus
from fisheye_ui.folder_results import folder_results


def _snapshot_row(name, job_id, up=1, down=0, **extra):
    """A row of Job.folder_snapshot, as fisheye's folder_snapshot gives it."""
    known = up is not None
    row = {
        "Source.Name": name,
        "absolute_up": up if known else None,
        "absolute_down": down if known else None,
        "net_count": up - down if known else None,
        "job_id": job_id,
        "job_started_at": "2026-12-20T09:00:00-08:00",
        "processed_at": "2026-12-20T09:05:00-08:00",
        "exports": "fc; detailed_csv",
        "note": "",
    }
    row.update(extra)
    return row


def _result(name, up, down):
    """A row of Job.results, as job_manager.summarize_results gives it."""
    return {
        "Source.Name": name,
        "file_index": 0,
        "absolute_up": up,
        "absolute_down": down,
        "net_count": up - down,
    }


@pytest.fixture
def folders(tmp_path):
    recordings = tmp_path / "recordings"
    results = tmp_path / "results"
    recordings.mkdir()
    results.mkdir()
    for name in ("a.aris", "b.aris", "c.aris"):
        (recordings / name).write_text("data")
    return recordings, results


@pytest.fixture
def job_in(make_job, folders):
    recordings, results = folders

    def _job(**overrides):
        defaults = dict(
            id="this-job",
            status=JobStatus.COMPLETED,
            config={"input_path": str(recordings)},
            output_dir=str(results),
            finished_at=datetime(2026, 12, 27, 18, 0, 0),
        )
        defaults.update(overrides)
        return make_job(**defaults)

    return _job


class TestFolderResults:
    def test_lists_the_jobs_recordings_and_those_of_other_runs(self, job_in):
        snapshot = [
            _snapshot_row("a.aris", "earlier-job", up=4, down=1),
            _snapshot_row(
                "b.aris",
                "this-job",
                up=2,
                job_started_at="2026-12-27T09:00:00-08:00",
                processed_at="2026-12-27T09:05:00-08:00",
                exports="fc",
            ),
        ]

        found = folder_results(
            job_in(results=[_result("b.aris", 2, 0)], folder_snapshot=snapshot)
        )

        assert found.snapshot is True
        assert [(r.name, r.this_job, r.net_count) for r in found.recordings] == [
            ("a.aris", False, 3),
            ("b.aris", True, 2),
        ]
        assert found.recordings[0].exports == ["fc", "detailed_csv"]
        assert found.this_job.model_dump() == {
            "recordings": 1,
            "absolute_up": 2,
            "absolute_down": 0,
            "net_count": 2,
            "unknown_counts": 0,
        }
        assert found.folder.model_dump() == {
            "recordings": 2,
            "absolute_up": 6,
            "absolute_down": 1,
            "net_count": 5,
            "unknown_counts": 0,
        }
        assert [run.model_dump() for run in found.runs] == [
            {
                "job_id": "earlier-job",
                "job_started_at": "2026-12-20T09:00:00-08:00",
                "recordings": 1,
                "exports": ["fc", "detailed_csv"],
                "echotastic_kept": 0,
                "this_job": False,
            },
            {
                "job_id": "this-job",
                "job_started_at": "2026-12-27T09:00:00-08:00",
                "recordings": 1,
                "exports": ["fc"],
                "echotastic_kept": 0,
                "this_job": True,
            },
        ]

    def test_a_recording_with_unknown_counts_is_left_out_of_the_folder_total(
        self, job_in
    ):
        snapshot = [
            _snapshot_row(
                "a.aris",
                "",
                up=None,
                job_started_at="",
                processed_at="",
                exports="fc",
                note=NOTE_COUNTS_UNKNOWN,
            ),
            _snapshot_row("b.aris", "this-job", up=2),
        ]

        found = folder_results(
            job_in(results=[_result("b.aris", 2, 0)], folder_snapshot=snapshot)
        )

        earlier = found.recordings[0]
        assert earlier.name == "a.aris"
        assert earlier.net_count is None
        assert earlier.note == NOTE_COUNTS_UNKNOWN
        assert found.folder.recordings == 2
        assert found.folder.unknown_counts == 1
        assert found.folder.net_count == 2

    def test_it_is_what_the_folder_held_when_the_job_ended(self, folders, job_in):
        """A later job that overwrites the folder does not change what an
        earlier job's page shows."""
        _, results = folders
        snapshot = [_snapshot_row("a.aris", "this-job", up=4)]
        job = job_in(results=[_result("a.aris", 4, 0)], folder_snapshot=snapshot)

        record = ProcessedFilesRecord(results)
        record.add(_snapshot_row("a.aris", "later-job", up=9, status="finished"))
        record.add(_snapshot_row("b.aris", "later-job", up=1, status="finished"))

        found = folder_results(job)
        assert [(r.name, r.job_id, r.net_count) for r in found.recordings] == [
            ("a.aris", "this-job", 4)
        ]
        assert found.folder.net_count == 4

    def test_a_kept_echotastic_file_is_flagged(self, job_in):
        snapshot = [
            _snapshot_row(
                "a.aris",
                "this-job",
                note=f"{NOTE_ECHOTASTIC_KEPT}: it has been changed since FishEye wrote it",
            ),
            _snapshot_row("b.aris", "this-job"),
        ]

        found = folder_results(job_in(folder_snapshot=snapshot))

        assert [r.echotastic_kept for r in found.recordings] == [True, False]
        assert found.runs[0].echotastic_kept == 1

    def test_the_jobs_own_counts_stand_in_when_no_row_reached_the_record(self, job_in):
        snapshot = [_snapshot_row("a.aris", "earlier-job", up=4)]

        found = folder_results(
            job_in(
                results=[_result("a.aris", 9, 0), _result("b.aris", 2, 1)],
                folder_snapshot=snapshot,
            )
        )

        by_name = {r.name: r for r in found.recordings}
        # a was counted again by this job; its new row never reached the file.
        assert (by_name["a.aris"].this_job, by_name["a.aris"].net_count) == (True, 9)
        assert (by_name["b.aris"].this_job, by_name["b.aris"].net_count) == (True, 1)
        assert found.this_job.recordings == 2

    def test_a_job_with_nothing_kept_shows_its_own_counts_alone(self, folders, job_in):
        """A record from before the folder's contents were kept. The folder
        as it is now is not what that job left, so it is not read."""
        _, results = folders
        ProcessedFilesRecord(results).add(
            _snapshot_row("a.aris", "another-job", up=4, status="finished")
        )

        found = folder_results(job_in(results=[_result("b.aris", 2, 0)]))

        assert found.snapshot is False
        assert [(r.name, r.this_job) for r in found.recordings] == [("b.aris", True)]
        assert found.folder.net_count == 2

    def test_a_job_with_no_results_at_all(self, job_in):
        found = folder_results(job_in(output_dir=None))
        assert found.recordings == [] and found.folder.recordings == 0


class TestFolderResultsRoute:
    def test_returns_the_folder_for_a_job(self, client, job_in):
        job_in(
            results=[_result("b.aris", 2, 0)],
            folder_snapshot=[
                _snapshot_row("a.aris", "earlier-job", up=4),
                _snapshot_row(
                    "b.aris", "this-job", up=2, processed_at="2026-12-27T09:05:00-08:00"
                ),
            ],
        )

        res = client.get("/jobs/this-job/folder-results")

        assert res.status_code == 200
        body = res.json()
        assert [r["name"] for r in body["recordings"]] == ["a.aris", "b.aris"]
        assert body["this_job"]["net_count"] == 2
        assert body["folder"]["net_count"] == 6
        assert body["snapshot"] is True

    def test_unknown_job(self, client):
        assert client.get("/jobs/nope/folder-results").status_code == 404

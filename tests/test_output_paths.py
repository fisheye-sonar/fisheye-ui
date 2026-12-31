import json
from pathlib import Path

import pytest
from fisheye.common.file_system import _should_ignore_path, get_valid_files
from fisheye.processed_files import ProcessedFilesRecord

from fisheye_ui import output_paths
from fisheye_ui.output_paths import (
    _engine_ignores,
    discover_inputs,
    find_existing_results,
    known_settings,
    next_available_output_dir,
    reserve_new_output_dir,
    settings_differences,
)


def _any_finished(input_path, output_dir):
    """Whether any of the input recordings is already finished in the
    results folder."""
    return bool(find_existing_results(input_path, output_dir).finished)


class TestAnyRecordingFinished:
    def test_false_when_no_marker_exists(self, tmp_path):
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")
        output_dir = tmp_path / "out"
        output_dir.mkdir()

        assert _any_finished(input_file, output_dir) is False

    def test_true_when_marker_exists_for_single_file(self, tmp_path):
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")
        output_dir = tmp_path / "out"
        output_dir.mkdir()
        (output_dir / "FCe_clip_ID_.txt").write_text("marker")

        assert _any_finished(input_file, output_dir) is True

    def test_true_when_any_file_in_directory_has_a_marker(self, tmp_path):
        input_dir = tmp_path / "batch"
        input_dir.mkdir()
        (input_dir / "clipA.aris").write_text("data")
        (input_dir / "clipB.aris").write_text("data")
        output_dir = tmp_path / "out"
        output_dir.mkdir()
        (output_dir / "FCe_clipB_ID_.txt").write_text("marker")

        assert _any_finished(input_dir, output_dir) is True

    def test_false_for_directory_with_no_markers(self, tmp_path):
        input_dir = tmp_path / "batch"
        input_dir.mkdir()
        (input_dir / "clipA.aris").write_text("data")
        output_dir = tmp_path / "out"
        output_dir.mkdir()

        assert _any_finished(input_dir, output_dir) is False

    def test_false_when_input_path_is_neither_file_nor_dir(self, tmp_path):
        missing = tmp_path / "does-not-exist"
        output_dir = tmp_path / "out"
        output_dir.mkdir()

        assert _any_finished(missing, output_dir) is False


class TestNextAvailableOutputDir:
    def test_returns_timestamped_subfolder_under_base_dir(self, tmp_path):
        result = next_available_output_dir(tmp_path)

        assert result.parent == tmp_path
        assert result != tmp_path
        assert isinstance(result, Path)

    def test_never_a_folder_that_is_already_there(self, tmp_path):
        first = next_available_output_dir(tmp_path)
        first.mkdir()

        second = next_available_output_dir(tmp_path)

        assert second != first and not second.exists()
        assert second.parent == tmp_path


class TestReserveNewOutputDir:
    def test_the_folder_the_user_was_shown_is_the_one_used(self, tmp_path):
        shown = tmp_path / "20261227_090000"

        reserved = reserve_new_output_dir(tmp_path, str(shown))

        # Whatever the time is by now.
        assert reserved == shown
        assert reserved.is_dir()

    def test_two_jobs_are_never_given_the_same_folder(self, tmp_path):
        shown = str(tmp_path / "20261227_090000")

        first = reserve_new_output_dir(tmp_path, shown)
        second = reserve_new_output_dir(tmp_path, shown)
        third = reserve_new_output_dir(tmp_path)
        fourth = reserve_new_output_dir(tmp_path)

        assert len({first, second, third, fourth}) == 4
        assert all(folder.parent == tmp_path for folder in (second, third, fourth))

    @pytest.mark.parametrize(
        "shown",
        [
            "elsewhere/20261227_090000",
            "results/my results",
            "results/20261227_090000/deeper",
            "results/../20261227_090000",
        ],
    )
    def test_any_other_folder_sent_in_its_place_is_ignored(self, tmp_path, shown):
        """Only a folder this app would itself have offered is taken from
        the request: a subfolder of the results folder, named for a time."""
        base = tmp_path / "results"
        base.mkdir()

        reserved = reserve_new_output_dir(base, str(tmp_path / shown))

        assert reserved.parent == base
        assert reserved != tmp_path / shown
        assert sorted(p.name for p in tmp_path.iterdir()) == ["results"]
        assert sorted(p.name for p in base.iterdir()) == [reserved.name]

    def test_a_folder_that_cannot_be_made_is_left_to_the_job_to_report(
        self, tmp_path, monkeypatch
    ):
        def cannot(self, *args, **kwargs):
            raise PermissionError(13, "Permission denied")

        monkeypatch.setattr(Path, "mkdir", cannot)

        reserved = reserve_new_output_dir(tmp_path, str(tmp_path / "20261227_090000"))

        assert reserved == tmp_path / "20261227_090000"


class TestDiscoverInputs:
    def test_finds_supported_files_in_a_folder_and_its_subfolders(self, tmp_path):
        (tmp_path / "clipA.aris").write_text("data")
        (tmp_path / "nested").mkdir()
        (tmp_path / "nested" / "clipB.ddf").write_text("data")
        (tmp_path / "notes.txt").write_text("data")

        found = discover_inputs(tmp_path, tmp_path / "out")

        assert sorted(f.name for f in found.supported) == ["clipA.aris", "clipB.ddf"]
        assert found.already_processed == []
        assert found.miscased == []
        assert len(found.remaining) == 2

    def test_separates_files_that_already_have_results(self, tmp_path):
        (tmp_path / "clipA.aris").write_text("data")
        (tmp_path / "clipB.aris").write_text("data")
        out = tmp_path / "out"
        out.mkdir()
        (out / "FCe_clipA_ID_.txt").write_text("marker")

        found = discover_inputs(tmp_path, out)

        assert [f.name for f in found.already_processed] == ["clipA.aris"]
        assert [f.name for f in found.remaining] == ["clipB.aris"]

    def test_without_an_output_dir_results_sit_next_to_each_file(self, tmp_path):
        (tmp_path / "clipA.aris").write_text("data")
        (tmp_path / "FCe_clipA_ID_.txt").write_text("marker")

        found = discover_inputs(tmp_path, None)

        assert [f.name for f in found.already_processed] == ["clipA.aris"]
        assert found.remaining == []

    def test_agrees_with_fisheye_about_what_is_left_to_process(self, tmp_path):
        for name in ("clipA.aris", "clipB.aris", "clipC.ddf", "CLIPD.ARIS"):
            (tmp_path / name).write_text("data")
        out = tmp_path / "out"
        out.mkdir()
        (out / "FCe_clipB_ID_.txt").write_text("marker")

        found = discover_inputs(tmp_path, out)

        assert sorted(found.remaining) == sorted(get_valid_files(tmp_path, out))

    def test_reports_sonar_files_with_an_upper_case_extension(self, tmp_path):
        """fisheye's extension check is case-sensitive, so these are never
        processed. If that changes upstream this test should start failing,
        and the "rename it" messages can go."""
        (tmp_path / "FILE.ARIS").write_text("data")
        (tmp_path / "clip.Ddf").write_text("data")
        (tmp_path / "notes.txt").write_text("data")

        found = discover_inputs(tmp_path, None)

        assert found.supported == []
        assert sorted(f.name for f in found.miscased) == ["FILE.ARIS", "clip.Ddf"]
        assert get_valid_files(tmp_path, None) == []

    def test_single_file_with_an_upper_case_extension(self, tmp_path):
        file = tmp_path / "FILE.ARIS"
        file.write_text("data")

        found = discover_inputs(file, None)

        assert found.supported == []
        assert found.miscased == [file]

    def test_single_unsupported_file_is_not_miscased(self, tmp_path):
        file = tmp_path / "notes.txt"
        file.write_text("data")

        found = discover_inputs(file, None)

        assert found.supported == []
        assert found.miscased == []

    def test_ignores_hidden_folders_and_files(self, tmp_path):
        (tmp_path / ".hidden").mkdir()
        (tmp_path / ".hidden" / "FILE.ARIS").write_text("data")
        (tmp_path / "._FILE.ARIS").write_text("data")

        assert discover_inputs(tmp_path, None).miscased == []

    def test_missing_input_finds_nothing(self, tmp_path):
        found = discover_inputs(tmp_path / "gone", None)

        assert found.supported == []
        assert found.miscased == []


class TestEngineIgnoreRules:
    """The rename advice must only ever name a file fisheye would process
    once renamed, so the scan has to skip what fisheye skips."""

    @pytest.mark.parametrize(
        "relative",
        [
            "$RECYCLE.BIN/FILE.ARIS",
            "System Volume Information/FILE.ARIS",
            "Recovery/deep/er/FILE.ARIS",
            "lost+found/FILE.ARIS",
            ".Trashes/FILE.ARIS",
            "ok/.hidden/FILE.ARIS",
            "~FILE.ARIS",
            "._FILE.ARIS",
            "Thumbs.db.ARIS",
            "desktop.ini.DDF",
        ],
    )
    def test_a_file_fisheye_would_ignore_is_not_reported(self, tmp_path, relative):
        file = tmp_path / relative
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text("data")
        # With the right extension it still would not be processed...
        # (Renamed and renamed back, not written alongside: on a file system
        # that ignores case the two names are one file.)
        fixed = file.with_suffix(file.suffix.lower())
        file.rename(fixed)
        assert get_valid_files(tmp_path, None) == []
        fixed.rename(file)

        # ...so renaming it is not advice worth giving.
        assert discover_inputs(tmp_path, None).miscased == []

    def test_a_file_in_an_ordinary_subfolder_is_still_reported(self, tmp_path):
        (tmp_path / "2024" / "site A").mkdir(parents=True)
        file = tmp_path / "2024" / "site A" / "FILE.ARIS"
        file.write_text("data")

        assert discover_inputs(tmp_path, None).miscased == [file]

    @pytest.mark.parametrize(
        "path",
        [
            "clip.aris",
            "FILE.ARIS",
            "nested/clip.ddf",
            ".hidden/clip.aris",
            "a/.hidden/b/clip.aris",
            ".clip.aris",
            "._clip.aris",
            "~clip.aris",
            "~folder/clip.aris",
            "clip~.aris",
            "$RECYCLE.BIN/clip.aris",
            "System Volume Information/clip.aris",
            "vm_snapshots/clip.aris",
            "Config.Msi/clip.aris",
            "Recovery/clip.aris",
            "recovery/clip.aris",
            "Recovery files/clip.aris",
            "lost+found/clip.aris",
            "Trash-1000/clip.aris",
            "Trash-1001/clip.aris",
            "Thumbs.db",
            "Thumbs.db.aris",
            "thumbs.db",
            "ehthumbs.db",
            "desktop.ini",
            "Desktop.ini",
            "Thumbs.db/clip.aris",
            "/data/sonar/clip.aris",
            "/data/.cache/clip.aris",
            "/Volumes/Drive/Recovery/2024/clip.aris",
            "C:/Users/someone/Documents/clip.aris",
        ],
    )
    def test_agrees_with_fisheye_about_every_kind_of_path(self, path):
        """So the two cannot drift apart unnoticed: if fisheye changes what
        it ignores, this fails and _engine_ignores has to follow."""
        assert _engine_ignores(Path(path)) == _should_ignore_path(Path(path))

    def test_the_scan_is_skipped_when_supported_files_were_found(
        self, tmp_path, monkeypatch
    ):
        """Its result is only used to explain a run that found nothing, and
        it walks the whole input folder."""
        (tmp_path / "clip.aris").write_text("data")
        (tmp_path / "FILE.ARIS").write_text("data")
        monkeypatch.setattr(
            output_paths,
            "_miscased_files",
            lambda *args: pytest.fail("the scan should not have run"),
        )

        found = discover_inputs(tmp_path, None)

        assert [f.name for f in found.supported] == ["clip.aris"]
        assert found.miscased == []


class TestInputFolderInsideAnIgnoredFolder:
    """fisheye checks every part of a file's full path, so a folder that
    itself sits inside a hidden or system folder yields nothing at all."""

    @pytest.mark.parametrize("part", [".sonar", "Recovery", "$RECYCLE.BIN"])
    def test_fisheye_finds_nothing_there(self, tmp_path, part):
        folder = tmp_path / part / "clips"
        folder.mkdir(parents=True)
        (folder / "clip.aris").write_text("data")

        assert get_valid_files(folder, None) == []

    @pytest.mark.parametrize("part", [".sonar", "Recovery", "$RECYCLE.BIN"])
    def test_reports_the_folder_that_hides_the_files(self, tmp_path, part):
        folder = tmp_path / part / "clips"
        (folder / "nested").mkdir(parents=True)
        (folder / "clipA.aris").write_text("data")
        (folder / "nested" / "clipB.ddf").write_text("data")
        (folder / "notes.txt").write_text("data")

        found = discover_inputs(folder, None)

        assert found.supported == []
        assert found.miscased == []
        assert found.ignored_folder == part
        assert sorted(f.name for f in found.hidden_files) == ["clipA.aris", "clipB.ddf"]

    def test_the_input_folder_itself_can_be_the_hidden_one(self, tmp_path):
        folder = tmp_path / ".sonar"
        folder.mkdir()
        (folder / "clip.aris").write_text("data")

        found = discover_inputs(folder, None)

        assert found.ignored_folder == ".sonar"
        assert [f.name for f in found.hidden_files] == ["clip.aris"]

    def test_counts_files_that_would_also_need_renaming(self, tmp_path):
        folder = tmp_path / ".sonar"
        folder.mkdir()
        (folder / "FILE.ARIS").write_text("data")

        found = discover_inputs(folder, None)

        # Moving comes first: renaming alone would change nothing here.
        assert found.miscased == []
        assert [f.name for f in found.hidden_files] == ["FILE.ARIS"]

    def test_does_not_count_files_ignored_for_another_reason(self, tmp_path):
        folder = tmp_path / ".sonar"
        (folder / ".deeper").mkdir(parents=True)
        (folder / ".deeper" / "clip.aris").write_text("data")
        (folder / "._clip.aris").write_text("data")

        found = discover_inputs(folder, None)

        assert found.hidden_files == []
        assert found.ignored_folder is None

    def test_an_ordinary_folder_is_not_reported(self, tmp_path):
        (tmp_path / "notes.txt").write_text("data")

        found = discover_inputs(tmp_path, None)

        assert found.ignored_folder is None
        assert found.hidden_files == []

    def test_a_single_file_in_a_hidden_folder_is_processed_as_normal(self, tmp_path):
        """fisheye applies its ignore rules only when it walks a folder."""
        folder = tmp_path / ".sonar"
        folder.mkdir()
        file = folder / "clip.aris"
        file.write_text("data")

        found = discover_inputs(file, None)

        assert get_valid_files(file, None) == [file]
        assert found.supported == [file]
        assert found.ignored_folder is None


def _record_row(name, status="finished", **extra):
    row = {
        "Source.Name": name,
        "status": status,
        "absolute_up": 1,
        "absolute_down": 0,
        "net_count": 1,
        "job_id": "earlier-job",
        "model": "model.pt",
        "upstream_direction": "left",
        "distance_offset": 0.0,
    }
    row.update(extra)
    return row


OLD_SUMMARY = (
    "Source.Name,file_index,absolute_up,absolute_down,net_count,app_version\n"
    "{name},0,2,1,1,1.0.1\n"
)


class TestFinishedRuleIsTheEngines:
    """One rule for "already finished", the engine's own, not a copy."""

    @pytest.fixture
    def folders(self, tmp_path):
        recordings = tmp_path / "recordings"
        out = tmp_path / "out"
        recordings.mkdir()
        out.mkdir()
        (recordings / "clip.aris").write_text("data")
        return recordings, out

    def _all_agree_it_is_finished(self, recordings, out):
        assert _any_finished(recordings, out) is True
        assert discover_inputs(recordings, out).remaining == []
        assert get_valid_files(recordings, out) == []

    def test_nothing_is_finished_in_an_empty_folder(self, folders):
        recordings, out = folders
        assert _any_finished(recordings, out) is False
        assert discover_inputs(recordings, out).remaining == [recordings / "clip.aris"]
        assert get_valid_files(recordings, out) == [recordings / "clip.aris"]

    def test_a_finished_row_in_the_record_file(self, folders):
        recordings, out = folders
        ProcessedFilesRecord(out).add(_record_row("clip.aris"))
        self._all_agree_it_is_finished(recordings, out)

    def test_an_fc_file(self, folders):
        recordings, out = folders
        (out / "FCe_clip_ID_.txt").write_text("marker")
        self._all_agree_it_is_finished(recordings, out)

    def test_a_row_in_an_earlier_summary(self, folders):
        recordings, out = folders
        (out / "2026-10-01_job-0_summary.csv").write_text(
            OLD_SUMMARY.format(name="clip.aris")
        )
        self._all_agree_it_is_finished(recordings, out)

    def test_a_failed_attempt_is_not_finished(self, folders):
        recordings, out = folders
        ProcessedFilesRecord(out).add(_record_row("clip.aris", status="failed"))
        assert _any_finished(recordings, out) is False
        assert get_valid_files(recordings, out) == [recordings / "clip.aris"]


class TestFindExistingResults:
    def test_sorts_the_input_into_finished_and_remaining(self, tmp_path):
        recordings = tmp_path / "recordings"
        out = tmp_path / "out"
        recordings.mkdir()
        out.mkdir()
        for name in ("a.aris", "b.aris", "c.ddf"):
            (recordings / name).write_text("data")
        ProcessedFilesRecord(out).add(_record_row("a.aris"))
        (out / "FCe_c_ID_.txt").write_text("marker")

        found = find_existing_results(recordings, out)

        assert sorted(f.name for f in found.files) == ["a.aris", "b.aris", "c.ddf"]
        assert sorted(f.name for f in found.finished) == ["a.aris", "c.ddf"]
        assert [f.name for f in found.remaining] == ["b.aris"]

    def test_a_results_folder_that_does_not_exist_yet_has_nothing_finished(
        self, tmp_path
    ):
        (tmp_path / "clip.aris").write_text("data")
        found = find_existing_results(tmp_path, tmp_path / "not-made-yet")
        assert found.finished == []
        assert [f.name for f in found.remaining] == ["clip.aris"]


class TestSettingsDifferences:
    NEW = {"model": "model.pt", "upstream_direction": "left", "distance_offset": 0.0}

    def _found(self, tmp_path, *rows):
        out = tmp_path / "out"
        out.mkdir()
        record = ProcessedFilesRecord(out)
        for row in rows:
            (tmp_path / row["Source.Name"]).write_text("data")
            record.add(row)
        return find_existing_results(tmp_path, out)

    def test_nothing_when_the_settings_are_the_same(self, tmp_path):
        found = self._found(tmp_path, _record_row("a.aris"))
        assert settings_differences(found, self.NEW) == []

    def test_a_distance_offset_is_compared_as_a_number(self, tmp_path):
        found = self._found(tmp_path, _record_row("a.aris", distance_offset="0"))
        assert settings_differences(found, self.NEW) == []

    def test_each_setting_that_differs_is_named_with_the_values_found(self, tmp_path):
        found = self._found(
            tmp_path,
            _record_row("a.aris", model="old.pt", upstream_direction="right"),
            _record_row("b.aris", model="older.pt"),
            _record_row("c.aris", model="old.pt"),
        )
        assert settings_differences(found, self.NEW) == [
            {"setting": "model", "new": "model.pt", "earlier": ["old.pt", "older.pt"]},
            {"setting": "upstream_direction", "new": "left", "earlier": ["right"]},
        ]

    def test_a_folder_from_an_older_version_has_nothing_to_compare(self, tmp_path):
        out = tmp_path / "out"
        out.mkdir()
        (tmp_path / "a.aris").write_text("data")
        (out / "FCe_a_ID_.txt").write_text("marker")
        found = find_existing_results(tmp_path, out)
        assert found.finished
        assert settings_differences(found, self.NEW) == []

    def test_settings_kept_in_a_summary_are_compared_too(self, tmp_path):
        """A folder whose record file was deleted: its summary CSV still
        says what each recording was counted with."""
        out = tmp_path / "out"
        out.mkdir()
        (tmp_path / "a.aris").write_text("data")
        (out / "2026-12-20_earlier-job_summary.csv").write_text(
            "Source.Name,file_index,absolute_up,absolute_down,net_count,app_version,"
            "job_id,job_started_at,processed_at,exports,model,upstream_direction,"
            "distance_offset,note\n"
            "a.aris,0,2,1,1,1.1.0,earlier-job,2026-12-20T09:00:00-08:00,"
            "2026-12-20T09:05:00-08:00,fc,old.pt,left,0.0,\n"
        )
        found = find_existing_results(tmp_path, out)
        assert found.finished
        assert settings_differences(found, self.NEW) == [
            {"setting": "model", "new": "model.pt", "earlier": ["old.pt"]}
        ]

    def test_a_finished_recording_that_is_not_in_the_job_is_compared_too(
        self, tmp_path
    ):
        """It is in the folder's totals and its summary all the same."""
        found = self._found(tmp_path, _record_row("a.aris"))
        ProcessedFilesRecord(tmp_path / "out").add(
            _record_row("elsewhere.aris", upstream_direction="right")
        )
        found = find_existing_results(tmp_path, tmp_path / "out")
        assert settings_differences(found, self.NEW) == [
            {"setting": "upstream_direction", "new": "left", "earlier": ["right"]}
        ]

    def test_a_failed_attempt_is_not_compared(self, tmp_path):
        found = self._found(
            tmp_path,
            _record_row("a.aris"),
            _record_row("b.aris", status="failed", model="old.pt"),
        )
        assert settings_differences(found, self.NEW) == []

    def test_an_overwrite_is_compared_with_the_recordings_it_leaves_alone(
        self, tmp_path
    ):
        """An overwrite counts the job's own recordings again, so what they
        were counted with before does not stay in the folder."""
        self._found(tmp_path, _record_row("a.aris", upstream_direction="right"))
        ProcessedFilesRecord(tmp_path / "out").add(
            _record_row("elsewhere.aris", model="old.pt")
        )
        found = find_existing_results(tmp_path, tmp_path / "out")

        assert settings_differences(found, self.NEW) == [
            {"setting": "model", "new": "model.pt", "earlier": ["old.pt"]},
            {"setting": "upstream_direction", "new": "left", "earlier": ["right"]},
        ]
        assert settings_differences(found, self.NEW, outside_inputs=True) == [
            {"setting": "model", "new": "model.pt", "earlier": ["old.pt"]},
        ]

    def test_an_overwrite_of_everything_finished_has_nothing_to_compare(self, tmp_path):
        found = self._found(
            tmp_path,
            _record_row("a.aris", upstream_direction="right"),
            _record_row("b.aris", model="old.pt"),
        )
        assert settings_differences(found, self.NEW, outside_inputs=True) == []


class TestKnownSettings:
    """What the form is given to compare with its own settings."""

    def _folder(self, tmp_path, *rows):
        out = tmp_path / "out"
        out.mkdir()
        record = ProcessedFilesRecord(out)
        for row in rows:
            record.add(row)
        return out

    def test_each_distinct_value_on_record_by_setting(self, tmp_path):
        out = self._folder(
            tmp_path,
            _record_row("a.aris"),
            _record_row("b.aris", model="old.pt", upstream_direction="right"),
            _record_row("c.aris", model="old.pt", distance_offset=1.5),
            _record_row("d.aris", status="failed", model="never-finished.pt"),
        )
        assert known_settings(find_existing_results(tmp_path, out)) == {
            "model": ["model.pt", "old.pt"],
            "upstream_direction": ["left", "right"],
            "distance_offset": ["0.0", "1.5"],
        }

    def test_a_setting_with_nothing_on_record_is_left_out(self, tmp_path):
        out = self._folder(
            tmp_path, _record_row("a.aris", model="", distance_offset="")
        )
        (out / "FCe_older_ID_.txt").write_text("from an older version")

        found = find_existing_results(tmp_path, out)

        assert len(found.recording_rows) == 2
        assert known_settings(found) == {"upstream_direction": ["left"]}

    def test_only_the_recordings_outside_the_job_on_request(self, tmp_path):
        (tmp_path / "a.aris").write_text("data")
        out = self._folder(
            tmp_path,
            _record_row("a.aris", upstream_direction="right"),
            _record_row("elsewhere.aris"),
        )
        found = find_existing_results(tmp_path, out)

        assert known_settings(found)["upstream_direction"] == ["right", "left"]
        assert known_settings(found, outside_inputs=True)["upstream_direction"] == [
            "left"
        ]

    def test_the_folder_is_read_once_for_a_request(self, tmp_path, monkeypatch):
        (tmp_path / "a.aris").write_text("data")
        out = self._folder(tmp_path, _record_row("a.aris"))
        found = find_existing_results(tmp_path, out)
        read = []
        real = found.scan.recording_rows
        monkeypatch.setattr(
            found.scan,
            "recording_rows",
            lambda names=(): read.append(1) or real(names),
        )

        found.unknown_counts()
        known_settings(found)
        settings_differences(found, {"model": "other.pt"})
        settings_differences(found, {"model": "other.pt"}, outside_inputs=True)

        assert len(read) == 1


_SETTINGS_CASES = json.loads(
    (Path(__file__).parent / "fixtures" / "settings_comparison.json").read_text(
        encoding="utf-8"
    )
)
_NOT_ON_RECORD = {"model": "", "upstream_direction": "", "distance_offset": ""}


class TestSettingsComparisonCases:
    """The cases the form's own comparison is tested against too (see the
    fixture): the two are one rule written twice."""

    @pytest.mark.parametrize(
        "case", _SETTINGS_CASES["comparisons"], ids=lambda case: case["name"]
    )
    def test_the_values_that_differ(self, tmp_path, case):
        out = tmp_path / "out"
        out.mkdir()
        record = ProcessedFilesRecord(out)
        for number, settings in enumerate(case["retained"]):
            record.add(
                _record_row(f"earlier-{number}.aris", **{**_NOT_ON_RECORD, **settings})
            )
        found = find_existing_results(tmp_path, out)
        assert len(found.recording_rows) == len(case["retained"])

        differences = settings_differences(found, case["current"])

        assert {d["setting"]: d["earlier"] for d in differences} == case["expected"]

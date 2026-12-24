from pathlib import Path

import pytest
from fisheye.common.file_system import _should_ignore_path, get_valid_files

from fisheye_ui import output_paths
from fisheye_ui.output_paths import (
    _engine_ignores,
    discover_inputs,
    has_existing_predictions,
    next_available_output_dir,
)


class TestHasExistingPredictions:
    def test_false_when_no_marker_exists(self, tmp_path):
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")
        output_dir = tmp_path / "out"
        output_dir.mkdir()

        assert has_existing_predictions(input_file, output_dir) is False

    def test_true_when_marker_exists_for_single_file(self, tmp_path):
        input_file = tmp_path / "clip.aris"
        input_file.write_text("data")
        output_dir = tmp_path / "out"
        output_dir.mkdir()
        (output_dir / "FCe_clip_ID_.txt").write_text("marker")

        assert has_existing_predictions(input_file, output_dir) is True

    def test_true_when_any_file_in_directory_has_a_marker(self, tmp_path):
        input_dir = tmp_path / "batch"
        input_dir.mkdir()
        (input_dir / "clipA.aris").write_text("data")
        (input_dir / "clipB.aris").write_text("data")
        output_dir = tmp_path / "out"
        output_dir.mkdir()
        (output_dir / "FCe_clipB_ID_.txt").write_text("marker")

        assert has_existing_predictions(input_dir, output_dir) is True

    def test_false_for_directory_with_no_markers(self, tmp_path):
        input_dir = tmp_path / "batch"
        input_dir.mkdir()
        (input_dir / "clipA.aris").write_text("data")
        output_dir = tmp_path / "out"
        output_dir.mkdir()

        assert has_existing_predictions(input_dir, output_dir) is False

    def test_false_when_input_path_is_neither_file_nor_dir(self, tmp_path):
        missing = tmp_path / "does-not-exist"
        output_dir = tmp_path / "out"
        output_dir.mkdir()

        assert has_existing_predictions(missing, output_dir) is False


class TestNextAvailableOutputDir:
    def test_returns_timestamped_subfolder_under_base_dir(self, tmp_path):
        result = next_available_output_dir(tmp_path)

        assert result.parent == tmp_path
        assert result != tmp_path
        assert isinstance(result, Path)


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


class TestPredictionMarkerIsShared:
    def test_uses_the_same_marker_as_discovery(self, tmp_path, monkeypatch):
        """One naming rule for "already processed", not two copies of it."""
        (tmp_path / "clip.aris").write_text("data")
        out = tmp_path / "out"
        out.mkdir()
        (out / "marker-for-clip").write_text("marker")
        monkeypatch.setattr(
            output_paths,
            "_prediction_marker",
            lambda file, output_dir: output_dir / f"marker-for-{file.stem}",
        )

        assert has_existing_predictions(tmp_path, out) is True
        assert discover_inputs(tmp_path, out).remaining == []

import json
import os
from pathlib import Path

import pytest

from fisheye_ui.validation import (
    WeightsPathError,
    fisheye_project_root,
    resolve_custom_weights,
    unquote_path,
)


@pytest.mark.parametrize(
    "raw, expected",
    [
        ('"C:\\data\\clip.aris"', "C:\\data\\clip.aris"),
        ("'/data/clip.aris'", "/data/clip.aris"),
        ('  "/data/my clips/"  ', "/data/my clips/"),
        ("/data/clip.aris\n", "/data/clip.aris"),
        ('" /data/clip.aris "', "/data/clip.aris"),
        ("/data/clip.aris", "/data/clip.aris"),
        # Unpaired or mismatched quotes, e.g. from a partial copy/paste.
        ('/data/out"', "/data/out"),
        ('"/data/out', "/data/out"),
        ("\"/data/clip.aris'", "/data/clip.aris"),
        # Quotes inside the path are part of the name and are kept.
        ("/data/Bob's clips/clip.aris", "/data/Bob's clips/clip.aris"),
        ('"', ""),
        ('""', ""),
        ("", ""),
    ],
)
def test_unquote_path(raw, expected):
    assert unquote_path(raw) == expected


_SHARED_CASES = json.loads(
    (Path(__file__).parent / "fixtures" / "settings_comparison.json").read_text(
        encoding="utf-8"
    )
)


@pytest.mark.parametrize("case", _SHARED_CASES["quoted_paths"])
def test_unquote_path_agrees_with_the_form(case):
    """The form takes quotes off a custom weights path itself, to compare
    the model before Start is pressed (unquotePath in the frontend's
    existingResultsUtils.js). Both are tested against these cases."""
    assert unquote_path(case["typed"]) == case["path"]


class TestResolveCustomWeights:
    def test_returns_an_existing_file(self, tmp_path):
        weights = tmp_path / "mine.pt"
        weights.write_bytes(b"w")
        assert resolve_custom_weights(str(weights), tmp_path / "root") == weights

    def test_resolves_a_relative_path_against_the_project_root(self, tmp_path):
        (tmp_path / "models").mkdir()
        weights = tmp_path / "models" / "mine.pt"
        weights.write_bytes(b"w")
        assert resolve_custom_weights("models/mine.pt", tmp_path) == weights

    def test_expands_the_home_folder(self, tmp_path, monkeypatch):
        monkeypatch.setenv("HOME", str(tmp_path))
        monkeypatch.setenv("USERPROFILE", str(tmp_path))
        weights = tmp_path / "mine.pt"
        weights.write_bytes(b"w")
        assert resolve_custom_weights("~/mine.pt", tmp_path / "root") == weights

    def test_missing_file_names_the_path_and_the_way_out(self, tmp_path):
        missing = tmp_path / "typo.pt"
        with pytest.raises(WeightsPathError) as err:
            resolve_custom_weights(str(missing), tmp_path / "root")
        message = str(err.value)
        assert f"Custom model weights file not found: {missing}." in message
        assert "clear the custom weights field" in message
        assert "downloads automatically" in message

    def test_missing_relative_path_says_where_it_was_looked_for(self, tmp_path):
        with pytest.raises(WeightsPathError) as err:
            resolve_custom_weights("typo.pt", tmp_path)
        message = str(err.value)
        assert "not found: typo.pt" in message
        assert str(tmp_path / "typo.pt") in message
        assert "Enter the full path" in message

    def test_folder_is_rejected(self, tmp_path):
        with pytest.raises(WeightsPathError, match="is a folder, not a file"):
            resolve_custom_weights(str(tmp_path), tmp_path / "root")

    @pytest.mark.parametrize("blank", [None, "", "   "])
    def test_blank_path_is_rejected(self, blank, tmp_path):
        with pytest.raises(WeightsPathError, match="Enter the path"):
            resolve_custom_weights(blank, tmp_path)

    def test_path_the_system_cannot_look_up_is_rejected(self, tmp_path):
        with pytest.raises(WeightsPathError, match="not a valid path|not found"):
            resolve_custom_weights("/weights/bad\x00name.pt", tmp_path)

    @pytest.mark.skipif(
        os.name == "nt" or os.geteuid() == 0,
        reason="needs POSIX permissions and a non-root user",
    )
    def test_unreadable_file_is_rejected(self, tmp_path):
        weights = tmp_path / "locked.pt"
        weights.write_bytes(b"w")
        weights.chmod(0)
        try:
            with pytest.raises(WeightsPathError, match="not allowed to read"):
                resolve_custom_weights(str(weights), tmp_path / "root")
        finally:
            weights.chmod(0o600)


class TestResolveCustomWeightsRejectsWhatIsNotAFile:
    def test_home_folder_of_an_unknown_user_is_rejected(self, tmp_path, monkeypatch):
        # expanduser() raises RuntimeError for a user it cannot look up on
        # macOS and Linux. Windows guesses a folder instead, so the error is
        # raised here to take the same path on every platform.
        def unknown_user(self):
            raise RuntimeError("Could not determine home directory.")

        monkeypatch.setattr(Path, "expanduser", unknown_user)

        with pytest.raises(WeightsPathError, match="not a valid path"):
            resolve_custom_weights("~nonexistent_user_9473/w.pt", tmp_path)

    @pytest.mark.skipif(os.name == "nt", reason="POSIX device file")
    def test_device_file_is_rejected(self, tmp_path):
        with pytest.raises(WeightsPathError, match="not a file FishEye can read"):
            resolve_custom_weights("/dev/null", tmp_path)

    @pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="needs named pipes")
    def test_named_pipe_is_rejected_without_being_opened(self, tmp_path):
        # Opening a pipe with nothing writing to it would block forever.
        pipe = tmp_path / "weights.pt"
        os.mkfifo(pipe)
        with pytest.raises(WeightsPathError, match="not a file FishEye can read"):
            resolve_custom_weights(str(pipe), tmp_path)


class TestResolveCustomWeightsProjectRoot:
    def _unavailable(self):
        raise AttributeError("'NoneType' object has no attribute 'origin'")

    def test_absolute_path_does_not_need_the_engine_root(self, tmp_path):
        weights = tmp_path / "mine.pt"
        weights.write_bytes(b"w")
        assert resolve_custom_weights(str(weights), self._unavailable) == weights

    def test_root_is_looked_up_only_for_a_relative_path(self, tmp_path):
        weights = tmp_path / "mine.pt"
        weights.write_bytes(b"w")
        calls = []

        def root():
            calls.append(1)
            return tmp_path

        resolve_custom_weights(str(weights), root)
        assert calls == []
        assert resolve_custom_weights("mine.pt", root) == weights
        assert calls == [1]

    def test_relative_path_asks_for_the_full_path_when_the_root_is_unknown(self):
        with pytest.raises(WeightsPathError) as err:
            resolve_custom_weights("models/mine.pt", self._unavailable)
        assert "Enter the full path to the file" in str(err.value)
        assert "models/mine.pt" in str(err.value)


def test_fisheye_project_root_matches_the_one_fisheye_uses():
    # fisheye/runner.py: project_root = Path(__file__).resolve().parents[1]
    import fisheye

    root = fisheye_project_root()
    assert root == Path(fisheye.__file__).resolve().parents[1]
    assert (root / "fisheye" / "runner.py").is_file()

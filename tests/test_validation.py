import pytest

from fisheye_ui.validation import unquote_path


@pytest.mark.parametrize(
    "raw, expected",
    [
        ('"C:\\data\\clip.aris"', "C:\\data\\clip.aris"),
        ("'/data/clip.aris'", "/data/clip.aris"),
        ('  "/data/my clips/"  ', "/data/my clips/"),
        ("/data/clip.aris\n", "/data/clip.aris"),
        ('" /data/clip.aris "', "/data/clip.aris"),
        ("/data/clip.aris", "/data/clip.aris"),
        # Mismatched or lone quotes are left alone rather than guessed at.
        ("\"/data/clip.aris'", "\"/data/clip.aris'"),
        ('"', '"'),
        ('""', ""),
        ("", ""),
    ],
)
def test_unquote_path(raw, expected):
    assert unquote_path(raw) == expected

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

"""Cleanup for file/folder paths typed or pasted into the UI's text fields."""

_WHITESPACE_AND_QUOTES = " \t\r\n\"'"


def unquote_path(path: str) -> str:
    """Return path without any leading/trailing whitespace or quotes,
    e.g. `  "C:\\data\\clip.aris" ` -> `C:\\data\\clip.aris`, and
    `/data/out"` -> `/data/out`.

    Windows Explorer's "Copy as path" wraps the path in double quotes and
    macOS Finder's "Copy as Pathname" can pick up trailing whitespace. Quotes
    are stripped even when unpaired, since a partial copy/paste often leaves
    just one behind, and real file/folder names essentially never start or
    end with a quote.
    """
    return path.strip(_WHITESPACE_AND_QUOTES)

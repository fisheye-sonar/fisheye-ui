"""Cleanup for file/folder paths typed or pasted into the UI's text fields."""

_QUOTES = ('"', "'")


def unquote_path(path: str) -> str:
    """Return path without surrounding whitespace or one pair of matching
    surrounding quotes, e.g. `  "C:\\data\\clip.aris" ` -> `C:\\data\\clip.aris`.

    Windows Explorer's "Copy as path" wraps the path in double quotes and
    macOS Finder's "Copy as Pathname" can pick up trailing whitespace.
    """
    stripped = path.strip()
    is_quoted = (
        len(stripped) >= 2 and stripped[0] == stripped[-1] and stripped[0] in _QUOTES
    )
    if is_quoted:
        stripped = stripped[1:-1].strip()

    return stripped

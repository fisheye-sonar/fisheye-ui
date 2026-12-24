"""Cleanup and checks for file/folder paths typed or pasted into the UI's
text fields."""

import importlib.util
import os
from pathlib import Path
from typing import Callable, Optional, Union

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


class WeightsPathError(ValueError):
    """A custom model weights path that cannot be used. The message is
    written for the person who typed the path."""


_USE_CATALOG_INSTEAD = (
    "or clear the custom weights field to use the selected model, "
    "which FishEye downloads automatically"
)


def fisheye_project_root() -> Path:
    """The folder fisheye resolves a relative weights path against: the one
    holding the fisheye package (see project_root in fisheye/runner.py)."""
    spec = importlib.util.find_spec("fisheye.runner")
    return Path(spec.origin).resolve().parents[1]


def resolve_custom_weights(
    weights: Optional[str], project_root: Union[Path, Callable[[], Path]]
) -> Path:
    """Return the file a custom weights path points to, or raise
    WeightsPathError saying what is wrong with it.

    fisheye treats any weights file that is not on disk as one to download,
    looking its name up in the GitHub releases. That is right for a model
    from the catalog and wrong for a path someone typed: a typo ends as
    "Could not find 'x.pt' in any release", or as a network error offline,
    with no hint that the path was the problem.

    A relative path is resolved against project_root, as fisheye does.
    project_root may be a function returning it (fisheye_project_root): it
    is then called only for a relative path, so an absolute one can be
    checked even if the engine's location cannot be worked out.
    """
    raw = (weights or "").strip()
    if not raw:
        raise WeightsPathError(
            "Enter the path to your custom model weights file, "
            f"{_USE_CATALOG_INSTEAD}."
        )

    invalid = WeightsPathError(
        f"Custom model weights path is not a valid path: {raw}. "
        f"Check it, {_USE_CATALOG_INSTEAD}."
    )
    try:
        # RuntimeError: "~name" for a user that does not exist.
        typed = Path(raw).expanduser()
    except (RuntimeError, OSError, ValueError):
        raise invalid from None

    if typed.is_absolute():
        base = typed
    else:
        try:
            root = project_root() if callable(project_root) else project_root
        except Exception:
            raise WeightsPathError(
                f"FishEye could not work out where to look for the custom "
                f"model weights file from a partial path: {raw}. Enter the "
                f"full path to the file, {_USE_CATALOG_INSTEAD}."
            ) from None
        base = root / typed

    try:
        path = base.resolve()
        exists = path.exists()
        is_dir = exists and path.is_dir()
        # Not open(): a named pipe would block until something wrote to it.
        is_file = exists and path.is_file()
    except (OSError, ValueError, RuntimeError):
        # Characters the operating system does not allow in a path.
        raise invalid from None

    if is_dir:
        raise WeightsPathError(
            f"Custom model weights path is a folder, not a file: {raw}. "
            "Enter the path to the weights file itself (its name usually "
            "ends in .pt)."
        )
    if not exists:
        if typed.is_absolute():
            raise WeightsPathError(
                f"Custom model weights file not found: {raw}. "
                f"Check the path, {_USE_CATALOG_INSTEAD}."
            )
        raise WeightsPathError(
            f"Custom model weights file not found: {raw} (FishEye looked "
            f"for it at {path}). Enter the full path to the file, "
            f"{_USE_CATALOG_INSTEAD}."
        )
    if not is_file:
        # A device, a named pipe, a socket.
        raise WeightsPathError(
            f"Custom model weights path is not a file FishEye can read as "
            f"model weights: {raw}. Enter the path to the weights file "
            "itself (its name usually ends in .pt)."
        )
    if not os.access(path, os.R_OK):
        raise WeightsPathError(
            f"FishEye is not allowed to read the custom model weights file: "
            f"{raw}. Check the file's permissions, or copy it somewhere "
            "you can open it."
        )
    return path

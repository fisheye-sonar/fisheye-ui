import os
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import List, Optional

from fisheye.common.file_system import (
    get_all_valid_files_in_dir,
    is_valid_dir,
    is_valid_file,
)
from fisheye.enums import IGNORED_DIR_NAMES, IGNORED_FILE_PREFIXES, ValidExtensions

_SUPPORTED_SUFFIXES = {e.value for e in ValidExtensions}


def _candidate_files(input_path: Path) -> List[Path]:
    if is_valid_file(input_path):
        return [input_path]
    if is_valid_dir(input_path):
        return get_all_valid_files_in_dir(input_path)
    return []


def _prediction_marker(file: Path, output_dir: Optional[Path]) -> Path:
    """The FC output fisheye looks for to decide a file is already
    processed (see get_valid_files in fisheye/common/file_system.py). With
    no output_dir, outputs sit next to each input file."""
    return (output_dir or file.parent) / f"FCe_{file.stem}_ID_.txt"


def _has_miscased_suffix(file: Path) -> bool:
    """A sonar file fisheye will not pick up because its extension check is
    case-sensitive, e.g. FILE.ARIS or clip.Ddf."""
    return (
        file.suffix not in _SUPPORTED_SUFFIXES
        and file.suffix.lower() in _SUPPORTED_SUFFIXES
    )


def _ignored_part(path: Path) -> Optional[str]:
    """The first folder in a path that makes fisheye ignore everything
    under it: a hidden one, or one with a system folder's name."""
    for part in path.parts:
        if part.startswith(".") or part in IGNORED_DIR_NAMES:
            return part
    return None


def _engine_ignores(path: Path) -> bool:
    """Whether fisheye skips this path when it walks a folder.

    The same rules as _should_ignore_path in fisheye/common/file_system.py,
    which is private to fisheye, written again here from the names fisheye
    publishes. tests/test_output_paths.py checks the two against each other.
    """
    return (
        _ignored_part(path) is not None
        or path.name.startswith(tuple(IGNORED_FILE_PREFIXES))
        or path.name.startswith("~")
    )


def _walk_like_engine(folder: Path, relative: bool = False) -> List[Path]:
    """Every file fisheye's walk of a folder reaches, whatever its type.

    fisheye tests each file's whole path, including the part that leads to
    the folder it was given. With `relative`, only the part below that
    folder is tested: what fisheye would reach if the folder were somewhere
    it does not ignore.
    """

    def ignored(path: Path) -> bool:
        return _engine_ignores(path.relative_to(folder) if relative else path)

    found = []
    for root, dirs, files in os.walk(folder):
        dirs[:] = [d for d in dirs if not ignored(Path(root) / d)]
        found.extend(
            Path(root) / name for name in files if not ignored(Path(root) / name)
        )
    return sorted(found)


def _miscased_files(input_path: Path) -> List[Path]:
    """Sonar files that only need their extension put in lower case for
    fisheye to process them. A file fisheye would ignore anyway is left
    out: renaming it would change nothing."""
    # A file given by itself is not put through the ignore rules by fisheye.
    if input_path.is_file():
        return [input_path] if _has_miscased_suffix(input_path) else []
    if not input_path.is_dir():
        return []
    return [f for f in _walk_like_engine(input_path) if _has_miscased_suffix(f)]


def _hidden_files(input_path: Path) -> List[Path]:
    """The sonar files in a folder that fisheye ignores only because of
    where the folder is (see InputDiscovery.ignored_folder)."""
    if not input_path.is_dir() or _ignored_part(input_path) is None:
        return []
    return [
        f
        for f in _walk_like_engine(input_path, relative=True)
        if f.suffix.lower() in _SUPPORTED_SUFFIXES
    ]


@dataclass
class InputDiscovery:
    """What a job's input path holds, as fisheye will see it.

    supported: the ARIS/DDF files fisheye accepts, before it skips any.
    already_processed: those of them that already have results in the
        output folder, which fisheye skips.
    miscased: sonar files fisheye misses because their extension is not in
        lower case. Only looked for when nothing supported was found.
    hidden_files: sonar files fisheye misses because the input folder is
        itself inside a hidden or system folder, or is one. fisheye checks
        every part of a file's path, so nothing in such a folder is ever
        found. Only looked for when nothing supported was found.
    ignored_folder: the name of the folder that hides them, or None.
    """

    supported: List[Path] = field(default_factory=list)
    already_processed: List[Path] = field(default_factory=list)
    miscased: List[Path] = field(default_factory=list)
    hidden_files: List[Path] = field(default_factory=list)
    ignored_folder: Optional[str] = None

    @property
    def remaining(self) -> List[Path]:
        skipped = set(self.already_processed)
        return [f for f in self.supported if f not in skipped]


def discover_inputs(input_path: Path, output_dir: Optional[Path]) -> InputDiscovery:
    """Look at a job's input the way fisheye does, to explain a run that
    processed nothing: were there no supported files, or were they all
    skipped as already processed?"""
    supported = _candidate_files(input_path)
    found = InputDiscovery(
        supported=supported,
        already_processed=[
            f for f in supported if _prediction_marker(f, output_dir).exists()
        ],
    )
    # These walk the whole input folder, and only matter when it has to be
    # explained why nothing in it was found.
    if not supported:
        found.miscased = _miscased_files(input_path)
        found.hidden_files = _hidden_files(input_path)
        if found.hidden_files:
            found.ignored_folder = _ignored_part(input_path)
    return found


class OutputNameConflict(ValueError):
    """Two recordings or CSVs would share a result name."""


def has_existing_predictions(
    input_path: Path, output_dir: Path, *, export_options: Optional[List[str]] = None
) -> bool:
    """Check FC markers in one walk. When submitting a job, pass the export
    options to reject ambiguous counts and output paths before any rerun.
    """
    files = _candidate_files(input_path)
    if export_options is not None:
        # Counts use the filename including its extension. Per-clip exports
        # drop the extension and share one folder, even for nested inputs.
        options = set(export_options)
        per_clip = options - {"summary_csv", "none"}
        seen = {}
        for file in files:
            key = file.stem.casefold() if per_clip else file.name
            if key in seen:
                raise OutputNameConflict(
                    f"{seen[key].relative_to(input_path)} and "
                    f"{file.relative_to(input_path)} would share "
                    "a result name. Rename one recording or process the files "
                    "separately in different results folders."
                )
            seen[key] = file
            if key == "summary" and {"summary_csv", "detailed_csv"} <= options:
                raise OutputNameConflict(
                    f"The detailed CSV for {file.name} would have the same name "
                    "as the summary CSV. Rename the recording or select only "
                    "one CSV format."
                )
    return any(_prediction_marker(f, output_dir).exists() for f in files)


def next_available_output_dir(base_dir: Path) -> Path:
    """A new timestamped subfolder under base_dir for a confirmed rerun, so
    it writes new results instead of overwriting existing ones or being
    silently skipped by FishEye's own already-processed check. Only used for
    confirmed reruns - a first run into an empty location still writes
    directly to the exact folder the user chose, so users find
    their output where they expect it.
    """
    return base_dir / f"{datetime.now().astimezone():%Y%m%d_%H%M%S}"

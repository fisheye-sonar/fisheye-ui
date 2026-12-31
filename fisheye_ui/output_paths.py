import os
import re
from dataclasses import dataclass, field
from datetime import datetime
from functools import cached_property
from pathlib import Path
from typing import Any, Dict, List, Optional

from fisheye.common.file_system import (
    get_all_valid_files_in_dir,
    is_valid_dir,
    is_valid_file,
)
from fisheye.enums import IGNORED_DIR_NAMES, IGNORED_FILE_PREFIXES, ValidExtensions
from fisheye.processed_files import (
    JOURNAL_FILE_NAME,
    FolderLock,
    FolderScan,
    ResultsFolderBusy,
    ResultsFolderNeedsAttention,
    ResultsFolderUnreadable,
    describe_busy,
    lock_holder,
    recover_folder,
    scan_folder,
)

_SUPPORTED_SUFFIXES = {e.value for e in ValidExtensions}


def _candidate_files(input_path: Path) -> List[Path]:
    if is_valid_file(input_path):
        return [input_path]
    if is_valid_dir(input_path):
        return get_all_valid_files_in_dir(input_path)
    return []


def _finished(files: List[Path], output_dir: Optional[Path]) -> List[Path]:
    """Those of the files fisheye counts as finished, and so skips: the
    results folder's record file says so, or the file has an FC count file
    there, or an earlier summary CSV lists it (see fisheye.processed_files).
    With no output_dir, a file's results sit next to it."""
    scans: Dict[Path, FolderScan] = {}
    finished = []
    for file in files:
        folder = output_dir or file.parent
        if folder not in scans:
            scans[folder] = scan_folder(folder)
        if scans[folder].is_finished(file.name):
            finished.append(file)
    return finished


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
        already_processed=_finished(supported, output_dir),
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


@dataclass
class ExistingResults:
    """Which of a job's input recordings are already finished in its
    results folder, and what the folder holds (see fisheye.processed_files).
    """

    files: List[Path]
    finished: List[Path]
    scan: FolderScan

    @property
    def remaining(self) -> List[Path]:
        finished = set(self.finished)
        return [f for f in self.files if f not in finished]

    @cached_property
    def recording_rows(self) -> List[Dict]:
        """One row per finished recording in the folder, the job's inputs
        and any others. Worked out once for a request: the folder's counts
        and the settings to compare are both read from it."""
        return self.scan.recording_rows([f.name for f in self.files])

    def unknown_counts(self) -> Dict[str, int]:
        """How the folder's totals stand before the job: every finished
        recording in it (not only the job's inputs), how many of them have
        no counts on record, and how many of those are among the job's
        inputs, which an overwrite would count again."""
        rows = self.recording_rows
        inputs = {f.name for f in self.files}
        unknown = [row for row in rows if row.get("net_count") is None]
        return {
            "finished": len(rows),
            "unknown": len(unknown),
            "unknown_in_input": sum(
                1 for row in unknown if row["Source.Name"] in inputs
            ),
        }

    def protected_echotastic(self) -> Dict[str, Any]:
        """The input recordings whose Echotastic file in the folder FishEye
        will leave where it is, because it may hold an analyst's marks:
        how many, and each reason found."""
        reasons: List[str] = []
        count = 0
        for file in self.files:
            reason = self.scan.echotastic_protected(file.name)
            if reason:
                count += 1
                if reason not in reasons:
                    reasons.append(reason)
        return {"count": count, "reasons": reasons}


class ResultsFolderUnusable(ValueError):
    """The results folder cannot be used now: it cannot be read, another
    job has it, or an interrupted job left it needing attention. The
    message says which."""


def _refuse_unreadable(output_dir: Path) -> None:
    """Say so if the results folder is there and cannot be listed.

    Asked before anything is made of the folder's lock file. In a folder
    that cannot be read the lock file cannot be read either, and that looks
    the same as a lock another job holds: the user would be told to wait
    for a job that is not running, or to delete a lock file that is not
    there.
    """
    try:
        with os.scandir(output_dir):
            return
    except FileNotFoundError:
        # Not made yet: the job makes it.
        return
    except OSError:
        pass
    try:
        # For the message only. fisheye words it, and gives the same one
        # when a job comes to read the folder.
        scan_folder(output_dir)
    except ResultsFolderUnreadable as e:
        raise ResultsFolderUnusable(str(e)) from e


def settle_results_folder(output_dir: Path, *, queued_behind_own: bool = False) -> None:
    """Make a results folder ready to be read for a new job, or say why it
    cannot be used.

    A folder that is there and cannot be read is refused first, with that
    as the reason.

    Only one job at a time may write to a results folder, the command line
    included, so a job is told before it starts that another has it. A job
    of this app's own is allowed past when queued_behind_own: it will wait
    its turn behind the one that has the folder.

    A job that was stopped part-way through putting a recording's results
    in place leaves a note of what it was doing. That change is finished
    here, before the folder is read, so that what the user is shown is what
    the folder really holds. Nothing else is written.
    """
    _refuse_unreadable(output_dir)
    holder = lock_holder(output_dir)
    if holder is not None:
        own = holder.get("pid") == os.getpid()
        if not (own and queued_behind_own):
            raise ResultsFolderUnusable(describe_busy(output_dir, holder))
        return
    if not (output_dir / JOURNAL_FILE_NAME).is_file():
        return
    try:
        with FolderLock(output_dir):
            recover_folder(output_dir)
    except (ResultsFolderBusy, ResultsFolderNeedsAttention) as e:
        raise ResultsFolderUnusable(str(e))


def _check_result_names(
    files: List[Path], input_path: Path, export_options: List[str]
) -> None:
    """Reject ambiguous counts and output paths before any run."""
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


def find_existing_results(
    input_path: Path, output_dir: Path, *, export_options: Optional[List[str]] = None
) -> ExistingResults:
    """Look in the results folder for the job's input recordings, in one
    walk of the input. When submitting a job, pass the export options to
    reject ambiguous counts and output paths before any run."""
    files = _candidate_files(input_path)
    if export_options is not None:
        _check_result_names(files, input_path, export_options)
    scan = scan_folder(output_dir)
    return ExistingResults(
        files=files,
        finished=[f for f in files if scan.is_finished(f.name)],
        scan=scan,
    )


# The settings a results folder should not mix without the user knowing:
# (name in the job's record file, name shown to the user).
_COMPARED_SETTINGS = ("model", "upstream_direction", "distance_offset")


def _same_setting(setting: str, earlier: str, new: Any) -> bool:
    if setting == "distance_offset":
        try:
            return abs(float(earlier) - float(new)) < 1e-9
        except (TypeError, ValueError):
            pass
    return str(earlier) == str(new)


def known_settings(
    found: ExistingResults, *, outside_inputs: bool = False
) -> Dict[str, List[str]]:
    """The settings the folder's finished recordings were counted with:
    each distinct value on record, by setting. A setting with no value on
    record is left out.

    Every finished recording in the folder is read, not only those among
    the job's inputs: the folder's totals and its summary add them all up,
    so one counted the other way is mixed in whether or not this job was
    pointed at it. With outside_inputs, only those that are not among the
    job's inputs: an overwrite counts its inputs again, so what they were
    counted with before does not stay in the folder.

    Only settings that are known are given: those in the folder's record
    file, and those a summary CSV carries. A recording an older version
    counted has none on record, so it gives nothing to compare. A model is
    known by its weights file's name alone."""
    rows = found.recording_rows
    if outside_inputs:
        inputs = {file.name for file in found.files}
        rows = [row for row in rows if row["Source.Name"] not in inputs]
    known: Dict[str, List[str]] = {}
    for setting in _COMPARED_SETTINGS:
        for row in rows:
            value = row.get(setting)
            if value in (None, ""):
                continue
            values = known.setdefault(setting, [])
            if value not in values:
                values.append(value)
    return known


def settings_differences(
    found: ExistingResults,
    new_settings: Dict[str, Any],
    *,
    outside_inputs: bool = False,
) -> List[Dict[str, Any]]:
    """The settings the folder's finished recordings were counted with
    that differ from the new job's: one {setting, new, earlier} each, where
    earlier lists the other values found.

    Which recordings are compared, and what is known of them, is as for
    known_settings. Two different weights files of one name compare equal.

    The form makes the same comparison itself, from known_settings, to warn
    before Start is pressed (settingsDifferences in the frontend's
    existingResultsUtils.js). tests/fixtures/settings_comparison.json holds
    the cases both are tested against."""
    known = known_settings(found, outside_inputs=outside_inputs)
    differences = []
    for setting in _COMPARED_SETTINGS:
        new = new_settings.get(setting)
        if new is None:
            continue
        earlier = [
            value
            for value in known.get(setting, [])
            if not _same_setting(setting, value, new)
        ]
        if earlier:
            differences.append({"setting": setting, "new": new, "earlier": earlier})
    return differences


def next_available_output_dir(base_dir: Path) -> Path:
    """A new timestamped subfolder under base_dir for a confirmed rerun, so
    it writes new results instead of overwriting existing ones or being
    silently skipped by FishEye's own already-processed check. Only used for
    confirmed reruns - a first run into an empty location still writes
    directly to the exact folder the user chose, so users find
    their output where they expect it.
    """
    return _unused(base_dir / f"{datetime.now().astimezone():%Y%m%d_%H%M%S}")


_NEW_FOLDER_NAME = re.compile(r"^\d{8}_\d{6}(_\d+)?$")


def _unused(folder: Path) -> Path:
    """The folder, or the first numbered folder beside it, that is not
    there yet."""
    candidate, number = folder, 1
    while candidate.exists():
        number += 1
        candidate = folder.with_name(f"{folder.name}_{number}")
    return candidate


def reserve_new_output_dir(base_dir: Path, shown: Optional[str] = None) -> Path:
    """Make the new subfolder for a job confirmed with "new folder", and
    return it.

    shown is the folder the dialog offered. It is the one used if it is
    still what this module would offer (a subfolder of base_dir named for a
    time, not there yet), so that the job writes where the user was told
    it would. Anything else sent in its place is ignored.

    The folder is made here and not left to the job: of two jobs confirmed
    in the same second, only one can make it, and the other is given the
    next. If it cannot be made at all, the job reports that when it runs,
    as it would have before.
    """
    candidates = []
    if shown:
        offered = Path(shown)
        if offered.parent == base_dir and _NEW_FOLDER_NAME.match(offered.name):
            candidates.append(offered)
    candidates.append(next_available_output_dir(base_dir))
    for attempt in range(100):
        candidate = (
            candidates[attempt]
            if attempt < len(candidates)
            else _unused(candidates[-1])
        )
        try:
            candidate.mkdir(parents=True)
        except FileExistsError:
            continue
        except OSError:
            return candidate
        return candidate
    return candidates[-1]

"""Which files in a results folder belong to a job.

A results folder is not a job's alone. Two jobs can save to the same one,
and people keep other things there. Listing the folder therefore offered
one job's downloads another job's files, and could show an older run's
summary beside the new counts.

So each job records the files it wrote, as it writes them
(record_written_file), and job_outputs() answers from that record. The
three download routes in routes/jobs.py (the list, the ZIP and the single
file) all ask job_outputs(), so they cannot disagree about what a job owns.
"""

import os
from dataclasses import dataclass, field
from pathlib import Path
from stat import S_ISREG
from typing import Any, Dict, List, Optional

# The output type recorded for the settings file the UI writes itself
# ({job_id}_params.json). Every other type is one of fisheye's export types.
SETTINGS_TYPE = "settings"


class ResultsFolderUnavailable(Exception):
    """The results folder cannot be read at the moment. The message is
    written for the user."""


def record_written_file(path: Any, output_type: str) -> Optional[Dict[str, Any]]:
    """The record of a file a job has just written: where it is, what kind
    of output it is, and its size and modification time at that moment.

    The size and time are what later tell this job's file from one that
    has replaced it (see job_outputs). None if the file cannot be looked
    at, in which case it is never offered.
    """
    if not path:
        return None
    try:
        absolute = Path(os.path.abspath(str(path)))
        stat = absolute.stat()
    except (OSError, ValueError, TypeError):
        return None
    if not S_ISREG(stat.st_mode):
        # A folder, say: nothing that can be downloaded as a file.
        return None
    return {
        "path": str(absolute),
        "type": output_type,
        "size": stat.st_size,
        # Nanoseconds, where the file system keeps them: two writes within
        # the same second are still told apart.
        "mtime_ns": stat.st_mtime_ns,
    }


@dataclass
class OwnedFile:
    """A file that belongs to a job and is still as the job wrote it."""

    path: Path
    # Its path below the results folder, with forward slashes. This is the
    # name the download routes list and accept.
    name: str
    type: str
    size: int
    mtime_ns: int


@dataclass
class JobOutputs:
    """A job's own files in its results folder.

    files: what can be downloaded.
    changed: names of files the job wrote that are still there but are no
        longer as it wrote them, usually because a later job saved a file
        of the same name. They are not offered: the content is not this
        job's any more.
    legacy: the job was recorded before jobs kept a list of their files, so
        only files with the job's ID in their name are offered.
    """

    files: List[OwnedFile] = field(default_factory=list)
    changed: List[str] = field(default_factory=list)
    legacy: bool = False

    def find(self, name: str) -> Optional[OwnedFile]:
        return next((f for f in self.files if f.name == name), None)


def _could_not_read(output_dir: Path, error: OSError) -> ResultsFolderUnavailable:
    return ResultsFolderUnavailable(
        f"The results folder could not be read: {output_dir} "
        f"({error.strerror or error}). Its drive may have been disconnected."
    )


def _legacy_type(name: str, job_id: str) -> Optional[str]:
    """The output type of a file in an older job's results folder, going by
    its name, or None if the name does not show it to be this job's.

    fisheye names the summary CSV and the detailed CSVs with the job's ID
    ({timestamp}_{job_id}_summary.csv, {timestamp}_{job_id}_{clip}.csv),
    and the UI names its settings file the same way. The other outputs (FC,
    Echotastic, MOT, XML) are named after the clip alone, so nothing in the
    name says which job wrote them."""
    if name == f"{job_id}_params.json":
        return SETTINGS_TYPE
    if not name.endswith(".csv") or f"_{job_id}_" not in name:
        return None
    return "summary_csv" if name.endswith(f"_{job_id}_summary.csv") else "detailed_csv"


def _legacy_outputs(job_id: str, output_dir: Path) -> JobOutputs:
    outputs = JobOutputs(legacy=True)
    try:
        root = output_dir.resolve()
        found = sorted(output_dir.rglob("*"))
    except OSError as e:
        raise _could_not_read(output_dir, e)
    seen = set()
    for found_path in found:
        try:
            # Where the name really leads. A link in the folder is not a
            # file in the folder: it can point anywhere on the computer,
            # and this rule goes by names alone. So a file is offered only
            # if it is itself inside the results folder, under its own
            # name there, and that name is one of the job's.
            path = found_path.resolve()
            if not path.is_relative_to(root):
                continue
            output_type = _legacy_type(path.name, job_id)
            if output_type is None or not path.is_file():
                continue
            name = path.relative_to(root).as_posix()
            if name in seen:
                continue
            seen.add(name)
            stat = path.stat()
        except OSError:
            # Moved or deleted since the folder was walked.
            continue
        outputs.files.append(
            OwnedFile(
                path=path,
                name=name,
                type=output_type,
                size=stat.st_size,
                mtime_ns=stat.st_mtime_ns,
            )
        )
    outputs.files.sort(key=lambda f: f.name)
    return outputs


def job_outputs(job: Any) -> JobOutputs:
    """The files in a job's results folder that are the job's own.

    A job's record lists the files it wrote. Each is offered only while it
    is still inside the results folder and still has the size and
    modification time it had when the job wrote it. One that has changed
    is reported in `changed` instead.

    The limit of that check: size and modification time show that a file
    has very probably been replaced; matching ones do not prove it has not.
    A rewrite of exactly the same size within the file system's time
    resolution goes unnoticed, and some drives keep times only to a second
    or two (FAT, some network shares). Hashing each file would close the
    gap, at the cost of reading every output on every listing.

    Three cases must stay apart:

    - output_files is a list with entries: the job's files, as above.
    - output_files is an empty list: a job that wrote nothing. It owns
      nothing, whatever else is in the folder.
    - output_files is None: a record from before jobs kept this list. Only
      files with the job's ID in their name are offered (see _legacy_type).

    In every case a file is offered only if it is really inside the results
    folder once links are followed, never just because a name in the folder
    leads to it.

    Raises ResultsFolderUnavailable if the folder cannot be read.
    """
    if not job.output_dir:
        return JobOutputs(legacy=job.output_files is None)
    output_dir = Path(job.output_dir)

    if job.output_files is None:
        if not output_dir.is_dir():
            return JobOutputs(legacy=True)
        return _legacy_outputs(job.id, output_dir)

    outputs = JobOutputs()
    if not job.output_files:
        return outputs
    if not output_dir.is_dir():
        raise ResultsFolderUnavailable(
            f"The results folder could not be found: {output_dir}. Its drive "
            "may have been disconnected, or the folder may have been moved "
            "or renamed."
        )

    root = output_dir.resolve()
    seen = set()
    # A list() copy: the job's thread adds to the original while it runs.
    for entry in list(job.output_files):
        try:
            path = Path(entry["path"]).resolve()
            if not path.is_relative_to(root):
                # Never serve a file from outside the results folder,
                # whatever the record says.
                continue
            name = path.relative_to(root).as_posix()
            if name in seen:
                continue
            seen.add(name)
            stat = path.stat()
        except (FileNotFoundError, NotADirectoryError):
            # Deleted or moved since: nothing to offer, and nothing wrong.
            continue
        except OSError as e:
            raise _could_not_read(output_dir, e)
        except (KeyError, TypeError, ValueError):
            continue
        if not path.is_file():
            continue
        if stat.st_size != entry.get("size") or stat.st_mtime_ns != entry.get(
            "mtime_ns"
        ):
            outputs.changed.append(name)
            continue
        outputs.files.append(
            OwnedFile(
                path=path,
                name=name,
                type=str(entry.get("type") or "unknown"),
                size=stat.st_size,
                mtime_ns=stat.st_mtime_ns,
            )
        )
    outputs.files.sort(key=lambda f: f.name)
    outputs.changed.sort()
    return outputs

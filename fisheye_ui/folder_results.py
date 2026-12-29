"""Every finished recording in a job's results folder.

A results folder is added to by more than one job: a run that stopped early
is finished by a second, and a season's folder grows a few recordings at a
time. A job's own counts (Job.results) are therefore only part of what the
folder holds. This puts the two together for the Results page: each
finished recording with the run that counted it, and the totals for this
job and for the folder.

What the folder held is what fisheye read from it as the job ended
(Job.folder_snapshot), the same rows the job's summary CSV lists. It is
kept with the job, not read again, so the page shows the same rows and
totals however later jobs change the folder. A job with no such record
(one from before they were kept, or one that never had the folder to
itself) shows its own counts alone: the folder as it is today is not what
that job left.
"""

from datetime import timezone
from typing import Any, Dict, List

from fisheye.processed_files import (
    EXPORTS_SEPARATOR,
    NOTE_ECHOTASTIC_KEPT,
    sort_recording_rows,
)

from fisheye_ui.schemas import (
    FolderRecording,
    FolderResultsResponse,
    FolderRun,
    RecordingTotals,
)

_COUNTS = ("absolute_up", "absolute_down", "net_count")


def _totals(recordings: List[FolderRecording]) -> RecordingTotals:
    totals = RecordingTotals(recordings=len(recordings))
    for recording in recordings:
        if recording.net_count is None:
            totals.unknown_counts += 1
            continue
        totals.absolute_up += recording.absolute_up or 0
        totals.absolute_down += recording.absolute_down or 0
        totals.net_count += recording.net_count
    return totals


def folder_results(job: Any) -> FolderResultsResponse:
    """What the job's results folder held when the job ended, with the
    job's own recordings marked."""
    snapshot = getattr(job, "folder_snapshot", None)
    rows: Dict[str, Dict] = {}
    for row in snapshot or []:
        if isinstance(row, dict) and row.get("Source.Name"):
            rows[row["Source.Name"]] = row

    # The job's own counts, as it reported them. They are what it counted
    # even if no row for them reached the folder's record (the file and
    # the one kept beside it for rows still to be added both unwritable),
    # so they stand in wherever the snapshot does not already say the same.
    # No time of their own is known, so the job's end stands for it. That
    # keeps them after the recordings counted before the job.
    finished_at = ""
    if job.finished_at is not None:
        finished_at = (
            job.finished_at.replace(tzinfo=timezone.utc)
            .astimezone()
            .isoformat(timespec="seconds")
        )
    for result in job.results or []:
        name = result.get("Source.Name")
        if not name:
            continue
        row = rows.get(name)
        if row is not None and row.get("job_id") == job.id:
            continue
        rows[name] = {
            "Source.Name": name,
            **{count: result.get(count) for count in _COUNTS},
            "job_id": job.id,
            "job_started_at": "",
            "processed_at": finished_at,
            "exports": "",
            "note": "",
        }

    recordings = [
        FolderRecording(
            name=row["Source.Name"],
            absolute_up=row.get("absolute_up"),
            absolute_down=row.get("absolute_down"),
            net_count=row.get("net_count"),
            job_id=row.get("job_id") or "",
            job_started_at=row.get("job_started_at") or "",
            processed_at=row.get("processed_at") or "",
            exports=[
                kind
                for kind in (row.get("exports") or "").split(EXPORTS_SEPARATOR)
                if kind
            ],
            note=row.get("note") or "",
            echotastic_kept=(row.get("note") or "").startswith(NOTE_ECHOTASTIC_KEPT),
            this_job=row.get("job_id") == job.id,
        )
        for row in sort_recording_rows(list(rows.values()))
    ]

    runs: Dict[str, FolderRun] = {}
    for recording in recordings:
        run = runs.setdefault(
            recording.job_id,
            FolderRun(job_id=recording.job_id, this_job=recording.this_job),
        )
        run.recordings += 1
        run.job_started_at = run.job_started_at or recording.job_started_at
        run.echotastic_kept += int(recording.echotastic_kept)
        for kind in recording.exports:
            if kind not in run.exports:
                run.exports.append(kind)

    return FolderResultsResponse(
        recordings=recordings,
        runs=list(runs.values()),
        this_job=_totals([r for r in recordings if r.this_job]),
        folder=_totals(recordings),
        snapshot=snapshot is not None,
    )

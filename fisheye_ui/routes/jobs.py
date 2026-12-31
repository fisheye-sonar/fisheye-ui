import asyncio
import io
import json
import queue
import zipfile
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, StreamingResponse
from fisheye.processed_files import ResultsFolderUnreadable

from fisheye_ui import usage
from fisheye_ui.enums import JobStatus
from fisheye_ui.folder_results import folder_results
from fisheye_ui.output_paths import (
    OutputNameConflict,
    ResultsFolderUnusable,
    find_existing_results,
    known_settings,
    next_available_output_dir,
    reserve_new_output_dir,
    settings_differences,
    settle_results_folder,
)
from fisheye_ui.job_manager import MAX_CONCURRENT_JOBS, job_manager, job_summary
from fisheye_ui.job_outputs import JobOutputs, ResultsFolderUnavailable, job_outputs
from fisheye_ui.validation import (
    WeightsPathError,
    fisheye_project_root,
    resolve_custom_weights,
    unquote_path,
)
from fisheye_ui.schemas import (
    FolderCheckResponse,
    FolderResultsResponse,
    JobCreateRequest,
    JobCreatedResponse,
    JobResponse,
    OutputFile,
    OutputListResponse,
)

router = APIRouter(prefix="/jobs", tags=["jobs"])

# Set by Caddy's forward_auth on the cloud deployment (the gateway sidecar's
# GET /verify sets this once a session cookie from self-serve login checks
# out - see deploy/gateway/README.md) so per-account job limits can be
# enforced. Absent for desktop/local use, where nothing sits in front of
# this app to authenticate a username - see usage.is_limited.
USER_HEADER = "X-Fisheye-User"


def _check_quota(username: str) -> None:
    if (
        usage.is_limited(username)
        and usage.jobs_used(username) >= usage.MAX_JOBS_PER_USER
    ):
        raise HTTPException(
            status_code=403,
            detail=f"This account has reached its limit of {usage.MAX_JOBS_PER_USER} jobs.",
        )


def _prepare_job(request: JobCreateRequest) -> dict:
    if not request.input_path:
        raise HTTPException(
            status_code=400, detail="Select an input file or folder before starting."
        )
    input_path = Path(request.input_path)
    if not input_path.exists():
        raise HTTPException(
            status_code=400,
            detail=f"Input file or folder not found: {request.input_path}",
        )
    if request.output_dir and Path(request.output_dir).is_file():
        raise HTTPException(
            status_code=400,
            detail=f"Output folder is a file, not a folder: {request.output_dir}",
        )

    # A custom weights path has to point at a file that is already there.
    # Without this check fisheye takes a missing file for a catalog model
    # and tries to download it, so a typo surfaces minutes later as a
    # failed download.
    custom_weights = None
    if request.weights_source == "custom":
        model = request.platform.get("model")
        weights = model.get("weights") if isinstance(model, dict) else None
        try:
            # The function, not its result: the engine's location is only
            # needed for a relative path.
            custom_weights = resolve_custom_weights(
                weights if isinstance(weights, str) else None,
                fisheye_project_root,
            )
        except WeightsPathError as e:
            raise HTTPException(status_code=400, detail=str(e))

    # Mirrors job_manager._run's own output_dir fallback so this check looks
    # in the same place the pipeline will actually read/write.
    output_dir = Path(
        request.output_dir or (input_path if input_path.is_dir() else input_path.parent)
    )

    choice = request.existing_results
    if choice is not None and not _is_folder_confirmed(request, output_dir):
        # The answer was given about another folder. Ask about this one.
        choice = None
    # An explicit choice of a new folder is kept whatever the folder holds
    # by now. How older clients confirmed a rerun is not: for them a new
    # folder was only ever made when there were results to keep apart.
    wants_new_folder = choice == "new_folder"
    if choice is None and request.confirm_rerun:
        choice = "new_folder"

    # Before the folder is read: what it holds is only settled once no
    # other job is writing to it and nothing is left half-done in it.
    try:
        settle_results_folder(
            output_dir,
            # With one job running at a time, a second job for the folder
            # waits for the first. With more, both would start.
            queued_behind_own=MAX_CONCURRENT_JOBS == 1,
        )
    except ResultsFolderUnusable as e:
        # 423 Locked, not 409: that one opens the dialog below.
        raise HTTPException(status_code=423, detail=str(e))

    try:
        found = find_existing_results(
            input_path, output_dir, export_options=request.export_options
        )
    except OutputNameConflict as e:
        raise HTTPException(status_code=400, detail=str(e))
    except ResultsFolderUnreadable as e:
        # The folder is there but cannot be listed. Not taken for an empty
        # one: the job would process again what is finished in it. fisheye
        # words the message for the user.
        raise HTTPException(status_code=423, detail=str(e))

    if not found.finished and wants_new_folder:
        # The user was told that nothing in this folder would be touched
        # and where the results would go. That still holds, even though
        # what made them ask (a finished recording) is no longer found.
        output_dir = reserve_new_output_dir(output_dir, request.new_folder_dir)
    elif not found.finished:
        # Nothing here to skip, keep or replace, whatever was chosen for a
        # folder that looked different a moment ago.
        choice = None
    else:
        suggested_output_dir = next_available_output_dir(output_dir)
        # With nothing left to process, "process remaining" would be a job
        # that does nothing.
        choices = ["new_folder", "overwrite"]
        if found.remaining:
            choices.insert(0, "process_remaining")
        if choice is None:
            new_settings = _settings_to_compare(request)
            raise HTTPException(
                status_code=409,
                detail={
                    "message": "Some recordings are already finished in this folder.",
                    "existing_output_dir": str(output_dir),
                    "suggested_output_dir": str(suggested_output_dir),
                    "finished": len(found.finished),
                    "remaining": len(found.remaining),
                    "choices": choices,
                    "default_choice": choices[0],
                    # For Process remaining, which leaves every finished
                    # recording as it is.
                    "settings_differences": settings_differences(found, new_settings),
                    # For Overwrite, which counts the job's own recordings
                    # again: only the others keep their earlier settings.
                    "overwrite_settings_differences": settings_differences(
                        found, new_settings, outside_inputs=True
                    ),
                    # For the warning about the folder's totals, and for
                    # the overwrite popup.
                    "folder_counts": found.unknown_counts(),
                    "protected_echotastic": found.protected_echotastic(),
                },
            )
        if choice not in choices:
            raise HTTPException(
                status_code=400,
                detail=(
                    "Every recording here is already finished, so there is "
                    "nothing left to process. Save to a new folder or "
                    "overwrite the existing results instead."
                ),
            )
        if choice == "new_folder":
            # A new directory, so the existing results are neither replaced
            # nor the reason FishEye skips every file. The one the dialog
            # showed, and made now so that no other job is given it.
            output_dir = reserve_new_output_dir(output_dir, request.new_folder_dir)

    config = request.model_dump(
        exclude={
            "confirm_rerun",
            "existing_results",
            "new_folder_dir",
            "confirmed_output_dir",
        }
    )
    # What the user chose, for the job's own pages, and what that is to the
    # engine, which knows only "skip" and "overwrite".
    config["existing_results_choice"] = choice
    config["existing_results"] = "overwrite" if choice == "overwrite" else "skip"
    config["output_dir"] = str(output_dir)
    if config["weights_source"] is None:
        del config["weights_source"]
    if custom_weights is not None:
        # The file that was checked, in full: fisheye would resolve a
        # relative path to the same place, but does not expand "~".
        config["platform"]["model"]["weights"] = str(custom_weights)
    return config


def _is_folder_confirmed(request: JobCreateRequest, output_dir: Path) -> bool:
    """Whether a choice about existing results was made about the folder
    the job would write to. A client that does not say which folder its
    dialog described is taken at its word."""
    confirmed = request.confirmed_output_dir
    if not confirmed:
        return True
    try:
        return Path(confirmed).resolve() == output_dir.resolve()
    except OSError:
        return False


def _settings_to_compare(request: JobCreateRequest) -> dict:
    """The new job's settings as the results folder's record file writes
    them, to set against those of the recordings already finished."""
    model = request.platform.get("model")
    weights = model.get("weights") if isinstance(model, dict) else None
    return {
        # The record keeps the weights file's name, not its path.
        "model": Path(weights).name if isinstance(weights, str) and weights else None,
        "upstream_direction": request.upstream_direction.value,
        "distance_offset": request.distance_offset,
    }


@router.post("", response_model=JobCreatedResponse, status_code=201)
async def create_job(request: JobCreateRequest, http_request: Request):
    username = http_request.headers.get(USER_HEADER, "")
    _check_quota(username)
    config = await run_in_threadpool(_prepare_job, request)
    # Another submission could have used the last slot during the folder scan.
    _check_quota(username)
    job_id = job_manager.create_job(config)
    if usage.is_limited(username):
        usage.record_job(username)
    return JobCreatedResponse(id=job_id, output_dir=config["output_dir"])


@router.get("/folder-check", response_model=FolderCheckResponse)
def check_results_folder(input_path: str = "", output_dir: Optional[str] = None):
    """What the results folder a job would write to already holds, for the
    form to warn about before Start is pressed: finished recordings whose
    counts are not known are left out of the folder's totals, and those
    counted with other settings than the job's are mixed into them.

    When an input recording is already finished, pressing Start opens the
    dialog, which gives these warnings itself. When none is, there is no
    dialog, and the form shows them from this.

    The settings on record are given as they are, not compared with a
    job's: the form compares them with its own, so that changing a setting
    does not have the folder read again.

    Only reads: nothing is put right or written here, unlike Start (see
    _prepare_job). Anything that cannot be read answers as an empty folder;
    Start is where problems are reported.

    The paths are read as Start reads them (see JobCreateRequest): a path
    pasted with quotes around it, as Windows' "Copy as path" gives, is the
    same folder here as there. Otherwise the form would say nothing about
    a folder that Start goes on to use.

    Registered before /{job_id}, like /active. Sync def: it reads a folder.
    """
    input_path = unquote_path(input_path)
    # Only whitespace or quotes means "use the default", as for a job.
    output_dir = unquote_path(output_dir) if output_dir else None
    if not input_path:
        return FolderCheckResponse()
    try:
        source = Path(input_path)
        if not source.exists():
            return FolderCheckResponse()
        folder = Path(output_dir or (source if source.is_dir() else source.parent))
        found = find_existing_results(source, folder)
        return FolderCheckResponse(
            **found.unknown_counts(),
            input_finished=len(found.finished),
            known_settings=known_settings(found),
        )
    except (OSError, ValueError):
        return FolderCheckResponse()


@router.get("/active")
async def get_active(exclude_job_id: Optional[str] = None):
    """Whether any job (other than exclude_job_id, if given) is currently
    pending or running or a file is currently uploading, and how long it's
    been since the most recent job or upload finished.

    Registered before /{job_id} so "active" isn't swallowed as a job_id.
    With no exclude_job_id, this is the remote-deployment idle-watcher's
    activity signal: it never stops the GPU worker while a job or upload is
    active, and otherwise measures idle time from job/upload start-finish
    events rather than raw HTTP traffic (browsing/composing the form isn't
    "activity" for auto-sleep purposes). The frontend also polls this -
    excluding the job it's currently viewing - to warn the user the shared
    GPU is busy with someone else's job or upload. `idle_seconds` is null if
    no job has ever finished and no upload has ever completed on this
    worker.
    """
    return {
        "active": job_manager.has_active_jobs(exclude_job_id)
        or job_manager.has_active_uploads(),
        "idle_seconds": job_manager.idle_seconds(),
    }


@router.get("/{job_id}", response_model=JobResponse)
async def get_job(job_id: str):
    job = job_manager.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    return JobResponse(
        id=job.id,
        status=job.status,
        created_at=job.created_at,
        output_dir=job.output_dir,
        error=job.error,
        error_type=job.error_type,
        results=job.results,
        export_failures=job.export_failures,
        exports_saved=job.exports_saved,
        summary=job_summary(job),
        config=job.config,
    )


@router.delete("/{job_id}", status_code=204)
async def cancel_job(job_id: str):
    cancelled = job_manager.cancel_job(job_id)
    if not cancelled:
        raise HTTPException(status_code=404, detail="Job not found or not cancellable")


def _outputs_of(job) -> JobOutputs:
    """The job's own files (see job_outputs), for all three download
    routes below, so they cannot disagree about what a job owns."""
    try:
        return job_outputs(job)
    except ResultsFolderUnavailable as e:
        raise HTTPException(status_code=503, detail=str(e))


@router.get("/{job_id}/outputs", response_model=OutputListResponse)
def list_outputs(job_id: str):
    # Sync def, not async: this reads the results folder, and a drive that
    # has stopped responding would otherwise stall the event loop and with
    # it every other request, including the one for this job's counts.
    job = job_manager.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")

    outputs = _outputs_of(job)
    return OutputListResponse(
        files=[
            OutputFile(filename=f.name, size_bytes=f.size, type=f.type)
            for f in outputs.files
        ],
        changed=outputs.changed,
        legacy=outputs.legacy,
    )


@router.get("/{job_id}/folder-results", response_model=FolderResultsResponse)
def get_folder_results(job_id: str):
    # Sync def for the same reason as list_outputs: it reads the folder.
    job = job_manager.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    return folder_results(job)


@router.get("/{job_id}/outputs/download-all")
def download_all_outputs(job_id: str):
    # Sync def, not async: zipping thousands of files is blocking CPU/IO work,
    # and FastAPI runs sync handlers in a threadpool so it doesn't stall the
    # event loop (and every other job's progress websocket) while it runs.
    job = job_manager.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")

    outputs = _outputs_of(job)
    if not outputs.files:
        raise HTTPException(
            status_code=404, detail="This job has no output files to download."
        )

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as zf:
        for f in outputs.files:
            try:
                zf.write(f.path, arcname=f.name)
                # A large ZIP may take minutes. Check each file again
                # before handing the completed archive to the client.
                stat = f.path.stat()
            except OSError as exc:
                raise HTTPException(
                    status_code=503,
                    detail=f"Could not read {f.name}. Check the results folder and retry.",
                ) from exc
            if (stat.st_size, stat.st_mtime_ns) != (f.size, f.mtime_ns):
                raise HTTPException(
                    status_code=409,
                    detail=f"{f.name} changed during download. Refresh the results and retry.",
                )
    buffer.seek(0)

    return StreamingResponse(
        buffer,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{job_id}-outputs.zip"'},
    )


@router.websocket("/{job_id}/stream")
async def stream_job_progress(websocket: WebSocket, job_id: str):
    job = job_manager.get_job(job_id)
    if job is None:
        await websocket.close(code=4004)
        return

    await websocket.accept()
    loop = asyncio.get_running_loop()

    # Send the current snapshot on connect, on changes and before the outcome.
    sent_revision = None

    async def send_summary(even_if_unchanged: bool = False) -> None:
        nonlocal sent_revision
        summary = job_summary(job, since=None if even_if_unchanged else sent_revision)
        if summary is None:
            return
        sent_revision = summary.get("revision")
        await websocket.send_text(
            json.dumps({"event": "summary", "summary": summary}, default=str)
        )

    try:
        await send_summary()
        while True:
            try:
                event = await loop.run_in_executor(
                    None, lambda: job.progress_queue.get(timeout=0.5)
                )
                await websocket.send_text(json.dumps(event, default=str))
            except queue.Empty:
                if job.status not in (JobStatus.PENDING, JobStatus.RUNNING):
                    break
            # After every event and every half-second wait: the change may
            # have come with an event another viewer read.
            await send_summary()

        await send_summary(even_if_unchanged=True)
        await websocket.send_text(
            json.dumps(
                {
                    "event": "done",
                    "status": job.status.value,
                    "error": job.error,
                    # Lets the page tell failures apart: a job that could
                    # not save its results still has counts to show.
                    "error_type": job.error_type,
                }
            )
        )
    except WebSocketDisconnect:
        pass


@router.get("/{job_id}/outputs/{file_path:path}")
def download_output(job_id: str, file_path: str):
    # Sync def for the same reason as list_outputs.
    job = job_manager.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    if not job.output_dir:
        raise HTTPException(status_code=404, detail="No output directory for this job")

    # Only a file the job itself wrote, by the name the listing gives it.
    # Anything else in the results folder, and any path that leads out of
    # it, is simply not one of those names.
    outputs = _outputs_of(job)
    owned = outputs.find(file_path)
    if owned is None:
        if file_path in outputs.changed:
            raise HTTPException(
                status_code=409,
                detail=(
                    f"{Path(file_path).name} has been replaced or changed since "
                    "this job wrote it, so it is no longer this job's file. The "
                    "file now in the results folder may belong to a later job."
                ),
            )
        raise HTTPException(status_code=404, detail="File not found")

    return FileResponse(path=owned.path, filename=owned.path.name)

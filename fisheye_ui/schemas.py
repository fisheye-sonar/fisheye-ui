from datetime import datetime
from typing import Any, Dict, List, Literal, Optional

from fisheye.enums import ExportType, UpstreamDirectionTypes
from pydantic import BaseModel, EmailStr, field_validator, model_validator

from fisheye_ui.enums import JobStatus, TelemetryChoice
from fisheye_ui.validation import unquote_path


class JobCreateRequest(BaseModel):
    """Job creation request schema."""

    input_path: str
    output_dir: Optional[str] = None
    upstream_direction: UpstreamDirectionTypes = UpstreamDirectionTypes.LEFT
    distance_offset: float = 0.0
    export_options: List[ExportType] = [
        ExportType.SUMMARY_CSV,
        ExportType.DETAILED_CSV,
        ExportType.FC,
    ]
    platform: Dict[str, Any]
    # Where platform.model.weights came from: "catalog" for a model picked
    # from the list (fisheye downloads it if it is not on disk yet), or
    # "custom" for a path the user typed, which must already exist - see
    # routes/jobs.py's create_job. Left out by older clients, whose weights
    # are passed through unchecked as before.
    weights_source: Optional[Literal["catalog", "custom"]] = None
    # What to do when some of the input recordings are already finished in
    # the results folder. Left out on the first attempt: the server then
    # answers 409 with what it found, and the client asks the user and
    # sends the job again with their choice - see routes/jobs.py's
    # create_job.
    #   process_remaining  leave finished recordings alone, process the rest
    #   new_folder         process everything into a new dated subfolder
    #   overwrite          process everything again; the old results are
    #                      moved to a replaced_... subfolder
    existing_results: Optional[
        Literal["process_remaining", "new_folder", "overwrite"]
    ] = None
    # With existing_results="new_folder": the new subfolder the server
    # offered in its 409 answer, sent back so that the job writes to the
    # folder the user was shown and not to one named a few seconds later.
    new_folder_dir: Optional[str] = None
    # With existing_results: the results folder the dialog described
    # (existing_output_dir in the 409 answer). A choice made about one
    # folder is not applied to another: if the job would now write
    # somewhere else, the server asks again.
    confirmed_output_dir: Optional[str] = None
    # How older clients confirmed a rerun, when a new folder was the only
    # choice. Read as existing_results="new_folder".
    confirm_rerun: bool = False

    @field_validator("input_path")
    @classmethod
    def _unquote_input_path(cls, input_path: str) -> str:
        return unquote_path(input_path)

    @field_validator("output_dir")
    @classmethod
    def _unquote_output_dir(cls, output_dir: Optional[str]) -> Optional[str]:
        # field left as just whitespace or quotes means "use the default"
        if output_dir is None:
            return None
        return unquote_path(output_dir) or None

    @field_validator("platform")
    @classmethod
    def _unquote_model_weights(cls, platform: Dict[str, Any]) -> Dict[str, Any]:
        #  "Custom model weights path" field ends up here.
        model = platform.get("model")
        if isinstance(model, dict) and isinstance(model.get("weights"), str):
            weights = unquote_path(model["weights"])
            platform = {**platform, "model": {**model, "weights": weights}}
        return platform


class JobResponse(BaseModel):
    """Job response schema."""

    id: str
    status: JobStatus
    created_at: datetime
    output_dir: Optional[str] = None
    error: Optional[str] = None
    # The category of a failure, e.g. "ExportFailed". See job_manager.Job.
    error_type: Optional[str] = None
    results: Optional[List] = None
    # Output files that could not be written, and how many of each export
    # type were. See job_manager.Job.
    export_failures: List[Dict[str, Any]] = []
    exports_saved: Dict[str, int] = {}
    # What has happened to the job's files so far: counts, skipped files and
    # each failure with its reason. None for a job recorded before these
    # were kept. See job_manager._ProgressQueue.summary.
    summary: Optional[Dict[str, Any]] = None
    config: Dict[str, Any]


class JobCreatedResponse(BaseModel):
    """Job creation response schema."""

    id: str
    output_dir: str


class FolderCheckResponse(BaseModel):
    """What a results folder already holds, read before a job is started:
    every finished recording in it, how many of them have no counts on
    record, how many of those are among the input recordings, and how many
    input recordings are finished (none means Start asks nothing)."""

    finished: int = 0
    unknown: int = 0
    unknown_in_input: int = 0
    input_finished: int = 0
    # The settings those finished recordings were counted with: each
    # distinct value on record, by setting (model, upstream_direction,
    # distance_offset). The form compares them with its own as they are
    # edited. A setting with nothing on record is left out.
    known_settings: Dict[str, List[str]] = {}


class RecordingTotals(BaseModel):
    """Counts added up over some recordings."""

    recordings: int = 0
    absolute_up: int = 0
    absolute_down: int = 0
    net_count: int = 0
    # Recordings left out of the sums because their counts are not known.
    unknown_counts: int = 0


class FolderRecording(BaseModel):
    """One finished recording in a results folder."""

    name: str
    absolute_up: Optional[int] = None
    absolute_down: Optional[int] = None
    net_count: Optional[int] = None
    job_id: str = ""
    job_started_at: str = ""
    processed_at: str = ""
    # The kinds of result file written for it ("fc", "mot", ...).
    exports: List[str] = []
    note: str = ""
    # An Echotastic file that may hold an analyst's marks was left where it
    # was when this recording was counted. The note says why.
    echotastic_kept: bool = False
    # Counted by the job being looked at, not by another run.
    this_job: bool = False


class FolderRun(BaseModel):
    """The recordings in a results folder that one job counted."""

    job_id: str = ""
    job_started_at: str = ""
    recordings: int = 0
    exports: List[str] = []
    # How many of its recordings had an Echotastic file kept.
    echotastic_kept: int = 0
    this_job: bool = False


class FolderResultsResponse(BaseModel):
    """Every finished recording in a job's results folder: those the job
    counted and those other runs did. See folder_results.folder_results."""

    recordings: List[FolderRecording] = []
    runs: List[FolderRun] = []
    this_job: RecordingTotals = RecordingTotals()
    folder: RecordingTotals = RecordingTotals()
    # Whether the folder's contents were kept when the job ended. Without
    # them only the job's own recordings are listed.
    snapshot: bool = False


class OutputFile(BaseModel):
    """Output file schema."""

    filename: str
    size_bytes: int
    # What kind of output it is: one of fisheye's export types
    # ("summary_csv", "fc", ...) or "settings" for the job's settings file.
    type: Optional[str] = None


class OutputListResponse(BaseModel):
    """Output list response schema. See job_outputs.JobOutputs."""

    files: List[OutputFile]
    # Files the job wrote that have since been replaced or changed, and so
    # are not offered.
    changed: List[str] = []
    # The job predates the record of which files it wrote, so only files
    # with its ID in their name are offered.
    legacy: bool = False


class FileCount(BaseModel):
    """Per-file counts for telemetry, keyed by position in the batch
    rather than filename. See job_manager.build_telemetry_payload."""

    file_index: int
    absolute_up: int
    absolute_down: int
    net_count: int


class FileTrackStats(BaseModel):
    """Per-file track/count stats for telemetry, sourced from the
    pipeline's processed_file_stats log event."""

    file_index: int
    num_tracks: int
    num_counts: int
    avg_bbox_width_meters: Optional[float] = None
    median_bbox_width_meters: Optional[float] = None
    std_bbox_width_meters: Optional[float] = None


class TelemetryPayload(BaseModel):
    """Opt-in telemetry payload for a completed job.

    Deliberately excludes input_path/output_dir, filenames, raw log
    events, and full exception messages - see the telemetry privacy spec
    for what's excluded and why. Only ever construct this via
    job_manager.build_telemetry_payload(), never by hand from job.config.
    """

    schema_version: int = 1
    job_id: str
    # FishEye UI (desktop app) version; app_version below is the fisheye
    # package's own, from its job_started event.
    ui_version: Optional[str] = None
    app_version: Optional[str] = None
    detector_version: Optional[str] = None
    os: str
    device: Optional[str] = None
    status: JobStatus
    error_type: Optional[str] = None
    # When the job began running not when it was submitted - None if it
    # was cancelled while still queued
    started_at: Optional[datetime] = None
    finished_at: Optional[datetime] = None
    duration_seconds: Optional[float] = None
    # fisheye's own duration_sec from job_finished: file processing only,
    # excluding model load and UI overhead. None if the job failed since
    # job_finished is only logged on success.
    processing_seconds: Optional[float] = None
    file_count: int
    export_options: List[ExportType]
    upstream_direction: Optional[UpstreamDirectionTypes] = None
    distance_offset: float = 0.0
    counts: List[FileCount]
    track_stats: List[FileTrackStats]
    # Only ever set at upload time, from the user's *current* choice (see
    # telemetry_upload) - never stored in the outbox - so switching from
    # "contact" to "anonymous" can't leave an email queued to be sent.
    contact: Optional["TelemetryContact"] = None


class TelemetryContact(BaseModel):
    """Contact details a user can attach when they choose to be reachable
    about their results. Only email is required."""

    name: Optional[str] = None
    institution: Optional[str] = None
    email: EmailStr


class TelemetrySettings(BaseModel):
    """The user's opt-in telemetry choice, persisted by telemetry_settings.py.

    choice is None until the user has made a choice, which is what tells
    the frontend to show the opt-in dialog - and means nothing is sent.
    """

    choice: Optional[TelemetryChoice] = None
    contact: Optional[TelemetryContact] = None

    @model_validator(mode="after")
    def _contact_only_with_contact_choice(self) -> "TelemetrySettings":
        # Contact details are dropped for any other choice, so switching
        # from "contact" to "anonymous" can never leave them behind to be
        # sent later.
        if self.choice != TelemetryChoice.CONTACT:
            self.contact = None
        elif self.contact is None:
            raise ValueError("contact details are required for the 'contact' choice")
        return self


class TelemetrySettingsRequest(TelemetrySettings):
    """Body for PUT /settings/telemetry. Same as TelemetrySettings except a
    choice is required - "not chosen yet" is only ever the starting state,
    never something a client sets."""

    choice: TelemetryChoice


# TelemetryPayload.contact refers to TelemetryContact, defined after it.
TelemetryPayload.model_rebuild()

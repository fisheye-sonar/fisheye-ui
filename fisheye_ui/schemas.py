from datetime import datetime
from typing import Any, Dict, List, Optional

from fisheye.enums import ExportType, UpstreamDirectionTypes
from pydantic import BaseModel, field_validator

from fisheye_ui.enums import JobStatus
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
    # Set once the user has confirmed they want to rerun over a location that
    # already has predictions - see routes/jobs.py's create_job.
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
    results: Optional[List] = None
    config: Dict[str, Any]


class JobCreatedResponse(BaseModel):
    """Job creation response schema."""

    id: str
    output_dir: str


class OutputFile(BaseModel):
    """Output file schema."""

    filename: str
    size_bytes: int


class OutputListResponse(BaseModel):
    """Output list response schema."""

    files: List[OutputFile]

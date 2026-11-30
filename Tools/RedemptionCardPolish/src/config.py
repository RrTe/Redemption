"""Configuration loading, validation, and path resolution for RedemptionCardPolish."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG_PATH = BASE_DIR / "config.json"

SOURCE_JSON = "json"
SOURCE_LACKEY = "lackey"
VALID_SOURCES = (SOURCE_JSON, SOURCE_LACKEY)
ENV_SOURCE_KEY = "CARDPOLISH_SOURCE"

SUPPORTED_LOCAL_EXTENSIONS = (".png", ".jpg", ".jpeg")
OUTPUT_EXTENSION = ".jpg"
RAW_CACHE_EXTENSION = ".jpg"
TEMP_FILE_SUFFIX = ".tmp"
JSON_SIDECAR_SUFFIX = ".meta.json"

MANIFEST_SCHEMA_VERSION = 1
MAX_AUTO_WORKERS = 8
FALLBACK_CPU_COUNT = 4


@dataclass(frozen=True)
class PolishConfig:
    """Validated runtime configuration for card polishing.

    Attributes:
        source_mode: Active source backend ('json' or 'lackey').
        lackey_input_dir: Local LackeyCCG setimages directory.
        carddata_json_url: Upstream URL for cardData.json.
        carddata_json_cache: Local cache path for downloaded cardData.json.
        blob_image_base_url: Base URL for Vercel Blob card images.
        raw_image_cache_dir: Directory caching downloaded raw card images.
        output_dir: Destination directory for polished JPEG cards.
        frame_path: Path to the PNG border overlay image.
        manifest_path: Path to the delta-sync JSON manifest file.
        border_px: Border width added to each side of the card in pixels.
        jpeg_quality: Output JPEG quality (1-100).
        jpeg_subsampling: JPEG chroma subsampling mode (0, 1, or 2).
        jpeg_optimize: Whether Pillow optimizes JPEG Huffman tables.
        background_rgb: Opaque RGB background color behind transparent card corners.
        min_valid_output_bytes: Minimum file size considered non-corrupt.
        http_timeout_seconds: Per-request HTTP timeout in seconds.
        http_retries: Maximum retry attempts for transient HTTP errors.
        default_workers: Worker thread count (0 selects automatic scaling).
    """

    source_mode: str
    lackey_input_dir: Path
    carddata_json_url: str
    carddata_json_cache: Path
    blob_image_base_url: str
    raw_image_cache_dir: Path
    output_dir: Path
    frame_path: Path
    manifest_path: Path
    border_px: int
    jpeg_quality: int
    jpeg_subsampling: int
    jpeg_optimize: bool
    background_rgb: tuple[int, int, int]
    min_valid_output_bytes: int
    http_timeout_seconds: int
    http_retries: int
    default_workers: int

    def render_params(self) -> dict[str, Any]:
        """Returns rendering parameters that affect output pixel identity.

        Args:
            None.

        Returns:
            Dictionary of rendering settings used for manifest invalidation.
        """
        return {
            "border_px": self.border_px,
            "jpeg_quality": self.jpeg_quality,
            "jpeg_subsampling": self.jpeg_subsampling,
            "jpeg_optimize": self.jpeg_optimize,
            "background_rgb": list(self.background_rgb),
        }

    def resolved_workers(self) -> int:
        """Resolves the effective worker thread count.

        Args:
            None.

        Returns:
            Positive integer number of worker threads to use.
        """
        if self.default_workers > 0:
            return self.default_workers
        return min(MAX_AUTO_WORKERS, os.cpu_count() or FALLBACK_CPU_COUNT)


def resolve_path(raw_path: str | Path, base_dir: Path = BASE_DIR) -> Path:
    """Resolves a path relative to the project root if it is not absolute.

    Args:
        raw_path: Raw string or Path value from config or CLI.
        base_dir: Base directory for relative path resolution.

    Returns:
        Resolved Path object.
    """
    candidate = Path(raw_path)
    if candidate.is_absolute():
        return candidate
    return (base_dir / candidate).resolve()


def _validate_background_rgb(raw_rgb: Any) -> tuple[int, int, int]:
    """Validates and normalizes a 3-element RGB tuple.

    Args:
        raw_rgb: Sequence of three integer color channels.

    Returns:
        Validated (R, G, B) integer tuple.

    Raises:
        ValueError: If raw_rgb does not contain three 0-255 integers.
    """
    if not isinstance(raw_rgb, (list, tuple)) or len(raw_rgb) != 3:
        raise ValueError(f"background_rgb must have 3 elements, got: {raw_rgb!r}")
    channels = tuple(int(c) for c in raw_rgb)
    if any(c < 0 or c > 255 for c in channels):
        raise ValueError(f"background_rgb values must be between 0 and 255: {channels!r}")
    return (channels[0], channels[1], channels[2])


def load_config(
    config_path: Path | None = None,
    cli_overrides: dict[str, Any] | None = None,
) -> PolishConfig:
    """Loads configuration from JSON with environment and CLI overrides.

    Precedence order is CLI arguments > environment variables > config.json.

    Args:
        config_path: Optional explicit path to config.json.
        cli_overrides: Optional mapping of non-None CLI override values.

    Returns:
        Validated PolishConfig instance.

    Raises:
        FileNotFoundError: If the configuration file does not exist.
        ValueError: If any configuration value fails validation.
    """
    target_path = config_path.resolve() if config_path else DEFAULT_CONFIG_PATH
    if not target_path.is_file():
        raise FileNotFoundError(f"Configuration file not found: {target_path}")

    with target_path.open("r", encoding="utf-8") as handle:
        raw_data: dict[str, Any] = json.load(handle)

    if not isinstance(raw_data, dict):
        raise ValueError(f"Expected JSON object in {target_path}.")

    base_dir = target_path.parent
    env_source = os.environ.get(ENV_SOURCE_KEY)
    if env_source and env_source.strip():
        raw_data["source_mode"] = env_source.strip()

    if cli_overrides:
        for key, value in cli_overrides.items():
            if value is not None:
                raw_data[key] = value

    source_mode = str(raw_data.get("source_mode", SOURCE_JSON)).strip().lower()
    if source_mode not in VALID_SOURCES:
        raise ValueError(
            f"Invalid source_mode '{source_mode}'. Expected one of: {', '.join(VALID_SOURCES)}."
        )

    border_px = int(raw_data.get("border_px", 17))
    jpeg_quality = int(raw_data.get("jpeg_quality", 85))
    jpeg_subsampling = int(raw_data.get("jpeg_subsampling", 0))
    jpeg_optimize = bool(raw_data.get("jpeg_optimize", True))
    min_valid_output_bytes = int(raw_data.get("min_valid_output_bytes", 5000))
    http_timeout_seconds = int(raw_data.get("http_timeout_seconds", 30))
    http_retries = int(raw_data.get("http_retries", 3))
    default_workers = int(raw_data.get("default_workers", 0))
    background_rgb = _validate_background_rgb(raw_data.get("background_rgb", [0, 0, 0]))

    if border_px < 0:
        raise ValueError(f"border_px must be >= 0, got {border_px}.")
    if not 1 <= jpeg_quality <= 100:
        raise ValueError(f"jpeg_quality must be between 1 and 100, got {jpeg_quality}.")
    if jpeg_subsampling not in (0, 1, 2):
        raise ValueError(f"jpeg_subsampling must be 0, 1, or 2, got {jpeg_subsampling}.")
    if min_valid_output_bytes < 0:
        raise ValueError(f"min_valid_output_bytes must be >= 0, got {min_valid_output_bytes}.")
    if http_timeout_seconds <= 0:
        raise ValueError(f"http_timeout_seconds must be > 0, got {http_timeout_seconds}.")
    if http_retries < 0:
        raise ValueError(f"http_retries must be >= 0, got {http_retries}.")
    if default_workers < 0:
        raise ValueError(f"default_workers must be >= 0, got {default_workers}.")

    return PolishConfig(
        source_mode=source_mode,
        lackey_input_dir=resolve_path(raw_data["lackey_input_dir"], base_dir),
        carddata_json_url=str(raw_data["carddata_json_url"]).strip(),
        carddata_json_cache=resolve_path(raw_data["carddata_json_cache"], base_dir),
        blob_image_base_url=str(raw_data["blob_image_base_url"]).strip().rstrip("/"),
        raw_image_cache_dir=resolve_path(raw_data["raw_image_cache_dir"], base_dir),
        output_dir=resolve_path(raw_data["output_dir"], base_dir),
        frame_path=resolve_path(raw_data["frame_path"], base_dir),
        manifest_path=resolve_path(raw_data["manifest_path"], base_dir),
        border_px=border_px,
        jpeg_quality=jpeg_quality,
        jpeg_subsampling=jpeg_subsampling,
        jpeg_optimize=jpeg_optimize,
        background_rgb=background_rgb,
        min_valid_output_bytes=min_valid_output_bytes,
        http_timeout_seconds=http_timeout_seconds,
        http_retries=http_retries,
        default_workers=default_workers,
    )

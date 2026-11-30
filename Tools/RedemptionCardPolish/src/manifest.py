"""Hash utilities and persistent delta-sync manifest management."""

from __future__ import annotations

import hashlib
import json
import logging
import os
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from src.config import MANIFEST_SCHEMA_VERSION, TEMP_FILE_SUFFIX

logger = logging.getLogger(__name__)


def sha256_bytes(data: bytes) -> str:
    """Computes the hexadecimal SHA-256 digest of an in-memory byte buffer.

    Args:
        data: Raw byte payload.

    Returns:
        Lowercase SHA-256 hex digest string.
    """
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path, chunk_size: int = 65536) -> str:
    """Computes the hexadecimal SHA-256 digest of a file using streaming reads.

    Args:
        path: Path to the file to hash.
        chunk_size: Read buffer size in bytes.

    Returns:
        Lowercase SHA-256 hex digest string.
    """
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(chunk_size):
            digest.update(chunk)
    return digest.hexdigest()


@dataclass
class ManifestEntry:
    """Tracks source metadata and output size for a single polished card.

    Attributes:
        source_mode: Source backend used to produce the card ('json' or 'lackey').
        source_id: Relative filename (lackey) or remote URL (json).
        input_size: Source image byte size when known.
        input_mtime_ns: Source file mtime in nanoseconds for local files.
        input_sha256: SHA-256 digest of the source image bytes.
        etag: HTTP ETag header from the last remote fetch, if available.
        last_modified: HTTP Last-Modified header from the last remote fetch.
        output_size: Byte size of the generated polished JPEG.
    """

    source_mode: str
    source_id: str
    input_size: int | None = None
    input_mtime_ns: int | None = None
    input_sha256: str = ""
    etag: str | None = None
    last_modified: str | None = None
    output_size: int = 0

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ManifestEntry:
        """Deserializes a ManifestEntry from a JSON dictionary.

        Args:
            data: Raw dictionary loaded from manifest JSON.

        Returns:
            Populated ManifestEntry instance.
        """
        return cls(
            source_mode=str(data.get("source_mode", "")),
            source_id=str(data.get("source_id", "")),
            input_size=data.get("input_size"),
            input_mtime_ns=data.get("input_mtime_ns"),
            input_sha256=str(data.get("input_sha256", "")),
            etag=data.get("etag"),
            last_modified=data.get("last_modified"),
            output_size=int(data.get("output_size", 0)),
        )


@dataclass
class PolishManifest:
    """Persistent state enabling reliable incremental delta synchronization.

    Attributes:
        schema_version: Manifest format version for forward compatibility.
        frame_sha256: SHA-256 digest of the border PNG used for existing outputs.
        render_params: Rendering parameters active when outputs were generated.
        entries: Mapping of card image stem to ManifestEntry.
    """

    schema_version: int = MANIFEST_SCHEMA_VERSION
    frame_sha256: str = ""
    render_params: dict[str, Any] = field(default_factory=dict)
    entries: dict[str, ManifestEntry] = field(default_factory=dict)

    @classmethod
    def load(cls, path: Path) -> PolishManifest:
        """Loads a manifest from disk, falling back cleanly if missing or corrupt.

        Args:
            path: Path to the manifest JSON file.

        Returns:
            Loaded PolishManifest, or an empty manifest on mismatch or error.
        """
        if not path.is_file():
            return cls()

        try:
            with path.open("r", encoding="utf-8") as handle:
                raw = json.load(handle)
            if not isinstance(raw, dict):
                raise ValueError("Manifest root is not a JSON object.")
            if raw.get("schema_version") != MANIFEST_SCHEMA_VERSION:
                logger.warning(
                    "Manifest schema mismatch (found %s, expected %s). Starting fresh.",
                    raw.get("schema_version"),
                    MANIFEST_SCHEMA_VERSION,
                )
                return cls()

            raw_entries = raw.get("entries", {})
            if not isinstance(raw_entries, dict):
                raise ValueError("Manifest 'entries' must be an object.")

            entries = {
                str(stem): ManifestEntry.from_dict(entry_data)
                for stem, entry_data in raw_entries.items()
                if isinstance(entry_data, dict)
            }
            return cls(
                schema_version=MANIFEST_SCHEMA_VERSION,
                frame_sha256=str(raw.get("frame_sha256", "")),
                render_params=dict(raw.get("render_params", {})),
                entries=entries,
            )
        except (OSError, ValueError, TypeError, json.JSONDecodeError) as exc:
            logger.warning("Could not load manifest '%s' (%s). Rebuilding state.", path, exc)
            return cls()

    def matches_render_context(self, frame_sha256: str, render_params: dict[str, Any]) -> bool:
        """Checks whether the stored border hash and render parameters match current settings.

        Args:
            frame_sha256: SHA-256 digest of the active border image.
            render_params: Active rendering parameters from PolishConfig.

        Returns:
            True if all existing entries were produced with the same frame and parameters.
        """
        return self.frame_sha256 == frame_sha256 and self.render_params == render_params

    def save(self, path: Path) -> None:
        """Atomically persists the manifest to disk via a temporary file.

        Args:
            path: Destination manifest file path.

        Returns:
            None.
        """
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = path.with_name(f"{path.name}{TEMP_FILE_SUFFIX}")
        payload = {
            "schema_version": self.schema_version,
            "frame_sha256": self.frame_sha256,
            "render_params": self.render_params,
            "entries": {stem: asdict(entry) for stem, entry in sorted(self.entries.items())},
        }
        try:
            with tmp_path.open("w", encoding="utf-8") as handle:
                json.dump(payload, handle, indent=2, ensure_ascii=False)
            os.replace(tmp_path, path)
        except Exception:
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)
            raise

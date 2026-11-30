"""Card source discovery for LackeyCCG local directories and landofredemption JSON."""

from __future__ import annotations

import json
import logging
import os
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

from src.config import (
    JSON_SIDECAR_SUFFIX,
    SOURCE_JSON,
    SOURCE_LACKEY,
    SUPPORTED_LOCAL_EXTENSIONS,
    TEMP_FILE_SUFFIX,
)
from src.manifest import sha256_bytes
from src.naming import build_blob_image_url, resolve_card_image_stem

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class CardSourceItem:
    """Represents a single discovered card image from either source backend.

    Attributes:
        stem: Canonical output filename stem (without extension).
        source_mode: Source backend ('json' or 'lackey').
        source_id: Relative filename (lackey) or remote URL (json).
        local_path: Local source image path when in 'lackey' mode.
        remote_url: Remote image URL when in 'json' mode.
        input_size: Local file byte size when in 'lackey' mode.
        input_mtime_ns: Local file modification timestamp in ns when in 'lackey' mode.
    """

    stem: str
    source_mode: str
    source_id: str
    local_path: Path | None = None
    remote_url: str | None = None
    input_size: int | None = None
    input_mtime_ns: int | None = None


@dataclass(frozen=True)
class DownloadResult:
    """Outcome of a conditional or unconditional HTTP image download.

    Attributes:
        path: Local path where the image is stored.
        downloaded: True if new bytes were written from HTTP 200.
        not_modified: True if the server responded with HTTP 304 Not Modified.
        etag: Response ETag header, if present.
        last_modified: Response Last-Modified header, if present.
        sha256: SHA-256 hex digest of downloaded bytes (empty on 304).
    """

    path: Path
    downloaded: bool
    not_modified: bool
    etag: str | None
    last_modified: str | None
    sha256: str


def _atomic_write_bytes(dest_path: Path, payload: bytes) -> None:
    """Writes bytes to a file atomically using a temporary file and os.replace.

    Args:
        dest_path: Target destination path.
        payload: Raw bytes to write.

    Returns:
        None.
    """
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = dest_path.with_name(f"{dest_path.name}{TEMP_FILE_SUFFIX}")
    try:
        with tmp_path.open("wb") as handle:
            handle.write(payload)
        os.replace(tmp_path, dest_path)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def _atomic_write_text(dest_path: Path, text: str) -> None:
    """Writes UTF-8 text atomically using a temporary file and os.replace.

    Args:
        dest_path: Target destination path.
        text: Text content to persist.

    Returns:
        None.
    """
    _atomic_write_bytes(dest_path, text.encode("utf-8"))


class HttpClient:
    """Thread-safe HTTP client with automatic retries and conditional cache support."""

    def __init__(self, timeout_seconds: int = 30, retries: int = 3) -> None:
        """Initializes HTTP client settings.

        Args:
            timeout_seconds: Per-request timeout in seconds.
            retries: Maximum retry count for transient network and 5xx errors.
        """
        self.timeout_seconds = timeout_seconds
        self.retries = retries
        self._local = threading.local()

    def _get_session(self) -> requests.Session:
        """Returns a thread-local requests.Session configured with retry adapters.

        Args:
            None.

        Returns:
            Thread-local requests.Session instance.
        """
        session = getattr(self._local, "session", None)
        if session is not None:
            return session

        session = requests.Session()
        retry_policy = Retry(
            total=self.retries,
            backoff_factor=0.5,
            status_forcelist=(429, 500, 502, 503, 504),
            allowed_methods=frozenset({"GET", "HEAD"}),
        )
        adapter = HTTPAdapter(max_retries=retry_policy)
        session.mount("https://", adapter)
        session.mount("http://", adapter)
        self._local.session = session
        return session

    def fetch_carddata_json(
        self,
        url: str,
        cache_path: Path,
        offline: bool = False,
        local_override: Path | None = None,
    ) -> list[dict[str, Any]]:
        """Loads cardData.json from a local override, offline cache, or remote URL.

        Args:
            url: Remote cardData.json URL.
            cache_path: Local file path used for caching the downloaded JSON.
            offline: If True, reads strictly from cache_path without network calls.
            local_override: Optional explicit local JSON file bypassing download/cache.

        Returns:
            Parsed list of card dictionaries.

        Raises:
            FileNotFoundError: If offline/local_override file does not exist.
            ValueError: If the parsed JSON root is not a list.
            requests.RequestException: If remote download fails and no fallback applies.
        """
        if local_override is not None:
            if not local_override.is_file():
                raise FileNotFoundError(f"cardData.json override file not found: {local_override}")
            return self._read_carddata_file(local_override)

        if offline:
            if not cache_path.is_file():
                raise FileNotFoundError(
                    f"Offline mode requested, but cached cardData.json does not exist: {cache_path}"
                )
            return self._read_carddata_file(cache_path)

        sidecar_path = cache_path.with_name(f"{cache_path.name}{JSON_SIDECAR_SUFFIX}")
        headers: dict[str, str] = {}
        if cache_path.is_file() and sidecar_path.is_file():
            try:
                meta = json.loads(sidecar_path.read_text(encoding="utf-8"))
                if isinstance(meta, dict):
                    if meta.get("etag"):
                        headers["If-None-Match"] = str(meta["etag"])
                    if meta.get("last_modified"):
                        headers["If-Modified-Since"] = str(meta["last_modified"])
            except (OSError, json.JSONDecodeError):
                pass

        response = self._get_session().get(url, headers=headers, timeout=self.timeout_seconds)
        if response.status_code == 304 and cache_path.is_file():
            logger.debug("cardData.json unchanged (304 Not Modified), using cache: %s", cache_path)
            return self._read_carddata_file(cache_path)

        response.raise_for_status()
        parsed = response.json()
        if not isinstance(parsed, list):
            raise ValueError(f"Expected JSON array from {url}, got {type(parsed).__name__}.")

        _atomic_write_text(cache_path, response.text)
        sidecar_payload = {
            "etag": response.headers.get("ETag"),
            "last_modified": response.headers.get("Last-Modified"),
        }
        _atomic_write_text(sidecar_path, json.dumps(sidecar_payload, indent=2))
        return parsed

    @staticmethod
    def _read_carddata_file(path: Path) -> list[dict[str, Any]]:
        """Reads and validates a local cardData.json file.

        Args:
            path: Local path to a JSON file.

        Returns:
            Validated list of card dictionaries.

        Raises:
            ValueError: If the JSON root is not a list.
        """
        with path.open("r", encoding="utf-8") as handle:
            parsed = json.load(handle)
        if not isinstance(parsed, list):
            raise ValueError(f"Expected JSON array in {path}, got {type(parsed).__name__}.")
        return parsed

    def download_image(
        self,
        url: str,
        dest_path: Path,
        etag: str | None = None,
        last_modified: str | None = None,
    ) -> DownloadResult:
        """Downloads a card image with optional HTTP conditional request headers.

        Args:
            url: Remote image URL.
            dest_path: Local raw cache file path.
            etag: Previously observed ETag for conditional requests.
            last_modified: Previously observed Last-Modified header.

        Returns:
            DownloadResult describing whether new bytes were fetched or 304 returned.

        Raises:
            requests.RequestException: If the HTTP request fails with a non-2xx/304 status.
        """
        headers: dict[str, str] = {}
        if dest_path.is_file():
            if etag:
                headers["If-None-Match"] = etag
            if last_modified:
                headers["If-Modified-Since"] = last_modified

        response = self._get_session().get(url, headers=headers, timeout=self.timeout_seconds)
        if response.status_code == 304 and dest_path.is_file():
            return DownloadResult(
                path=dest_path,
                downloaded=False,
                not_modified=True,
                etag=etag,
                last_modified=last_modified,
                sha256="",
            )

        response.raise_for_status()
        content = response.content
        _atomic_write_bytes(dest_path, content)
        return DownloadResult(
            path=dest_path,
            downloaded=True,
            not_modified=False,
            etag=response.headers.get("ETag"),
            last_modified=response.headers.get("Last-Modified"),
            sha256=sha256_bytes(content),
        )


def discover_lackey_cards(input_dir: Path) -> tuple[list[CardSourceItem], int]:
    """Discovers local card image files from a LackeyCCG setimages directory.

    Args:
        input_dir: Directory containing source PNG/JPG card images.

    Returns:
        Tuple of (deduplicated CardSourceItem list, stem collision count).

    Raises:
        FileNotFoundError: If input_dir does not exist or is not a directory.
    """
    if not input_dir.is_dir():
        raise FileNotFoundError(f"LackeyCCG input directory not found: {input_dir}")

    entries = [
        entry
        for entry in os.scandir(input_dir)
        if entry.is_file() and entry.name.lower().endswith(SUPPORTED_LOCAL_EXTENSIONS)
    ]
    entries.sort(key=lambda item: item.name.lower())

    items: list[CardSourceItem] = []
    seen_stems: dict[str, str] = {}
    collision_count = 0

    for entry in entries:
        stem = Path(entry.name).stem
        if stem in seen_stems:
            collision_count += 1
            logger.warning(
                "Stem collision in Lackey input: '%s' skipped because '%s' already claimed stem '%s'.",
                entry.name,
                seen_stems[stem],
                stem,
            )
            continue

        stat_result = entry.stat()
        seen_stems[stem] = entry.name
        items.append(
            CardSourceItem(
                stem=stem,
                source_mode=SOURCE_LACKEY,
                source_id=entry.name,
                local_path=Path(entry.path),
                input_size=stat_result.st_size,
                input_mtime_ns=stat_result.st_mtime_ns,
            )
        )

    return items, collision_count


def discover_json_cards(
    cards_data: list[dict[str, Any]],
    blob_base_url: str,
) -> tuple[list[CardSourceItem], int]:
    """Extracts unique card image items from parsed cardData.json records.

    Reads only the fields required for image lookup (``imgFile``, ``name``, ``set``)
    and deduplicates shared image stems across alternate card printings.

    Args:
        cards_data: Parsed list of card dictionaries from cardData.json.
        blob_base_url: Base Vercel Blob URL for card images.

    Returns:
        Tuple of (deduplicated CardSourceItem list, duplicate stem count).
    """
    items: list[CardSourceItem] = []
    seen_stems: set[str] = set()
    duplicate_count = 0

    for index, card in enumerate(cards_data):
        if not isinstance(card, dict):
            logger.warning("Skipping non-object card record at index %d.", index)
            continue

        stem = resolve_card_image_stem(card)
        if stem in seen_stems:
            duplicate_count += 1
            continue

        seen_stems.add(stem)
        remote_url = build_blob_image_url(blob_base_url, stem)
        items.append(
            CardSourceItem(
                stem=stem,
                source_mode=SOURCE_JSON,
                source_id=remote_url,
                remote_url=remote_url,
            )
        )

    return items, duplicate_count

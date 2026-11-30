"""Incremental delta-sync pipeline orchestrating card discovery and polishing."""

from __future__ import annotations

import logging
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path

from src.config import (
    OUTPUT_EXTENSION,
    PolishConfig,
    RAW_CACHE_EXTENSION,
    SOURCE_JSON,
    SOURCE_LACKEY,
)
from src.manifest import ManifestEntry, PolishManifest, sha256_file
from src.renderer import FrameCache, polish_card_image
from src.sources import (
    CardSourceItem,
    HttpClient,
    discover_json_cards,
    discover_lackey_cards,
)

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class PipelineOptions:
    """Per-run execution flags controlling delta behavior and source fetching.

    Attributes:
        offline: If True, reads cardData.json from local cache without network calls.
        carddata_file: Optional local cardData.json path overriding remote fetch.
        check_remote: If True in 'json' mode, validates existing cards via conditional GET.
        refresh_raw: If True, ignores cached raw blob images and re-downloads them.
        verify_hashes: If True in 'lackey' mode, verifies SHA-256 even when mtime matches.
        force: If True, forces re-rendering of all discovered cards.
        prune: If True, deletes orphaned outputs in output_dir absent from active sources.
        limit: Optional cap on the number of discovered cards to process.
    """

    offline: bool = False
    carddata_file: Path | None = None
    check_remote: bool = False
    refresh_raw: bool = False
    verify_hashes: bool = False
    force: bool = False
    prune: bool = False
    limit: int | None = None


@dataclass
class RunSummary:
    """Aggregate execution statistics returned by CardPolishPipeline.run().

    Attributes:
        source_mode: Source backend used for the run.
        total_discovered: Number of unique card stems evaluated.
        duplicates_skipped: Duplicate stems collapsed during source discovery.
        processed: Cards newly rendered or updated in output_dir.
        downloaded: Raw card images downloaded over HTTP during this run.
        skipped: Cards determined up-to-date by delta verification.
        pruned: Orphaned output files removed when prune is enabled.
        failed: Cards that raised an error during download or rendering.
        elapsed_seconds: Total wall-clock duration in seconds.
    """

    source_mode: str
    total_discovered: int
    duplicates_skipped: int
    processed: int = 0
    downloaded: int = 0
    skipped: int = 0
    pruned: int = 0
    failed: int = 0
    elapsed_seconds: float = 0.0


@dataclass
class _CardOutcome:
    """Internal per-card worker result."""

    stem: str
    status: str
    downloaded: bool = False
    entry: ManifestEntry | None = None
    error: str | None = None


class CardPolishPipeline:
    """Coordinates source discovery, delta checks, parallel rendering, and manifest state."""

    def __init__(self, config: PolishConfig, http_client: HttpClient | None = None) -> None:
        """Initializes the pipeline with configuration and optional HTTP client.

        Args:
            config: Validated PolishConfig instance.
            http_client: Optional HttpClient (primarily for dependency injection in tests).
        """
        self.config = config
        self.http_client = http_client or HttpClient(
            timeout_seconds=config.http_timeout_seconds,
            retries=config.http_retries,
        )

    def run(self, options: PipelineOptions | None = None) -> RunSummary:
        """Executes one complete incremental card polishing run.

        Args:
            options: Optional per-run flags; defaults to standard delta mode.

        Returns:
            RunSummary with counts for processed, skipped, downloaded, pruned, and failed cards.
        """
        opts = options or PipelineOptions()
        started_at = time.monotonic()

        frame_cache = FrameCache(self.config.frame_path)
        manifest = PolishManifest.load(self.config.manifest_path)
        render_params = self.config.render_params()
        context_changed = not manifest.matches_render_context(
            frame_cache.frame_sha256, render_params
        )

        if context_changed and manifest.entries:
            logger.info("Frame or render configuration changed; existing cards will be rebuilt.")

        items, duplicate_count = self._discover_items(opts)
        active_stems = {item.stem for item in items}

        if opts.limit is not None and opts.limit > 0:
            items = items[: opts.limit]

        self.config.output_dir.mkdir(parents=True, exist_ok=True)
        output_sizes = self._scan_output_sizes(self.config.output_dir)

        summary = RunSummary(
            source_mode=self.config.source_mode,
            total_discovered=len(items),
            duplicates_skipped=duplicate_count,
        )

        manifest_lock = threading.Lock()
        workers = self.config.resolved_workers()
        logger.info(
            "Starting %s run: %d unique cards (%d duplicate stems collapsed), %d workers.",
            self.config.source_mode,
            len(items),
            duplicate_count,
            workers,
        )

        with ThreadPoolExecutor(max_workers=workers) as executor:
            futures = [
                executor.submit(
                    self._process_item,
                    item,
                    frame_cache,
                    manifest.entries.get(item.stem),
                    output_sizes.get(f"{item.stem}{OUTPUT_EXTENSION}"),
                    context_changed,
                    opts,
                )
                for item in items
            ]

            for future in as_completed(futures):
                outcome = future.result()
                if outcome.downloaded:
                    summary.downloaded += 1

                if outcome.status == "processed":
                    summary.processed += 1
                    if outcome.entry is not None:
                        with manifest_lock:
                            manifest.entries[outcome.stem] = outcome.entry
                elif outcome.status == "skipped":
                    summary.skipped += 1
                    if outcome.entry is not None:
                        with manifest_lock:
                            manifest.entries[outcome.stem] = outcome.entry
                else:
                    summary.failed += 1
                    logger.error("Failed '%s': %s", outcome.stem, outcome.error)
                    # Clear stale manifest entry so failed cards retry on the next run.
                    with manifest_lock:
                        manifest.entries.pop(outcome.stem, None)

        if opts.prune:
            if opts.limit is not None and opts.limit > 0:
                logger.warning("Skipping --prune because --limit is active.")
            else:
                summary.pruned = self._prune_orphans(active_stems, manifest)

        manifest.frame_sha256 = frame_cache.frame_sha256
        manifest.render_params = render_params
        manifest.save(self.config.manifest_path)

        summary.elapsed_seconds = time.monotonic() - started_at
        logger.info(
            "Finished in %.2fs | processed=%d downloaded=%d skipped=%d pruned=%d failed=%d",
            summary.elapsed_seconds,
            summary.processed,
            summary.downloaded,
            summary.skipped,
            summary.pruned,
            summary.failed,
        )
        return summary

    def _discover_items(self, options: PipelineOptions) -> tuple[list[CardSourceItem], int]:
        """Discovers card source items for the configured source mode.

        Args:
            options: Active PipelineOptions.

        Returns:
            Tuple of (CardSourceItem list, duplicate count).
        """
        if self.config.source_mode == SOURCE_LACKEY:
            return discover_lackey_cards(self.config.lackey_input_dir)

        if self.config.source_mode == SOURCE_JSON:
            cards_data = self.http_client.fetch_carddata_json(
                url=self.config.carddata_json_url,
                cache_path=self.config.carddata_json_cache,
                offline=options.offline,
                local_override=options.carddata_file,
            )
            return discover_json_cards(cards_data, self.config.blob_image_base_url)

        raise ValueError(f"Unsupported source mode: {self.config.source_mode}")

    @staticmethod
    def _scan_output_sizes(output_dir: Path) -> dict[str, int]:
        """Scans output_dir once to build a filename-to-size lookup table.

        Args:
            output_dir: Directory containing polished JPEG files.

        Returns:
            Dictionary mapping filename to byte size.
        """
        sizes: dict[str, int] = {}
        with os.scandir(output_dir) as entries:
            for entry in entries:
                if entry.is_file():
                    sizes[entry.name] = entry.stat().st_size
        return sizes

    def _process_item(
        self,
        item: CardSourceItem,
        frame_cache: FrameCache,
        existing_entry: ManifestEntry | None,
        existing_output_size: int | None,
        context_changed: bool,
        options: PipelineOptions,
    ) -> _CardOutcome:
        """Evaluates delta rules and renders a single card when needed.

        Args:
            item: Discovered card item.
            frame_cache: Shared FrameCache instance.
            existing_entry: Previous ManifestEntry for this stem, if any.
            existing_output_size: Existing output file size in bytes, if present.
            context_changed: Whether frame hash or render parameters changed.
            options: Active PipelineOptions.

        Returns:
            _CardOutcome describing skip, render, or failure.
        """
        output_path = self.config.output_dir / f"{item.stem}{OUTPUT_EXTENSION}"
        output_valid = (
            existing_output_size is not None
            and existing_output_size >= self.config.min_valid_output_bytes
        )
        entry_matches = (
            existing_entry is not None
            and existing_entry.source_mode == item.source_mode
            and existing_entry.source_id == item.source_id
        )
        can_consider_skip = (
            not options.force
            and not context_changed
            and output_valid
            and entry_matches
        )

        try:
            if item.source_mode == SOURCE_LACKEY:
                return self._handle_lackey_item(
                    item, frame_cache, output_path, existing_entry, can_consider_skip, options
                )
            return self._handle_json_item(
                item, frame_cache, output_path, existing_entry, can_consider_skip, options
            )
        except Exception as exc:
            return _CardOutcome(stem=item.stem, status="failed", error=str(exc))

    def _handle_lackey_item(
        self,
        item: CardSourceItem,
        frame_cache: FrameCache,
        output_path: Path,
        existing_entry: ManifestEntry | None,
        can_consider_skip: bool,
        options: PipelineOptions,
    ) -> _CardOutcome:
        """Handles delta verification and rendering for a local LackeyCCG image."""
        assert item.local_path is not None
        if can_consider_skip and existing_entry is not None:
            metadata_matches = (
                existing_entry.input_size == item.input_size
                and existing_entry.input_mtime_ns == item.input_mtime_ns
            )
            if metadata_matches and not options.verify_hashes:
                return _CardOutcome(stem=item.stem, status="skipped")

            current_sha256 = sha256_file(item.local_path)
            if existing_entry.input_sha256 == current_sha256:
                refreshed = ManifestEntry(
                    source_mode=item.source_mode,
                    source_id=item.source_id,
                    input_size=item.input_size,
                    input_mtime_ns=item.input_mtime_ns,
                    input_sha256=current_sha256,
                    output_size=existing_entry.output_size,
                )
                return _CardOutcome(stem=item.stem, status="skipped", entry=refreshed)
        else:
            current_sha256 = sha256_file(item.local_path)

        output_size = polish_card_image(item.local_path, frame_cache, output_path, self.config)
        logger.debug("Polished local card '%s' -> %s (%d bytes)", item.stem, output_path.name, output_size)
        new_entry = ManifestEntry(
            source_mode=item.source_mode,
            source_id=item.source_id,
            input_size=item.input_size,
            input_mtime_ns=item.input_mtime_ns,
            input_sha256=current_sha256,
            output_size=output_size,
        )
        return _CardOutcome(stem=item.stem, status="processed", entry=new_entry)

    def _handle_json_item(
        self,
        item: CardSourceItem,
        frame_cache: FrameCache,
        output_path: Path,
        existing_entry: ManifestEntry | None,
        can_consider_skip: bool,
        options: PipelineOptions,
    ) -> _CardOutcome:
        """Handles delta verification, blob download/caching, and rendering for a JSON card."""
        assert item.remote_url is not None
        raw_path = self.config.raw_image_cache_dir / f"{item.stem}{RAW_CACHE_EXTENSION}"

        if can_consider_skip and not options.check_remote:
            return _CardOutcome(stem=item.stem, status="skipped")

        downloaded = False
        etag = existing_entry.etag if existing_entry else None
        last_modified = existing_entry.last_modified if existing_entry else None
        input_sha256 = existing_entry.input_sha256 if existing_entry else ""

        if can_consider_skip and options.check_remote:
            dl_result = self.http_client.download_image(
                item.remote_url, raw_path, etag=etag, last_modified=last_modified
            )
            if dl_result.not_modified:
                return _CardOutcome(stem=item.stem, status="skipped")
            downloaded = dl_result.downloaded
            etag = dl_result.etag
            last_modified = dl_result.last_modified
            input_sha256 = dl_result.sha256
        elif raw_path.is_file() and not options.refresh_raw and not options.check_remote:
            input_sha256 = sha256_file(raw_path)
        else:
            dl_result = self.http_client.download_image(
                item.remote_url,
                raw_path,
                etag=etag if (raw_path.is_file() and not options.refresh_raw) else None,
                last_modified=last_modified if (raw_path.is_file() and not options.refresh_raw) else None,
            )
            downloaded = dl_result.downloaded
            etag = dl_result.etag
            last_modified = dl_result.last_modified
            input_sha256 = dl_result.sha256 or sha256_file(raw_path)

        output_size = polish_card_image(raw_path, frame_cache, output_path, self.config)
        logger.debug("Polished JSON card '%s' -> %s (%d bytes)", item.stem, output_path.name, output_size)
        new_entry = ManifestEntry(
            source_mode=item.source_mode,
            source_id=item.source_id,
            input_size=raw_path.stat().st_size,
            input_sha256=input_sha256,
            etag=etag,
            last_modified=last_modified,
            output_size=output_size,
        )
        return _CardOutcome(
            stem=item.stem, status="processed", downloaded=downloaded, entry=new_entry
        )

    def _prune_orphans(self, active_stems: set[str], manifest: PolishManifest) -> int:
        """Removes output JPEGs and manifest entries that are no longer in active_stems.

        Args:
            active_stems: Set of stems discovered in the current run.
            manifest: Manifest instance to clean up in-place.

        Returns:
            Number of orphaned output files deleted.
        """
        pruned_count = 0
        with os.scandir(self.config.output_dir) as entries:
            for entry in entries:
                if not entry.is_file() or not entry.name.lower().endswith(OUTPUT_EXTENSION):
                    continue
                stem = Path(entry.name).stem
                if stem not in active_stems:
                    Path(entry.path).unlink(missing_ok=True)
                    manifest.entries.pop(stem, None)
                    pruned_count += 1

        for stale_stem in [s for s in manifest.entries if s not in active_stems]:
            manifest.entries.pop(stale_stem, None)

        if pruned_count:
            logger.info("Pruned %d orphaned output files from %s.", pruned_count, self.config.output_dir)
        return pruned_count

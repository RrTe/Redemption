"""Integration tests for dual-source discovery and incremental delta sync."""

from __future__ import annotations

import io
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any

from PIL import Image

from src.config import PolishConfig
from src.manifest import sha256_bytes
from src.pipeline import CardPolishPipeline, PipelineOptions
from src.sources import DownloadResult, HttpClient, _atomic_write_bytes


def _jpeg_bytes(color: tuple[int, int, int], size: tuple[int, int] = (100, 140)) -> bytes:
    """Generates in-memory JPEG bytes for test card images."""
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="JPEG", quality=90)
    return buf.getvalue()


def _create_frame(path: Path, color: tuple[int, int, int, int]) -> None:
    """Creates a simple border PNG with a transparent center window."""
    path.parent.mkdir(parents=True, exist_ok=True)
    frame = Image.new("RGBA", (120, 160), color)
    for x in range(10, 110):
        for y in range(10, 150):
            frame.putpixel((x, y), (0, 0, 0, 0))
    frame.save(path, format="PNG")


class _FakeHttpClient(HttpClient):
    """In-memory HttpClient stub tracking requests for JSON mode tests."""

    def __init__(
        self,
        cards_data: list[dict[str, Any]],
        blobs: dict[str, bytes],
        etags: dict[str, str] | None = None,
    ) -> None:
        super().__init__(timeout_seconds=5, retries=0)
        self.cards_data = cards_data
        self.blobs = blobs
        self.etags = etags or {}
        self.requested_urls: list[str] = []

    def fetch_carddata_json(
        self,
        url: str,
        cache_path: Path,
        offline: bool = False,
        local_override: Path | None = None,
    ) -> list[dict[str, Any]]:
        return list(self.cards_data)

    def download_image(
        self,
        url: str,
        dest_path: Path,
        etag: str | None = None,
        last_modified: str | None = None,
    ) -> DownloadResult:
        self.requested_urls.append(url)
        if url not in self.blobs:
            raise RuntimeError(f"404 Not Found for {url}")

        current_etag = self.etags.get(url, '"v1"')
        if dest_path.is_file() and etag is not None and etag == current_etag:
            return DownloadResult(
                path=dest_path,
                downloaded=False,
                not_modified=True,
                etag=current_etag,
                last_modified=None,
                sha256="",
            )

        payload = self.blobs[url]
        _atomic_write_bytes(dest_path, payload)
        return DownloadResult(
            path=dest_path,
            downloaded=True,
            not_modified=False,
            etag=current_etag,
            last_modified=None,
            sha256=sha256_bytes(payload),
        )


def _make_config(root: Path, source_mode: str) -> PolishConfig:
    """Builds a self-contained PolishConfig inside a temporary workspace."""
    frame_path = root / "border" / "Golden_Border.png"
    return PolishConfig(
        source_mode=source_mode,
        lackey_input_dir=root / "lackey_in",
        carddata_json_url="https://example.invalid/cardData.json",
        carddata_json_cache=root / "cache" / "cardData.json",
        blob_image_base_url="https://example.invalid/card-images",
        raw_image_cache_dir=root / "cache" / "raw_cards",
        output_dir=root / "cards_polished",
        frame_path=frame_path,
        manifest_path=root / "cache" / "polish_manifest.json",
        border_px=10,
        jpeg_quality=85,
        jpeg_subsampling=0,
        jpeg_optimize=True,
        background_rgb=(0, 0, 0),
        min_valid_output_bytes=100,
        http_timeout_seconds=5,
        http_retries=0,
        default_workers=2,
    )


class PipelineTests(unittest.TestCase):
    """Tests delta synchronization, pruning, frame invalidation, and error isolation."""

    def test_lackey_delta_sync_frame_invalidation_and_prune(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = _make_config(root, "lackey")
            _create_frame(config.frame_path, (220, 180, 60, 255))
            config.lackey_input_dir.mkdir(parents=True)

            card_a = config.lackey_input_dir / "CardA.png"
            card_b = config.lackey_input_dir / "CardB.jpg"
            Image.new("RGB", (100, 140), (10, 20, 30)).save(card_a)
            Image.new("RGB", (100, 140), (40, 50, 60)).save(card_b)

            pipeline = CardPolishPipeline(config)
            first = pipeline.run()
            self.assertEqual((first.processed, first.skipped, first.failed), (2, 0, 0))

            # Second run must skip both unchanged files.
            second = pipeline.run()
            self.assertEqual((second.processed, second.skipped, second.failed), (0, 2, 0))

            # Changing content of CardA triggers re-render of only CardA.
            Image.new("RGB", (100, 140), (120, 130, 140)).save(card_a)
            os.utime(card_a, ns=(card_a.stat().st_atime_ns, card_a.stat().st_mtime_ns + 1_000_000))
            third = pipeline.run()
            self.assertEqual((third.processed, third.skipped, third.failed), (1, 1, 0))

            # Touching mtime without changing bytes + verify_hashes skips re-render.
            os.utime(card_b, ns=(card_b.stat().st_atime_ns, card_b.stat().st_mtime_ns + 2_000_000))
            fourth = pipeline.run(PipelineOptions(verify_hashes=True))
            self.assertEqual((fourth.processed, fourth.skipped, fourth.failed), (0, 2, 0))

            # Changing the border image forces rebuild of all cards.
            _create_frame(config.frame_path, (255, 255, 100, 255))
            fifth = pipeline.run()
            self.assertEqual((fifth.processed, fifth.skipped, fifth.failed), (2, 0, 0))

            # Removing CardB and running with --prune deletes CardB.jpg.
            card_b.unlink()
            sixth = pipeline.run(PipelineOptions(prune=True))
            self.assertEqual((sixth.processed, sixth.skipped, sixth.pruned), (0, 1, 1))
            self.assertFalse((config.output_dir / "CardB.jpg").exists())

    def test_json_mode_dedup_zero_http_skip_and_raw_cache_reuse(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = _make_config(root, "json")
            _create_frame(config.frame_path, (220, 180, 60, 255))

            cards = [
                {"imgFile": "001-Adam", "name": "Adam", "set": "GoC"},
                {"imgFile": "001-Adam", "name": "Adam", "set": "GoC"},
                {"imgFile": "", "name": "Missing Img", "set": "Promo"},
            ]
            url_adam = "https://example.invalid/card-images/001-Adam.jpg"
            url_missing = "https://example.invalid/card-images/Missing_Img(Promo).jpg"
            fake_http = _FakeHttpClient(
                cards_data=cards,
                blobs={
                    url_adam: _jpeg_bytes((20, 40, 80)),
                    url_missing: _jpeg_bytes((80, 40, 20)),
                },
            )
            pipeline = CardPolishPipeline(config, http_client=fake_http)

            first = pipeline.run()
            self.assertEqual(first.duplicates_skipped, 1)
            self.assertEqual((first.processed, first.downloaded, first.skipped, first.failed), (2, 2, 0, 0))

            # Second run must skip with zero HTTP image requests.
            fake_http.requested_urls.clear()
            second = pipeline.run()
            self.assertEqual((second.processed, second.downloaded, second.skipped), (0, 0, 2))
            self.assertEqual(fake_http.requested_urls, [])

            # Frame update reuses cached raw cards without re-downloading.
            _create_frame(config.frame_path, (255, 220, 90, 255))
            third = pipeline.run()
            self.assertEqual((third.processed, third.downloaded, third.skipped), (2, 0, 0))

            # --check-remote uses conditional ETag: 304 skips, new ETag triggers download.
            fake_http.etags[url_adam] = '"v2"'
            fake_http.blobs[url_adam] = _jpeg_bytes((200, 10, 10))
            fourth = pipeline.run(PipelineOptions(check_remote=True))
            self.assertEqual((fourth.processed, fourth.downloaded, fourth.skipped), (1, 1, 1))

    def test_error_isolation_for_corrupt_or_missing_card(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = _make_config(root, "json")
            _create_frame(config.frame_path, (220, 180, 60, 255))

            cards = [
                {"imgFile": "GoodCard", "name": "Good", "set": "T"},
                {"imgFile": "BrokenCard", "name": "Broken", "set": "T"},
            ]
            fake_http = _FakeHttpClient(
                cards_data=cards,
                blobs={"https://example.invalid/card-images/GoodCard.jpg": _jpeg_bytes((50, 60, 70))},
            )
            summary = CardPolishPipeline(config, http_client=fake_http).run()
            self.assertEqual((summary.processed, summary.failed), (1, 1))
            self.assertTrue((config.output_dir / "GoodCard.jpg").is_file())


if __name__ == "__main__":
    unittest.main()

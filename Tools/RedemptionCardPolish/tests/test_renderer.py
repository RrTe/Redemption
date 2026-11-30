"""Unit tests for FrameCache and card image rendering."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from PIL import Image

from src.config import PolishConfig
from src.renderer import FrameCache, polish_card_image


def _make_config(root: Path, frame_path: Path) -> PolishConfig:
    """Creates a minimal PolishConfig pointing inside a temporary directory."""
    return PolishConfig(
        source_mode="lackey",
        lackey_input_dir=root / "in",
        carddata_json_url="https://example.invalid/cardData.json",
        carddata_json_cache=root / "cache" / "cardData.json",
        blob_image_base_url="https://example.invalid/card-images",
        raw_image_cache_dir=root / "cache" / "raw",
        output_dir=root / "out",
        frame_path=frame_path,
        manifest_path=root / "cache" / "manifest.json",
        border_px=10,
        jpeg_quality=85,
        jpeg_subsampling=0,
        jpeg_optimize=True,
        background_rgb=(0, 0, 0),
        min_valid_output_bytes=100,
        http_timeout_seconds=10,
        http_retries=1,
        default_workers=1,
    )


class RendererTests(unittest.TestCase):
    """Tests FrameCache reuse and atomic RGB JPEG output generation."""

    def test_frame_cache_reuses_same_dimension_object(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            frame_path = root / "frame.png"
            Image.new("RGBA", (60, 80), (212, 175, 55, 128)).save(frame_path)

            cache = FrameCache(frame_path)
            first = cache.get_frame(120, 160)
            second = cache.get_frame(120, 160)
            self.assertIs(first, second)
            self.assertEqual(first.size, (120, 160))

    def test_polish_card_image_resizes_frame_and_writes_rgb_jpeg(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            frame_path = root / "frame.png"
            card_path = root / "card.png"
            out_path = root / "out" / "card.jpg"

            frame = Image.new("RGBA", (40, 50), (0, 0, 0, 0))
            for x in range(40):
                frame.putpixel((x, 0), (255, 215, 0, 255))
            frame.save(frame_path)

            Image.new("RGBA", (100, 140), (30, 80, 160, 255)).save(card_path)

            config = _make_config(root, frame_path)
            cache = FrameCache(frame_path)
            written_bytes = polish_card_image(card_path, cache, out_path, config)

            self.assertGreater(written_bytes, 0)
            self.assertTrue(out_path.is_file())
            self.assertFalse(out_path.with_name("card.jpg.tmp").exists())

            with Image.open(out_path) as result:
                self.assertEqual(result.format, "JPEG")
                self.assertEqual(result.mode, "RGB")
                self.assertEqual(result.size, (120, 160))


if __name__ == "__main__":
    unittest.main()

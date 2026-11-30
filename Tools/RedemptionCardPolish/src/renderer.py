"""Image compositing, thread-safe frame caching, and atomic JPEG export."""

from __future__ import annotations

import os
import threading
from pathlib import Path

from PIL import Image, ImageOps

from src.config import PolishConfig, TEMP_FILE_SUFFIX
from src.manifest import sha256_file


class FrameCache:
    """Loads the border overlay once and caches LANCZOS-resized variants by dimension."""

    def __init__(self, frame_path: Path) -> None:
        """Initializes the frame cache from a PNG border file.

        Args:
            frame_path: Path to the border overlay image.

        Raises:
            FileNotFoundError: If frame_path does not exist.
        """
        if not frame_path.is_file():
            raise FileNotFoundError(f"Frame image not found: {frame_path}")

        self.frame_path = frame_path
        self.frame_sha256 = sha256_file(frame_path)
        with Image.open(frame_path) as img:
            self._base_frame = img.convert("RGBA")
        self._cache: dict[tuple[int, int], Image.Image] = {
            self._base_frame.size: self._base_frame
        }
        self._lock = threading.Lock()

    def get_frame(self, width: int, height: int) -> Image.Image:
        """Returns a cached RGBA border image matching the requested dimensions.

        Args:
            width: Target composite width in pixels.
            height: Target composite height in pixels.

        Returns:
            RGBA Image sized to (width, height).
        """
        target_size = (width, height)
        with self._lock:
            cached = self._cache.get(target_size)
            if cached is not None:
                return cached
            resized = self._base_frame.resize(target_size, Image.Resampling.LANCZOS)
            self._cache[target_size] = resized
            return resized


def polish_card_image(
    source_path: Path,
    frame_cache: FrameCache,
    output_path: Path,
    config: PolishConfig,
) -> int:
    """Applies the golden border overlay to a card image and saves it atomically as JPEG.

    Uses an opaque background canvas before JPEG RGB conversion to prevent
    semi-transparent border or rounded-corner color fringing.

    Args:
        source_path: Path to the input card image.
        frame_cache: Shared FrameCache holding the border overlay.
        output_path: Destination path for the polished JPEG output.
        config: Active PolishConfig settings.

    Returns:
        File size in bytes of the written JPEG output.
    """
    with Image.open(source_path) as raw_img:
        normalized = ImageOps.exif_transpose(raw_img)
        card = normalized.convert("RGBA")

    card_w, card_h = card.size
    expected_w = card_w + config.border_px * 2
    expected_h = card_h + config.border_px * 2
    frame = frame_cache.get_frame(expected_w, expected_h)

    # Composite onto an opaque background first so alpha edges flatten predictably for JPEG.
    canvas = Image.new("RGBA", frame.size, (*config.background_rgb, 255))
    offset_x = (frame.width - card_w) // 2
    offset_y = (frame.height - card_h) // 2
    canvas.paste(card, (offset_x, offset_y), card)

    combined = Image.alpha_composite(canvas, frame).convert("RGB")

    output_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = output_path.with_name(f"{output_path.name}{TEMP_FILE_SUFFIX}")
    try:
        combined.save(
            tmp_path,
            format="JPEG",
            quality=config.jpeg_quality,
            optimize=config.jpeg_optimize,
            subsampling=config.jpeg_subsampling,
        )
        os.replace(tmp_path, output_path)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise

    return output_path.stat().st_size

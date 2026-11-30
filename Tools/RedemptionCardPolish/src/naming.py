"""Card image filename normalization and Vercel Blob URL construction."""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import quote

from src.config import OUTPUT_EXTENSION

# Characters preserved unencoded in blob filenames; verified against Vercel Blob URLs.
URL_SAFE_FILENAME_CHARS = "-_.~()'!"


def catalog_img_file_slug(name: str, set_code: str) -> str:
    """Generates a clean fallback image stem from card name and set code.

    Mirrors the upstream Land of Redemption TypeScript slug generator so missing
    ``imgFile`` fields resolve to the same canonical filename.

    Args:
        name: Card display name.
        set_code: Card set abbreviation.

    Returns:
        Sanitized image filename stem without extension.
    """
    base = (name or "").replace(",", "")
    base = re.sub(r'[\t\r\n/\\:*?"<>|]+', " ", base).strip()
    base = re.sub(r"\s+", "_", base)
    base = re.sub(r"^_+|_+$", "", base)
    return f"{base or 'card'}({set_code})"


def sanitize_img_file(filename: str) -> str:
    """Removes slashes and trailing image file extensions from an image name.

    Args:
        filename: Raw ``imgFile`` string from cardData.json.

    Returns:
        Cleaned image stem without slashes or image extensions.
    """
    if not filename:
        return ""
    cleaned = filename.replace("/", "").strip()
    cleaned = re.sub(r"\.(?:jpe?g|png)$", "", cleaned, flags=re.IGNORECASE)
    return cleaned


def resolve_card_image_stem(card: dict[str, Any]) -> str:
    """Determines the canonical image stem for a card record from cardData.json.

    Args:
        card: Raw card dictionary from upstream cardData.json.

    Returns:
        Sanitized image stem suitable for both blob URLs and local filenames.
    """
    raw_img_file = str(card.get("imgFile") or "").strip()
    cleaned = sanitize_img_file(raw_img_file)
    if cleaned:
        return cleaned

    name = str(card.get("name") or "")
    set_code = str(card.get("set") or "")
    return catalog_img_file_slug(name, set_code)


def build_blob_image_url(base_url: str, stem: str) -> str:
    """Builds the full Vercel Blob download URL for a card image stem.

    Args:
        base_url: Base blob storage URL without trailing slash.
        stem: Sanitized card image stem without extension.

    Returns:
        Full HTTPS URL pointing to the source ``.jpg`` image.
    """
    encoded_file = quote(f"{stem}{OUTPUT_EXTENSION}", safe=URL_SAFE_FILENAME_CHARS)
    return f"{base_url.rstrip('/')}/{encoded_file}"

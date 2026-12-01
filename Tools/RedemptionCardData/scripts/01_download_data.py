"""Stage 01: Downloads raw card data from the configured JSON or legacy TSV source."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import requests

# Add project root to sys.path
sys.path.append(str(Path(__file__).resolve().parent.parent))

from scripts.utils.source_config import (
    BASE_DIR,
    SOURCE_JSON,
    VALID_SOURCES,
    load_config,
    resolve_carddata_source,
)

_config = load_config()


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    """Parses command-line arguments for Stage 01 download execution.

    Args:
        argv: Optional argument list; defaults to sys.argv[1:] when None.

    Returns:
        Parsed argparse Namespace containing the optional source override.
    """
    parser = argparse.ArgumentParser(
        description="Download raw card data from JSON (default) or legacy carddata.txt."
    )
    parser.add_argument(
        "--source",
        choices=VALID_SOURCES,
        default=None,
        help="Override carddata source format ('json' or 'txt').",
    )
    return parser.parse_args(argv)


def download_carddata(source: str | None = None) -> Path:
    """Downloads the raw card data file for the resolved source format.

    Args:
        source: Optional CLI source override ('json' or 'txt').

    Returns:
        Path to the saved raw card data file.
    """
    try:
        active_source = resolve_carddata_source(_config, cli_source=source)
    except ValueError as exc:
        print(f"Configuration error: {exc}")
        sys.exit(1)

    if active_source == SOURCE_JSON:
        raw_url = _config["carddata_json_url"]
        output_file = BASE_DIR / _config["carddata_raw_json"]
    else:
        raw_url = _config["carddata_url"]
        output_file = BASE_DIR / _config["carddata_txt"]

    print(f"Downloading card data ({active_source}) from {raw_url}...")

    try:
        output_file.parent.mkdir(parents=True, exist_ok=True)
        response = requests.get(raw_url, timeout=30)
        response.raise_for_status()

        content = response.text
        if active_source == SOURCE_JSON:
            parsed = json.loads(content)
            if not isinstance(parsed, list):
                raise ValueError("Expected top-level JSON array in downloaded cardData.json.")

        with output_file.open("w", encoding="utf-8") as f:
            f.write(content)

        print(f"Successfully downloaded and saved to {output_file}")
        print(f"Size: {len(content)} characters")
        return output_file
    except (requests.exceptions.RequestException, ValueError, OSError) as exc:
        print(f"Error downloading card data ({active_source}): {exc}")
        sys.exit(1)


if __name__ == "__main__":
    args = parse_args()
    download_carddata(source=args.source)

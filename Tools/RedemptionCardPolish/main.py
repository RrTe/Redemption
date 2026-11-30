"""CLI entrypoint for RedemptionCardPolish."""

from __future__ import annotations

import argparse
import logging
import sys
from pathlib import Path
from typing import Any

from src.config import VALID_SOURCES, load_config
from src.pipeline import CardPolishPipeline, PipelineOptions


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    """Parses command-line arguments for RedemptionCardPolish.

    Args:
        argv: Optional list of CLI arguments; defaults to sys.argv[1:] when None.

    Returns:
        Parsed argparse.Namespace instance.
    """
    parser = argparse.ArgumentParser(
        description="Apply the golden border overlay to Redemption card images with delta sync."
    )
    parser.add_argument(
        "--config",
        type=Path,
        default=None,
        help="Path to config.json (defaults to config.json next to main.py).",
    )
    parser.add_argument(
        "--source",
        choices=VALID_SOURCES,
        default=None,
        help="Override source mode ('json' for cardData.json + Blob, 'lackey' for local files).",
    )
    parser.add_argument(
        "--input",
        dest="lackey_input_dir",
        type=str,
        default=None,
        help="Override local LackeyCCG input image directory.",
    )
    parser.add_argument(
        "--output",
        dest="output_dir",
        type=str,
        default=None,
        help="Override output directory for polished JPEG cards.",
    )
    parser.add_argument(
        "--frame",
        dest="frame_path",
        type=str,
        default=None,
        help="Override path to the PNG border overlay image.",
    )
    parser.add_argument(
        "--carddata-url",
        dest="carddata_json_url",
        type=str,
        default=None,
        help="Override remote cardData.json URL.",
    )
    parser.add_argument(
        "--carddata-file",
        type=Path,
        default=None,
        help="Read cardData.json from a local file instead of downloading it.",
    )
    parser.add_argument(
        "--blob-base-url",
        dest="blob_image_base_url",
        type=str,
        default=None,
        help="Override base URL for Vercel Blob card images.",
    )
    parser.add_argument(
        "--offline",
        action="store_true",
        help="In 'json' mode, read cardData.json from local cache without network requests.",
    )
    parser.add_argument(
        "--check-remote",
        action="store_true",
        help="In 'json' mode, verify cached cards via conditional HTTP requests.",
    )
    parser.add_argument(
        "--refresh-raw",
        action="store_true",
        help="Re-download raw blob images instead of reusing cache/raw_cards.",
    )
    parser.add_argument(
        "--verify-hashes",
        action="store_true",
        help="In 'lackey' mode, verify SHA-256 hashes even when mtime and size match.",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Force re-rendering of all discovered cards.",
    )
    parser.add_argument(
        "--prune",
        action="store_true",
        help="Delete orphaned output JPEGs absent from the active card source.",
    )
    parser.add_argument(
        "--workers",
        dest="default_workers",
        type=int,
        default=None,
        help="Number of worker threads (0 = automatic).",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Process at most N discovered cards (useful for smoke tests).",
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Enable debug logging for individual cards and HTTP cache hits.",
    )
    return parser.parse_args(argv)


def _configure_logging(verbose: bool) -> None:
    """Configures root console logging format and level.

    Args:
        verbose: When True, sets log level to DEBUG; otherwise INFO.

    Returns:
        None.
    """
    logging.basicConfig(
        level=logging.DEBUG if verbose else logging.INFO,
        format="%(asctime)s [%(levelname)s] %(message)s",
        datefmt="%H:%M:%S",
    )


def main(argv: list[str] | None = None) -> int:
    """Runs the RedemptionCardPolish CLI workflow.

    Args:
        argv: Optional list of CLI arguments.

    Returns:
        Process exit code (0 = success, 1 = fatal error, 2 = partial card failures).
    """
    args = parse_args(argv)
    _configure_logging(args.verbose)

    overrides: dict[str, Any] = {
        "source_mode": args.source,
        "lackey_input_dir": args.lackey_input_dir,
        "output_dir": args.output_dir,
        "frame_path": args.frame_path,
        "carddata_json_url": args.carddata_json_url,
        "blob_image_base_url": args.blob_image_base_url,
        "default_workers": args.default_workers,
    }

    try:
        config = load_config(config_path=args.config, cli_overrides=overrides)
        options = PipelineOptions(
            offline=args.offline,
            carddata_file=args.carddata_file,
            check_remote=args.check_remote,
            refresh_raw=args.refresh_raw,
            verify_hashes=args.verify_hashes,
            force=args.force,
            prune=args.prune,
            limit=args.limit,
        )
        summary = CardPolishPipeline(config).run(options)
    except Exception as exc:
        logging.getLogger(__name__).error("Fatal error: %s", exc)
        return 1

    return 2 if summary.failed > 0 else 0


if __name__ == "__main__":
    sys.exit(main())

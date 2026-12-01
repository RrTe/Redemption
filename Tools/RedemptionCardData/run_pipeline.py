"""Master runner for Stages 01-06 of the Redemption Card Pipeline."""

from __future__ import annotations

import argparse
import subprocess
import sys

from scripts.utils.source_config import VALID_SOURCES

_SOURCE_AWARE_SCRIPTS = {
    "scripts/01_download_data.py",
    "scripts/02_process_csv.py",
}


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    """Parses command-line arguments for the ORDIR pipeline runner.

    Args:
        argv: Optional argument list; defaults to sys.argv[1:] when None.

    Returns:
        Parsed argparse Namespace containing the optional source override.
    """
    parser = argparse.ArgumentParser(
        description="Run Stages 01-06 of the Redemption Card Pipeline."
    )
    parser.add_argument(
        "--source",
        choices=VALID_SOURCES,
        default=None,
        help="Override carddata source format ('json' or 'txt') for Stages 01 and 02.",
    )
    return parser.parse_args(argv)


def run_script(script_path: str, extra_args: list[str] | None = None) -> None:
    """Executes a single pipeline stage script via the active Python interpreter.

    Args:
        script_path: Relative path to the stage script.
        extra_args: Optional CLI arguments forwarded to the stage script.

    Returns:
        None.
    """
    cmd = [sys.executable, script_path, *(extra_args or [])]
    print(f"\n>>> Running {' '.join(cmd[1:])}...")
    subprocess.run(cmd, check=True)


if __name__ == "__main__":
    args = parse_args()
    scripts = [
        "scripts/01_download_data.py",
        "scripts/02_process_csv.py",
        "scripts/03_extend_cards.py",
        "scripts/04_extract_ordir.py",
        "scripts/05_map_ordir.py",
        "scripts/06_verify.py",
    ]

    print("Starting Redemption Card Pipeline (ORDIR Phase)...")
    try:
        for script in scripts:
            script_args = (
                ["--source", args.source]
                if args.source and script in _SOURCE_AWARE_SCRIPTS
                else None
            )
            run_script(script, script_args)
        print("\nPipeline finished successfully!")
    except subprocess.CalledProcessError as e:
        print(f"\nPipeline failed at {e.cmd}")
        sys.exit(1)

"""Shared configuration and source-selection helpers for card data ingestion."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent.parent.parent
DEFAULT_CONFIG_PATH = BASE_DIR / "config.json"
DEFAULT_ENV_PATH = BASE_DIR / ".env"

SOURCE_JSON = "json"
SOURCE_TXT = "txt"
VALID_SOURCES = (SOURCE_JSON, SOURCE_TXT)
ENV_SOURCE_KEY = "CARDDATA_SOURCE"


def load_dotenv_if_present(env_path: Path = DEFAULT_ENV_PATH) -> None:
    """Loads key-value pairs from a local .env file without overriding os.environ.

    Args:
        env_path: Path to the .env file to parse if it exists.

    Returns:
        None.
    """
    if not env_path.exists():
        return

    with env_path.open("r", encoding="utf-8") as f:
        for raw_line in f:
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                val = val[1:-1]
            if key:
                os.environ.setdefault(key, val)


def load_config(config_path: Path | None = None) -> dict[str, Any]:
    """Loads the pipeline configuration JSON file.

    Args:
        config_path: Optional override path for config.json.

    Returns:
        Parsed configuration dictionary.
    """
    target = config_path or DEFAULT_CONFIG_PATH
    with target.open("r", encoding="utf-8") as f:
        return json.load(f)


def resolve_carddata_source(
    config: dict[str, Any],
    cli_source: str | None = None,
    env_path: Path | None = None,
) -> str:
    """Resolves the active card data source format using CLI > env > config precedence.

    Args:
        config: Pipeline configuration dictionary loaded from config.json.
        cli_source: Optional source value supplied via CLI arguments.
        env_path: Optional path to a .env file for environment fallback.

    Returns:
        Normalized source identifier ('json' or 'txt').

    Raises:
        ValueError: If the resolved source is not one of VALID_SOURCES.
    """
    load_dotenv_if_present(env_path or DEFAULT_ENV_PATH)

    raw_source = (
        cli_source
        if cli_source is not None and str(cli_source).strip()
        else os.environ.get(ENV_SOURCE_KEY) or config.get("carddata_source", SOURCE_JSON)
    )
    normalized = str(raw_source).strip().lower()
    if normalized not in VALID_SOURCES:
        raise ValueError(
            f"Invalid carddata source '{raw_source}'. Expected one of: {', '.join(VALID_SOURCES)}."
        )
    return normalized

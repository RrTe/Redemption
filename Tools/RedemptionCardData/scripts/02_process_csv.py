"""Stage 02: Normalizes raw card data (JSON or legacy TSV) into data/carddata.json."""

from __future__ import annotations

import argparse
import csv
import json
import re
import sys
from pathlib import Path
from typing import Any

# Add project root to sys.path
sys.path.append(str(Path(__file__).resolve().parent.parent))

from mappings.pipeline_constants import (
    BASE_ALIGNMENT_MAP,
    DA_TYPES,
    GOSPEL_BOOKS,
    NT_BOOKS,
    OT_BOOKS,
)
from scripts.utils.source_config import (
    BASE_DIR,
    SOURCE_JSON,
    VALID_SOURCES,
    load_config,
    resolve_carddata_source,
)

_config = load_config()
OUTPUT_FILE = BASE_DIR / _config["carddata_json"]

# Maps camelCase keys from upstream cardData.json to the canonical raw row schema.
JSON_TO_CANONICAL_FIELD_MAP: dict[str, str] = {
    "name": "Name",
    "set": "Set",
    "imgFile": "ImageFile",
    "officialSet": "OfficialSet",
    "type": "Type",
    "brigade": "Brigade",
    "strength": "Strength",
    "toughness": "Toughness",
    "class": "Class",
    "identifier": "Identifier",
    "specialAbility": "SpecialAbility",
    "rarity": "Rarity",
    "reference": "Reference",
    "sound": "Sound",
    "alignment": "Alignment",
    "legality": "Legality",
}


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    """Parses command-line arguments for Stage 02 processing.

    Args:
        argv: Optional argument list; defaults to sys.argv[1:] when None.

    Returns:
        Parsed argparse Namespace containing the optional source override.
    """
    parser = argparse.ArgumentParser(
        description="Normalize raw card data from JSON (default) or legacy carddata.txt."
    )
    parser.add_argument(
        "--source",
        choices=VALID_SOURCES,
        default=None,
        help="Override carddata source format ('json' or 'txt').",
    )
    return parser.parse_args(argv)


def clean_text(text: str) -> str:
    """Replaces smart quotes and trims surrounding whitespace.

    Args:
        text: Raw input string from card data.

    Returns:
        Cleaned string with normalized ASCII quotes.
    """
    if not text:
        return ""
    text = text.replace("’", "'")
    text = text.replace("“", '"')
    text = text.replace("”", '"')
    return text.strip()


def catalog_img_file_slug(name: str, set_code: str) -> str:
    """Generates a filesystem-safe fallback image slug from card name and set code.

    Args:
        name: Card name string.
        set_code: Card set code string.

    Returns:
        Fallback image filename slug without extension.
    """
    base = (name or "").replace(",", "")
    base = re.sub(r'[\t\r\n/\\:*?"<>|]+', " ", base).strip()
    base = re.sub(r"\s+", "_", base)
    base = re.sub(r"^_+|_+$", "", base)
    return f"{base or 'card'}({set_code})"


def clean_image_name(image_name: str) -> str:
    """Sanitizes image names by stripping slashes and common image extensions.

    Args:
        image_name: Raw image filename or stem.

    Returns:
        Cleaned image stem without slashes or file extensions.
    """
    if not image_name:
        return ""
    cleaned = image_name.replace("/", "")
    for suffix in (".jpg", ".jpeg", ".png", ".gif"):
        if cleaned.lower().endswith(suffix):
            return cleaned[: -len(suffix)]
    return cleaned


def determine_testament(reference: str) -> str:
    """Determines the testament based on the Bible reference book.

    Args:
        reference: Card Bible reference string.

    Returns:
        'OT', 'NT', or 'UNKNOWN'.
    """
    if not reference:
        return "UNKNOWN"

    ref_lower = reference.lower()
    for book in OT_BOOKS:
        if book.lower() in ref_lower:
            return "OT"
    for book in NT_BOOKS:
        if book.lower() in ref_lower:
            return "NT"

    return "UNKNOWN"


def determine_alignment(card_type: str, original_alignment: str) -> str:
    """Determines the normalized alignment based on card type and raw alignment.

    Args:
        card_type: The raw or cleaned card type string (e.g. 'Dominant', 'Hero/EE').
        original_alignment: The raw alignment string from source data.

    Returns:
        The normalized alignment string (e.g. 'Good', 'Evil', 'Good/Evil', 'Neutral').
    """
    card_type = (card_type or "").strip()
    norm_orig_alignment = (original_alignment or "").strip()

    types = [t.strip() for t in card_type.split("/") if t.strip()]

    if any(da in card_type for da in DA_TYPES) or "DA-Dominant" in card_type:
        return "Good/Evil"

    alignments: list[str] = []

    for t in types:
        base = BASE_ALIGNMENT_MAP.get(t)
        if base:
            alignments.append(base)
        elif t == "Dominant":
            # Dominants without strictly Good or Evil source alignment are Dual (Good/Evil).
            if norm_orig_alignment in ["Good", "Evil"]:
                alignments.append(norm_orig_alignment)
            else:
                alignments.append("Good/Evil")
        elif t == "Fortress":
            if norm_orig_alignment:
                alignments.append(norm_orig_alignment)
        elif "City" in t:
            alignments.append("Neutral")

    if "Site" in types and "Hero" in types:
        return "Neutral/Good"

    if not alignments and norm_orig_alignment:
        alignments.append(norm_orig_alignment)

    unique_alignments: list[str] = []
    for a in ["Neutral", "Good", "Evil"]:
        if any(a in item for item in alignments):
            unique_alignments.append(a)

    if len(unique_alignments) > 1:
        return "/".join(unique_alignments)
    if unique_alignments:
        return unique_alignments[0]

    return norm_orig_alignment


def load_raw_rows_from_txt(input_file: Path) -> list[dict[str, str]]:
    """Loads raw card rows from a legacy tab-separated Lackey carddata.txt file.

    Args:
        input_file: Path to carddata.txt.

    Returns:
        List of raw row dictionaries keyed by canonical PascalCase column names.
    """
    with input_file.open("r", encoding="utf-8") as f:
        reader = csv.DictReader(f, delimiter="\t")
        return [{k: (v if v is not None else "") for k, v in row.items()} for row in reader]


def load_raw_rows_from_json(input_file: Path) -> list[dict[str, str]]:
    """Loads raw card rows from upstream cardData.json and maps keys to PascalCase.

    Args:
        input_file: Path to the downloaded raw cardData.json array.

    Returns:
        List of raw row dictionaries keyed by canonical PascalCase column names.

    Raises:
        ValueError: If the JSON root is not a list of objects.
    """
    with input_file.open("r", encoding="utf-8") as f:
        data = json.load(f)

    if not isinstance(data, list):
        raise ValueError(f"Expected top-level JSON list in {input_file}, got {type(data).__name__}.")

    rows: list[dict[str, str]] = []
    for index, item in enumerate(data):
        if not isinstance(item, dict):
            raise ValueError(
                f"Expected JSON object at index {index} in {input_file}, got {type(item).__name__}."
            )
        canonical_row: dict[str, str] = {}
        for json_key, canonical_key in JSON_TO_CANONICAL_FIELD_MAP.items():
            raw_val = item.get(json_key, "")
            canonical_row[canonical_key] = "" if raw_val is None else str(raw_val)
        rows.append(canonical_row)
    return rows


def build_card_record(row: dict[str, str], unmapped_types: set[str]) -> dict[str, Any]:
    """Transforms a raw canonical row dictionary into a normalized carddata.json record.

    Args:
        row: Raw card dictionary using canonical PascalCase field names.
        unmapped_types: Mutable set collecting unknown card type tokens for diagnostics.

    Returns:
        Normalized 21-field card dictionary matching the downstream carddata.json schema.
    """
    name = clean_text(row.get("Name", ""))
    card_set = clean_text(row.get("Set", ""))
    card_type = clean_text(row.get("Type", ""))
    original_alignment = clean_text(row.get("Alignment", ""))
    reference = clean_text(row.get("Reference", ""))

    image_file = clean_image_name(row.get("ImageFile", ""))
    if not image_file:
        image_file = catalog_img_file_slug(name, card_set)

    is_character = any(keyword in card_type for keyword in ["Hero", "Evil Character", "DAC"])
    is_enhancement = any(keyword in card_type for keyword in ["GE", "EE", "DAE", "Covenant", "Curse"])
    is_gospel = any(book.lower() in reference.lower() for book in GOSPEL_BOOKS)
    testament = determine_testament(reference)

    alignment = determine_alignment(card_type, original_alignment)

    types = [t.strip() for t in card_type.split("/") if t.strip()]
    for t in types:
        if t not in BASE_ALIGNMENT_MAP and t not in ["Dominant", "Fortress", "City"]:
            unmapped_types.add(t)

    card_class = clean_text(row.get("Class", ""))
    special_ability = clean_text(row.get("SpecialAbility", ""))
    is_star_card = "star" in card_class.lower() or bool(
        re.search(r"(?:^|[\s/])STAR:\s*", special_ability, re.IGNORECASE)
    )

    return {
        "Name": name,
        "Set": card_set,
        "ImageFile": image_file,
        "OfficialSet": clean_text(row.get("OfficialSet", "")),
        "Type": card_type,
        "Brigade": clean_text(row.get("Brigade", "")),
        "Strength": clean_text(row.get("Strength", "")),
        "Toughness": clean_text(row.get("Toughness", "")),
        "Class": card_class,
        "Identifier": clean_text(row.get("Identifier", "")),
        "SpecialAbility": special_ability,
        "Rarity": clean_text(row.get("Rarity", "")),
        "Reference": reference,
        "Sound": clean_text(row.get("Sound", "")),
        "Alignment": alignment,
        "Legality": clean_text(row.get("Legality", "")),
        "IsCharacter": is_character,
        "IsEnhancement": is_enhancement,
        "IsGospel": is_gospel,
        "IsStarCard": is_star_card,
        "Testament": testament,
    }


def process_csv(source: str | None = None) -> list[dict[str, Any]]:
    """Processes the configured raw card data source and writes data/carddata.json.

    Args:
        source: Optional CLI source override ('json' or 'txt').

    Returns:
        List of normalized card dictionaries written to OUTPUT_FILE.
    """
    try:
        active_source = resolve_carddata_source(_config, cli_source=source)
    except ValueError as exc:
        print(f"Configuration error: {exc}")
        sys.exit(1)

    input_file = (
        BASE_DIR / _config["carddata_raw_json"]
        if active_source == SOURCE_JSON
        else BASE_DIR / _config["carddata_txt"]
    )

    if not input_file.exists():
        print(f"Error: Input file not found for source '{active_source}': {input_file}")
        sys.exit(1)

    print(f"Processing {input_file} (source: {active_source})...")

    try:
        raw_rows = (
            load_raw_rows_from_json(input_file)
            if active_source == SOURCE_JSON
            else load_raw_rows_from_txt(input_file)
        )
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"Error reading input file {input_file}: {exc}")
        sys.exit(1)

    unmapped_types: set[str] = set()
    cards = [build_card_record(row, unmapped_types) for row in raw_rows]

    try:
        OUTPUT_FILE.parent.mkdir(parents=True, exist_ok=True)
        with OUTPUT_FILE.open("w", encoding="utf-8") as f:
            json.dump({"cards": cards}, f, indent=2, ensure_ascii=False)
    except OSError as exc:
        print(f"Error writing output file {OUTPUT_FILE}: {exc}")
        sys.exit(1)

    print(f"Successfully processed {len(cards)} cards.")
    if unmapped_types:
        print(f"Warning: Found unmapped types: {list(unmapped_types)}")
    return cards


if __name__ == "__main__":
    args = parse_args()
    process_csv(source=args.source)

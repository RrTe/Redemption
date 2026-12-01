"""Unit tests for dual-source carddata configuration, loading, and image slug sanitization."""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BASE_DIR))

from scripts.utils.card_helpers import generate_card_id
from scripts.utils.source_config import (
    ENV_SOURCE_KEY,
    SOURCE_JSON,
    SOURCE_TXT,
    resolve_carddata_source,
)


def _load_stage02_module() -> Any:
    """Dynamically loads Stage 02 processing script for direct unit testing.

    Returns:
        Loaded Python module for scripts/02_process_csv.py.
    """
    spec = importlib.util.spec_from_file_location(
        "stage02_process_csv", BASE_DIR / "scripts" / "02_process_csv.py"
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class TestSourceConfigResolution(unittest.TestCase):
    """Tests CLI > environment > .env > config.json precedence for source resolution."""

    def test_defaults_to_json_when_unspecified(self) -> None:
        """Defaults to 'json' when neither CLI, env, nor config specifies a source."""
        with tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / ".env"
            prev = os.environ.pop(ENV_SOURCE_KEY, None)
            try:
                self.assertEqual(resolve_carddata_source({}, env_path=env_file), SOURCE_JSON)
            finally:
                if prev is not None:
                    os.environ[ENV_SOURCE_KEY] = prev

    def test_precedence_cli_over_env_over_dotenv_over_config(self) -> None:
        """Verifies CLI overrides OS env, OS env overrides .env, and .env overrides config."""
        with tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / ".env"
            env_file.write_text('CARDDATA_SOURCE="txt"\n', encoding="utf-8")
            prev = os.environ.pop(ENV_SOURCE_KEY, None)
            try:
                cfg = {"carddata_source": "json"}
                # .env overrides config.json
                self.assertEqual(resolve_carddata_source(cfg, env_path=env_file), SOURCE_TXT)
                # Explicit env overrides .env
                os.environ[ENV_SOURCE_KEY] = "json"
                self.assertEqual(resolve_carddata_source(cfg, env_path=env_file), SOURCE_JSON)
                # CLI overrides explicit env
                self.assertEqual(
                    resolve_carddata_source(cfg, cli_source="txt", env_path=env_file),
                    SOURCE_TXT,
                )
            finally:
                os.environ.pop(ENV_SOURCE_KEY, None)
                if prev is not None:
                    os.environ[ENV_SOURCE_KEY] = prev

    def test_invalid_source_raises_value_error(self) -> None:
        """Raises ValueError when an unsupported source name is configured."""
        with tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / ".env"
            prev = os.environ.pop(ENV_SOURCE_KEY, None)
            try:
                with self.assertRaises(ValueError):
                    resolve_carddata_source({"carddata_source": "xml"}, env_path=env_file)
            finally:
                if prev is not None:
                    os.environ[ENV_SOURCE_KEY] = prev


class TestDualSourceLoadersAndImageSanitization(unittest.TestCase):
    """Tests parity between JSON and TSV loaders as well as image name sanitization."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.stage02 = _load_stage02_module()

    def test_json_and_txt_produce_identical_record_and_id(self) -> None:
        """Ensures equivalent JSON and TSV rows yield identical normalized records and IDs."""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            txt_file = tmp_dir / "carddata.txt"
            json_file = tmp_dir / "carddata_raw.json"

            headers = [
                "Name",
                "Set",
                "ImageFile",
                "OfficialSet",
                "Type",
                "Brigade",
                "Strength",
                "Toughness",
                "Class",
                "Identifier",
                "SpecialAbility",
                "Rarity",
                "Reference",
                "Sound",
                "Alignment",
                "Legality",
            ]
            values = [
                "A Look Back’s Test",
                "Wom",
                "A_Look_Back_(Wo).jpg",
                "Women",
                "EE",
                "Black",
                "2",
                "1",
                "",
                "",
                "Discard one Hero from each opponent’s territory.",
                "Common",
                "Genesis 19:6",
                "",
                "Evil",
                "",
            ]
            txt_file.write_text(
                "\t".join(headers) + "\n" + "\t".join(values) + "\n",
                encoding="utf-8",
            )

            json_payload = [
                {
                    "name": "A Look Back’s Test",
                    "set": "Wom",
                    "imgFile": "A_Look_Back_(Wo)",
                    "officialSet": "Women",
                    "type": "EE",
                    "brigade": "Black",
                    "strength": "2",
                    "toughness": "1",
                    "class": "",
                    "identifier": "",
                    "specialAbility": "Discard one Hero from each opponent’s territory.",
                    "rarity": "Common",
                    "reference": "Genesis 19:6",
                    "alignment": "Evil",
                    "legality": "",
                    "artist": "Ned Loeb",
                }
            ]
            json_file.write_text(json.dumps(json_payload), encoding="utf-8")

            txt_rows = self.stage02.load_raw_rows_from_txt(txt_file)
            json_rows = self.stage02.load_raw_rows_from_json(json_file)

            txt_record = self.stage02.build_card_record(txt_rows[0], set())
            json_record = self.stage02.build_card_record(json_rows[0], set())

            self.assertEqual(txt_record, json_record)
            self.assertEqual(
                generate_card_id(txt_record["ImageFile"], txt_record["Set"], txt_record["Name"]),
                generate_card_id(json_record["ImageFile"], json_record["Set"], json_record["Name"]),
            )

    def test_clean_image_name_and_slug_fallback(self) -> None:
        """Strips slashes/extensions and uses catalog slug only when imgFile is empty."""
        self.assertEqual(self.stage02.clean_image_name("folder/Card_Name.JPEG"), "folderCard_Name")
        self.assertEqual(self.stage02.clean_image_name("Card_Name.jpg"), "Card_Name")
        self.assertEqual(
            self.stage02.catalog_img_file_slug("John, the Baptist/Test", "GoC"),
            "John_the_Baptist_Test(GoC)",
        )

        # Provided ImageFile must not be overwritten by slug fallback
        rec_with_img = self.stage02.build_card_record(
            {
                "Name": "A New Beginning (FoM)",
                "Set": "FoM",
                "ImageFile": "026-A-New-Beginning-R",
                "Type": "Dominant",
                "Alignment": "Good",
            },
            set(),
        )
        self.assertEqual(rec_with_img["ImageFile"], "026-A-New-Beginning-R")

        # Empty ImageFile falls back to catalog_img_file_slug
        rec_without_img = self.stage02.build_card_record(
            {
                "Name": "John, the Baptist",
                "Set": "GoC",
                "ImageFile": "",
                "Type": "Hero",
                "Alignment": "Good",
            },
            set(),
        )
        self.assertEqual(rec_without_img["ImageFile"], "John_the_Baptist(GoC)")


if __name__ == "__main__":
    unittest.main()

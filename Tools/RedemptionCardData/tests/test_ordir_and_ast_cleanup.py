"""Regression tests for Phase 1 rule-based ORDIR tags and Phase 2 structured AST cleanup."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from typing import Any, Dict, Iterable, List, Set

_PROJECT_ROOT = Path(__file__).resolve().parent.parent
_SCRIPTS_DIR = _PROJECT_ROOT / "scripts"
if str(_PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(_PROJECT_ROOT))
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

from models.logic.target_selector import TargetSelector  # noqa: E402
from utils.target_phase5b_helper import PRINTED_SELECTOR_IDENTIFIERS  # noqa: E402

_DIST_FUZZY = _PROJECT_ROOT / "data" / "dist" / "cards_extended_with_ordir_fuzzy.json"
_DIST_LOGIC = _PROJECT_ROOT / "data" / "dist" / "cards_logic.json"
_DIST_CONSTANTS = _PROJECT_ROOT / "data" / "dist" / "ast_constants.json"


def _iter_selectors(node: Any) -> Iterable[Dict[str, Any]]:
    """Recursively yields every serialized selector or branch dict."""
    if isinstance(node, dict):
        if "identifiers" in node or "target_type" in node or "selection_mode" in node:
            yield node
        for val in node.values():
            if isinstance(val, (dict, list)):
                yield from _iter_selectors(val)
    elif isinstance(node, list):
        for item in node:
            yield from _iter_selectors(item)


class TestOrdirAndAstCleanup(unittest.TestCase):
    """Validates Phase 1 ORDIR materialization and Phase 2 structured AST fields."""

    @classmethod
    def setUpClass(cls) -> None:
        """Loads production dist artifacts once for all assertions."""
        cls.ext_cards: List[Dict[str, Any]] = json.loads(
            _DIST_FUZZY.read_text(encoding="utf-8")
        )["cards"]
        cls.ext_by_id: Dict[str, Dict[str, Any]] = {str(c["Id"]): c for c in cls.ext_cards}
        cls.logic: Dict[str, Any] = json.loads(_DIST_LOGIC.read_text(encoding="utf-8"))
        cls.constants: Dict[str, Any] = json.loads(_DIST_CONSTANTS.read_text(encoding="utf-8"))

    def test_phase1_son_of_anak_and_all_derived_ordir_tags(self) -> None:
        """All 3 Sons of Anak and derived Phase 1 ORDIR tags exist on exact target cards."""
        anak_ids = {
            str(c["Id"]) for c in self.ext_cards if "Son of Anak" in (c.get("ORDIR") or [])
        }
        self.assertEqual(anak_ids, {"2122456661", "918867682", "-617195554"})

        # Son of Zebedee includes James Son of Zebedee printings
        zeb_ids = {
            str(c["Id"]) for c in self.ext_cards if "Son of Zebedee" in (c.get("ORDIR") or [])
        }
        self.assertIn("683467761", zeb_ids)
        self.assertIn("-1623333406", zeb_ids)
        self.assertEqual(len(zeb_ids), 8)

        # Church super-tag present on all city-church cards (incl. 2 Elders of Jerusalem reprint variants)
        church_ids = {
            str(c["Id"]) for c in self.ext_cards if "Church" in (c.get("ORDIR") or [])
        }
        self.assertEqual(len(church_ids), 199)
        self.assertNotIn("907878343", church_ids)

        # Child of Jacob and Child of Leah include Dinah (-4093060)
        self.assertIn("Child of Jacob", self.ext_by_id["-4093060"]["ORDIR"])
        self.assertIn("Child of Leah", self.ext_by_id["-4093060"]["ORDIR"])

        # Major and Minor Prophets partition all 65 Major or Minor Prophet cards
        maj_count = sum(1 for c in self.ext_cards if "Major Prophet" in (c.get("ORDIR") or []))
        min_count = sum(1 for c in self.ext_cards if "Minor Prophet" in (c.get("ORDIR") or []))
        self.assertEqual(maj_count, 29)
        self.assertEqual(min_count, 36)

        # Queen includes Name-only and female King or Queen of Judah cards
        self.assertIn("Queen", self.ext_by_id["-595666075"]["ORDIR"])
        self.assertIn("Queen", self.ext_by_id["-1135558634"]["ORDIR"])
        self.assertIn("Queen", self.ext_by_id["953850989"]["ORDIR"])

        # Token strictly matches IsToken cards (never token generators)
        token_ids = {str(c["Id"]) for c in self.ext_cards if "Token" in (c.get("ORDIR") or [])}
        self.assertEqual(len(token_ids), 10)
        self.assertIn("-1159013848", token_ids)
        self.assertNotIn("-813097920", token_ids)
        self.assertNotIn("907878343", token_ids)

    def test_comma_and_ab_set_reprint_ordir_mapping(self) -> None:
        """Cards differing only by commas or '(AB)' set formatting match all ORDIR entries."""
        expected_ramses = [
            "Duplicate Card",
            "Egyptian",
            "Exodus Card",
            "King",
            "Pharaoh",
            "Royalty",
        ]
        for cid in ("-422285470", "-1946607650", "1718830902"):
            self.assertEqual(self.ext_by_id[cid]["ORDIR"], expected_ramses)

        for cid in ("1030660614", "1088739206"):
            ordir = self.ext_by_id[cid]["ORDIR"]
            self.assertIn("King", ordir)
            self.assertIn("King of Israel", ordir)
            self.assertIn("Giant Slayer", ordir)
            self.assertIn("Musician", ordir)
            self.assertIn("Prophet", ordir)

        self.assertIn("Patriarch", self.ext_by_id["685450880"]["ORDIR"])
        self.assertIn("Prophet", self.ext_by_id["685450880"]["ORDIR"])
        self.assertIn("Jerusalem Church", self.ext_by_id["-781658958"]["ORDIR"])
        self.assertIn("Church", self.ext_by_id["-781658958"]["ORDIR"])

    def test_every_logic_identifier_matches_real_card_ordir(self) -> None:
        """100% of TargetSelector.identifiers in cards_logic.json exist on at least 1 card ORDIR."""
        self.assertEqual(PRINTED_SELECTOR_IDENTIFIERS, ())
        self.assertEqual(self.constants.get("printed_selector_identifiers"), [])

        live_ordir: Set[str] = {
            cat for c in self.ext_cards for cat in (c.get("ORDIR") or [])
        }
        dead: List[str] = []
        for cid, entry in self.logic.items():
            for sel in _iter_selectors(entry.get("sides") or {}):
                for ident in sel.get("identifiers") or []:
                    if ident not in live_ordir:
                        dead.append(f"{cid}: {ident!r}")
        self.assertEqual(dead, [], msg=f"Identifiers matching 0 cards: {dead[:20]}")

    def test_phase2_target_selector_icon_and_ability_text_normalization(self) -> None:
        """TargetSelector decomposes icons and Ability Text filters into typed fields."""
        bible = TargetSelector(identifiers=["Bible icon"])
        self.assertEqual(bible.target_type, "enhancement")
        self.assertEqual(bible.alignment, "good")
        self.assertEqual(bible.identifiers, [])

        skull = TargetSelector(identifiers=["Skull icon"])
        self.assertEqual(skull.target_type, "enhancement")
        self.assertEqual(skull.alignment, "evil")
        self.assertEqual(skull.identifiers, [])

        reaper = TargetSelector(identifiers=["Grim Reaper"])
        self.assertEqual(reaper.target_type, "dominant")
        self.assertEqual(reaper.alignment, "evil")
        self.assertEqual(reaper.identifiers, [])

        dual = TargetSelector(identifiers=["Dual icon"])
        self.assertIs(dual.is_dual_icon, True)
        self.assertEqual(dual.identifiers, [])

        ab_txt = TargetSelector(identifiers=["Ability Text: cannot be negated"])
        self.assertEqual(ab_txt.ability_text_contains, ["cannot be negated"])
        self.assertEqual(ab_txt.identifiers, [])

    def test_phase2_spot_checks_in_exported_cards_logic(self) -> None:
        """Verifies key Phase 2 migrated cards including Unfaithful Priests REL 1.0.0 errata."""
        # Unfaithful Priests (435480305): REL 1.0.0 errata
        up_effs = self.logic["435480305"]["sides"]["top"]["abilities"][0]["effects"]
        self.assertEqual(up_effs[0]["action"], "banish")
        self.assertEqual(up_effs[0]["target"]["target_type"], "card")
        self.assertEqual(up_effs[0]["target"]["scope"], ["discard_pile"])
        self.assertEqual(up_effs[1]["action"], "prevent")
        self.assertEqual(
            [b["identifiers"] for b in up_effs[1]["target"]["any_of"]],
            [["Feast"], ["Offering"]],
        )

        # Grim Reaper fixes: The Wages of Sin & Lampstand of the Sanctuary
        wages_tgt = self.logic["2014325305"]["sides"]["top"]["abilities"][0]["effects"][0]["target"]
        self.assertEqual(wages_tgt["target_type"], "dominant")
        self.assertEqual(wages_tgt["alignment"], "evil")
        self.assertEqual(wages_tgt["identifiers"], [])

        lamp_src = self.logic["-287702627"]["sides"]["top"]["abilities"][0]["effects"][0]["protection_filter"]["card_sources"][0]
        self.assertEqual(lamp_src["target_type"], "dominant")
        self.assertEqual(lamp_src["alignment"], "evil")
        self.assertEqual(lamp_src["identifiers"], [])

        # Besieged (PoC) (1246708144): evil human OR skull icon card
        bes_tgt = self.logic["1246708144"]["sides"]["top"]["abilities"][0]["effects"][0]["target"]
        self.assertEqual(len(bes_tgt["any_of"]), 2)
        self.assertIs(bes_tgt["any_of"][0]["is_human"], True)
        self.assertEqual(bes_tgt["any_of"][1]["target_type"], "enhancement")
        self.assertEqual(bes_tgt["any_of"][1]["alignment"], "evil")

        # House Divided (GoC) (-692822679): dual icon OR multi-brigade
        hd_tgt = self.logic["-692822679"]["sides"]["top"]["abilities"][0]["effects"][0]["target"]
        self.assertEqual(len(hd_tgt["any_of"]), 2)
        self.assertIs(hd_tgt["any_of"][0]["is_dual_icon"], True)
        self.assertEqual(hd_tgt["any_of"][1]["state_filters"], ["multi_brigade"])

        # Drunkenness (-1083213944) & Flogging (1169947744): numeric stat_filters
        drunk_tgt = self.logic["-1083213944"]["sides"]["top"]["abilities"][0]["effects"][0]["target"]
        self.assertEqual(drunk_tgt["target_type"], "enhancement")
        self.assertEqual(drunk_tgt["stat_filters"], [{"stat": "either", "operator": ">", "value": 0}])

        # Haman's Plot Exposed (1744953864): ability_text_contains
        haman_eff = self.logic["1744953864"]["sides"]["top"]["abilities"][0]["effects"][1]["target"]
        self.assertEqual(haman_eff["ability_text_contains"], ["capture", "discard"])

        # Structured conditions: Three Nails, The Depraved, Mary, Punisher
        self.assertEqual(
            self.logic["74450194"]["sides"]["top"]["abilities"][0]["conditions"][0]["condition_type"],
            "board_advantage",
        )
        self.assertEqual(
            self.logic["1038198688"]["sides"]["top"]["abilities"][1]["conditions"][0]["condition_type"],
            "brigade_advantage",
        )
        self.assertEqual(
            self.logic["1699807031"]["sides"]["top"]["abilities"][0]["conditions"][0]["condition_type"],
            "calendar_month",
        )
        self.assertEqual(
            self.logic["-1402023733"]["sides"]["top"]["abilities"][0]["conditions"][0]["condition_type"],
            "brigade_count",
        )

        # Restrict: attack -> battle_restriction='attack'
        nyp_eff = self.logic["-2035855645"]["sides"]["top"]["abilities"][1]["effects"][0]
        self.assertEqual(nyp_eff["battle_restriction"], "attack")
        self.assertEqual(nyp_eff["target"]["identifiers"], [])


if __name__ == "__main__":
    unittest.main()

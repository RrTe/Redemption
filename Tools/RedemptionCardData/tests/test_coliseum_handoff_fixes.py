"""Regression tests for Coliseum AST handoff fixes (shuffle, each-territory split, Jeremiah)."""

from __future__ import annotations

import json
import unittest
from pathlib import Path
from typing import Any, Dict, List

ROOT_DIR = Path(__file__).resolve().parent.parent
DIST_LOGIC_PATH = ROOT_DIR / "data" / "dist" / "cards_logic.json"


class TestColiseumHandoffFixes(unittest.TestCase):
    """Validates exported cards_logic.json entries for Coliseum bugfix regressions."""

    cards_logic: Dict[str, Any] = {}

    @classmethod
    def setUpClass(cls) -> None:
        """Loads the exported production cards_logic.json once for all test cases.

        Args:
            None

        Returns:
            None
        """
        with DIST_LOGIC_PATH.open("r", encoding="utf-8") as f:
            cls.cards_logic = json.load(f)

    def _get_ability(self, card_id: str, side: str, ability_id: str) -> Dict[str, Any]:
        """Fetches a specific ability dictionary from the loaded cards_logic map.

        Args:
            card_id: Canonical string card identifier.
            side: Card side key ('top', 'bottom', or 'shared').
            ability_id: Identifier of the target ability.

        Returns:
            Matching ability dictionary.
        """
        abilities: List[Dict[str, Any]] = self.cards_logic[card_id]["sides"][side]["abilities"]
        return next(ab for ab in abilities if ab["ability_id"] == ability_id)

    def _assert_two_step_each_territory(self, card_id: str, side: str, ability_id: str) -> List[Dict[str, Any]]:
        """Asserts that an ability models per-territory selection as controller then opponent steps.

        Args:
            card_id: Canonical string card identifier.
            side: Card side key ('top', 'bottom', or 'shared').
            ability_id: Identifier of the target ability.

        Returns:
            The two-element effects list for optional additional assertions.
        """
        ab = self._get_ability(card_id, side, ability_id)
        effects = ab["effects"]
        self.assertEqual(len(effects), 2, f"{card_id}.{ability_id} must have 2 per-territory steps")
        for idx, expected_owner in enumerate(("controller", "opponent")):
            eff = effects[idx]
            tgt = eff["target"]
            self.assertEqual(eff["step"], idx + 1)
            self.assertEqual(eff["dependency"], "always")
            self.assertEqual(tgt["zone_owner"], expected_owner)
            self.assertEqual(tgt["scope"], ["territory"])
            self.assertEqual(tgt["selection_mode"], "manual_controller")
            self.assertEqual(tgt["count"], {"fixed_value": 1})
        return effects

    def test_japheths_wife_shuffle_deck_allows_either_owner(self) -> None:
        """Japheth's Wife (488630912) must target either player's whole deck."""
        ab = self._get_ability("488630912", "top", "shuffle_deck")
        eff = ab["effects"][0]
        tgt = eff["target"]
        self.assertEqual(eff["action"], "shuffle")
        self.assertEqual(tgt["selection_mode"], "automatic_all")
        self.assertEqual(tgt["zone_owner"], "either")
        self.assertEqual(tgt["scope"], ["deck"])

    def test_lost_soul_shame_and_jeremiah_325_set_aside_two_steps_one_round(self) -> None:
        """Both Lost Soul Jeremiah 3:25 variants must split territories and use one_round."""
        for card_id, ability_id in (
            ("-1634379550", "set_aside_hero_in_each_territory"),
            ("1125598928", "set_aside_hero_from_each_territory"),
        ):
            ab = self._get_ability(card_id, "top", ability_id)
            self.assertEqual(ab["trigger_event"], "on_drawn")
            self.assertEqual(ab["trigger_subject"]["selection_mode"], "automatic_self")
            effects = self._assert_two_step_each_territory(card_id, "top", ability_id)
            for eff in effects:
                self.assertEqual(eff["action"], "set-aside")
                self.assertEqual(eff["duration"], "one_round")
                self.assertEqual(eff["destination"], "set_aside")
                self.assertEqual(eff["target"]["target_type"], "hero")

    def test_other_each_territory_cards_split_into_controller_and_opponent(self) -> None:
        """Remaining AI each-territory cards must use two sequential per-territory steps."""
        cases = (
            ("1016286290", "top", "band_to_character_in_each_territory", "band"),
            ("-1414608151", "top", "underdeck_ot_lost_soul_if_in_battle", "underdeck"),
            ("1920186199", "shared", "unified_language_band", "band"),
            ("1898711235", "top", "babylonian_banquet_hall_discard_artifacts", "discard"),
        )
        for card_id, side, ability_id, action in cases:
            effects = self._assert_two_step_each_territory(card_id, side, ability_id)
            for eff in effects:
                self.assertEqual(eff["action"], action)

    def test_jeremiah_the_weeper_green_enhancement_brigade(self) -> None:
        """Jeremiah, the Weeper (T2C & T2C AB) must restrict Reserve enhancements to Green."""
        for card_id in ("829201142", "926300172"):
            ab = self._get_ability(card_id, "top", "jeremiah_use_enhancements_from_reserve")
            self.assertEqual(ab["effects"][0]["action"], "reveal")
            self.assertIs(ab["effects"][0]["creates_context_scope"], True)
            eff = ab["effects"][1]
            self.assertEqual(eff["action"], "use other enhancements")
            self.assertEqual(eff["target"]["brigades"], ["Green"])


if __name__ == "__main__":
    unittest.main()

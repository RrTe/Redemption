"""Regression tests for generic 'good/evil ... card' target_type normalization."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR))
sys.path.insert(0, str(ROOT_DIR / "scripts"))

from models.logic.card_logic import CardSideLogic
from rules.target_type_rules import (
    audit_generic_card_target_types,
    sanitize_generic_card_target_types,
)
from utils.ordir_71_sanitizer import sanitize_side_dict


class TestGenericCardTargetType(unittest.TestCase):
    """Verifies generic card target_type preservation without over-narrowing."""

    def test_david_heart_after_god_take_good_ot_card_becomes_card(self) -> None:
        raw_text = (
            "You may convert this card to meek to take a good O.T. card from deck. "
            "May band to a meek Hero. Cannot be prevented."
        )
        side = CardSideLogic.model_validate({
            "abilities": [
                {
                    "ability_id": "convert_to_meek_take_good_ot",
                    "activation_mode": "immediate",
                    "is_optional": True,
                    "costs": [
                        {
                            "step": 1,
                            "action": "convert",
                            "target": {
                                "selection_mode": "automatic_self",
                                "zone_owner": "controller",
                                "scope": ["in_play", "set_aside"],
                                "target_type": "hero",
                                "alignment": "good",
                            },
                        }
                    ],
                    "effects": [
                        {
                            "step": 2,
                            "action": "take",
                            "target": {
                                "selection_mode": "manual_controller",
                                "zone_owner": "controller",
                                "scope": ["deck"],
                                "target_type": "hero",
                                "alignment": "good",
                                "testament": "OT",
                            },
                            "destination": "hand",
                        }
                    ],
                },
                {
                    "ability_id": "band_to_meek_hero",
                    "activation_mode": "immediate",
                    "is_optional": True,
                    "effects": [
                        {
                            "step": 1,
                            "action": "band",
                            "target": {
                                "selection_mode": "manual_controller",
                                "zone_owner": "controller",
                                "scope": ["hand", "territory"],
                                "target_type": "hero",
                                "alignment": "good",
                                "is_meek": True,
                            },
                        }
                    ],
                },
            ]
        })

        changed = sanitize_generic_card_target_types(side, raw_text)
        self.assertTrue(changed)
        self.assertEqual(side.abilities[0].costs[0].target.target_type, "hero")
        self.assertEqual(side.abilities[0].effects[0].target.target_type, "card")
        self.assertEqual(side.abilities[1].effects[0].target.target_type, "hero")

        issues: list[str] = []
        audit_generic_card_target_types(side, "top", raw_text, issues)
        self.assertEqual(issues, [])

    def test_compound_verb_and_parenthetical_except(self) -> None:
        raw_text = "Negate and discard an evil card (except a human)."
        side = CardSideLogic.model_validate({
            "abilities": [
                {
                    "ability_id": "negate_and_discard_evil_card",
                    "activation_mode": "immediate",
                    "effects": [
                        {
                            "step": 1,
                            "action": "negate",
                            "target": {
                                "selection_mode": "manual_controller",
                                "zone_owner": "both",
                                "scope": ["in_play", "set_aside"],
                                "target_type": "evil_character",
                                "alignment": "evil",
                            },
                        },
                        {
                            "step": 2,
                            "action": "discard",
                            "target": {
                                "selection_mode": "chained_target",
                                "zone_owner": "both",
                                "scope": ["in_play", "set_aside"],
                                "target_type": "character",
                                "alignment": "evil",
                            },
                            "destination": "discard_pile",
                        },
                    ],
                }
            ]
        })

        self.assertTrue(sanitize_generic_card_target_types(side, raw_text))
        self.assertEqual(side.abilities[0].effects[0].target.target_type, "card")
        self.assertEqual(side.abilities[0].effects[1].target.target_type, "card")

    def test_abilities_on_good_cards_and_protection_source(self) -> None:
        raw_text = (
            "While this Site is occupied, prevent ignore abilities on opponent's good O.T. cards. "
            "Cannot be prevented by an evil card."
        )
        side = CardSideLogic.model_validate({
            "abilities": [
                {
                    "ability_id": "prevent_ignore_on_good_ot_cards",
                    "activation_mode": "static",
                    "effects": [
                        {
                            "step": 1,
                            "action": "prevent",
                            "target": {
                                "selection_mode": "automatic_all",
                                "zone_owner": "opponent",
                                "scope": ["in_play", "set_aside"],
                                "target_type": "hero",
                                "alignment": "good",
                                "testament": "OT",
                                "targets_abilities": True,
                                "ability_target_actions": ["ignore"],
                            },
                        },
                        {
                            "step": 2,
                            "action": "protect",
                            "target": {
                                "selection_mode": "automatic_self",
                                "zone_owner": "controller",
                                "scope": ["in_play"],
                            },
                            "protection_filter": {
                                "actions": ["prevent"],
                                "card_sources": [
                                    {
                                        "selection_mode": "automatic_all",
                                        "zone_owner": "both",
                                        "scope": ["in_play", "set_aside"],
                                        "target_type": "evil_character",
                                        "alignment": "evil",
                                    }
                                ],
                            },
                        },
                    ],
                }
            ]
        })

        self.assertTrue(sanitize_generic_card_target_types(side, raw_text))
        self.assertEqual(side.abilities[0].effects[0].target.target_type, "card")
        self.assertEqual(side.abilities[0].effects[1].protection_filter.card_sources[0].target_type, "card")

    def test_zone_disambiguation_when_same_verb_has_hero_and_card(self) -> None:
        raw_text = "You may underdeck a Hero in a territory. Hero's owner may underdeck a good card from hand instead."
        side = CardSideLogic.model_validate({
            "abilities": [
                {
                    "ability_id": "underdeck_hero_or_good_card",
                    "activation_mode": "immediate",
                    "effects": [
                        {
                            "step": 1,
                            "action": "underdeck",
                            "target": {
                                "selection_mode": "manual_controller",
                                "zone_owner": "both",
                                "scope": ["territory"],
                                "target_type": "hero",
                                "alignment": "good",
                            },
                            "destination": "deck",
                            "destination_position": "bottom",
                        },
                        {
                            "step": 2,
                            "action": "underdeck",
                            "target": {
                                "selection_mode": "manual_controller",
                                "zone_owner": "opponent",
                                "scope": ["hand"],
                                "target_type": "hero",
                                "alignment": "good",
                            },
                            "destination": "deck",
                            "destination_position": "bottom",
                        },
                    ],
                }
            ]
        })

        self.assertTrue(sanitize_generic_card_target_types(side, raw_text))
        self.assertEqual(side.abilities[0].effects[0].target.target_type, "hero")
        self.assertEqual(side.abilities[0].effects[1].target.target_type, "card")

    def test_evil_character_card_phrase_is_preserved(self) -> None:
        raw_text = "Discard an Evil Character card. Cannot be prevented by an Evil Character card."
        side = CardSideLogic.model_validate({
            "abilities": [
                {
                    "ability_id": "discard_ec_card",
                    "activation_mode": "immediate",
                    "effects": [
                        {
                            "step": 1,
                            "action": "discard",
                            "target": {
                                "selection_mode": "manual_controller",
                                "zone_owner": "both",
                                "scope": ["in_play", "set_aside"],
                                "target_type": "evil_character",
                                "alignment": "evil",
                            },
                            "destination": "discard_pile",
                        }
                    ],
                }
            ]
        })

        self.assertFalse(sanitize_generic_card_target_types(side, raw_text))
        self.assertEqual(side.abilities[0].effects[0].target.target_type, "evil_character")

        issues: list[str] = []
        audit_generic_card_target_types(side, "top", raw_text, issues)
        self.assertEqual(issues, [])

    def test_stage08_sanitizer_fixes_dict_target_type(self) -> None:
        raw_text = "Take a good O.T. card from deck."
        side_dict = {
            "abilities": [
                {
                    "ability_id": "take_good_ot_card",
                    "activation_mode": "immediate",
                    "effects": [
                        {
                            "step": 1,
                            "action": "take",
                            "target": {
                                "selection_mode": "manual_controller",
                                "zone_owner": "controller",
                                "scope": ["deck"],
                                "target_type": "hero",
                                "alignment": "good",
                                "testament": "OT",
                            },
                            "destination": "hand",
                        }
                    ],
                }
            ]
        }
        cleaned, changed = sanitize_side_dict(side_dict, "Test Card", raw_text)
        self.assertTrue(changed)
        self.assertEqual(cleaned["abilities"][0]["effects"][0]["target"]["target_type"], "card")


if __name__ == "__main__":
    unittest.main()

"""Regression tests for Stage C: generic ORDIR group identifiers and A-or-B zone scope rules."""

from __future__ import annotations

import importlib.util
import sys
import unittest
from pathlib import Path
from typing import Any, Dict

BASE_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BASE_DIR))
sys.path.insert(0, str(BASE_DIR / "scripts"))

from models.logic.card_logic import CardSideLogic
from rules.vocabulary_rules import REG_OR_ZONE_SCOPE_RULE_TEXT, REG_ORDIR_IDENTIFIER_RULE_TEXT
from rules.zone_scope_rules import audit_a_or_b_zone_scope, sanitize_a_or_b_zone_scope
from scripts.ability_prompt import build_system_prompt
from scripts.utils.ordir_71_sanitizer import sanitize_side_dict
from scripts.utils.target_parser import build_target_selector

_SPEC10 = importlib.util.spec_from_file_location("stage10_c", BASE_DIR / "scripts" / "10_verify_logic.py")
assert _SPEC10 and _SPEC10.loader
_STAGE10 = importlib.util.module_from_spec(_SPEC10)
_SPEC10.loader.exec_module(_STAGE10)


class TestGenericOrdirGroupIdentifiers(unittest.TestCase):
    """Tests generic ORDIR family/group/tribal identifier parsing and sanitization."""

    def test_target_parser_extracts_ordir_family_and_group_identifiers(self) -> None:
        """Parses Sons of Jacob and other ORDIR group nouns into identifiers, not card_titles."""
        sel_take = build_target_selector("a son of Jacob from Reserve", "1")
        self.assertIn("Son of Jacob", sel_take.identifiers)
        self.assertEqual(sel_take.card_titles, [])

        sel_band = build_target_selector("up to 3 sons of Jacob", "1")
        self.assertIn("Son of Jacob", sel_band.identifiers)
        self.assertEqual(sel_band.card_titles, [])

        sel_king = build_target_selector("evil kings of Israel", "1")
        self.assertIn("King of Israel", sel_king.identifiers)
        self.assertEqual(sel_king.alignment, "evil")
        self.assertEqual(sel_king.card_titles, [])

        sel_persian = build_target_selector("a Persian", "1")
        self.assertIn("Persian", sel_persian.identifiers)
        self.assertEqual(sel_persian.card_titles, [])

        # Proper non-ORDIR card title remains in card_titles
        sel_title = build_target_selector("Son of God", "1")
        self.assertEqual(sel_title.identifiers, [])
        self.assertEqual(sel_title.card_titles, ["Son of God"])

    def test_ordir_sanitizer_promotes_group_noun_from_card_titles(self) -> None:
        """Promotes ORDIR group nouns accidentally placed in card_titles into identifiers."""
        side_dict: Dict[str, Any] = {
            "abilities": [{
                "ability_id": "band_to_sons_of_jacob",
                "activation_mode": "immediate",
                "is_optional": True,
                "effects": [{
                    "step": 1,
                    "action": "band",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "both",
                        "scope": ["hand", "territory"],
                        "card_titles": ["sons of Jacob"],
                        "count": {"min_value": 0, "max_value": 3},
                    },
                }],
            }]
        }
        cleaned, changed = sanitize_side_dict(
            side_dict,
            "Brought to Egypt",
            "Hero may band to up to 3 sons of Jacob.",
        )
        self.assertTrue(changed)
        tgt = cleaned["abilities"][0]["effects"][0]["target"]
        self.assertIn("Son of Jacob", tgt["identifiers"])
        self.assertEqual(tgt["card_titles"], [])

    def test_stage10_repairs_brought_to_egypt_missing_son_of_jacob_identifier(self) -> None:
        """Stage 10 restores missing Son of Jacob identifier on Brought to Egypt take & band."""
        raw_text = (
            "Interrupt the battle. You may take a son of Jacob from Reserve. "
            "Hero may band to up to 3 sons of Jacob."
        )
        card_data: Dict[str, Any] = {
            "card_identifier": "-160510189",
            "sides": {
                "top": {
                    "abilities": [
                        {
                            "ability_id": "take_son_of_jacob_reserve",
                            "activation_mode": "immediate",
                            "is_optional": True,
                            "effects": [{
                                "step": 1,
                                "action": "take",
                                "destination": "hand",
                                "target": {
                                    "selection_mode": "manual_controller",
                                    "zone_owner": "controller",
                                    "scope": ["reserve_pile"],
                                    "target_type": "hero",
                                    "alignment": "good",
                                    "identifiers": [],
                                    "count": {"fixed_value": 1},
                                },
                            }],
                        },
                        {
                            "ability_id": "band_to_sons_of_jacob",
                            "activation_mode": "immediate",
                            "is_optional": True,
                            "effects": [{
                                "step": 1,
                                "action": "band",
                                "target": {
                                    "selection_mode": "manual_controller",
                                    "zone_owner": "both",
                                    "scope": ["hand", "territory"],
                                    "target_type": "hero",
                                    "alignment": "good",
                                    "identifiers": [],
                                    "count": {"min_value": 0, "max_value": 3},
                                },
                            }],
                        },
                    ]
                }
            },
        }
        issues, compiled = _STAGE10.verify_card_logic(
            "-160510189",
            card_data,
            raw_abilities={"top": raw_text},
            card_name="Brought to Egypt",
        )
        self.assertEqual(issues, [], msg=str(issues))
        assert compiled is not None
        abs_list = compiled["sides"]["top"]["abilities"]
        self.assertIn("Son of Jacob", abs_list[0]["effects"][0]["target"]["identifiers"])
        self.assertIn("Son of Jacob", abs_list[1]["effects"][0]["target"]["identifiers"])

    def test_prompt_includes_centralized_stage_c_rules(self) -> None:
        """System prompt embeds centralized ORDIR identifier and A-or-B zone rules."""
        prompt = build_system_prompt()
        self.assertIn(REG_ORDIR_IDENTIFIER_RULE_TEXT, prompt)
        self.assertIn(REG_OR_ZONE_SCOPE_RULE_TEXT, prompt)


class TestAOrBZoneScopeRule(unittest.TestCase):
    """Tests Judge-Ruling 'A or B + Zone' audit, sanitization, and Oppressed LS counter-example."""

    def test_audit_flags_high_priests_plot_leaked_hand_scope(self) -> None:
        """Audit rejects negate with scope=['hand'] when hand only modifies reserve branch B."""
        raw_text = (
            "You may negate a good card or reserve a good card from opponent’s hand. "
            "Protect meek Lost Souls and your evil cards from good cards."
        )
        side = CardSideLogic.model_validate({
            "abilities": [
                {
                    "ability_id": "negate_good_card_from_opponent_hand",
                    "activation_mode": "immediate",
                    "is_optional": True,
                    "choice_group": "choice_1",
                    "effects": [{
                        "step": 1,
                        "action": "negate",
                        "target": {
                            "selection_mode": "manual_controller",
                            "zone_owner": "opponent",
                            "scope": ["hand"],
                            "alignment": "good",
                            "target_type": "card",
                            "count": {"fixed_value": 1},
                        },
                    }],
                },
                {
                    "ability_id": "reserve_good_card_from_opponent_hand",
                    "activation_mode": "immediate",
                    "is_optional": True,
                    "choice_group": "choice_1",
                    "effects": [{
                        "step": 1,
                        "action": "reserve",
                        "destination": "reserve_pile",
                        "target": {
                            "selection_mode": "manual_controller",
                            "zone_owner": "opponent",
                            "scope": ["hand"],
                            "alignment": "good",
                            "target_type": "card",
                            "count": {"fixed_value": 1},
                        },
                    }],
                },
            ]
        })
        issues: list[str] = []
        audit_a_or_b_zone_scope(side, "top", raw_text, issues)
        self.assertEqual(len(issues), 1)
        self.assertIn("negate", issues[0])
        self.assertIn("hand", issues[0])

        # Sanitizer fixes negate to playing surface ['in_play', 'set_aside'] and owner 'either'
        self.assertTrue(sanitize_a_or_b_zone_scope(side, raw_text))
        neg_tgt = side.abilities[0].effects[0].target
        res_tgt = side.abilities[1].effects[0].target
        assert neg_tgt and res_tgt
        self.assertEqual([z.value for z in neg_tgt.scope], ["in_play", "set_aside"])
        self.assertEqual(neg_tgt.zone_owner, "either")
        self.assertEqual([z.value for z in res_tgt.scope], ["hand"])
        self.assertEqual(res_tgt.zone_owner, "opponent")

        issues_after: list[str] = []
        audit_a_or_b_zone_scope(side, "top", raw_text, issues_after)
        self.assertEqual(issues_after, [])

    def test_sanitize_edomite_captors_and_plague_of_blood(self) -> None:
        """Sanitizes Edomite Captors transfer scope and Plague of Blood chained_target scopes."""
        edomite_text = (
            "If another Edomite is in play, you may transfer a captured human "
            "or capture a human Hero in a territory."
        )
        edomite_side = CardSideLogic.model_validate({
            "abilities": [
                {
                    "ability_id": "transfer_captured_human",
                    "activation_mode": "immediate",
                    "is_optional": True,
                    "choice_group": "choice_1",
                    "effects": [{
                        "step": 1,
                        "action": "transfer",
                        "target": {
                            "selection_mode": "manual_controller",
                            "zone_owner": "controller",
                            "scope": ["territory"],
                            "target_type": "character",
                            "is_human": True,
                            "state_filters": ["captured"],
                            "count": {"fixed_value": 1},
                        },
                    }],
                },
                {
                    "ability_id": "capture_human_hero",
                    "activation_mode": "immediate",
                    "is_optional": True,
                    "choice_group": "choice_1",
                    "effects": [{
                        "step": 1,
                        "action": "capture",
                        "destination": "land_of_bondage",
                        "target": {
                            "selection_mode": "manual_controller",
                            "zone_owner": "opponent",
                            "scope": ["territory"],
                            "target_type": "hero",
                            "is_human": True,
                            "count": {"fixed_value": 1},
                        },
                    }],
                },
            ]
        })
        self.assertTrue(sanitize_a_or_b_zone_scope(edomite_side, edomite_text))
        tr_tgt = edomite_side.abilities[0].effects[0].target
        assert tr_tgt
        self.assertEqual([z.value for z in tr_tgt.scope], ["land_of_bondage"])
        self.assertEqual(tr_tgt.zone_owner, "either")

        plague_text = (
            "Reveal the top 3 cards of a deck: You may take a revealed Enhancement "
            "(or play it regardless of brigade if played in battle) and discard the evil cards."
        )
        plague_side = CardSideLogic.model_validate({
            "abilities": [
                {
                    "ability_id": "plague_of_blood_poc_take_choice",
                    "activation_mode": "immediate",
                    "choice_group": "plague_of_blood_poc_modal",
                    "effects": [
                        {
                            "step": 1,
                            "action": "reveal",
                            "creates_context_scope": True,
                            "target": {
                                "selection_mode": "manual_controller",
                                "zone_owner": "either",
                                "scope": ["deck"],
                                "count": {"fixed_value": 3},
                            },
                        },
                        {
                            "step": 2,
                            "action": "take",
                            "destination": "hand",
                            "target": {
                                "selection_mode": "chained_target",
                                "ref_step": 1,
                                "zone_owner": "controller",
                                "scope": ["battle"],
                                "target_type": "enhancement",
                                "count": {"fixed_value": 1},
                            },
                        },
                        {
                            "step": 3,
                            "action": "discard",
                            "destination": "discard_pile",
                            "target": {
                                "selection_mode": "chained_target",
                                "ref_step": 1,
                                "zone_owner": "either",
                                "scope": ["battle"],
                                "alignment": "evil",
                                "target_type": "card",
                            },
                        },
                    ],
                },
                {
                    "ability_id": "plague_of_blood_poc_play_choice",
                    "activation_mode": "immediate",
                    "choice_group": "plague_of_blood_poc_modal",
                    "effects": [
                        {
                            "step": 1,
                            "action": "reveal",
                            "creates_context_scope": True,
                            "target": {
                                "selection_mode": "manual_controller",
                                "zone_owner": "either",
                                "scope": ["deck"],
                                "count": {"fixed_value": 3},
                            },
                        },
                        {
                            "step": 2,
                            "action": "play",
                            "destination": "in_play",
                            "target": {
                                "selection_mode": "chained_target",
                                "ref_step": 1,
                                "zone_owner": "controller",
                                "scope": ["battle"],
                                "target_type": "enhancement",
                                "count": {"fixed_value": 1},
                            },
                        },
                    ],
                },
            ]
        })
        self.assertTrue(sanitize_a_or_b_zone_scope(plague_side, plague_text))
        self.assertEqual([z.value for z in plague_side.abilities[0].effects[1].target.scope], ["deck"])
        self.assertEqual([z.value for z in plague_side.abilities[0].effects[2].target.scope], ["deck"])
        self.assertEqual([z.value for z in plague_side.abilities[1].effects[1].target.scope], ["deck"])

    def test_oppressed_ls_allowed_to_negate_in_hand(self) -> None:
        """Counter-example: Oppressed LS explicitly negates in opponents' hands without OR-leak."""
        raw_text = "Negate * abilities on O.T. cards in opponents’ hands."
        card_data: Dict[str, Any] = {
            "card_identifier": "OPPRESSED_LS",
            "sides": {
                "top": {
                    "abilities": [{
                        "ability_id": "negate_ot_star_in_hand",
                        "activation_mode": "static",
                        "effects": [{
                            "step": 1,
                            "action": "negate",
                            "effect_type": "ongoing",
                            "duration": "permanent",
                            "target": {
                                "selection_mode": "automatic_all",
                                "zone_owner": "opponent",
                                "scope": ["hand"],
                                "target_type": "card",
                                "testament": "OT",
                                "is_star": True,
                                "targets_abilities": True,
                            },
                        }],
                    }]
                }
            },
        }
        issues, _ = _STAGE10.verify_card_logic(
            "OPPRESSED_LS",
            card_data,
            raw_abilities={"top": raw_text},
            card_name='Lost Soul "Oppressed"',
        )
        self.assertEqual(issues, [], msg=str(issues))

    def test_shared_object_or_allows_trailing_zone_on_both(self) -> None:
        """Shared object ('Negate or discard a good card from opponent's hand') applies to both."""
        raw_text = "Negate or discard a good card from opponent's hand."
        side = CardSideLogic.model_validate({
            "abilities": [
                {
                    "ability_id": "negate_shared",
                    "activation_mode": "immediate",
                    "choice_group": "c1",
                    "effects": [{
                        "step": 1,
                        "action": "negate",
                        "target": {
                            "selection_mode": "manual_controller",
                            "zone_owner": "opponent",
                            "scope": ["hand"],
                            "alignment": "good",
                            "target_type": "card",
                            "count": {"fixed_value": 1},
                        },
                    }],
                },
                {
                    "ability_id": "discard_shared",
                    "activation_mode": "immediate",
                    "choice_group": "c1",
                    "effects": [{
                        "step": 1,
                        "action": "discard",
                        "destination": "discard_pile",
                        "target": {
                            "selection_mode": "manual_controller",
                            "zone_owner": "opponent",
                            "scope": ["hand"],
                            "alignment": "good",
                            "target_type": "card",
                            "count": {"fixed_value": 1},
                        },
                    }],
                },
            ]
        })
        issues: list[str] = []
        audit_a_or_b_zone_scope(side, "top", raw_text, issues)
        self.assertEqual(issues, [])


if __name__ == "__main__":
    unittest.main()

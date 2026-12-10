"""Unit and production regression tests for Hannah-class fixes:
- Gate 5: canonical draw selection_mode ('automatic_next', or 'automatic_last' with 'bottom')
- Gate 6: invalid activation_mode='manually_triggered' on non-permanent Hero/EC/GE/EE
- Gate 7: colon context-scope reveal/look placed in costs instead of effects[0]
- Fact matrix: required dynamic count for Action-X clauses
- Production spot-check for Hannah (1138085385) and global dataset invariants
"""

from __future__ import annotations

import importlib.util
import json
import sys
import unittest
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BASE_DIR))
sys.path.insert(0, str(BASE_DIR / "scripts"))

from models.enums.state_filter import StateFilter
from models.enums.zone import Zone
from models.logic.card_logic import CardSideLogic
from scripts.fact_matrix import extract_ast_facts, verify_fact_matrix
from scripts.utils.x_identifier_parser import parse_x_identifier_calculation

_spec10 = importlib.util.spec_from_file_location("stage10", BASE_DIR / "scripts" / "10_verify_logic.py")
assert _spec10 and _spec10.loader
stage10 = importlib.util.module_from_spec(_spec10)
_spec10.loader.exec_module(stage10)


class TestHannahClassGates(unittest.TestCase):
    """Tests Gates 5-7, fact_matrix Action-X enforcement, and x_identifier_parser additions."""

    def test_gate5_draw_selection_mode(self) -> None:
        """Gate 5 rejects automatic_self/manual_controller on draw and allows automatic_last only with 'bottom'."""
        bad_draw = {
            "card_identifier": "test_draw_bad",
            "sides": {
                "top": {
                    "abilities": [{
                        "ability_id": "bad_draw",
                        "activation_mode": "immediate",
                        "effects": [{
                            "step": 1,
                            "action": "draw",
                            "destination": "hand",
                            "target": {
                                "selection_mode": "automatic_self",
                                "zone_owner": "controller",
                                "scope": ["deck"],
                                "count": {"fixed_value": 1},
                            },
                        }],
                    }]
                }
            },
        }
        issues, _ = stage10.verify_card_logic("test_draw_bad", bad_draw, raw_abilities={"top": "Draw 1."})
        self.assertTrue(any("Invalid selection_mode='automatic_self' on 'draw'" in i for i in issues), msg=str(issues))

        bottom_draw = {
            "card_identifier": "test_draw_bottom",
            "sides": {
                "top": {
                    "abilities": [{
                        "ability_id": "bottom_draw",
                        "activation_mode": "immediate",
                        "effects": [{
                            "step": 1,
                            "action": "draw",
                            "destination": "hand",
                            "target": {
                                "selection_mode": "automatic_last",
                                "zone_owner": "controller",
                                "scope": ["deck"],
                                "count": {"fixed_value": 2},
                            },
                        }],
                    }]
                }
            },
        }
        ok_issues, _ = stage10.verify_card_logic(
            "test_draw_bottom", bottom_draw, raw_abilities={"top": "You may draw 2 from bottom of deck."}
        )
        self.assertEqual(ok_issues, [])

        bad_bottom_issues, _ = stage10.verify_card_logic(
            "test_draw_bottom", bottom_draw, raw_abilities={"top": "You may draw 2."}
        )
        self.assertTrue(any("automatic_last" in i for i in bad_bottom_issues), msg=str(bad_bottom_issues))

    def test_gate6_rejects_manually_triggered_on_regular_hero_ability(self) -> None:
        """Gate 6 flags manually_triggered on regular Hero battle abilities but allows explicit windows."""
        card_data = {
            "card_identifier": "test_mt",
            "sides": {
                "top": {
                    "abilities": [{
                        "ability_id": "reveal_draw",
                        "activation_mode": "manually_triggered",
                        "is_optional": True,
                        "effects": [{
                            "step": 1,
                            "action": "draw",
                            "destination": "hand",
                            "target": {
                                "selection_mode": "automatic_next",
                                "zone_owner": "controller",
                                "scope": ["deck"],
                                "count": {"fixed_value": 1},
                            },
                        }],
                    }]
                }
            },
        }
        bad_issues, _ = stage10.verify_card_logic(
            "test_mt",
            card_data,
            side_types={"top": "Hero"},
            raw_abilities={"top": "You may draw 1."},
        )
        self.assertTrue(any("manually_triggered" in i for i in bad_issues), msg=str(bad_issues))

        ok_window_issues, _ = stage10.verify_card_logic(
            "test_mt",
            card_data,
            side_types={"top": "Hero"},
            raw_abilities={"top": "Once per turn, you may draw 1."},
        )
        self.assertEqual(ok_window_issues, [])

    def test_gate7_rejects_colon_reveal_in_costs(self) -> None:
        """Gate 7 flags colon zone-reveal in costs and accepts effects[0] with creates_context_scope=True."""
        bad_colon = {
            "card_identifier": "test_colon",
            "sides": {
                "top": {
                    "abilities": [{
                        "ability_id": "reveal_hand_draw",
                        "activation_mode": "immediate",
                        "is_optional": True,
                        "costs": [{
                            "step": 1,
                            "action": "reveal",
                            "target": {
                                "selection_mode": "automatic_all",
                                "zone_owner": "opponent",
                                "scope": ["hand"],
                            },
                        }],
                        "effects": [{
                            "step": 2,
                            "action": "draw",
                            "destination": "hand",
                            "target": {
                                "selection_mode": "automatic_next",
                                "zone_owner": "controller",
                                "scope": ["deck"],
                                "count": {"fixed_value": 1},
                            },
                        }],
                    }]
                }
            },
        }
        issues, _ = stage10.verify_card_logic(
            "test_colon",
            bad_colon,
            raw_abilities={"top": "You may reveal opponent's hand: Draw 1."},
        )
        self.assertTrue(any("Colon context-scope 'reveal' placed in costs" in i for i in issues), msg=str(issues))

    def test_fact_matrix_requires_dynamic_for_action_x(self) -> None:
        """Fact matrix rejects missing dynamic count on 'Draw X' and passes when dynamic count is present."""
        missing_x = CardSideLogic.model_validate({
            "abilities": [{
                "ability_id": "draw_x",
                "activation_mode": "immediate",
                "effects": [{
                    "step": 1,
                    "action": "draw",
                    "destination": "hand",
                    "target": {
                        "selection_mode": "automatic_next",
                        "zone_owner": "controller",
                        "scope": ["deck"],
                    },
                }],
            }]
        })
        ok_missing, issues_missing = verify_fact_matrix("You may draw X.", extract_ast_facts(missing_x))
        self.assertFalse(ok_missing)
        self.assertTrue(any("Missing dynamic count for variable 'X'" in i for i in issues_missing))

        with_x = CardSideLogic.model_validate({
            "abilities": [{
                "ability_id": "draw_x",
                "activation_mode": "immediate",
                "effects": [{
                    "step": 1,
                    "action": "draw",
                    "destination": "hand",
                    "target": {
                        "selection_mode": "automatic_next",
                        "zone_owner": "controller",
                        "scope": ["deck"],
                        "count": {"dynamic": {"source": "card_x_identifier", "operation": "add", "multiplier": 1}},
                    },
                }],
            }]
        })
        ok_valid, issues_valid = verify_fact_matrix("You may draw X.", extract_ast_facts(with_x))
        self.assertTrue(ok_valid, msg=str(issues_valid))

    def test_x_identifier_parser_new_patterns(self) -> None:
        """Parses Hannah revealed brigades, Duplicity 'that player controls', withdrawn, and 'used on this turn'."""
        hannah_calc = parse_x_identifier_calculation(
            "Musician, X = # of evil brigades revealed",
            raw_ability_text="You may reveal opponent's hand: Draw X.",
        )
        self.assertIsNotNone(hannah_calc)
        assert hannah_calc is not None and hannah_calc.selector is not None
        self.assertEqual(hannah_calc.source, "count_brigades")
        self.assertEqual(hannah_calc.selector.scope, [Zone.CONTEXT_SCOPE])
        self.assertEqual(hannah_calc.selector.alignment, "evil")
        self.assertIn(StateFilter.REVEALED, hannah_calc.selector.state_filters)

        dup_calc = parse_x_identifier_calculation("X = # of meek Lost Souls that player controls")
        self.assertIsNotNone(dup_calc)
        assert dup_calc is not None and dup_calc.selector is not None
        self.assertEqual(dup_calc.selector.zone_owner, "target_player")
        self.assertEqual(dup_calc.selector.identifiers, [])

        wd_calc = parse_x_identifier_calculation("X = # of Heroes withdrawn")
        self.assertIsNotNone(wd_calc)
        assert wd_calc is not None
        self.assertEqual(wd_calc.source, "card_x_identifier")

        drunk_calc = parse_x_identifier_calculation("X = # of Enhancements used on this turn")
        self.assertIsNotNone(drunk_calc)
        assert drunk_calc is not None and drunk_calc.selector is not None
        self.assertIn(StateFilter.PLAYED_THIS_TURN, drunk_calc.selector.state_filters)
        self.assertEqual(drunk_calc.selector.identifiers, [])


class TestHannahProductionSpotChecks(unittest.TestCase):
    """Verifies Hannah (1138085385) and global draw/activation_mode invariants in data/dist/cards_logic.json."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.logic = json.loads((BASE_DIR / "data" / "dist" / "cards_logic.json").read_text(encoding="utf-8"))

    def test_hannah_full_ast(self) -> None:
        """Hannah (1138085385) uses immediate optional mode, context-scope reveal, and dynamic count_brigades X."""
        hannah_abs = {ab["ability_id"]: ab for ab in self.logic["1138085385"]["sides"]["top"]["abilities"]}
        rhd = hannah_abs["reveal_hand_draw"]
        self.assertEqual(rhd["activation_mode"], "immediate")
        self.assertIs(rhd["is_optional"], True)
        self.assertEqual(rhd["costs"], [])
        self.assertEqual(len(rhd["effects"]), 2)

        rev = rhd["effects"][0]
        self.assertEqual(rev["step"], 1)
        self.assertEqual(rev["action"], "reveal")
        self.assertIs(rev["creates_context_scope"], True)
        self.assertEqual(rev["target"]["zone_owner"], "opponent")
        self.assertEqual(rev["target"]["scope"], ["hand"])

        drw = rhd["effects"][1]
        self.assertEqual(drw["step"], 2)
        self.assertEqual(drw["action"], "draw")
        self.assertEqual(drw["target"]["selection_mode"], "automatic_next")
        self.assertEqual(drw["target"]["scope"], ["deck"])
        dyn = drw["target"]["count"]["dynamic"]
        self.assertEqual(dyn["source"], "count_brigades")
        self.assertEqual(dyn["selector"]["scope"], ["context_scope"])
        self.assertEqual(dyn["selector"]["alignment"], "evil")
        self.assertEqual(dyn["selector"]["state_filters"], ["revealed"])

        for ab_id, ab in hannah_abs.items():
            self.assertNotEqual(ab["activation_mode"], "manually_triggered", msg=ab_id)

    def test_all_draw_effects_use_valid_deck_selection_mode(self) -> None:
        """Every draw effect in production uses automatic_next (or automatic_last for bottom-deck draws)."""
        bad = []
        for cid, clog in self.logic.items():
            for sk, side in (clog.get("sides") or {}).items():
                for ab in side.get("abilities") or []:
                    for st in list(ab.get("costs") or []) + list(ab.get("effects") or []):
                        if st.get("action") == "draw":
                            sm = (st.get("target") or {}).get("selection_mode")
                            if sm not in ("automatic_next", "automatic_last"):
                                bad.append((cid, sk, ab["ability_id"], sm))
        self.assertEqual(bad, [])


if __name__ == "__main__":
    unittest.main()

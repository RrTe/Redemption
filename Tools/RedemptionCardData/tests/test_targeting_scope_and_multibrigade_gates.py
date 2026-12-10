"""Unit and production regression tests for REG private-zone gates, no-op moves,
automatic_self alignment, and canonical StateFilter.MULTI_BRIGADE handling.
"""

from __future__ import annotations

import importlib.util
import json
import re
import sys
import unittest
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BASE_DIR))
sys.path.insert(0, str(BASE_DIR / "scripts"))

from models.enums.action_verb import ActionVerb
from models.enums.state_filter import StateFilter
from models.enums.zone import Zone
from models.logic.card_logic import CardSideLogic
from scripts.fact_matrix import extract_ast_facts, verify_fact_matrix
from scripts.utils.reg_targeting import has_explicit_private_zone_mention
from scripts.utils.target_parser import build_target_selector

_spec10 = importlib.util.spec_from_file_location("stage10", BASE_DIR / "scripts" / "10_verify_logic.py")
assert _spec10 and _spec10.loader
stage10 = importlib.util.module_from_spec(_spec10)
_spec10.loader.exec_module(stage10)


class TestPrivateZoneGroundingAndMultiBrigade(unittest.TestCase):
    """Validates shared REG private-zone mention matching and multi-brigade parsing."""

    def test_private_zone_grounding_helpers(self) -> None:
        """Distinguishes genuine zone mentions from verb uses and accepts REG equivalents."""
        self.assertFalse(has_explicit_private_zone_mention("Discard a multi-brigade card.", Zone.HAND, ActionVerb.DISCARD))
        self.assertTrue(has_explicit_private_zone_mention("Discard a card from hand.", Zone.HAND, ActionVerb.DISCARD))
        self.assertTrue(has_explicit_private_zone_mention("Protect cards out of play from players.", Zone.HAND, ActionVerb.PROTECT))
        self.assertTrue(has_explicit_private_zone_mention("Protect cards out of play from players.", Zone.RESERVE_PILE, ActionVerb.PROTECT))
        self.assertTrue(has_explicit_private_zone_mention("Remove two Heroes in opponent's Potter's Field.", Zone.DISCARD_PILE, ActionVerb.BANISH))
        self.assertTrue(has_explicit_private_zone_mention("David may use and hold one weapon.", Zone.HAND, ActionVerb.USE_OTHER_ENHANCEMENTS))
        self.assertFalse(has_explicit_private_zone_mention("You may reserve an evil male.", Zone.RESERVE_PILE, ActionVerb.RESERVE))
        self.assertTrue(has_explicit_private_zone_mention("Discard a card from opponent's hand, deck or Reserve.", Zone.RESERVE_PILE, ActionVerb.DISCARD))
        self.assertTrue(has_explicit_private_zone_mention("Take a human from deck (or Reserve if you control Noah).", Zone.RESERVE_PILE, ActionVerb.TAKE))

    def test_target_parser_promotes_multi_brigade_variants(self) -> None:
        """Parses multi-brigade, multibrigade, and multi brigade strictly into state_filters."""
        for phrase in ("a multi-brigade card", "a multibrigade Hero", "a multi brigade Evil Character"):
            sel = build_target_selector(phrase, "1")
            self.assertEqual(sel.brigades, [], msg=phrase)
            self.assertIn(StateFilter.MULTI_BRIGADE, sel.state_filters, msg=phrase)

    def test_fact_matrix_enforces_multi_brigade(self) -> None:
        """Fact matrix rejects missing multi_brigade and accepts state_filters=['multi_brigade']."""
        missing_side = CardSideLogic.model_validate({
            "abilities": [{
                "ability_id": "discard_mb",
                "activation_mode": "immediate",
                "effects": [{
                    "step": 1,
                    "action": "discard",
                    "destination": "discard_pile",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "either",
                        "scope": ["in_play", "set_aside"],
                        "target_type": "card",
                        "count": {"fixed_value": 1},
                    },
                }],
            }]
        })
        ok_missing, issues_missing = verify_fact_matrix("Discard a multi-brigade card.", extract_ast_facts(missing_side))
        self.assertFalse(ok_missing)
        self.assertTrue(any("multi-brigade" in i.lower() for i in issues_missing))

        valid_side = CardSideLogic.model_validate({
            "abilities": [{
                "ability_id": "discard_mb",
                "activation_mode": "immediate",
                "effects": [{
                    "step": 1,
                    "action": "discard",
                    "destination": "discard_pile",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "either",
                        "scope": ["in_play", "set_aside"],
                        "target_type": "card",
                        "state_filters": ["multi_brigade"],
                        "count": {"fixed_value": 1},
                    },
                }],
            }]
        })
        ok_valid, issues_valid = verify_fact_matrix("Discard a multi-brigade card.", extract_ast_facts(valid_side))
        self.assertTrue(ok_valid, msg=str(issues_valid))


class TestStage10TargetingGates(unittest.TestCase):
    """Tests Stage 10 Gates 1-4 directly via verify_card_logic."""

    def test_gate1_rejects_hallucinated_hand_on_discard(self) -> None:
        """Gate 1 flags discard with scope=['hand'] when card text does not mention hand."""
        card_data = {
            "card_identifier": "test_g1",
            "sides": {
                "top": {
                    "abilities": [{
                        "ability_id": "bad_discard",
                        "activation_mode": "immediate",
                        "effects": [{
                            "step": 1,
                            "action": "discard",
                            "destination": "discard_pile",
                            "target": {
                                "selection_mode": "manual_controller",
                                "zone_owner": "controller",
                                "scope": ["hand"],
                                "target_type": "card",
                                "state_filters": ["multi_brigade"],
                                "count": {"fixed_value": 1},
                            },
                        }],
                    }]
                }
            },
        }
        issues, _ = stage10.verify_card_logic(
            "test_g1",
            card_data,
            raw_abilities={"top": "Discard a multi-brigade card."},
        )
        self.assertTrue(any("Hallucinated private zone 'hand'" in i for i in issues), msg=str(issues))

    def test_gate2_rejects_noop_controller_take_and_allows_opponent_take(self) -> None:
        """Gate 2 flags controller hand->hand take but permits opponent hand->hand take."""
        bad_take = {
            "card_identifier": "test_g2_bad",
            "sides": {
                "top": {
                    "abilities": [{
                        "ability_id": "bad_take",
                        "activation_mode": "immediate",
                        "effects": [{
                            "step": 1,
                            "action": "take",
                            "destination": "hand",
                            "target": {
                                "selection_mode": "manual_controller",
                                "zone_owner": "controller",
                                "scope": ["hand"],
                                "target_type": "artifact",
                                "count": {"fixed_value": 1},
                            },
                        }],
                    }]
                }
            },
        }
        issues_bad, _ = stage10.verify_card_logic(
            "test_g2_bad",
            bad_take,
            raw_abilities={"top": "Take an Artifact from hand."},
        )
        self.assertTrue(any("No-op zone transfer" in i for i in issues_bad), msg=str(issues_bad))

        valid_opp_take = {
            "card_identifier": "test_g2_ok",
            "sides": {
                "top": {
                    "abilities": [{
                        "ability_id": "opp_take",
                        "activation_mode": "immediate",
                        "effects": [{
                            "step": 1,
                            "action": "take",
                            "destination": "hand",
                            "target": {
                                "selection_mode": "manual_controller",
                                "zone_owner": "opponent",
                                "scope": ["hand"],
                                "target_type": "card",
                                "count": {"fixed_value": 1},
                            },
                        }],
                    }]
                }
            },
        }
        issues_ok, _ = stage10.verify_card_logic(
            "test_g2_ok",
            valid_opp_take,
            raw_abilities={"top": "Take a card from opponent's hand."},
        )
        self.assertFalse(any("No-op zone transfer" in i for i in issues_ok), msg=str(issues_ok))

    def test_gate3_rejects_self_alignment_mismatch(self) -> None:
        """Gate 3 flags Evil Character with automatic_self target_type='hero' / alignment='good'."""
        card_data = {
            "card_identifier": "test_g3",
            "sides": {
                "top": {
                    "abilities": [{
                        "ability_id": "first_strike",
                        "activation_mode": "static",
                        "effects": [{
                            "step": 1,
                            "action": "first strike",
                            "effect_type": "ongoing",
                            "duration": "permanent",
                            "target": {
                                "selection_mode": "automatic_self",
                                "zone_owner": "controller",
                                "scope": ["in_play", "set_aside"],
                                "target_type": "hero",
                                "alignment": "good",
                            },
                        }],
                    }]
                }
            },
        }
        issues, _ = stage10.verify_card_logic(
            "test_g3",
            card_data,
            side_types={"top": "Evil Character"},
            raw_abilities={"top": "First strike."},
        )
        self.assertTrue(any("automatic_self target contradicts owning Evil Character" in i for i in issues), msg=str(issues))

    def test_gate4_rejects_legacy_multi_brigade_value(self) -> None:
        """Gate 4 rejects 'Multi' inside TargetSelector.brigades."""
        card_data = {
            "card_identifier": "test_g4",
            "sides": {
                "top": {
                    "abilities": [{
                        "ability_id": "legacy_multi",
                        "activation_mode": "immediate",
                        "effects": [{
                            "step": 1,
                            "action": "discard",
                            "destination": "discard_pile",
                            "target": {
                                "selection_mode": "manual_controller",
                                "zone_owner": "either",
                                "scope": ["in_play", "set_aside"],
                                "target_type": "card",
                                "brigades": ["Multi"],
                                "count": {"fixed_value": 1},
                            },
                        }],
                    }]
                }
            },
        }
        issues, _ = stage10.verify_card_logic(
            "test_g4",
            card_data,
            raw_abilities={"top": "Discard a multi-brigade card."},
        )
        self.assertTrue(any("Non-canonical target brigade 'Multi'" in i for i in issues), msg=str(issues))


class TestProductionDatasetSpotChecks(unittest.TestCase):
    """Verifies exported production cards_logic.json against REG targeting & multi_brigade invariants."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.logic = json.loads((BASE_DIR / "data" / "dist" / "cards_logic.json").read_text(encoding="utf-8"))
        cls.ext_cards = json.loads(
            (BASE_DIR / "data" / "cards_extended_with_ordir_fuzzy.json").read_text(encoding="utf-8")
        )["cards"]

    def test_alexander_the_great_full_ast(self) -> None:
        """Alexander the Great (-213074732) conforms to REG targeting, self-alignment, and multi_brigade."""
        alex = self.logic["-213074732"]["sides"]["top"]["abilities"]
        by_id = {ab["ability_id"]: ab for ab in alex}

        fs_tgt = by_id["first_strike"]["effects"][0]["target"]
        self.assertEqual(fs_tgt["target_type"], "evil_character")
        self.assertEqual(fs_tgt["alignment"], "evil")

        take_tgt = by_id["take_city_or_artifact"]["effects"][0]["target"]
        self.assertEqual(take_tgt["scope"], ["in_play", "set_aside"])
        self.assertEqual(take_tgt["zone_owner"], "either")
        self.assertEqual({b["target_type"] for b in take_tgt["any_of"]}, {"city", "artifact"})

        disc_tgt = by_id["discard_multi_brigade"]["effects"][0]["target"]
        self.assertEqual(disc_tgt["scope"], ["in_play", "set_aside"])
        self.assertEqual(disc_tgt["zone_owner"], "either")
        self.assertEqual(disc_tgt["brigades"], [])
        self.assertEqual(disc_tgt["state_filters"], ["multi_brigade"])

        wd_eff = by_id["withdraw_if_discarded"]["effects"][0]
        self.assertEqual(wd_eff["destination"], "territory")
        self.assertEqual(wd_eff["target"]["scope"], ["battle"])
        self.assertEqual(wd_eff["target"]["target_type"], "evil_character")
        self.assertEqual(wd_eff["target"]["alignment"], "evil")

        band_tgt = by_id["band_to_greek_warrior"]["effects"][0]["target"]
        self.assertIn("Warrior", band_tgt["classes"])
        self.assertIn("Greek", band_tgt["identifiers"])

    def test_zero_legacy_multi_brigades_and_all_multibrigade_cards_covered(self) -> None:
        """No production selector uses brigades=['Multi'], and all multi-brigade cards use state_filters."""
        def walk_selectors(obj):
            if isinstance(obj, dict):
                if "brigades" in obj or "state_filters" in obj:
                    yield obj
                for v in obj.values():
                    yield from walk_selectors(v)
            elif isinstance(obj, list):
                for v in obj:
                    yield from walk_selectors(v)

        legacy_hits = []
        for cid, clog in self.logic.items():
            for sel in walk_selectors(clog):
                if any(str(b).strip().lower() == "multi" for b in (sel.get("brigades") or [])):
                    legacy_hits.append(cid)
        self.assertEqual(legacy_hits, [])

        for card in self.ext_cards:
            cid = str(card["Id"])
            for sname, sd in (card.get("CardSides") or {}).items():
                if not isinstance(sd, dict):
                    continue
                sa = sd.get("SpecialAbility") or ""
                if re.search(r"\bmulti[\s-]?brigade\b", sa, re.I):
                    card_log = self.logic.get(cid, {})
                    has_mb = any(
                        "multi_brigade" in (sel.get("state_filters") or [])
                        for sel in walk_selectors(card_log)
                    )
                    self.assertTrue(has_mb, msg=f"Card {cid} ({sd.get('Name')}) missing state_filters=['multi_brigade']")


if __name__ == "__main__":
    unittest.main()

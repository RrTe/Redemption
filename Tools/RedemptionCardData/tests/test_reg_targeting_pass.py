"""Regression tests for the REG v11.1.0 Targeting Pass (Points 1, 2, and 3).

Covers:
1. Playing-surface default scope (['in_play', 'set_aside']) vs explicit 'in play'
   (['in_play']) and verb-specific defaults (REG v11.1.0 lines 404-408, 445-480).
2. Indefinite private-zone ownership ('a/an/any/either <private zone>' -> 'either')
   with multi-clause false-positive protection (REG v11.1.0 lines 482-484).
3. Name = Identifier ORDIR promotion and singular own-name self-targeting
   vs preserved duplicate/multi-card/exclude titles (REG v11.1.0 lines 412-435).
"""

from __future__ import annotations

import importlib.util
import json
import sys
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional

BASE_DIR = Path(__file__).resolve().parent.parent
sys.path.append(str(BASE_DIR))
sys.path.append(str(BASE_DIR / "scripts"))

from models.enums import ActionVerb, Zone
from models.logic.target_selector import TargetSelector
from scripts.utils.reg_targeting import PLAYING_SURFACE_SCOPE, VERB_DEFAULT_SCOPES
from scripts.utils.target_parser import build_target_selector
from scripts.utils.x_identifier_parser import parse_x_identifier_calculation


def _load_script_module(mod_name: str, rel_path: str) -> Any:
    """Loads a numbered pipeline script cleanly as an importable module.

    Args:
        mod_name: Synthetic module name for registration.
        rel_path: Repository-relative script path.

    Returns:
        Imported Python module object.
    """
    spec = importlib.util.spec_from_file_location(mod_name, BASE_DIR / rel_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_STAGE08 = _load_script_module("stage08_reg_target", "scripts/08_parse_abilities.py")
_STAGE10 = _load_script_module("stage10_reg_target", "scripts/10_verify_logic.py")

DIST_LOGIC_PATH = BASE_DIR / "data" / "dist" / "cards_logic.json"


def _card_payload(
    *,
    ability_id: str = "test_ab",
    activation_mode: str = "immediate",
    conditions: Optional[List[Dict[str, Any]]] = None,
    costs: Optional[List[Dict[str, Any]]] = None,
    effects: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Builds a minimal raw card logic dict suitable for Stage 10 verification.

    Args:
        ability_id: Identifier for the synthetic ability.
        activation_mode: Activation mode string.
        conditions: Optional list of serialized ConditionExpression dicts.
        costs: Optional list of serialized ActionEffect dicts.
        effects: Optional list of serialized ActionEffect dicts.

    Returns:
        Minimal serialized CardLogic dictionary under the 'top' side.
    """
    return {
        "card_identifier": "TEST_REG_PASS",
        "sides": {
            "top": {
                "abilities": [
                    {
                        "ability_id": ability_id,
                        "activation_mode": activation_mode,
                        "conditions": conditions or [],
                        "costs": costs or [],
                        "effects": effects or [],
                    }
                ]
            }
        },
    }


def _find_effect(
    card_entry: Dict[str, Any],
    ability_id: str,
    action: Optional[str] = None,
    step: Optional[int] = None,
    side: Optional[str] = None,
) -> Dict[str, Any]:
    """Locates an effect or cost step within a serialized cards_logic.json entry.

    Args:
        card_entry: Serialized card entry from data/dist/cards_logic.json.
        ability_id: Target ability_id to inspect.
        action: Optional ActionVerb string filter.
        step: Optional 1-based step number filter.
        side: Optional side key filter; searches all sides when omitted.

    Returns:
        Matching serialized step dictionary.
    """
    sides_to_scan = (
        [card_entry["sides"][side]]
        if side is not None
        else list(card_entry.get("sides", {}).values())
    )
    for side_data in sides_to_scan:
        for ab in side_data.get("abilities", []):
            if ab["ability_id"] != ability_id:
                continue
            for item in list(ab.get("costs") or []) + list(ab.get("effects") or []):
                if (action is None or item.get("action") == action) and (
                    step is None or item.get("step") == step
                ):
                    return item
    raise AssertionError(f"Effect not found: ability={ability_id}, action={action}, step={step}")


class TestPoint1DefaultAndVerbScopes(unittest.TestCase):
    """Tests Point 1: playing-surface default vs explicit 'in play' and verb defaults."""

    cards_logic: Dict[str, Any]

    @classmethod
    def setUpClass(cls) -> None:
        """Loads exported cards_logic.json once for dataset invariant checks."""
        cls.cards_logic = json.loads(DIST_LOGIC_PATH.read_text(encoding="utf-8"))

    def test_stage08_playing_surface_default_vs_explicit_in_play(self) -> None:
        """Stage 08 defaults playing-surface targets to [in_play, set_aside] and honors 'in play'."""
        expected_surface = list(PLAYING_SURFACE_SCOPE)
        self.assertEqual(build_target_selector("an evil character").scope, expected_surface)
        self.assertEqual(build_target_selector("an evil character in play").scope, [Zone.IN_PLAY])

        logic_unrestricted, err1 = _STAGE08.parse_side_ability("Test", "top", "Discard an evil Hero.")
        self.assertIsNone(err1)
        assert logic_unrestricted is not None
        self.assertEqual(logic_unrestricted.abilities[0].effects[0].target.scope, expected_surface)

        logic_explicit, err2 = _STAGE08.parse_side_ability(
            "Test", "top", "Discard an evil Hero in play."
        )
        self.assertIsNone(err2)
        assert logic_explicit is not None
        self.assertEqual(logic_explicit.abilities[0].effects[0].target.scope, [Zone.IN_PLAY])

    def test_stage08_x_count_and_verb_specific_defaults(self) -> None:
        """Stage 08 honors REG verb defaults and X-count playing-surface vs explicit 'in play'."""
        x_surface = parse_x_identifier_calculation("X = # of Demons")
        self.assertIsNotNone(x_surface)
        assert x_surface is not None and x_surface.selector is not None
        self.assertEqual(x_surface.selector.scope, list(PLAYING_SURFACE_SCOPE))

        x_explicit = parse_x_identifier_calculation("X = # of Demons in play")
        self.assertIsNotNone(x_explicit)
        assert x_explicit is not None and x_explicit.selector is not None
        self.assertEqual(x_explicit.selector.scope, [Zone.IN_PLAY])

        band_logic, _ = _STAGE08.parse_side_ability("Test", "top", "May band to a Prophet.")
        assert band_logic is not None
        self.assertEqual(
            band_logic.abilities[0].effects[0].target.scope,
            list(VERB_DEFAULT_SCOPES[ActionVerb.BAND]),
        )

        add_battle_logic, _ = _STAGE08.parse_side_ability(
            "Test", "top", "You may add an evil Hero to battle."
        )
        assert add_battle_logic is not None
        self.assertEqual(
            add_battle_logic.abilities[0].effects[0].target.scope,
            list(VERB_DEFAULT_SCOPES[ActionVerb.ADD_TO_BATTLE]),
        )

        paralyze_logic, _ = _STAGE08.parse_side_ability("Test", "top", "Cannot be blocked by a Hero.")
        assert paralyze_logic is not None
        self.assertEqual(
            paralyze_logic.abilities[0].effects[0].target.scope,
            list(VERB_DEFAULT_SCOPES[ActionVerb.PARALYZE]),
        )

        withdraw_logic, _ = _STAGE08.parse_side_ability("Test", "top", "Withdraw a Hero.")
        assert withdraw_logic is not None
        self.assertEqual(
            withdraw_logic.abilities[0].effects[0].target.scope,
            list(VERB_DEFAULT_SCOPES[ActionVerb.WITHDRAW]),
        )

        artifact_logic, _ = _STAGE08.parse_side_ability("Test", "top", "Activate an artifact.")
        assert artifact_logic is not None
        self.assertEqual(
            artifact_logic.abilities[0].effects[0].target.scope,
            list(VERB_DEFAULT_SCOPES[ActionVerb.ACTIVATE_ARTIFACT]),
        )
        self.assertEqual(VERB_DEFAULT_SCOPES[ActionVerb.SET_ASIDE], (Zone.IN_PLAY,))

    def test_stage10_scope_gates(self) -> None:
        """Stage 10 enforces playing-surface defaults, explicit 'in play', set-aside, and band rules."""
        bare_discard = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "discard",
                    "destination": "discard_pile",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "opponent",
                        "scope": ["in_play"],
                        "target_type": "hero",
                        "count": {"fixed_value": 1},
                    },
                }
            ]
        )
        issues_bare, _ = _STAGE10.verify_card_logic(
            "T_BARE_IP", bare_discard, raw_abilities={"top": "Discard a Hero."}
        )
        self.assertTrue(any("playing-surface" in i for i in issues_bare), issues_bare)

        issues_explicit, _ = _STAGE10.verify_card_logic(
            "T_EXPL_IP", bare_discard, raw_abilities={"top": "Discard a Hero in play."}
        )
        self.assertEqual(issues_explicit, [])

        bad_set_aside = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "set-aside",
                    "destination": "set_aside",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["set_aside"],
                        "target_type": "hero",
                        "count": {"fixed_value": 1},
                    },
                }
            ]
        )
        issues_sa, _ = _STAGE10.verify_card_logic(
            "T_SA_SELF", bad_set_aside, raw_abilities={"top": "Set aside a Hero."}
        )
        self.assertTrue(any("set-aside action targets set_aside" in i for i in issues_sa), issues_sa)

        bad_band = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "band",
                    "destination": "battle",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["in_play", "territory"],
                        "target_type": "hero",
                        "count": {"fixed_value": 1},
                    },
                }
            ]
        )
        issues_band, _ = _STAGE10.verify_card_logic(
            "T_BAD_BAND", bad_band, raw_abilities={"top": "May band to a Hero."}
        )
        self.assertTrue(any("Band action includes 'in_play'" in i for i in issues_band), issues_band)

    def test_production_spot_checks_point1(self) -> None:
        """Verifies Point 1 scopes across representative cards in data/dist/cards_logic.json."""
        self.assertEqual(
            _find_effect(self.cards_logic["-622696180"], "bounce_evil_card", "bounce")["target"]["scope"],
            ["in_play", "set_aside"],
        )
        self.assertEqual(
            _find_effect(self.cards_logic["266388578"], "underdeck_evil_giant", "underdeck")["target"]["scope"],
            ["in_play", "set_aside"],
        )
        self.assertEqual(
            self.cards_logic["-1860747907"]["sides"]["top"]["abilities"][2]["effects"][0]["target"]["scope"],
            ["in_play", "set_aside"],
        )
        self.assertEqual(
            _find_effect(self.cards_logic["777991169"], "ab_1_underdeck_demon_instead", "underdeck")["target"]["scope"],
            ["battle"],
        )


class TestPoint2PrivateZoneEitherOwner(unittest.TestCase):
    """Tests Point 2: zone_owner='either' on indefinite private zones without false positives."""

    cards_logic: Dict[str, Any]

    @classmethod
    def setUpClass(cls) -> None:
        """Loads exported cards_logic.json once for dataset spot checks."""
        cls.cards_logic = json.loads(DIST_LOGIC_PATH.read_text(encoding="utf-8"))

    def test_stage08_indefinite_private_zone_resolves_to_either(self) -> None:
        """Stage 08 maps 'a/an/any/either <private zone>' to zone_owner='either'."""
        self.assertEqual(build_target_selector("an evil card from a discard pile").zone_owner, "either")
        self.assertEqual(build_target_selector("all cards in a discard pile").zone_owner, "either")

        ab_colon = _STAGE08.parse_colon_clause(
            "Reveal the top 6 cards of a deck: Take a * card.",
            1,
        )
        self.assertIsNotNone(ab_colon)
        assert ab_colon is not None
        self.assertEqual(ab_colon.effects[0].target.zone_owner, "either")
        self.assertEqual(ab_colon.effects[0].target.scope, [Zone.DECK])

    def test_stage10_private_zone_gate_tp_and_fp_suppression(self) -> None:
        """Stage 10 flags missing 'either' on indefinite private zones and skips FPs."""
        bad_payload = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "banish",
                    "destination": "banish_pile",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["discard_pile"],
                        "target_type": "card",
                        "count": {"fixed_value": 1},
                    },
                }
            ]
        )
        issues_tp, _ = _STAGE10.verify_card_logic(
            "T_P2_TP",
            bad_payload,
            raw_abilities={"top": "Banish an evil card from a discard pile."},
        )
        self.assertTrue(any("expected 'either'" in i for i in issues_tp), issues_tp)

        # Multi-clause FP: draw/take from deck alongside separate indefinite look of a deck
        fp_take_payload = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "take",
                    "destination": "hand",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["deck"],
                        "target_type": "fortress",
                        "count": {"fixed_value": 1},
                    },
                }
            ]
        )
        issues_fp1, _ = _STAGE10.verify_card_logic(
            "T_P2_FP1",
            fp_take_payload,
            raw_abilities={
                "top": "Take a Fortress from deck. You may look at the top card of a deck."
            },
        )
        self.assertEqual(issues_fp1, [])

        # Multi-clause FP: default resurrect from own discard pile alongside banish from a discard pile
        fp_res_payload = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "resurrect",
                    "destination": "territory",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["discard_pile"],
                        "target_type": "hero",
                        "count": {"fixed_value": 1},
                    },
                }
            ]
        )
        issues_fp2, _ = _STAGE10.verify_card_logic(
            "T_P2_FP2",
            fp_res_payload,
            raw_abilities={"top": "Banish an evil card from a discard pile to resurrect a meek Hero."},
        )
        self.assertEqual(issues_fp2, [])

    def test_production_spot_checks_point2(self) -> None:
        """Verifies Point 2 zone_owner corrections and preserved controller abilities in dist."""
        # Converted to 'either'
        self.assertEqual(
            _find_effect(self.cards_logic["-622696180"], "play_lost_soul_from_deck", "play")["target"]["zone_owner"],
            "either",
        )
        self.assertEqual(
            _find_effect(self.cards_logic["-417021506"], "reserve_dominant_discard_hero", step=1)["target"]["zone_owner"],
            "either",
        )
        self.assertEqual(
            _find_effect(self.cards_logic["-744698673"], "ab_1_banish", "banish")["target"]["zone_owner"],
            "either",
        )
        self.assertEqual(
            self.cards_logic["1513746253"]["sides"]["top"]["abilities"][0]["conditions"][0]["selector"]["zone_owner"],
            "either",
        )
        for step_num in (2, 3, 4):
            self.assertEqual(
                _find_effect(self.cards_logic["-709968123"], "confusion_name_and_banish", step=step_num)["target"]["zone_owner"],
                "either",
            )
        self.assertEqual(
            _find_effect(self.cards_logic["-1996401161"], "ee_take_card", "take")["target"]["zone_owner"],
            "either",
        )
        self.assertEqual(
            _find_effect(self.cards_logic["-1996401161"], "ee_add_to_battle", "add to battle")["target"]["zone_owner"],
            "either",
        )
        self.assertEqual(
            _find_effect(self.cards_logic["689915219"], "ab_1_context_scope", "look")["target"]["zone_owner"],
            "either",
        )

        # Preserved controller on non-indefinite clauses on the same card
        self.assertEqual(
            _find_effect(self.cards_logic["689915219"], "ab_2_draw", "draw")["target"]["zone_owner"],
            "controller",
        )
        self.assertEqual(
            _find_effect(self.cards_logic["1092494549"], "ability_1", "take")["target"]["zone_owner"],
            "controller",
        )
        self.assertEqual(
            _find_effect(self.cards_logic["467789114"], "banish_resurrect_band", "resurrect")["target"]["zone_owner"],
            "controller",
        )


class TestPoint3NameIdentifierAndSelfTargeting(unittest.TestCase):
    """Tests Point 3: Name = Identifier promotion and singular own-name self-targeting."""

    cards_logic: Dict[str, Any]

    @classmethod
    def setUpClass(cls) -> None:
        """Loads exported cards_logic.json and allowed ORDIR lookup once."""
        cls.cards_logic = json.loads(DIST_LOGIC_PATH.read_text(encoding="utf-8"))
        cls.allowed_ordir_lower = {
            str(x).strip().lower() for x in _STAGE10._get_allowed_selector_identifiers(None)
        } | {"emperor", "son of anak", "opponent", "capture"}

    def test_stage08_promotes_ordir_title_identifiers_and_preserves_patronymic(self) -> None:
        """Stage 08 promotes Name=Identifier nouns and keeps 'Phinehas, son of Eli' intact."""
        for phrase, expected_ident in (
            ("a Herod", "Herod"),
            ("a Pharaoh", "Pharaoh"),
            ("a Thief", "Thief"),
            ("a Roman Governor", "Roman Governor"),
            ("a Roman Emperor", "Roman Emperor"),
            ("a Son of Anak", "Son of Anak"),
        ):
            sel = build_target_selector(phrase)
            self.assertIn(expected_ident, sel.identifiers, phrase)
            self.assertEqual(sel.card_titles, [], phrase)

        ts_promoted = TargetSelector(target_type="character", card_titles=["Herod"])
        self.assertIn("Herod", ts_promoted.identifiers)
        self.assertEqual(ts_promoted.card_titles, [])

        from scripts.utils.target_parser import parse_target_classification_with_gender

        p_tt, _, _, p_idents, p_titles, _, _ = parse_target_classification_with_gender(
            "Phinehas, son of Eli"
        )
        self.assertIsNone(p_tt)
        self.assertEqual(p_titles, ["Phinehas, son of Eli"])
        self.assertEqual(p_idents, [])

    def test_stage10_rejects_ordir_in_titles_and_autoself_titles(self) -> None:
        """Stage 10 blocks ORDIR tokens in card_titles and card_titles on automatic_self."""
        from types import SimpleNamespace

        ordir_mock_sel = SimpleNamespace(
            target_type="character",
            identifiers=[],
            card_titles=["Son of Anak"],
            target_card_ids=[],
            selection_mode="manual_controller",
            stat_filters=[],
            any_of=[],
            used_by=None,
            exclude=None,
            count=None,
        )
        issues_ordir: List[str] = []
        _STAGE10._audit_selector_invariants(ordir_mock_sel, "test_ab", "top", issues_ordir)
        self.assertTrue(
            any("placed in card_titles instead of identifiers" in i for i in issues_ordir),
            issues_ordir,
        )

        self_with_title = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "protect",
                    "target": {
                        "selection_mode": "automatic_self",
                        "zone_owner": "controller",
                        "scope": ["in_play", "set_aside"],
                        "card_titles": ["Abel"],
                        "target_card_ids": ["-202604392"],
                    },
                }
            ]
        )
        issues_self, _ = _STAGE10.verify_card_logic(
            "T_P3_SELF",
            self_with_title,
            card_name="Abel",
            raw_abilities={"top": "Protect Abel from harm."},
        )
        self.assertTrue(
            any("automatic_self selector must not carry card_titles" in i for i in issues_self),
            issues_self,
        )

    def test_dataset_zero_ordir_in_titles_and_zero_autoself_titles(self) -> None:
        """Production cards_logic.json has 0 ORDIR titles and 0 automatic_self card_titles."""
        violations: List[str] = []

        def walk(node: Any, cid: str) -> None:
            if isinstance(node, dict):
                titles = node.get("card_titles") or []
                ids = node.get("target_card_ids") or []
                if node.get("selection_mode") == "automatic_self" and (titles or ids):
                    violations.append(f"{cid}: automatic_self with titles={titles} ids={ids}")
                for t in titles:
                    if str(t).strip().lower() in self.allowed_ordir_lower:
                        violations.append(f"{cid}: ORDIR title={t!r} in card_titles")
                for v in node.values():
                    walk(v, cid)
            elif isinstance(node, list):
                for item in node:
                    walk(item, cid)

        for cid, card in self.cards_logic.items():
            walk(card, cid)
        self.assertEqual(violations, [])

    def test_production_spot_checks_point3_self_vs_multi_card(self) -> None:
        """Verifies converted self-targets vs preserved multi-card/duplicate/exclude cases."""
        for cid, ab_id, act in (
            ("-202604392", "ab_1_cost_discard_to_protect", "protect"),
            ("-913520434", "ab_1_protect", "protect"),
            ("1395548722", "protect_daniel_from_animals", "protect"),
            ("1958587452", "simeon_di_protect_from_discard", "protect"),
            ("1186217632", "ab_1_cost_discard_to_discard", "discard"),
        ):
            tgt = _find_effect(self.cards_logic[cid], ab_id, act)["target"]
            self.assertEqual(tgt["selection_mode"], "automatic_self", (cid, ab_id))
            self.assertEqual(tgt["card_titles"], [], (cid, ab_id))
            self.assertEqual(tgt["target_card_ids"], [], (cid, ab_id))

        # used_by = "self"
        self.assertEqual(
            _find_effect(self.cards_logic["534006292"], "solomon_bottom_enhancements_cannot_be_negated")["target"]["used_by"],
            "self",
        )
        self.assertEqual(
            _find_effect(self.cards_logic["761540493"], "rabshakeh_protect_weapons")["target"]["used_by"],
            "self",
        )

        # Nabal: step 1 self-protect vs step 2 non-self block Abigail/David
        nabal_s1 = _find_effect(self.cards_logic["1110960924"], "nabal_protection_and_prevention", step=1)["target"]
        nabal_s2 = _find_effect(self.cards_logic["1110960924"], "nabal_protection_and_prevention", step=2)["target"]
        self.assertEqual(nabal_s1["selection_mode"], "automatic_self")
        self.assertEqual(nabal_s1["card_titles"], [])
        self.assertEqual(nabal_s2["selection_mode"], "automatic_all")
        self.assertEqual(nabal_s2["card_titles"], ["Abigail", "David"])

        # Hophni patronymic fix
        self.assertEqual(
            _find_effect(self.cards_logic["-1557246335"], "ab_1_band", "band")["target"]["card_titles"],
            ["Phinehas, son of Eli"],
        )

        # Preserved duplicate/multi-card/exclude titles
        self.assertEqual(
            _find_effect(self.cards_logic["-1271159358"], "ab_1_protect")["target"]["card_titles"],
            ["Vultures"],
        )
        self.assertEqual(
            _find_effect(self.cards_logic["887006037"], "ab_2_band")["target"]["card_titles"],
            ["Angry Mob"],
        )
        self.assertEqual(
            _find_effect(self.cards_logic["1561182758"], "zeresh_protect")["target"]["card_titles"],
            ["Zeresh", "Haman"],
        )
        self.assertEqual(
            _find_effect(self.cards_logic["-263324430"], "band_with_legion")["target"]["card_titles"],
            ["Legion"],
        )
        self.assertEqual(
            self.cards_logic["-115965648"]["sides"]["top"]["abilities"][0]["conditions"][0]["selector"]["card_titles"],
            ["Boaz"],
        )


if __name__ == "__main__":
    unittest.main()

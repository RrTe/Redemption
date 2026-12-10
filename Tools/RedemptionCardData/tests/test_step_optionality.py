"""Unit and regression tests for step-level optionality (effect.is_optional & optional_by)."""

from __future__ import annotations

import importlib.util
import json
import sys
import unittest
from pathlib import Path
from typing import Any, Dict, List

BASE_DIR = Path(__file__).resolve().parent.parent
sys.path.extend([str(BASE_DIR), str(BASE_DIR / "scripts")])

from models.enums import ActionVerb, ActivationMode, SelectionMode, Zone
from models.logic.ability import Ability
from models.logic.action_effect import ActionEffect
from models.logic.card_logic import CardSideLogic
from models.logic.dynamic_value import DynamicValue
from models.logic.target_selector import TargetSelector
from scripts.ability_decompiler import decompile_ability
from scripts.utils.step_optionality_helper import audit_side_step_optionality

_p8_spec = importlib.util.spec_from_file_location(
    "parse_abilities_mod", BASE_DIR / "scripts" / "08_parse_abilities.py"
)
assert _p8_spec and _p8_spec.loader
_p8_mod = importlib.util.module_from_spec(_p8_spec)
_p8_spec.loader.exec_module(_p8_mod)
parse_colon_clause = _p8_mod.parse_colon_clause

_v10_spec = importlib.util.spec_from_file_location(
    "verify_logic_mod_opt", BASE_DIR / "scripts" / "10_verify_logic.py"
)
assert _v10_spec and _v10_spec.loader
_v10_mod = importlib.util.module_from_spec(_v10_spec)
_v10_spec.loader.exec_module(_v10_mod)
verify_card_logic = _v10_mod.verify_card_logic

DIST_LOGIC_PATH = BASE_DIR / "data" / "dist" / "cards_logic.json"
DIST_CONSTANTS_PATH = BASE_DIR / "data" / "dist" / "ast_constants.json"


class TestStepOptionalityModelsAndPipeline(unittest.TestCase):
    """Tests ActionEffect optionality normalization, Stage 8 parsing, decompiler, and validator."""

    def test_action_effect_optional_by_inference_and_cleanup(self) -> None:
        """Infers optional_by from selection_mode/zone_owner and clears it when is_optional=False."""
        eff_opp = ActionEffect(
            step=1,
            action=ActionVerb.UNDERDECK,
            is_optional=True,
            target=TargetSelector(
                selection_mode=SelectionMode.MANUAL_OPPONENT,
                zone_owner="opponent",
                scope=[Zone.HAND],
                count=DynamicValue.from_int(1),
            ),
        )
        self.assertTrue(eff_opp.is_optional)
        self.assertEqual(eff_opp.optional_by, "opponent")

        eff_ctrl = ActionEffect(
            step=2,
            action=ActionVerb.UNDERDECK,
            is_optional=True,
            dependency="otherwise",
            target=TargetSelector(
                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                zone_owner="opponent",
                scope=[Zone.TERRITORY],
                count=DynamicValue.from_int(1),
            ),
        )
        self.assertEqual(eff_ctrl.optional_by, "controller")

        eff_both = ActionEffect(
            step=3,
            action=ActionVerb.DRAW,
            is_optional=True,
            optional_by="each player",  # type: ignore[arg-type]
            target=TargetSelector(
                selection_mode=SelectionMode.AUTOMATIC_NEXT,
                zone_owner="both",
                scope=[Zone.DECK],
                count=DynamicValue.from_int(1),
            ),
        )
        self.assertEqual(eff_both.optional_by, "both")

        eff_mandatory = ActionEffect(
            step=1,
            action=ActionVerb.DRAW,
            is_optional=False,
            optional_by="opponent",
            target=TargetSelector(
                selection_mode=SelectionMode.AUTOMATIC_NEXT,
                zone_owner="controller",
                scope=[Zone.DECK],
                count=DynamicValue.from_int(1),
            ),
        )
        self.assertFalse(eff_mandatory.is_optional)
        self.assertIsNone(eff_mandatory.optional_by)

    def test_stage08_colon_clause_distinguishes_pre_vs_post_colon_may(self) -> None:
        """Only marks step 2 optional when 'may' appears solely after the colon."""
        ab_post = parse_colon_clause(
            "Look at the top 3 cards of deck: You may discard 1 and underdeck the rest.",
            ability_idx=1,
        )
        assert ab_post is not None
        self.assertFalse(ab_post.is_optional)
        self.assertFalse(ab_post.effects[0].is_optional)
        self.assertTrue(ab_post.effects[1].is_optional)
        self.assertEqual(ab_post.effects[1].optional_by, "controller")
        self.assertFalse(ab_post.effects[2].is_optional)

        ab_pre = parse_colon_clause(
            "You may look at the top 3 cards of deck: Discard 1 and underdeck the rest.",
            ability_idx=2,
        )
        assert ab_pre is not None
        self.assertTrue(ab_pre.is_optional)
        self.assertFalse(ab_pre.effects[0].is_optional)
        self.assertFalse(ab_pre.effects[1].is_optional)

    def test_decompiler_renders_step_optionality_and_otherwise(self) -> None:
        """Synthesizes opponent/controller step optionality and otherwise without duplicate prefixes."""
        ab = Ability(
            ability_id="simeon_choice",
            activation_mode=ActivationMode.IMMEDIATE,
            is_optional=False,
            effects=[
                ActionEffect(
                    step=1,
                    action=ActionVerb.UNDERDECK,
                    destination=Zone.DECK,
                    destination_position="bottom",
                    is_optional=True,
                    optional_by="opponent",
                    target=TargetSelector(
                        selection_mode=SelectionMode.MANUAL_OPPONENT,
                        zone_owner="opponent",
                        scope=[Zone.HAND],
                        alignment="evil",
                        target_type="card",
                        count=DynamicValue.from_int(1),
                    ),
                ),
                ActionEffect(
                    step=2,
                    action=ActionVerb.UNDERDECK,
                    destination=Zone.DECK,
                    destination_position="bottom",
                    is_optional=True,
                    optional_by="controller",
                    dependency="otherwise",
                    target=TargetSelector(
                        selection_mode=SelectionMode.MANUAL_CONTROLLER,
                        zone_owner="opponent",
                        scope=[Zone.TERRITORY],
                        alignment="evil",
                        target_type="card",
                        count=DynamicValue.from_int(1),
                    ),
                ),
            ],
        )
        rendered = decompile_ability(ab)
        self.assertIn("Opponent may underdeck", rendered)
        self.assertIn("otherwise you may underdeck", rendered)
        self.assertNotIn("You may You may", rendered)

    def test_validator_rejects_broken_step_optionality_patterns(self) -> None:
        """Catches orphaned otherwise, ability.is_optional on otherwise, missing step flags, and split clauses."""
        raw_simeon = (
            "Opponent may underdeck an evil card from hand. "
            "If they do not, you may underdeck an evil card in their territory."
        )

        # 1. Missing step-level is_optional on both steps
        broken_side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="simeon_broken",
                    activation_mode=ActivationMode.IMMEDIATE,
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.UNDERDECK,
                            destination=Zone.DECK,
                            destination_position="bottom",
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_OPPONENT,
                                zone_owner="opponent",
                                scope=[Zone.HAND],
                                alignment="evil",
                                target_type="card",
                                count=DynamicValue.from_int(1),
                            ),
                        ),
                        ActionEffect(
                            step=2,
                            action=ActionVerb.UNDERDECK,
                            destination=Zone.DECK,
                            destination_position="bottom",
                            dependency="otherwise",
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="opponent",
                                scope=[Zone.TERRITORY],
                                alignment="evil",
                                target_type="card",
                                count=DynamicValue.from_int(1),
                            ),
                        ),
                    ],
                )
            ]
        )
        issues = audit_side_step_optionality(broken_side, "top", raw_simeon)
        self.assertTrue(any("ability.is_optional=True" in i for i in issues), issues)
        self.assertTrue(any("optional_by='opponent'" in i for i in issues), issues)
        self.assertTrue(any("lacks is_optional=True" in i for i in issues), issues)

        # 2. Split into two unrelated abilities without dependency='otherwise'
        split_side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="opp_only",
                    activation_mode=ActivationMode.IMMEDIATE,
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.UNDERDECK,
                            destination=Zone.DECK,
                            destination_position="bottom",
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_OPPONENT,
                                zone_owner="opponent",
                                scope=[Zone.HAND],
                                alignment="evil",
                                target_type="card",
                                count=DynamicValue.from_int(1),
                            ),
                        )
                    ],
                ),
                Ability(
                    ability_id="ctrl_only",
                    activation_mode=ActivationMode.IMMEDIATE,
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.UNDERDECK,
                            destination=Zone.DECK,
                            destination_position="bottom",
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="opponent",
                                scope=[Zone.TERRITORY],
                                alignment="evil",
                                target_type="card",
                                count=DynamicValue.from_int(1),
                            ),
                        )
                    ],
                ),
            ]
        )
        split_issues = audit_side_step_optionality(split_side, "top", raw_simeon)
        self.assertTrue(any("dependency='otherwise'" in i for i in split_issues), split_issues)

        # 3. Orphaned dependency='otherwise' on step 1
        orphan_side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="orphan_ab",
                    activation_mode=ActivationMode.IMMEDIATE,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.DRAW,
                            destination=Zone.HAND,
                            dependency="otherwise",
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_NEXT,
                                zone_owner="controller",
                                scope=[Zone.DECK],
                                count=DynamicValue.from_int(1),
                            ),
                        )
                    ],
                )
            ]
        )
        orphan_issues = audit_side_step_optionality(orphan_side, "top", "Draw 1.")
        self.assertTrue(any("Orphaned dependency='otherwise'" in i for i in orphan_issues), orphan_issues)

        # 4. Contradictory optional_by vs selection_mode
        contradict_side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="mismatch_actor",
                    activation_mode=ActivationMode.IMMEDIATE,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.DISCARD,
                            destination=Zone.DISCARD_PILE,
                            is_optional=True,
                            optional_by="controller",
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_OPPONENT,
                                zone_owner="opponent",
                                scope=[Zone.HAND],
                                count=DynamicValue.from_int(1),
                            ),
                        )
                    ],
                )
            ]
        )
        mismatch_issues = audit_side_step_optionality(contradict_side, "top", "Opponent may discard a card from hand.")
        self.assertTrue(any("expected 'opponent'" in i for i in mismatch_issues), mismatch_issues)

    def test_verify_card_logic_accepts_valid_simeon_ast(self) -> None:
        """Accepts Simeon's corrected step-optional AST with zero Stage 10 issues."""
        card_data = {
            "card_identifier": "1879251674",
            "sides": {
                "top": {
                    "abilities": [
                        {
                            "ability_id": "simeon_vengeful_underdeck_choice",
                            "activation_mode": "immediate",
                            "is_optional": False,
                            "effects": [
                                {
                                    "step": 1,
                                    "action": "underdeck",
                                    "destination": "deck",
                                    "destination_position": "bottom",
                                    "is_optional": True,
                                    "optional_by": "opponent",
                                    "dependency": "always",
                                    "target": {
                                        "selection_mode": "manual_opponent",
                                        "zone_owner": "opponent",
                                        "scope": ["hand"],
                                        "alignment": "evil",
                                        "target_type": "card",
                                        "count": {"fixed_value": 1},
                                    },
                                },
                                {
                                    "step": 2,
                                    "action": "underdeck",
                                    "destination": "deck",
                                    "destination_position": "bottom",
                                    "is_optional": True,
                                    "optional_by": "controller",
                                    "dependency": "otherwise",
                                    "target": {
                                        "selection_mode": "manual_controller",
                                        "zone_owner": "opponent",
                                        "scope": ["territory"],
                                        "alignment": "evil",
                                        "target_type": "card",
                                        "count": {"fixed_value": 1},
                                    },
                                },
                            ],
                        }
                    ]
                }
            },
        }
        issues, compiled = verify_card_logic(
            "1879251674",
            card_data,
            side_types={"top": "Hero"},
            raw_abilities={
                "top": "Opponent may underdeck an evil card from hand. If they do not, you may underdeck an evil card in their territory."
            },
        )
        self.assertEqual(issues, [], f"Expected zero issues, got: {issues}")
        assert compiled is not None
        effs = compiled["sides"]["top"]["abilities"][0]["effects"]
        self.assertTrue(effs[0]["is_optional"])
        self.assertEqual(effs[0]["optional_by"], "opponent")
        self.assertTrue(effs[1]["is_optional"])
        self.assertEqual(effs[1]["optional_by"], "controller")


class TestStepOptionalityDistRegressions(unittest.TestCase):
    """Validates exported data/dist/cards_logic.json and ast_constants.json regressions."""

    cards_logic: Dict[str, Any] = {}
    ast_constants: Dict[str, Any] = {}

    @classmethod
    def setUpClass(cls) -> None:
        """Loads production dist exports once for all regression checks."""
        with DIST_LOGIC_PATH.open("r", encoding="utf-8") as f:
            cls.cards_logic = json.load(f)
        with DIST_CONSTANTS_PATH.open("r", encoding="utf-8") as f:
            cls.ast_constants = json.load(f)

    def _get_ability(self, card_id: str, side: str, ability_id: str) -> Dict[str, Any]:
        abilities: List[Dict[str, Any]] = self.cards_logic[card_id]["sides"][side]["abilities"]
        return next(ab for ab in abilities if ab["ability_id"] == ability_id)

    def test_ast_constants_exports_optional_actors(self) -> None:
        """ast_constants.json must expose canonical optional_actors."""
        self.assertEqual(self.ast_constants.get("optional_actors"), ["controller", "opponent", "both"])

    def test_simeon_the_vengeful_step_optionality(self) -> None:
        """Simeon, the Vengeful (1879251674) must model opponent step 1 and controller step 2 as optional."""
        ab = self._get_ability("1879251674", "top", "simeon_vengeful_underdeck_choice")
        self.assertFalse(ab["is_optional"])
        step1, step2 = ab["effects"][0], ab["effects"][1]
        self.assertTrue(step1["is_optional"])
        self.assertEqual(step1["optional_by"], "opponent")
        self.assertEqual(step1["dependency"], "always")
        self.assertEqual(step1["target"]["selection_mode"], "manual_opponent")

        self.assertTrue(step2["is_optional"])
        self.assertEqual(step2["optional_by"], "controller")
        self.assertEqual(step2["dependency"], "otherwise")
        self.assertEqual(step2["target"]["selection_mode"], "manual_controller")

        band_ab = self._get_ability("1879251674", "top", "simeon_vengeful_band_levi")
        self.assertTrue(band_ab["is_optional"])

    def test_plague_of_boils_non_manual_opponent_optional_step(self) -> None:
        """Plague of Boils (-1263084954) must attribute top-5 mill optionality to opponent on automatic_next."""
        ab = self._get_ability("-1263084954", "top", "plague_of_boils_loc_opponent_choice")
        self.assertFalse(ab["is_optional"])
        s1, s2, s3 = ab["effects"]
        self.assertEqual(s1["target"]["selection_mode"], "automatic_next")
        self.assertTrue(s1["is_optional"])
        self.assertEqual(s1["optional_by"], "opponent")
        self.assertTrue(s2["is_optional"])
        self.assertEqual(s2["optional_by"], "controller")
        self.assertFalse(s3["is_optional"])
        self.assertEqual(s3["dependency"], "otherwise")

    def test_hired_sword_mixed_mandatory_and_optional_steps(self) -> None:
        """Hired Sword (-1751226877) must keep negate mandatory, opponent discard optional, and controller draw optional."""
        ab = self._get_ability("-1751226877", "top", "negate_opponent_card")
        self.assertFalse(ab["is_optional"])
        s1, s2, s3, s4 = ab["effects"]
        self.assertFalse(s1["is_optional"])
        self.assertEqual(s1["target"]["selection_mode"], "manual_controller")
        self.assertTrue(s2["is_optional"])
        self.assertEqual(s2["optional_by"], "opponent")
        self.assertFalse(s3["is_optional"])
        self.assertTrue(s4["is_optional"])
        self.assertEqual(s4["optional_by"], "controller")
        self.assertEqual(s4["dependency"], "otherwise")

    def test_forbidden_marriage_you_may_otherwise_mandatory(self) -> None:
        """Forbidden Marriage (702211849) must keep ability mandatory with step 1 optional and step 2 mandatory."""
        ab = self._get_ability("702211849", "top", "forbidden_marriage_discard_or_negate")
        self.assertFalse(ab["is_optional"])
        s1, s2 = ab["effects"]
        self.assertTrue(s1["is_optional"])
        self.assertEqual(s1["optional_by"], "controller")
        self.assertFalse(s2["is_optional"])
        self.assertEqual(s2["dependency"], "otherwise")

    def test_previously_split_opponent_may_cards_are_merged(self) -> None:
        """Ahaz, Dan, Ephraim, Judith, Levi, Ten Virgins, Tribute to Assyria must use integrated otherwise branches."""
        expected = [
            ("968734370", "top", "opponent_discard_human_or_protect_meek_ls", False),
            ("-2105699545", "top", "opponent_underdeck_or_protect_sons_of_jacob", False),
            ("-302089536", "top", "opponent_underdeck_or_reserve_evil", True),
            ("-293124111", "top", "opponent_banish_or_protect_edomites", False),
            ("-637060769", "top", "opponent_underdeck_or_discard_reserve", True),
            ("920915608", "shared", "ten_virgins_reserve_or_restrict", False),
            ("-1069775278", "top", "tribute_to_assyria_give_or_play", True),
            ("1718959310", "top", "opponent_underdeck_or_negate_evil_characters", False),
            ("-1897191486", "top", "trembling_demon_roots_ability", False),
        ]
        for cid, side, ab_id, second_opt in expected:
            ab = self._get_ability(cid, side, ab_id)
            self.assertFalse(ab["is_optional"], f"{cid}.{ab_id} ability.is_optional must be False")
            s1, s2 = ab["effects"][0], ab["effects"][1]
            self.assertTrue(s1["is_optional"], f"{cid}.{ab_id} step 1 must be optional")
            self.assertEqual(s1["optional_by"], "opponent", f"{cid}.{ab_id} step 1 optional_by must be opponent")
            self.assertEqual(s2["dependency"], "otherwise", f"{cid}.{ab_id} step 2 must have dependency='otherwise'")
            self.assertEqual(s2["is_optional"], second_opt, f"{cid}.{ab_id} step 2 is_optional mismatch")
            if second_opt:
                self.assertEqual(s2["optional_by"], "controller")
            else:
                self.assertNotIn("optional_by", s2)


if __name__ == "__main__":
    unittest.main()

"""Regression tests for generic protect-other, static ongoing negate, and reveal-colon-if sanitizers."""

from __future__ import annotations

import json
import unittest
from pathlib import Path

from models.enums import (
    ActionVerb,
    ActivationMode,
    ConditionType,
    Duration,
    ModifierType,
    SelectionMode,
    Zone,
)
from models.logic.ability import Ability
from models.logic.action_effect import ActionEffect
from models.logic.card_logic import CardSideLogic
from models.logic.condition_expression import ConditionExpression
from models.logic.dynamic_value import DynamicValue
from models.logic.modifier import Modifier
from models.logic.target_selector import TargetSelector
from rules.effect_payload_rules import (
    sanitize_count_comparison_selector_count,
    sanitize_protect_other_exclude_self,
    sanitize_reveal_colon_if_step_conditions,
    sanitize_static_ongoing_negate,
)

BASE_DIR = Path(__file__).resolve().parent.parent
CARDS_LOGIC_PATH = BASE_DIR / "data" / "dist" / "cards_logic.json"


class TestProtectOtherExcludeSelf(unittest.TestCase):
    """Tests for ``sanitize_protect_other_exclude_self``."""

    def test_sets_exclude_self_when_other_in_target_clause(self) -> None:
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="protect_other",
                    activation_mode=ActivationMode.STATIC,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.PROTECT,
                            effect_type="ongoing",
                            duration=Duration.PERMANENT,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.HAND, Zone.TERRITORY],
                                target_type="card",
                                alignment="evil",
                                exclude_self=False,
                            ),
                        )
                    ],
                )
            ]
        )
        changed = sanitize_protect_other_exclude_self(
            side,
            "Protect hand and other evil cards in territory from opponents' good cards.",
        )
        self.assertTrue(changed)
        self.assertTrue(side.abilities[0].effects[0].target.exclude_self)

    def test_ignores_other_after_from_clause(self) -> None:
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="protect_from_other",
                    activation_mode=ActivationMode.STATIC,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.PROTECT,
                            effect_type="ongoing",
                            duration=Duration.PERMANENT,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="opponent",
                                scope=[Zone.IN_PLAY],
                                target_type="hero",
                                exclude_self=False,
                            ),
                        )
                    ],
                )
            ]
        )
        changed = sanitize_protect_other_exclude_self(
            side,
            "While occupied, protect opponent's Heroes from other Heroes.",
        )
        self.assertFalse(changed)
        self.assertFalse(side.abilities[0].effects[0].target.exclude_self)

    def test_ignores_protect_abilities_on_other_cards(self) -> None:
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="protect_after_negate_protect",
                    activation_mode=ActivationMode.IMMEDIATE,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.PROTECT,
                            effect_type="ongoing",
                            duration=Duration.PERMANENT,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                                target_type="lost_soul",
                                exclude_self=False,
                            ),
                        )
                    ],
                )
            ]
        )
        changed = sanitize_protect_other_exclude_self(
            side,
            "Negate protect abilities on other cards. Opponent may discard their human. If they do not, protect meek Lost Souls from rescue.",
        )
        self.assertFalse(changed)
        self.assertFalse(side.abilities[0].effects[0].target.exclude_self)

    def test_ignores_other_player_qualifier(self) -> None:
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="protect_other_player",
                    activation_mode=ActivationMode.STATIC,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.PROTECT,
                            effect_type="ongoing",
                            duration=Duration.PERMANENT,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="opponent",
                                scope=[Zone.HAND],
                                target_type="card",
                                exclude_self=False,
                            ),
                        )
                    ],
                )
            ]
        )
        changed = sanitize_protect_other_exclude_self(
            side,
            "Protect other player's hand from discard.",
        )
        self.assertFalse(changed)
        self.assertFalse(side.abilities[0].effects[0].target.exclude_self)

    def test_preserves_second_branch_when_first_already_excludes_self(self) -> None:
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="protect_mixed",
                    activation_mode=ActivationMode.IMMEDIATE,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.PROTECT,
                            effect_type="ongoing",
                            duration=Duration.PERMANENT,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.TERRITORY],
                                target_type="card",
                                exclude_self=True,
                            ),
                        ),
                        ActionEffect(
                            step=2,
                            action=ActionVerb.PROTECT,
                            effect_type="ongoing",
                            duration=Duration.PERMANENT,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.SET_ASIDE],
                                target_type="fortress",
                                exclude_self=False,
                            ),
                        ),
                    ],
                )
            ]
        )
        changed = sanitize_protect_other_exclude_self(
            side,
            "Protect your other orange Gospel cards in territories and evil N.T. Fortresses in set-aside area from good cards.",
        )
        self.assertFalse(changed)
        self.assertTrue(side.abilities[0].effects[0].target.exclude_self)
        self.assertFalse(side.abilities[0].effects[1].target.exclude_self)


class TestStaticOngoingNegate(unittest.TestCase):
    """Tests for ``sanitize_static_ongoing_negate``."""

    def test_converts_unconditional_manual_instant_negate_to_static_ongoing(self) -> None:
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="negate_all_heroes",
                    activation_mode=ActivationMode.MANUALLY_TRIGGERED,
                    is_optional=False,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.NEGATE,
                            effect_type="instant",
                            duration=Duration.INSTANT,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="opponent",
                                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                                target_type="hero",
                            ),
                        )
                    ],
                )
            ]
        )
        changed = sanitize_static_ongoing_negate(side)
        self.assertTrue(changed)
        ab = side.abilities[0]
        self.assertEqual(ab.activation_mode, ActivationMode.STATIC)
        self.assertEqual(ab.effects[0].effect_type, "ongoing")
        self.assertEqual(ab.effects[0].duration, Duration.PERMANENT)

    def test_skips_optional_or_costed_or_limited_negate(self) -> None:
        optional_ab = Ability(
            ability_id="opt_negate",
            activation_mode=ActivationMode.MANUALLY_TRIGGERED,
            is_optional=True,
            effects=[
                ActionEffect(
                    step=1,
                    action=ActionVerb.NEGATE,
                    effect_type="instant",
                    duration=Duration.INSTANT,
                    target=TargetSelector(
                        selection_mode=SelectionMode.AUTOMATIC_ALL,
                        zone_owner="opponent",
                        scope=[Zone.IN_PLAY],
                        target_type="hero",
                    ),
                )
            ],
        )
        limited_ab = Ability(
            ability_id="lim_negate",
            activation_mode=ActivationMode.MANUALLY_TRIGGERED,
            is_optional=False,
            modifiers=[Modifier(modifier_type=ModifierType.LIMIT, applies_to="this_ability")],
            effects=[
                ActionEffect(
                    step=1,
                    action=ActionVerb.NEGATE,
                    effect_type="instant",
                    duration=Duration.INSTANT,
                    target=TargetSelector(
                        selection_mode=SelectionMode.AUTOMATIC_ALL,
                        zone_owner="opponent",
                        scope=[Zone.IN_PLAY],
                        target_type="hero",
                    ),
                )
            ],
        )
        side = CardSideLogic(abilities=[optional_ab, limited_ab])
        self.assertFalse(sanitize_static_ongoing_negate(side))
        self.assertEqual(side.abilities[0].activation_mode, ActivationMode.MANUALLY_TRIGGERED)
        self.assertEqual(side.abilities[1].activation_mode, ActivationMode.MANUALLY_TRIGGERED)


class TestRevealColonIfAndCountComparison(unittest.TestCase):
    """Tests for ``sanitize_reveal_colon_if_step_conditions`` and ``sanitize_count_comparison_selector_count``."""

    def test_moves_post_reveal_hand_condition_to_step2_and_hoists_min_value(self) -> None:
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="reveal_and_take",
                    activation_mode=ActivationMode.IMMEDIATE,
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.COUNT_COMPARISON,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="opponent",
                                scope=[Zone.HAND],
                                target_type="card",
                                count=DynamicValue(min_value=3),
                            ),
                            operator="==",
                        )
                    ],
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.REVEAL,
                            effect_type="instant",
                            duration=Duration.INSTANT,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="opponent",
                                scope=[Zone.HAND],
                                target_type="card",
                            ),
                        ),
                        ActionEffect(
                            step=2,
                            action=ActionVerb.TAKE,
                            effect_type="instant",
                            duration=Duration.INSTANT,
                            is_optional=True,
                            dependency="if_previous_successful",
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="opponent",
                                scope=[Zone.HAND],
                                target_type="card",
                                alignment="evil",
                                count=DynamicValue(fixed_value=1),
                            ),
                            destination=Zone.HAND,
                        ),
                    ],
                )
            ]
        )
        raw = "Reveal opponent's hand: If X is at least 3, you may take an evil card (except a Dominant)."
        self.assertTrue(sanitize_reveal_colon_if_step_conditions(side, raw))
        self.assertTrue(sanitize_count_comparison_selector_count(side))

        ab = side.abilities[0]
        self.assertEqual(ab.conditions, [])
        self.assertIsNone(ab.effects[0].conditions)
        self.assertIsNotNone(ab.effects[1].conditions)
        self.assertEqual(len(ab.effects[1].conditions), 1)
        cond = ab.effects[1].conditions[0]
        self.assertEqual(cond.operator, ">=")
        self.assertEqual(cond.value, 3)
        self.assertIsNone(cond.selector.count)

    def test_keeps_non_hand_precondition_on_ability(self) -> None:
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="conditional_reveal",
                    activation_mode=ActivationMode.IMMEDIATE,
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.ZONE_CHECK,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_SELF,
                                zone_owner="controller",
                                scope=[Zone.BATTLE],
                            ),
                            operator="==",
                            value=1,
                        )
                    ],
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.REVEAL,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="opponent",
                                scope=[Zone.HAND],
                                target_type="card",
                            ),
                        ),
                        ActionEffect(step=2, action=ActionVerb.DRAW),
                    ],
                )
            ]
        )
        raw = "If in battle, reveal opponent's hand: If X is at least 2, draw 1."
        self.assertFalse(sanitize_reveal_colon_if_step_conditions(side, raw))
        self.assertEqual(len(side.abilities[0].conditions), 1)
        self.assertIsNone(side.abilities[0].effects[1].conditions)

    def test_hoists_max_value_and_fixed_value(self) -> None:
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="bounds_check",
                    activation_mode=ActivationMode.IMMEDIATE,
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.COUNT_COMPARISON,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="opponent",
                                scope=[Zone.TERRITORY],
                                target_type="card",
                                count=DynamicValue(max_value=2),
                            ),
                            operator="==",
                        ),
                        ConditionExpression(
                            condition_type=ConditionType.COUNT_COMPARISON,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.TERRITORY],
                                target_type="card",
                                count=DynamicValue(fixed_value=4),
                            ),
                            operator="==",
                        ),
                    ],
                    effects=[ActionEffect(step=1, action=ActionVerb.DRAW)],
                )
            ]
        )
        self.assertTrue(sanitize_count_comparison_selector_count(side))
        c_max, c_fix = side.abilities[0].conditions
        self.assertEqual((c_max.operator, c_max.value, c_max.selector.count), ("<=", 2, None))
        self.assertEqual((c_fix.operator, c_fix.value, c_fix.selector.count), ("==", 4, None))


class TestDistCardsLogicRegressions(unittest.TestCase):
    """End-to-end checks on compiled ``data/dist/cards_logic.json`` entries."""

    @classmethod
    def setUpClass(cls) -> None:
        if not CARDS_LOGIC_PATH.exists():
            raise unittest.SkipTest("data/dist/cards_logic.json not present")
        with CARDS_LOGIC_PATH.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
        cls.logic = data["cards"] if isinstance(data, dict) and "cards" in data else data

    def test_trusted_politicians_exclude_self(self) -> None:
        for cid in ("887105616", "-1637565318"):
            abilities = self.logic[cid]["sides"]["top"]["abilities"]
            protect_ab = next(a for a in abilities if a["ability_id"] == "trusted_politicians_protect")
            self.assertTrue(protect_ab["effects"][0]["target"]["exclude_self"], f"Failed for {cid}")

    def test_confusion_of_mind_poc_matches_priests_static_ongoing(self) -> None:
        poc_ab = next(
            a for a in self.logic["-1904511548"]["sides"]["shared"]["abilities"]
            if a["ability_id"] == "negate_opponents_heroes"
        )
        priests_ab = next(
            a for a in self.logic["-629032128"]["sides"]["shared"]["abilities"]
            if a["ability_id"] == "negate_special_abilities_opponent_heroes"
        )
        self.assertEqual(poc_ab["activation_mode"], "static")
        self.assertEqual(poc_ab["activation_mode"], priests_ab["activation_mode"])
        self.assertEqual(poc_ab["effects"][0]["effect_type"], "ongoing")
        self.assertEqual(poc_ab["effects"][0]["duration"], "permanent")

    def test_spies_at_ai_unconditional_reveal_and_step2_condition(self) -> None:
        ab = next(
            a for a in self.logic["-1358703878"]["sides"]["top"]["abilities"]
            if a["ability_id"] == "spies_at_ai_reveal_and_take"
        )
        self.assertEqual(ab["conditions"], [])
        step1, step2 = ab["effects"][0], ab["effects"][1]
        self.assertEqual(step1["step"], 1)
        self.assertEqual(step1["action"], "reveal")
        self.assertNotIn("conditions", step1)
        self.assertEqual(step2["step"], 2)
        self.assertEqual(step2["action"], "take")
        self.assertIn("conditions", step2)
        self.assertEqual(len(step2["conditions"]), 1)
        cond = step2["conditions"][0]
        self.assertEqual(cond["condition_type"], "count_comparison")
        self.assertEqual(cond["operator"], ">=")
        self.assertEqual(cond["value"], 3)
        self.assertNotIn("count", cond["selector"])

    def test_secondary_corpus_fixes(self) -> None:
        for cid in ("686497646", "1872157418"):
            protect_ab = next(
                a for a in self.logic[cid]["sides"]["top"]["abilities"]
                if a["ability_id"] == "protect_goshen_storehouse_sons_of_jacob"
            )
            self.assertTrue(protect_ab["effects"][0]["target"]["exclude_self"])

        restless_effs = next(
            a for a in self.logic["-879887174"]["sides"]["top"]["abilities"]
            if a["ability_id"] == "restless_spirit_protect_orange"
        )["effects"]
        self.assertTrue(restless_effs[0]["target"]["exclude_self"])
        self.assertFalse(restless_effs[1]["target"]["exclude_self"])

        valiant_cond = next(
            a for a in self.logic["-38428567"]["sides"]["top"]["abilities"]
            if a["ability_id"] == "valiant_warrior_take_evil_card"
        )["conditions"][0]
        self.assertEqual(valiant_cond["operator"], ">=")
        self.assertEqual(valiant_cond["value"], 3)

        for cid in ("968734370", "-366948712"):
            protect_abs = [
                a for a in self.logic[cid]["sides"]["top"]["abilities"]
                if any(e["action"] == "protect" for e in a["effects"])
            ]
            for ab in protect_abs:
                for eff in ab["effects"]:
                    if eff["action"] == "protect":
                        self.assertFalse(eff["target"]["exclude_self"], f"Unexpected exclude_self on {cid}")

        for cid in ("2127453015", "-2083429549"):
            ab = next(
                a for a in self.logic[cid]["sides"]["top"]["abilities"]
                if a["ability_id"] == "book_of_knowledge_reveal_and_draw"
            )
            self.assertEqual(ab["conditions"], [])
            self.assertNotIn("conditions", ab["effects"][0])
            self.assertEqual(ab["effects"][1]["conditions"][0]["operator"], ">=")
            self.assertEqual(ab["effects"][1]["conditions"][0]["value"], 2)


if __name__ == "__main__":
    unittest.main()

"""Regression tests for generic negate/interrupt and rescue Lost Soul parsing and sanitization."""

import importlib.util
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))

from models.enums import ActionVerb, SelectionMode, Zone
from models.logic.ability import Ability
from models.logic.action_effect import ActionEffect
from models.logic.card_logic import CardSideLogic
from models.logic.dynamic_value import DynamicValue
from models.logic.target_selector import TargetSelector
from rules.zone_scope_rules import sanitize_negate_and_rescue_lost_soul


def _load_stage08():
    """Loads scripts/08_parse_abilities.py as a module."""
    spec = importlib.util.spec_from_file_location(
        "stage08_parse_abilities",
        ROOT / "scripts" / "08_parse_abilities.py",
    )
    mod = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(mod)
    return mod


class TestNegateAndRescueLostSoul(unittest.TestCase):
    """Verifies generic Stage 08 parsing and Stage 10 sanitization."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.stage08 = _load_stage08()

    def test_parse_negate_and_rescue_a_lost_soul(self) -> None:
        """Targets the same opponent Lost Soul in step 1 and chains step 2."""
        ab = self.stage08.parse_deterministic_clause("Negate and rescue a Lost Soul.", 1)
        self.assertIsNotNone(ab)
        self.assertEqual(ab.ability_id, "ab_1_negate_and_rescue")
        self.assertEqual(len(ab.effects), 2)

        eff1, eff2 = ab.effects
        self.assertEqual(eff1.action, ActionVerb.NEGATE)
        self.assertTrue(eff1.creates_context_scope)
        self.assertEqual(eff1.target.selection_mode, SelectionMode.MANUAL_CONTROLLER)
        self.assertEqual(eff1.target.zone_owner, "opponent")
        self.assertEqual(eff1.target.scope, [Zone.LAND_OF_BONDAGE])
        self.assertEqual(eff1.target.target_type, "lost_soul")
        self.assertEqual(eff1.target.alignment, "neutral")
        self.assertEqual(eff1.target.count.fixed_value, 1)

        self.assertEqual(eff2.action, ActionVerb.RESCUE)
        self.assertEqual(eff2.destination, Zone.LAND_OF_REDEMPTION)
        self.assertEqual(eff2.dependency, "if_previous_successful")
        self.assertEqual(eff2.target.selection_mode, SelectionMode.CHAINED_TARGET)
        self.assertEqual(eff2.target.ref_step, 1)
        self.assertEqual(eff2.target.zone_owner, "opponent")
        self.assertEqual(eff2.target.scope, [Zone.LAND_OF_BONDAGE])
        self.assertEqual(eff2.target.target_type, "lost_soul")
        self.assertEqual(eff2.target.alignment, "neutral")

    def test_parse_interrupt_and_rescue_one_lost_soul(self) -> None:
        """Handles 'Interrupt and rescue 1 Lost Soul.' symmetrically."""
        ab = self.stage08.parse_deterministic_clause("Interrupt and rescue 1 Lost Soul.", 1)
        self.assertIsNotNone(ab)
        self.assertEqual(ab.effects[0].action, ActionVerb.INTERRUPT)
        self.assertTrue(ab.effects[0].creates_context_scope)
        self.assertEqual(ab.effects[0].target.target_type, "lost_soul")
        self.assertEqual(ab.effects[0].target.zone_owner, "opponent")
        self.assertEqual(ab.effects[0].target.scope, [Zone.LAND_OF_BONDAGE])
        self.assertEqual(ab.effects[1].target.selection_mode, SelectionMode.CHAINED_TARGET)
        self.assertEqual(ab.effects[1].target.ref_step, 1)

    def test_parse_negate_and_rescue_all_lost_souls(self) -> None:
        """Uses automatic_all without count when 'all' is specified."""
        ab = self.stage08.parse_deterministic_clause("Negate and rescue all Lost Souls.", 1)
        self.assertIsNotNone(ab)
        self.assertEqual(ab.effects[0].target.selection_mode, SelectionMode.AUTOMATIC_ALL)
        self.assertIsNone(ab.effects[0].target.count)
        self.assertTrue(ab.effects[0].creates_context_scope)
        self.assertEqual(ab.effects[1].target.selection_mode, SelectionMode.CHAINED_TARGET)
        self.assertEqual(ab.effects[1].target.ref_step, 1)

    def test_parse_interrupt_the_battle_and_rescue_keeps_battle_scope(self) -> None:
        """Preserves battle scope when text explicitly says 'interrupt the battle'."""
        ab = self.stage08.parse_deterministic_clause("Interrupt the battle and rescue a Lost Soul.", 1)
        self.assertIsNotNone(ab)
        self.assertEqual(ab.effects[0].action, ActionVerb.INTERRUPT)
        self.assertEqual(ab.effects[0].target.selection_mode, SelectionMode.AUTOMATIC_ALL)
        self.assertEqual(ab.effects[0].target.zone_owner, "both")
        self.assertEqual(ab.effects[0].target.scope, [Zone.BATTLE])
        self.assertEqual(ab.effects[1].target.selection_mode, SelectionMode.MANUAL_CONTROLLER)
        self.assertEqual(ab.effects[1].target.zone_owner, "opponent")
        self.assertEqual(ab.effects[1].target.scope, [Zone.LAND_OF_BONDAGE])

    def test_sanitize_legacy_battle_negate_and_rescue(self) -> None:
        """Sanitizer rewrites legacy battle-scoped negate+rescue into chained Lost Soul targeting."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="ab_1_negate_and_rescue",
                    activation_mode="immediate",
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.NEGATE,
                            effect_type="instant",
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="both",
                                scope=[Zone.BATTLE],
                                target_type=None,
                            ),
                        ),
                        ActionEffect(
                            step=2,
                            action=ActionVerb.RESCUE,
                            effect_type="instant",
                            destination=Zone.LAND_OF_REDEMPTION,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="opponent",
                                scope=[Zone.LAND_OF_BONDAGE],
                                target_type="lost_soul",
                                alignment="neutral",
                                count=DynamicValue.from_int(1),
                            ),
                        ),
                    ],
                )
            ]
        )
        changed = sanitize_negate_and_rescue_lost_soul(side, "Negate and rescue a Lost Soul.")
        self.assertTrue(changed)
        eff1, eff2 = side.abilities[0].effects
        self.assertTrue(eff1.creates_context_scope)
        self.assertEqual(eff1.target.selection_mode, SelectionMode.MANUAL_CONTROLLER)
        self.assertEqual(eff1.target.zone_owner, "opponent")
        self.assertEqual(eff1.target.scope, [Zone.LAND_OF_BONDAGE])
        self.assertEqual(eff1.target.target_type, "lost_soul")
        self.assertEqual(eff1.target.alignment, "neutral")
        self.assertEqual(eff1.target.count.fixed_value, 1)

        self.assertEqual(eff2.target.selection_mode, SelectionMode.CHAINED_TARGET)
        self.assertEqual(eff2.target.ref_step, 1)
        self.assertEqual(eff2.target.zone_owner, "opponent")
        self.assertEqual(eff2.target.scope, [Zone.LAND_OF_BONDAGE])
        self.assertEqual(eff2.target.target_type, "lost_soul")
        self.assertEqual(eff2.destination, Zone.LAND_OF_REDEMPTION)
        self.assertEqual(eff2.dependency, "if_previous_successful")

    def test_sanitize_does_not_touch_interrupt_the_battle(self) -> None:
        """Sanitizer leaves explicit 'Interrupt the battle and rescue' unchanged."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="ab_1_interrupt_and_rescue",
                    activation_mode="immediate",
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.INTERRUPT,
                            effect_type="instant",
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="both",
                                scope=[Zone.BATTLE],
                                target_type=None,
                            ),
                        ),
                        ActionEffect(
                            step=2,
                            action=ActionVerb.RESCUE,
                            effect_type="instant",
                            destination=Zone.LAND_OF_REDEMPTION,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="opponent",
                                scope=[Zone.LAND_OF_BONDAGE],
                                target_type="lost_soul",
                                alignment="neutral",
                                count=DynamicValue.from_int(1),
                            ),
                        ),
                    ],
                )
            ]
        )
        changed = sanitize_negate_and_rescue_lost_soul(side, "Interrupt the battle and rescue a Lost Soul.")
        self.assertFalse(changed)
        self.assertEqual(side.abilities[0].effects[0].target.scope, [Zone.BATTLE])


if __name__ == "__main__":
    unittest.main()

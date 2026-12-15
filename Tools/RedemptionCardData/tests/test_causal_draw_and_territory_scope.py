"""Unit and regression tests for causal draw trigger sources and explicit territory scopes."""

from __future__ import annotations

import sys
import unittest
from importlib import import_module
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR))
sys.path.insert(0, str(ROOT_DIR / "scripts"))

from models.enums import ActionVerb, ActivationMode, SelectionMode, TriggerEvent, Zone
from models.logic.ability import Ability
from models.logic.action_effect import ActionEffect
from models.logic.card_logic import CardSideLogic
from models.logic.target_selector import TargetSelector
from rules.trigger_rules import (
    build_causal_draw_trigger_source,
    sanitize_causal_draw_trigger_source,
)
from rules.zone_scope_rules import sanitize_explicit_territory_scope

stage08 = import_module("08_parse_abilities")
stage10 = import_module("10_verify_logic")


class TestCausalDrawAndTerritoryScope(unittest.TestCase):
    """Tests generic causal draw trigger_source and explicit territory scope sanitization."""

    def test_build_causal_draw_trigger_source_variants(self) -> None:
        """Builds canonical TargetSelectors for opponent, generic, except, and typed ability causes."""
        opp_src = build_causal_draw_trigger_source("an opponent", "their special ability")
        self.assertTrue(opp_src.targets_abilities)
        self.assertEqual(opp_src.zone_owner, "opponent")
        self.assertEqual(opp_src.used_by, "opponent")
        self.assertEqual(opp_src.scope, [Zone.IN_PLAY, Zone.SET_ASIDE])

        except_src = build_causal_draw_trigger_source("an opponent", "his special ability (except Nicanor)")
        self.assertEqual(except_src.zone_owner, "opponent")
        self.assertIsNotNone(except_src.exclude)
        self.assertEqual(except_src.exclude.card_titles, ["Nicanor"])

        typed_src = build_causal_draw_trigger_source("an opponent", "a special ability on a character or enhancement")
        self.assertEqual(typed_src.zone_owner, "both")
        self.assertEqual([b.target_type for b in typed_src.any_of], ["character", "enhancement"])

        generic_src = build_causal_draw_trigger_source("an opponent", "an ability")
        self.assertEqual(generic_src.zone_owner, "both")
        self.assertIsNone(generic_src.used_by)

    def test_sanitize_explicit_territory_scope_narrows_and_preserves_safely(self) -> None:
        """Narrows playing-surface scope to territory only when the clause explicitly targets territory."""
        discard_eff = ActionEffect(
            step=1,
            action=ActionVerb.DISCARD,
            destination=Zone.DISCARD_PILE,
            target=TargetSelector(
                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                zone_owner="opponent",
                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                target_type="card",
            ),
        )
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="priest_of_zeus_discard",
                    activation_mode=ActivationMode.TRIGGERED,
                    trigger_event=TriggerEvent.ON_DRAW,
                    effects=[discard_eff],
                )
            ]
        )
        changed = sanitize_explicit_territory_scope(
            side,
            "If an opponent draws because of their special ability, you may discard a card in their territory.",
        )
        self.assertTrue(changed)
        self.assertEqual(side.abilities[0].effects[0].target.scope, [Zone.TERRITORY])

        # Must NOT narrow 'place in your territory' destination on a take effect.
        take_eff = ActionEffect(
            step=1,
            action=ActionVerb.TAKE,
            target=TargetSelector(
                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                zone_owner="opponent",
                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                target_type="site",
            ),
        )
        take_side = CardSideLogic(abilities=[Ability(ability_id="take_site", effects=[take_eff])])
        self.assertFalse(
            sanitize_explicit_territory_scope(
                take_side,
                "Take one Lost Soul site from opponent and place in your territory.",
            )
        )
        self.assertEqual(take_side.abilities[0].effects[0].target.scope, [Zone.IN_PLAY, Zone.SET_ASIDE])

        # Must NOT narrow 'discard pile ... in your territory'.
        pile_eff = ActionEffect(
            step=1,
            action=ActionVerb.DISCARD,
            destination=Zone.DISCARD_PILE,
            target=TargetSelector(
                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                zone_owner="controller",
                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                target_type="card",
            ),
        )
        pile_side = CardSideLogic(abilities=[Ability(ability_id="pile_disc", effects=[pile_eff])])
        self.assertFalse(
            sanitize_explicit_territory_scope(
                pile_side,
                "Enhancement from hand or discard pile on a human Hero in your territory.",
            )
        )

    def test_stage08_parses_causal_draw_and_territory(self) -> None:
        """Stage 08 deterministically parses causal draw triggers and 'in their territory' targets."""
        side, err = stage08.parse_side_ability(
            "The Priest of Zeus (Promo)",
            "top",
            "If an opponent draws because of their special ability, you may discard a card in their territory. Cannot be interrupted.",
        )
        self.assertIsNone(err)
        self.assertIsNotNone(side)
        ab = side.abilities[0]
        self.assertEqual(ab.activation_mode, ActivationMode.TRIGGERED)
        self.assertEqual(ab.trigger_event, TriggerEvent.ON_DRAW)
        self.assertIsNotNone(ab.trigger_source)
        self.assertTrue(ab.trigger_source.targets_abilities)
        self.assertEqual(ab.trigger_source.zone_owner, "opponent")
        self.assertEqual(ab.trigger_source.used_by, "opponent")
        self.assertEqual(ab.effects[0].target.scope, [Zone.TERRITORY])
        self.assertEqual(ab.effects[0].target.zone_owner, "opponent")

    def test_stage10_verify_card_logic_repairs_causal_draw_and_territory(self) -> None:
        """Stage 10 repairs missing trigger_source and overbroad territory scope on AI ASTs."""
        raw_payload = {
            "card_id": "859694076",
            "card_identifier": "859694076",
            "card_name": "The Priest of Zeus (Promo)",
            "set": "Promo",
            "sides": {
                "top": {
                    "abilities": [
                        {
                            "ability_id": "priest_of_zeus_discard",
                            "activation_mode": "triggered",
                            "is_optional": True,
                            "is_interruptible": False,
                            "trigger_event": "on_draw",
                            "trigger_subject": {
                                "selection_mode": "automatic_all",
                                "zone_owner": "opponent",
                                "scope": ["deck"],
                                "target_type": "card",
                            },
                            "conditions": [],
                            "costs": [],
                            "effects": [
                                {
                                    "step": 1,
                                    "action": "discard",
                                    "destination": "discard_pile",
                                    "target": {
                                        "selection_mode": "manual_controller",
                                        "zone_owner": "opponent",
                                        "scope": ["in_play", "set_aside"],
                                        "target_type": "card",
                                        "count": {"fixed_value": 1},
                                    },
                                }
                            ],
                        }
                    ]
                }
            },
        }
        issues, compiled = stage10.verify_card_logic(
            "859694076",
            raw_payload,
            raw_abilities={
                "top": "If an opponent draws because of their special ability, you may discard a card in their territory. Cannot be interrupted."
            },
            card_name="The Priest of Zeus (Promo)",
        )
        self.assertEqual(issues, [])
        self.assertIsNotNone(compiled)
        ab = compiled["sides"]["top"]["abilities"][0]
        self.assertTrue(ab["trigger_source"]["targets_abilities"])
        self.assertEqual(ab["trigger_source"]["zone_owner"], "opponent")
        self.assertEqual(ab["trigger_source"]["used_by"], "opponent")
        self.assertEqual(ab["effects"][0]["target"]["scope"], ["territory"])


if __name__ == "__main__":
    unittest.main()

"""Regression tests for unqualified own-zone ownership and sentence-level condition splitting."""

from __future__ import annotations

import sys
import unittest
from importlib import import_module
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR))
sys.path.insert(0, str(ROOT_DIR / "scripts"))

from models.enums import ActionVerb, ActivationMode, ConditionType, Duration, SelectionMode, StateFilter, Zone
from models.logic.ability import Ability
from models.logic.action_effect import ActionEffect
from models.logic.card_logic import CardSideLogic
from models.logic.condition_expression import ConditionExpression
from models.logic.dynamic_value import DynamicValue
from models.logic.modifier import Modifier
from models.logic.protection_filter import ProtectionFilter
from models.logic.target_selector import TargetSelector
from rules.effect_payload_rules import sanitize_split_unconditional_then_conditional_sentences
from rules.zone_scope_rules import sanitize_unqualified_own_zone_owner
from utils.target_parser import parse_target_zone_suffix

stage10 = import_module("10_verify_logic")


class TestUnqualifiedOwnZoneOwner(unittest.TestCase):
    """Tests REG own-zone ownership for unqualified 'in territory' / 'in Land of Bondage'."""

    def test_target_parser_unqualified_vs_qualified_zones(self) -> None:
        """Unqualified singular territory/Land of Bondage defaults to controller; qualified stays either/both."""
        _, scopes, owner, _ = parse_target_zone_suffix("an evil card in territory")
        self.assertEqual(scopes, [Zone.TERRITORY])
        self.assertEqual(owner, "controller")

        _, scopes, owner, _ = parse_target_zone_suffix("all Lost Souls and Sites in Land of Bondage")
        self.assertEqual(scopes, [Zone.LAND_OF_BONDAGE])
        self.assertEqual(owner, "controller")

        _, scopes, owner, _ = parse_target_zone_suffix("a Hero in a territory")
        self.assertEqual(scopes, [Zone.TERRITORY])
        self.assertEqual(owner, "either")

        _, scopes, owner, _ = parse_target_zone_suffix("an evil card in any territory")
        self.assertEqual(scopes, [Zone.TERRITORY])
        self.assertEqual(owner, "either")

        _, scopes, owner, _ = parse_target_zone_suffix("all Lost Souls in all Lands of Bondage")
        self.assertEqual(scopes, [Zone.LAND_OF_BONDAGE])
        self.assertEqual(owner, "both")

    def test_burning_the_weeds_unqualified_territory_cost_owner(self) -> None:
        """Regression test for Burning the Weeds (-1398373996): 'discard an evil card in territory' -> controller."""
        raw_text = (
            "Negate a card. If used by a N.T. Hero, you may discard an evil card in territory "
            "to reserve the top or bottom 5 cards of a deck."
        )
        raw_payload = {
            "card_id": "-1398373996",
            "card_identifier": "-1398373996",
            "card_name": "Burning the Weeds",
            "set": "End of Times",
            "sides": {
                "top": {
                    "classes": ["Territory"],
                    "abilities": [
                        {
                            "ability_id": "ab_2_discard_to_reserve_top_5",
                            "activation_mode": "immediate",
                            "is_optional": True,
                            "choice_group": "choice_1",
                            "costs": [
                                {
                                    "step": 1,
                                    "action": "discard",
                                    "destination": "discard_pile",
                                    "target": {
                                        "selection_mode": "manual_controller",
                                        "zone_owner": "both",
                                        "scope": ["territory"],
                                        "target_type": "card",
                                        "alignment": "evil",
                                        "count": {"fixed_value": 1},
                                    },
                                }
                            ],
                            "effects": [
                                {
                                    "step": 2,
                                    "action": "reserve",
                                    "destination": "reserve_pile",
                                    "dependency": "if_previous_successful",
                                    "target": {
                                        "selection_mode": "automatic_next",
                                        "zone_owner": "either",
                                        "scope": ["deck"],
                                        "target_type": "card",
                                        "count": {"fixed_value": 5},
                                    },
                                }
                            ],
                        },
                        {
                            "ability_id": "ab_3_discard_to_reserve_bottom_5",
                            "activation_mode": "immediate",
                            "is_optional": True,
                            "choice_group": "choice_1",
                            "costs": [
                                {
                                    "step": 1,
                                    "action": "discard",
                                    "destination": "discard_pile",
                                    "target": {
                                        "selection_mode": "manual_controller",
                                        "zone_owner": "both",
                                        "scope": ["territory"],
                                        "target_type": "card",
                                        "alignment": "evil",
                                        "count": {"fixed_value": 1},
                                    },
                                }
                            ],
                            "effects": [
                                {
                                    "step": 2,
                                    "action": "reserve",
                                    "destination": "reserve_pile",
                                    "dependency": "if_previous_successful",
                                    "target": {
                                        "selection_mode": "automatic_last",
                                        "zone_owner": "either",
                                        "scope": ["deck"],
                                        "target_type": "card",
                                        "count": {"fixed_value": 5},
                                    },
                                }
                            ],
                        },
                    ],
                }
            },
        }
        issues, compiled = stage10.verify_card_logic(
            "-1398373996",
            raw_payload,
            raw_abilities={"top": raw_text},
            card_name="Burning the Weeds",
        )
        self.assertEqual(issues, [])
        self.assertIsNotNone(compiled)
        for ab in compiled["sides"]["top"]["abilities"]:
            cost_target = ab["costs"][0]["target"]
            self.assertEqual(cost_target["zone_owner"], "controller")
            self.assertEqual(cost_target["scope"], [Zone.TERRITORY])

    def test_death_of_unrighteous_fom_unqualified_land_of_bondage_owner(self) -> None:
        """Regression test for Death of Unrighteous (FoM) (1602998584): 'in Land of Bondage' -> controller."""
        raw_text = "Shuffle all Lost Souls and Sites in Land of Bondage. Discard all Evil Characters in battle."
        raw_payload = {
            "card_id": "1602998584",
            "card_identifier": "1602998584",
            "card_name": "Death of Unrighteous (FoM)",
            "set": "Fall of Man",
            "sides": {
                "top": {
                    "abilities": [
                        {
                            "ability_id": "shuffle_lost_souls_and_sites_discard_evil_characters",
                            "activation_mode": "immediate",
                            "effects": [
                                {
                                    "step": 1,
                                    "action": "shuffle",
                                    "destination": "deck",
                                    "destination_position": "random",
                                    "target": {
                                        "selection_mode": "automatic_all",
                                        "zone_owner": "both",
                                        "scope": ["set_aside", "land_of_bondage"],
                                        "target_type": "lost_soul",
                                    },
                                },
                                {
                                    "step": 2,
                                    "action": "shuffle",
                                    "destination": "deck",
                                    "destination_position": "random",
                                    "target": {
                                        "selection_mode": "automatic_all",
                                        "zone_owner": "both",
                                        "scope": ["set_aside", "land_of_bondage"],
                                        "target_type": "site",
                                    },
                                },
                                {
                                    "step": 3,
                                    "action": "discard",
                                    "destination": "discard_pile",
                                    "target": {
                                        "selection_mode": "automatic_all",
                                        "zone_owner": "both",
                                        "scope": ["battle"],
                                        "target_type": "character",
                                        "alignment": "evil",
                                    },
                                },
                            ],
                        }
                    ]
                }
            },
        }
        issues, compiled = stage10.verify_card_logic(
            "1602998584",
            raw_payload,
            raw_abilities={"top": raw_text},
            card_name="Death of Unrighteous (FoM)",
        )
        self.assertEqual(issues, [])
        self.assertIsNotNone(compiled)
        effects = compiled["sides"]["top"]["abilities"][0]["effects"]
        self.assertEqual(effects[0]["target"]["zone_owner"], "controller")
        self.assertEqual(effects[1]["target"]["zone_owner"], "controller")
        self.assertEqual(effects[2]["target"]["zone_owner"], "both")

    def test_qualified_and_multi_player_zones_stay_both(self) -> None:
        """Preserves 'both' for 'in a territory', 'in any territory', 'all Lands of Bondage', and 'each player'."""
        for raw_text, scope, action in [
            ("Discard an evil card in a territory.", [Zone.TERRITORY], ActionVerb.DISCARD),
            ("Discard an evil card in any territory.", [Zone.TERRITORY], ActionVerb.DISCARD),
            ("Shuffle all Lost Souls in all Lands of Bondage.", [Zone.LAND_OF_BONDAGE], ActionVerb.SHUFFLE),
            ("Each player must discard a Hero in territory.", [Zone.TERRITORY], ActionVerb.DISCARD),
        ]:
            side = CardSideLogic(
                abilities=[
                    Ability(
                        ability_id="test_ab",
                        effects=[
                            ActionEffect(
                                step=1,
                                action=action,
                                target=TargetSelector(
                                    selection_mode=SelectionMode.AUTOMATIC_ALL,
                                    zone_owner="both",
                                    scope=scope,
                                    target_type="card",
                                ),
                            )
                        ],
                    )
                ]
            )
            self.assertFalse(sanitize_unqualified_own_zone_owner(side, raw_text))
            self.assertEqual(side.abilities[0].effects[0].target.zone_owner, "both")


class TestUnconditionalThenConditionalSplit(unittest.TestCase):
    """Tests splitting a merged ability when sentence 2 introduces an independent 'If/While' condition."""

    def test_foreign_wives_splits_unconditional_search_from_conditional_protect(self) -> None:
        """Regression test for Foreign Wives (-1586877809): step 1 search is unconditional, step 2 protect is gated."""
        raw_text = (
            "Search discard pile for Household Idols. "
            "If opponent has draw 5 or more cards this turn, protect Foreign Wives from cards used by opponent. "
            "Cannot be negated."
        )
        raw_payload = {
            "card_id": "-1586877809",
            "card_identifier": "-1586877809",
            "card_name": "Foreign Wives",
            "set": "Rock of Ages",
            "sides": {
                "top": {
                    "abilities": [
                        {
                            "ability_id": "foreign_wives_search_draw_protect",
                            "activation_mode": "immediate",
                            "is_negatable": False,
                            "conditions": [
                                {
                                    "condition_type": "count_comparison",
                                    "selector": {
                                        "selection_mode": "automatic_all",
                                        "zone_owner": "opponent",
                                        "scope": ["hand"],
                                        "state_filters": ["drawn_this_turn"],
                                    },
                                    "operator": ">=",
                                    "value": 5,
                                }
                            ],
                            "effects": [
                                {
                                    "step": 1,
                                    "action": "search",
                                    "effect_type": "instant",
                                    "duration": "instant",
                                    "destination": "hand",
                                    "target": {
                                        "selection_mode": "manual_controller",
                                        "zone_owner": "controller",
                                        "scope": ["discard_pile"],
                                        "card_titles": ["Household Idols"],
                                        "count": {"fixed_value": 1},
                                    },
                                },
                                {
                                    "step": 2,
                                    "action": "protect",
                                    "effect_type": "ongoing",
                                    "duration": "permanent",
                                    "target": {
                                        "selection_mode": "automatic_self",
                                        "zone_owner": "controller",
                                        "scope": ["in_play", "set_aside"],
                                        "target_type": "evil_character",
                                        "alignment": "evil",
                                    },
                                    "protection_filter": {
                                        "card_sources": [
                                            {
                                                "selection_mode": "automatic_all",
                                                "zone_owner": "opponent",
                                                "scope": ["in_play", "set_aside"],
                                                "target_type": "card",
                                            }
                                        ]
                                    },
                                },
                            ],
                            "modifiers": [
                                {"modifier_type": "cannot_be_negated", "applies_to": "this_ability"}
                            ],
                        }
                    ]
                }
            },
        }
        issues, compiled = stage10.verify_card_logic(
            "-1586877809",
            raw_payload,
            raw_abilities={"top": raw_text},
            card_name="Foreign Wives",
        )
        self.assertEqual(issues, [])
        self.assertIsNotNone(compiled)
        abilities = compiled["sides"]["top"]["abilities"]
        self.assertEqual(len(abilities), 2)

        ab1, ab2 = abilities
        self.assertEqual(ab1["conditions"], [])
        self.assertEqual(ab1["activation_mode"], ActivationMode.IMMEDIATE)
        self.assertFalse(ab1["is_negatable"])
        self.assertEqual(len(ab1["effects"]), 1)
        self.assertEqual(ab1["effects"][0]["action"], ActionVerb.SEARCH)
        self.assertEqual(ab1["effects"][0]["step"], 1)

        self.assertEqual(len(ab2["conditions"]), 1)
        self.assertEqual(ab2["activation_mode"], ActivationMode.STATIC)
        self.assertFalse(ab2["is_negatable"])
        self.assertEqual(len(ab2["effects"]), 1)
        self.assertEqual(ab2["effects"][0]["action"], ActionVerb.PROTECT)
        self.assertEqual(ab2["effects"][0]["step"], 1)
        self.assertEqual(ab2["effects"][0]["duration"], Duration.WHILE_CONDITION)

    def test_backref_second_sentence_is_not_split(self) -> None:
        """Does not split when sentence 2 references sentence 1 via 'If any are ...'."""
        raw_text = (
            "On activation, if an Egyptian is in play, discard the top card of each opponent's deck. "
            "If any are Lost Souls, put them in play."
        )
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="egypt_mill",
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.ZONE_CHECK,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="both",
                                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                                target_type="character",
                            ),
                            operator=">=",
                            value=1,
                        )
                    ],
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.DISCARD,
                            destination=Zone.DISCARD_PILE,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_NEXT,
                                zone_owner="opponent",
                                scope=[Zone.DECK],
                                target_type="card",
                                count=DynamicValue(fixed_value=1),
                            ),
                        ),
                        ActionEffect(
                            step=2,
                            action=ActionVerb.PLACE,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="opponent",
                                scope=[Zone.DISCARD_PILE],
                                target_type="lost_soul",
                            ),
                        ),
                    ],
                )
            ]
        )
        self.assertFalse(sanitize_split_unconditional_then_conditional_sentences(side, raw_text))
        self.assertEqual(len(side.abilities), 1)


if __name__ == "__main__":
    unittest.main()

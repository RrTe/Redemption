"""Regression tests for Good/Evil brigade normalization and verified AST pipeline fixes."""

from __future__ import annotations

import importlib.util
import json
import sys
import unittest
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))
if str(BASE_DIR / "scripts") not in sys.path:
    sys.path.insert(0, str(BASE_DIR / "scripts"))

from mappings.card_type_metadata import TYPES_WITH_BRIGADES
from models.enums import ActionVerb, ConditionType, SelectionMode, Zone
from models.logic.ability import Ability
from models.logic.action_effect import ActionEffect
from models.logic.card_logic import CardSideLogic
from models.logic.condition_expression import ConditionExpression
from models.logic.dynamic_value import DynamicValue, DynamicValueCalculation
from models.logic.target_selector import TargetSelector
from rules.effect_payload_rules import (
    sanitize_independent_band_step_dependency,
    sanitize_split_independent_optional_sentences,
    sanitize_star_ability_counts,
)
from rules.target_type_rules import (
    sanitize_reveal_dominant_target_type,
    sanitize_type_or_class_any_of,
)
from rules.zone_scope_rules import (
    sanitize_context_scope_references,
    sanitize_deck_top_bottom_selection_mode,
    sanitize_exclusive_zone_or_choice_group,
    sanitize_territory_enhancement_used_by_scope,
    sanitize_unqualified_band_zone_owner,
)
from scripts.utils.extend_types import expand_and_inherit_types

_SPEC_03 = importlib.util.spec_from_file_location(
    "extend_cards_03", BASE_DIR / "scripts" / "03_extend_cards.py"
)
_MOD_03 = importlib.util.module_from_spec(_SPEC_03)
assert _SPEC_03 and _SPEC_03.loader
_SPEC_03.loader.exec_module(_MOD_03)

normalize_brigade = _MOD_03.normalize_brigade
parse_brigades = _MOD_03.parse_brigades
build_card_sides = _MOD_03.build_card_sides


class TestBrigadeNormalization(unittest.TestCase):
    """Verifies generic Good/Evil alignment-prefix stripping and separator normalization."""

    def test_normalize_brigade_strips_good_and_evil_prefixes(self) -> None:
        """Strips leading Good/Evil qualifiers for Gold and all other canonical brigades."""
        self.assertEqual(normalize_brigade("Good Gold"), "Gold")
        self.assertEqual(normalize_brigade("Evil Gold"), "Gold")
        self.assertEqual(normalize_brigade("Good White"), "White")
        self.assertEqual(normalize_brigade("Evil Crimson"), "Crimson")
        self.assertEqual(normalize_brigade("Good Multi"), "Multi")
        self.assertEqual(normalize_brigade("Evil Pale Green"), "Pale Green")

    def test_parse_brigades_good_gold_single_and_dual(self) -> None:
        """Maps Good Gold / Evil Gold on single-sided and dual-sided cards."""
        raw_single = {"Brigade": "Good Gold", "Type": "Hero", "Alignment": "Good"}
        self.assertEqual(parse_brigades(raw_single, ["Hero"], is_dual=False), {"top": ["Gold"]})

        raw_evil = {"Brigade": "Evil Gold", "Type": "Evil Character", "Alignment": "Evil"}
        self.assertEqual(parse_brigades(raw_evil, ["Evil Character"], is_dual=False), {"top": ["Gold"]})

        raw_dual = {"Brigade": "Good Gold/Evil Gold", "Type": "GE/EE", "Alignment": "Good/Evil"}
        self.assertEqual(
            parse_brigades(raw_dual, ["GE", "EE"], is_dual=True),
            {"top": ["Gold"], "bottom": ["Gold"]},
        )

        raw_parens = {"Brigade": "Good Gold (Evil Gold)", "Type": "Hero", "Alignment": "Good/Evil"}
        self.assertEqual(
            parse_brigades(raw_parens, ["Hero"], is_dual=True),
            {"top": ["Gold"], "bottom": ["Gold"]},
        )

    def test_parse_brigades_plus_and_camelcase_separators(self) -> None:
        """Splits '+' and concatenated CamelCase brigade tokens without breaking Pale Green."""
        raw_plus = {"Brigade": "Black/Crimson+Gold", "Type": "Evil Character", "Alignment": "Evil"}
        self.assertEqual(
            parse_brigades(raw_plus, ["Evil Character"], is_dual=False),
            {"top": ["Black", "Crimson", "Gold"]},
        )
        raw_camel = {"Brigade": "Blue/PurpleTeal", "Type": "Hero", "Alignment": "Good"}
        self.assertEqual(
            parse_brigades(raw_camel, ["Hero"], is_dual=False),
            {"top": ["Blue", "Purple", "Teal"]},
        )
        raw_pg = {"Brigade": "Pale Green", "Type": "Evil Character", "Alignment": "Evil"}
        self.assertEqual(
            parse_brigades(raw_pg, ["Evil Character"], is_dual=False),
            {"top": ["Pale Green"]},
        )

    def test_dataset_no_brigade_capable_card_loses_brigades(self) -> None:
        """Every brigade-capable card in carddata.json with non-empty Brigade retains Brigades."""
        raw_path = BASE_DIR / "data" / "carddata.json"
        if not raw_path.exists():
            self.skipTest("data/carddata.json not present")
        raw_cards = json.loads(raw_path.read_text(encoding="utf-8"))["cards"]
        missing = []
        for raw in raw_cards:
            rb = (raw.get("Brigade") or "").strip()
            if not rb:
                continue
            types = expand_and_inherit_types([t.strip() for t in raw.get("Type", "").split("/")])
            if not any(t in TYPES_WITH_BRIGADES for t in types):
                continue
            sides = build_card_sides(raw, types)
            if not any(isinstance(v, dict) and v.get("Brigades") for v in sides.values()):
                missing.append((raw.get("Name"), raw.get("Type"), rb))
        self.assertEqual(missing, [])


class TestAstSanitizerFixes(unittest.TestCase):
    """Unit tests for the five generic AST sanitizers."""

    def test_type_or_class_any_of_splits_artifact_or_weapon(self) -> None:
        """Converts AND-combined target_type='artifact' + classes=['Weapon'] into any_of."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="exchange_artifact_or_weapon",
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.EXCHANGE,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.DECK, Zone.RESERVE_PILE],
                                target_type="artifact",
                                classes=["Weapon"],
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        raw = "You may exchange a card from hand with an Artifact or weapon from deck or Reserve."
        self.assertTrue(sanitize_type_or_class_any_of(side, raw))
        tgt = side.abilities[0].effects[0].target
        self.assertIsNone(tgt.target_type)
        self.assertEqual(tgt.classes, [])
        self.assertEqual(len(tgt.any_of), 2)
        self.assertEqual(tgt.any_of[0].target_type, "artifact")
        self.assertEqual(tgt.any_of[1].classes, ["Weapon"])

    def test_reveal_dominant_target_type_restored(self) -> None:
        """Restores target_type='dominant' on 'reveal a good Dominant from hand'."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="reveal_good_dominant",
                    costs=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.REVEAL,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.HAND],
                                target_type="character",
                                alignment="good",
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                    effects=[
                        ActionEffect(
                            step=2,
                            action=ActionVerb.NEGATE,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="both",
                                scope=[Zone.BATTLE],
                            ),
                        )
                    ],
                )
            ]
        )
        raw = "You may reveal a good Dominant from hand to negate other cards in battle."
        self.assertTrue(sanitize_reveal_dominant_target_type(side, raw))
        self.assertEqual(side.abilities[0].costs[0].target.target_type, "dominant")

    def test_exclusive_reveal_hand_or_discard_with_context_scope(self) -> None:
        """Promotes colon reveal from costs to effects[0], sets creates_context_scope, and splits choice_group."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="reveal_hand_or_discard",
                    costs=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.REVEAL,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="opponent",
                                scope=[Zone.HAND, Zone.DISCARD_PILE],
                                target_type="card",
                            ),
                        )
                    ],
                    effects=[
                        ActionEffect(
                            step=2,
                            action=ActionVerb.DISCARD,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_NEXT,
                                zone_owner="opponent",
                                scope=[Zone.DECK],
                                target_type="card",
                                count=DynamicValue(
                                    dynamic=DynamicValueCalculation(
                                        source="count_brigades",
                                        selector=TargetSelector(
                                            selection_mode=SelectionMode.AUTOMATIC_ALL,
                                            zone_owner="opponent",
                                            scope=[Zone.CONTEXT_SCOPE],
                                            target_type="card",
                                        ),
                                    )
                                ),
                            ),
                            destination=Zone.DISCARD_PILE,
                        )
                    ],
                )
            ]
        )
        raw = "If blocking, reveal an opponent's hand or discard pile: You may discard the top X cards of their deck."
        self.assertTrue(sanitize_context_scope_references(side, raw))
        self.assertTrue(sanitize_exclusive_zone_or_choice_group(side, raw))
        self.assertEqual(len(side.abilities), 2)
        groups = {ab.choice_group for ab in side.abilities}
        self.assertEqual(len(groups), 1)
        self.assertNotIn(None, groups)
        scopes = []
        for ab in side.abilities:
            self.assertEqual(ab.costs, [])
            self.assertEqual(len(ab.effects), 2)
            rev = ab.effects[0]
            self.assertEqual(rev.action, ActionVerb.REVEAL)
            self.assertTrue(rev.creates_context_scope)
            self.assertEqual(rev.target.selection_mode, SelectionMode.AUTOMATIC_ALL)
            scopes.append(rev.target.scope)
        self.assertEqual(scopes, [[Zone.HAND], [Zone.DISCARD_PILE]])

    def test_deck_top_n_selection_mode_becomes_automatic_next(self) -> None:
        """Converts 'discard the top 3 cards of a deck' from manual_controller to automatic_next."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="discard_top_3_cards",
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.DISCARD,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="either",
                                scope=[Zone.DECK],
                                target_type="card",
                                count=DynamicValue(fixed_value=3),
                            ),
                            destination=Zone.DISCARD_PILE,
                        )
                    ],
                )
            ]
        )
        raw = "If you do not, you may discard the top 3 cards of a deck."
        self.assertTrue(sanitize_deck_top_bottom_selection_mode(side, raw))
        self.assertEqual(
            side.abilities[0].effects[0].target.selection_mode,
            SelectionMode.AUTOMATIC_NEXT,
        )

    def test_territory_enhancement_used_by_scope_expanded(self) -> None:
        """Expands 'If used by a N.T. Hero' on Territory-class GE to ['battle', 'territory']."""
        side = CardSideLogic(
            classes=["Territory"],
            abilities=[
                Ability(
                    ability_id="ab_2_discard_to_reserve_top_5",
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.ZONE_CHECK,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.BATTLE],
                                target_type="hero",
                                alignment="good",
                                testament="NT",
                            ),
                            operator=">=",
                            value=1,
                        )
                    ],
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.RESERVE,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_NEXT,
                                zone_owner="either",
                                scope=[Zone.DECK],
                                count=DynamicValue(fixed_value=5),
                            ),
                            destination=Zone.RESERVE_PILE,
                        )
                    ],
                )
            ],
        )
        raw = "If used by a N.T. Hero, you may discard an evil card in territory to reserve the top or bottom 5 cards of a deck."
        self.assertTrue(sanitize_territory_enhancement_used_by_scope(side, "GE", raw))
        self.assertEqual(
            side.abilities[0].conditions[0].selector.scope,
            [Zone.BATTLE, Zone.TERRITORY],
        )

    def test_territory_enhancement_if_played_in_battle_stays_battle(self) -> None:
        """Preserves ['battle'] when the condition explicitly requires battle."""
        side = CardSideLogic(
            classes=["Territory"],
            abilities=[
                Ability(
                    ability_id="capture_if_in_battle",
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.ZONE_CHECK,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.BATTLE],
                                target_type="hero",
                            ),
                            operator=">=",
                            value=1,
                        )
                    ],
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.CAPTURE,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="opponent",
                                scope=[Zone.BATTLE],
                                target_type="evil_character",
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ],
        )
        raw = "If used by a Hero in battle, capture an Evil Character."
        self.assertFalse(sanitize_territory_enhancement_used_by_scope(side, "GE", raw))
        self.assertEqual(side.abilities[0].conditions[0].selector.scope, [Zone.BATTLE])

    def test_independent_band_sentence_sets_dependency_always(self) -> None:
        """Sets dependency='always' on standalone banding sentence after optional step."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="resurrect_and_band",
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.RESURRECT,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.DISCARD_PILE],
                                target_type="hero",
                                count=DynamicValue(fixed_value=1),
                            ),
                            destination=Zone.TERRITORY,
                            dependency="always",
                        ),
                        ActionEffect(
                            step=2,
                            action=ActionVerb.BAND,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="both",
                                scope=[Zone.HAND, Zone.TERRITORY],
                                target_type="hero",
                                count=DynamicValue(min_value=0, max_value=5),
                            ),
                            dependency="if_previous_successful",
                        ),
                    ],
                )
            ]
        )
        raw = "Interrupt the battle. You may resurrect a Gospel human Hero. Hero may band to up to 5 Gospel Heroes."
        self.assertTrue(sanitize_independent_band_step_dependency(side, raw))
        self.assertEqual(side.abilities[0].effects[1].dependency, "always")

    def test_dependent_band_to_that_hero_keeps_if_previous_successful(self) -> None:
        """Preserves if_previous_successful when banding references 'that Hero'."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="resurrect_band_that_hero",
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.RESURRECT,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.DISCARD_PILE],
                                target_type="hero",
                                count=DynamicValue(fixed_value=1),
                            ),
                            destination=Zone.TERRITORY,
                            dependency="always",
                        ),
                        ActionEffect(
                            step=2,
                            action=ActionVerb.BAND,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.TERRITORY],
                                target_type="hero",
                                count=DynamicValue(fixed_value=1),
                            ),
                            dependency="if_previous_successful",
                        ),
                    ],
                )
            ]
        )
        raw = "You may resurrect a meek Hero. Hero may band to that Hero."
        self.assertFalse(sanitize_independent_band_step_dependency(side, raw))
        self.assertEqual(side.abilities[0].effects[1].dependency, "if_previous_successful")

    def test_independent_optional_sentences_split_and_band_owner_controller(self) -> None:
        """Splits two standalone optional sentences into separate is_optional abilities and narrows band owner."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="talitha_kum_resurrect_band",
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.RESURRECT,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.DISCARD_PILE],
                                target_type="hero",
                                count=DynamicValue(fixed_value=1),
                            ),
                            destination=Zone.TERRITORY,
                            dependency="always",
                        ),
                        ActionEffect(
                            step=2,
                            action=ActionVerb.BAND,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="both",
                                scope=[Zone.HAND, Zone.TERRITORY],
                                target_type="hero",
                                count=DynamicValue(min_value=0, max_value=5),
                            ),
                            dependency="always",
                        ),
                    ],
                )
            ]
        )
        raw = "Interrupt the battle. You may resurrect a Gospel human Hero. Hero may band to up to 5 Gospel Heroes."
        self.assertTrue(sanitize_unqualified_band_zone_owner(side, raw))
        self.assertTrue(sanitize_split_independent_optional_sentences(side, raw))
        self.assertEqual(len(side.abilities), 2)
        self.assertTrue(side.abilities[0].is_optional)
        self.assertEqual([e.action for e in side.abilities[0].effects], [ActionVerb.RESURRECT])
        self.assertTrue(side.abilities[1].is_optional)
        self.assertEqual([e.action for e in side.abilities[1].effects], [ActionVerb.BAND])
        self.assertEqual(side.abilities[1].effects[0].step, 1)
        self.assertEqual(side.abilities[1].effects[0].target.zone_owner, "controller")

    def test_band_owner_preserves_both_for_any_either_opponent_qualifiers(self) -> None:
        """Preserves zone_owner='both' when banding explicitly specifies 'any', 'either', or 'opponent'."""
        for raw in (
            "May band to any Purple Brigade Hero.",
            "Hero may band to a Hero in either territory.",
            "May band to an opponent's Evil Character.",
        ):
            side = CardSideLogic(
                abilities=[
                    Ability(
                        ability_id="qualified_band",
                        is_optional=True,
                        effects=[
                            ActionEffect(
                                step=1,
                                action=ActionVerb.BAND,
                                target=TargetSelector(
                                    selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                    zone_owner="both",
                                    scope=[Zone.HAND, Zone.TERRITORY],
                                    target_type="hero",
                                    count=DynamicValue(fixed_value=1),
                                ),
                            )
                        ],
                    )
                ]
            )
            self.assertFalse(sanitize_unqualified_band_zone_owner(side, raw))
            self.assertEqual(side.abilities[0].effects[0].target.zone_owner, "both")

    def test_star_ability_count_ignores_special_ability_numbers(self) -> None:
        """Restores fixed_value=1 on StarAbility 'Reserve the top card of a deck.' despite leaked up-to-5."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="star_reserve_top_deck",
                    is_star=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.RESERVE,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_NEXT,
                                zone_owner="either",
                                scope=[Zone.DECK],
                                count=DynamicValue(min_value=0, max_value=5),
                            ),
                            destination=Zone.RESERVE_PILE,
                        )
                    ],
                )
            ]
        )
        self.assertTrue(sanitize_star_ability_counts(side, "Reserve the top card of a deck."))
        cnt = side.abilities[0].effects[0].target.count
        self.assertEqual(cnt.fixed_value, 1)
        self.assertIsNone(cnt.min_value)
        self.assertIsNone(cnt.max_value)


class TestDistExportsRegression(unittest.TestCase):
    """End-to-end regression assertions on regenerated dist exports."""

    @classmethod
    def setUpClass(cls) -> None:
        ext_path = BASE_DIR / "data" / "dist" / "cards_extended_with_ordir_fuzzy.json"
        logic_path = BASE_DIR / "data" / "dist" / "cards_logic.json"
        if not ext_path.exists() or not logic_path.exists():
            raise unittest.SkipTest("dist files not present")
        ext_cards = json.loads(ext_path.read_text(encoding="utf-8"))["cards"]
        cls.ext_by_id = {str(c.get("Id")): c for c in ext_cards}
        logic_data = json.loads(logic_path.read_text(encoding="utf-8"))
        raw_map = logic_data.get("cards", logic_data)
        cls.logic_by_id = (
            {str(x.get("card_id")): x for x in raw_map}
            if isinstance(raw_map, list)
            else {str(k): v for k, v in raw_map.items()}
        )

    def test_sower_and_burning_the_weeds_have_gold_brigade(self) -> None:
        """Sower [EoT] (1974400587) and Burning the Weeds (-1398373996) export Gold brigade."""
        self.assertEqual(self.ext_by_id["1974400587"]["CardSides"]["top"]["Brigades"], ["Gold"])
        self.assertEqual(self.ext_by_id["-1398373996"]["CardSides"]["top"]["Brigades"], ["Gold"])

    def test_tubal_cain_artifact_or_weapon_any_of(self) -> None:
        """Tubal-cain (-421111923) uses any_of for Artifact or Weapon."""
        step2 = self.logic_by_id["-421111923"]["sides"]["top"]["abilities"][0]["effects"][1]
        tgt = step2["target"]
        self.assertIsNone(tgt.get("target_type"))
        self.assertEqual(tgt.get("classes", []), [])
        branches = tgt["any_of"]
        self.assertEqual(len(branches), 2)
        self.assertEqual(branches[0].get("target_type"), "artifact")
        self.assertEqual(branches[1].get("classes"), ["Weapon"])

    def test_reveal_good_dominant_cards(self) -> None:
        """Bartholomew (-1134381534), Jairus (-753350553), and Bartimaeus (-1285639128) target dominant."""
        for cid in ("-1134381534", "-753350553", "-1285639128"):
            reveal_types = [
                st["target"]["target_type"]
                for ab in self.logic_by_id[cid]["sides"]["top"]["abilities"]
                for st in ab.get("costs", []) + ab.get("effects", [])
                if st["action"] == "reveal"
            ]
            self.assertTrue(reveal_types, f"No reveal steps found for {cid}")
            self.assertTrue(all(tt == "dominant" for tt in reveal_types), f"{cid}: {reveal_types}")

    def test_queen_tahpenes_choice_group_and_context_scope(self) -> None:
        """Queen Tahpenes (1342529542) splits hand vs discard_pile into choice_group with context_scope."""
        reveal_abs = [
            ab
            for ab in self.logic_by_id["1342529542"]["sides"]["top"]["abilities"]
            if any(st["action"] == "reveal" for st in ab.get("effects", []))
        ]
        self.assertEqual(len(reveal_abs), 2)
        self.assertEqual(len({ab["choice_group"] for ab in reveal_abs}), 1)
        self.assertIsNotNone(reveal_abs[0]["choice_group"])
        scopes = [ab["effects"][0]["target"]["scope"] for ab in reveal_abs]
        self.assertEqual(sorted(scopes), [["discard_pile"], ["hand"]])
        for ab in reveal_abs:
            self.assertTrue(ab["effects"][0]["creates_context_scope"])
            self.assertEqual(ab["effects"][0]["target"]["selection_mode"], "automatic_all")

    def test_pharaohs_dream_automatic_next(self) -> None:
        """Pharaoh's Dream (-628968540) uses automatic_next for discarding top 3 cards."""
        ab = next(
            a
            for a in self.logic_by_id["-628968540"]["sides"]["top"]["abilities"]
            if a["ability_id"] == "discard_top_3_cards"
        )
        self.assertEqual(ab["effects"][0]["target"]["selection_mode"], "automatic_next")

    def test_burning_the_weeds_territory_used_by_scope(self) -> None:
        """Burning the Weeds (-1398373996) checks ['battle', 'territory'] for N.T. Hero condition."""
        top_abs = self.logic_by_id["-1398373996"]["sides"]["top"]["abilities"]
        cond_abs = [a for a in top_abs if a.get("conditions")]
        self.assertEqual(len(cond_abs), 2)
        for ab in cond_abs:
            self.assertEqual(ab["conditions"][0]["selector"]["scope"], ["battle", "territory"])
            cost_tgt = ab["costs"][0]["target"]
            self.assertEqual(cost_tgt["scope"], ["territory"])
            self.assertEqual(cost_tgt["alignment"], "evil")
            self.assertEqual(cost_tgt["zone_owner"], "controller")

    def test_talitha_kum_independent_optional_abilities_and_band_owner(self) -> None:
        """Talitha Kum! (GoC) (-1043513106) splits resurrect and band into separate optional abilities with controller band owner."""
        top_abs = self.logic_by_id["-1043513106"]["sides"]["top"]["abilities"]
        res_abs = [
            a
            for a in top_abs
            if not a.get("is_star")
            and len(a.get("effects", [])) == 1
            and a["effects"][0]["action"] == "resurrect"
        ]
        band_abs = [
            a
            for a in top_abs
            if not a.get("is_star")
            and len(a.get("effects", [])) == 1
            and a["effects"][0]["action"] == "band"
        ]
        self.assertEqual(len(res_abs), 1)
        self.assertTrue(res_abs[0]["is_optional"])
        self.assertEqual(res_abs[0]["effects"][0]["target"]["zone_owner"], "controller")

        self.assertEqual(len(band_abs), 1)
        self.assertTrue(band_abs[0]["is_optional"])
        self.assertEqual(band_abs[0]["effects"][0]["dependency"], "always")
        self.assertEqual(band_abs[0]["effects"][0]["target"]["zone_owner"], "controller")

    def test_star_abilities_singular_count_fixed_value_1(self) -> None:
        """Talitha Kum! (-1043513106) and Lost Child Found (1004847472) star abilities use fixed_value=1."""
        for cid, ab_id in (
            ("-1043513106", "star_reserve_top_deck"),
            ("1004847472", "star_play_lost_soul_from_deck"),
        ):
            ab = next(
                a
                for a in self.logic_by_id[cid]["sides"]["top"]["abilities"]
                if a["ability_id"] == ab_id
            )
            cnt = ab["effects"][0]["target"]["count"]
            self.assertEqual(cnt.get("fixed_value"), 1, f"{cid}/{ab_id}: {cnt}")
            self.assertIsNone(cnt.get("min_value"), f"{cid}/{ab_id}: {cnt}")
            self.assertIsNone(cnt.get("max_value"), f"{cid}/{ab_id}: {cnt}")


if __name__ == "__main__":
    unittest.main()

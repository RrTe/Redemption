"""Regression tests for generic AST parser, sanitizer, and CardLinker fixes."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))
if str(ROOT_DIR / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT_DIR / "scripts"))

from models.enums import ActionVerb, ActivationMode, ConditionType, ModifierType, SelectionMode, StateFilter, TriggerEvent, Zone
from models.logic.ability import Ability
from models.logic.action_effect import ActionEffect
from models.logic.card_logic import CardSideLogic
from models.logic.condition_expression import ConditionExpression
from models.logic.dynamic_value import DynamicValue
from models.logic.modifier import Modifier
from models.logic.target_selector import TargetSelector
from rules.effect_payload_rules import (
    sanitize_cannot_be_ignored_actions,
    sanitize_gain_effect_payloads,
)
from rules.target_type_rules import (
    sanitize_book_card_reference_targets,
    sanitize_collapsed_or_character_any_of,
    sanitize_convert_to_meek,
    sanitize_lost_soul_target_types,
    sanitize_missing_scripture_references,
    sanitize_site_alignment,
    sanitize_site_or_fortress_any_of,
)
from rules.trigger_rules import (
    sanitize_on_rescued_lost_soul_owner,
    sanitize_opponent_uses_ability_trigger_subject,
)
from rules.zone_scope_rules import (
    sanitize_add_to_battle_default_scope,
    sanitize_band_multi_zone_scope,
    sanitize_context_scope_references,
    sanitize_exclusive_zone_or_choice_group,
    sanitize_hand_discard_selection_mode,
    sanitize_lone_battle_conditions,
    sanitize_lost_soul_destinations,
    sanitize_opponent_hand_advantage_conditions,
    sanitize_plural_opponent_negate_and_search_modes,
    sanitize_whole_hand_look_selection_mode,
)
from scripts.utils.ability_patterns import extract_condition_prefix, parse_protection_condition_clause
from scripts.utils.card_linker import CardLinker, _link_selector_targets, normalize_chained_targets
from scripts.utils.target_parser import build_target_selector


class TestAstInboxFixes(unittest.TestCase):
    """Validates generic fixes for Abraham (CoW) and Covenant with David (PoC) patterns."""

    def test_site_never_receives_good_or_evil_alignment_in_parser_or_sanitizer(self) -> None:
        """Site targets must never retain 'good' or 'evil' alignment."""
        sel = build_target_selector("good site in play")
        self.assertEqual(sel.target_type, "site")
        self.assertIsNone(sel.alignment)

        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="play_site",
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.PLAY,
                            effect_type="instant",
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.DECK],
                                target_type="site",
                                alignment="good",
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        changed = sanitize_site_alignment(side)
        self.assertTrue(changed)
        self.assertIsNone(side.abilities[0].effects[0].target.alignment)

    def test_site_or_fortress_expands_into_any_of_branches(self) -> None:
        """Dropped Fortress half of 'Site or [good] Fortress' is restored as any_of branches."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="covenant_david_play_deck",
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.PLAY,
                            effect_type="instant",
                            destination=Zone.TERRITORY,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.DECK],
                                target_type="site",
                                alignment="good",
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        raw = "You may play a Site or good Fortress from deck (or Reserve if used by David)."
        changed = sanitize_site_or_fortress_any_of(side, raw)
        self.assertTrue(changed)
        tgt = side.abilities[0].effects[0].target
        self.assertIsNone(tgt.target_type)
        self.assertIsNone(tgt.alignment)
        self.assertEqual(len(tgt.any_of), 2)
        self.assertEqual(tgt.any_of[0].target_type, "site")
        self.assertIsNone(tgt.any_of[0].alignment)
        self.assertEqual(tgt.any_of[1].target_type, "fortress")
        self.assertEqual(tgt.any_of[1].alignment, "good")

    def test_card_linker_excludes_non_characters_for_character_target_types(self) -> None:
        """Character-name target_card_ids linking must exclude Covenants, Artifacts, and Enhancements."""
        linker = CardLinker([
            {"Id": "100", "IsCharacter": True, "CardSides": {"top": {"Name": "David (PoC)", "Type": "Hero"}}},
            {"Id": "2020698611", "IsCharacter": False, "CardSides": {"shared": {"Name": "Covenant with David (PoC)"}}},
            {"Id": "300", "IsCharacter": False, "CardSides": {"top": {"Name": "David's Harp", "Type": "Artifact"}}},
        ])
        sel = TargetSelector(
            selection_mode=SelectionMode.AUTOMATIC_ALL,
            zone_owner="controller",
            scope=[Zone.BATTLE],
            target_type="hero",
            card_titles=["David"],
        )
        _link_selector_targets(sel, linker)
        self.assertEqual(sel.target_card_ids, ["100"])

    def test_plural_opponent_negate_and_search_modes_normalized(self) -> None:
        """Plural opponent negate becomes automatic_all non-optional; search gets manual_controller -> hand."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="negate_opponent_neutral_cards",
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.NEGATE,
                            effect_type="instant",
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_OPPONENT,
                                zone_owner="opponent",
                                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                                alignment="neutral",
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                ),
                Ability(
                    ability_id="search_deck_genesis_hero",
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.SEARCH,
                            effect_type="instant",
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_SELF,
                                zone_owner="controller",
                                scope=[Zone.DECK],
                                target_type="hero",
                                alignment="good",
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                ),
                Ability(
                    ability_id="band_to_genesis_hero",
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.BAND,
                            effect_type="instant",
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.HAND, Zone.TERRITORY],
                                target_type="hero",
                                alignment="good",
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                ),
            ]
        )
        raw = (
            "Negate opponent's neutral cards. Search deck for a Genesis 12-24 Hero. "
            "May band to a Genesis 12-24 Hero. Cannot be negated."
        )
        self.assertTrue(sanitize_plural_opponent_negate_and_search_modes(side, raw))
        self.assertTrue(sanitize_missing_scripture_references(side, raw))

        neg_ab = side.abilities[0]
        self.assertFalse(neg_ab.is_optional)
        self.assertEqual(neg_ab.effects[0].target.selection_mode, SelectionMode.AUTOMATIC_ALL)
        self.assertIsNone(neg_ab.effects[0].target.count)

        search_eff = side.abilities[1].effects[0]
        self.assertEqual(search_eff.target.selection_mode, SelectionMode.MANUAL_CONTROLLER)
        self.assertEqual(search_eff.destination, Zone.HAND)
        self.assertEqual(search_eff.target.references, ["Genesis 12-24"])

        band_eff = side.abilities[2].effects[0]
        self.assertEqual(band_eff.target.references, ["Genesis 12-24"])

    def test_exclusive_zone_or_look_splits_into_choice_group(self) -> None:
        """Exclusive 'look at ... hand or Reserve' splits into a per-zone choice_group."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="look_at_opponents_hand_or_reserve",
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.LOOK,
                            effect_type="instant",
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="opponent",
                                scope=[Zone.HAND, Zone.RESERVE_PILE],
                                target_type="card",
                            ),
                        )
                    ],
                )
            ]
        )
        raw = "If put in play, you may look at opponent's hand or Reserve."
        self.assertTrue(sanitize_exclusive_zone_or_choice_group(side, raw))
        self.assertEqual(len(side.abilities), 2)
        self.assertEqual(side.abilities[0].choice_group, "choice_1")
        self.assertEqual(side.abilities[1].choice_group, "choice_1")
        self.assertEqual(side.abilities[0].effects[0].target.scope, [Zone.HAND])
        self.assertEqual(side.abilities[1].effects[0].target.scope, [Zone.RESERVE_PILE])

    def test_convert_to_meek_sets_target_is_meek(self) -> None:
        """'convert <target> to meek' sets target.is_meek = True on convert steps."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="convert_to_meek_take_good_ot",
                    is_optional=True,
                    costs=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.CONVERT,
                            effect_type="instant",
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_SELF,
                                zone_owner="controller",
                                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                                target_type="hero",
                                alignment="good",
                            ),
                        )
                    ],
                    effects=[
                        ActionEffect(
                            step=2,
                            action=ActionVerb.TAKE,
                            effect_type="instant",
                            destination=Zone.HAND,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.DECK],
                                target_type="card",
                                alignment="good",
                                testament="OT",
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        raw = "You may convert this card to meek to take a good O.T. card from deck."
        self.assertTrue(sanitize_convert_to_meek(side, raw))
        self.assertTrue(side.abilities[0].costs[0].target.is_meek)

    def test_add_to_battle_default_scope_and_collapsed_or_any_of(self) -> None:
        """Unspecified add-to-battle defaults to ['hand', 'territory'] and splits '<A> or <B>' into any_of."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="perplexing_vision_add_to_battle",
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.ADD_TO_BATTLE,
                            effect_type="instant",
                            destination=Zone.BATTLE,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.TERRITORY],
                                target_type="evil_character",
                                alignment="evil",
                                is_human=True,
                                references=["Daniel"],
                                identifiers=["Magician"],
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        raw = "You may take an evil Daniel card from deck. You may add an evil Daniel human or a magician to battle."
        self.assertTrue(sanitize_add_to_battle_default_scope(side, raw))
        self.assertTrue(sanitize_collapsed_or_character_any_of(side, raw))

        tgt = side.abilities[0].effects[0].target
        self.assertEqual(tgt.scope, [Zone.HAND, Zone.TERRITORY])
        self.assertIsNone(tgt.is_human)
        self.assertEqual(tgt.references, [])
        self.assertEqual(tgt.identifiers, [])
        self.assertEqual(len(tgt.any_of), 2)
        self.assertTrue(tgt.any_of[0].is_human)
        self.assertEqual(tgt.any_of[0].references, ["Daniel"])
        self.assertEqual(tgt.any_of[1].identifiers, ["Magician"])

        # Negative test: explicit 'from territory' must keep ['territory']
        explicit_side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="add_hero_from_territory",
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.ADD_TO_BATTLE,
                            effect_type="instant",
                            destination=Zone.BATTLE,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.TERRITORY],
                                target_type="hero",
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        self.assertFalse(sanitize_add_to_battle_default_scope(explicit_side, "You may add a Hero from territory to battle."))
        self.assertEqual(explicit_side.abilities[0].effects[0].target.scope, [Zone.TERRITORY])

    def test_star_lost_soul_target_type_and_negate_lost_soul(self) -> None:
        """Star play Lost Soul and negate Lost Soul never degrade to character/card."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="star_play_lost_soul_from_deck",
                    is_star=True,
                    activation_mode=ActivationMode.TRIGGERED,
                    trigger_event=TriggerEvent.STAR_PHASE,
                    is_optional=False,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.PLAY,
                            effect_type="instant",
                            destination=Zone.IN_PLAY,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="either",
                                scope=[Zone.DECK],
                                target_type="character",
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        changed = sanitize_lost_soul_target_types(
            side,
            "Interrupt the battle.",
            star_raw_text="STAR: Play a Lost Soul from a deck.",
        )
        self.assertTrue(changed)
        self.assertEqual(side.abilities[0].effects[0].target.target_type, "lost_soul")

        neg_side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="negate_ls",
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.NEGATE,
                            effect_type="ongoing",
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="either",
                                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                                target_type="card",
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        self.assertTrue(sanitize_lost_soul_target_types(neg_side, "You may negate a Lost Soul."))
        self.assertEqual(neg_side.abilities[0].effects[0].target.target_type, "lost_soul")

    def test_star_abilities_always_optional_in_merge(self) -> None:
        """Stage 10 merge enforces is_optional=True on all incoming Star abilities."""
        from scripts import __name__ as _  # noqa: F401
        import importlib.util

        spec = importlib.util.spec_from_file_location("verify_logic", ROOT_DIR / "scripts" / "10_verify_logic.py")
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        incoming = {
            "abilities": [
                {
                    "ability_id": "star_play_lost_soul_from_deck",
                    "is_star": True,
                    "is_optional": False,
                    "activation_mode": "triggered",
                    "trigger_event": "star_phase",
                    "effects": [],
                }
            ]
        }
        merged = mod.merge_side_ast(None, incoming, is_star_entry=True)
        self.assertTrue(merged["abilities"][0]["is_optional"])

    def test_lone_attack_condition_uses_state_filter_in_battle(self) -> None:
        """'lone <Hero>' collapses redundant in_play count_comparison into battle lone filter."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="draw_when_lone_isamuel_attacks",
                    activation_mode=ActivationMode.TRIGGERED,
                    trigger_event=TriggerEvent.ON_ATTACK,
                    is_optional=True,
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.ZONE_CHECK,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.BATTLE],
                                target_type="hero",
                                alignment="good",
                                references=["I Samuel"],
                            ),
                            operator="==",
                            value=1,
                        ),
                        ConditionExpression(
                            condition_type=ConditionType.COUNT_COMPARISON,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                                target_type="hero",
                                alignment="good",
                                references=["I Samuel"],
                            ),
                            operator="==",
                            value=1,
                        ),
                    ],
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.DRAW,
                            effect_type="instant",
                            destination=Zone.HAND,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_NEXT,
                                zone_owner="controller",
                                scope=[Zone.DECK],
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        raw = "If put in play, you may take a I Samuel Hero from deck or Reserve. If your lone I Samuel Hero attacks, you may draw 1."
        self.assertTrue(sanitize_lone_battle_conditions(side, raw))
        conds = side.abilities[0].conditions
        self.assertEqual(len(conds), 1)
        self.assertEqual(conds[0].selector.scope, [Zone.BATTLE])
        self.assertIn(StateFilter.LONE, conds[0].selector.state_filters)

    def test_opponent_uses_draw_ability_populates_trigger_subject(self) -> None:
        """Opponent draw/search ability triggers restrict trigger_subject to opponent abilities."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="draw_on_opponent_draw_ability",
                    activation_mode=ActivationMode.TRIGGERED,
                    trigger_event=TriggerEvent.ON_DRAW,
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.DRAW,
                            effect_type="instant",
                            destination=Zone.HAND,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_NEXT,
                                zone_owner="controller",
                                scope=[Zone.DECK],
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        raw = "If an opponent uses a good or evil draw ability, you may draw 1."
        self.assertTrue(sanitize_opponent_uses_ability_trigger_subject(side, raw))
        ts = side.abilities[0].trigger_subject
        self.assertIsNotNone(ts)
        self.assertEqual(ts.zone_owner, "opponent")
        self.assertTrue(ts.targets_abilities)
        self.assertEqual(ts.ability_target_actions, ["draw"])
        self.assertEqual(ts.used_by, "opponent")
        self.assertIsNone(ts.alignment)

    def test_book_card_reference_promotes_card_titles_to_references(self) -> None:
        """'a Joshua card from deck' promotes title-only card_titles to references."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="joshuas_covenant_exchange",
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.EXCHANGE,
                            effect_type="instant",
                            destination=Zone.DECK,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.HAND],
                                target_type="card",
                                count=DynamicValue(fixed_value=1),
                            ),
                        ),
                        ActionEffect(
                            step=2,
                            action=ActionVerb.EXCHANGE,
                            effect_type="instant",
                            destination=Zone.HAND,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.DECK],
                                target_type="card",
                                card_titles=["Joshua"],
                                target_card_ids=["123", "456"],
                                count=DynamicValue(fixed_value=1),
                            ),
                        ),
                    ],
                )
            ]
        )
        raw = "You may exchange a card from hand with a Joshua card from deck."
        self.assertTrue(sanitize_book_card_reference_targets(side, raw))
        tgt = side.abilities[0].effects[1].target
        self.assertEqual(tgt.references, ["Joshua"])
        self.assertEqual(tgt.card_titles, [])
        self.assertEqual(tgt.target_card_ids, [])

    def test_on_rescued_lost_soul_keeps_controller_owner_and_optionality(self) -> None:
        """Lost Soul 'If rescued, you may draw 1.' sets draw owner to controller and keeps is_optional."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="rescued_draw_1",
                    activation_mode=ActivationMode.TRIGGERED,
                    trigger_event=TriggerEvent.ON_RESCUED,
                    is_optional=False,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.DRAW,
                            effect_type="instant",
                            destination=Zone.HAND,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_NEXT,
                                zone_owner="opponent",
                                scope=[Zone.DECK],
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        self.assertTrue(sanitize_on_rescued_lost_soul_owner(side, "Lost Soul", "If rescued, you may draw 1."))
        self.assertEqual(side.abilities[0].effects[0].target.zone_owner, "controller")
        self.assertTrue(side.abilities[0].is_optional)

        # Negative test: already controller and optional stays unchanged
        keep_side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="rescued_draw_ok",
                    activation_mode=ActivationMode.TRIGGERED,
                    trigger_event=TriggerEvent.ON_RESCUED,
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.DRAW,
                            effect_type="instant",
                            destination=Zone.HAND,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_NEXT,
                                zone_owner="controller",
                                scope=[Zone.DECK],
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        self.assertFalse(
            sanitize_on_rescued_lost_soul_owner(
                keep_side,
                "Lost Soul",
                "If rescued, you may draw 1.",
            )
        )
        self.assertEqual(keep_side.abilities[0].effects[0].target.zone_owner, "controller")

    def test_lost_soul_give_to_opponent_uses_land_of_bondage_and_owner(self) -> None:
        """Lost Soul give to opponent's territory/Land of Bondage normalizes destination and owner."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="give_to_opponent_territory",
                    activation_mode=ActivationMode.TRIGGERED,
                    trigger_event=TriggerEvent.ON_DRAWN,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.GIVE,
                            effect_type="instant",
                            destination=Zone.TERRITORY,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_SELF,
                                zone_owner="controller",
                                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                                target_type="card",
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        raw = "If drawn, give this card to an opponent's territory."
        self.assertTrue(sanitize_lost_soul_destinations(side, "Lost Soul", raw))
        eff = side.abilities[0].effects[0]
        self.assertEqual(eff.destination, Zone.LAND_OF_BONDAGE)
        self.assertEqual(eff.destination_owner, "opponent")
        self.assertEqual(eff.target.target_type, "lost_soul")

        # Negative test: giving an evil character on a Lost Soul stays 'territory'
        char_side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="give_canaanite",
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.GIVE,
                            effect_type="instant",
                            destination=Zone.TERRITORY,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.HAND],
                                target_type="evil_character",
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        self.assertFalse(
            sanitize_lost_soul_destinations(
                char_side,
                "Lost Soul",
                "If attacked, give an evil Canaanite from hand to opponent's territory.",
            )
        )
        self.assertEqual(char_side.abilities[0].effects[0].destination, Zone.TERRITORY)

    def test_lost_soul_exchange_maps_territory_to_land_of_bondage(self) -> None:
        """Lost Soul exchange targeting opponent's territory maps destination to land_of_bondage."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="exchange_with_lost_soul",
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.EXCHANGE,
                            effect_type="instant",
                            destination=Zone.TERRITORY,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="opponent",
                                scope=[Zone.TERRITORY],
                                target_type="lost_soul",
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        raw = "During your turn, if you have not attacked, you may exchange this card with a different Lost Soul in opponent's territory."
        self.assertTrue(sanitize_lost_soul_destinations(side, "Lost Soul", raw))
        eff = side.abilities[0].effects[0]
        self.assertEqual(eff.destination, Zone.LAND_OF_BONDAGE)
        self.assertEqual(eff.destination_owner, "opponent")

    def test_hand_discard_remaps_automatic_self_to_manual_controller(self) -> None:
        """Non-random discard from hand remaps automatic_self to manual_controller."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="discard_controller",
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.DISCARD,
                            effect_type="instant",
                            destination=Zone.DISCARD_PILE,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_SELF,
                                zone_owner="controller",
                                scope=[Zone.HAND],
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        self.assertTrue(
            sanitize_hand_discard_selection_mode(
                side,
                "On activation, each player with more than 6 cards in hand must discard a card from hand.",
            )
        )
        self.assertEqual(
            side.abilities[0].effects[0].target.selection_mode,
            SelectionMode.MANUAL_CONTROLLER,
        )

        # Negative test: 'at random' discard is not rewritten
        rand_side = side.model_copy(deep=True)
        rand_side.abilities[0].effects[0].target.selection_mode = SelectionMode.AUTOMATIC_SELF
        self.assertFalse(
            sanitize_hand_discard_selection_mode(
                rand_side,
                "Discard 1 card from your hand at random.",
            )
        )
        self.assertEqual(
            rand_side.abilities[0].effects[0].target.selection_mode,
            SelectionMode.AUTOMATIC_SELF,
        )

    def test_band_multi_zone_expands_scope(self) -> None:
        """Single band effect listing multiple source zones includes all listed zones."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="band_to_red_warrior",
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.BAND,
                            effect_type="instant",
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.HAND],
                                target_type="hero",
                                brigades=["Red"],
                                classes=["Warrior"],
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        raw = "May band to an O.T. red warrior from hand, Reserve or a territory, or you may draw X (limit 3). Cannot be negated."
        self.assertTrue(sanitize_band_multi_zone_scope(side, raw))
        self.assertEqual(
            side.abilities[0].effects[0].target.scope,
            [Zone.HAND, Zone.RESERVE_PILE, Zone.TERRITORY],
        )

    def test_whole_hand_look_uses_automatic_all_without_count(self) -> None:
        """Whole-hand look effects normalize manual/self modes and drop fixed count."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="look_at_hand",
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.LOOK,
                            effect_type="instant",
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="opponent",
                                scope=[Zone.HAND],
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        raw = "Protect this character from lone Heroes. You may look at opponent's hand."
        self.assertTrue(sanitize_whole_hand_look_selection_mode(side, raw))
        tgt = side.abilities[0].effects[0].target
        self.assertEqual(tgt.selection_mode, SelectionMode.AUTOMATIC_ALL)
        self.assertIsNone(tgt.count)

    def test_counted_random_hand_look_is_preserved(self) -> None:
        """Random/counted hand look effects must keep selection_mode='random' and count."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="look_random_hand",
                    is_optional=True,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.LOOK,
                            effect_type="instant",
                            target=TargetSelector(
                                selection_mode=SelectionMode.RANDOM,
                                zone_owner="opponent",
                                scope=[Zone.HAND],
                                count=DynamicValue(fixed_value=2),
                            ),
                        )
                    ],
                )
            ]
        )
        raw = "You may look at 2 random cards in opponent's hand."
        self.assertFalse(sanitize_whole_hand_look_selection_mode(side, raw))
        tgt = side.abilities[0].effects[0].target
        self.assertEqual(tgt.selection_mode, SelectionMode.RANDOM)
        self.assertEqual(tgt.count.fixed_value, 2)

    def test_cannot_be_ignored_action_converted_to_modifier(self) -> None:
        """Legacy action='cannot be ignored' becomes action='gain' with cannot_be_ignored modifier."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="heretics_cannot_be_ignored",
                    activation_mode=ActivationMode.STATIC,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.CANNOT_BE_IGNORED,
                            effect_type="ongoing",
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                                target_type="evil_character",
                                alignment="evil",
                                identifiers=["Heretic"],
                            ),
                        )
                    ],
                )
            ]
        )
        self.assertTrue(sanitize_cannot_be_ignored_actions(side))
        ab = side.abilities[0]
        self.assertEqual(ab.effects[0].action, ActionVerb.GAIN)
        self.assertEqual(ab.effects[0].effect_type, "ongoing")
        self.assertEqual(len(ab.modifiers), 1)
        self.assertEqual(ab.modifiers[0].modifier_type, ModifierType.CANNOT_BE_IGNORED)
        self.assertEqual(ab.modifiers[0].applies_to, "target_cards")

        # Idempotent on second run.
        self.assertFalse(sanitize_cannot_be_ignored_actions(side))
        self.assertEqual(len(ab.modifiers), 1)

    def test_gain_brigade_and_identifier_moved_to_granted_fields(self) -> None:
        """Brigade and identifier grants leaked into target selectors move to granted_* fields."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="faithful_leaders_gain",
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.GAIN,
                            effect_type="ongoing",
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.IN_PLAY],
                                target_type="character",
                                brigades=["Clay"],
                                identifiers=["Church"],
                            ),
                        )
                    ],
                )
            ]
        )
        raw = "If an Evil Character is converted, it gains clay brigade and the same church identifier as this Hero."
        self.assertTrue(sanitize_gain_effect_payloads(side, raw))
        eff = side.abilities[0].effects[0]
        self.assertEqual(eff.granted_brigades, ["Clay"])
        self.assertEqual(eff.granted_identifiers, ["Church"])
        self.assertEqual(eff.target.brigades, [])
        self.assertEqual(eff.target.identifiers, [])

    def test_gain_quoted_traits_distributed_across_steps(self) -> None:
        """Quoted traits in 'gains \"A\" and \"B\"' populate granted_identifiers across bare gain steps."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="place_and_grant_traits",
                    effects=[
                        ActionEffect(step=2, action=ActionVerb.GAIN, effect_type="ongoing"),
                        ActionEffect(step=3, action=ActionVerb.GAIN, effect_type="ongoing"),
                    ],
                )
            ]
        )
        raw = 'Place on your male human Hero: He gains “High Priest” and “King of Judah”.'
        self.assertTrue(sanitize_gain_effect_payloads(side, raw))
        self.assertEqual(side.abilities[0].effects[0].granted_identifiers, ["High Priest"])
        self.assertEqual(side.abilities[0].effects[1].granted_identifiers, ["King of Judah"])

    def test_gain_ability_clauses_extract_full_text(self) -> None:
        """Ability grants preserve abbreviations like N.T. and apostrophes inside quotes."""
        side_nt = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="grant_protect",
                    effects=[ActionEffect(step=1, action=ActionVerb.GAIN, effect_type="ongoing")],
                )
            ]
        )
        self.assertTrue(
            sanitize_gain_effect_payloads(
                side_nt,
                "That heretic gains the ability, Protect a N.T. Lost Soul from rescue.",
            )
        )
        self.assertEqual(
            side_nt.abilities[0].effects[0].granted_ability,
            "Protect a N.T. Lost Soul from rescue",
        )

        side_apos = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="grant_quoted_ability",
                    effects=[ActionEffect(step=1, action=ActionVerb.GAIN, effect_type="ongoing")],
                )
            ]
        )
        self.assertTrue(
            sanitize_gain_effect_payloads(
                side_apos,
                "That Hero gains the ability, 'Heal a Hero in play or place a demon in play beneath owner's draw pile.'",
            )
        )
        self.assertEqual(
            side_apos.abilities[0].effects[0].granted_ability,
            "Heal a Hero in play or place a demon in play beneath owner's draw pile.",
        )

    def test_gain_stat_mod_and_modifier_abilities_untouched(self) -> None:
        """Gain effects with modifiers or stat mods must not be populated with granted_* fields."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="persians_cannot_be_ignored",
                    modifiers=[Modifier(modifier_type=ModifierType.CANNOT_BE_IGNORED, applies_to="target_cards")],
                    effects=[ActionEffect(step=1, action=ActionVerb.GAIN, effect_type="ongoing")],
                ),
                Ability(
                    ability_id="stat_gain",
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.GAIN,
                            effect_type="ongoing",
                            strength_mod=2,
                            toughness_mod=2,
                        )
                    ],
                ),
            ]
        )
        self.assertFalse(sanitize_gain_effect_payloads(side, "Persians cannot be ignored. Hero gains 2/2."))
        self.assertIsNone(side.abilities[0].effects[0].granted_ability)
        self.assertIsNone(side.abilities[1].effects[0].granted_ability)

    def test_opponent_hand_advantage_sanitizer_and_guards(self) -> None:
        """Normalizes inverted, missing, and ambiguous opponent hand_advantage checks."""
        # Inverted controller selector (Better to be Slaves / An Angel Appears pattern)
        side_inv = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="draw_3_if_opponent_has_hand_advantage",
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.HAND_ADVANTAGE,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_SELF,
                                zone_owner="controller",
                                scope=[Zone.HAND],
                            ),
                            operator="==",
                        )
                    ],
                    effects=[ActionEffect(step=1, action=ActionVerb.DRAW, effect_type="instant")],
                )
            ]
        )
        raw_inv = "You may capture up to 3 humans. If opponent has hand advantage, you may draw 3. Cannot be prevented."
        self.assertTrue(sanitize_opponent_hand_advantage_conditions(side_inv, raw_inv))
        cond_inv = side_inv.abilities[0].conditions[0]
        self.assertEqual(cond_inv.operator, ">")
        self.assertEqual(cond_inv.value, 0)
        self.assertEqual(cond_inv.selector.zone_owner, "opponent")
        self.assertEqual(cond_inv.selector.selection_mode, SelectionMode.AUTOMATIC_ALL)
        self.assertEqual(cond_inv.selector.scope, [Zone.HAND])
        self.assertEqual(cond_inv.selector.target_type, "card")
        # Idempotent on second pass
        self.assertFalse(sanitize_opponent_hand_advantage_conditions(side_inv, raw_inv))

        # Missing selector with inverted '< 0' (Ptolemy pattern) and value='opponent' (Simeon pattern)
        side_missing = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="ptolemy_discard",
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.HAND_ADVANTAGE,
                            operator="<",
                            value=0,
                        )
                    ],
                    effects=[ActionEffect(step=1, action=ActionVerb.DISCARD, effect_type="instant")],
                ),
                Ability(
                    ability_id="simeon_devout_underdeck",
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.HAND_ADVANTAGE,
                            operator=">",
                            value="opponent",
                        )
                    ],
                    effects=[ActionEffect(step=1, action=ActionVerb.UNDERDECK, effect_type="instant")],
                ),
            ]
        )
        raw_missing = "If blocking and opponent has hand advantage, you may discard a card."
        self.assertTrue(sanitize_opponent_hand_advantage_conditions(side_missing, raw_missing))
        for ab in side_missing.abilities:
            c = ab.conditions[0]
            self.assertEqual(c.operator, ">")
            self.assertEqual(c.value, 0)
            self.assertEqual(c.selector.zone_owner, "opponent")
            self.assertEqual(c.selector.scope, [Zone.HAND])

        # Guard: mixed controller + opponent wording stays untouched
        side_mixed = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="mixed_hand_check",
                    conditions=[ConditionExpression(condition_type=ConditionType.HAND_ADVANTAGE, operator="<")],
                    effects=[ActionEffect(step=1, action=ActionVerb.BAND, effect_type="instant")],
                )
            ]
        )
        raw_mixed = (
            "If your hand contains more good cards, withdraw. "
            "If opponent has hand advantage, band."
        )
        self.assertFalse(sanitize_opponent_hand_advantage_conditions(side_mixed, raw_mixed))
        self.assertIsNone(side_mixed.abilities[0].conditions[0].selector)

        # Guard: non-hand scope (e.g. misclassified board advantage) stays untouched
        side_board = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="board_adv",
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.HAND_ADVANTAGE,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.IN_PLAY],
                            ),
                            operator=">",
                            value=0,
                        )
                    ],
                    effects=[ActionEffect(step=1, action=ActionVerb.SHUFFLE, effect_type="instant")],
                )
            ]
        )
        self.assertFalse(sanitize_opponent_hand_advantage_conditions(side_board, "If opponent has hand advantage."))
        self.assertEqual(side_board.abilities[0].conditions[0].selector.zone_owner, "controller")

        # Guard: non-opponent advantage text stays untouched
        self.assertFalse(
            sanitize_opponent_hand_advantage_conditions(side_board, "If opponent has board advantage, shuffle.")
        )

    def test_protection_condition_parses_opponent_hand_advantage_variants(self) -> None:
        """Protection condition parser matches both 'hand advantage' and 'more cards in hand'."""
        for clause in (
            "if opponent has hand advantage",
            "if your opponent has hand advantage",
            "if an opponent has more cards in hand than you",
        ):
            conds = parse_protection_condition_clause(clause)
            self.assertEqual(len(conds), 1, msg=clause)
            c = conds[0]
            self.assertEqual(c.condition_type, ConditionType.HAND_ADVANTAGE)
            self.assertEqual(c.operator, ">")
            self.assertEqual(c.value, 0)
            self.assertEqual(c.selector.zone_owner, "opponent")
            self.assertEqual(c.selector.scope, [Zone.HAND])

    def test_if_alone_battle_zone_check_and_count_comparison_add_lone_filter(self) -> None:
        """'If alone' / 'While alone' battle conditions enforce strict lone state_filter."""
        # Simon the Host pattern: zone_check == 1 on battle evil_character without lone
        side_simon = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="simon_the_host_choose_hero_attack",
                    is_optional=True,
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.ZONE_CHECK,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.BATTLE],
                                target_type="evil_character",
                                alignment="evil",
                            ),
                            operator="==",
                            value=1,
                        )
                    ],
                    effects=[ActionEffect(step=1, action=ActionVerb.TAUNT, effect_type="instant")],
                ),
                Ability(
                    ability_id="simon_the_host_cannot_be_negated_check",
                    activation_mode=ActivationMode.STATIC,
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.ZONE_CHECK,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.IN_PLAY, Zone.LAND_OF_BONDAGE, Zone.SET_ASIDE],
                                target_type="lost_soul",
                                is_meek=True,
                            ),
                            operator=">=",
                            value=2,
                        )
                    ],
                    effects=[ActionEffect(step=1, action=ActionVerb.PROTECT, effect_type="ongoing")],
                ),
            ]
        )
        raw_simon = (
            "May band to any number of Pharisees. If alone, you may choose a Hero to attack. "
            "Cannot be negated if you control 2 or more meek Lost Souls."
        )
        self.assertTrue(sanitize_lone_battle_conditions(side_simon, raw_simon))
        self.assertEqual(
            side_simon.abilities[0].conditions[0].selector.state_filters,
            [StateFilter.LONE],
        )
        self.assertEqual(side_simon.abilities[1].conditions[0].selector.state_filters, [])
        # Idempotent on second run
        self.assertFalse(sanitize_lone_battle_conditions(side_simon, raw_simon))

        # Abner / Benaiah pattern: value=None automatic_self battle zone_check
        side_self = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="choose_ot_hero_attack",
                    is_optional=True,
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.ZONE_CHECK,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_SELF,
                                zone_owner="controller",
                                scope=[Zone.BATTLE],
                            ),
                            operator="==",
                        )
                    ],
                    effects=[ActionEffect(step=1, action=ActionVerb.CHOOSE_OPPONENT, effect_type="instant")],
                )
            ]
        )
        self.assertTrue(
            sanitize_lone_battle_conditions(
                side_self,
                "Negate a good card. If alone, you may choose an O.T. Hero to attack. Cannot be prevented.",
            )
        )
        self.assertEqual(side_self.abilities[0].conditions[0].selector.state_filters, [StateFilter.LONE])

        # Titus pattern: automatic_self count_comparison == 1 needs lone state_filter
        side_cc = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="titus_roots_force_block",
                    is_optional=True,
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.COUNT_COMPARISON,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_SELF,
                                zone_owner="controller",
                                scope=[Zone.BATTLE],
                                target_type="hero",
                                alignment="good",
                            ),
                            operator="==",
                            value=1,
                        )
                    ],
                    effects=[ActionEffect(step=1, action=ActionVerb.TAUNT, effect_type="instant")],
                )
            ]
        )
        self.assertTrue(
            sanitize_lone_battle_conditions(
                side_cc,
                "Protect Evil Characters from band abilities. If alone, you may choose an evil N.T. human to block.",
            )
        )
        self.assertEqual(side_cc.abilities[0].conditions[0].selector.state_filters, [StateFilter.LONE])

    def test_lone_sanitizer_collapses_inplay_and_duplicate_battle_counts(self) -> None:
        """Handles value=None paired checks, duplicate battle counts, and in_play attack triggers."""
        # Body Armor pattern: battle zone_check + sub-filtered battle count_comparison == 1
        side_body = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="toss_good_enhancement_if_lone_warrior_blocked",
                    activation_mode=ActivationMode.TRIGGERED,
                    trigger_event=TriggerEvent.ON_BLOCKED,
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.ZONE_CHECK,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.BATTLE],
                                target_type="hero",
                                alignment="good",
                                classes=["Warrior"],
                            ),
                            operator="==",
                        ),
                        ConditionExpression(
                            condition_type=ConditionType.COUNT_COMPARISON,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.BATTLE],
                                target_type="hero",
                                alignment="good",
                                classes=["Warrior"],
                            ),
                            operator="==",
                            value=1,
                        ),
                    ],
                    effects=[ActionEffect(step=1, action=ActionVerb.TOSS, effect_type="instant")],
                )
            ]
        )
        self.assertTrue(
            sanitize_lone_battle_conditions(
                side_body,
                "Protect bearer from evil warriors. If your lone warrior is blocked, you may toss a good Enhancement.",
            )
        )
        self.assertEqual(len(side_body.abilities[0].conditions), 1)
        self.assertEqual(side_body.abilities[0].conditions[0].selector.state_filters, [StateFilter.LONE])

        # David's Tent 1st print pattern: on_attack with in_play count_comparison == 1
        side_tent = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="draw_when_lone_attacks",
                    activation_mode=ActivationMode.TRIGGERED,
                    trigger_event=TriggerEvent.ON_ATTACK,
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.COUNT_COMPARISON,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                                target_type="hero",
                                alignment="good",
                                references=["I Samuel"],
                            ),
                            operator="==",
                            value=1,
                        )
                    ],
                    effects=[ActionEffect(step=1, action=ActionVerb.DRAW, effect_type="instant")],
                )
            ]
        )
        self.assertTrue(
            sanitize_lone_battle_conditions(
                side_tent,
                "If put in play, you may take a I Samuel Hero from deck or Reserve. If your lone I Samuel Hero attacks, you may draw 1.",
            )
        )
        c_tent = side_tent.abilities[0].conditions[0]
        self.assertEqual(c_tent.condition_type, ConditionType.ZONE_CHECK)
        self.assertEqual(c_tent.selector.scope, [Zone.BATTLE])
        self.assertEqual(c_tent.selector.state_filters, [StateFilter.LONE])

        # Blocking alone: Fallen Star (non-on_block gets blocking+lone) and Nicodemus (missing on_block cond)
        side_block = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="fallen_star_withdraw_heroes",
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.ZONE_CHECK,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_SELF,
                                zone_owner="controller",
                                scope=[Zone.BATTLE],
                                target_type="evil_character",
                                alignment="evil",
                            ),
                            operator=">=",
                            value=1,
                        )
                    ],
                    effects=[ActionEffect(step=1, action=ActionVerb.WITHDRAW, effect_type="instant")],
                ),
                Ability(
                    ability_id="ab_3_cannot_be_negated",
                    activation_mode=ActivationMode.STATIC,
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.ZONE_CHECK,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_SELF,
                                zone_owner="controller",
                                scope=[Zone.BATTLE],
                            ),
                            operator="==",
                        )
                    ],
                    modifiers=[Modifier(modifier_type=ModifierType.CANNOT_BE_NEGATED, applies_to="this_side")],
                ),
            ]
        )
        self.assertTrue(
            sanitize_lone_battle_conditions(
                side_block,
                "If this character is blocking alone, you may withdraw all Heroes. Cannot be negated in battle.",
            )
        )
        self.assertEqual(
            side_block.abilities[0].conditions[0].selector.state_filters,
            [StateFilter.LONE, StateFilter.BLOCKING],
        )
        # Standalone "Cannot be negated in battle" must stay untouched
        self.assertEqual(side_block.abilities[1].conditions[0].selector.state_filters, [])

        side_nico = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="draw_if_blocking_alone",
                    activation_mode=ActivationMode.TRIGGERED,
                    trigger_event=TriggerEvent.ON_BLOCK,
                    effects=[ActionEffect(step=1, action=ActionVerb.DRAW, effect_type="instant")],
                )
            ]
        )
        self.assertTrue(
            sanitize_lone_battle_conditions(side_nico, "If blocking alone, you may draw 2.")
        )
        self.assertEqual(len(side_nico.abilities[0].conditions), 1)
        self.assertEqual(side_nico.abilities[0].conditions[0].selector.scope, [Zone.BATTLE])
        self.assertEqual(side_nico.abilities[0].conditions[0].selector.state_filters, [StateFilter.LONE])

    def test_lone_sanitizer_opponent_lone_and_false_positive_guards(self) -> None:
        """Handles opponent lone clauses while guarding protection-only and unrelated battle checks."""
        # Orpah pattern: opponent lone Hero gets lone; 'unless Ruth or Naomi' (value == 0) stays untouched
        side_orpah = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="orpah_stats_increase",
                    activation_mode=ActivationMode.STATIC,
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.ZONE_CHECK,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="opponent",
                                scope=[Zone.BATTLE],
                                target_type="hero",
                                alignment="good",
                            ),
                            operator="==",
                            value=1,
                        ),
                        ConditionExpression(
                            condition_type=ConditionType.ZONE_CHECK,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="both",
                                scope=[Zone.BATTLE],
                                card_titles=["Ruth", "Naomi"],
                            ),
                            operator="==",
                            value=0,
                        ),
                    ],
                    effects=[ActionEffect(step=1, action=ActionVerb.MODIFY_STATS, effect_type="ongoing")],
                )
            ]
        )
        self.assertTrue(
            sanitize_lone_battle_conditions(
                side_orpah,
                "Orpah's abilities increase to 7/8 if blocking a lone Hero unless Ruth or Naomi are in battle.",
            )
        )
        self.assertEqual(side_orpah.abilities[0].conditions[0].selector.state_filters, [StateFilter.LONE])
        self.assertEqual(side_orpah.abilities[0].conditions[1].selector.state_filters, [])

        # Guard 1 (Herod Archelaus pattern): 'from lone Heroes' is protection, NOT an alone condition on 'If blocking'
        side_herod = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="discard_if_blocking",
                    activation_mode=ActivationMode.TRIGGERED,
                    trigger_event=TriggerEvent.ON_BLOCK,
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.ZONE_CHECK,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="controller",
                                scope=[Zone.BATTLE],
                            ),
                            operator="==",
                        )
                    ],
                    effects=[ActionEffect(step=1, action=ActionVerb.DISCARD, effect_type="instant")],
                )
            ]
        )
        self.assertFalse(
            sanitize_lone_battle_conditions(
                side_herod,
                "Protect this card from lone Heroes and opponents' Dominants. If blocking, you may discard a good card from a Reserve.",
            )
        )
        self.assertEqual(side_herod.abilities[0].conditions[0].selector.state_filters, [])

        # Guard 2 (Jude pattern): opponent 'blocked by a crimson character' stays untouched when text has controller 'If alone'
        side_jude = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="jude_play_enhancement",
                    activation_mode=ActivationMode.TRIGGERED,
                    trigger_event=TriggerEvent.ON_BLOCKED,
                    conditions=[
                        ConditionExpression(
                            condition_type=ConditionType.ZONE_CHECK,
                            selector=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="opponent",
                                scope=[Zone.BATTLE],
                                target_type="evil_character",
                                brigades=["Crimson"],
                                alignment="evil",
                            ),
                            operator="==",
                        )
                    ],
                    effects=[ActionEffect(step=1, action=ActionVerb.PLAY, effect_type="instant")],
                )
            ]
        )
        self.assertFalse(
            sanitize_lone_battle_conditions(
                side_jude,
                "If blocked by a crimson character, you may play a N.T. Enhancement. If alone, you may choose a N.T. human to block.",
            )
        )
        self.assertEqual(side_jude.abilities[0].conditions[0].selector.state_filters, [])

    def test_condition_prefix_and_protection_parser_emit_lone_state_filter(self) -> None:
        """Stage 8 condition parsers emit canonical lone/blocking state_filters."""
        rem1, cond1 = extract_condition_prefix("If alone, you may bounce a character.")
        self.assertEqual(rem1, "you may bounce a character.")
        self.assertIsNotNone(cond1)
        assert cond1 is not None
        self.assertEqual(cond1.condition_type, ConditionType.ZONE_CHECK)
        self.assertEqual(cond1.selector.selection_mode, SelectionMode.AUTOMATIC_SELF)
        self.assertEqual(cond1.selector.scope, [Zone.BATTLE])
        self.assertEqual(cond1.selector.state_filters, [StateFilter.LONE])

        rem2, cond2 = extract_condition_prefix("If blocking alone, you may draw 2.")
        self.assertEqual(rem2, "you may draw 2.")
        self.assertIsNotNone(cond2)
        assert cond2 is not None
        self.assertEqual(cond2.selector.state_filters, [StateFilter.BLOCKING, StateFilter.LONE])

        prot_alone = parse_protection_condition_clause("if alone")
        self.assertEqual(len(prot_alone), 1)
        self.assertEqual(prot_alone[0].selector.scope, [Zone.BATTLE])
        self.assertEqual(prot_alone[0].selector.state_filters, [StateFilter.LONE])

        prot_samuel = parse_protection_condition_clause(
            "if the only Hero in battle is Samuel or a Judge with no special ability"
        )
        self.assertEqual(len(prot_samuel), 1)
        self.assertEqual(prot_samuel[0].selector.state_filters, [StateFilter.LONE])

    def test_chained_target_inherits_non_controller_zone_owner(self) -> None:
        """chained_target steps inherit either/opponent/both zone_owner from ref_step."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="ab_1_negate_and_discard",
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.NEGATE,
                            effect_type="instant",
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="either",
                                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                                target_type="enhancement",
                                alignment="evil",
                                count=DynamicValue(fixed_value=1),
                            ),
                        ),
                        ActionEffect(
                            step=2,
                            action=ActionVerb.DISCARD,
                            effect_type="instant",
                            destination=Zone.DISCARD_PILE,
                            target=TargetSelector(
                                selection_mode=SelectionMode.CHAINED_TARGET,
                                zone_owner="controller",
                                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                                ref_step=1,
                            ),
                        ),
                        ActionEffect(
                            step=3,
                            action=ActionVerb.BANISH,
                            effect_type="instant",
                            destination=Zone.BANISH_PILE,
                            target=TargetSelector(
                                selection_mode=SelectionMode.CHAINED_TARGET,
                                zone_owner="controller",
                                scope=[Zone.DISCARD_PILE],
                                ref_step=2,
                            ),
                        ),
                    ],
                )
            ]
        )
        issues = normalize_chained_targets(side)
        self.assertEqual(issues, [])
        self.assertEqual(side.abilities[0].effects[1].target.zone_owner, "either")
        self.assertEqual(side.abilities[0].effects[2].target.zone_owner, "either")

        # Negative test: explicit 'opponent' on chained step is not downgraded to 'controller'
        explicit_side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="ab_explicit_opp",
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.DISCARD,
                            effect_type="instant",
                            destination=Zone.DISCARD_PILE,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.HAND],
                                count=DynamicValue(fixed_value=1),
                            ),
                        ),
                        ActionEffect(
                            step=2,
                            action=ActionVerb.DISCARD,
                            effect_type="instant",
                            destination=Zone.DISCARD_PILE,
                            target=TargetSelector(
                                selection_mode=SelectionMode.CHAINED_TARGET,
                                zone_owner="opponent",
                                scope=[Zone.HAND],
                                ref_step=1,
                            ),
                        ),
                    ],
                )
            ]
        )
        normalize_chained_targets(explicit_side)
        self.assertEqual(explicit_side.abilities[0].effects[1].target.zone_owner, "opponent")

        # Cost-block chained_target also inherits non-controller zone_owner from prior cost
        cost_side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="ab_cost_chain",
                    costs=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.NEGATE,
                            effect_type="instant",
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="opponent",
                                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                                target_type="enhancement",
                                count=DynamicValue(fixed_value=1),
                            ),
                        ),
                        ActionEffect(
                            step=2,
                            action=ActionVerb.DISCARD,
                            effect_type="instant",
                            destination=Zone.DISCARD_PILE,
                            target=TargetSelector(
                                selection_mode=SelectionMode.CHAINED_TARGET,
                                zone_owner="controller",
                                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                                ref_step=1,
                            ),
                        ),
                    ],
                    effects=[
                        ActionEffect(
                            step=3,
                            action=ActionVerb.DRAW,
                            effect_type="instant",
                            destination=Zone.HAND,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_NEXT,
                                zone_owner="controller",
                                scope=[Zone.DECK],
                                count=DynamicValue(fixed_value=1),
                            ),
                        )
                    ],
                )
            ]
        )
        normalize_chained_targets(cost_side)
        self.assertEqual(cost_side.abilities[0].costs[1].target.zone_owner, "opponent")

    def test_stage08_parser_propagates_zone_owner_on_chained_and_context_scope(self) -> None:
        """Stage 8 parser propagates zone_owner into chained_target and context_scope steps."""
        import importlib.util

        spec = importlib.util.spec_from_file_location("parse_abilities", ROOT_DIR / "scripts" / "08_parse_abilities.py")
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        res = mod._parse_single_action_effects("Negate and discard an evil Enhancement.")
        self.assertIsNotNone(res)
        assert res is not None
        _, effects, _ = res
        self.assertEqual(len(effects), 2)
        self.assertEqual(effects[0].target.zone_owner, "either")
        self.assertEqual(effects[1].target.selection_mode, SelectionMode.CHAINED_TARGET)
        self.assertEqual(effects[1].target.zone_owner, "either")

        ctx_ab = mod.parse_colon_clause("Look at a hand: Underdeck 1.", 1)
        self.assertIsNotNone(ctx_ab)
        assert ctx_ab is not None
        self.assertEqual(ctx_ab.effects[0].target.zone_owner, "either")
        self.assertEqual(ctx_ab.effects[1].target.scope, [Zone.CONTEXT_SCOPE])
        self.assertEqual(ctx_ab.effects[1].target.zone_owner, "either")

    def test_sanitize_context_scope_references_rewrites_cost_and_effect_consumers(self) -> None:
        """Follow-up consumer steps after creates_context_scope use context_scope and inherit owner."""
        side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="ends_of_the_earth_reveal_and_play",
                    costs=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.REVEAL,
                            effect_type="instant",
                            creates_context_scope=True,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="either",
                                scope=[Zone.DECK],
                                target_type="card",
                                count=DynamicValue(fixed_value=7),
                            ),
                        )
                    ],
                    effects=[
                        ActionEffect(
                            step=2,
                            action=ActionVerb.PLAY,
                            effect_type="instant",
                            destination=Zone.IN_PLAY,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="either",
                                scope=[Zone.DECK],
                                target_type="lost_soul",
                                count=DynamicValue(fixed_value=1),
                            ),
                        ),
                        ActionEffect(
                            step=3,
                            action=ActionVerb.TAKE,
                            effect_type="instant",
                            destination=Zone.HAND,
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.DECK],
                                target_type="enhancement",
                                count=DynamicValue(fixed_value=1),
                            ),
                        ),
                        ActionEffect(
                            step=4,
                            action=ActionVerb.DRAW,
                            effect_type="instant",
                            destination=Zone.HAND,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_NEXT,
                                zone_owner="controller",
                                scope=[Zone.DECK],
                                count=DynamicValue(fixed_value=1),
                            ),
                        ),
                    ],
                )
            ]
        )
        raw = "Reveal the top 7 cards of a deck: Put a Lost Soul in play and add a revealed Bible icon card to its owner's hand. Draw 1."
        self.assertTrue(sanitize_context_scope_references(side, raw))
        effs = side.abilities[0].effects
        self.assertEqual(effs[0].target.scope, [Zone.CONTEXT_SCOPE])
        self.assertEqual(effs[0].target.zone_owner, "either")
        self.assertEqual(effs[1].target.scope, [Zone.CONTEXT_SCOPE])
        self.assertEqual(effs[1].target.zone_owner, "either")
        # Draw must remain bound to deck/controller
        self.assertEqual(effs[2].target.scope, [Zone.DECK])
        self.assertEqual(effs[2].target.zone_owner, "controller")

        # Negative test: 'from each hand' stays untouched for sanitize_each_hand_scope
        each_hand_side = CardSideLogic(
            abilities=[
                Ability(
                    ability_id="star_ab_1_context_scope",
                    is_star=True,
                    activation_mode=ActivationMode.TRIGGERED,
                    trigger_event=TriggerEvent.STAR_PHASE,
                    effects=[
                        ActionEffect(
                            step=1,
                            action=ActionVerb.REVEAL,
                            effect_type="instant",
                            creates_context_scope=True,
                            target=TargetSelector(
                                selection_mode=SelectionMode.AUTOMATIC_ALL,
                                zone_owner="both",
                                scope=[Zone.HAND],
                            ),
                        ),
                        ActionEffect(
                            step=2,
                            action=ActionVerb.UNDERDECK,
                            effect_type="instant",
                            destination=Zone.DECK,
                            destination_position="bottom",
                            target=TargetSelector(
                                selection_mode=SelectionMode.MANUAL_CONTROLLER,
                                zone_owner="controller",
                                scope=[Zone.HAND],
                                target_type="hero",
                                count=DynamicValue(fixed_value=1),
                            ),
                        ),
                    ],
                )
            ]
        )
        self.assertFalse(
            sanitize_context_scope_references(
                each_hand_side,
                "Reveal all hands: Underdeck a Hero from each hand.",
            )
        )
        self.assertEqual(each_hand_side.abilities[0].effects[1].target.scope, [Zone.HAND])


if __name__ == "__main__":
    unittest.main()

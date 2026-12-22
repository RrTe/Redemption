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
    sanitize_exclusive_zone_or_choice_group,
    sanitize_hand_discard_selection_mode,
    sanitize_lone_battle_conditions,
    sanitize_lost_soul_destinations,
    sanitize_plural_opponent_negate_and_search_modes,
    sanitize_whole_hand_look_selection_mode,
)
from scripts.utils.card_linker import CardLinker, _link_selector_targets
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


if __name__ == "__main__":
    unittest.main()

"""Regression tests for structured `modifier_type: 'instead'` replacement parameters."""

from __future__ import annotations

import json
import unittest
from pathlib import Path

from models.enums.action_verb import ActionVerb
from models.enums.duration import Duration
from models.enums.modifier_type import ModifierType
from models.enums.selection_mode import SelectionMode
from models.enums.trigger_event import TriggerEvent
from models.enums.zone import Zone
from models.logic.card_logic import CardSideLogic
from models.logic.modifier import Modifier, ReplacementParams
from rules.effect_payload_rules import sanitize_next_played_battle_effect_duration
from rules.replacement_rules import (
    enrich_replacement_params,
    sanitize_instead_modifiers,
    sanitize_missing_self_defeat_replacement_ability,
)
from scripts.utils.ability_patterns import extract_modifiers_from_text

DATA_DIR = Path(__file__).resolve().parent.parent / "data" / "dist"


class TestInsteadReplacementParams(unittest.TestCase):
    """Verifies schema backward-compatibility and generic structuring of 'instead' rules."""

    def test_legacy_replacement_params_backward_compatible(self) -> None:
        """Legacy string-only ReplacementParams payloads remain valid without new fields."""
        mod = Modifier.model_validate(
            {
                "modifier_type": "instead",
                "applies_to": "this_ability",
                "replacement_params": {
                    "trigger_event": "on_discard",
                    "replace_with_action": "underdeck",
                },
            }
        )
        self.assertEqual(mod.modifier_type, ModifierType.INSTEAD)
        self.assertIsNotNone(mod.replacement_params)
        self.assertEqual(mod.replacement_params.trigger_event, "on_discard")
        self.assertEqual(mod.replacement_params.replace_with_action, "underdeck")
        self.assertIsNone(mod.replacement_params.replacement_action)
        self.assertIsNone(mod.replacement_params.condition)
        self.assertIsNone(mod.replacement_params.replacement_target)

    def test_conditional_owner_must_alternative(self) -> None:
        """Parses 'If that Hero's owner has a Good card in hand, they must underdeck it instead.'"""
        raw = (
            "You may underdeck a Hero in a territory. "
            "If that Hero's owner has a Good card in hand, they must underdeck it instead."
        )
        rp = enrich_replacement_params(raw, None)
        self.assertIsNotNone(rp)
        self.assertEqual(rp.pattern_kind, "conditional_owner_alternative")
        self.assertEqual(rp.actor, "target_owner")
        self.assertIs(rp.is_optional, False)
        self.assertEqual(rp.replacement_action, ActionVerb.UNDERDECK)

        self.assertIsNotNone(rp.condition)
        self.assertEqual(rp.condition.condition_type, "zone_check")
        self.assertEqual(rp.condition.zone_owner, "target_owner")
        self.assertEqual(rp.condition.scope, [Zone.HAND])
        self.assertEqual(rp.condition.alignment, "good")
        self.assertEqual(rp.condition.target_type, "card")
        self.assertEqual(rp.condition.operator, ">=")
        self.assertEqual(rp.condition.value, 1)

        self.assertIsNotNone(rp.replacement_target)
        self.assertEqual(rp.replacement_target.zone_owner, "target_owner")
        self.assertEqual(rp.replacement_target.scope, [Zone.HAND])
        self.assertEqual(rp.replacement_target.alignment, "good")
        self.assertEqual(rp.replacement_target.target_type, "card")
        self.assertEqual(rp.replacement_target.selection_mode, SelectionMode.MANUAL_OPPONENT)
        self.assertEqual(rp.replacement_target.destination, Zone.DECK)
        self.assertEqual(rp.replacement_target.destination_position, "bottom")

    def test_optional_owner_alternative_and_stage08_hook(self) -> None:
        """Parses optional owner replacement clauses and enriches via Stage-08 helper."""
        raw = "You may underdeck a Hero in a territory. Hero's owner may underdeck a good card from hand instead."
        base_rp = ReplacementParams(
            trigger_event="underdeck a Hero in a territory",
            replace_with_action="underdeck a good card from hand by Hero's owner",
        )
        rp = enrich_replacement_params(raw, base_rp)
        self.assertIsNotNone(rp)
        self.assertEqual(rp.trigger_event, base_rp.trigger_event)
        self.assertEqual(rp.replace_with_action, base_rp.replace_with_action)
        self.assertEqual(rp.pattern_kind, "owner_optional_alternative")
        self.assertEqual(rp.actor, "target_owner")
        self.assertIs(rp.is_optional, True)
        self.assertEqual(rp.replacement_action, ActionVerb.UNDERDECK)
        self.assertEqual(rp.replacement_target.zone_owner, "target_owner")
        self.assertEqual(rp.replacement_target.scope, [Zone.HAND])
        self.assertEqual(rp.replacement_target.alignment, "good")
        self.assertEqual(rp.replacement_target.target_type, "card")
        self.assertEqual(rp.replacement_target.selection_mode, SelectionMode.MANUAL_OPPONENT)

        _, mods = extract_modifiers_from_text("If defeated, you may topdeck it instead.")
        instead_mods = [m for m in mods if m.modifier_type == ModifierType.INSTEAD]
        self.assertEqual(len(instead_mods), 1)
        self.assertEqual(instead_mods[0].replacement_params.replacement_action, ActionVerb.TOPDECK)

    def test_target_type_and_self_and_protected_entity_patterns(self) -> None:
        """Covers Lost Soul replacement, multi-action protection, matching brigade, and duration."""
        # Target-type replacement
        ls_rp = enrich_replacement_params(
            "Discard the top card of opponent's deck. If it is a Lost Soul, put it in play instead.",
            ReplacementParams(trigger_event="discard", replace_with_action="place"),
        )
        self.assertEqual(ls_rp.pattern_kind, "target_type_replacement")
        self.assertEqual(ls_rp.condition.condition_type, "target_match")
        self.assertEqual(ls_rp.condition.target_type, "lost_soul")
        self.assertIsNone(ls_rp.condition.scope)
        self.assertEqual(ls_rp.replacement_action, ActionVerb.PLACE)
        self.assertEqual(ls_rp.replacement_target.destination, Zone.IN_PLAY)

        # Multi-verb protected entity with relative brigade matching
        ht_rp = enrich_replacement_params(
            "If your Revelation Hero is banished, captured, converted or underdecked by an opponent, "
            "you may discard 2 cards matching Hero's brigade from hand or a martyr in territory instead.",
            None,
        )
        self.assertEqual(ht_rp.pattern_kind, "protected_entity_replacement")
        self.assertEqual(ht_rp.intercepted_by, "opponent")
        self.assertEqual(set(ht_rp.intercepted_actions or []), {"banish", "capture", "convert", "underdeck"})
        self.assertEqual(ht_rp.replacement_action, ActionVerb.DISCARD)
        self.assertEqual(ht_rp.replacement_target.scope, [Zone.HAND])
        self.assertEqual(ht_rp.replacement_target.count.fixed_value, 2)
        self.assertTrue(
            any(rf.attribute == "brigade" and rf.relation == "same" for rf in ht_rp.replacement_target.relative_filters)
        )

        # Inline 'placed instead in ...' with turn duration
        dur_rp = enrich_replacement_params(
            "If Joseph is about to be discarded, he may be placed instead in holder's Goshen for 2 turns, "
            "then returned to holder's territory.",
            ReplacementParams(trigger_event="discard", replace_with_action="place"),
            card_name="Joseph the Carpenter",
        )
        self.assertEqual(dur_rp.replacement_action, ActionVerb.PLACE)
        self.assertEqual(dur_rp.duration_turns, 2)
        self.assertIs(dur_rp.is_optional, True)

        # Multi-player 'each player draws 1' replacement
        draw_rp = enrich_replacement_params(
            "While you control another deacon, if an opponent draws because of his special ability, "
            "instead each player draws 1.",
            ReplacementParams(trigger_event="opponent_draws_by_special_ability", replace_with_action="draw"),
        )
        self.assertEqual(draw_rp.replacement_action, ActionVerb.DRAW)
        self.assertEqual(draw_rp.replacement_target.zone_owner, "both")
        self.assertEqual(draw_rp.replacement_target.count.fixed_value, 1)

    def test_exported_cards_logic_instead_coverage(self) -> None:
        """Validates exported cards_logic.json contains structured replacement_params."""
        cards_logic_path = DATA_DIR / "cards_logic.json"
        if not cards_logic_path.exists():
            self.skipTest("data/dist/cards_logic.json not present")

        with cards_logic_path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)

        total = 0
        with_action = 0
        for card in data.values():
            for side in (card.get("sides") or {}).values():
                for mod in side.get("modifiers") or []:
                    if mod.get("modifier_type") == "instead":
                        total += 1
                        rp = mod.get("replacement_params") or {}
                        if rp.get("replacement_action"):
                            with_action += 1
                for ab in side.get("abilities") or []:
                    for mod in ab.get("modifiers") or []:
                        if mod.get("modifier_type") == "instead":
                            total += 1
                            rp = mod.get("replacement_params") or {}
                            if rp.get("replacement_action"):
                                with_action += 1

        self.assertGreater(total, 0)
        self.assertEqual(with_action, total, f"Expected all {total} instead modifiers structured, got {with_action}")

        # Verify Philistine Archer [L] (-990097322) and Egyptian Archer [K] (1240988931)
        for cid in ("-990097322", "-1344878868", "1240988931", "1527694075"):
            mod = data[cid]["sides"]["top"]["abilities"][0]["modifiers"][0]
            rp = mod["replacement_params"]
            self.assertEqual(rp["replacement_action"], "underdeck", cid)
            self.assertEqual(rp["actor"], "target_owner", cid)
            self.assertIs(rp["is_optional"], True, cid)
            tgt = rp["replacement_target"]
            self.assertEqual(tgt["zone_owner"], "target_owner", cid)
            self.assertEqual(tgt["scope"], ["hand"], cid)
            self.assertEqual(tgt["alignment"], "good", cid)
            self.assertEqual(tgt["target_type"], "card", cid)
            self.assertEqual(tgt["selection_mode"], "manual_opponent", cid)

        # Verify Herod's Sword (-1914848849) disambiguated the first modifier to discard from deck
        hs_rp = data["-1914848849"]["sides"]["top"]["abilities"][0]["modifiers"][0]["replacement_params"]
        self.assertEqual(hs_rp["replacement_action"], "discard")
        self.assertEqual(hs_rp["replacement_target"]["scope"], ["deck"])
        self.assertEqual(hs_rp["replacement_target"]["zone_owner"], "target_owner")

        # Verify Heavenly Temple (RoJ AB) (-1197427029) captured all 4 intercepted actions
        ht_rp = data["-1197427029"]["sides"]["top"]["abilities"][0]["modifiers"][0]["replacement_params"]
        self.assertEqual(set(ht_rp["intercepted_actions"]), {"banish", "capture", "convert", "underdeck"})
        self.assertEqual(ht_rp["intercepted_by"], "opponent")

    def test_next_played_battle_effect_duration_sanitizer(self) -> None:
        """Upgrades delayed 'the next ... played this battle' effects to ongoing/until_end_of_battle."""
        side = CardSideLogic.model_validate(
            {
                "abilities": [
                    {
                        "ability_id": "cost_toss_next_evil_enh",
                        "activation_mode": "immediate",
                        "is_optional": True,
                        "is_preventable": False,
                        "costs": [
                            {
                                "step": 1,
                                "action": "topdeck",
                                "target": {
                                    "selection_mode": "automatic_self",
                                    "zone_owner": "controller",
                                    "scope": ["in_play", "set_aside"],
                                    "target_type": "hero",
                                    "alignment": "good",
                                },
                                "destination": "deck",
                                "destination_position": "top",
                            }
                        ],
                        "effects": [
                            {
                                "step": 2,
                                "action": "toss",
                                "effect_type": "instant",
                                "duration": "instant",
                                "target": {
                                    "selection_mode": "automatic_next",
                                    "zone_owner": "both",
                                    "scope": ["battle"],
                                    "target_type": "enhancement",
                                    "alignment": "evil",
                                    "count": {"fixed_value": 1},
                                },
                                "destination": "discard_pile",
                                "dependency": "if_previous_successful",
                            }
                        ],
                        "modifiers": [
                            {"modifier_type": "cannot_be_prevented", "applies_to": "this_ability"}
                        ],
                    }
                ]
            }
        )
        raw = (
            "You may topdeck this Hero to toss the next evil Enhancement played this battle. "
            "Cannot be prevented."
        )
        changed = sanitize_next_played_battle_effect_duration(side, raw)
        self.assertTrue(changed)
        eff = side.abilities[0].effects[0]
        self.assertEqual(eff.effect_type, "ongoing")
        self.assertEqual(eff.duration, Duration.UNTIL_END_OF_BATTLE)
        self.assertFalse(side.abilities[0].is_preventable)
        self.assertEqual(side.abilities[0].modifiers[0].modifier_type, ModifierType.CANNOT_BE_PREVENTED)

    def test_missing_self_defeat_replacement_ability_sanitizer(self) -> None:
        """Synthesizes a missing self-defeat replacement ability with structured instead params."""
        side = CardSideLogic.model_validate(
            {
                "abilities": [
                    {
                        "ability_id": "star_reserve_top_deck",
                        "is_star": True,
                        "activation_mode": "triggered",
                        "is_optional": True,
                        "trigger_event": "star_phase",
                        "effects": [
                            {
                                "step": 1,
                                "action": "reserve",
                                "target": {
                                    "selection_mode": "automatic_next",
                                    "zone_owner": "either",
                                    "scope": ["deck"],
                                    "count": {"fixed_value": 1},
                                },
                                "destination": "reserve_pile",
                            }
                        ],
                    }
                ]
            }
        )
        raw = (
            "You may topdeck this Hero to toss the next evil Enhancement played this battle. "
            "If this Hero is defeated, you may topdeck her instead. Cannot be prevented."
        )
        added = sanitize_missing_self_defeat_replacement_ability(
            side, raw, side_card_type="Hero"
        )
        self.assertTrue(added)
        sanitize_instead_modifiers(side, raw)
        # Idempotent on second call
        self.assertFalse(sanitize_missing_self_defeat_replacement_ability(side, raw, side_card_type="Hero"))

        defeat_ab = side.abilities[0]
        self.assertEqual(defeat_ab.trigger_event, TriggerEvent.ON_DEFEATED)
        self.assertTrue(defeat_ab.is_optional)
        self.assertFalse(defeat_ab.is_preventable)
        self.assertEqual(defeat_ab.effects[0].action, ActionVerb.TOPDECK)
        self.assertEqual(defeat_ab.effects[0].target.selection_mode, SelectionMode.AUTOMATIC_SELF)
        self.assertEqual(defeat_ab.effects[0].destination, Zone.DECK)
        self.assertEqual(defeat_ab.effects[0].destination_position, "top")
        mod_types = {m.modifier_type for m in defeat_ab.modifiers}
        self.assertIn(ModifierType.CANNOT_BE_PREVENTED, mod_types)
        self.assertIn(ModifierType.INSTEAD, mod_types)
        instead_mod = next(m for m in defeat_ab.modifiers if m.modifier_type == ModifierType.INSTEAD)
        self.assertIsNotNone(instead_mod.replacement_params)
        self.assertEqual(instead_mod.replacement_params.replacement_action, ActionVerb.TOPDECK)
        self.assertEqual(instead_mod.replacement_params.pattern_kind, "self_event_replacement")

    def test_jairus_daughter_goc_exported_ast(self) -> None:
        """Regression test for Jairus' Daughter (GoC) (1988346583) delayed battle toss & defeat replacement."""
        cards_logic_path = DATA_DIR / "cards_logic.json"
        if not cards_logic_path.exists():
            self.skipTest("data/dist/cards_logic.json not present")

        with cards_logic_path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)

        abilities = data["1988346583"]["sides"]["top"]["abilities"]
        toss_ab = next(a for a in abilities if a["ability_id"] == "hero_topdeck_toss_next_evil_enhancement")
        self.assertFalse(toss_ab["is_preventable"])
        self.assertEqual(toss_ab["effects"][0]["action"], "toss")
        self.assertEqual(toss_ab["effects"][0]["effect_type"], "ongoing")
        self.assertEqual(toss_ab["effects"][0]["duration"], "until_end_of_battle")
        self.assertEqual(toss_ab["effects"][0]["target"]["selection_mode"], "automatic_next")
        self.assertTrue(
            any(m["modifier_type"] == "cannot_be_prevented" for m in toss_ab["modifiers"])
        )

        defeat_ab = next(a for a in abilities if a.get("trigger_event") == "on_defeated")
        self.assertTrue(defeat_ab["is_optional"])
        self.assertFalse(defeat_ab["is_preventable"])
        self.assertEqual(defeat_ab["effects"][0]["action"], "topdeck")
        self.assertEqual(defeat_ab["effects"][0]["target"]["selection_mode"], "automatic_self")
        self.assertEqual(defeat_ab["effects"][0]["destination"], "deck")
        self.assertEqual(defeat_ab["effects"][0]["destination_position"], "top")
        mod_types = {m["modifier_type"] for m in defeat_ab["modifiers"]}
        self.assertIn("cannot_be_prevented", mod_types)
        self.assertIn("instead", mod_types)


if __name__ == "__main__":
    unittest.main()

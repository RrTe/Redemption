"""Regression tests for generic AST parser and sanitizer fixes from player feedback."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BASE_DIR))
sys.path.insert(0, str(BASE_DIR / "scripts"))

from models.enums import ActionVerb, SelectionMode, StateFilter, Zone
from models.logic.card_logic import CardSideLogic
from models.logic.target_selector import TargetSelector, TargetSelectorBranch
from rules.target_type_rules import (
    sanitize_book_card_reference_targets,
    sanitize_collapsed_or_character_any_of,
    sanitize_exclude_scope_and_owner,
    sanitize_unique_generic_qualifier,
)
from rules.zone_scope_rules import (
    sanitize_create_token_indefinite_owner,
    sanitize_merge_redundant_multi_zone_steps,
    sanitize_opponent_deck_play_destination_owner,
    sanitize_restrict_spurious_attached_to_self,
    sanitize_self_card_target_type,
)

LOGIC_FILE = BASE_DIR / "data" / "dist" / "cards_logic.json"


class TestGenericAstSanitizers(unittest.TestCase):
    """Unit tests verifying each sanitizer on card-agnostic synthetic ASTs."""

    def test_branch_decomposition_clears_migrated_identifier(self) -> None:
        """Moving a Bible book name into references on an any_of branch must clear identifiers."""
        branch = TargetSelectorBranch(
            target_type="hero",
            alignment="good",
            identifiers=["Joshua"],
        )
        self.assertEqual(branch.references, ["Joshua"])
        self.assertIsNone(branch.identifiers)

    def test_collapsed_or_band_with_ot_abbreviation_splits_into_any_of(self) -> None:
        """Band targets with 'O.T.' abbreviations must split into clean any_of branches."""
        side = CardSideLogic.model_validate(
            {
                "abilities": [
                    {
                        "ability_id": "test_band_or",
                        "activation_mode": "immediate",
                        "effects": [
                            {
                                "step": 1,
                                "action": "band",
                                "target": {
                                    "selection_mode": "manual_controller",
                                    "zone_owner": "both",
                                    "scope": ["hand", "territory"],
                                    "target_type": "hero",
                                    "alignment": "good",
                                    "classes": ["Warrior"],
                                    "testament": "OT",
                                    "references": ["Joshua"],
                                    "identifiers": ["Angel"],
                                    "count": {"fixed_value": 1},
                                },
                            }
                        ],
                    }
                ]
            }
        )
        raw = "May band to a Joshua Hero or an O.T. angel warrior. Cannot be negated."
        self.assertTrue(sanitize_collapsed_or_character_any_of(side, raw))
        tgt = side.abilities[0].effects[0].target
        self.assertIsNotNone(tgt)
        self.assertEqual(len(tgt.any_of), 2)
        self.assertEqual(tgt.any_of[0].references, ["Joshua"])
        self.assertIsNone(tgt.any_of[0].identifiers)
        self.assertEqual(tgt.any_of[1].testament, "OT")
        self.assertEqual(tgt.any_of[1].classes, ["Warrior"])
        self.assertEqual(tgt.any_of[1].identifiers, ["Angel"])

    def test_book_reference_and_unique_qualifier(self) -> None:
        """'unique <Book> Hero' must populate references and is_generic=False without card_titles."""
        side = CardSideLogic.model_validate(
            {
                "abilities": [
                    {
                        "ability_id": "test_exchange",
                        "activation_mode": "triggered",
                        "trigger_event": "on_blocked",
                        "effects": [
                            {
                                "step": 1,
                                "action": "exchange",
                                "target": {
                                    "selection_mode": "manual_controller",
                                    "zone_owner": "controller",
                                    "scope": ["deck", "reserve_pile"],
                                    "target_type": "hero",
                                    "alignment": "good",
                                    "card_titles": ["Joshua"],
                                    "target_card_ids": ["12345"],
                                    "count": {"fixed_value": 1},
                                },
                                "destination": "battle",
                            }
                        ],
                    }
                ]
            }
        )
        raw = "If blocked, you may exchange this card with a unique Joshua Hero from deck or Reserve."
        self.assertTrue(sanitize_book_card_reference_targets(side, raw))
        self.assertTrue(sanitize_unique_generic_qualifier(side, raw))
        tgt = side.abilities[0].effects[0].target
        self.assertEqual(tgt.references, ["Joshua"])
        self.assertEqual(tgt.card_titles, [])
        self.assertEqual(tgt.target_card_ids, [])
        self.assertIs(tgt.is_generic, False)

    def test_unique_condition_does_not_leak_to_effect(self) -> None:
        """Conditional 'If used by a unique ...' must not mark unrelated effect targets non-generic."""
        side = CardSideLogic.model_validate(
            {
                "abilities": [
                    {
                        "ability_id": "test_cond_unique",
                        "activation_mode": "immediate",
                        "effects": [
                            {
                                "step": 1,
                                "action": "negate",
                                "target": {
                                    "selection_mode": "manual_controller",
                                    "zone_owner": "either",
                                    "scope": ["in_play", "set_aside"],
                                    "target_type": "card",
                                    "alignment": "good",
                                    "count": {"fixed_value": 1},
                                },
                            }
                        ],
                    }
                ]
            }
        )
        raw = "Negate a good card. Cannot be prevented if used by a unique Pharisee."
        self.assertFalse(sanitize_unique_generic_qualifier(side, raw))
        self.assertIsNone(side.abilities[0].effects[0].target.is_generic)

    def test_opponent_deck_play_sets_destination_owner(self) -> None:
        """Playing a character or Lost Soul from opponent's deck sets destination_owner='opponent'."""
        side = CardSideLogic.model_validate(
            {
                "abilities": [
                    {
                        "ability_id": "test_play_opp_deck",
                        "activation_mode": "immediate",
                        "effects": [
                            {
                                "step": 1,
                                "action": "play",
                                "target": {
                                    "selection_mode": "manual_controller",
                                    "zone_owner": "opponent",
                                    "scope": ["deck"],
                                    "target_type": "evil_character",
                                    "count": {"fixed_value": 1},
                                },
                                "destination": "in_play",
                            },
                            {
                                "step": 2,
                                "action": "play",
                                "target": {
                                    "selection_mode": "manual_controller",
                                    "zone_owner": "opponent",
                                    "scope": ["hand"],
                                    "target_type": "enhancement",
                                    "count": {"fixed_value": 1},
                                },
                                "destination": "battle",
                            },
                        ],
                    }
                ]
            }
        )
        raw = "You may play an Evil Character from an opponent's deck."
        self.assertTrue(sanitize_opponent_deck_play_destination_owner(side, raw))
        self.assertEqual(side.abilities[0].effects[0].destination_owner, "opponent")
        self.assertIsNone(side.abilities[0].effects[1].destination_owner)

    def test_exclude_inherits_parent_owner_and_scope(self) -> None:
        """Filter-only exclude clauses must inherit parent owner/scope instead of controller/battle."""
        side = CardSideLogic.model_validate(
            {
                "abilities": [
                    {
                        "ability_id": "test_trigger_excl",
                        "activation_mode": "triggered",
                        "trigger_event": "on_put_in_play",
                        "trigger_subject": {
                            "selection_mode": "automatic_all",
                            "zone_owner": "opponent",
                            "scope": ["in_play"],
                            "target_type": "hero",
                            "exclude": {
                                "state_filters": ["first_played_this_turn"],
                            },
                        },
                        "effects": [
                            {
                                "step": 1,
                                "action": "discard",
                                "target": {
                                    "selection_mode": "manual_opponent",
                                    "zone_owner": "opponent",
                                    "scope": ["hand"],
                                    "target_type": "card",
                                    "count": {"fixed_value": 1},
                                },
                                "destination": "discard_pile",
                            }
                        ],
                    }
                ]
            }
        )
        raw = "If opponent puts a Hero in play (except their first one each turn), that player must discard a card from hand."
        self.assertTrue(sanitize_exclude_scope_and_owner(side, raw))
        excl = side.abilities[0].trigger_subject.exclude
        self.assertEqual(excl.zone_owner, "opponent")
        self.assertEqual(excl.scope, [Zone.IN_PLAY])
        self.assertEqual(excl.state_filters, [StateFilter.FIRST_PLAYED_THIS_TURN])

    def test_create_token_indefinite_lob_and_restrict_attached_to_self(self) -> None:
        """Indefinite 'in a Land of Bondage' sets owner='either' and spurious attached_to_self is cleared."""
        side = CardSideLogic.model_validate(
            {
                "abilities": [
                    {
                        "ability_id": "test_tok",
                        "activation_mode": "triggered",
                        "trigger_event": "on_put_in_play",
                        "effects": [
                            {
                                "step": 1,
                                "action": "create a token",
                                "target": {
                                    "selection_mode": "automatic_all",
                                    "zone_owner": "controller",
                                    "scope": ["land_of_bondage"],
                                    "target_type": "lost_soul",
                                    "identifiers": ["Token"],
                                    "count": {"fixed_value": 1},
                                },
                                "destination": "land_of_bondage",
                            }
                        ],
                    },
                    {
                        "ability_id": "test_restrict",
                        "activation_mode": "static",
                        "effects": [
                            {
                                "step": 1,
                                "action": "restrict",
                                "effect_type": "ongoing",
                                "duration": "this_turn",
                                "target": {
                                    "selection_mode": "automatic_all",
                                    "zone_owner": "both",
                                    "scope": ["in_play"],
                                    "target_type": "enhancement",
                                    "state_filters": ["attached_to_self"],
                                    "targets_abilities": True,
                                    "ability_target_actions": ["play"],
                                },
                            }
                        ],
                    },
                ]
            }
        )
        raw_tok = "You may create a Lost Soul token in a Land of Bondage."
        raw_res = "Restrict players from playing Enhancements on characters (except lone priests) this turn."
        self.assertTrue(sanitize_create_token_indefinite_owner(side, raw_tok))
        self.assertTrue(sanitize_restrict_spurious_attached_to_self(side, raw_res))
        tok_eff = side.abilities[0].effects[0]
        self.assertEqual(tok_eff.target.zone_owner, "either")
        self.assertEqual(tok_eff.destination_owner, "either")
        res_tgt = side.abilities[1].effects[0].target
        self.assertEqual(res_tgt.state_filters, [])

    def test_merge_redundant_banish_steps_and_self_type(self) -> None:
        """Duplicate banish steps across deck/discard/hand merge cleanly and inherit exclude owner/scope."""
        side = CardSideLogic.model_validate(
            {
                "abilities": [
                    {
                        "ability_id": "test_merge",
                        "activation_mode": "immediate",
                        "costs": [
                            {
                                "step": 1,
                                "action": "banish",
                                "target": {
                                    "selection_mode": "automatic_self",
                                    "zone_owner": "controller",
                                    "scope": ["in_play", "set_aside"],
                                    "target_type": "character",
                                    "count": {"fixed_value": 1},
                                },
                                "destination": "banish_pile",
                            }
                        ],
                        "effects": [
                            {
                                "step": 2,
                                "action": "banish",
                                "target": {
                                    "selection_mode": "automatic_all",
                                    "zone_owner": "either",
                                    "scope": ["deck", "discard_pile"],
                                    "relative_filters": [
                                        {"attribute": "title", "relation": "same", "reference": "selected"}
                                    ],
                                    "exclude": {"target_type": "lost_soul"},
                                },
                                "destination": "banish_pile",
                                "dependency": "if_previous_successful",
                            },
                            {
                                "step": 3,
                                "action": "banish",
                                "target": {
                                    "selection_mode": "automatic_all",
                                    "zone_owner": "either",
                                    "scope": ["discard_pile"],
                                    "relative_filters": [
                                        {"attribute": "title", "relation": "same", "reference": "selected"}
                                    ],
                                    "exclude": {"target_type": "lost_soul"},
                                },
                                "destination": "banish_pile",
                                "dependency": "if_previous_successful",
                            },
                            {
                                "step": 4,
                                "action": "banish",
                                "target": {
                                    "selection_mode": "automatic_all",
                                    "zone_owner": "either",
                                    "scope": ["hand"],
                                    "relative_filters": [
                                        {"attribute": "title", "relation": "same", "reference": "selected"}
                                    ],
                                    "exclude": {"target_type": "lost_soul"},
                                },
                                "destination": "banish_pile",
                                "dependency": "if_previous_successful",
                            },
                        ],
                    }
                ]
            }
        )
        raw = "Remove Confusion from the game to remove all copies of the named card in a player's deck, discard pile and hand from the game."
        self.assertTrue(sanitize_self_card_target_type(side, "EE", "Confusion (CoW)", raw))
        self.assertTrue(sanitize_merge_redundant_multi_zone_steps(side))
        self.assertTrue(sanitize_exclude_scope_and_owner(side, raw))
        ab = side.abilities[0]
        self.assertEqual(ab.costs[0].target.target_type, "enhancement")
        self.assertEqual(len(ab.effects), 1)
        eff = ab.effects[0]
        self.assertEqual(eff.target.scope, [Zone.DECK, Zone.DISCARD_PILE, Zone.HAND])
        self.assertEqual(eff.target.exclude.zone_owner, "either")
        self.assertEqual(eff.target.exclude.scope, [Zone.DECK, Zone.DISCARD_PILE, Zone.HAND])


class TestReportedCardsLogicJson(unittest.TestCase):
    """End-to-end checks on data/dist/cards_logic.json for all reported cards."""

    @classmethod
    def setUpClass(cls) -> None:
        """Loads cards_logic.json once for the test class."""
        with LOGIC_FILE.open("r", encoding="utf-8") as f:
            cls.logic = json.load(f)

    def test_dual_sided_covenants_and_curse_have_negate_and_discard(self) -> None:
        """Enhancement side of dual Covenants/Curses includes both negate and chained discard."""
        for cid in ("-830843448", "716514973", "1524299152"):
            bottom_abs = self.logic[cid]["sides"]["bottom"]["abilities"]
            effects = bottom_abs[0]["effects"]
            self.assertEqual([e["action"] for e in effects], ["negate", "discard"], cid)
            self.assertEqual(effects[1]["target"]["selection_mode"], "chained_target", cid)
            self.assertEqual(effects[1]["target"]["ref_step"], effects[0]["step"], cid)

    def test_moshe_and_davids_prayer_destination_owner_opponent(self) -> None:
        """Playing Lost Soul and Evil Character from opponent deck targets opponent's territory."""
        for cid in ("1013624058", "1563278093"):
            effects = self.logic[cid]["sides"]["top"]["abilities"][0]["effects"]
            self.assertEqual(len(effects), 2, cid)
            for eff in effects:
                self.assertEqual(eff["action"], "play", cid)
                self.assertEqual(eff["target"]["zone_owner"], "opponent", cid)
                self.assertEqual(eff.get("destination_owner"), "opponent", cid)

    def test_captain_of_the_host_poc_band_any_of(self) -> None:
        """Captain of the Host (PoC) uses any_of instead of AND-ing Joshua and O.T. angel warrior."""
        effects = self.logic["719910885"]["sides"]["top"]["abilities"][0]["effects"]
        band_eff = next(e for e in effects if e["action"] == "band")
        branches = band_eff["target"]["any_of"]
        self.assertEqual(len(branches), 2)
        self.assertEqual(branches[0]["references"], ["Joshua"])
        self.assertNotIn("identifiers", branches[0])
        self.assertEqual(branches[1]["testament"], "OT")
        self.assertEqual(branches[1]["classes"], ["Warrior"])
        self.assertEqual(branches[1]["identifiers"], ["Angel"])

    def test_stone_carriers_unique_joshua_hero(self) -> None:
        """Stone Carriers uses references=['Joshua'] and is_generic=False instead of card_titles."""
        abs_list = self.logic["1417591899"]["sides"]["top"]["abilities"]
        ex_ab = next(a for a in abs_list if a["effects"][0]["action"] == "exchange")
        tgt = ex_ab["effects"][0]["target"]
        self.assertEqual(tgt["references"], ["Joshua"])
        self.assertEqual(tgt["card_titles"], [])
        self.assertEqual(tgt["target_card_ids"], [])
        self.assertIs(tgt["is_generic"], False)

    def test_the_afflicted_exclude_owner_and_scope(self) -> None:
        """The Afflicted excludes opponent's first Hero put in play this turn."""
        abs_list = self.logic["782890259"]["sides"]["top"]["abilities"]
        trig_ab = next(a for a in abs_list if a.get("trigger_event") == "on_put_in_play")
        excl = trig_ab["trigger_subject"]["exclude"]
        self.assertEqual(excl["zone_owner"], "opponent")
        self.assertEqual(excl["scope"], ["in_play"])
        self.assertEqual(excl["state_filters"], ["first_played_this_turn"])

    def test_lost_souls_token_trigger_and_destination(self) -> None:
        """Lost Soul 'Lost Souls' [Proverbs 2:16-17] fixes exclude and indefinite Land of Bondage."""
        ab = self.logic["605251147"]["sides"]["top"]["abilities"][0]
        self.assertEqual(ab["trigger_event"], "on_put_in_play")
        self.assertIs(ab["trigger_subject"]["exclude_self"], False)
        self.assertEqual(ab["trigger_subject"]["exclude"]["zone_owner"], "both")
        self.assertEqual(ab["trigger_subject"]["exclude"]["scope"], ["in_play"])
        eff = ab["effects"][0]
        self.assertEqual(eff["action"], "create a token")
        self.assertEqual(eff["target"]["zone_owner"], "either")
        self.assertEqual(eff["destination_owner"], "either")

    def test_glory_of_the_lord_and_confusion_cow(self) -> None:
        """Glory of the Lord drops attached_to_self and Confusion merges banish zones cleanly."""
        glory_abs = self.logic["-1369016507"]["sides"]["top"]["abilities"]
        res_tgt = next(a for a in glory_abs if a["effects"][0]["action"] == "restrict")["effects"][0]["target"]
        self.assertEqual(res_tgt["state_filters"], [])
        self.assertEqual(res_tgt["exclude"]["zone_owner"], "both")
        self.assertEqual(res_tgt["exclude"]["scope"], ["in_play"])
        self.assertEqual(res_tgt["exclude"]["identifiers"], ["Priest"])
        self.assertEqual(res_tgt["exclude"]["state_filters"], ["lone"])

        conf_ab = self.logic["-2047775602"]["sides"]["top"]["abilities"][0]
        self.assertEqual(conf_ab["costs"][0]["target"]["target_type"], "enhancement")
        self.assertEqual(len(conf_ab["effects"]), 1)
        conf_tgt = conf_ab["effects"][0]["target"]
        self.assertEqual(conf_tgt["scope"], ["deck", "discard_pile", "hand"])
        self.assertEqual(conf_tgt["exclude"]["zone_owner"], "either")
        self.assertEqual(conf_tgt["exclude"]["scope"], ["deck", "discard_pile", "hand"])
        self.assertEqual(conf_tgt["exclude"]["target_type"], "lost_soul")


if __name__ == "__main__":
    unittest.main()

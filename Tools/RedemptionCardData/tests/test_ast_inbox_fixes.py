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

from models.enums import ActionVerb, SelectionMode, Zone
from models.logic.ability import Ability
from models.logic.action_effect import ActionEffect
from models.logic.card_logic import CardSideLogic
from models.logic.dynamic_value import DynamicValue
from models.logic.target_selector import TargetSelector
from rules.target_type_rules import (
    sanitize_missing_scripture_references,
    sanitize_site_alignment,
    sanitize_site_or_fortress_any_of,
)
from rules.zone_scope_rules import sanitize_plural_opponent_negate_and_search_modes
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


if __name__ == "__main__":
    unittest.main()

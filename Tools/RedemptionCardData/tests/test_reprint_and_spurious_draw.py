"""Regression tests for generic reprint inheritance and spurious draw triggers."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BASE_DIR))
sys.path.insert(0, str(BASE_DIR / "scripts"))

from models.enums import ActivationMode, TriggerEvent
from models.logic.card_logic import CardSideLogic
from rules.reprint_rules import (
    normalize_reprint_title,
    sync_reprint_abilities,
    sync_reprint_ordir,
)
from rules.trigger_rules import sanitize_spurious_draw_trigger


def _make_card(
    card_id: str,
    name: str,
    *,
    card_type: str = "Evil Character",
    brigade: str = "Pale Green",
    strength: str = "12",
    toughness: str = "12",
    cls: str = "Warrior",
    special_ability: str = "Protect this character from lone Heroes. You may look at a hand.",
    reference: str = "Exodus 6:13",
    ordir: list[str] | None = None,
) -> dict:
    """Builds a minimal extended card fixture for reprint tests."""
    return {
        "Id": card_id,
        "Reference": reference,
        "OfficialSet": "Test Set",
        "ORDIR": list(ordir or []),
        "CardSides": {
            "top": {
                "Name": name,
                "Type": card_type,
                "Brigade": brigade,
                "Strength": strength,
                "Toughness": toughness,
                "Class": cls,
                "SpecialAbility": special_ability,
                "ORDIR": list(ordir or []),
            }
        },
    }


class TestReprintRules(unittest.TestCase):
    """Tests generic ORDIR and ability inheritance across reprints."""

    def test_normalize_reprint_title_comma_and_brackets(self) -> None:
        """Harmonizes internal commas and strips bracket/parenthetical print tags."""
        self.assertEqual(
            normalize_reprint_title("Pharaoh, Ramses II [K]"),
            normalize_reprint_title("Pharaoh Ramses II (1st Print - K)"),
        )
        self.assertEqual(
            normalize_reprint_title("Elders of Jerusalem - Orange Background", strip_variant_suffix=True),
            normalize_reprint_title("Elders of Jerusalem - Black Background", strip_variant_suffix=True),
        )
        self.assertEqual(
            normalize_reprint_title("Sadducees - Group of 4", strip_variant_suffix=True),
            normalize_reprint_title("Sadducees - Group of 10", strip_variant_suffix=True),
        )

    def test_sync_reprint_ordir_exact_reprint_same_reference(self) -> None:
        """Copies full ORDIR tags (including scripture book tag) on exact same-ref reprint."""
        donor = _make_card(
            "-1946607650",
            "Pharaoh Ramses II (1st Print - K)",
            ordir=["Duplicate Card", "Egyptian", "Exodus Card", "King", "Pharaoh", "Royalty"],
        )
        recipient = _make_card(
            "-422285470",
            "Pharaoh, Ramses II [K]",
            ordir=[],
        )
        stats = sync_reprint_ordir([donor, recipient])
        self.assertEqual(stats["ordir_inherited_cards"], 1)
        self.assertEqual(recipient["ORDIR"], donor["ORDIR"])
        self.assertEqual(recipient["CardSides"]["top"]["ORDIR"], donor["ORDIR"])

    def test_sync_reprint_ordir_intersects_scripture_tags_across_same_ref_donors(self) -> None:
        """Intersects scripture tags when one same-ref promo donor carries extra book tags."""
        clean_donor = _make_card(
            "1",
            "Sample Dominant (I)",
            card_type="Good Dominant",
            brigade="White",
            strength="",
            toughness="",
            cls="",
            special_ability="Rescue a Lost Soul.",
            reference="Revelation 1:17-18",
            ordir=["Revelation Card"],
        )
        noisy_donor = _make_card(
            "2",
            "Sample Dominant (Promo)",
            card_type="Good Dominant",
            brigade="White",
            strength="",
            toughness="",
            cls="",
            special_ability="Rescue a Lost Soul.",
            reference="Revelation 1:17-18",
            ordir=["Daniel Card", "Luke Card", "Nativity Card", "Revelation Card"],
        )
        recipient = _make_card(
            "3",
            "Sample Dominant [2023]",
            card_type="Good Dominant",
            brigade="White",
            strength="",
            toughness="",
            cls="",
            special_ability="Rescue a Lost Soul.",
            reference="Revelation 1:17-18",
            ordir=[],
        )
        sync_reprint_ordir([clean_donor, noisy_donor, recipient])
        self.assertEqual(recipient["ORDIR"], ["Revelation Card"])

    def test_sync_reprint_ordir_blocks_scripture_tag_leak_on_different_reference(self) -> None:
        """Inherits non-scripture tags but never leaks book tags across differing references."""
        donor = _make_card(
            "10",
            "Sample Sect - John 8:3-4",
            brigade="Brown",
            strength="5",
            toughness="5",
            cls="",
            special_ability="Negate an enhancement.",
            reference="John 8:3-4",
            ordir=["Generic Character", "John Card", "Pharisee"],
        )
        recipient = _make_card(
            "11",
            "Sample Sect - Orange Background",
            brigade="Brown",
            strength="5",
            toughness="5",
            cls="",
            special_ability="Negate an enhancement.",
            reference="Matthew 3:7",
            ordir=[],
        )
        sync_reprint_ordir([donor, recipient])
        self.assertEqual(recipient["ORDIR"], ["Generic Character", "Pharisee"])

    def test_sync_reprint_ordir_refuses_mismatched_stats_or_text(self) -> None:
        """Does not copy ORDIR when SpecialAbility or stats differ."""
        donor = _make_card("20", "Same Name (A)", ordir=["Egyptian", "Exodus Card"])
        diff_stats = _make_card("21", "Same Name (B)", strength="5", ordir=[])
        diff_text = _make_card("22", "Same Name (C)", special_ability="Draw 1.", ordir=[])
        stats = sync_reprint_ordir([donor, diff_stats, diff_text])
        self.assertEqual(stats["ordir_inherited_cards"], 0)
        self.assertEqual(diff_stats["ORDIR"], [])
        self.assertEqual(diff_text["ORDIR"], [])

    def test_sync_reprint_abilities_copies_missing_side_and_respects_exclusions(self) -> None:
        """Copies verified side AST to identical empty reprint unless excluded."""
        donor = _make_card("100", "Twin Print (1st Print)")
        empty_recipient = _make_card("101", "Twin, Print [K]")
        excluded_recipient = _make_card("102", "Twin Print [Rejected]")
        donor_side = {
            "classes": ["Warrior"],
            "modifiers": [],
            "abilities": [{"ability_id": "look_at_hand", "activation_mode": "immediate"}],
        }
        verified_map = {
            "100": {"card_id": "100", "card_name": "Twin Print (1st Print)", "set": "K1P", "sides": {"top": donor_side}},
            "101": {"card_id": "101", "card_name": "Twin, Print [K]", "set": "K", "sides": {"top": {"classes": [], "modifiers": [], "abilities": []}}},
        }
        stats = sync_reprint_abilities(
            verified_map,
            [donor, empty_recipient, excluded_recipient],
            excluded_ids={"102"},
        )
        self.assertEqual(stats["abilities_inherited_cards"], 1)
        self.assertEqual(verified_map["101"]["sides"]["top"]["abilities"][0]["ability_id"], "look_at_hand")
        # Must be a deep copy, not a shared reference.
        verified_map["101"]["sides"]["top"]["abilities"][0]["ability_id"] = "mutated"
        self.assertEqual(verified_map["100"]["sides"]["top"]["abilities"][0]["ability_id"], "look_at_hand")
        self.assertNotIn("102", verified_map)


class TestSpuriousDrawTriggerSanitizer(unittest.TestCase):
    """Tests removal of hallucinated on_draw triggers on non-draw card text."""

    def test_clears_on_draw_when_text_only_contains_withdraw_or_return(self) -> None:
        """Switches state-gated withdraw ability from triggered/on_draw to static."""
        side = CardSideLogic.model_validate({
            "abilities": [
                {
                    "ability_id": "site_withdraw_when_alone",
                    "activation_mode": "triggered",
                    "trigger_event": "on_draw",
                    "conditions": [
                        {
                            "condition_type": "zone_check",
                            "selector": {
                                "selection_mode": "automatic_all",
                                "zone_owner": "controller",
                                "scope": ["battle"],
                                "target_type": "hero",
                                "alignment": "good",
                                "testament": "NT",
                            },
                            "operator": "==",
                            "value": 0,
                        }
                    ],
                    "costs": [],
                    "effects": [
                        {
                            "step": 1,
                            "action": "withdraw",
                            "effect_type": "instant",
                            "duration": "instant",
                            "target": {
                                "selection_mode": "automatic_self",
                                "zone_owner": "controller",
                                "scope": ["battle"],
                                "target_type": "site",
                            },
                            "destination": "territory",
                        }
                    ],
                }
            ]
        })
        changed = sanitize_spurious_draw_trigger(
            side,
            "N.T. heroes have access to all sites. If no N.T. hero is in battle, return this card from battle to territory.",
        )
        self.assertTrue(changed)
        ab = side.abilities[0]
        self.assertEqual(ab.activation_mode, ActivationMode.STATIC)
        self.assertIsNone(ab.trigger_event)

    def test_preserves_legitimate_on_draw_trigger(self) -> None:
        """Leaves on_draw intact when the card text explicitly mentions drawing."""
        side = CardSideLogic.model_validate({
            "abilities": [
                {
                    "ability_id": "punish_draw",
                    "activation_mode": "triggered",
                    "trigger_event": "on_draw",
                    "conditions": [],
                    "costs": [],
                    "effects": [
                        {
                            "step": 1,
                            "action": "draw",
                            "effect_type": "instant",
                            "duration": "instant",
                            "target": {
                                "selection_mode": "automatic_all",
                                "zone_owner": "controller",
                                "scope": ["deck"],
                            },
                        }
                    ],
                }
            ]
        })
        changed = sanitize_spurious_draw_trigger(
            side,
            "If an opponent draws because of their special ability, you may draw 1.",
        )
        self.assertFalse(changed)
        self.assertEqual(side.abilities[0].trigger_event, TriggerEvent.ON_DRAW)
        self.assertEqual(side.abilities[0].activation_mode, ActivationMode.TRIGGERED)


class TestDistOutputs(unittest.TestCase):
    """Verifies exported dist JSON files for reported regression cards."""

    def test_pharaoh_ramses_ii_reprint_parity_in_dist(self) -> None:
        """Ensures Pharaoh, Ramses II [K] matches 1st Print ORDIR and ability IDs."""
        ext_path = BASE_DIR / "data" / "dist" / "cards_extended_with_ordir_fuzzy.json"
        logic_path = BASE_DIR / "data" / "dist" / "cards_logic.json"
        ext_cards = {str(c["Id"]): c for c in json.loads(ext_path.read_text(encoding="utf-8"))["cards"]}
        logic_cards = json.loads(logic_path.read_text(encoding="utf-8"))

        k_card = ext_cards["-422285470"]
        k1p_card = ext_cards["-1946607650"]
        self.assertTrue(k_card["ORDIR"])
        self.assertEqual(k_card["ORDIR"], k1p_card["ORDIR"])
        self.assertEqual(
            [a["ability_id"] for a in logic_cards["-422285470"]["sides"]["top"]["abilities"]],
            [a["ability_id"] for a in logic_cards["-1946607650"]["sides"]["top"]["abilities"]],
        )

    def test_the_ends_of_the_earth_aw_has_no_spurious_on_draw(self) -> None:
        """Verifies The Ends of the Earth (AW) keeps site access and static conditional withdraw."""
        logic_path = BASE_DIR / "data" / "dist" / "cards_logic.json"
        logic_cards = json.loads(logic_path.read_text(encoding="utf-8"))
        abilities = logic_cards["-1792330536"]["sides"]["top"]["abilities"]
        actions = [e["action"] for a in abilities for e in a["effects"]]
        self.assertIn("site access", actions)
        self.assertIn("withdraw", actions)
        withdraw_ab = next(a for a in abilities if any(e["action"] == "withdraw" for e in a["effects"]))
        self.assertEqual(withdraw_ab["activation_mode"], "static")
        self.assertIsNone(withdraw_ab.get("trigger_event"))


if __name__ == "__main__":
    unittest.main()

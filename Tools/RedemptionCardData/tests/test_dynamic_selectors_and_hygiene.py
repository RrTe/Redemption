"""Regression tests for dynamic selectors, automatic_all/count rules, and AST hygiene."""

from __future__ import annotations

import importlib
import json
import sys
import unittest
from pathlib import Path
from typing import Any, Dict, Iterable, List, Tuple

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))
if str(ROOT_DIR / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT_DIR / "scripts"))

from models.enums import SelectionMode  # noqa: E402
from utils.x_identifier_parser import parse_x_identifier_calculation  # noqa: E402

STAGE08 = importlib.import_module("scripts.08_parse_abilities")
STAGE10 = importlib.import_module("scripts.10_verify_logic")
DIST_LOGIC_PATH = ROOT_DIR / "data" / "dist" / "cards_logic.json"

_EXEMPT_ACTIONS = {"restrict", "change hand size", "create a token"}


def _iter_dynamic_nodes(node: Any, path: str = "") -> Iterable[Tuple[str, Dict[str, Any]]]:
    """Yields all (path, DynamicValue_dict) nodes inside a serialized AST structure."""
    if isinstance(node, dict):
        if "fixed_value" in node or "dynamic" in node or "min_value" in node or "max_value" in node:
            yield path, node
        for k, v in node.items():
            if isinstance(v, (dict, list)):
                yield from _iter_dynamic_nodes(v, f"{path}.{k}" if path else k)
    elif isinstance(node, list):
        for idx, item in enumerate(node):
            yield from _iter_dynamic_nodes(item, f"{path}[{idx}]")


def _minimal_card(eff: Dict[str, Any], ab_id: str = "test_ab") -> Dict[str, Any]:
    """Builds a minimal CardLogic payload wrapping a single effect for Stage 10 audit checks."""
    return {
        "card_identifier": "TEST_CARD",
        "sides": {
            "top": {
                "abilities": [
                    {
                        "ability_id": ab_id,
                        "activation_mode": "immediate",
                        "effects": [eff],
                    }
                ]
            }
        },
    }


class TestStage08DynamicAndColonFixes(unittest.TestCase):
    """Validates Stage 08 X-Identifier resolution, colon clauses, and all-but-one promotion."""

    def test_parse_x_identifier_calculation_variants(self) -> None:
        """Resolves count_cards, count_brigades, cards_drawn, and card_x_identifier cleanly."""
        calc_brig = parse_x_identifier_calculation("Canaanite King, X = # of opponent's good brigades")
        self.assertIsNotNone(calc_brig)
        self.assertEqual(calc_brig.source, "count_brigades")  # type: ignore[union-attr]
        self.assertIsNotNone(calc_brig.selector)  # type: ignore[union-attr]
        self.assertEqual(calc_brig.selector.zone_owner, "opponent")  # type: ignore[union-attr]
        self.assertEqual(calc_brig.selector.alignment, "good")  # type: ignore[union-attr]

        calc_cards = parse_x_identifier_calculation("[X = # of your nativity Heroes (limit 6)] Gospel, Nativity")
        self.assertIsNotNone(calc_cards)
        self.assertEqual(calc_cards.source, "count_cards")  # type: ignore[union-attr]
        self.assertEqual(calc_cards.limit, 6)  # type: ignore[union-attr]
        self.assertEqual(calc_cards.selector.identifiers, ["Nativity Card"])  # type: ignore[union-attr]

        calc_drawn = parse_x_identifier_calculation("X = # of cards opponent drew by their special abilities this turn")
        self.assertIsNotNone(calc_drawn)
        self.assertEqual(calc_drawn.source, "cards_drawn")  # type: ignore[union-attr]

    def test_stage08_colon_hand_count_and_context_remainder(self) -> None:
        """parse_colon_clause uses manual_controller for counted hand reveals and count=None for context_remainder."""
        ab_colon = STAGE08.parse_colon_clause("You may look at the top 3 cards of deck: Take up to 1 and underdeck the rest.", 1)
        self.assertIsNotNone(ab_colon)
        self.assertEqual(ab_colon.effects[2].target.selection_mode, SelectionMode.CONTEXT_REMAINDER)  # type: ignore[union-attr]
        self.assertIsNone(ab_colon.effects[2].target.count)  # type: ignore[union-attr]

        ab_hand_x = STAGE08.parse_colon_clause("You may reveal up to X cards from hand: Discard 1.", 1)
        self.assertIsNotNone(ab_hand_x)
        self.assertEqual(ab_hand_x.effects[0].target.selection_mode, SelectionMode.MANUAL_CONTROLLER)  # type: ignore[union-attr]

    def test_stage08_all_but_one_uses_manual_controller_with_selector(self) -> None:
        """All-but-one clauses emit manual_controller with count_cards offset -1 and inner selector."""
        side, err = STAGE08.parse_side_ability("Strife", "top", "Withdraw all but one Hero.")
        self.assertIsNone(err)
        assert side is not None
        tgt = side.abilities[0].effects[0].target
        assert tgt is not None
        self.assertEqual(tgt.selection_mode, SelectionMode.MANUAL_CONTROLLER)
        assert tgt.count is not None and tgt.count.dynamic is not None
        self.assertEqual(tgt.count.dynamic.offset, -1)
        self.assertIsNotNone(tgt.count.dynamic.selector)
        self.assertEqual(tgt.count.dynamic.selector.target_type, "hero")


class TestStage10HygieneGates(unittest.TestCase):
    """Validates tightened Stage 10 verification gates."""

    def test_rejects_selectorless_dynamic_and_legacy_fields(self) -> None:
        """Stage 10 rejects count_cards/count_brigades without selector or with legacy scope/target_type."""
        payload_no_sel = _minimal_card({
            "step": 1,
            "action": "draw",
            "destination": "hand",
            "target": {
                "selection_mode": "automatic_next",
                "zone_owner": "controller",
                "scope": ["deck"],
                "count": {"dynamic": {"source": "count_cards", "operation": "add", "multiplier": 1}},
            },
        })
        issues_no_sel, _ = STAGE10.verify_card_logic("TEST_NO_SEL", payload_no_sel)
        self.assertTrue(any("missing required structured selector" in m for m in issues_no_sel))

        payload_legacy = _minimal_card({
            "step": 1,
            "action": "draw",
            "destination": "hand",
            "target": {
                "selection_mode": "automatic_next",
                "zone_owner": "controller",
                "scope": ["deck"],
                "count": {
                    "dynamic": {
                        "source": "count_brigades",
                        "operation": "add",
                        "multiplier": 1,
                        "scope": "in_play",
                        "selector": {"selection_mode": "automatic_all", "zone_owner": "opponent", "scope": ["in_play"], "target_type": "card"},
                    }
                },
            },
        })
        issues_leg, _ = STAGE10.verify_card_logic("TEST_LEG", payload_legacy)
        self.assertTrue(any("Legacy dynamic scope/target_type" in m for m in issues_leg))

    def test_rejects_fixed_value_all_and_contradictory_protection_filter(self) -> None:
        """Stage 10 rejects fixed_value='all' and simultaneous protection_filter actions + except_actions."""
        payload_all = _minimal_card({
            "step": 1,
            "action": "band",
            "target": {
                "selection_mode": "manual_controller",
                "zone_owner": "both",
                "scope": ["in_play"],
                "target_type": "hero",
                "count": {"fixed_value": "all"},
            },
        })
        issues_all, _ = STAGE10.verify_card_logic("TEST_ALL", payload_all)
        self.assertTrue(any("Forbidden fixed_value='all'" in m for m in issues_all))

        payload_pf = _minimal_card({
            "step": 1,
            "action": "protect",
            "effect_type": "ongoing",
            "duration": "permanent",
            "target": {"selection_mode": "automatic_self", "zone_owner": "controller", "scope": ["in_play"]},
            "protection_filter": {"actions": ["discard"], "except_actions": ["banish"]},
        })
        issues_pf, _ = STAGE10.verify_card_logic("TEST_PF", payload_pf)
        self.assertTrue(any("both actions and except_actions" in m for m in issues_pf))


class TestExportedAstQualityInvariants(unittest.TestCase):
    """Dataset-wide verification of all 3 AST quality packages in data/dist/cards_logic.json."""

    cards_logic: Dict[str, Any]

    @classmethod
    def setUpClass(cls) -> None:
        cls.cards_logic = json.loads(DIST_LOGIC_PATH.read_text(encoding="utf-8"))

    def test_zero_count_cards_or_brigades_without_selector_or_with_legacy_fields(self) -> None:
        """Every count_cards and count_brigades node has a structured selector and no legacy scope/target_type."""
        violations: List[Tuple[str, str, Dict[str, Any]]] = []
        for cid, entry in self.cards_logic.items():
            for path, node in _iter_dynamic_nodes(entry.get("sides") or {}):
                dyn = node.get("dynamic")
                if not isinstance(dyn, dict):
                    continue
                if dyn.get("source") in ("count_cards", "count_brigades"):
                    if not dyn.get("selector") or dyn.get("scope") is not None or dyn.get("target_type") is not None:
                        violations.append((cid, path, dyn))
        self.assertEqual(violations, [])

    def test_zero_fixed_value_all_and_zero_contradictory_protection_filters(self) -> None:
        """No fixed_value='all' and no protection_filter with both actions and except_actions remain."""
        fixed_all_hits: List[Tuple[str, str]] = []
        pf_hits: List[Tuple[str, str]] = []
        auto_all_hits: List[Tuple[str, str, str]] = []

        for cid, entry in self.cards_logic.items():
            for path, node in _iter_dynamic_nodes(entry.get("sides") or {}):
                if node.get("fixed_value") == "all":
                    fixed_all_hits.append((cid, path))
            for sk, sd in (entry.get("sides") or {}).items():
                for ab in sd.get("abilities", []):
                    for ef in ab.get("costs", []) + ab.get("effects", []):
                        pf = ef.get("protection_filter") or {}
                        if pf.get("actions") and pf.get("except_actions"):
                            pf_hits.append((cid, ab["ability_id"]))
                        tgt = ef.get("target") or {}
                        if tgt.get("selection_mode") == "automatic_all" and tgt.get("count") is not None:
                            if ef.get("action") not in _EXEMPT_ACTIONS:
                                auto_all_hits.append((cid, ab["ability_id"], ef.get("action", "")))

        self.assertEqual(fixed_all_hits, [])
        self.assertEqual(pf_hits, [])
        self.assertEqual(auto_all_hits, [])

    def test_representative_card_spot_checks(self) -> None:
        """Spot-checks repaired cards across all 3 quality packages."""
        # Enoch (-860753876)
        enoch_pf = self.cards_logic["-860753876"]["sides"]["top"]["abilities"][0]["effects"][0]["protection_filter"]
        self.assertEqual(enoch_pf["actions"], ["discard"])
        self.assertEqual(enoch_pf["except_actions"], [])

        # Star of Bethlehem (GoC) (-342182900)
        star_eff = self.cards_logic["-342182900"]["sides"]["top"]["abilities"][0]["effects"][0]
        self.assertEqual(star_eff["target"]["selection_mode"], "manual_controller")
        self.assertEqual(star_eff["target"]["count"]["dynamic"]["selector"]["identifiers"], ["Nativity Card"])

        # Shield of Faith (898623622) & The Angel of Might (RoJ) (1684646417)
        sof_tgt = self.cards_logic["898623622"]["sides"]["top"]["abilities"][1]["effects"][0]["target"]
        self.assertNotIn("count", sof_tgt)
        self.assertEqual(sof_tgt["stat_filters"], [{"stat": "toughness", "operator": "<", "variable": "X"}])
        aom_tgt = self.cards_logic["1684646417"]["sides"]["top"]["abilities"][0]["effects"][0]["target"]
        self.assertNotIn("count", aom_tgt)
        self.assertEqual(aom_tgt["stat_filters"], [{"stat": "toughness", "operator": "<=", "variable": "X"}])

        # Sun Worship (FoM) (1694055969) & Harvest Time (GoC) (957979145)
        self.assertEqual(self.cards_logic["1694055969"]["sides"]["top"]["abilities"][1]["effects"][0]["target"]["selection_mode"], "automatic_next")
        self.assertEqual(self.cards_logic["957979145"]["sides"]["top"]["abilities"][0]["effects"][0]["target"]["selection_mode"], "manual_controller")

        # Broken Cisterns (-1363263826) & The Cross (GoC) (193760902)
        bc_eff = self.cards_logic["-1363263826"]["sides"]["top"]["abilities"][1]["effects"][0]
        self.assertEqual(bc_eff["action"], "negate")
        self.assertTrue(bc_eff["target"]["targets_abilities"])
        self.assertEqual(bc_eff["target"]["ability_target_actions"], ["draw"])
        self.assertNotIn("count", bc_eff["target"])

        cross_abs = self.cards_logic["193760902"]["sides"]["top"]["abilities"]
        self.assertNotIn("count", cross_abs[0]["effects"][0]["target"])
        self.assertEqual(cross_abs[0]["effects"][0]["target"]["zone_owner"], "both")
        self.assertEqual(cross_abs[2]["effects"][0]["target"]["count"], {"min_value": 0})

        # Deluders (1324527282) & Separate Ways (-1922611935)
        del_tgt = self.cards_logic["1324527282"]["sides"]["top"]["abilities"][2]["effects"][0]["target"]
        self.assertEqual(del_tgt["selection_mode"], "manual_controller")
        self.assertEqual(del_tgt["count"]["dynamic"]["offset"], -1)
        self.assertEqual(del_tgt["count"]["dynamic"]["selector"]["target_type"], "hero")

        sw_tgt = self.cards_logic["-1922611935"]["sides"]["top"]["abilities"][0]["effects"][0]["target"]
        self.assertEqual(sw_tgt["selection_mode"], "manual_controller")
        self.assertEqual(sw_tgt["count"]["dynamic"]["offset"], -1)
        self.assertEqual(sw_tgt["count"]["dynamic"]["selector"]["target_type"], "hero")

        # David's Spies [K] (-1793757620) & Simon the Host (GoC) (1461788434)
        ds_rem = self.cards_logic["-1793757620"]["sides"]["top"]["abilities"][0]["effects"][2]["target"]
        self.assertEqual(ds_rem["selection_mode"], "context_remainder")
        self.assertNotIn("count", ds_rem)
        self.assertEqual(self.cards_logic["1461788434"]["sides"]["top"]["abilities"][0]["effects"][0]["target"]["count"], {"min_value": 0})

        # Sinning Hand (749829509) & Og, King of Bashan (-68322314)
        sh_dyn = self.cards_logic["749829509"]["sides"]["top"]["abilities"][1]["costs"][0]["target"]["count"]["dynamic"]
        self.assertEqual(sh_dyn["multiplier"], 0.5)
        self.assertEqual(sh_dyn["selector"]["scope"], ["hand"])
        og_dyn = self.cards_logic["-68322314"]["sides"]["top"]["abilities"][0]["effects"][0]["target"]["count"]["dynamic"]
        self.assertEqual(og_dyn["source"], "count_brigades")
        self.assertEqual(og_dyn["selector"]["zone_owner"], "opponent")
        self.assertEqual(og_dyn["selector"]["alignment"], "good")


if __name__ == "__main__":
    unittest.main()

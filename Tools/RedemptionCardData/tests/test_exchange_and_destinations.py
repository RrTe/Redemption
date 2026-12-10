"""Regression tests for Exchange normalization and canonical Destination / Position gates."""

from __future__ import annotations

import importlib
import json
import sys
import unittest
from pathlib import Path
from typing import Any, Dict, List, Tuple

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))
if str(ROOT_DIR / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT_DIR / "scripts"))

STAGE10 = importlib.import_module("scripts.10_verify_logic")
DIST_LOGIC_PATH = ROOT_DIR / "data" / "dist" / "cards_logic.json"

_MANDATORY_ZONE_DESTS = {
    "draw": "hand",
    "discard": "discard_pile",
    "banish": "banish_pile",
    "underdeck": "deck",
    "topdeck": "deck",
    "bounce": "hand",
    "reserve": "reserve_pile",
}
_MANDATORY_POSITIONS = {
    "underdeck": "bottom",
    "topdeck": "top",
    "shuffle": "random",
}


def _card_payload(
    effects: List[Dict[str, Any]],
    costs: List[Dict[str, Any]] | None = None,
    ab_id: str = "test_ab",
    side: str = "top",
) -> Dict[str, Any]:
    """Builds a minimal CardLogic payload for Stage 10 audit gate tests."""
    return {
        "card_identifier": "TEST_EXCH_DEST",
        "sides": {
            side: {
                "abilities": [
                    {
                        "ability_id": ab_id,
                        "activation_mode": "immediate",
                        "costs": costs or [],
                        "effects": effects,
                    }
                ]
            }
        },
    }


class TestStage10ExchangeGates(unittest.TestCase):
    """Validates Stage 10 blocking gates for canonical 2-step exchange modeling."""

    def test_rejects_split_cost_and_effect_exchange(self) -> None:
        """Stage 10 rejects exchanges split between costs and effects."""
        payload = _card_payload(
            costs=[
                {
                    "step": 1,
                    "action": "exchange",
                    "destination": "deck",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["hand"],
                        "target_type": "card",
                        "count": {"fixed_value": 1},
                    },
                }
            ],
            effects=[
                {
                    "step": 2,
                    "action": "exchange",
                    "destination": "hand",
                    "dependency": "if_previous_successful",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["deck"],
                        "target_type": "evil_character",
                        "alignment": "evil",
                        "count": {"fixed_value": 1},
                    },
                }
            ],
        )
        issues, _ = STAGE10.verify_card_logic(
            "TEST_SPLIT_EXCH",
            payload,
            raw_abilities={"top": "You may exchange a card from hand with an evil Philistine from deck."},
        )
        self.assertTrue(any("Split exchange across costs and effects" in m for m in issues), issues)

    def test_accepts_genuine_cost_exchange_for_non_exchange_effect(self) -> None:
        """Stage 10 accepts genuine exchange-as-cost abilities like King Jehu."""
        payload = _card_payload(
            costs=[
                {
                    "step": 1,
                    "action": "exchange",
                    "destination": "in_play",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["territory"],
                        "target_type": "character",
                        "count": {"fixed_value": 1},
                    },
                }
            ],
            effects=[
                {
                    "step": 2,
                    "action": "discard",
                    "destination": "discard_pile",
                    "dependency": "if_previous_successful",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "both",
                        "scope": ["in_play", "set_aside"],
                        "target_type": "character",
                        "alignment": "evil",
                        "count": {"fixed_value": 1},
                    },
                }
            ],
        )
        issues, _ = STAGE10.verify_card_logic(
            "TEST_COST_EXCH",
            payload,
            side_types={"top": "Hero"},
            card_name="King Jehu (FoM)",
            raw_abilities={"top": "You may exchange Jehu with a non-royal human in territory to discard an evil royal human."},
        )
        self.assertEqual(issues, [])

    def test_rejects_territory_destination_on_character_self_exchange(self) -> None:
        """Stage 10 rejects destination='territory' on character self-exchanges but allows it on territory-only cards."""
        bad_char_self = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "exchange",
                    "destination": "territory",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["hand", "deck", "territory"],
                        "target_type": "character",
                        "count": {"fixed_value": 1},
                    },
                }
            ]
        )
        bad_issues, _ = STAGE10.verify_card_logic(
            "TEST_CHAR_SELF_TERR",
            bad_char_self,
            side_types={"top": "Hero"},
            card_name="Jeiel, the Gatekeeper [RR2]",
            raw_abilities={"top": "You may exchange this card with a white musician from hand, deck or territory."},
        )
        self.assertTrue(
            any("Overly restrictive destination='territory' on character self-exchange" in m for m in bad_issues),
            bad_issues,
        )

        # Lost Soul self-exchange in territory remains valid
        ok_ls_self = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "exchange",
                    "destination": "territory",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "opponent",
                        "scope": ["territory"],
                        "target_type": "lost_soul",
                        "count": {"fixed_value": 1},
                    },
                }
            ]
        )
        ok_ls_issues, _ = STAGE10.verify_card_logic(
            "TEST_LS_SELF_TERR",
            ok_ls_self,
            side_types={"top": "Lost Soul"},
            card_name='Lost Soul "Wanderer"',
            raw_abilities={"top": "During your turn, if you have not attacked, you may exchange this card with a different Lost Soul in opponent's territory."},
        )
        self.assertEqual(ok_ls_issues, [])

    def test_rejects_exchange_plus_take_hybrid(self) -> None:
        """Stage 10 rejects exchange step 1 followed by take step 2."""
        payload = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "exchange",
                    "destination": "discard_pile",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["hand"],
                        "target_type": "card",
                        "count": {"fixed_value": 1},
                    },
                },
                {
                    "step": 2,
                    "action": "take",
                    "destination": "hand",
                    "dependency": "if_previous_successful",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["discard_pile"],
                        "target_type": "card",
                        "count": {"fixed_value": 1},
                    },
                },
            ]
        )
        issues, _ = STAGE10.verify_card_logic(
            "TEST_HYBRID_EXCH",
            payload,
            raw_abilities={"top": "You may exchange a card in hand with a card in discard pile."},
        )
        self.assertTrue(any("Hybrid exchange+take swap" in m for m in issues), issues)

    def test_rejects_incomplete_non_self_exchange_and_accepts_valid_variants(self) -> None:
        """Stage 10 rejects 1-step non-self exchange while accepting 2-step, self, and 2-card swaps."""
        bad_payload = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "exchange",
                    "destination": "reserve_pile",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["hand"],
                        "target_type": "card",
                        "count": {"fixed_value": 1},
                    },
                }
            ]
        )
        bad_issues, _ = STAGE10.verify_card_logic(
            "TEST_INCOMPLETE_EXCH",
            bad_payload,
            card_name="Angel from the Altar",
            raw_abilities={"top": "You may exchange a good card from hand with a good card from Reserve."},
        )
        self.assertTrue(any("Incomplete 1-step non-self exchange" in m for m in bad_issues), bad_issues)

        good_two_step = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "exchange",
                    "destination": "reserve_pile",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["hand"],
                        "target_type": "card",
                        "count": {"fixed_value": 1},
                    },
                },
                {
                    "step": 2,
                    "action": "exchange",
                    "destination": "hand",
                    "dependency": "if_previous_successful",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["reserve_pile"],
                        "target_type": "card",
                        "count": {"fixed_value": 1},
                    },
                },
            ]
        )
        ok_two, _ = STAGE10.verify_card_logic(
            "TEST_OK_TWO_STEP",
            good_two_step,
            card_name="Angel from the Altar",
            raw_abilities={"top": "You may exchange a good card from hand with a good card from Reserve."},
        )
        self.assertEqual(ok_two, [])

        self_swap = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "exchange",
                    "destination": "in_play",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["deck"],
                        "target_type": "hero",
                        "alignment": "good",
                        "count": {"fixed_value": 1},
                    },
                }
            ]
        )
        ok_self, _ = STAGE10.verify_card_logic(
            "TEST_OK_SELF_SWAP",
            self_swap,
            card_name="Medad",
            raw_abilities={"top": "You may exchange this card with a Hero from deck."},
        )
        self.assertEqual(ok_self, [])

        two_ls = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "exchange",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "both",
                        "scope": ["in_play", "set_aside"],
                        "target_type": "lost_soul",
                        "count": {"fixed_value": 2},
                    },
                }
            ]
        )
        ok_ls, _ = STAGE10.verify_card_logic(
            "TEST_OK_TWO_LS",
            two_ls,
            card_name="Assyrian Forces",
            raw_abilities={"top": "You may exchange two Lost Souls."},
        )
        self.assertEqual(ok_ls, [])


class TestStage10DestinationGates(unittest.TestCase):
    """Validates Stage 10 blocking gates for destination and destination_position."""

    def test_rejects_missing_and_mismatched_destinations_across_costs_and_effects(self) -> None:
        """Missing or wrong destination on zone-move verbs fails in both costs and effects."""
        for verb in ("banish", "underdeck", "topdeck", "shuffle", "bounce", "reserve", "take"):
            bad_eff = _card_payload(
                effects=[
                    {
                        "step": 1,
                        "action": verb,
                        "destination_position": _MANDATORY_POSITIONS.get(verb, "as_is"),
                        "target": {
                            "selection_mode": "manual_controller",
                            "zone_owner": "controller",
                            "scope": ["in_play"] if verb != "take" else ["deck"],
                            "target_type": "card",
                            "count": {"fixed_value": 1},
                        },
                    }
                ]
            )
            issues, _ = STAGE10.verify_card_logic(f"TEST_MISS_{verb}", bad_eff)
            self.assertTrue(issues, f"Expected missing destination failure for {verb}")

        bad_cost_discard = _card_payload(
            costs=[
                {
                    "step": 1,
                    "action": "discard",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["hand"],
                        "target_type": "card",
                        "count": {"fixed_value": 1},
                    },
                }
            ],
            effects=[
                {
                    "step": 2,
                    "action": "draw",
                    "destination": "hand",
                    "dependency": "if_previous_successful",
                    "target": {
                        "selection_mode": "automatic_next",
                        "zone_owner": "controller",
                        "scope": ["deck"],
                        "count": {"fixed_value": 1},
                    },
                }
            ],
        )
        cost_issues, _ = STAGE10.verify_card_logic("TEST_COST_DISCARD", bad_cost_discard)
        self.assertTrue(any("on cost 'discard'" in m for m in cost_issues), cost_issues)

        bad_banish_dest = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "banish",
                    "destination": "reserve_pile",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["in_play"],
                        "target_type": "card",
                        "count": {"fixed_value": 1},
                    },
                }
            ]
        )
        banish_issues, _ = STAGE10.verify_card_logic("TEST_BAD_BANISH_DEST", bad_banish_dest)
        self.assertTrue(any("Invalid or missing destination" in m for m in banish_issues), banish_issues)

    def test_rejects_non_canonical_positions_and_allows_shuffle_into_discard_with_raw_support(self) -> None:
        """underdeck/topdeck/shuffle require bottom/top/random; shuffle->discard_pile allowed when text states."""
        for verb, dest in (("underdeck", "deck"), ("topdeck", "deck"), ("shuffle", "deck")):
            bad_pos = _card_payload(
                effects=[
                    {
                        "step": 1,
                        "action": verb,
                        "destination": dest,
                        "destination_position": "as_is",
                        "target": {
                            "selection_mode": "manual_controller",
                            "zone_owner": "controller",
                            "scope": ["in_play"],
                            "target_type": "card",
                            "count": {"fixed_value": 1},
                        },
                    }
                ]
            )
            issues, _ = STAGE10.verify_card_logic(f"TEST_POS_{verb}", bad_pos)
            self.assertTrue(any("Non-canonical destination_position" in m for m in issues), issues)

        shuffle_discard = _card_payload(
            effects=[
                {
                    "step": 1,
                    "action": "search",
                    "target": {
                        "selection_mode": "manual_controller",
                        "zone_owner": "controller",
                        "scope": ["discard_pile"],
                        "target_type": "enhancement",
                        "count": {"fixed_value": 1},
                    },
                },
                {
                    "step": 2,
                    "action": "shuffle",
                    "destination": "discard_pile",
                    "destination_position": "random",
                    "dependency": "if_previous_successful",
                    "target": {
                        "selection_mode": "automatic_self",
                        "zone_owner": "controller",
                        "scope": ["in_play", "set_aside"],
                        "target_type": "enhancement",
                    },
                },
            ]
        )
        ok_issues, _ = STAGE10.verify_card_logic(
            "TEST_SHUFFLE_DISCARD_OK",
            shuffle_discard,
            raw_abilities={"top": "Search deck or discard pile for an Enhancement. Shuffle this card into that pile."},
        )
        self.assertEqual(ok_issues, [])


class TestExportedExchangeAndDestinationInvariants(unittest.TestCase):
    """Dataset-wide verification of Exchange + Destination invariants in data/dist/cards_logic.json."""

    cards_logic: Dict[str, Any]

    @classmethod
    def setUpClass(cls) -> None:
        cls.cards_logic = json.loads(DIST_LOGIC_PATH.read_text(encoding="utf-8"))

    def test_zero_exchange_splits_hybrids_and_hand_lost_souls(self) -> None:
        """Zero split costs+effects exchanges, zero exchange+take hybrids, zero hand Lost Soul exchanges."""
        splits: List[Tuple[str, str]] = []
        hybrids: List[Tuple[str, str]] = []
        hand_ls: List[Tuple[str, str]] = []

        for cid, entry in self.cards_logic.items():
            for sk, sd in (entry.get("sides") or {}).items():
                for ab in sd.get("abilities", []):
                    costs = ab.get("costs", [])
                    effs = ab.get("effects", [])
                    cost_ex = [c for c in costs if c.get("action") == "exchange"]
                    eff_ex = [e for e in effs if e.get("action") == "exchange"]
                    if cost_ex and eff_ex:
                        splits.append((cid, ab["ability_id"]))
                    for st in cost_ex + eff_ex:
                        tgt = st.get("target") or {}
                        if tgt.get("target_type") == "lost_soul" and tgt.get("scope") == ["hand"]:
                            hand_ls.append((cid, ab["ability_id"]))
                    if len(eff_ex) == 1 and not cost_ex:
                        ex = eff_ex[0]
                        ex_dest = ex.get("destination")
                        ex_scope = set((ex.get("target") or {}).get("scope") or [])
                        for ef in effs:
                            if ef.get("action") == "take" and ef.get("step", 0) > ex.get("step", 0):
                                tk_scope = set((ef.get("target") or {}).get("scope") or [])
                                if (ex_dest and ex_dest in tk_scope) or (ex_scope == {"hand"} and ef.get("destination") == "hand"):
                                    hybrids.append((cid, ab["ability_id"]))

        self.assertEqual(splits, [])
        self.assertEqual(hybrids, [])
        self.assertEqual(hand_ls, [])

    def test_zero_missing_destinations_and_non_canonical_positions(self) -> None:
        """Every zone-move verb across costs and effects has canonical destination and destination_position."""
        dest_violations: List[Tuple[str, str, str, str, Any]] = []
        pos_violations: List[Tuple[str, str, str, str, Any]] = []

        for cid, entry in self.cards_logic.items():
            for sk, sd in (entry.get("sides") or {}).items():
                for ab in sd.get("abilities", []):
                    for blk in ("costs", "effects"):
                        for st in ab.get(blk, []):
                            act = st.get("action")
                            dest = st.get("destination")
                            pos = st.get("destination_position")
                            if act in _MANDATORY_ZONE_DESTS and dest != _MANDATORY_ZONE_DESTS[act]:
                                dest_violations.append((cid, ab["ability_id"], blk, act, dest))
                            elif act == "take" and not dest:
                                dest_violations.append((cid, ab["ability_id"], blk, act, dest))
                            elif act == "shuffle" and dest not in ("deck", "discard_pile"):
                                dest_violations.append((cid, ab["ability_id"], blk, act, dest))

                            if act in _MANDATORY_POSITIONS and pos != _MANDATORY_POSITIONS[act]:
                                pos_violations.append((cid, ab["ability_id"], blk, act, pos))

        self.assertEqual(dest_violations, [])
        self.assertEqual(pos_violations, [])

    def test_exchange_and_destination_spot_checks(self) -> None:
        """Spot-checks repaired Exchange and Destination cards including K/L starters."""
        # Lost Soul "Outcry" (-2040474648) matches Lost Soul "Dread" (1946594620) 2-step pattern
        outcry_ab = self.cards_logic["-2040474648"]["sides"]["top"]["abilities"][0]
        self.assertEqual(outcry_ab["costs"], [])
        self.assertEqual(len(outcry_ab["effects"]), 2)
        self.assertEqual(outcry_ab["effects"][0]["action"], "exchange")
        self.assertEqual(outcry_ab["effects"][0]["target"]["scope"], ["hand"])
        self.assertEqual(outcry_ab["effects"][0]["destination"], "deck")
        self.assertEqual(outcry_ab["effects"][1]["action"], "exchange")
        self.assertEqual(outcry_ab["effects"][1]["target"]["scope"], ["deck"])
        self.assertEqual(outcry_ab["effects"][1]["destination"], "hand")

        # Marketplace (2059617750) & Merchants of the Earth (984407484, 1517990691)
        for cid in ("2059617750", "984407484", "1517990691"):
            ab = self.cards_logic[cid]["sides"]["top"]["abilities"][0]
            self.assertEqual(ab["costs"], [])
            self.assertEqual([e["action"] for e in ab["effects"]], ["exchange", "exchange"])
            self.assertEqual(ab["effects"][0]["destination"], "discard_pile")
            self.assertEqual(ab["effects"][1]["destination"], "hand")

        # Hybrids converted to 2-step exchange: The Forgiven Woman (-219258088) & Bathsheba (590591310)
        fw_effs = self.cards_logic["-219258088"]["sides"]["top"]["abilities"][0]["effects"]
        self.assertEqual([e["action"] for e in fw_effs], ["negate", "exchange", "exchange"])
        self.assertEqual(fw_effs[1]["destination"], "reserve_pile")
        self.assertEqual(fw_effs[2]["destination"], "hand")
        bath_effs = self.cards_logic["590591310"]["sides"]["top"]["abilities"][1]["effects"]
        self.assertEqual([e["action"] for e in bath_effs], ["exchange", "exchange"])
        self.assertEqual(bath_effs[1]["destination"], "in_play")

        # High Places (LoC) (-1860747907): Lost Souls on playing surface, not hand
        hp_tgt = self.cards_logic["-1860747907"]["sides"]["top"]["abilities"][2]["effects"][0]["target"]
        self.assertEqual(hp_tgt["scope"], ["in_play", "set_aside"])
        self.assertEqual(hp_tgt["zone_owner"], "both")
        self.assertEqual(hp_tgt["selection_mode"], "manual_controller")

        # Completed 2-step non-self exchanges: Apollos (2055905395), Bereans (535352430), Concealed Riches (862714410)
        ap_effs = self.cards_logic["2055905395"]["sides"]["top"]["abilities"][1]["effects"]
        self.assertEqual([e["action"] for e in ap_effs], ["exchange", "exchange"])
        self.assertEqual(ap_effs[0]["target"]["scope"], ["hand"])
        self.assertEqual(ap_effs[1]["target"]["scope"], ["discard_pile"])

        be_effs = self.cards_logic["535352430"]["sides"]["top"]["abilities"][0]["effects"]
        self.assertEqual([e["action"] for e in be_effs], ["exchange", "exchange"])
        self.assertEqual(be_effs[0]["target"]["target_type"], "card")
        self.assertEqual(be_effs[1]["target"]["scope"], ["deck", "discard_pile"])

        # Prepended 2-step exchanges preserve distinct Step 1 and Step 2 scopes/destinations
        df_effs = self.cards_logic["8771296"]["sides"]["top"]["abilities"][0]["effects"]
        self.assertEqual([e["action"] for e in df_effs], ["exchange", "exchange"])
        self.assertEqual(df_effs[0]["target"]["scope"], ["hand"])
        self.assertEqual(df_effs[0]["destination"], "discard_pile")
        self.assertEqual(df_effs[1]["target"]["scope"], ["discard_pile"])
        self.assertEqual(df_effs[1]["destination"], "hand")

        job_effs = self.cards_logic["-1375308542"]["sides"]["top"]["abilities"][1]["effects"]
        self.assertEqual([e["action"] for e in job_effs], ["exchange", "exchange"])
        self.assertEqual(job_effs[0]["target"]["scope"], ["hand"])
        self.assertEqual(job_effs[0]["destination"], "discard_pile")
        self.assertEqual(job_effs[1]["target"]["scope"], ["discard_pile", "reserve_pile"])
        self.assertEqual(job_effs[1]["destination"], "hand")

        for cid in ("-674733064", "645201360"):
            mie_effs = self.cards_logic[cid]["sides"]["top"]["abilities"][0]["effects"]
            self.assertEqual([e["action"] for e in mie_effs], ["exchange", "exchange"])
            self.assertEqual(mie_effs[0]["target"]["scope"], ["battle"])
            self.assertEqual(mie_effs[0]["destination"], "territory")
            self.assertEqual(mie_effs[1]["target"]["scope"], ["territory", "discard_pile"])
            self.assertEqual(mie_effs[1]["destination"], "battle")

        pp_effs = self.cards_logic["316366113"]["sides"]["top"]["abilities"][1]["effects"]
        self.assertEqual([e["action"] for e in pp_effs], ["exchange", "exchange"])
        self.assertEqual(pp_effs[0]["target"]["scope"], ["battle"])
        self.assertEqual(pp_effs[0]["destination"], "territory")
        self.assertEqual(pp_effs[1]["target"]["scope"], ["territory", "discard_pile", "reserve_pile"])
        self.assertEqual(pp_effs[1]["destination"], "battle")

        cmp_effs = self.cards_logic["319147408"]["sides"]["top"]["abilities"][1]["effects"]
        self.assertEqual([e["action"] for e in cmp_effs], ["exchange", "exchange"])
        self.assertEqual(cmp_effs[0]["target"]["scope"], ["battle"])
        self.assertEqual(cmp_effs[0]["destination"], "territory")
        self.assertEqual(cmp_effs[1]["target"]["scope"], ["territory", "discard_pile"])
        self.assertEqual(cmp_effs[1]["destination"], "battle")

        cr_effs = self.cards_logic["862714410"]["sides"]["top"]["abilities"][2]["effects"]
        self.assertEqual([e["action"] for e in cr_effs], ["exchange", "exchange"])
        self.assertEqual(cr_effs[0]["target"]["count"]["dynamic"]["source"], "count_cards")
        self.assertEqual(cr_effs[1]["target"]["count"]["dynamic"]["source"], "card_x_identifier")
        self.assertEqual(cr_effs[1]["target"]["count"]["dynamic"]["ref_step"], 1)

        # Assyrian Forces (1825129793): Lost Souls on playing surface, not hand
        af_tgt = self.cards_logic["1825129793"]["sides"]["top"]["abilities"][2]["effects"][0]["target"]
        self.assertEqual(af_tgt["scope"], ["in_play", "set_aside"])
        self.assertEqual(af_tgt["zone_owner"], "both")

        # Fixed destination / action anomalies
        abihu_eff = self.cards_logic["1223179180"]["sides"]["top"]["abilities"][1]["effects"][0]
        self.assertEqual(abihu_eff["destination"], "reserve_pile")
        self.assertEqual(abihu_eff["target"]["scope"], ["territory"])

        cop_eff = self.cards_logic["2120349932"]["sides"]["shared"]["abilities"][1]["effects"][0]
        self.assertEqual(cop_eff["action"], "release")
        self.assertEqual(cop_eff["destination"], "territory")

        envy_eff = self.cards_logic["-666697691"]["sides"]["top"]["abilities"][0]["effects"][0]
        self.assertEqual(envy_eff["destination"], "deck")
        self.assertEqual(envy_eff["destination_position"], "top")

        sf_eff = self.cards_logic["-811778029"]["sides"]["top"]["abilities"][0]["effects"][1]
        self.assertEqual(sf_eff["destination"], "banish_pile")

        tn_cost = self.cards_logic["74450194"]["sides"]["top"]["abilities"][0]["costs"][0]
        self.assertEqual(tn_cost["destination"], "banish_pile")

        dw_eff = self.cards_logic["-2051511431"]["sides"]["shared"]["abilities"][0]["effects"][0]
        self.assertEqual(dw_eff["destination"], "territory")

        # Character self-exchanges must use destination='in_play' (never 'territory')
        char_self_ex_cases = (
            ("163645209", "top", "jeiel_draw_exchange", "effects", 1),
            ("828825635", "top", "the_crafty_gibeonites_exchange_with_canaanite", "effects", 0),
            ("1069195348", "top", "exchange_with_postexilic_hero", "effects", 0),
            ("1375153482", "top", "exchange_michal_for_brown_ec", "effects", 0),
            ("1754512614", "top", "exchange_michal_for_brown_ec", "effects", 0),
            ("1664898214", "top", "exchange_with_hophni_the_profane", "effects", 1),
            ("409835075", "shared", "exchange_jehu_to_discard_evil_royal_human", "costs", 0),
        )
        for cid, side_key, ab_id, blk, idx in char_self_ex_cases:
            abilities = self.cards_logic[cid]["sides"][side_key]["abilities"]
            ab = next(a for a in abilities if a["ability_id"] == ab_id)
            ex_step = ab[blk][idx]
            self.assertEqual(ex_step["action"], "exchange", msg=f"{cid}.{blk}[{idx}] not exchange")
            self.assertEqual(ex_step["destination"], "in_play", msg=f"{cid} still uses {ex_step['destination']!r}")

        # Territory-only self-exchanges retain destination='territory'
        self.assertEqual(
            self.cards_logic["-382119014"]["sides"]["top"]["abilities"][0]["effects"][0]["destination"],
            "territory",
        )
        self.assertEqual(
            self.cards_logic["338958662"]["sides"]["top"]["abilities"][0]["effects"][0]["destination"],
            "territory",
        )


if __name__ == "__main__":
    unittest.main()

"""Centralized REG v11.1.0 vocabulary equivalences and prompt rule definitions.

Provides the single source of truth for REG vocabulary mappings and zone/scope
rule descriptions consumed by the AI ability prompt builder.
"""

from __future__ import annotations

from typing import Dict, Tuple

REG_VOCABULARY_EQUIVALENCES: Dict[str, Tuple[str, ...]] = {
    "convert": ("repent", "fall"),
    "withdraw": ("repel", "repels", "ignore", "return [card in battle] to territory"),
    "paralyze": (
        "cannot enter battle",
        "may not enter battle",
        "cannot be blocked by",
        "may not be blocked by",
    ),
    "release": ("return [captured/captive card] to territory",),
    "negate": ("has no effect", "renders harmless"),
    "bounce": ("return to hand", "remove to owner's hand"),
    "capture": ("take prisoner",),
    "heal": ("restore abilities",),
    "band": ("band with", "join the battle"),
    "banish": ("remove from the game",),
    "deactivate": ("deactivate",),
    "repeat": ("do this twice",),
    "underdeck": ("put on bottom of deck", "return to bottom of deck"),
    "topdeck": ("put on top of deck", "return to top of deck"),
    "toss": ("discard as it is played",),
    "taunt": ("force to block",),
}

REG_SCOPE_RULE_TEXT: str = (
    '4. For target \'scope\', ALWAYS provide a JSON list of canonical zones '
    '(e.g. ["in_play", "set_aside"], ["battle"], ["deck", "discard_pile"], ["deck", "reserve_pile"]). '
    "Per REG v11.1.0 (lines 404-408, 445-446, 451, 476-480), when a card states NO explicit location on a "
    "condition/count or general effect (activate an ability, interrupt, negate, prevent, banish, bounce, capture, "
    "convert, copy, discard, exchange, first strike, gain, heal, ignore, immune, protect, modify_stats, place, "
    "poison, disease, release, reserve, shuffle, site access, take, give, topdeck, underdeck, "
    'use other enhancements), ALWAYS use scope: ["in_play", "set_aside"] (the playing surface including '
    'set-aside areas) — NEVER hallucinate private zones like ["hand"], ["deck"], ["discard_pile"], or '
    '["reserve_pile"] when no private zone is explicitly written in the card text (in Redemption, unqualified '
    '"discard a [card]", "take a [card]", "topdeck a [card]", "underdeck a [card]", "reserve a [card]", or '
    '"give a [card]" ALWAYS target ["in_play", "set_aside"], NEVER ["hand"] or ["deck"]). Use scope: ["in_play"] '
    'ONLY when the card text explicitly specifies "in play" or "field of play" (or for "set-aside" / '
    '"deactivate" effects per REG lines 470). Strictly respect verb-specific REG defaults (lines 453-475) when no '
    'location is specified: activate an artifact -> ["hand", "artifact_pile"], add to battle / band -> '
    '["hand", "territory"], paralyze / transfer / choose opponent -> ["territory"], withdraw / redirect / toss -> '
    '["battle"], play -> ["hand"], resurrect -> ["discard_pile"], draw -> ["deck"], present -> '
    '["hand", "territory"]. Never use "play" or bare "reserve" as a zone; use "in_play" and "reserve_pile". '
    'When a card explicitly lists multiple zones (e.g. "from deck or Reserve", "in play or set-aside area"), '
    "include all listed zones in 'scope' within a single step instead of duplicating the ability."
)

REG_DESTINATION_RULE_TEXT: str = (
    "9. For destination & destination_position: ALWAYS emit a single canonical string for 'destination' "
    "(never a dictionary) on all zone-move verbs in BOTH 'costs' and 'effects': "
    'draw -> "hand", discard -> "discard_pile", banish -> "banish_pile", underdeck -> "deck" '
    '(with destination_position: "bottom"), topdeck -> "deck" (with destination_position: "top"), '
    'shuffle -> "deck" (or "discard_pile" ONLY when text explicitly says "into that pile" / '
    '"into discard pile"; always with destination_position: "random"), bounce -> "hand", '
    'reserve -> "reserve_pile", take -> "hand" (or "territory"/"in_play"/"battle" when taking directly into '
    "play/territory/battle)."
)

REG_VOCABULARY_EQUIVALENCES_TEXT: str = (
    "18. REG Vocabulary Equivalences: Per official REG v11.1.0: 'repent' and 'fall' mean action: 'convert'; "
    "'repel', 'repels', 'ignore', and 'return [card in battle] to territory' mean action: 'withdraw' "
    "(when targeting a brigade/character in battle, target scope is ['battle']); 'cannot enter battle', "
    "'may not enter battle', 'cannot be blocked by', and 'may not be blocked by' mean action: 'paralyze' "
    "(ongoing/static targeting the prohibited characters in play or battle); 'return [captured/captive card] "
    "to territory' means action: 'release' (typically scope: ['land_of_bondage'], zone_owner: 'both' or "
    "'opponent', destination: 'territory'); 'has no effect' always means action: 'negate' (same as "
    "'renders harmless'); 'return to hand' and 'remove to owner's hand' always mean action: 'bounce' "
    "(for in-play cards); 'take prisoner' means action: 'capture'; 'restore abilities' means action: 'heal'; "
    "'band with' and 'join the battle' mean action: 'band'; 'remove from the game' always means action: "
    "'banish'; 'deactivate' means action: 'deactivate'; 'do this twice' means action: 'repeat'; "
    "'put on bottom of deck' and 'return to bottom of deck' mean action: 'underdeck'; 'put on top of deck' "
    "and 'return to top of deck' mean action: 'topdeck'; 'discard as it is played' means action: 'toss'; "
    "'force to block' means action: 'taunt'; 'present' targets scope ['hand', 'territory']; "
    "'choose opponent' (for choosing a blocker) targets zone_owner: 'opponent' in scope ['territory']."
)

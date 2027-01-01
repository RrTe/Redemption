"""Centralized REG v11.1.0 zone, scope, and ownership verification rules.

Extracted from Stage 10 logic verification so zone/scope invariants live in a
single authoritative module without changing verification behavior.
"""

from __future__ import annotations

import copy
import re
from typing import Any, Dict, FrozenSet, List

from models.enums import ActionVerb, ConditionType, SelectionMode, StateFilter, TriggerEvent, Zone
from models.logic.condition_expression import ConditionExpression
from models.logic.dynamic_value import DynamicValue
from models.logic.target_decomposer import try_decompose_phrase
from models.logic.target_selector import TargetSelector
from utils.reg_targeting import (
    COMPOUND_INDEFINITE_PRIVATE_ZONE_RE,
    INDEFINITE_PRIVATE_ZONE_RE,
    PLAYING_SURFACE_DEFAULT_ACTIONS,
    PLAYING_SURFACE_SCOPE,
    PRIVATE_ZONES,
    VERB_DEFAULT_SCOPES,
    has_explicit_private_zone_mention,
    normalize_private_zone_token,
)

BAND_ZONE_RESTRICTION_RE = re.compile(
    r"\bband\b[^.;]*\b(?:in\s+play|in\s+battle|in\s+territory|in\s+territories|from\s+hand|in\s+hand|"
    r"from\s+deck|in\s+deck|from\s+discard|in\s+discard|from\s+reserve|in\s+reserve|from\s+set-aside|in\s+set-aside)\b",
    re.IGNORECASE,
)

EXEMPT_AUTOMATIC_ALL_COUNT_ACTIONS: FrozenSet[ActionVerb] = frozenset({
    ActionVerb.RESTRICT,
    ActionVerb.CHANGE_HAND_SIZE,
    ActionVerb.CREATE_TOKEN,
})

PRIVATE_SINGLE_PICK_ACTIONS: FrozenSet[ActionVerb] = frozenset({
    ActionVerb.TAKE,
    ActionVerb.SEARCH,
    ActionVerb.PLAY,
    ActionVerb.BAND,
    ActionVerb.UNDERDECK,
    ActionVerb.TOPDECK,
    ActionVerb.EQUIP,
})

MULTI_PLAYER_PRIVATE_ZONE_RE = re.compile(
    r"\b(?:each\s+(?:player|opponent|deck|hand|reserve|discard)|"
    r"both\s+(?:players?|decks?|hands?|reserves?|discard)|"
    r"all\s+(?:players?|decks?|hands?|reserves?|discard)|"
    r"players?'|everyone|decks|hands|reserves|discard\s+piles|"
    r"owner'?s\s+(?:deck|hand|reserve|discard))\b",
    re.IGNORECASE,
)

CANONICAL_ZONE_MOVE_DESTINATIONS: Dict[ActionVerb, Zone] = {
    ActionVerb.DRAW: Zone.HAND,
    ActionVerb.DISCARD: Zone.DISCARD_PILE,
    ActionVerb.BANISH: Zone.BANISH_PILE,
    ActionVerb.UNDERDECK: Zone.DECK,
    ActionVerb.TOPDECK: Zone.DECK,
    ActionVerb.BOUNCE: Zone.HAND,
    ActionVerb.RESERVE: Zone.RESERVE_PILE,
}

CANONICAL_ZONE_MOVE_POSITIONS: Dict[ActionVerb, str] = {
    ActionVerb.UNDERDECK: "bottom",
    ActionVerb.TOPDECK: "top",
    ActionVerb.SHUFFLE: "random",
}

SHUFFLE_DISCARD_TEXT_RE = re.compile(
    r"\bshuffle\b[^.;]*\b(?:into\s+that\s+pile|into\s+(?:a\s+|your\s+|owner'?s\s+)?discard\s+pile)\b",
    re.IGNORECASE,
)


def audit_zone_move_destination(
    step: Any,
    block_name: str,
    ability_id: str,
    side_key: str,
    raw_text: str,
    issues: List[str],
) -> None:
    """Validates canonical destination and destination_position on zone-move steps.

    Args:
        step: EffectStep from costs or effects.
        block_name: 'cost' or 'effect' for clear error attribution.
        ability_id: Identifier of the enclosing Ability.
        side_key: Card side key ('top', 'bottom', 'shared').
        raw_text: Raw text context for text-faithful shuffle->discard checks.
        issues: Mutable list collecting blocking verification errors.

    Returns:
        None. Appends any detected errors to ``issues``.
    """
    expected_dest = CANONICAL_ZONE_MOVE_DESTINATIONS.get(step.action)
    if expected_dest is not None:
        if step.destination != expected_dest:
            issues.append(
                f"Invalid or missing destination '{step.destination.value if step.destination else None}' "
                f"on {block_name} '{step.action.value}' in '{ability_id}' ({side_key}); "
                f"expected '{expected_dest.value}'"
            )
    elif step.action == ActionVerb.SHUFFLE:
        if step.destination is None:
            issues.append(
                f"Missing required destination on {block_name} 'shuffle' in '{ability_id}' ({side_key}); "
                f"expected 'deck'"
            )
        elif step.destination != Zone.DECK and not (
            step.destination == Zone.DISCARD_PILE and raw_text and SHUFFLE_DISCARD_TEXT_RE.search(raw_text)
        ):
            issues.append(
                f"Unexpected destination '{step.destination.value}' on {block_name} 'shuffle' "
                f"in '{ability_id}' ({side_key}); expected 'deck'"
            )
    elif step.action == ActionVerb.TAKE:
        if step.destination is None:
            issues.append(
                f"Missing required destination on {block_name} 'take' in '{ability_id}' ({side_key})"
            )

    expected_pos = CANONICAL_ZONE_MOVE_POSITIONS.get(step.action)
    if expected_pos is not None and step.destination_position != expected_pos:
        issues.append(
            f"Non-canonical destination_position '{step.destination_position}' on {block_name} "
            f"'{step.action.value}' in '{ability_id}' ({side_key}); expected '{expected_pos}'"
        )

    # Gate 2: reject degenerate no-op zone transfers where source scope == [destination].
    tgt = getattr(step, "target", None)
    if step.destination is not None and tgt is not None and tgt.scope == [step.destination]:
        is_noop = False
        if step.action in (ActionVerb.DISCARD, ActionVerb.BANISH):
            is_noop = True
        elif step.action in (ActionVerb.TAKE, ActionVerb.BOUNCE, ActionVerb.RESERVE) and tgt.zone_owner == "controller":
            is_noop = True
        elif step.action in (ActionVerb.TOPDECK, ActionVerb.UNDERDECK) and (
            not raw_text or not has_explicit_private_zone_mention(raw_text, Zone.DECK, step.action)
        ):
            is_noop = True
        if is_noop:
            issues.append(
                f"No-op zone transfer on {block_name} '{step.action.value}' with scope==['{step.destination.value}'] "
                f"and destination='{step.destination.value}' in '{ability_id}' ({side_key})"
            )


def audit_selection_mode_and_private_owner(
    eff: Any,
    ability_id: str,
    side_key: str,
    raw_text_for_side: str,
    issues: List[str],
) -> None:
    """Rejects automatic_all combined with counts and bogus 'both' owners on private zones.

    Args:
        eff: EffectStep instance to audit.
        ability_id: Identifier of the enclosing Ability.
        side_key: Card side key ('top', 'bottom', 'shared').
        raw_text_for_side: Combined raw ability text for the side.
        issues: Mutable list collecting blocking verification errors.

    Returns:
        None. Appends any detected errors to ``issues``.
    """
    tgt = getattr(eff, "target", None)
    if tgt is None:
        return
    if tgt.selection_mode == SelectionMode.AUTOMATIC_ALL and tgt.count is not None:
        if eff.action not in EXEMPT_AUTOMATIC_ALL_COUNT_ACTIONS:
            issues.append(
                f"Contradictory selection_mode='automatic_all' with count on '{eff.action.value}' "
                f"in '{ability_id}' ({side_key}); use manual_controller/manual_opponent/"
                f"automatic_next/automatic_last or count=None"
            )
        elif getattr(tgt.count, "fixed_value", None) == "all":
            issues.append(
                f"Non-numeric fixed_value='all' on exempt action '{eff.action.value}' "
                f"in '{ability_id}' ({side_key}); use count=None"
            )
    if (
        tgt.zone_owner == "both"
        and tgt.scope
        and set(tgt.scope).issubset(PRIVATE_ZONES)
        and eff.action in PRIVATE_SINGLE_PICK_ACTIONS
        and raw_text_for_side
        and not MULTI_PLAYER_PRIVATE_ZONE_RE.search(raw_text_for_side)
    ):
        issues.append(
            f"Invalid zone_owner='both' on private zone {[z.value for z in tgt.scope]} "
            f"for '{eff.action.value}' in '{ability_id}' ({side_key}); expected 'controller' or 'either'"
        )


def audit_reg_default_scopes(
    ability: Any,
    side_key: str,
    raw_text_for_side: str,
    issues: List[str],
) -> None:
    """Enforces REG v11.1.0 playing-surface vs explicit 'in play' and verb-specific defaults.

    Args:
        ability: Validated Ability instance.
        side_key: Card side key ('top', 'bottom', 'shared').
        raw_text_for_side: Combined raw ability text for the side.
        issues: Mutable list collecting blocking verification errors.

    Returns:
        None. Appends any detected errors to ``issues``.
    """
    if not raw_text_for_side:
        return
    has_any_in_play = bool(re.search(r"\b(?:in\s+play|field\s+of\s+play)\b", raw_text_for_side, re.I))
    has_set_aside_src = bool(
        re.search(
            r"\b(?:from|in)\s+(?:a\s+|an\s+|the\s+|your\s+|opponent's\s+)?set[\s-]aside\b",
            raw_text_for_side,
            re.I,
        )
    )

    for cond in getattr(ability, "conditions", []) or []:
        csel = getattr(cond, "selector", None)
        if csel and csel.scope == [Zone.IN_PLAY] and not has_any_in_play:
            issues.append(
                f"Condition selector uses ['in_play'] without explicit 'in play' restriction "
                f"in '{ability.ability_id}' ({side_key}); expected ['in_play', 'set_aside']"
            )

    for step in list(getattr(ability, "costs", []) or []) + list(getattr(ability, "effects", []) or []):
        tgt = getattr(step, "target", None)
        if not tgt or not tgt.scope:
            continue
        if step.action == ActionVerb.SET_ASIDE and Zone.SET_ASIDE in tgt.scope and not has_set_aside_src:
            issues.append(
                f"set-aside action targets set_aside zone without explicit source location "
                f"in '{ability.ability_id}' ({side_key})"
            )
        elif (
            step.action in PLAYING_SURFACE_DEFAULT_ACTIONS
            and tgt.selection_mode != SelectionMode.CHAINED_TARGET
            and tgt.scope == [Zone.IN_PLAY]
            and not has_any_in_play
        ):
            issues.append(
                f"Default playing-surface action '{step.action.value}' uses bare ['in_play'] "
                f"without explicit 'in play' in '{ability.ability_id}' ({side_key}); expected ['in_play', 'set_aside']"
            )
        elif (
            step.action == ActionVerb.BAND
            and tgt.selection_mode != SelectionMode.CHAINED_TARGET
            and Zone.IN_PLAY in tgt.scope
            and not BAND_ZONE_RESTRICTION_RE.search(raw_text_for_side)
        ):
            issues.append(
                f"Band action includes 'in_play' without explicit band zone restriction "
                f"in '{ability.ability_id}' ({side_key}); expected ['hand', 'territory']"
            )

        # Gate 1: reject hallucinated private zones on playing-surface actions (and invalid withdraw zones)
        # when raw card text does not ground that private zone.
        if tgt.selection_mode not in (SelectionMode.CHAINED_TARGET, SelectionMode.CONTEXT_REMAINDER):
            if step.action in PLAYING_SURFACE_DEFAULT_ACTIONS:
                for z in tgt.scope:
                    if z in PRIVATE_ZONES and not has_explicit_private_zone_mention(raw_text_for_side, z, step.action):
                        issues.append(
                            f"Hallucinated private zone '{z.value}' on playing-surface action '{step.action.value}' "
                            f"without text mention in '{ability.ability_id}' ({side_key}); expected ['in_play', 'set_aside']"
                        )
            elif step.action == ActionVerb.WITHDRAW:
                for z in tgt.scope:
                    if z in (Zone.DISCARD_PILE, Zone.DECK, Zone.RESERVE_PILE) and not has_explicit_private_zone_mention(
                        raw_text_for_side, z, step.action
                    ):
                        issues.append(
                            f"Invalid private zone '{z.value}' on 'withdraw' without text mention "
                            f"in '{ability.ability_id}' ({side_key}); expected ['battle']"
                        )


def audit_private_zone_either_owner(
    step: Any,
    ability: Any,
    side_key: str,
    raw_text_for_check: str,
    issues: List[str],
) -> None:
    """Flags zone_owner='controller' when relevant text uses 'a/any/either <private zone>' exclusively.

    Args:
        step: EffectStep from costs or effects.
        ability: Enclosing Ability instance.
        side_key: Card side key ('top', 'bottom', 'shared').
        raw_text_for_check: Raw text context for the ability or side.
        issues: Mutable list collecting blocking verification errors.

    Returns:
        None. Appends any detected errors to ``issues``.
    """
    tgt = getattr(step, "target", None)
    if not tgt or not tgt.scope or not raw_text_for_check:
        return
    if step.action in (ActionVerb.DRAW, ActionVerb.BAND):
        return
    if step.action == ActionVerb.RESURRECT and not re.search(
        r"\bresurrect\b[^.;]*\b(?:from|in)\s+(?:a|an|any|either)\s+discard\s+pile\b",
        raw_text_for_check,
        re.I,
    ):
        return
    scope_set = set(tgt.scope)
    if not scope_set.issubset(PRIVATE_ZONES) or tgt.zone_owner != "controller":
        return

    matched_indef_zones: set[Zone] = set()
    for m in INDEFINITE_PRIVATE_ZONE_RE.finditer(raw_text_for_check):
        z = normalize_private_zone_token(m.group(1))
        if z:
            matched_indef_zones.add(z)
    for m in COMPOUND_INDEFINITE_PRIVATE_ZONE_RE.finditer(raw_text_for_check):
        for grp_idx in (1, 2):
            z = normalize_private_zone_token(m.group(grp_idx))
            if z:
                matched_indef_zones.add(z)

    overlap = scope_set & matched_indef_zones
    if not overlap:
        return

    if re.search(r"\byou\s+own\b", raw_text_for_check, re.I):
        return

    # Suppress multi-clause false positives where the same zone also appears with controller/unqualified/plural phrasing
    zone_regex_map = {
        Zone.DECK: r"(?:deck|draw\s+pile|card\s+pile)",
        Zone.HAND: r"hand",
        Zone.DISCARD_PILE: r"discard\s+pile",
        Zone.RESERVE_PILE: r"reserve(?:\s+pile)?",
    }
    plural_zone_regex_map = {
        Zone.DECK: r"decks",
        Zone.HAND: r"hands",
        Zone.DISCARD_PILE: r"discard\s+piles",
        Zone.RESERVE_PILE: r"reserves",
    }
    # Strip compound indefinite patterns before single indefinite patterns so the distributed second zone is removed cleanly
    stripped_indef = COMPOUND_INDEFINITE_PRIVATE_ZONE_RE.sub(" ", raw_text_for_check)
    stripped_indef = INDEFINITE_PRIVATE_ZONE_RE.sub(" ", stripped_indef)
    for z in overlap:
        z_pat = zone_regex_map.get(z)
        pz_pat = plural_zone_regex_map.get(z)
        if z_pat and re.search(
            rf"\b(?:your|own|holder's|from|in|of|into|search|at|or|and/or)\s+{z_pat}\b",
            stripped_indef,
            re.I,
        ):
            return
        if pz_pat and re.search(rf"\b{pz_pat}\b", stripped_indef, re.I):
            return

    issues.append(
        f"Private zone {[z.value for z in tgt.scope]} uses zone_owner='controller' despite indefinite "
        f"'a/any/either' phrasing in '{ability.ability_id}' ({side_key}); expected 'either'"
    )


_OR_ZONE_VERBS: Tuple[str, ...] = (
    "negate", "discard", "banish", "bounce", "capture", "convert", "draw",
    "heal", "ignore", "interrupt", "look", "paralyze", "place", "play",
    "prevent", "protect", "release", "reserve", "resurrect", "reveal",
    "search", "shuffle", "take", "topdeck", "transfer", "underdeck", "withdraw",
    "remove", "return", "put", "add", "exchange", "activate",
)
_OR_ZONE_VERB_ALT = "|".join(_OR_ZONE_VERBS)
_OR_ZONE_OWNER_ALT = (
    r"(?:a|an|the|your|his|her|their|either|any|each|"
    r"(?:an?\s+)?opponent['’]s|opponents['’]?|owner['’]s|holder['’]s)"
)
_OR_ZONE_NOUN_ALT = (
    r"artifact\s+pile|discard\s+piles?|reserve\s+piles?|reserves|"
    r"draw\s+piles?|card\s+piles?|decks?|hands?|"
    r"territories|territory|battle|field\s+of\s+battle|field\s+of\s+play|play|"
    r"set[\s-]aside(?:\s+areas?)?|land\s+of\s+bondage|land\s+of\s+redemption|"
    r"reserve"
)

_OR_ZONE_CLAUSE_RE = re.compile(
    rf"\b(?P<va>{_OR_ZONE_VERB_ALT})\s+(?P<obja>[^.;:()]+?)\s*(?:,\s*)?\bor\s+"
    rf"(?P<vb>{_OR_ZONE_VERB_ALT})(?!\s+abilit(?:y|ies)\b)\s+(?P<objb>[^.;:()]+?)\s+"
    rf"(?P<prep>from|in|to|on|into|at)\s+(?:{_OR_ZONE_OWNER_ALT}\s+)?(?P<zone>{_OR_ZONE_NOUN_ALT})\b",
    re.IGNORECASE,
)

_PAREN_OR_ZONE_RE = re.compile(
    rf"\b(?P<va>{_OR_ZONE_VERB_ALT})\s+(?P<obja>[^.;:()]+?)\s*"
    rf"\(\s*or\s+(?P<vb>{_OR_ZONE_VERB_ALT})\b(?P<objb>[^)]*?)\s+"
    rf"(?P<prep>from|in|to|on|into|at)\s+(?:{_OR_ZONE_OWNER_ALT}\s+)?(?P<zone>{_OR_ZONE_NOUN_ALT})\b[^)]*\)",
    re.IGNORECASE,
)

_EMBEDDED_ZONE_RE = re.compile(
    rf"\b(?:from|in|to|on|into|at|of)\s+(?:{_OR_ZONE_OWNER_ALT}\s+)?(?:{_OR_ZONE_NOUN_ALT})\b",
    re.IGNORECASE,
)

_VERB_STR_TO_ACTIONS: Dict[str, FrozenSet[ActionVerb]] = {
    "negate": frozenset({ActionVerb.NEGATE}),
    "discard": frozenset({ActionVerb.DISCARD}),
    "banish": frozenset({ActionVerb.BANISH}),
    "remove": frozenset({ActionVerb.BANISH, ActionVerb.BOUNCE}),
    "bounce": frozenset({ActionVerb.BOUNCE}),
    "return": frozenset({ActionVerb.BOUNCE, ActionVerb.RELEASE, ActionVerb.WITHDRAW}),
    "capture": frozenset({ActionVerb.CAPTURE}),
    "convert": frozenset({ActionVerb.CONVERT}),
    "draw": frozenset({ActionVerb.DRAW}),
    "heal": frozenset({ActionVerb.HEAL}),
    "ignore": frozenset({ActionVerb.IGNORE, ActionVerb.WITHDRAW}),
    "interrupt": frozenset({ActionVerb.INTERRUPT}),
    "look": frozenset({ActionVerb.LOOK}),
    "paralyze": frozenset({ActionVerb.PARALYZE}),
    "place": frozenset({ActionVerb.PLACE}),
    "put": frozenset({ActionVerb.PLACE, ActionVerb.PLAY}),
    "play": frozenset({ActionVerb.PLAY, ActionVerb.PLAY_ENHANCEMENT}),
    "prevent": frozenset({ActionVerb.PREVENT}),
    "protect": frozenset({ActionVerb.PROTECT}),
    "release": frozenset({ActionVerb.RELEASE}),
    "reserve": frozenset({ActionVerb.RESERVE}),
    "resurrect": frozenset({ActionVerb.RESURRECT}),
    "reveal": frozenset({ActionVerb.REVEAL}),
    "search": frozenset({ActionVerb.SEARCH}),
    "shuffle": frozenset({ActionVerb.SHUFFLE}),
    "take": frozenset({ActionVerb.TAKE}),
    "topdeck": frozenset({ActionVerb.TOPDECK}),
    "transfer": frozenset({ActionVerb.TRANSFER}),
    "underdeck": frozenset({ActionVerb.UNDERDECK}),
    "withdraw": frozenset({ActionVerb.WITHDRAW}),
    "add": frozenset({ActionVerb.ADD_TO_BATTLE, ActionVerb.TAKE}),
    "exchange": frozenset({ActionVerb.EXCHANGE}),
    "activate": frozenset({ActionVerb.ACTIVATE_ARTIFACT, ActionVerb.ACTIVATE_ABILITY}),
}


def _map_or_zone_noun(zone_text: str) -> Zone | None:
    """Maps a matched zone noun phrase to its canonical Zone enum."""
    low = re.sub(r"\s+", " ", zone_text.strip().lower())
    if "artifact pile" in low:
        return Zone.ARTIFACT_PILE
    if "discard" in low:
        return Zone.DISCARD_PILE
    if "reserve" in low:
        return Zone.RESERVE_PILE
    if "deck" in low or "draw pile" in low or "card pile" in low:
        return Zone.DECK
    if "hand" in low:
        return Zone.HAND
    if "territor" in low:
        return Zone.TERRITORY
    if "battle" in low:
        return Zone.BATTLE
    if "set-aside" in low or "set aside" in low:
        return Zone.SET_ASIDE
    if "bondage" in low:
        return Zone.LAND_OF_BONDAGE
    if "redemption" in low:
        return Zone.LAND_OF_REDEMPTION
    if "play" in low:
        return Zone.IN_PLAY
    return None


def find_a_or_b_zone_violations(
    side_logic: Any,
    raw_text_for_side: str,
) -> List[tuple[Any, Any, Zone, str, str]]:
    """Detects steps where branch A of an 'A or B + Zone' clause inherited B's trailing zone.

    Per Redemption Judge Rulings, a trailing zone qualifier after an OR-conjunction
    ('<Verb A> <Obj A> or <Verb B> <Obj B> <prep> <Zone>', or parenthetical
    '<Verb A> <Obj A> (or <Verb B> ... <Zone>)') applies grammatically only to B
    whenever A has its own object and does not share a common object with B.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        List of (ability, step, leaked_zone, verb_a_str, obj_a_str) tuples.
    """
    if not raw_text_for_side:
        return []

    matches: List[tuple[re.Match[str], str]] = []
    for m in _PAREN_OR_ZONE_RE.finditer(raw_text_for_side):
        matches.append((m, "paren"))
    for m in _OR_ZONE_CLAUSE_RE.finditer(raw_text_for_side):
        matches.append((m, "or"))

    if not matches:
        return []

    violations: List[tuple[Any, Any, Zone, str, str]] = []
    seen_steps: set[int] = set()

    for m, kind in matches:
        va_str = m.group("va").strip().lower()
        vb_str = m.group("vb").strip().lower()
        obja_str = m.group("obja").strip()
        zone = _map_or_zone_noun(m.group("zone"))
        if zone is None:
            continue
        # If A already has its own explicit zone phrase or is a shared 'and/or' stub, skip.
        if _EMBEDDED_ZONE_RE.search(obja_str) or obja_str.rstrip().endswith(("/", "and/")):
            continue

        va_actions = _VERB_STR_TO_ACTIONS.get(va_str, frozenset())
        vb_actions = _VERB_STR_TO_ACTIONS.get(vb_str, frozenset())
        if not va_actions:
            continue

        # Build text outside this match to avoid false positives when verb A has its own zone elsewhere.
        outside_text = (raw_text_for_side[:m.start()] + " " + raw_text_for_side[m.end():]).strip()
        zone_word_pat = re.escape(m.group("zone").strip().split()[0])
        has_outside_a_zone = bool(
            outside_text
            and re.search(rf"\b{re.escape(va_str)}\b[^.;]*\b{zone_word_pat}", outside_text, re.IGNORECASE)
        )
        if has_outside_a_zone:
            continue

        # Collect all steps matching verb A first so same-verb A/B pairs select branch A accurately.
        all_va_steps: List[tuple[Any, Any]] = []
        for ab in getattr(side_logic, "abilities", []) or []:
            for step in list(getattr(ab, "effects", []) or []):
                if step.action in va_actions:
                    all_va_steps.append((ab, step))

        if va_actions & vb_actions and len(all_va_steps) >= 2:
            all_va_steps = all_va_steps[:1]

        for ab, step in all_va_steps:
            tgt = getattr(step, "target", None)
            if not tgt or not tgt.scope or tgt.selection_mode == SelectionMode.AUTOMATIC_SELF:
                continue
            if zone not in tgt.scope:
                continue
            # Default playing-surface scope ['in_play', 'set_aside'] is not a leaked bare 'in_play'.
            if zone == Zone.IN_PLAY and set(tgt.scope) == {Zone.IN_PLAY, Zone.SET_ASIDE}:
                continue
            # Chained targets referencing a prior reveal/look step inherit that step's source zone (e.g. deck).
            if tgt.selection_mode == SelectionMode.CHAINED_TARGET and getattr(tgt, "ref_step", None):
                ref_step = next(
                    (e for e in (getattr(ab, "effects", []) or []) if e.step == tgt.ref_step),
                    None,
                )
                ref_tgt = getattr(ref_step, "target", None) if ref_step else None
                if ref_tgt and ref_tgt.scope and zone in ref_tgt.scope:
                    continue
            # Allow if zone is already the REG default scope for verb A,
            # except when 'transfer' targets a captured character (which lives in land_of_bondage).
            default_zones = VERB_DEFAULT_SCOPES.get(step.action, ())
            is_captured_transfer = (
                step.action == ActionVerb.TRANSFER
                and StateFilter.CAPTURED in (getattr(tgt, "state_filters", None) or [])
            )
            if zone in default_zones and not is_captured_transfer:
                continue
            # Guard against semantic remaps where B (e.g. 'transfer captured' -> action='capture')
            # shares verb A's ActionVerb but is actually branch B in a choice_group.
            if ab.choice_group and step.action == ActionVerb.CAPTURE and StateFilter.CAPTURED in (getattr(tgt, "state_filters", None) or []):
                continue
            if id(step) in seen_steps:
                continue
            seen_steps.add(id(step))
            violations.append((ab, step, zone, va_str, obja_str))

    return violations


def sanitize_a_or_b_zone_scope(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Repairs branch A steps that illegally inherited branch B's trailing zone in an 'A or B + Zone' clause.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any step target was modified.
    """
    violations = find_a_or_b_zone_violations(side_logic, raw_text_for_side)
    if not violations:
        return False

    changed = False
    repaired_reveal_sources: List[tuple[Any, Zone, List[Zone]]] = []

    for ab, step, leaked_zone, _va_str, obja_str in violations:
        tgt = getattr(step, "target", None)
        if not tgt:
            continue

        if tgt.selection_mode == SelectionMode.CHAINED_TARGET and getattr(tgt, "ref_step", None):
            ref_step = next(
                (e for e in list(getattr(ab, "costs", []) or []) + list(getattr(ab, "effects", []) or []) if e.step == tgt.ref_step),
                None,
            )
            ref_tgt = getattr(ref_step, "target", None) if ref_step else None
            if ref_tgt and ref_tgt.scope and leaked_zone not in ref_tgt.scope:
                tgt.scope = list(ref_tgt.scope)
                if (
                    set(ref_tgt.scope).issubset(PRIVATE_ZONES)
                    and ref_tgt.zone_owner == "either"
                    and tgt.zone_owner == "controller"
                ):
                    tgt.zone_owner = "either"
                changed = True
                repaired_reveal_sources.append((ab, leaked_zone, list(ref_tgt.scope)))
                continue

        if (
            step.action == ActionVerb.TRANSFER
            and StateFilter.CAPTURED in (getattr(tgt, "state_filters", None) or [])
            and leaked_zone == Zone.TERRITORY
        ):
            tgt.scope = [Zone.LAND_OF_BONDAGE]
            if tgt.zone_owner == "controller" and re.match(r"^(?:a|an|any|either)\b", obja_str, re.I):
                tgt.zone_owner = "either"
            changed = True
            continue

        if step.action in PLAYING_SURFACE_DEFAULT_ACTIONS:
            tgt.scope = list(PLAYING_SURFACE_SCOPE)
            if tgt.zone_owner == "opponent" and not re.search(r"\bopponents?['’]?s?\b", obja_str, re.I):
                if tgt.selection_mode == SelectionMode.AUTOMATIC_ALL and tgt.count is None:
                    tgt.zone_owner = "both"
                else:
                    tgt.zone_owner = "either"
            changed = True
            continue

        default_zones = VERB_DEFAULT_SCOPES.get(step.action)
        if default_zones:
            tgt.scope = list(default_zones)
            changed = True

    # Propagate context-scope repair to sibling chained_target steps (including modal choice siblings
    # sharing the same reveal/look step) when the leaked zone (e.g. 'battle') also polluted them.
    if repaired_reveal_sources:
        for orig_ab, leaked_zone, canonical_scope in repaired_reveal_sources:
            cg = getattr(orig_ab, "choice_group", None)
            for ab in getattr(side_logic, "abilities", []) or []:
                if ab is not orig_ab and (not cg or getattr(ab, "choice_group", None) != cg):
                    continue
                for step in getattr(ab, "effects", []) or []:
                    tgt = getattr(step, "target", None)
                    if (
                        tgt
                        and tgt.selection_mode == SelectionMode.CHAINED_TARGET
                        and getattr(tgt, "ref_step", None)
                        and tgt.scope == [leaked_zone]
                    ):
                        ref_step = next(
                            (e for e in (getattr(ab, "effects", []) or []) if e.step == tgt.ref_step),
                            None,
                        )
                        ref_tgt = getattr(ref_step, "target", None) if ref_step else None
                        if ref_tgt and ref_tgt.scope == canonical_scope:
                            tgt.scope = list(canonical_scope)
                            if (
                                set(ref_tgt.scope).issubset(PRIVATE_ZONES)
                                and ref_tgt.zone_owner == "either"
                                and tgt.zone_owner == "controller"
                            ):
                                tgt.zone_owner = "either"
                            changed = True

    return changed


def audit_a_or_b_zone_scope(
    side_logic: Any,
    side_key: str,
    raw_text_for_side: str,
    issues: List[str],
) -> None:
    """Flags steps where branch A of an 'A or B + Zone' clause leaked B's trailing zone.

    Args:
        side_logic: Validated CardSideLogic instance.
        side_key: Card side key ('top', 'bottom', 'shared').
        raw_text_for_side: Combined raw ability text for the side.
        issues: Mutable list collecting blocking verification errors.

    Returns:
        None. Appends any detected errors to ``issues``.
    """
    for ab, step, leaked_zone, va_str, _obja in find_a_or_b_zone_violations(side_logic, raw_text_for_side):
        issues.append(
            f"Disjunctive 'A or B + Zone' leak: '{va_str}' ('{step.action.value}') in '{ab.ability_id}' "
            f"({side_key}) illegally inherited '{leaked_zone.value}' from branch B"
        )


FROM_EACH_HAND_CLAUSE_RE = re.compile(
    r"\b(?P<verb>underdeck|topdeck|discard|shuffle|banish|bounce|take|reserve|play)\s+"
    r"(?P<target>(?:a|an|one|two|three|\d+)\s+[^.;:]+?)\s+from\s+each\s+hand\b",
    re.IGNORECASE,
)

_EACH_HAND_VERB_MAP: Dict[str, ActionVerb] = {
    "underdeck": ActionVerb.UNDERDECK,
    "topdeck": ActionVerb.TOPDECK,
    "discard": ActionVerb.DISCARD,
    "shuffle": ActionVerb.SHUFFLE,
    "banish": ActionVerb.BANISH,
    "bounce": ActionVerb.BOUNCE,
    "take": ActionVerb.TAKE,
    "reserve": ActionVerb.RESERVE,
    "play": ActionVerb.PLAY,
}


def _infer_each_hand_target_type(target_phrase: str) -> str | None:
    """Infers a canonical card target_type from a 'from each hand' target phrase.

    Args:
        target_phrase: Raw target fragment before 'from each hand' (e.g. 'a Hero').

    Returns:
        Canonical target_type string (e.g. 'hero', 'dominant'), or None if unknown.
    """
    stripped = re.sub(r"^(?:a|an|one|two|three|\d+)\s+", "", target_phrase.strip(), flags=re.IGNORECASE)
    decomp = try_decompose_phrase(stripped)
    if decomp and decomp.get("target_type"):
        return str(decomp["target_type"])
    low = stripped.lower()
    if "evil character" in low:
        return "evil_character"
    for tok in ("hero", "dominant", "character", "enhancement", "artifact", "fortress", "curse", "covenant", "lost soul", "site", "card"):
        if tok in low:
            return tok.replace(" ", "_")
    return None


def _split_effect_for_each_hand(eff: Any, inferred_target_type: str | None = None) -> tuple[Any, Any]:
    """Converts a single 'from each hand' effect into controller and opponent manual steps.

    Args:
        eff: EffectStep instance to normalize and clone.
        inferred_target_type: Optional fallback target_type if missing on ``eff.target``.

    Returns:
        Tuple of ``(controller_effect, opponent_effect)``.
    """
    tgt = eff.target
    tgt.scope = [Zone.HAND]
    tgt.selection_mode = SelectionMode.MANUAL_CONTROLLER
    if tgt.count is None:
        tgt.count = DynamicValue.from_int(1)
    if tgt.target_type is None and inferred_target_type is not None:
        tgt.target_type = inferred_target_type
    tgt.zone_owner = "controller"

    opp_eff = eff.model_copy(deep=True)
    opp_eff.target.zone_owner = "opponent"
    return eff, opp_eff


def expand_each_hand_effects(effects: List[Any], clause_text: str) -> List[Any]:
    """Expands a parsed single-action '<Verb> <target> from each hand' effect into two steps.

    Args:
        effects: Parsed ActionEffect list for the clause.
        clause_text: Raw clause text being parsed.

    Returns:
        Either the original list or a 2-element list (controller then opponent).
    """
    if len(effects) != 1 or not FROM_EACH_HAND_CLAUSE_RE.search(clause_text or ""):
        return effects

    eff = effects[0]
    tgt = getattr(eff, "target", None)
    if tgt is None or eff.action in (ActionVerb.REVEAL, ActionVerb.LOOK):
        return effects
    if tgt.selection_mode == SelectionMode.AUTOMATIC_ALL:
        return effects

    ctrl_eff, opp_eff = _split_effect_for_each_hand(eff)
    ctrl_eff.step = 1
    opp_eff.step = 2
    return [ctrl_eff, opp_eff]


def sanitize_each_hand_scope(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Repairs '<Verb> <target> from each hand' ASTs missing target_type, hand scope, or opponent step.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any ability effect list was modified.
    """
    matches = list(FROM_EACH_HAND_CLAUSE_RE.finditer(raw_text_for_side or ""))
    if not matches:
        return False

    changed = False
    for match in matches:
        expected_verb = _EACH_HAND_VERB_MAP.get(match.group("verb").lower())
        if expected_verb is None:
            continue
        inferred_type = _infer_each_hand_target_type(match.group("target"))

        for ab in getattr(side_logic, "abilities", []) or []:
            effs = list(getattr(ab, "effects", []) or [])
            matching_indices = [i for i, e in enumerate(effs) if e.action == expected_verb]
            if len(matching_indices) != 1:
                continue

            idx = matching_indices[0]
            eff = effs[idx]
            tgt = getattr(eff, "target", None)
            if tgt is None:
                continue

            needs_repair = (
                tgt.zone_owner in ("controller", "both", "either")
                or tgt.scope != [Zone.HAND]
                or tgt.selection_mode != SelectionMode.MANUAL_CONTROLLER
                or tgt.target_type is None
                or tgt.count is None
            )
            if not needs_repair:
                continue

            ctrl_eff, opp_eff = _split_effect_for_each_hand(eff, inferred_target_type=inferred_type)
            effs[idx : idx + 1] = [ctrl_eff, opp_eff]

            cost_offset = max((c.step for c in (getattr(ab, "costs", []) or [])), default=0)
            for step_num, item in enumerate(effs, start=cost_offset + 1):
                item.step = step_num
            ab.effects = effs
            changed = True

    return changed


_TERRITORY_OWNER_RE = r"(?:their|his|her|that\s+player'?s|opponent'?s|your|a|an)"
_EXPLICIT_TERRITORY_EXCLUDED_ACTIONS: FrozenSet[ActionVerb] = frozenset({
    ActionVerb.PLACE,
    ActionVerb.EXCHANGE,
})


def _sentence_restricts_action_to_territory(sentence: str, action_val: str) -> bool:
    """Returns True when a sentence unambiguously scopes ``action_val`` to a territory."""
    escaped = re.escape(action_val)
    action_pat = rf"\b{escaped}(?!\s+pile)\b" if action_val == "discard" else rf"\b{escaped}\b"
    clause_re = re.compile(
        action_pat
        + rf"(?![^.;]*\b(?:place|put|return)\b[^.;]*\bin\s+{_TERRITORY_OWNER_RE}\s+territory\b)"
        + rf"(?:(?!(?:\bor\b|\bthen\b|\bto\s+[a-z]+\b)).)*?"
        + rf"\bin\s+{_TERRITORY_OWNER_RE}\s+territory\b",
        re.IGNORECASE,
    )
    if not clause_re.search(sentence):
        return False
    # Do not narrow if the same action also appears in an unscoped 'or <action>' branch.
    if re.search(
        action_pat + rf"(?:(?!\bterritory\b).)*,\s*or\s+{action_pat}",
        sentence,
        re.IGNORECASE,
    ):
        return False
    # Do not narrow if the territory phrase is paired with another zone (e.g. 'in your territory and battle').
    if re.search(
        rf"\bin\s+{_TERRITORY_OWNER_RE}\s+territory\s+and\s+(?:in\s+)?(?:battle|hand|play)\b",
        sentence,
        re.IGNORECASE,
    ):
        return False
    return True


def sanitize_explicit_territory_scope(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Restricts ``['in_play', 'set_aside']``/``['in_play']`` to ``['territory']`` when text says 'in <owner> territory'.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any effect target scope was narrowed to ``[Zone.TERRITORY]``.
    """
    if not raw_text_for_side or "territory" not in raw_text_for_side.lower():
        return False

    sentences = [s.strip() for s in re.split(r"[.!;]", raw_text_for_side) if s.strip()]
    if not sentences:
        return False

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for eff in getattr(ab, "effects", []) or []:
            tgt = getattr(eff, "target", None)
            if tgt is None:
                continue
            if tgt.scope not in ([Zone.IN_PLAY, Zone.SET_ASIDE], [Zone.IN_PLAY]):
                continue
            if tgt.selection_mode in (
                SelectionMode.AUTOMATIC_SELF,
                SelectionMode.CHAINED_TARGET,
                SelectionMode.CONTEXT_REMAINDER,
            ):
                continue
            if eff.action in _EXPLICIT_TERRITORY_EXCLUDED_ACTIONS:
                continue
            action_val = eff.action.value if isinstance(eff.action, ActionVerb) else str(eff.action)
            if any(_sentence_restricts_action_to_territory(s, action_val) for s in sentences):
                tgt.scope = [Zone.TERRITORY]
                changed = True

    return changed


_PLURAL_OPPONENT_NEGATE_RE = re.compile(
    r"(?P<may>\byou\s+may\s+|\bholder\s+may\s+|\bmay\s+|\bto\s+)?"
    r"\bnegate\s+(?:opponent'?s|opponents')\s+"
    r"(?!a\b|an\b|one\b|up\s+to\b|any\s+number\b)"
    r"(?:[a-zA-Z0-9.'-]+\s+){0,3}"
    r"(?:cards|heroes|evil\s+characters|characters|enhancements|artifacts|sites|fortresses|lost\s+souls|covenants|curses)\b",
    re.IGNORECASE,
)

_SEARCH_ALT_DEST_RE = re.compile(
    r"\bsearch\b[^.;]*(?:and\s+(?:play|put\s+(?:it|them)\s+in\s+(?:play|battle|territory)|place|exchange|shuffle|discard|topdeck|underdeck)|to\s+exchange)\b",
    re.IGNORECASE,
)


def sanitize_plural_opponent_negate_and_search_modes(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Normalizes plural opponent negates to automatic_all and repairs invalid search targets.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any ability or effect was modified.
    """
    changed = False
    negate_match = _PLURAL_OPPONENT_NEGATE_RE.search(raw_text_for_side) if raw_text_for_side else None
    has_alt_search_dest = bool(raw_text_for_side and _SEARCH_ALT_DEST_RE.search(raw_text_for_side))

    for ab in getattr(side_logic, "abilities", []) or []:
        effects = list(getattr(ab, "effects", []) or [])
        for eff in effects:
            tgt = getattr(eff, "target", None)
            if tgt is None:
                continue
            if (
                negate_match is not None
                and eff.action == ActionVerb.NEGATE
                and getattr(tgt, "zone_owner", None) == "opponent"
                and tgt.selection_mode in (SelectionMode.MANUAL_OPPONENT, SelectionMode.MANUAL_CONTROLLER)
                and not getattr(tgt, "card_titles", None)
            ):
                tgt.selection_mode = SelectionMode.AUTOMATIC_ALL
                tgt.count = None
                eff.is_optional = False
                if (
                    not negate_match.group("may")
                    and len(effects) == 1
                    and not getattr(ab, "costs", None)
                ):
                    ab.is_optional = False
                changed = True

            if eff.action == ActionVerb.SEARCH:
                if tgt.selection_mode == SelectionMode.AUTOMATIC_SELF:
                    tgt.selection_mode = SelectionMode.MANUAL_CONTROLLER
                    if tgt.count is None:
                        tgt.count = DynamicValue(fixed_value=1)
                    changed = True
                if getattr(eff, "destination", None) is None and not has_alt_search_dest:
                    has_chained_followup = any(
                        getattr(other, "target", None) is not None
                        and getattr(other.target, "selection_mode", None) == SelectionMode.CHAINED_TARGET
                        and getattr(other.target, "ref_step", None) == getattr(eff, "step", None)
                        for other in effects
                        if other is not eff
                    )
                    if not has_chained_followup:
                        eff.destination = Zone.HAND
                        changed = True

    return changed


_EXCLUSIVE_ZONE_OR_LOOK_RE = re.compile(
    r"\b(?P<verb>look(?:\s+at)?|reveal)\b[^.;]*?"
    r"\b(?P<z1>hand|reserve(?:\s+pile)?|deck|draw\s+pile|discard(?:\s+pile)?)\b"
    r"(?:[^.;]*?,\s*(?:a\s+|an\s+|the\s+|your\s+|opponent'?s\s+)?(?:hand|reserve(?:\s+pile)?|deck|draw\s+pile|discard(?:\s+pile)?))*"
    r"[^.;]*?\bor\b[^.;]*?"
    r"\b(?P<z2>hand|reserve(?:\s+pile)?|deck|draw\s+pile|discard(?:\s+pile)?)\b",
    re.IGNORECASE,
)

_ADD_TO_BATTLE_CLAUSE_RE = re.compile(
    r"\badd\b[^.;]*?\bto\s+battle\b",
    re.IGNORECASE,
)

_ADD_TO_BATTLE_EXPLICIT_SOURCE_RE = re.compile(
    r"\b(?:from|in)\s+(?:(?:a|an|the|your|own|opponent'?s|opponents'|either|any|each|their|his|her)\s+)*"
    r"(?:territory|territories|hand|deck|draw\s+pile|discard(?:\s+pile)?|reserve(?:\s+pile)?|set[\s-]aside|in\s+play|play)\b"
    r"|\bselected\b",
    re.IGNORECASE,
)


def _next_free_choice_group_name(abilities: List[Any]) -> str:
    """Returns the next unused 'choice_<n>' identifier on a side's abilities."""
    used = {
        str(getattr(ab, "choice_group", "") or "").strip()
        for ab in abilities
        if getattr(ab, "choice_group", None)
    }
    idx = 1
    while f"choice_{idx}" in used:
        idx += 1
    return f"choice_{idx}"


def _ability_uses_context_scope(ab: Any) -> bool:
    """Returns True if any step or dynamic calculation in the ability reads ``context_scope``."""
    for step in list(getattr(ab, "costs", []) or []) + list(getattr(ab, "effects", []) or []):
        tgt = getattr(step, "target", None)
        if tgt is not None:
            if Zone.CONTEXT_SCOPE in (getattr(tgt, "scope", None) or []):
                return True
            cnt = getattr(tgt, "count", None)
            dyn = getattr(cnt, "dynamic", None) if cnt is not None else None
            dsel = getattr(dyn, "selector", None) if dyn is not None else None
            if dsel is not None and Zone.CONTEXT_SCOPE in (getattr(dsel, "scope", None) or []):
                return True
        for mod_attr in (getattr(step, "strength_mod", None), getattr(step, "toughness_mod", None)):
            dyn = getattr(mod_attr, "dynamic", None) if mod_attr is not None else None
            dsel = getattr(dyn, "selector", None) if dyn is not None else None
            if dsel is not None and Zone.CONTEXT_SCOPE in (getattr(dsel, "scope", None) or []):
                return True
    return False


def sanitize_exclusive_zone_or_choice_group(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Splits exclusive multi-zone look/reveal abilities ('hand or Reserve') into a choice_group.

    Inspects both ``costs`` and ``effects`` for whole-zone ``look``/``reveal``
    steps targeting multiple private zones, splits them into per-zone
    ``choice_group`` branches, normalizes whole-zone ``manual_controller`` to
    ``automatic_all``, and sets ``creates_context_scope=True`` when downstream
    steps consume ``context_scope``.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any multi-zone ability was split into per-zone choice_group branches.
    """
    if not raw_text_for_side:
        return False

    matches = list(_EXCLUSIVE_ZONE_OR_LOOK_RE.finditer(raw_text_for_side))
    if not matches:
        return False

    matched_verbs: set[ActionVerb] = set()
    for m in matches:
        v_low = m.group("verb").lower()
        if "look" in v_low:
            matched_verbs.add(ActionVerb.LOOK)
        elif "reveal" in v_low:
            matched_verbs.add(ActionVerb.REVEAL)

    abilities = list(getattr(side_logic, "abilities", []) or [])
    if not abilities:
        return False

    new_abilities: List[Any] = []
    changed = False

    for ab in abilities:
        if getattr(ab, "choice_group", None):
            new_abilities.append(ab)
            continue

        split_step = None
        for step in list(getattr(ab, "costs", []) or []) + list(getattr(ab, "effects", []) or []):
            tgt = getattr(step, "target", None)
            is_whole_zone = (
                tgt is not None
                and (
                    tgt.selection_mode == SelectionMode.AUTOMATIC_ALL
                    or (tgt.selection_mode == SelectionMode.MANUAL_CONTROLLER and tgt.count is None)
                )
            )
            if (
                is_whole_zone
                and step.action in matched_verbs
                and tgt.scope
                and len(tgt.scope) >= 2
                and all(z in PRIVATE_ZONES for z in tgt.scope)
            ):
                split_step = step
                break

        if split_step is None:
            new_abilities.append(ab)
            continue

        orig_scope = list(split_step.target.scope)
        uses_ctx = _ability_uses_context_scope(ab)
        group_name = _next_free_choice_group_name(abilities + new_abilities)
        existing_ids = {getattr(x, "ability_id", "") for x in abilities + new_abilities}

        for z in orig_scope:
            clone = copy.deepcopy(ab)
            base_id = f"{ab.ability_id}_{z.value}"
            cand_id = base_id
            suffix = 2
            while cand_id in existing_ids:
                cand_id = f"{base_id}_{suffix}"
                suffix += 1
            existing_ids.add(cand_id)
            clone.ability_id = cand_id
            clone.choice_group = group_name

            for cstep in list(getattr(clone, "costs", []) or []) + list(getattr(clone, "effects", []) or []):
                ctgt = getattr(cstep, "target", None)
                if ctgt is None:
                    continue
                if cstep.step == split_step.step and cstep.action == split_step.action:
                    ctgt.scope = [z]
                    if ctgt.count is None and ctgt.selection_mode == SelectionMode.MANUAL_CONTROLLER:
                        ctgt.selection_mode = SelectionMode.AUTOMATIC_ALL
                    if uses_ctx:
                        cstep.creates_context_scope = True
                elif (
                    ctgt.selection_mode == SelectionMode.CHAINED_TARGET
                    and getattr(ctgt, "ref_step", None) == split_step.step
                    and ctgt.scope == orig_scope
                ):
                    ctgt.scope = [z]

            new_abilities.append(clone)
        changed = True

    if changed:
        side_logic.abilities = new_abilities
    return changed


def sanitize_add_to_battle_default_scope(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Restores REG default ['hand', 'territory'] scope on 'add to battle' without explicit zone.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any 'add to battle' target scope was restored to ['hand', 'territory'].
    """
    if not raw_text_for_side:
        return False

    add_clauses = _ADD_TO_BATTLE_CLAUSE_RE.findall(raw_text_for_side)
    if not add_clauses:
        return False

    # Only skip normalization if every 'add ... to battle' clause explicitly specifies a source zone.
    if all(_ADD_TO_BATTLE_EXPLICIT_SOURCE_RE.search(cl) for cl in add_clauses):
        return False

    default_scope = list(VERB_DEFAULT_SCOPES[ActionVerb.ADD_TO_BATTLE])
    changed = False

    for ab in getattr(side_logic, "abilities", []) or []:
        for eff in getattr(ab, "effects", []) or []:
            if eff.action != ActionVerb.ADD_TO_BATTLE:
                continue
            tgt = getattr(eff, "target", None)
            if tgt is None:
                continue
            if tgt.selection_mode in (
                SelectionMode.AUTOMATIC_SELF,
                SelectionMode.CHAINED_TARGET,
                SelectionMode.CONTEXT_REMAINDER,
            ):
                continue
            if tgt.scope in (
                [Zone.TERRITORY],
                [Zone.IN_PLAY],
                list(PLAYING_SURFACE_SCOPE),
            ):
                tgt.scope = list(default_scope)
                changed = True

    return changed


_BAND_MULTI_ZONE_CLAUSE_RE = re.compile(
    r"\bband\s+to\b(?:[ON]\.T\.|[^.;])*?\b(?:from|in)\s+(?P<zones>[^.;]+?)(?=,?\s+(?:or\s+you\s+may|if\b|then\b|and\s+you\b)|[.;]|$)",
    re.IGNORECASE,
)

_BAND_ZONE_TOKEN_RE = re.compile(
    r"\b(?P<zone>hand|territor(?:y|ies)|reserve(?:\s+pile)?|deck|discard(?:\s+pile)?|set-aside(?:\s+area)?|battle)\b",
    re.IGNORECASE,
)

_BAND_ZONE_MAP: Dict[str, Zone] = {
    "hand": Zone.HAND,
    "territory": Zone.TERRITORY,
    "territories": Zone.TERRITORY,
    "reserve": Zone.RESERVE_PILE,
    "reserve pile": Zone.RESERVE_PILE,
    "deck": Zone.DECK,
    "discard": Zone.DISCARD_PILE,
    "discard pile": Zone.DISCARD_PILE,
    "set-aside": Zone.SET_ASIDE,
    "set-aside area": Zone.SET_ASIDE,
    "battle": Zone.BATTLE,
}


def sanitize_band_multi_zone_scope(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Expands single-zone ``band`` targets when text lists multiple source zones.

    Skips sides that intentionally split multi-zone banding across multiple
    separate ``band`` effects or abilities.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if a band effect scope was expanded, False otherwise.
    """
    if not raw_text_for_side:
        return False
    m = _BAND_MULTI_ZONE_CLAUSE_RE.search(raw_text_for_side)
    if not m:
        return False

    found_zones: List[Zone] = []
    for zm in _BAND_ZONE_TOKEN_RE.finditer(m.group("zones")):
        token = re.sub(r"\s+", " ", zm.group("zone").strip().lower())
        z = _BAND_ZONE_MAP.get(token)
        if z is not None and z not in found_zones:
            found_zones.append(z)
    if len(found_zones) < 2:
        return False

    band_effects: List[Any] = [
        eff
        for ab in getattr(side_logic, "abilities", []) or []
        for eff in getattr(ab, "effects", []) or []
        if eff.action == ActionVerb.BAND and getattr(eff, "target", None) is not None
    ]
    if len(band_effects) != 1:
        return False

    tgt = band_effects[0].target
    current_scope = list(tgt.scope or [])
    if len(current_scope) >= len(found_zones):
        return False
    if all(z in current_scope for z in found_zones):
        return False

    tgt.scope = found_zones
    return True


# Matches genuine conditional alone/lone clauses on controller's side of battle
# while deliberately excluding protection/immunity/exception phrases such as
# "Protect this card from lone Heroes" or "except lone priests".
_CONTROLLER_LONE_CLAUSE_RE = re.compile(
    r"\b(?:if|while|when)\s+"
    r"(?:(?:this|your|a|an|that)\s+(?:(?:[a-zA-Z0-9.'-]+\s+){0,8}?)(?:is\s+|are\s+)?)?"
    r"(?:(?:attacking|blocking|in\s+battle)\s+)?alone\b"
    r"|\b(?:if|while|when)\s+(?:you\s+(?:control|have)\s+)?(?:a|an|your|that)\s+lone\b"
    r"|\b(?:if|while|when)\s+used\s+by\s+(?:a|an|your)\s+lone\b"
    r"|(?:^|[.;:])\s*(?:your\s+)?lone\s+[a-zA-Z0-9.'-]+(?:\s+[a-zA-Z0-9.'-]+){0,4}\s+may\s+band\b",
    re.IGNORECASE,
)

# Matches opponent-side lone battle conditions (e.g. "if blocking a lone Hero").
_OPPONENT_LONE_CLAUSE_RE = re.compile(
    r"\b(?:if|while|when)\s+"
    r"(?:(?:this\s+\w+\s+is\s+)?(?:blocking|opposed\s+by)\s+(?:a|an|opponent'?s)\s+lone\b"
    r"|(?:an?\s+)?opponent'?s\s+lone\b)",
    re.IGNORECASE,
)

# Matches explicit "the only Hero / Evil Character / Character in battle" clauses.
_ONLY_IN_BATTLE_CLAUSE_RE = re.compile(
    r"\b(?:if|while|when)\s+the\s+only\s+(?:hero|evil\s+character|character)\s+in\s+battle\b",
    re.IGNORECASE,
)

_BLOCKING_ALONE_CLAUSE_RE = re.compile(
    r"\b(?:if|while|when)\s+(?:this\s+\w+\s+is\s+)?blocking\s+alone\b",
    re.IGNORECASE,
)

_IN_BATTLE_ALONE_CLAUSE_RE = re.compile(
    r"\b(?:if|while|when)\s+(?:this|your|that)\s+(?:hero|evil\s+character|character)\s+is\s+in\s+battle\s+alone\b",
    re.IGNORECASE,
)

_CONDITIONAL_PROT_IN_BATTLE_RE = re.compile(
    r"\bcannot\s+be\s+(?:negated|interrupted|prevented)\s+in\s+battle\b",
    re.IGNORECASE,
)

_CONDITIONAL_PROT_ALONE_RE = re.compile(
    r"\bcannot\s+be\s+(?:negated|interrupted|prevented)\s+(?:if|while|when)\s+"
    r"(?:(?:this\s+\w+\s+is\s+)?(?:blocking\s+)?alone\b|the\s+only\s+(?:hero|evil\s+character|character)\s+in\s+battle\b)",
    re.IGNORECASE,
)

_LONE_BATTLE_TRIGGER_EVENTS: FrozenSet[TriggerEvent] = frozenset({
    TriggerEvent.ON_ATTACK,
    TriggerEvent.ON_BLOCK,
    TriggerEvent.ON_BLOCKED,
    TriggerEvent.ON_RESCUE,
    TriggerEvent.ON_RESCUE_ATTEMPT,
})

_LONE_CHAR_TARGET_TYPES: FrozenSet[str | None] = frozenset({
    None,
    "character",
    "hero",
    "evil_character",
})


def _ensure_selector_state_filter(selector: TargetSelector, state_filter: StateFilter) -> bool:
    """Appends ``state_filter`` to ``selector.state_filters`` if not already present.

    Args:
        selector: TargetSelector to update in place.
        state_filter: Canonical StateFilter enum value to ensure.

    Returns:
        True if the filter was added, False if already present.
    """
    current = list(selector.state_filters or [])
    if state_filter not in current:
        selector.state_filters = current + [state_filter]
        return True
    return False


def _is_positive_battle_zone_check(cond: Any, allowed_owners: set[str]) -> bool:
    """Checks whether ``cond`` is a positive battle character ``zone_check`` eligible for ``lone``.

    Args:
        cond: ConditionExpression instance.
        allowed_owners: Permitted ``zone_owner`` values grounded in the card's alone/lone clause.

    Returns:
        True if ``cond`` is a positive battle ``zone_check`` on an allowed side.
    """
    c_type = str(getattr(cond.condition_type, "value", cond.condition_type))
    if c_type != ConditionType.ZONE_CHECK.value or cond.selector is None:
        return False
    if list(cond.selector.scope or []) != [Zone.BATTLE]:
        return False
    if (cond.selector.zone_owner or "controller") not in allowed_owners:
        return False
    if cond.selector.target_type not in _LONE_CHAR_TARGET_TYPES:
        return False
    return cond.operator in ("==", ">=") and cond.value in (None, 1, True)


def _is_battle_count_eq_one(cond: Any, allowed_owners: set[str]) -> bool:
    """Checks whether ``cond`` is a ``count_comparison == 1`` over battle characters.

    Args:
        cond: ConditionExpression instance.
        allowed_owners: Permitted ``zone_owner`` values grounded in the card's alone/lone clause.

    Returns:
        True if ``cond`` checks ``count == 1`` in ``['battle']`` for an allowed side.
    """
    c_type = str(getattr(cond.condition_type, "value", cond.condition_type))
    if c_type != ConditionType.COUNT_COMPARISON.value or cond.selector is None:
        return False
    if list(cond.selector.scope or []) != [Zone.BATTLE]:
        return False
    if (cond.selector.zone_owner or "controller") not in allowed_owners:
        return False
    if cond.selector.target_type not in _LONE_CHAR_TARGET_TYPES:
        return False
    return cond.operator == "==" and cond.value == 1


def _is_inplay_count_eq_one(cond: Any, allowed_owners: set[str]) -> bool:
    """Checks whether ``cond`` is an ``in_play``/``set_aside`` ``count_comparison == 1`` character check.

    Args:
        cond: ConditionExpression instance.
        allowed_owners: Permitted ``zone_owner`` values grounded in the card's alone/lone clause.

    Returns:
        True if ``cond`` checks ``count == 1`` in ``in_play``/``set_aside`` for an allowed side.
    """
    c_type = str(getattr(cond.condition_type, "value", cond.condition_type))
    if c_type != ConditionType.COUNT_COMPARISON.value or cond.selector is None:
        return False
    scope = set(cond.selector.scope or [])
    if not scope or not scope.issubset({Zone.IN_PLAY, Zone.SET_ASIDE}):
        return False
    if (cond.selector.zone_owner or "controller") not in allowed_owners:
        return False
    if cond.selector.target_type not in _LONE_CHAR_TARGET_TYPES:
        return False
    return cond.operator == "==" and cond.value == 1


def sanitize_lone_battle_conditions(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Normalizes ``alone`` / ``lone`` battle conditions to include ``state_filters: ['lone']``.

    Per REG v11.1.0, a character is alone when there are no other characters on
    the same side of the battle. Evaluators treat bare ``zone_check`` nodes as
    existential (``>= 1``) presence checks, and ``count_comparison == 1`` fails
    whenever paired with ``automatic_self`` or an untyped/sub-filtered battle
    selector. Ensuring ``StateFilter.LONE`` on the battle selector makes both
    ``zone_check`` and ``count_comparison == 1`` enforce strict aloneness, while
    collapsing redundant ``in_play``/``set_aside`` or duplicate ``battle``
    ``count_comparison == 1`` checks.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any ability condition list was normalized, False otherwise.
    """
    if not raw_text_for_side:
        return False

    has_ctrl_lone = bool(_CONTROLLER_LONE_CLAUSE_RE.search(raw_text_for_side))
    has_opp_lone = bool(_OPPONENT_LONE_CLAUSE_RE.search(raw_text_for_side))
    has_only_in_battle = bool(_ONLY_IN_BATTLE_CLAUSE_RE.search(raw_text_for_side))
    if not (has_ctrl_lone or has_opp_lone or has_only_in_battle):
        return False

    # Scope zone_owner strictly to the side mentioned in the lone/alone clause so an
    # unrelated opponent-side battle check (e.g. "If blocked by a crimson character")
    # on a card that also has "If alone" is never rewritten.
    allowed_owners: set[str] = set()
    if has_ctrl_lone:
        allowed_owners.add("controller")
    if has_opp_lone:
        allowed_owners.add("opponent")
    if has_only_in_battle:
        allowed_owners.update({"controller", "both"})

    has_blocking_alone = bool(_BLOCKING_ALONE_CLAUSE_RE.search(raw_text_for_side))
    has_in_battle_alone = bool(_IN_BATTLE_ALONE_CLAUSE_RE.search(raw_text_for_side))
    has_non_alone_battle_prot = bool(
        _CONDITIONAL_PROT_IN_BATTLE_RE.search(raw_text_for_side)
        and not _CONDITIONAL_PROT_ALONE_RE.search(raw_text_for_side)
    )

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        # Do not alter standalone "Cannot be negated/interrupted/prevented in battle"
        # modifier abilities when the protection clause itself is not alone-gated.
        if not getattr(ab, "effects", None) and getattr(ab, "modifiers", None) and has_non_alone_battle_prot:
            continue

        conds = list(getattr(ab, "conditions", []) or [])
        battle_zcs = [c for c in conds if _is_positive_battle_zone_check(c, allowed_owners)]
        battle_ccs = [c for c in conds if _is_battle_count_eq_one(c, allowed_owners)]
        inplay_ccs = [c for c in conds if _is_inplay_count_eq_one(c, allowed_owners)]

        if battle_zcs:
            for bc in battle_zcs:
                if _ensure_selector_state_filter(bc.selector, StateFilter.LONE):
                    changed = True
                if (
                    has_blocking_alone
                    and not has_opp_lone
                    and getattr(ab, "trigger_event", None) != TriggerEvent.ON_BLOCK
                    and (bc.selector.zone_owner or "controller") == "controller"
                ):
                    if _ensure_selector_state_filter(bc.selector, StateFilter.BLOCKING):
                        changed = True

            drop_ids: set[int] = set()
            if inplay_ccs:
                drop_ids.update(id(c) for c in inplay_ccs)
            # Drop redundant battle count_comparison == 1 when paired with a lone battle
            # zone_check, preserving explicit "only Hero in battle" checks.
            if battle_ccs and not has_only_in_battle:
                drop_ids.update(id(c) for c in battle_ccs)
            if drop_ids:
                ab.conditions = [c for c in conds if id(c) not in drop_ids]
                changed = True
            continue

        if battle_ccs:
            for cc in battle_ccs:
                if _ensure_selector_state_filter(cc.selector, StateFilter.LONE):
                    changed = True
            continue

        # Repair battle-triggered abilities where lone was mis-modeled as in_play count == 1.
        if getattr(ab, "trigger_event", None) in _LONE_BATTLE_TRIGGER_EVENTS and inplay_ccs:
            inplay_zcs = [
                c
                for c in conds
                if str(getattr(c.condition_type, "value", c.condition_type)) == ConditionType.ZONE_CHECK.value
                and c.selector is not None
                and set(c.selector.scope or []).issubset({Zone.IN_PLAY, Zone.SET_ASIDE})
                and bool(c.selector.scope)
                and (c.selector.zone_owner or "controller") in allowed_owners
                and c.selector.target_type in _LONE_CHAR_TARGET_TYPES
                and c.operator in ("==", ">=")
                and c.value in (None, 1, True)
            ]
            if inplay_zcs:
                for zc in inplay_zcs:
                    zc.selector.scope = [Zone.BATTLE]
                    _ensure_selector_state_filter(zc.selector, StateFilter.LONE)
                drop_ids = {id(c) for c in inplay_ccs}
                ab.conditions = [c for c in conds if id(c) not in drop_ids]
                changed = True
            else:
                for cc in inplay_ccs:
                    cc.condition_type = ConditionType.ZONE_CHECK
                    cc.selector.scope = [Zone.BATTLE]
                    _ensure_selector_state_filter(cc.selector, StateFilter.LONE)
                changed = True
            continue

        # Repair explicit "when this Hero is in battle alone" modeled with in_play self check.
        if has_in_battle_alone and len(conds) == 1:
            c0 = conds[0]
            ct0 = str(getattr(c0.condition_type, "value", c0.condition_type))
            if (
                ct0 == ConditionType.ZONE_CHECK.value
                and c0.selector is not None
                and c0.selector.selection_mode == SelectionMode.AUTOMATIC_SELF
                and set(c0.selector.scope or []).issubset({Zone.IN_PLAY, Zone.SET_ASIDE})
                and bool(c0.selector.scope)
                and c0.selector.target_type in _LONE_CHAR_TARGET_TYPES
            ):
                c0.selector.scope = [Zone.BATTLE]
                _ensure_selector_state_filter(c0.selector, StateFilter.LONE)
                changed = True
                continue

        # Restore missing lone condition on "If/While blocking alone" on_block triggers.
        if (
            has_blocking_alone
            and getattr(ab, "trigger_event", None) == TriggerEvent.ON_BLOCK
            and not conds
            and getattr(ab, "trigger_subject", None) is None
        ):
            ab.conditions = [
                ConditionExpression(
                    condition_type=ConditionType.ZONE_CHECK,
                    selector=TargetSelector(
                        selection_mode=SelectionMode.AUTOMATIC_SELF,
                        zone_owner="controller",
                        scope=[Zone.BATTLE],
                        state_filters=[StateFilter.LONE],
                    ),
                    operator=">=",
                    value=1,
                )
            ]
            changed = True

    return changed


_WHOLE_HAND_LOOK_RE = re.compile(
    r"\blook\s+at\s+(?:(?:a|an|the|one|your|their|his|her|each|both|either|any)\s+)*"
    r"(?:(?:opponent'?s?|opponents'|defender'?s?|attacker'?s?|player'?s?|players')\s+)?hands?\b",
    re.IGNORECASE,
)


def sanitize_whole_hand_look_selection_mode(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Normalizes whole-hand ``look`` effects to ``automatic_all`` without ``count``.

    When card text instructs looking at an entire hand (e.g. ``look at opponent's hand``
    or ``look at a hand``) rather than a counted/random subset of cards, the target must
    use ``selection_mode='automatic_all'`` and omit ``count``.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any look effect target was normalized, False otherwise.
    """
    if not raw_text_for_side or not _WHOLE_HAND_LOOK_RE.search(raw_text_for_side):
        return False

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for eff in getattr(ab, "effects", []) or []:
            if eff.action != ActionVerb.LOOK:
                continue
            tgt = getattr(eff, "target", None)
            if tgt is None:
                continue
            if tgt.selection_mode == SelectionMode.RANDOM:
                continue
            scope = list(tgt.scope or [])
            if Zone.HAND not in scope:
                continue
            if tgt.target_type not in (None, "card"):
                continue
            if tgt.selection_mode != SelectionMode.AUTOMATIC_ALL or tgt.count is not None:
                tgt.selection_mode = SelectionMode.AUTOMATIC_ALL
                tgt.count = None
                changed = True
    return changed


_OPPONENT_LAND_OF_BONDAGE_OR_TERRITORY_RE = re.compile(
    r"\b(?:(?:an?\s+)?opponent['’]s|that\s+player['’]s)\s+(?:land\s+of\s+bondage|territory)\b",
    re.IGNORECASE,
)

_DISCARD_FROM_HAND_RE = re.compile(
    r"\bdiscard\s+(?:a|an|one|two|three|four|five|six|\d+|x)\s+cards?\s+from\s+(?:your\s+|their\s+|his\s+|her\s+)?hand\b",
    re.IGNORECASE,
)

_RANDOM_CLAUSE_RE = re.compile(r"\b(?:at\s+random|randomly)\b", re.IGNORECASE)


def sanitize_lost_soul_destinations(
    side_logic: Any,
    side_card_type: str,
    raw_text_for_side: str,
) -> bool:
    """Maps Lost Soul ``give``/``exchange`` destinations from ``territory`` to ``land_of_bondage``.

    Per Redemption rules, Lost Souls in play reside in a player's Land of Bondage.
    When a Lost Soul ability gives itself (or any effect gives/exchanges a Lost Soul)
    to an opponent's territory / Land of Bondage, ``destination`` must be
    ``land_of_bondage`` and ``destination_owner`` must be ``opponent`` for opponent-owned
    transfers.

    Args:
        side_logic: Validated CardSideLogic instance.
        side_card_type: Canonical card type string for the side (e.g. 'Lost Soul').
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any effect destination, destination_owner, or target_type was updated.
    """
    is_lost_soul_side = (side_card_type or "").strip().lower() == "lost soul"
    has_opp_dest_text = bool(
        raw_text_for_side and _OPPONENT_LAND_OF_BONDAGE_OR_TERRITORY_RE.search(raw_text_for_side)
    )
    changed = False

    for ab in getattr(side_logic, "abilities", []) or []:
        for eff in getattr(ab, "effects", []) or []:
            tgt = getattr(eff, "target", None)
            if tgt is None:
                continue

            is_lost_soul_target = tgt.target_type == "lost_soul" or (
                is_lost_soul_side
                and tgt.selection_mode == SelectionMode.AUTOMATIC_SELF
                and tgt.target_type in (None, "card")
            )
            if not is_lost_soul_target:
                continue

            if eff.action in (ActionVerb.GIVE, ActionVerb.PLACE) and eff.destination in (
                Zone.TERRITORY,
                Zone.LAND_OF_BONDAGE,
            ):
                if has_opp_dest_text:
                    if eff.destination != Zone.LAND_OF_BONDAGE:
                        eff.destination = Zone.LAND_OF_BONDAGE
                        changed = True
                    if getattr(eff, "destination_owner", None) != "opponent":
                        eff.destination_owner = "opponent"
                        changed = True
                    if is_lost_soul_side and tgt.selection_mode == SelectionMode.AUTOMATIC_SELF and tgt.target_type in (None, "card"):
                        tgt.target_type = "lost_soul"
                        changed = True

            elif eff.action == ActionVerb.EXCHANGE and eff.destination == Zone.TERRITORY:
                eff.destination = Zone.LAND_OF_BONDAGE
                changed = True
                if tgt.zone_owner == "opponent" and has_opp_dest_text and getattr(eff, "destination_owner", None) is None:
                    eff.destination_owner = "opponent"
                    changed = True

    return changed


def sanitize_hand_discard_selection_mode(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Remaps ``automatic_self`` to manual selection on non-random discards from hand.

    When card text instructs discarding card(s) from hand without ``at random``,
    the owning player chooses which card(s) to discard, so ``selection_mode`` must
    not remain ``automatic_self``.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any discard target selection_mode was updated.
    """
    if not raw_text_for_side or not _DISCARD_FROM_HAND_RE.search(raw_text_for_side):
        return False
    if _RANDOM_CLAUSE_RE.search(raw_text_for_side):
        return False

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for eff in getattr(ab, "effects", []) or []:
            if eff.action != ActionVerb.DISCARD:
                continue
            tgt = getattr(eff, "target", None)
            if tgt is None:
                continue
            if tgt.scope != [Zone.HAND]:
                continue
            if tgt.selection_mode == SelectionMode.AUTOMATIC_SELF:
                if tgt.zone_owner == "opponent":
                    tgt.selection_mode = SelectionMode.MANUAL_OPPONENT
                else:
                    tgt.selection_mode = SelectionMode.MANUAL_CONTROLLER
                changed = True
    return changed


_NEGATE_OR_INTERRUPT_AND_RESCUE_LS_RE = re.compile(
    r"\b(?:negate|interrupt)\s+and\s+rescue\s+(?:(?P<quant>an?|1|all|any)\s+)?lost\s+souls?\b",
    re.IGNORECASE,
)


def sanitize_negate_and_rescue_lost_soul(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Re-targets compound ``negate/interrupt and rescue Lost Soul`` onto the same Lost Soul.

    Legacy Stage 08 output defaulted step 1 (``negate``/``interrupt``) to an
    automatic battle-wide target (``zone_owner='both'``, ``scope=['battle']``)
    instead of targeting the same opponent Lost Soul that step 2 rescues.
    Explicit ``interrupt the battle and rescue ...`` phrases are left untouched.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any ability step was updated.
    """
    if not raw_text_for_side:
        return False
    match = _NEGATE_OR_INTERRUPT_AND_RESCUE_LS_RE.search(raw_text_for_side)
    if not match:
        return False
    is_all = (match.group("quant") or "").lower() == "all"

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        effects = getattr(ab, "effects", []) or []
        if len(effects) < 2:
            continue
        eff1, eff2 = effects[0], effects[1]
        if eff1.action not in (ActionVerb.NEGATE, ActionVerb.INTERRUPT):
            continue
        if eff2.action != ActionVerb.RESCUE:
            continue
        t1 = getattr(eff1, "target", None)
        t2 = getattr(eff2, "target", None)
        if t1 is None or t2 is None:
            continue
        if (
            t1.selection_mode == SelectionMode.AUTOMATIC_ALL
            and t1.scope == [Zone.BATTLE]
            and t1.target_type is None
            and t2.target_type == "lost_soul"
            and t2.zone_owner == "opponent"
            and Zone.LAND_OF_BONDAGE in (t2.scope or [])
        ):
            t1.selection_mode = SelectionMode.AUTOMATIC_ALL if is_all else SelectionMode.MANUAL_CONTROLLER
            t1.zone_owner = "opponent"
            t1.scope = [Zone.LAND_OF_BONDAGE]
            t1.target_type = "lost_soul"
            t1.alignment = "neutral"
            t1.count = None if is_all else DynamicValue.from_int(1)
            eff1.creates_context_scope = True

            t2.selection_mode = SelectionMode.CHAINED_TARGET
            t2.ref_step = eff1.step
            t2.zone_owner = "opponent"
            t2.scope = [Zone.LAND_OF_BONDAGE]
            t2.target_type = "lost_soul"
            t2.alignment = "neutral"
            t2.count = None
            eff2.destination = Zone.LAND_OF_REDEMPTION
            eff2.dependency = "if_previous_successful"
            changed = True
    return changed


_CONTROLLER_DEST_RE = re.compile(
    r"\b(?:to|into|in)\s+(?:your\s+(?:territory|land\s+of\s+bondage|play|control)|under\s+your\s+control)\b",
    re.IGNORECASE,
)
_INDEFINITE_LOB_RE = re.compile(r"\bin\s+(?:a|any|either)\s+land\s+of\s+bondage\b", re.IGNORECASE)
_SELF_ATTACH_TEXT_RE = re.compile(
    r"\b(?:on\s+this|attached\s+to\s+(?:this|self)|placed\s+on\s+this|equipped\s+to\s+this|"
    r"on\s+the\s+character\s+this|characters?\s+holding\s+this)\b",
    re.IGNORECASE,
)
_OPP_DECK_PLAY_TYPES = frozenset({"evil_character", "lost_soul", "hero", "character"})
_SELF_CARD_REMOVE_ACTIONS = frozenset({
    ActionVerb.BANISH,
    ActionVerb.DISCARD,
    ActionVerb.UNDERDECK,
    ActionVerb.TOPDECK,
    ActionVerb.RESERVE,
    ActionVerb.SHUFFLE,
    ActionVerb.PLACE,
})
_SELF_NON_CHAR_TYPE_MAP: Dict[str, str] = {
    "EE": "enhancement",
    "GE": "enhancement",
    "Artifact": "artifact",
    "Site": "site",
    "Fortress": "fortress",
    "Dominant": "dominant",
    "Lost Soul": "lost_soul",
}


def sanitize_opponent_deck_play_destination_owner(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Sets ``destination_owner='opponent'`` when playing a character or Lost Soul from opponent's deck.

    Per Redemption rules, characters and Lost Souls played directly from an
    opponent's deck enter play in the opponent's territory / Land of Bondage
    unless the card text explicitly transfers control to the controller.
    Enhancements played from an opponent's hand remain controller-played.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any effect's ``destination_owner`` was updated.
    """
    if raw_text_for_side and _CONTROLLER_DEST_RE.search(raw_text_for_side):
        return False

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for eff in getattr(ab, "effects", []) or []:
            if eff.action != ActionVerb.PLAY:
                continue
            if getattr(eff, "destination_owner", None) is not None:
                continue
            tgt = getattr(eff, "target", None)
            if tgt is None:
                continue
            if (
                tgt.zone_owner == "opponent"
                and Zone.DECK in (tgt.scope or [])
                and tgt.target_type in _OPP_DECK_PLAY_TYPES
            ):
                eff.destination_owner = "opponent"
                changed = True
    return changed


def sanitize_create_token_indefinite_owner(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Normalizes ``create a token`` owner to ``either`` for indefinite ``in a Land of Bondage`` phrasing.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any token creation target or destination owner was updated.
    """
    if not raw_text_for_side or not _INDEFINITE_LOB_RE.search(raw_text_for_side):
        return False

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for eff in getattr(ab, "effects", []) or []:
            if eff.action != ActionVerb.CREATE_TOKEN:
                continue
            tgt = getattr(eff, "target", None)
            if tgt is None or tgt.target_type != "lost_soul":
                continue
            if eff.destination == Zone.LAND_OF_BONDAGE:
                if tgt.zone_owner == "controller":
                    tgt.zone_owner = "either"
                    changed = True
                if getattr(eff, "destination_owner", None) is None:
                    eff.destination_owner = "either"
                    changed = True
    return changed


def sanitize_restrict_spurious_attached_to_self(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Removes spurious ``attached_to_self`` from ``restrict`` targets lacking self-attachment wording.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any ``restrict`` target had ``attached_to_self`` removed.
    """
    if raw_text_for_side and _SELF_ATTACH_TEXT_RE.search(raw_text_for_side):
        return False

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for eff in getattr(ab, "effects", []) or []:
            if eff.action != ActionVerb.RESTRICT:
                continue
            tgt = getattr(eff, "target", None)
            if tgt is None or not tgt.state_filters:
                continue
            if StateFilter.ATTACHED_TO_SELF in tgt.state_filters:
                tgt.state_filters = [
                    sf for sf in tgt.state_filters if sf != StateFilter.ATTACHED_TO_SELF
                ]
                changed = True
    return changed


def sanitize_self_card_target_type(
    side_logic: Any,
    side_card_type: str,
    card_name: str,
    raw_text_for_side: str,
) -> bool:
    """Fixes ``automatic_self`` ``target_type='character'`` on non-character self-removal steps.

    Enhancements can target ``this character`` (their user) for stat/protect effects,
    so this only rewrites ``target_type`` when the action moves/removes the card itself
    and raw text explicitly references ``this card``, ``this``, or the card's base name
    (without ``this character`` / ``this hero``).

    Args:
        side_logic: Validated CardSideLogic instance.
        side_card_type: Canonical card type string for the owning side.
        card_name: Printed card name for matching self-references by title.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any ``automatic_self`` target_type was corrected.
    """
    canon_tt = _SELF_NON_CHAR_TYPE_MAP.get((side_card_type or "").strip())
    if not canon_tt or not raw_text_for_side:
        return False

    raw_low = raw_text_for_side.lower()
    if re.search(r"\bthis\s+(?:character|hero|evil\s+character)\b", raw_low):
        return False
    base_name = re.sub(r"\s*[\(\[].*?[\)\]]", "", card_name or "").strip().lower()
    mentions_self_card = bool(
        re.search(r"\b(?:this\s+card|remove\s+this\s+from\s+(?:the\s+)?game)\b", raw_low)
        or (len(base_name) >= 3 and re.search(rf"\b(?:remove|banish|discard|underdeck|topdeck|reserve|shuffle)\s+{re.escape(base_name)}\b", raw_low))
    )
    if not mentions_self_card:
        return False

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for step in list(getattr(ab, "costs", []) or []) + list(getattr(ab, "effects", []) or []):
            if step.action not in _SELF_CARD_REMOVE_ACTIONS:
                continue
            tgt = getattr(step, "target", None)
            if tgt is None:
                continue
            if tgt.selection_mode == SelectionMode.AUTOMATIC_SELF and tgt.target_type == "character":
                tgt.target_type = canon_tt
                changed = True
    return changed


def sanitize_merge_redundant_multi_zone_steps(side_logic: Any) -> bool:
    """Merges consecutive identical effect steps that only differ by overlapping/split zone scopes.

    Prevents AI-emitted duplicates such as separate ``banish`` steps for
    ``['deck', 'discard_pile']``, ``['discard_pile']``, and ``['hand']`` with
    identical target filters and destinations. Skips merging if any later step
    references a candidate step via ``ref_step``.

    Args:
        side_logic: Validated CardSideLogic instance.

    Returns:
        True if any redundant effect steps were merged.
    """
    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        effs = list(getattr(ab, "effects", []) or [])
        if len(effs) < 2:
            continue

        referenced_steps = {
            getattr(s.target, "ref_step", None)
            for s in effs
            if getattr(s, "target", None) is not None and getattr(s.target, "ref_step", None) is not None
        }

        def _merge_key(eff: Any) -> Any:
            tgt = getattr(eff, "target", None)
            if tgt is None:
                return None
            if tgt.selection_mode != SelectionMode.AUTOMATIC_ALL:
                return None
            if tgt.count is not None or tgt.ref_step is not None or tgt.any_of:
                return None
            ex_dump = tgt.exclude.model_dump(exclude_none=True, mode="json") if tgt.exclude else None
            rel_dump = tuple(
                json_tuple(rf.model_dump(exclude_none=True, mode="json"))
                for rf in (tgt.relative_filters or [])
            )
            if not rel_dump:
                return None
            return (
                eff.action,
                eff.effect_type,
                eff.duration,
                eff.dependency,
                eff.destination,
                eff.destination_owner,
                eff.destination_position,
                eff.is_optional,
                eff.optional_by,
                tgt.selection_mode,
                tgt.zone_owner,
                tgt.target_type,
                tgt.alignment,
                tuple(tgt.identifiers or []),
                tuple(tgt.references or []),
                tuple(tgt.classes or []),
                tuple(tgt.brigades or []),
                rel_dump,
                json_tuple(ex_dump) if ex_dump is not None else None,
            )

        def json_tuple(obj: Any) -> Any:
            if isinstance(obj, dict):
                return tuple(sorted((k, json_tuple(v)) for k, v in obj.items()))
            if isinstance(obj, list):
                return tuple(json_tuple(v) for v in obj)
            return obj

        merged: List[Any] = []
        i = 0
        ab_changed = False
        while i < len(effs):
            cur = effs[i]
            key = _merge_key(cur)
            if key is None or cur.step in referenced_steps:
                merged.append(cur)
                i += 1
                continue
            j = i + 1
            combined_scope = list(cur.target.scope or [])
            while j < len(effs):
                nxt = effs[j]
                if nxt.step in referenced_steps or _merge_key(nxt) != key:
                    break
                for z in nxt.target.scope or []:
                    if z not in combined_scope:
                        combined_scope.append(z)
                ab_changed = True
                j += 1
            if j > i + 1:
                cur.target.scope = combined_scope
            merged.append(cur)
            i = j

        if ab_changed:
            max_cost = max((c.step for c in getattr(ab, "costs", []) or []), default=0)
            old_to_new: Dict[int, int] = {}
            for idx, eff in enumerate(merged, start=1):
                new_step = max_cost + idx
                old_to_new[eff.step] = new_step
                eff.step = new_step
            for eff in merged:
                if eff.target and eff.target.ref_step in old_to_new:
                    eff.target.ref_step = old_to_new[eff.target.ref_step]
            ab.effects = merged
            changed = True

    return changed


_OPPONENT_HAND_ADVANTAGE_TEXT_RE = re.compile(
    r"\b(?:your\s+|an\s+)?opponent\s+has\s+(?:hand\s+advantage|more\s+cards\s+in\s+hand\s+than\s+you)\b",
    re.IGNORECASE,
)
_CONTROLLER_HAND_ADVANTAGE_TEXT_RE = re.compile(
    r"\b(?:you\s+have\s+hand\s+advantage|your\s+hand\s+contains\s+more)\b",
    re.IGNORECASE,
)


def sanitize_opponent_hand_advantage_conditions(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Canonicalizes opponent hand-advantage conditions to ``opponent > 0``.

    Normalizes LLM-emitted ``hand_advantage`` checks when the card text states
    that the opponent has hand advantage (or more cards in hand than the
    controller) and does not also contain a controller hand-advantage clause.
    Fixes inverted ``zone_owner='controller'`` selectors, missing selectors,
    string ``value='opponent'`` placeholders, and ambiguous operators so
    evaluators compare ``opponent_hand_count - controller_hand_count > 0``.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any ``hand_advantage`` condition was modified, False otherwise.
    """
    if not raw_text_for_side:
        return False
    if not _OPPONENT_HAND_ADVANTAGE_TEXT_RE.search(raw_text_for_side):
        return False
    # Skip mixed texts where controller and opponent hand advantage both appear.
    if _CONTROLLER_HAND_ADVANTAGE_TEXT_RE.search(raw_text_for_side):
        return False

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for cond in getattr(ab, "conditions", []) or []:
            c_type = str(getattr(cond.condition_type, "value", cond.condition_type))
            if c_type != ConditionType.HAND_ADVANTAGE.value:
                continue

            sel = cond.selector
            # Leave non-hand selectors (e.g. misclassified board advantage) untouched.
            if sel is not None and sel.scope and any(z != Zone.HAND for z in sel.scope):
                continue

            already_canonical = (
                sel is not None
                and sel.zone_owner == "opponent"
                and list(sel.scope or []) == [Zone.HAND]
                and cond.operator == ">"
                and cond.value == 0
            )
            if already_canonical:
                continue

            if sel is None:
                cond.selector = TargetSelector(
                    selection_mode=SelectionMode.AUTOMATIC_ALL,
                    zone_owner="opponent",
                    scope=[Zone.HAND],
                    target_type="card",
                )
            else:
                sel.zone_owner = "opponent"
                sel.selection_mode = SelectionMode.AUTOMATIC_ALL
                if not sel.scope:
                    sel.scope = [Zone.HAND]
                if not sel.target_type:
                    sel.target_type = "card"

            cond.operator = ">"
            cond.value = 0
            changed = True

    return changed


_CONTEXT_SCOPE_CONSUMER_ACTIONS: FrozenSet[ActionVerb] = frozenset({
    ActionVerb.PLAY,
    ActionVerb.PLACE,
    ActionVerb.TAKE,
    ActionVerb.DISCARD,
    ActionVerb.BANISH,
    ActionVerb.UNDERDECK,
    ActionVerb.TOPDECK,
    ActionVerb.RESERVE,
    ActionVerb.ADD_TO_BATTLE,
    ActionVerb.BOUNCE,
    ActionVerb.GIVE,
    ActionVerb.EXCHANGE,
    ActionVerb.TOSS,
})

_NON_CONTROLLER_ZONE_OWNERS: FrozenSet[str] = frozenset({
    "either",
    "opponent",
    "both",
    "target_player",
})


def sanitize_context_scope_references(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Rewrites follow-up steps consuming a reveal/look context to ``context_scope``.

    Why: When a ``reveal`` or ``look`` step (in either ``costs`` or ``effects``)
    sets ``creates_context_scope=True`` on a private zone (e.g. ``['deck']``),
    subsequent card-moving or ``context_remainder`` steps repeating that exact
    private zone scope must reference ``['context_scope']`` instead of the whole
    zone, and must inherit non-controller ``zone_owner`` from the creator step
    so Pydantic's default ``'controller'`` never blocks opponent/either targets.

    Steps governed by ``'from each hand'`` clauses are left untouched so
    ``sanitize_each_hand_scope`` can split them into per-player hand picks.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any step scope or zone_owner was updated.
    """
    has_each_hand_clause = bool(
        raw_text_for_side and FROM_EACH_HAND_CLAUSE_RE.search(raw_text_for_side)
    )
    changed = False

    for ab in getattr(side_logic, "abilities", []) or []:
        active_scope: List[Zone] = []
        active_owner: str | None = None

        ordered_steps = list(getattr(ab, "costs", []) or []) + list(getattr(ab, "effects", []) or [])
        if _ability_uses_context_scope(ab):
            has_creator = any(getattr(s, "creates_context_scope", False) for s in ordered_steps)
            if not has_creator:
                for step in ordered_steps:
                    tgt = getattr(step, "target", None)
                    if (
                        tgt is not None
                        and step.action in (ActionVerb.REVEAL, ActionVerb.LOOK)
                        and tgt.scope
                        and set(tgt.scope).issubset(PRIVATE_ZONES)
                    ):
                        step.creates_context_scope = True
                        changed = True
                        break
            # Promote context-scope reveal/look creators from costs to effects[0]
            # per Stage 10 colon context-scope invariant.
            costs_list = list(getattr(ab, "costs", []) or [])
            effects_list = list(getattr(ab, "effects", []) or [])
            promoted = [
                c for c in costs_list
                if getattr(c, "creates_context_scope", False)
                and c.action in (ActionVerb.REVEAL, ActionVerb.LOOK)
            ]
            if promoted:
                ab.costs = [c for c in costs_list if c not in promoted]
                ab.effects = promoted + effects_list
                ordered_steps = list(ab.costs) + list(ab.effects)
                changed = True
        for step in ordered_steps:
            tgt = getattr(step, "target", None)
            if tgt is None:
                continue

            if getattr(step, "creates_context_scope", False):
                if (
                    step.action in (ActionVerb.REVEAL, ActionVerb.LOOK)
                    and tgt.scope
                    and set(tgt.scope).issubset(PRIVATE_ZONES)
                ):
                    active_scope = list(tgt.scope)
                    active_owner = getattr(tgt, "zone_owner", None)
                continue

            if not active_scope:
                continue

            if tgt.selection_mode in (SelectionMode.CHAINED_TARGET, SelectionMode.AUTOMATIC_SELF):
                continue

            # Preserve 'from each hand' clauses for sanitize_each_hand_scope.
            if has_each_hand_clause and set(active_scope) == {Zone.HAND}:
                continue

            is_consumer = (
                step.action in _CONTEXT_SCOPE_CONSUMER_ACTIONS
                or tgt.selection_mode == SelectionMode.CONTEXT_REMAINDER
            )
            if not is_consumer:
                continue

            if tgt.scope and set(tgt.scope) == set(active_scope):
                tgt.scope = [Zone.CONTEXT_SCOPE]
                changed = True

            if (
                tgt.scope == [Zone.CONTEXT_SCOPE]
                and active_owner in _NON_CONTROLLER_ZONE_OWNERS
                and tgt.zone_owner == "controller"
            ):
                tgt.zone_owner = active_owner
                changed = True

    return changed


_DECK_TOP_BOTTOM_ACTION_RE = re.compile(
    r"\b(?P<verb>discard|reserve|banish|underdeck)\s+"
    r"(?:the\s+)?(?P<pos>top|bottom)\s+"
    r"(?:(?:\d+|x|one|two|three|four|five|six|seven|eight|nine|ten|a|an)\s+)?"
    r"cards?\s+of\s+(?:(?:a|an|any|either|your|opponent'?s|their|each)\s+)*"
    r"(?:player'?s\s+)?(?:deck|draw\s+pile)\b",
    re.IGNORECASE,
)

_DECK_POS_VERB_MAP: Dict[str, ActionVerb] = {
    "discard": ActionVerb.DISCARD,
    "reserve": ActionVerb.RESERVE,
    "banish": ActionVerb.BANISH,
    "underdeck": ActionVerb.UNDERDECK,
}


def sanitize_deck_top_bottom_selection_mode(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Normalizes 'discard/reserve/banish the top/bottom N cards of a deck' to automatic_next/last.

    Prevents deck-mill steps from using ``manual_controller`` (which would allow
    searching the deck instead of taking cards blindly from the top or bottom).

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any step's selection_mode was updated.
    """
    if not raw_text_for_side:
        return False

    verb_positions: Dict[ActionVerb, set[str]] = {}
    for m in _DECK_TOP_BOTTOM_ACTION_RE.finditer(raw_text_for_side):
        act = _DECK_POS_VERB_MAP.get(m.group("verb").lower())
        pos = m.group("pos").lower()
        if act is not None:
            verb_positions.setdefault(act, set()).add(pos)

    if not verb_positions:
        return False

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        ab_id_low = str(getattr(ab, "ability_id", "") or "").lower()
        for step in list(getattr(ab, "costs", []) or []) + list(getattr(ab, "effects", []) or []):
            positions = verb_positions.get(step.action)
            if not positions:
                continue
            tgt = getattr(step, "target", None)
            if tgt is None:
                continue
            if tgt.scope != [Zone.DECK] or tgt.selection_mode != SelectionMode.MANUAL_CONTROLLER:
                continue
            if positions == {"top"} or ("top" in positions and "bottom" not in ab_id_low):
                tgt.selection_mode = SelectionMode.AUTOMATIC_NEXT
                changed = True
            elif positions == {"bottom"} or ("bottom" in positions and "bottom" in ab_id_low):
                tgt.selection_mode = SelectionMode.AUTOMATIC_LAST
                changed = True
    return changed


_IF_USED_BY_CLAUSE_RE = re.compile(r"\bif\s+used\s+by\b(?P<rest>[^.;]*)", re.IGNORECASE)
_USED_BY_BATTLE_ONLY_RE = re.compile(
    r"\b(?:in\s+(?:a\s+)?battle|during\s+battle|blocking|rescuer|fighting)\b",
    re.IGNORECASE,
)


def sanitize_territory_enhancement_used_by_scope(
    side_logic: Any,
    side_card_type: str,
    raw_text_for_side: str,
) -> bool:
    """Expands 'If used by ...' condition scope to ['battle', 'territory'] on Territory-class Enhancements.

    Per REG, Territory-class Enhancements may be played on a matching character
    in Territory during Preparation/Discard phase as well as in Battle. Restricting
    an unqualified ``If used by ...`` condition to ``['battle']`` prevents the
    enhancement's ability from activating when played in Territory.

    Args:
        side_logic: Validated CardSideLogic instance.
        side_card_type: Card type string for this side (e.g. 'GE', 'EE').
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any condition selector scope was expanded to ``['battle', 'territory']``.
    """
    if not raw_text_for_side:
        return False
    classes_low = {str(c).strip().lower() for c in (getattr(side_logic, "classes", None) or [])}
    if "territory" not in classes_low:
        return False
    if side_card_type and side_card_type not in ("GE", "EE", "DAE", "Enhancement"):
        return False

    used_by_matches = list(_IF_USED_BY_CLAUSE_RE.finditer(raw_text_for_side))
    if not used_by_matches:
        return False
    if all(_USED_BY_BATTLE_ONLY_RE.search(m.group("rest")) for m in used_by_matches):
        return False

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        ab_id_low = str(getattr(ab, "ability_id", "") or "").lower()
        if any(tok in ab_id_low for tok in ("in_battle", "played_in_battle", "during_battle", "blocking")):
            continue
        for cond in getattr(ab, "conditions", []) or []:
            if getattr(cond, "condition_type", None) != ConditionType.ZONE_CHECK:
                continue
            sel = getattr(cond, "selector", None)
            if sel is None or sel.scope != [Zone.BATTLE]:
                continue
            tt = str(getattr(sel, "target_type", "") or "").lower()
            if tt not in ("hero", "evil_character", "character", ""):
                continue
            sel.scope = [Zone.BATTLE, Zone.TERRITORY]
            changed = True
    return changed


_ABBREV_SAFE_SENTENCE_SPLIT_RE = re.compile(
    r"(?<!\b[A-Z]\.[A-Z])(?<!\b[A-Z])\.\s+|[!;]\s*"
)
_UNQUALIFIED_IN_TERRITORY_RE = re.compile(r"\bin\s+territory\b", re.IGNORECASE)
_QUALIFIED_TERRITORY_RE = re.compile(
    r"\b(?:in\s+(?:a|an|any|either|each|all|both|opponent'?s|opponents'|their|his|her|that\s+player'?s)\s+territory"
    r"|territories)\b",
    re.IGNORECASE,
)
_UNQUALIFIED_IN_LOB_RE = re.compile(r"\bin\s+land\s+of\s+bondage\b", re.IGNORECASE)
_QUALIFIED_LOB_RE = re.compile(
    r"\b(?:in\s+(?:a|an|any|either|each|all|both|opponent'?s|opponents'|their|his|her|that\s+player'?s)\s+land\s+of\s+bondage"
    r"|lands\s+of\s+bondage)\b",
    re.IGNORECASE,
)
_MULTI_PLAYER_OWN_ZONE_RE = re.compile(
    r"\b(?:each\s+player(?:'s)?|both\s+players?|all\s+players?|any\s+player|everyone|owner'?s)\b",
    re.IGNORECASE,
)
_UNQUALIFIED_OWN_ZONE_EXCLUDED_ACTIONS: FrozenSet[ActionVerb] = frozenset({
    ActionVerb.PLACE,
    ActionVerb.BAND,
    ActionVerb.SIDE_BATTLE,
})


def _sentence_mentions_step_action(sentence: str, action: ActionVerb) -> bool:
    """Returns True when ``sentence`` contains the verb phrase for ``action``.

    Args:
        sentence: Single sentence extracted from raw ability text.
        action: Canonical ActionVerb of the cost or effect step.

    Returns:
        True if the verb (or its common wording) appears in ``sentence``.
    """
    action_val = action.value if isinstance(action, ActionVerb) else str(action)
    if action == ActionVerb.DISCARD:
        return bool(re.search(r"\bdiscard(?!\s+pile)\b", sentence, re.IGNORECASE))
    if action == ActionVerb.BOUNCE:
        return bool(re.search(r"\b(?:bounce|return)\b", sentence, re.IGNORECASE))
    pat = re.sub(r"[-_]+", r"[\\s-]+", re.escape(action_val))
    return bool(re.search(rf"\b{pat}\b", sentence, re.IGNORECASE))


def sanitize_unqualified_own_zone_owner(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Normalizes unqualified ``in territory`` / ``in Land of Bondage`` owners to ``controller``.

    Per Redemption rules, unqualified singular ``in territory`` or ``in Land of Bondage``
    (without ``a``/``any``/``either``/``all`` or plural ``territories``/``Lands of Bondage``,
    and outside multi-player mandates such as ``each player must ...``) refers exclusively
    to the controller's own zone rather than ``both`` or ``either``.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any cost or effect target ``zone_owner`` was narrowed to ``controller``.
    """
    if not raw_text_for_side:
        return False
    low = raw_text_for_side.lower()
    if "territory" not in low and "land of bondage" not in low:
        return False

    sentences = [s.strip() for s in _ABBREV_SAFE_SENTENCE_SPLIT_RE.split(raw_text_for_side) if s.strip()]
    if not sentences:
        return False

    unqual_terr_sentences = [
        s for s in sentences
        if _UNQUALIFIED_IN_TERRITORY_RE.search(s)
        and not _QUALIFIED_TERRITORY_RE.search(s)
        and not _MULTI_PLAYER_OWN_ZONE_RE.search(s)
    ]
    unqual_lob_sentences = [
        s for s in sentences
        if _UNQUALIFIED_IN_LOB_RE.search(s)
        and not _QUALIFIED_LOB_RE.search(s)
        and not _MULTI_PLAYER_OWN_ZONE_RE.search(s)
    ]
    if not unqual_terr_sentences and not unqual_lob_sentences:
        return False

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for step in list(getattr(ab, "costs", []) or []) + list(getattr(ab, "effects", []) or []):
            if step.action in _UNQUALIFIED_OWN_ZONE_EXCLUDED_ACTIONS:
                continue
            tgt = getattr(step, "target", None)
            if tgt is None or tgt.zone_owner not in ("both", "either"):
                continue
            if tgt.selection_mode in (
                SelectionMode.AUTOMATIC_SELF,
                SelectionMode.CHAINED_TARGET,
                SelectionMode.CONTEXT_REMAINDER,
            ):
                continue
            scope = list(tgt.scope or [])
            if (
                unqual_terr_sentences
                and scope == [Zone.TERRITORY]
                and any(_sentence_mentions_step_action(s, step.action) for s in unqual_terr_sentences)
            ):
                tgt.zone_owner = "controller"
                changed = True
            elif (
                unqual_lob_sentences
                and Zone.LAND_OF_BONDAGE in scope
                and set(scope).issubset({Zone.LAND_OF_BONDAGE, Zone.SET_ASIDE})
                and any(_sentence_mentions_step_action(s, step.action) for s in unqual_lob_sentences)
            ):
                tgt.zone_owner = "controller"
                changed = True

    return changed


_BAND_CLAUSE_RE = re.compile(
    r"\b(?:band(?:\s+(?:to|with))?|join\s+the\s+battle)\b(?P<rest>[^.;]*)",
    re.IGNORECASE,
)
_BAND_CLAUSE_OR_SPLIT_RE = re.compile(
    r",\s*or\s+(?:you\s+may|opponent|if|take|draw|search|discard|reveal|play|resurrect)\b",
    re.IGNORECASE,
)
_BAND_CROSS_PLAYER_QUALIFIER_RE = re.compile(
    r"\b(?:any(?!\s+number\s+of)\b|either\b|opponent'?s?\b|opponents'\b|"
    r"another\s+player'?s?\b|a\s+territory\b|territories\b|each\s+territory\b|"
    r"both\s+territories\b|all\s+(?:players?|territories)\b|in\s+play\b)",
    re.IGNORECASE,
)


def sanitize_unqualified_band_zone_owner(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Normalizes unqualified ``band`` target ``zone_owner='both'`` to ``'controller'``.

    Why: Standard banding clauses without an explicit cross-player or broad qualifier
    such as ``any`` (excluding quantity ``any number of``), ``either``, or ``opponent``
    (e.g. ``Hero may band to up to 5 Gospel Heroes.``) target the controller's own
    hand/territory rather than both players' zones.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any ``band`` step target ``zone_owner`` was narrowed to ``controller``.
    """
    if not raw_text_for_side:
        return False

    band_clauses: List[str] = []
    for m in _BAND_CLAUSE_RE.finditer(raw_text_for_side):
        rest = _BAND_CLAUSE_OR_SPLIT_RE.split(m.group("rest") or "", maxsplit=1)[0]
        band_clauses.append(rest)
    if not band_clauses:
        return False

    if any(_BAND_CROSS_PLAYER_QUALIFIER_RE.search(clause) for clause in band_clauses):
        return False

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for step in list(getattr(ab, "costs", []) or []) + list(getattr(ab, "effects", []) or []):
            if step.action != ActionVerb.BAND:
                continue
            tgt = getattr(step, "target", None)
            if tgt is None or tgt.zone_owner != "both":
                continue
            if tgt.selection_mode in (
                SelectionMode.AUTOMATIC_SELF,
                SelectionMode.CHAINED_TARGET,
                SelectionMode.CONTEXT_REMAINDER,
            ):
                continue
            tgt.zone_owner = "controller"
            changed = True

    return changed

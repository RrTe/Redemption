"""Centralized REG v11.1.0 zone, scope, and ownership verification rules.

Extracted from Stage 10 logic verification so zone/scope invariants live in a
single authoritative module without changing verification behavior.
"""

from __future__ import annotations

import re
from typing import Any, Dict, FrozenSet, List

from models.enums import ActionVerb, SelectionMode, Zone
from utils.reg_targeting import (
    COMPOUND_INDEFINITE_PRIVATE_ZONE_RE,
    INDEFINITE_PRIVATE_ZONE_RE,
    PLAYING_SURFACE_DEFAULT_ACTIONS,
    PRIVATE_ZONES,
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

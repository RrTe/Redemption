"""Centralized REG trigger-source and causal trigger normalization rules.

Provides deterministic, card-agnostic builders and Stage 10 sanitizers for
triggered abilities whose trigger depends on a causal source (e.g. drawing
cards because of an opponent's or player's special ability).
"""

from __future__ import annotations

import re
from typing import Any, Optional

from models.enums import ActivationMode, SelectionMode, TriggerEvent, Zone
from models.logic.target_selector import TargetSelector, TargetSelectorBranch

CAUSAL_DRAW_CLAUSE_RE = re.compile(
    r"(?:if|when|whenever|each\s+time|all\s+cards\s+that)\s+"
    r"(an?\s+opponent|opponent|a\s+player)\s+"
    r"(would\s+)?draws?(?:\s+(?:a\s+card|cards))?\s+"
    r"because\s+of\s+([^.,;]+)",
    re.IGNORECASE,
)

CAUSAL_DRAW_PREFIX_RE = re.compile(
    r"^(?:if|when|whenever|each\s+time)\s+"
    r"(an?\s+opponent|opponent|a\s+player)\s+"
    r"(would\s+)?draws?(?:\s+(?:a\s+card|cards))?\s+"
    r"because\s+of\s+([^,]+),\s*(.+)$",
    re.IGNORECASE,
)

_EXCEPT_TITLE_RE = re.compile(r"\(\s*except\s+([^)]+)\)", re.IGNORECASE)
_OPPONENT_CAUSE_OWNER_RE = re.compile(
    r"\b(?:their|his|her|opponent'?s|they\s+control|he\s+controls|"
    r"she\s+controls|used\s+by\s+(?:that\s+)?opponent)\b",
    re.IGNORECASE,
)
_CONTROLLER_CAUSE_OWNER_RE = re.compile(
    r"\b(?:your|you\s+control)\b",
    re.IGNORECASE,
)
_CHAR_OR_ENH_RE = re.compile(
    r"\bon\s+a\s+character\s+or\s+enhancement\b",
    re.IGNORECASE,
)


def build_causal_draw_trigger_source(
    subject_text: str,
    cause_text: str,
) -> TargetSelector:
    """Builds a canonical TargetSelector for a causal draw trigger source.

    Args:
        subject_text: Matched drawing player phrase (e.g. 'an opponent', 'a player').
        cause_text: Matched causal phrase after 'because of' (e.g. 'their special ability').

    Returns:
        TargetSelector with ``targets_abilities=True`` and ownership/exclusions.
    """
    is_opponent_subject = "opponent" in (subject_text or "").lower()
    cleaned_cause = (cause_text or "").strip()

    exclude_sel: Optional[TargetSelector] = None
    except_m = _EXCEPT_TITLE_RE.search(cleaned_cause)
    if except_m:
        excluded_title = except_m.group(1).strip()
        cleaned_cause = _EXCEPT_TITLE_RE.sub("", cleaned_cause).strip()
        if excluded_title:
            exclude_sel = TargetSelector(
                selection_mode=SelectionMode.AUTOMATIC_ALL,
                zone_owner="both",
                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                target_type="card",
                card_titles=[excluded_title],
            )

    cause_low = cleaned_cause.lower()
    used_by: Optional[str] = None
    if is_opponent_subject and _OPPONENT_CAUSE_OWNER_RE.search(cause_low):
        zone_owner = "opponent"
        used_by = "opponent"
    elif _CONTROLLER_CAUSE_OWNER_RE.search(cause_low):
        zone_owner = "controller"
        used_by = "controller"
    else:
        zone_owner = "both"

    any_of: list[TargetSelectorBranch] = []
    if _CHAR_OR_ENH_RE.search(cause_low):
        any_of = [
            TargetSelectorBranch(target_type="character"),
            TargetSelectorBranch(target_type="enhancement"),
        ]

    return TargetSelector(
        selection_mode=SelectionMode.AUTOMATIC_ALL,
        zone_owner=zone_owner,  # type: ignore[arg-type]
        scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
        target_type="card",
        targets_abilities=True,
        used_by=used_by,  # type: ignore[arg-type]
        exclude=exclude_sel,
        any_of=any_of,
    )


def _ability_has_draw_trigger(ability: Any) -> bool:
    """Returns True when the ability is triggered by ON_DRAW or WOULD_DRAW."""
    if getattr(ability, "activation_mode", None) != ActivationMode.TRIGGERED:
        return False
    trig = getattr(ability, "trigger_event", None)
    events = trig if isinstance(trig, list) else [trig]
    return any(ev in (TriggerEvent.ON_DRAW, TriggerEvent.WOULD_DRAW) for ev in events)


def sanitize_causal_draw_trigger_source(
    side_logic: Any,
    raw_text_for_side: str,
) -> None:
    """Populates missing ``trigger_source`` on causal draw-triggered abilities.

    When raw card text specifies a causal ability draw trigger (e.g. "If an
    opponent draws because of their special ability"), ensures the matching
    ``on_draw`` / ``would_draw`` ability carries ``trigger_source`` instead of
    firing on arbitrary draws.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        None. Mutates matching abilities in place.
    """
    if not raw_text_for_side:
        return
    m = CAUSAL_DRAW_CLAUSE_RE.search(raw_text_for_side)
    if not m:
        return

    subject_text, _would_tok, cause_text = m.groups()
    for ability in getattr(side_logic, "abilities", []) or []:
        if not _ability_has_draw_trigger(ability):
            continue
        if getattr(ability, "trigger_source", None) is not None:
            continue
        ability.trigger_source = build_causal_draw_trigger_source(subject_text, cause_text)


OPPONENT_USES_ABILITY_RE = re.compile(
    r"\b(?:if|when|whenever)\s+(?:an?\s+)?opponent\s+uses\s+(?:a|an)\s+"
    r"(?:(?P<align>good|evil|neutral)(?:\s+(?:or|and)\s+(?P<align2>good|evil|neutral))?\s+)?"
    r"(?P<verb1>draw|search|discard|take|band|reveal|shuffle)"
    r"(?:\s+(?:or|and)\s+(?P<verb2>draw|search|discard|take|band|reveal|shuffle))?"
    r"\s+abilit(?:y|ies)\b",
    re.IGNORECASE,
)

_VERB_TO_TRIGGERS: dict[str, tuple[TriggerEvent, ...]] = {
    "draw": (TriggerEvent.ON_DRAW, TriggerEvent.WOULD_DRAW),
    "search": (TriggerEvent.ON_SEARCH, TriggerEvent.WOULD_SEARCH),
    "discard": (TriggerEvent.ON_DISCARD, TriggerEvent.WOULD_BE_DISCARDED),
    "shuffle": (TriggerEvent.ON_SHUFFLE,),
}


def sanitize_opponent_uses_ability_trigger_subject(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Populates ``trigger_subject`` on opponent-ability-triggered clauses.

    For texts like "If an opponent uses a good or evil draw ability, you may
    draw 1", constrains ``trigger_subject`` to opponent-owned abilities with
    ``targets_abilities=True`` and matching ``ability_target_actions`` so the
    ability never fires on self-draws or rule draws.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any ability was updated, False otherwise.
    """
    if not raw_text_for_side:
        return False
    m = OPPONENT_USES_ABILITY_RE.search(raw_text_for_side)
    if not m:
        return False

    verbs = [v.lower() for v in (m.group("verb1"), m.group("verb2")) if v]
    expected_triggers: set[TriggerEvent] = set()
    for verb in verbs:
        expected_triggers.update(_VERB_TO_TRIGGERS.get(verb, ()))
    if not expected_triggers:
        return False

    a1 = (m.group("align") or "").lower()
    a2 = (m.group("align2") or "").lower()
    single_alignment = a1 if (a1 and not a2) else None

    changed = False
    for ability in getattr(side_logic, "abilities", []) or []:
        if getattr(ability, "activation_mode", None) != ActivationMode.TRIGGERED:
            continue
        trig = getattr(ability, "trigger_event", None)
        events = trig if isinstance(trig, list) else [trig]
        if not any(ev in expected_triggers for ev in events):
            continue
        if getattr(ability, "trigger_subject", None) is not None:
            continue
        ability.trigger_subject = TargetSelector(
            selection_mode=SelectionMode.AUTOMATIC_ALL,
            zone_owner="opponent",
            scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
            target_type="card",
            alignment=single_alignment,  # type: ignore[arg-type]
            targets_abilities=True,
            ability_target_actions=verbs,
            used_by="opponent",
        )
        changed = True
    return changed


_ON_RESCUED_RESCUER_RE = re.compile(
    r"^\s*(?:if|when)\s+(?:this\s+lost\s+soul\s+is\s+)?rescued\s*,",
    re.IGNORECASE,
)
_ON_RESCUED_MAY_DRAW_RE = re.compile(
    r"\b(?:if|when)\s+(?:this\s+lost\s+soul\s+is\s+)?rescued\s*,\s*you\s+may\s+draw\b",
    re.IGNORECASE,
)
_RESCUER_BENEFIT_ACTIONS = frozenset({"draw", "take", "search", "play"})


def sanitize_on_rescued_lost_soul_owner(
    side_logic: Any,
    side_card_type: str,
    raw_text_for_side: str,
) -> bool:
    """Ensures ``on_rescued`` Lost Soul draw abilities use ``zone_owner='controller'``.

    When a Lost Soul says "If rescued, you may draw X", the rules engine executes
    the ability from the rescuing player's perspective, so the draw target must
    belong to ``zone_owner='controller'`` (not ``'opponent'``) and optional
    "you may draw" clauses must carry ``is_optional=True``.

    Args:
        side_logic: Validated CardSideLogic instance.
        side_card_type: CardType string for the side (e.g. 'Lost Soul').
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any ability optionality or effect target zone_owner was updated.
    """
    if (side_card_type or "").strip().lower() != "lost soul":
        return False
    if not raw_text_for_side:
        return False
    if not _ON_RESCUED_RESCUER_RE.search(raw_text_for_side):
        return False

    is_may_draw = bool(_ON_RESCUED_MAY_DRAW_RE.search(raw_text_for_side))
    changed = False
    for ability in getattr(side_logic, "abilities", []) or []:
        trig = getattr(ability, "trigger_event", None)
        events = trig if isinstance(trig, list) else [trig]
        if TriggerEvent.ON_RESCUED not in events:
            continue
        has_draw = False
        for eff in getattr(ability, "effects", []) or []:
            action_val = str(getattr(eff.action, "value", eff.action)).lower()
            if action_val not in _RESCUER_BENEFIT_ACTIONS:
                continue
            if action_val == "draw":
                has_draw = True
            tgt = getattr(eff, "target", None)
            if tgt is None:
                continue
            if tgt.zone_owner == "opponent":
                tgt.zone_owner = "controller"
                changed = True
        if is_may_draw and has_draw and not getattr(ability, "is_optional", False):
            ability.is_optional = True
            changed = True
    return changed


_ANY_DRAW_WORD_RE = re.compile(r"\b(?:draws?|drawn|drawing)\b", re.IGNORECASE)
_DRAW_TRIGGER_EVENTS = frozenset({
    TriggerEvent.ON_DRAW,
    TriggerEvent.WOULD_DRAW,
    TriggerEvent.ON_DRAWN,
})


def sanitize_spurious_draw_trigger(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Clears hallucinated draw triggers when raw text contains no draw keyword.

    Why: Models occasionally map verbs such as 'withdraw' (or self-return clauses
    modeled with action='withdraw') to ``trigger_event='on_draw'`` even when the
    card text never mentions drawing a card. Converting state-gated clauses to
    ``static`` (or ``immediate`` without conditions) prevents spurious triggers
    on unrelated player draws.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if at least one ability trigger was cleared and normalized.
    """
    if not raw_text_for_side or _ANY_DRAW_WORD_RE.search(raw_text_for_side):
        return False

    changed = False
    for ability in getattr(side_logic, "abilities", []) or []:
        if getattr(ability, "activation_mode", None) != ActivationMode.TRIGGERED:
            continue
        trig = getattr(ability, "trigger_event", None)
        events = trig if isinstance(trig, list) else ([trig] if trig is not None else [])
        if not events or not all(ev in _DRAW_TRIGGER_EVENTS for ev in events):
            continue
        ability.trigger_event = None
        ability.trigger_subject = None
        ability.trigger_source = None
        has_conditions = bool(getattr(ability, "conditions", None))
        ability.activation_mode = ActivationMode.STATIC if has_conditions else ActivationMode.IMMEDIATE
        changed = True
    return changed

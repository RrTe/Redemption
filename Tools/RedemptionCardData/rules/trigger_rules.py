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

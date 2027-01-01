"""Generic parser and Stage-10 sanitizer for 'instead' replacement modifiers.

Converts legacy string-only `ReplacementParams` (`trigger_event`,
`replace_with_action`) into structured, machine-readable replacement
specifications (`condition`, `replacement_action`, `replacement_target`,
`actor`, `is_optional`, `intercepted_actions`, `intercepted_target`,
`intercepted_by`, `pattern_kind`, `duration`) using pure English grammatical
patterns and existing TargetSelector decomposition.
"""

from __future__ import annotations

import re
from typing import List, Optional, Sequence, Tuple

from models.enums.action_verb import ActionVerb
from models.enums.activation_mode import ActivationMode
from models.enums.duration import Duration
from models.enums.modifier_type import ModifierType
from models.enums.selection_mode import SelectionMode
from models.enums.state_filter import StateFilter
from models.enums.trigger_event import TriggerEvent
from models.enums.zone import Zone
from models.logic.ability import Ability
from models.logic.action_effect import ActionEffect
from models.logic.card_logic import CardSideLogic
from models.logic.dynamic_value import DynamicValue
from models.logic.modifier import (
    Modifier,
    ReplacementActor,
    ReplacementCondition,
    ReplacementParams,
    ReplacementTarget,
    ReplacementZoneOwner,
)
from models.logic.relative_filter import RelativeFilter
from models.logic.target_selector import TargetSelector

try:
    from scripts.utils.target_parser import build_target_selector
except ImportError:
    from utils.target_parser import build_target_selector

_WORD_COUNTS = {
    "a": 1,
    "an": 1,
    "one": 1,
    "two": 2,
    "three": 3,
    "four": 4,
    "five": 5,
    "six": 6,
    "seven": 7,
    "eight": 8,
    "nine": 9,
    "ten": 10,
}

_ACTION_SPECS: List[Tuple[re.Pattern[str], ActionVerb, Optional[Zone], Optional[str]]] = [
    (re.compile(r"\bremove\s+(?P<obj>.+?)\s+from\s+(?:the\s+)?game\b", re.I), ActionVerb.BANISH, Zone.BANISH_PILE, "as_is"),
    (re.compile(r"\bremove\s+from\s+(?:the\s+)?game\s+(?P<obj>.+)", re.I), ActionVerb.BANISH, Zone.BANISH_PILE, "as_is"),
    (re.compile(r"\bplace\s+(?P<obj>.+?)\s+(?:beneath|under)\s+(?:(?:its|their|his|her|your|owner's|a|the)\s+)?(?:draw\s+pile|deck)\b", re.I), ActionVerb.UNDERDECK, Zone.DECK, "bottom"),
    (re.compile(r"\bplace\s+(?P<obj>.+?)\s+on\s+top\s+of\s+(?:(?:its|their|his|her|your|owner's|a|the)\s+)?(?:draw\s+pile|deck)\b", re.I), ActionVerb.TOPDECK, Zone.DECK, "top"),
    (re.compile(r"\breturn\s+(?P<obj>.+?)\s+to\s+(?:(?:its|their|his|her|your|owner's|a|the)\s+)?hand\b", re.I), ActionVerb.BOUNCE, Zone.HAND, "as_is"),
    (re.compile(r"\breturn\s+(?P<obj>.+?)\s+to\s+(?:(?:its|their|his|her|your|owner's|opponent's|a|the)\s+)?territory\b", re.I), ActionVerb.WITHDRAW, Zone.TERRITORY, "as_is"),
    (re.compile(r"\breturn\s+to\s+(?:(?:its|their|his|her|your|owner's|opponent's|a|the)\s+)?territory\b", re.I), ActionVerb.WITHDRAW, Zone.TERRITORY, "as_is"),
    (re.compile(r"\bset\s+aside\s+(?P<obj>.+?)(?:\s+for\s+\d+\s+turns?)?\b", re.I), ActionVerb.SET_ASIDE, Zone.SET_ASIDE, "as_is"),
    (re.compile(r"\bset\s+(?P<obj>.+?)\s+aside(?:\s+for\s+\d+\s+turns?)?\b", re.I), ActionVerb.SET_ASIDE, Zone.SET_ASIDE, "as_is"),
    (re.compile(r"\bput\s+(?P<obj>.+?)\s+in\s+(?:(?:your|his|her|their|opponent's|owner's)\s+)?(?:play|territory)\b", re.I), ActionVerb.PLACE, Zone.IN_PLAY, "as_is"),
    (re.compile(r"\bplace\s+(?P<obj>.+?)\s+here\b", re.I), ActionVerb.PLACE, Zone.SET_ASIDE, "as_is"),
    (re.compile(r"\bplace\s+(?P<obj>.+?)\s+in\s+(?:opponent's\s+)?land\s+of\s+bondage\b", re.I), ActionVerb.CAPTURE, Zone.LAND_OF_BONDAGE, "as_is"),
    (re.compile(r"\bplace\s+(?P<obj>.+?)\s+in\s+(?:(?:holder's|your|his|her|their|opponent's|owner's|this)\s+)?(?P<dest>territory|site|fortress|play|[a-z']+)", re.I), ActionVerb.PLACE, Zone.SET_ASIDE, "as_is"),
    (re.compile(r"\bplaced\s+(?:instead\s+)?in\s+(?:(?:holder's|your|his|her|their|opponent's|owner's|this)\s+)?(?P<dest>territory|site|fortress|play|[a-z']+)", re.I), ActionVerb.PLACE, Zone.SET_ASIDE, "as_is"),
    (re.compile(r"\bhold\s+(?P<obj>.+?)\s+here\b", re.I), ActionVerb.HOLD, Zone.SET_ASIDE, "as_is"),
    (re.compile(r"\beach\s+player\s+draws?\s+(?P<obj>\d+|one|a|x)\b", re.I), ActionVerb.DRAW, Zone.HAND, "as_is"),
    (re.compile(r"\bdraw\s+(?:1|one)\s+less\b", re.I), ActionVerb.DRAW, Zone.HAND, "as_is"),
    (re.compile(r"\bunderdeck\s+(?P<obj>.+)", re.I), ActionVerb.UNDERDECK, Zone.DECK, "bottom"),
    (re.compile(r"\btopdeck\s+(?P<obj>.+)", re.I), ActionVerb.TOPDECK, Zone.DECK, "top"),
    (re.compile(r"\bdiscard\s+(?P<obj>.+)", re.I), ActionVerb.DISCARD, Zone.DISCARD_PILE, "as_is"),
    (re.compile(r"\bbanish\s+(?P<obj>.+)", re.I), ActionVerb.BANISH, Zone.BANISH_PILE, "as_is"),
    (re.compile(r"\breserve\s+(?P<obj>.+)", re.I), ActionVerb.RESERVE, Zone.RESERVE_PILE, "as_is"),
    (re.compile(r"\brelease\s+(?P<obj>.+)", re.I), ActionVerb.RELEASE, Zone.TERRITORY, "as_is"),
    (re.compile(r"\brescue\s+(?P<obj>.+)", re.I), ActionVerb.RESCUE, Zone.LAND_OF_REDEMPTION, "as_is"),
    (re.compile(r"\brestrict\s+(?P<obj>.+)", re.I), ActionVerb.RESTRICT, None, None),
    (re.compile(r"\breduce\s+(?P<obj>.+)", re.I), ActionVerb.MODIFY_STATS, None, None),
    (re.compile(r"\bdecrease\s+(?P<obj>.+)", re.I), ActionVerb.MODIFY_STATS, None, None),
    (re.compile(r"\breveal\s+(?P<obj>.+)", re.I), ActionVerb.REVEAL, None, None),
    (re.compile(r"\bwithdraw\s+(?P<obj>.+)", re.I), ActionVerb.WITHDRAW, Zone.TERRITORY, "as_is"),
    (re.compile(r"\bcapture\s+(?P<obj>.+)", re.I), ActionVerb.CAPTURE, Zone.LAND_OF_BONDAGE, "as_is"),
    (re.compile(r"\bconvert\s+(?P<obj>.+)", re.I), ActionVerb.CONVERT, None, None),
    (re.compile(r"\bplay\s+(?P<obj>.+)", re.I), ActionVerb.PLAY, Zone.IN_PLAY, "as_is"),
    (re.compile(r"\btake\s+(?P<obj>.+)", re.I), ActionVerb.TAKE, Zone.HAND, "as_is"),
    (re.compile(r"\bdraw\s+(?P<obj>.+)", re.I), ActionVerb.DRAW, Zone.HAND, "as_is"),
    (re.compile(r"\bbounce\s+(?P<obj>.+)", re.I), ActionVerb.BOUNCE, Zone.HAND, "as_is"),
    (re.compile(r"\bshuffle\s+(?P<obj>.+)", re.I), ActionVerb.SHUFFLE, Zone.DECK, "random"),
    (re.compile(r"\bplaced\s+(?:in\s+(?:this\s+site|here))", re.I), ActionVerb.PLACE, Zone.SET_ASIDE, "as_is"),
    (re.compile(r"\brevealed\b", re.I), ActionVerb.REVEAL, None, None),
]

_SIMPLE_VERB_MAP = {
    "discard": (ActionVerb.DISCARD, Zone.DISCARD_PILE, "as_is"),
    "underdeck": (ActionVerb.UNDERDECK, Zone.DECK, "bottom"),
    "topdeck": (ActionVerb.TOPDECK, Zone.DECK, "top"),
    "banish": (ActionVerb.BANISH, Zone.BANISH_PILE, "as_is"),
    "remove_from_game": (ActionVerb.BANISH, Zone.BANISH_PILE, "as_is"),
    "reserve": (ActionVerb.RESERVE, Zone.RESERVE_PILE, "as_is"),
    "reveal": (ActionVerb.REVEAL, None, None),
    "withdraw": (ActionVerb.WITHDRAW, Zone.TERRITORY, "as_is"),
    "return_to_territory_and_increase": (ActionVerb.WITHDRAW, Zone.TERRITORY, "as_is"),
    "capture": (ActionVerb.CAPTURE, Zone.LAND_OF_BONDAGE, "as_is"),
    "convert": (ActionVerb.CONVERT, None, None),
    "place": (ActionVerb.PLACE, Zone.IN_PLAY, "as_is"),
    "play": (ActionVerb.PLAY, Zone.IN_PLAY, "as_is"),
    "take": (ActionVerb.TAKE, Zone.HAND, "as_is"),
    "draw": (ActionVerb.DRAW, Zone.HAND, "as_is"),
    "draw_1_less": (ActionVerb.DRAW, Zone.HAND, "as_is"),
    "hold": (ActionVerb.HOLD, Zone.SET_ASIDE, "as_is"),
    "release": (ActionVerb.RELEASE, Zone.TERRITORY, "as_is"),
    "rescue": (ActionVerb.RESCUE, Zone.LAND_OF_REDEMPTION, "as_is"),
    "restrict": (ActionVerb.RESTRICT, None, None),
    "set-aside": (ActionVerb.SET_ASIDE, Zone.SET_ASIDE, "as_is"),
    "set_aside": (ActionVerb.SET_ASIDE, Zone.SET_ASIDE, "as_is"),
    "bounce": (ActionVerb.BOUNCE, Zone.HAND, "as_is"),
    "decrease": (ActionVerb.MODIFY_STATS, None, None),
    "modify_stats": (ActionVerb.MODIFY_STATS, None, None),
}

_EVENT_VERB_TOKENS = (
    ("discarded", "discard"),
    ("discard", "discard"),
    ("underdecked", "underdeck"),
    ("underdeck", "underdeck"),
    ("topdecked", "topdeck"),
    ("topdeck", "topdeck"),
    ("banished", "banish"),
    ("banish", "banish"),
    ("removed from the game", "banish"),
    ("removed from game", "banish"),
    ("removed from play", "remove_from_play"),
    ("removes", "remove_from_play"),
    ("captured", "capture"),
    ("capture", "capture"),
    ("converted", "convert"),
    ("convert", "convert"),
    ("defeated", "defeat"),
    ("defeat", "defeat"),
    ("harmed", "harm"),
    ("harms", "harm"),
    ("harm", "harm"),
    ("interrupted", "interrupt"),
    ("negated", "negate"),
    ("rescued", "rescue"),
    ("rescues", "rescue"),
    ("surrendering", "surrender_lost_soul"),
    ("torn", "torn"),
    ("targeted", "target"),
    ("targets", "target"),
    ("draws", "draw"),
    ("draw", "draw"),
    ("withdrawn", "withdraw"),
    ("withdraw", "withdraw"),
    ("bounced", "bounce"),
    ("bounce", "bounce"),
    ("reserved", "reserve"),
    ("reserve", "reserve"),
    ("searched", "search"),
    ("searches", "search"),
    ("search", "search"),
)

# Matches conditional owner alternative:
# "If that Hero's owner has a Good card in hand, they must underdeck it instead."
_CONDITIONAL_OWNER_ALT_RE = re.compile(
    r"\bif\s+(?:(?:that|its|the)\s+)?(?:(?P<ref>[a-zA-Z'\.\s]+?)'s\s+)?(?P<owner_kw>owner|controller|opponent)\s+has\s+"
    r"(?P<cond_ent>[^,;]+?)\s+(?:in|from)\s+(?:(?:their|his|her|its|own|your|the)\s+)?(?P<cond_zone>hand|territory|reserve(?:\s+pile)?|discard\s+pile|deck|draw\s+pile|play)\s*,\s*"
    r"(?P<actor>they|he|she|owner|controller|opponent|its\s+owner|its\s+controller|that\s+[a-zA-Z]+(?:'s)?\s+(?:owner|controller))\s+"
    r"(?P<modal>must|may|my)\s+(?P<action>[^.;]+?)\s+instead\b",
    re.IGNORECASE,
)

# Matches direct owner/opponent optional or mandatory alternative:
# "Hero's owner may underdeck a good card from hand instead."
# "Opponent may discard a card of matching brigade from hand or territory instead."
# "Any player may discard ... instead."
# "Rescuing player may allow you to discard a random card from his hand instead."
_OWNER_ALT_RE = re.compile(
    r"(?:^|[.;\(\s])"
    r"(?P<actor>(?:that\s+|its\s+|the\s+)?(?:[a-zA-Z]+\s*'s\s+)?(?:owner|controller)"
    r"|opponents?"
    r"|active\s+player"
    r"|rescuing\s+player"
    r"|any\s+player"
    r"|a\s+player)\s+"
    r"(?P<modal>may|must|my)\s+"
    r"(?:allow\s+you\s+to\s+)?"
    r"(?P<action>[^.;\)]+?)\s+instead\b",
    re.IGNORECASE,
)

# Matches "If it/that card/any is/are <type/alignment>, <action> instead."
_IF_IT_IS_RE = re.compile(
    r"\bif\s+(?P<subj>it|that\s+card|any)\s+(?:is|are)\s+(?P<pred>[^,;]+?)(?:,\s*|\s+(?=(?:put|place|play|its|their|you)\b))(?P<action>[^.;\)]+?)\s+instead\b",
    re.IGNORECASE,
)

# Matches standalone "(put a Lost Soul in play instead)" / "Put Lost Souls in play instead."
_PUT_LS_INSTEAD_RE = re.compile(
    r"\bput\s+(?P<obj>(?:a\s+)?lost\s+souls?)\s+in\s+play\s+instead\b",
    re.IGNORECASE,
)

# Matches self event replacement:
# "If this card is defeated, you may topdeck it instead."
# "Each time this character is about to be discarded, instead return it to territory..."
# "The first time this hero is about to be discarded, return her to your territory..."
_SELF_TIME_RE = re.compile(
    r"\b(?:each\s+time|the\s+first\s+time)\s+(?P<subj>[^,;]+?)\s+is\s+about\s+to\s+be\s+(?P<ev>discarded|defeated|harmed|captured|banished|removed\s+from\s+the\s+game)\s*,\s*(?:instead\s+)?(?P<action>[^.;]+?)(?:\s+instead)?(?:\.|$)",
    re.IGNORECASE,
)

_IF_EVENT_RE = re.compile(
    r"\bif\s+(?P<subj>[^,;]+?)\s+(?P<verb>is|are|would\s+be|would|is\s+about\s+to\s+be)\s+(?P<ev>[^;]+?),\s*(?=(?:you|they|he|she|it|its|owner|controller|opponent|holder|instead|place|return|discard|underdeck|topdeck|banish|reserve|hold|withdraw|capture|convert|draw|remove|set|release|rescue|restrict|play|take|bounce|reveal)\b)(?P<action>[^.;]+?)\s+instead\b(?!\s+(?:in|into|on|to)\b)",
    re.IGNORECASE,
)

# Matches "If <subj> is <ev>, instead <action>."
_IF_EVENT_INSTEAD_FIRST_RE = re.compile(
    r"\bif\s+(?P<subj>[^,;]+?)\s+(?P<verb>is|are|would\s+be|would|is\s+about\s+to\s+be)\s+(?P<ev>[^;]+?),\s*instead\s+(?P<action>[^.;]+)",
    re.IGNORECASE,
)

# Matches "If <subj> is about to be <ev>, <pronoun> may be <action> instead ..."
_IF_EVENT_INLINE_INSTEAD_RE = re.compile(
    r"\bif\s+(?P<subj>[^,;]+?)\s+(?P<verb>is|are|would\s+be|is\s+about\s+to\s+be)\s+(?P<ev>[^;]+?),\s*(?P<action>[^.;]+?\binstead\b[^.;]*)",
    re.IGNORECASE,
)

# Matches "If <cond_subj> <has_verb> <card/ability>, <action> instead."
_IF_ACTIVE_EVENT_RE = re.compile(
    r"\bif\s+(?P<cond>[^,;]+?)\s*,\s*(?:instead\s+)?(?P<action>[^.;]+?)\s+instead\b",
    re.IGNORECASE,
)

_IF_ACTIVE_INSTEAD_FIRST_RE = re.compile(
    r"\bif\s+(?P<cond>[^,;]+?)\s*,\s*instead\s+(?P<action>[^.;]+)",
    re.IGNORECASE,
)

_WHEN_CONVERT_RE = re.compile(
    r"\bwhen\s+(?P<subj>[^,;]+?)\s+is\s+(?P<ev>converted|discarded|rescued)\s*,?\s*"
    r"(?P<actor>its\s+owner|its\s+controller|owner|controller|opponent)\s+(?P<modal>may|must)\s+(?P<action>[^.;]+?)\s+instead\b",
    re.IGNORECASE,
)

_DURATION_TURNS_RE = re.compile(r"\bfor\s+(\d+|one|two|three|four)\s+turns?\b", re.IGNORECASE)
_COUNT_PREFIX_RE = re.compile(
    r"^(?:up\s+to\s+(?P<upto>\d+|x)|(?P<num>\d+|one|two|three|four|five|six|seven|eight|nine|ten|x|all|an?|equal\s+number(?:\s+of)?))\s+",
    re.IGNORECASE,
)
_ZONE_MAP = {
    "hand": Zone.HAND,
    "territory": Zone.TERRITORY,
    "territories": Zone.TERRITORY,
    "reserve": Zone.RESERVE_PILE,
    "reserve pile": Zone.RESERVE_PILE,
    "discard": Zone.DISCARD_PILE,
    "discard pile": Zone.DISCARD_PILE,
    "deck": Zone.DECK,
    "draw pile": Zone.DECK,
    "play": Zone.IN_PLAY,
    "in play": Zone.IN_PLAY,
    "battle": Zone.BATTLE,
    "land of bondage": Zone.LAND_OF_BONDAGE,
    "set-aside": Zone.SET_ASIDE,
    "set aside": Zone.SET_ASIDE,
}


def _mask_abbrev(text: str) -> str:
    """Masks O.T./N.T. dots before sentence splitting."""
    out = re.sub(r"\bO\.T\.", "{{OT}}", text, flags=re.IGNORECASE)
    out = re.sub(r"\bN\.T\.", "{{NT}}", out, flags=re.IGNORECASE)
    out = re.sub(r"\be\.g\.", "{{EG}}", out, flags=re.IGNORECASE)
    out = re.sub(r"\bi\.e\.", "{{IE}}", out, flags=re.IGNORECASE)
    return out


def _unmask_abbrev(text: str) -> str:
    """Restores masked O.T./N.T. abbreviations."""
    return (
        text.replace("{{OT}}", "O.T.")
        .replace("{{NT}}", "N.T.")
        .replace("{{EG}}", "e.g.")
        .replace("{{IE}}", "i.e.")
    )


def _normalize_text_for_matching(raw_text: str) -> str:
    """Normalizes common source-text typos on a local copy without altering stored raw text."""
    text = raw_text or ""
    text = re.sub(r"\bintead\b", "instead", text, flags=re.IGNORECASE)
    text = re.sub(r"\bopponent\s+my\s+", "opponent may ", text, flags=re.IGNORECASE)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def _split_sentences(raw_text: str) -> List[str]:
    """Splits text into sentences while respecting O.T./N.T. abbreviations."""
    masked = _mask_abbrev(_normalize_text_for_matching(raw_text))
    parts = re.split(r"(?<=[.!?])\s+|\s*;\s*", masked)
    return [_unmask_abbrev(p).strip() for p in parts if p.strip()]


def _parse_int_word(tok: str) -> Optional[int]:
    """Parses a digit or English number word into an int."""
    low = tok.strip().lower()
    if low.isdigit():
        return int(low)
    return _WORD_COUNTS.get(low)


def _extract_duration(text: str) -> Optional[Duration]:
    """Extracts a canonical Duration when a turn-based clause appears."""
    m = _DURATION_TURNS_RE.search(text)
    if not m:
        return None
    turns = _parse_int_word(m.group(1))
    if turns == 1:
        return Duration.THIS_TURN
    return Duration.WHILE_CONDITION


def _extract_duration_turns(text: str) -> Optional[int]:
    """Extracts the integer turn count from 'for N turn(s)' phrasing."""
    m = _DURATION_TURNS_RE.search(text)
    if not m:
        return None
    return _parse_int_word(m.group(1))


def _extract_event_verbs(text: str) -> List[str]:
    """Extracts canonical intercepted action/event verbs from an event clause."""
    low = text.lower()
    found: List[str] = []
    for token, canon in _EVENT_VERB_TOKENS:
        if re.search(rf"\b{re.escape(token)}\b", low) and canon not in found:
            found.append(canon)
    return found


def _extract_intercepted_by(
    text: str,
) -> Optional[str]:
    """Identifies the source/actor constraint on an intercepted event clause."""
    low = text.lower()
    if re.search(r"\bopponent(?:'s|s)?\s+evil\s+(?:card|special\s+ability|ability)\b", low):
        return "opponent_evil_card"
    if re.search(r"\bopponent(?:'s|s)?\s+(?:special\s+)?ability\b|\bby\s+(?:an\s+)?opponent(?:'s|s)?\s+(?:special\s+)?ability\b", low):
        return "opponent_ability"
    if re.search(r"\bby\s+(?:an\s+)?opponent\b|\bopponent(?:'s|s)?\s+(?:card|good\s+dominant|ability)\b|\ban\s+opponent\b", low):
        return "opponent"
    return None


def _map_actor(actor_str: str) -> ReplacementActor:
    """Maps a grammatical actor phrase to a canonical ReplacementActor literal."""
    low = actor_str.strip().lower()
    if "active player" in low:
        return "active_player"
    if "rescuing player" in low:
        return "rescuing_player"
    if "any player" in low or low == "a player":
        return "any_player"
    if "owner" in low or "controller" in low:
        return "target_owner"
    if "opponent" in low:
        return "opponent"
    if low in ("you", "your", "holder", "controller", "he", "she", "they"):
        return "controller"
    return "target_owner"


def _actor_to_zone_owner(actor: ReplacementActor) -> ReplacementZoneOwner:
    """Maps a ReplacementActor to its default ReplacementZoneOwner."""
    if actor == "target_owner":
        return "target_owner"
    if actor == "opponent":
        return "opponent"
    if actor in ("any_player",):
        return "either"
    if actor in ("active_player", "rescuing_player"):
        return "opponent"
    return "controller"


def _selector_to_replacement_target(
    sel: TargetSelector,
    *,
    zone_owner: Optional[ReplacementZoneOwner] = None,
    selection_mode: Optional[SelectionMode] = None,
    destination: Optional[Zone] = None,
    destination_owner: Optional[ReplacementZoneOwner] = None,
    destination_position: Optional[str] = None,
    relative_filters: Optional[List[RelativeFilter]] = None,
    count: Optional[DynamicValue] = None,
) -> ReplacementTarget:
    """Converts a TargetSelector into a ReplacementTarget with optional overrides."""
    eff_owner: ReplacementZoneOwner = zone_owner if zone_owner is not None else sel.zone_owner
    eff_mode: SelectionMode = selection_mode if selection_mode is not None else sel.selection_mode
    return ReplacementTarget(
        selection_mode=eff_mode,
        zone_owner=eff_owner,
        scope=list(sel.scope) if sel.scope else [Zone.IN_PLAY],
        target_type=sel.target_type,
        alignment=sel.alignment,
        brigades=list(sel.brigades or []),
        classes=list(sel.classes or []),
        testament=sel.testament,
        references=list(sel.references or []),
        identifiers=list(sel.identifiers or []),
        card_titles=list(sel.card_titles or []),
        gender=sel.gender,
        is_generic=sel.is_generic,
        is_human=sel.is_human,
        is_star=sel.is_star,
        is_meek=sel.is_meek,
        is_cloud=sel.is_cloud,
        is_gospel=sel.is_gospel,
        stat_filters=list(sel.stat_filters or []),
        state_filters=list(sel.state_filters or []),
        relative_filters=list(relative_filters if relative_filters is not None else (sel.relative_filters or [])),
        exclude_self=sel.exclude_self,
        count=count if count is not None else sel.count,
        destination=destination,
        destination_owner=destination_owner,
        destination_position=destination_position,  # type: ignore[arg-type]
    )


def _selector_to_condition(
    sel: TargetSelector,
    *,
    condition_type: str,
    subject: str,
    zone_owner: Optional[ReplacementZoneOwner] = None,
    operator: str = ">=",
    value: Optional[object] = 1,
    raw_clause: Optional[str] = None,
) -> ReplacementCondition:
    """Converts a TargetSelector into a ReplacementCondition."""
    return ReplacementCondition(
        condition_type=condition_type,  # type: ignore[arg-type]
        subject=subject,  # type: ignore[arg-type]
        zone_owner=zone_owner if zone_owner is not None else sel.zone_owner,
        scope=list(sel.scope) if sel.scope else None,
        target_type=sel.target_type,
        alignment=sel.alignment,
        brigades=list(sel.brigades) if sel.brigades else None,
        classes=list(sel.classes) if sel.classes else None,
        testament=sel.testament,
        references=list(sel.references) if sel.references else None,
        identifiers=list(sel.identifiers) if sel.identifiers else None,
        card_titles=list(sel.card_titles) if sel.card_titles else None,
        gender=sel.gender,
        is_generic=sel.is_generic,
        is_human=sel.is_human,
        is_star=sel.is_star,
        is_meek=sel.is_meek,
        is_cloud=sel.is_cloud,
        is_gospel=sel.is_gospel,
        stat_filters=list(sel.stat_filters) if sel.stat_filters else None,
        state_filters=list(sel.state_filters) if sel.state_filters else None,
        operator=operator,  # type: ignore[arg-type]
        value=value,  # type: ignore[arg-type]
        raw_clause=raw_clause,
    )


def _parse_relative_filters(phrase: str) -> List[RelativeFilter]:
    """Extracts relative matching constraints such as 'matching brigade' or 'matching alignment'."""
    low = phrase.lower()
    filters: List[RelativeFilter] = []
    if re.search(r"\bmatching\s+(?:[a-z']+\s+)?brigades?\b|\bof\s+(?:that|the)\s+[a-z']+'s\s+brigade\b", low):
        filters.append(RelativeFilter(attribute="brigade", relation="same", reference="chained_target"))
    if re.search(r"\bmatching\s+(?:[a-z']+\s+)?alignment\b", low):
        filters.append(RelativeFilter(attribute="alignment", relation="same", reference="chained_target"))
    return filters


def _strip_matching_phrase(phrase: str) -> str:
    """Removes 'of matching brigade' / 'matching that X's brigade' so TargetSelector stays clean."""
    cleaned = re.sub(
        r"\b(?:of\s+)?matching\s+(?:(?:that|the|its)\s+)?(?:[a-zA-Z]+(?:'s)?\s+)?(?:brigades?|alignment)\b",
        "",
        phrase,
        flags=re.IGNORECASE,
    )
    cleaned = re.sub(
        r"\bof\s+(?:that|the)\s+[a-zA-Z]+(?:'s)\s+brigade\b",
        "",
        cleaned,
        flags=re.IGNORECASE,
    )
    return re.sub(r"\s+", " ", cleaned).strip(" ,.")


def _extract_zones_from_phrase(phrase: str) -> List[Zone]:
    """Extracts explicit zone tokens referenced inside an entity/target phrase."""
    low = phrase.lower()
    zones: List[Zone] = []
    for tok, zone in (
        ("hand", Zone.HAND),
        ("territory", Zone.TERRITORY),
        ("territories", Zone.TERRITORY),
        ("reserve pile", Zone.RESERVE_PILE),
        ("reserve", Zone.RESERVE_PILE),
        ("discard pile", Zone.DISCARD_PILE),
        ("draw pile", Zone.DECK),
        ("deck", Zone.DECK),
        ("battle", Zone.BATTLE),
        ("land of bondage", Zone.LAND_OF_BONDAGE),
        ("set-aside", Zone.SET_ASIDE),
        ("set aside", Zone.SET_ASIDE),
        ("in play", Zone.IN_PLAY),
    ):
        if re.search(rf"\b{re.escape(tok)}\b", low) and zone not in zones:
            # Avoid adding both 'deck' and 'draw pile' / 'territory' and 'in play' ambiguously
            zones.append(zone)
    return zones


def _is_self_reference(phrase: str, card_name: str = "") -> bool:
    """Checks whether a subject or object phrase refers to the source card itself."""
    low = phrase.strip().lower()
    if re.search(r"^(?:this(?:\s+(?:card|hero|evil\s+character|character|site|fortress|enhancement|artifact|curse|covenant))?|himself|herself|itself|it|him|her)\b", low):
        if low in ("it", "him", "her"):
            return False
        return True
    if re.search(r"\bthis\s+(?:card|site|fortress|enhancement|artifact|curse|covenant)\b", low):
        return True
    if card_name:
        base_name = re.sub(r"\s*[\[\(].*?[\]\)]\s*", "", card_name).strip().lower()
        first_token = base_name.split(",")[0].strip()
        if base_name and low == base_name:
            return True
        if first_token and len(first_token) >= 4 and low == first_token:
            return True
    return False


def _extract_count(phrase: str) -> Tuple[Optional[DynamicValue], str, bool]:
    """Extracts an optional leading count expression from a target noun phrase.

    Returns:
        Tuple of (DynamicValue or None, remaining phrase, is_all_flag).
    """
    stripped = phrase.strip()
    m = _COUNT_PREFIX_RE.match(stripped)
    if not m:
        return None, stripped, False
    rest = stripped[m.end():].strip()
    if m.group("upto"):
        ut = m.group("upto").lower()
        if ut == "x":
            return DynamicValue.from_variable("X"), rest, False
        return DynamicValue.up_to(int(ut)), rest, False
    num_raw = (m.group("num") or "").lower()
    if num_raw == "all":
        return DynamicValue.all_targets(), rest, True
    if num_raw == "x":
        return DynamicValue.from_variable("X"), rest, False
    if "equal number" in num_raw:
        return DynamicValue.from_variable("X"), rest, False
    val = _parse_int_word(num_raw)
    if val is not None:
        return DynamicValue.from_int(val), rest, False
    return None, stripped, False


def _parse_action_phrase(
    action_text: str,
    *,
    default_owner: ReplacementZoneOwner,
    default_actor: ReplacementActor,
    card_name: str = "",
    inherited_target: Optional[ReplacementTarget] = None,
    prefer_self_for_pronoun: bool = False,
) -> Tuple[Optional[ActionVerb], Optional[ReplacementTarget], Optional[Duration]]:
    """Parses a replacement action phrase into canonical verb, target, and duration."""
    clean = re.sub(r"\s+", " ", action_text).strip(" .;,()")
    # Strip trailing "to <secondary purpose>" when parsing the primary replacement cost/action.
    clean_primary = re.split(r"\s+to\s+(?=(?:place|underdeck|topdeck|discard|convert|rescue|take|draw|search|return|put)\b)", clean, maxsplit=1)[0].strip()
    # Strip trailing "with abilities decreased ..." only after detecting duration.
    duration = _extract_duration(clean)
    clean_primary = re.sub(r"\s+with\s+abilities\s+decreased\s+\d+/\d+.*$", "", clean_primary, flags=re.I)
    clean_primary = re.sub(r"\s+and\s+treat\s+.*$", "", clean_primary, flags=re.I)
    clean_primary = re.sub(r"\s+of\s+discarding\s+.*$", "", clean_primary, flags=re.I)
    clean_primary = re.sub(r"\s+for\s+(?:\d+|one|two|three|four)\s+turns?$", "", clean_primary, flags=re.I)

    # Strip leading "you may" / "must" / "be" / "let"
    clean_primary = re.sub(r"^(?:you\s+(?:may|must)\s+|may\s+|must\s+|be\s+|make\s+that\s+player\s+)", "", clean_primary, flags=re.I).strip()

    verb: Optional[ActionVerb] = None
    obj_raw = ""
    dest: Optional[Zone] = None
    dest_pos: Optional[str] = None
    for rx, v, d, dp in _ACTION_SPECS:
        m = rx.search(clean_primary)
        if m:
            verb = v
            dest = d
            dest_pos = dp
            if "obj" in m.groupdict() and m.group("obj"):
                obj_raw = m.group("obj").strip()
            if "dest" in m.groupdict() and m.group("dest"):
                dk = m.group("dest").strip().lower()
                if dk in _ZONE_MAP:
                    dest = _ZONE_MAP[dk]
            break

    if verb is None:
        return None, None, duration

    # Handle "each player draws N"
    if re.search(r"\beach\s+player\s+draws?\b", clean_primary, re.I):
        cnt, _, _ = _extract_count(obj_raw)
        return ActionVerb.DRAW, ReplacementTarget(
            selection_mode=SelectionMode.AUTOMATIC_ALL,
            zone_owner="both",
            scope=[Zone.DECK],
            target_type="card",
            count=cnt or DynamicValue.from_int(1),
            destination=Zone.HAND,
            destination_owner="both",
            destination_position="as_is",
        ), duration

    # Handle "draw 1 less"
    if re.search(r"\bdraw\s+(?:1|one)\s+less\b", clean_primary, re.I):
        tgt = ReplacementTarget(
            selection_mode=SelectionMode.AUTOMATIC_ALL,
            zone_owner=default_owner,
            scope=[Zone.DECK],
            target_type="card",
            count=DynamicValue.from_int(-1),
            destination=Zone.HAND,
            destination_owner=default_owner,
            destination_position="as_is",
        )
        return ActionVerb.DRAW, tgt, duration

    # Handle bare "return to territory" / "revealed" / "placed here"
    if not obj_raw:
        if prefer_self_for_pronoun or verb in (ActionVerb.WITHDRAW, ActionVerb.PLACE, ActionVerb.HOLD):
            tgt = ReplacementTarget(
                selection_mode=SelectionMode.AUTOMATIC_SELF,
                zone_owner=default_owner,
                scope=[Zone.IN_PLAY],
                destination=dest,
                destination_owner=default_owner if dest else None,
                destination_position=dest_pos,  # type: ignore[arg-type]
            )
            return verb, tgt, duration
        if inherited_target is not None:
            tgt = inherited_target.model_copy(deep=True)
            tgt.destination = dest
            tgt.destination_position = dest_pos  # type: ignore[arg-type]
            return verb, tgt, duration
        return verb, None, duration

    # Pronoun target: "it", "them", "him", "her", "this card"
    obj_low = obj_raw.strip().lower()
    if obj_low in ("it", "him", "her", "them", "one"):
        if prefer_self_for_pronoun:
            return verb, ReplacementTarget(
                selection_mode=SelectionMode.AUTOMATIC_SELF,
                zone_owner=default_owner,
                scope=[Zone.IN_PLAY],
                destination=dest,
                destination_owner=default_owner if dest else None,
                destination_position=dest_pos,  # type: ignore[arg-type]
            ), duration
        if inherited_target is not None:
            tgt = inherited_target.model_copy(deep=True)
            tgt.destination = dest
            tgt.destination_owner = tgt.zone_owner if dest else None
            tgt.destination_position = dest_pos  # type: ignore[arg-type]
            return verb, tgt, duration

    if _is_self_reference(obj_raw, card_name):
        dest_owner: Optional[ReplacementZoneOwner] = default_owner if dest else None
        if re.search(r"\bto\s+opponent\b|\bopponent's\s+land\s+of\s+bondage\b", clean, re.I):
            dest_owner = "opponent"
        return verb, ReplacementTarget(
            selection_mode=SelectionMode.AUTOMATIC_SELF,
            zone_owner="controller",
            scope=[Zone.IN_PLAY],
            destination=dest,
            destination_owner=dest_owner,
            destination_position=dest_pos,  # type: ignore[arg-type]
        ), duration

    # Detect draw N / mill top N cards of deck
    if verb == ActionVerb.DRAW:
        cnt, _, _ = _extract_count(obj_raw)
        scope = [Zone.DECK]
        dest_pos_draw = "bottom" if re.search(r"\bfrom\s+bottom\b", clean, re.I) else "as_is"
        owner = default_owner
        if re.search(r"\beach\s+player\b", clean, re.I):
            owner = "both"
        return verb, ReplacementTarget(
            selection_mode=SelectionMode.AUTOMATIC_ALL,
            zone_owner=owner,
            scope=scope,
            target_type="card",
            count=cnt or DynamicValue.from_int(1),
            destination=Zone.HAND,
            destination_owner=owner,
            destination_position=dest_pos_draw,  # type: ignore[arg-type]
        ), duration

    # Detect random selection and relative filters ("matching brigade", "matching alignment")
    is_random = bool(re.search(r"\brandom\b", obj_raw, re.I))
    obj_clean = re.sub(r"\brandom\s+", "", obj_raw, flags=re.I)
    rel_filters = _parse_relative_filters(obj_clean)
    obj_clean = _strip_matching_phrase(obj_clean)
    cnt, obj_no_cnt, is_all = _extract_count(obj_clean)
    explicit_zones = _extract_zones_from_phrase(obj_no_cnt)
    # Strip trailing "from ..." / "in ..." for clean classification while preserving zones
    obj_for_sel = re.sub(r"\s+(?:from|in)\s+(?:(?:his|her|their|its|own|your|opponent's|owner's|a|the)\s+)?(?:hand|territory|territories|reserve(?:\s+pile)?|discard\s+pile|deck|draw\s+pile|battle|play)(?:\s+(?:or|and(?:/or)?)\s+(?:hand|territory|territories|reserve(?:\s+pile)?|discard\s+pile|deck|draw\s+pile|battle|play))*$", "", obj_no_cnt, flags=re.I).strip()
    obj_for_sel = re.sub(r"\s+of\s+(?:his|her|their|its|own|your|opponent's|owner's|a|the)\s+(?:deck|draw\s+pile|hand|territory|reserve)$", "", obj_for_sel, flags=re.I).strip()
    obj_for_sel = re.sub(r"^(?:one\s+of\s+(?:his|her|their)|(?:his|her|their|your|its|opponent's|owner's))\s+", "", obj_for_sel, flags=re.I).strip()
    obj_for_sel = re.sub(r"\bcard\s+of\b", "card", obj_for_sel, flags=re.I).strip()
    obj_for_sel = re.sub(r"\s+from$", "", obj_for_sel, flags=re.I).strip()
    obj_for_sel = re.sub(r"\s+top\s+", " ", obj_for_sel, flags=re.I).strip()
    obj_for_sel = obj_for_sel.strip(" ,.") or "card"

    # Build TargetSelector using canonical pipeline helper
    sel_owner_for_builder = "opponent" if default_owner in ("target_owner", "opponent") else (
        "either" if default_owner == "either" else ("both" if default_owner == "both" else "controller")
    )
    default_scope = explicit_zones or ([Zone.DECK] if verb == ActionVerb.DRAW else [Zone.IN_PLAY])
    sel = build_target_selector(obj_for_sel, default_scope=default_scope, default_owner=sel_owner_for_builder)  # type: ignore[arg-type]

    # Ensure explicit zones win over build_target_selector defaults
    if explicit_zones:
        sel.scope = explicit_zones
    # Fix target_type if phrase clearly said "card" / "cards"
    if re.search(r"\bcards?\b", obj_for_sel, re.I) and not re.search(r"\b(?:hero|heroes|evil\s+character|enhancement|dominant|artifact|site|fortress|lost\s+soul|character|human|angel|demon|prophet|martyr)\b", obj_for_sel, re.I):
        sel.target_type = "card"

    # Determine selection_mode per actor and quantifier
    if is_random:
        sel_mode = SelectionMode.RANDOM
    elif is_all:
        sel_mode = SelectionMode.AUTOMATIC_ALL
    elif default_actor in ("target_owner", "opponent", "active_player", "rescuing_player"):
        sel_mode = SelectionMode.MANUAL_OPPONENT
    elif default_actor == "any_player":
        sel_mode = SelectionMode.MANUAL_OPPONENT
    else:
        sel_mode = SelectionMode.MANUAL_CONTROLLER

    if re.search(r"\btop\b", obj_raw, re.I) and Zone.DECK in sel.scope:
        sel_mode = SelectionMode.AUTOMATIC_NEXT
    elif re.search(r"\bbottom\b", obj_raw, re.I) and Zone.DECK in sel.scope:
        sel_mode = SelectionMode.AUTOMATIC_LAST

    # Ownership override: preserve target_owner dynamically!
    final_owner: ReplacementZoneOwner = default_owner
    if re.search(r"\byour\b", obj_raw, re.I):
        final_owner = "controller"
    elif re.search(r"\bopponent(?:'s)?\b", obj_raw, re.I):
        final_owner = "opponent"
    elif re.search(r"\bowner's\b|\bits\s+owner\b", obj_raw, re.I):
        final_owner = "target_owner"

    dest_owner_final: Optional[ReplacementZoneOwner] = final_owner if dest else None
    if dest == Zone.LAND_OF_BONDAGE and verb == ActionVerb.CAPTURE:
        dest_owner_final = "controller" if default_actor == "controller" else "opponent"

    tgt = _selector_to_replacement_target(
        sel,
        zone_owner=final_owner,
        selection_mode=sel_mode,
        destination=dest,
        destination_owner=dest_owner_final,
        destination_position=dest_pos,
        relative_filters=rel_filters,
        count=cnt if cnt is not None else (None if is_all else DynamicValue.from_int(1)),
    )
    return verb, tgt, duration


def _choose_best_or_branch(action_phrase: str, ability_effects: Sequence[ActionEffect]) -> str:
    """Selects the matching branch of an 'X or Y' replacement clause when ability effects align."""
    # Only split top-level "or" outside zone lists like "hand or territory"
    m_split = re.split(r"\s+or\s+(?=(?:a|an|two|three|\d+)\s+(?:good|evil|neutral|martyr|enhancement|card|artifact|hero))", action_phrase, flags=re.I)
    # Ensure we split modal-OR action alternatives ("a martyr in territory or a good Enhancement from hand")
    # even when ability_effects is empty (side-level modifier), choosing the first concrete branch cleanly.
    if len(m_split) >= 2 and not ability_effects:
        return m_split[0]
    if len(m_split) < 2 or not ability_effects:
        return action_phrase
    eff = ability_effects[0]
    eff_tt = (eff.target.target_type if eff.target else "") or ""
    eff_zones = set(z.value for z in (eff.target.scope if eff.target and eff.target.scope else []))
    for idx, br in enumerate(m_split):
        br_low = br.lower()
        if eff_tt == "enhancement" and "enhancement" in br_low:
            # Ensure action verb carries over if second branch omits verb
            if idx > 0 and not re.match(r"^(?:discard|underdeck|topdeck|banish|reserve|reveal|withdraw|capture|play|place)\b", br_low):
                lead_v = re.match(r"^(discard|underdeck|topdeck|banish|reserve|reveal|withdraw|capture|play|place)\b", m_split[0], re.I)
                if lead_v:
                    return f"{lead_v.group(1)} {br}"
            return br
        if eff_zones == {"territory"} and "territory" in br_low:
            if idx > 0 and not re.match(r"^(?:discard|underdeck|topdeck|banish|reserve|reveal|withdraw|capture|play|place)\b", br_low):
                lead_v = re.match(r"^(discard|underdeck|topdeck|banish|reserve|reveal|withdraw|capture|play|place)\b", m_split[0], re.I)
                if lead_v:
                    return f"{lead_v.group(1)} {br}"
            return br
    return m_split[0]


def _build_entity_selector_from_phrase(
    phrase: str,
    *,
    default_scope: List[Zone],
    default_owner: ReplacementZoneOwner,
) -> Tuple[TargetSelector, ReplacementZoneOwner]:
    """Builds a TargetSelector and resolved ReplacementZoneOwner from an event subject phrase."""
    clean = re.sub(r"\s+", " ", phrase).strip(" ,.;")
    owner: ReplacementZoneOwner = default_owner
    if re.search(r"^(?:your|holder's)\b", clean, re.I):
        owner = "controller"
    elif re.search(r"\bopponent(?:'s)?\b", clean, re.I):
        owner = "opponent"
    elif re.search(r"\bowner(?:'s)?\b", clean, re.I):
        owner = "target_owner"

    explicit_zones = _extract_zones_from_phrase(clean)
    scope = explicit_zones or default_scope
    builder_owner = "opponent" if owner in ("opponent", "target_owner") else ("controller" if owner == "controller" else "either")
    # Strip possessives and trailing zone phrases
    core = re.sub(r"^(?:your|holder's|an?\s+opponent(?:'s|s)?|opponent(?:'s|s)?|one\s+or\s+more\s+of\s+your|any\s+of\s+your)\s+", "", clean, flags=re.I).strip()
    core = re.sub(r"\s+(?:in|from)\s+(?:your\s+|opponent's\s+|a\s+|the\s+)?(?:hand|territory|territories|play|battle|reserve|discard\s+pile|deck).*$", "", core, flags=re.I).strip()
    core = re.sub(r"\s+being\s+.*$", "", core, flags=re.I).strip()
    core = core or "card"
    sel = build_target_selector(core, default_scope=scope, default_owner=builder_owner)  # type: ignore[arg-type]
    if explicit_zones:
        sel.scope = explicit_zones
    return sel, owner


def _parse_instead_sentence(
    sent: str,
    *,
    card_name: str = "",
    ability_effects: Sequence[ActionEffect] = (),
) -> Optional[ReplacementParams]:
    """Parses a single sentence containing 'instead' into a structured ReplacementParams."""
    text = _normalize_text_for_matching(sent)
    if "instead" not in text.lower():
        return None

    # 1. Conditional owner alternative:
    # "If that Hero's owner has a Good card in hand, they must underdeck it instead."
    m = _CONDITIONAL_OWNER_ALT_RE.search(text)
    if m:
        cond_zone = _ZONE_MAP.get(m.group("cond_zone").strip().lower(), Zone.HAND)
        owner_kw = m.group("owner_kw").strip().lower()
        cond_owner: ReplacementZoneOwner = "opponent" if owner_kw == "opponent" else "target_owner"
        actor: ReplacementActor = "opponent" if owner_kw == "opponent" else "target_owner"
        is_optional = m.group("modal").strip().lower() in ("may", "my")
        cond_sel = build_target_selector(
            m.group("cond_ent").strip(),
            default_scope=[cond_zone],
            default_owner="opponent",
        )
        cond_sel.scope = [cond_zone]
        if re.search(r"\bcards?\b", m.group("cond_ent"), re.I) and not re.search(r"\b(?:hero|evil\s+character|enhancement|dominant|artifact|site|fortress|lost\s+soul|character)\b", m.group("cond_ent"), re.I):
            cond_sel.target_type = "card"
        cond = _selector_to_condition(
            cond_sel,
            condition_type="zone_check",
            subject="target_owner" if cond_owner == "target_owner" else "opponent",
            zone_owner=cond_owner,
            operator=">=",
            value=1,
            raw_clause=m.group(0).split(",")[0].strip(),
        )
        inherited_tgt = _selector_to_replacement_target(
            cond_sel,
            zone_owner=cond_owner,
            selection_mode=SelectionMode.MANUAL_OPPONENT,
            count=DynamicValue.from_int(1),
        )
        verb, repl_tgt, dur = _parse_action_phrase(
            m.group("action").strip(),
            default_owner=cond_owner,
            default_actor=actor,
            card_name=card_name,
            inherited_target=inherited_tgt,
        )
        return ReplacementParams(
            trigger_event=cond.raw_clause or "conditional_owner_check",
            replace_with_action=m.group("action").strip().lower(),
            condition=cond,
            replacement_action=verb,
            replacement_target=repl_tgt,
            actor=actor,
            is_optional=is_optional,
            pattern_kind="conditional_owner_alternative",
            duration=dur,
        )

    # 2. "When an Evil Character is converted its owner may discard ... instead."
    m = _WHEN_CONVERT_RE.search(text)
    if m:
        actor = _map_actor(m.group("actor"))
        owner = _actor_to_zone_owner(actor)
        is_optional = m.group("modal").strip().lower() == "may"
        subj_sel, subj_owner = _build_entity_selector_from_phrase(
            m.group("subj"), default_scope=[Zone.IN_PLAY], default_owner="either"
        )
        ev = _extract_event_verbs(m.group("ev"))
        act_branch = _choose_best_or_branch(m.group("action").strip(), ability_effects)
        verb, repl_tgt, dur = _parse_action_phrase(
            act_branch,
            default_owner=owner,
            default_actor=actor,
            card_name=card_name,
        )
        return ReplacementParams(
            trigger_event=ev[0] if ev else m.group("ev").strip().lower(),
            replace_with_action=m.group("action").strip().lower(),
            condition=_selector_to_condition(
                subj_sel,
                condition_type="target_match",
                subject="intercepted_target",
                zone_owner=subj_owner,
                raw_clause=f"{m.group('subj').strip()} is {m.group('ev').strip()}",
            ),
            replacement_action=verb,
            replacement_target=repl_tgt,
            actor=actor,
            is_optional=is_optional,
            intercepted_actions=ev or None,
            intercepted_target=_selector_to_replacement_target(
                subj_sel, zone_owner=subj_owner, selection_mode=SelectionMode.AUTOMATIC_ALL
            ),
            pattern_kind="conversion_alternative",
            duration=dur,
        )

    # 3. "If it/that card/any is <pred>, <action> instead."
    m = _IF_IT_IS_RE.search(text)
    if m:
        pred_raw = m.group("pred").strip()
        action_raw = m.group("action").strip()
        pred_sel = build_target_selector(pred_raw, default_scope=[Zone.IN_PLAY], default_owner="either")
        if pred_raw.lower() in ("good", "evil", "neutral"):
            pred_sel.target_type = "card"
            pred_sel.alignment = pred_raw.lower()
        cond = _selector_to_condition(
            pred_sel,
            condition_type="target_match",
            subject="intercepted_target",
            zone_owner="either",
            raw_clause=f"{m.group('subj').strip()} is {pred_raw}",
        )
        cond.scope = None
        # Check if action specifies an owner ("its owner may reveal...")
        m_act_owner = re.match(
            r"^(?P<actor>its\s+owner|its\s+controller|owner|controller|opponent)\s+(?P<modal>may|must)\s+(?P<act>.+)$",
            action_raw,
            re.I,
        )
        if m_act_owner:
            actor = _map_actor(m_act_owner.group("actor"))
            is_optional = m_act_owner.group("modal").lower() == "may"
            act_body = m_act_owner.group("act").strip()
        else:
            actor = "controller"
            is_optional = bool(re.search(r"\bmay\b", action_raw, re.I))
            act_body = action_raw

        default_owner = _actor_to_zone_owner(actor)
        inherited = _selector_to_replacement_target(
            pred_sel,
            zone_owner="opponent" if actor == "controller" else default_owner,
            selection_mode=SelectionMode.CHAINED_TARGET,
            count=DynamicValue.from_int(1),
        )
        verb, repl_tgt, dur = _parse_action_phrase(
            act_body,
            default_owner=default_owner,
            default_actor=actor,
            card_name=card_name,
            inherited_target=inherited,
        )
        return ReplacementParams(
            trigger_event=cond.raw_clause or "target_type_check",
            replace_with_action=action_raw.lower(),
            condition=cond,
            replacement_action=verb,
            replacement_target=repl_tgt,
            actor=actor,
            is_optional=is_optional,
            pattern_kind="target_type_replacement",
            duration=dur,
        )

    # 4. Direct owner/opponent alternative:
    # "Hero's owner may underdeck a good card from hand instead."
    # "Opponent may discard a card of matching brigade from hand or territory instead."
    m = _OWNER_ALT_RE.search(text)
    if m and not re.search(r"^\s*if\b", text, re.I):
        actor = _map_actor(m.group("actor"))
        default_owner = _actor_to_zone_owner(actor)
        is_optional = m.group("modal").strip().lower() in ("may", "my")
        act_branch = _choose_best_or_branch(m.group("action").strip(), ability_effects)
        verb, repl_tgt, dur = _parse_action_phrase(
            act_branch,
            default_owner=default_owner,
            default_actor=actor,
            card_name=card_name,
        )
        return ReplacementParams(
            trigger_event="on_ability_effect",
            replace_with_action=m.group("action").strip().lower(),
            replacement_action=verb,
            replacement_target=repl_tgt,
            actor=actor,
            is_optional=is_optional,
            pattern_kind="owner_optional_alternative" if is_optional else "owner_mandatory_alternative",
            duration=dur,
        )

    # 5. "Put Lost Souls in play instead."
    m = _PUT_LS_INSTEAD_RE.search(text)
    if m:
        return ReplacementParams(
            trigger_event="if_lost_soul",
            replace_with_action="place",
            condition=ReplacementCondition(
                condition_type="target_match",
                subject="intercepted_target",
                target_type="lost_soul",
                operator=">=",
                value=1,
                raw_clause="it is a Lost Soul",
            ),
            replacement_action=ActionVerb.PLACE,
            replacement_target=ReplacementTarget(
                selection_mode=SelectionMode.CHAINED_TARGET,
                zone_owner="opponent",
                scope=[Zone.DECK],
                target_type="lost_soul",
                count=DynamicValue.from_int(1),
                destination=Zone.IN_PLAY,
                destination_owner="opponent",
                destination_position="as_is",
            ),
            actor="controller",
            is_optional=False,
            pattern_kind="target_type_replacement",
        )

    # 6. "Each time / The first time this character is about to be discarded, ..."
    m = _SELF_TIME_RE.search(text)
    if m:
        ev = _extract_event_verbs(m.group("ev"))
        subj_raw = m.group("subj").strip()
        is_self = _is_self_reference(subj_raw, card_name)
        subj_tgt = ReplacementTarget(
            selection_mode=SelectionMode.AUTOMATIC_SELF if is_self else SelectionMode.AUTOMATIC_ALL,
            zone_owner="controller",
            scope=[Zone.IN_PLAY],
        )
        verb, repl_tgt, dur = _parse_action_phrase(
            m.group("action").strip(),
            default_owner="controller",
            default_actor="controller",
            card_name=card_name,
            inherited_target=subj_tgt,
            prefer_self_for_pronoun=is_self,
        )
        return ReplacementParams(
            trigger_event=f"would_be_{ev[0]}" if ev else "would_be_discarded",
            replace_with_action=m.group("action").strip().lower(),
            condition=ReplacementCondition(
                condition_type="state_check",
                subject="self" if is_self else "intercepted_target",
                operator="==",
                value=ev[0] if ev else "discard",
                raw_clause=f"{subj_raw} is about to be {m.group('ev').strip()}",
            ),
            replacement_action=verb,
            replacement_target=repl_tgt,
            actor="controller",
            is_optional=False,
            intercepted_actions=ev or None,
            intercepted_target=subj_tgt,
            pattern_kind="self_event_replacement",
            duration=dur,
        )

    # 7. Passive / conditional "If <subj> is/would be <ev>, [instead] <action> [instead]"
    m_ev = _IF_EVENT_RE.search(text) or _IF_EVENT_INSTEAD_FIRST_RE.search(text) or _IF_EVENT_INLINE_INSTEAD_RE.search(text)
    if m_ev:
        subj_raw = m_ev.group("subj").strip()
        ev_raw = m_ev.group("ev").strip()
        action_raw = m_ev.group("action").strip()
        ev_verbs = _extract_event_verbs(ev_raw)
        intercepted_by = _extract_intercepted_by(f"{subj_raw} {ev_raw}")

        # Handle short elided self-clauses: "If defeated, ..." / "If captured, ..."
        is_self = _is_self_reference(subj_raw, card_name) or subj_raw.lower() in (
            "defeated", "captured", "discarded", "harmed", "banished",
        )
        if subj_raw.lower() in ("defeated", "captured", "discarded", "harmed", "banished"):
            ev_verbs = _extract_event_verbs(subj_raw)

        # Check "If <X> is not in play, ..."
        if re.search(r"\bnot\s+in\s+play\b", ev_raw, re.I):
            sel, owner = _build_entity_selector_from_phrase(
                subj_raw, default_scope=[Zone.IN_PLAY], default_owner="both"
            )
            verb, repl_tgt, dur = _parse_action_phrase(
                action_raw, default_owner="controller", default_actor="controller", card_name=card_name
            )
            return ReplacementParams(
                trigger_event=f"{subj_raw.lower()} not in play",
                replace_with_action=action_raw.lower(),
                condition=_selector_to_condition(
                    sel,
                    condition_type="absence_check",
                    subject="board",
                    zone_owner=owner,
                    operator="==",
                    value=0,
                    raw_clause=f"{subj_raw} is {ev_raw}",
                ),
                replacement_action=verb,
                replacement_target=repl_tgt,
                actor="controller",
                is_optional=bool(re.search(r"\bmay\b", action_raw, re.I)),
                pattern_kind="fallback_absence",
                duration=dur,
            )

        # Check "If <entity> is in play, ..."
        if re.search(r"^\s*in\s+play\s*$", ev_raw, re.I):
            sel, owner = _build_entity_selector_from_phrase(
                subj_raw, default_scope=[Zone.IN_PLAY], default_owner="both"
            )
            verb, repl_tgt, dur = _parse_action_phrase(
                action_raw, default_owner="controller", default_actor="controller", card_name=card_name
            )
            return ReplacementParams(
                trigger_event=f"{subj_raw.lower()} in play",
                replace_with_action=action_raw.lower(),
                condition=_selector_to_condition(
                    sel,
                    condition_type="zone_check",
                    subject="board",
                    zone_owner=owner,
                    operator=">=",
                    value=1,
                    raw_clause=f"{subj_raw} is in play",
                ),
                replacement_action=verb,
                replacement_target=repl_tgt,
                actor="controller",
                is_optional=bool(re.search(r"\bmay\b", action_raw, re.I)),
                pattern_kind="conditional_upgrade",
                duration=dur,
            )

        if is_self:
            subj_tgt = ReplacementTarget(
                selection_mode=SelectionMode.AUTOMATIC_SELF,
                zone_owner="controller",
                scope=[Zone.IN_PLAY],
            )
            pattern_kind = "self_event_replacement"
            cond_subj = "self"
        else:
            subj_sel, subj_owner = _build_entity_selector_from_phrase(
                subj_raw, default_scope=[Zone.IN_PLAY], default_owner="either"
            )
            subj_tgt = _selector_to_replacement_target(
                subj_sel, zone_owner=subj_owner, selection_mode=SelectionMode.AUTOMATIC_ALL
            )
            pattern_kind = "protected_entity_replacement"
            cond_subj = "intercepted_target"

        act_branch = _choose_best_or_branch(action_raw, ability_effects)
        verb, repl_tgt, dur = _parse_action_phrase(
            act_branch,
            default_owner="controller",
            default_actor="controller",
            card_name=card_name,
            inherited_target=subj_tgt,
            prefer_self_for_pronoun=is_self,
        )
        return ReplacementParams(
            trigger_event=ev_verbs[0] if ev_verbs else ev_raw.lower(),
            replace_with_action=action_raw.lower(),
            condition=ReplacementCondition(
                condition_type="state_check",
                subject=cond_subj,  # type: ignore[arg-type]
                zone_owner=subj_tgt.zone_owner,
                scope=list(subj_tgt.scope) if subj_tgt.scope else None,
                target_type=subj_tgt.target_type,
                alignment=subj_tgt.alignment,
                brigades=list(subj_tgt.brigades) if subj_tgt.brigades else None,
                testament=subj_tgt.testament,
                references=list(subj_tgt.references) if subj_tgt.references else None,
                identifiers=list(subj_tgt.identifiers) if subj_tgt.identifiers else None,
                card_titles=list(subj_tgt.card_titles) if subj_tgt.card_titles else None,
                operator="==",
                value=ev_verbs[0] if ev_verbs else ev_raw.lower(),
                raw_clause=f"{subj_raw} {m_ev.group('verb')} {ev_raw}",
            ),
            replacement_action=verb,
            replacement_target=repl_tgt,
            actor="controller",
            is_optional=bool(re.search(r"\bmay\b", action_raw, re.I)),
            intercepted_actions=ev_verbs or None,
            intercepted_target=subj_tgt,
            intercepted_by=intercepted_by,  # type: ignore[arg-type]
            pattern_kind=pattern_kind,
            duration=dur,
        )

    # 8. General active "If <cond>, [instead] <action> [instead]"
    m_act = _IF_ACTIVE_EVENT_RE.search(text) or _IF_ACTIVE_INSTEAD_FIRST_RE.search(text)
    if m_act:
        cond_raw = m_act.group("cond").strip()
        action_raw = m_act.group("action").strip()
        cond_low = cond_raw.lower()
        intercepted_by = _extract_intercepted_by(cond_raw)
        ev_verbs = _extract_event_verbs(cond_raw)
        is_optional = bool(re.search(r"\bmay\b", action_raw, re.I))

        # Check short elided self-clauses like "If defeated, capture this card..."
        if cond_low in ("defeated", "captured", "discarded", "harmed", "banished"):
            subj_tgt = ReplacementTarget(
                selection_mode=SelectionMode.AUTOMATIC_SELF,
                zone_owner="controller",
                scope=[Zone.IN_PLAY],
            )
            verb, repl_tgt, dur = _parse_action_phrase(
                action_raw,
                default_owner="controller",
                default_actor="controller",
                card_name=card_name,
                inherited_target=subj_tgt,
                prefer_self_for_pronoun=True,
            )
            return ReplacementParams(
                trigger_event=ev_verbs[0] if ev_verbs else cond_low,
                replace_with_action=action_raw.lower(),
                condition=ReplacementCondition(
                    condition_type="state_check",
                    subject="self",
                    operator="==",
                    value=ev_verbs[0] if ev_verbs else cond_low,
                    raw_clause=cond_raw,
                ),
                replacement_action=verb,
                replacement_target=repl_tgt,
                actor="controller",
                is_optional=is_optional,
                intercepted_actions=ev_verbs or None,
                intercepted_target=subj_tgt,
                pattern_kind="self_event_replacement",
                duration=dur,
            )

        # "If used by <X>, ..."
        m_used = re.match(r"^used\s+by\s+(?P<ent>.+)$", cond_raw, re.I)
        if m_used:
            sel, owner = _build_entity_selector_from_phrase(
                m_used.group("ent"), default_scope=[Zone.BATTLE], default_owner="controller"
            )
            actor = "opponent" if re.match(r"^opponent\s+(?:must|may)\b", action_raw, re.I) else "controller"
            act_clean = re.sub(r"^opponent\s+(?:must|may)\s+", "", action_raw, flags=re.I)
            verb, repl_tgt, dur = _parse_action_phrase(
                act_clean,
                default_owner=_actor_to_zone_owner(actor),
                default_actor=actor,
                card_name=card_name,
            )
            return ReplacementParams(
                trigger_event=f"if {cond_low}",
                replace_with_action=action_raw.lower(),
                condition=_selector_to_condition(
                    sel,
                    condition_type="usage_check",
                    subject="controller",
                    zone_owner=owner,
                    operator=">=",
                    value=1,
                    raw_clause=cond_raw,
                ),
                replacement_action=verb,
                replacement_target=repl_tgt,
                actor=actor,
                is_optional=is_optional,
                pattern_kind="conditional_upgrade",
                duration=dur,
            )

        # "If he doesn't have one / less than ..."
        if re.search(r"\bdoesn't\s+have\b|\bless\s+than\b|\bnot\s+in\s+play\b", cond_low):
            verb, repl_tgt, dur = _parse_action_phrase(
                action_raw, default_owner="opponent", default_actor="controller", card_name=card_name
            )
            return ReplacementParams(
                trigger_event=cond_low,
                replace_with_action=action_raw.lower(),
                condition=ReplacementCondition(
                    condition_type="absence_check",
                    subject="opponent",
                    operator="==",
                    value=0,
                    raw_clause=cond_raw,
                ),
                replacement_action=verb,
                replacement_target=repl_tgt,
                actor="controller",
                is_optional=is_optional,
                pattern_kind="fallback_absence",
                duration=dur,
            )

        # "If an opponent searches / draws / uses / discards / removes / targets ..."
        is_opp = bool(re.search(r"\bopponent", cond_low))
        actor = "opponent" if re.match(r"^(?:they|he|she|opponent)\s+(?:must|may|draws?)\b", action_raw, re.I) else "controller"
        default_owner = _actor_to_zone_owner(actor)
        act_clean = re.sub(r"^(?:they|he|she|opponent)\s+(?:must|may)\s+", "", action_raw, flags=re.I)
        verb, repl_tgt, dur = _parse_action_phrase(
            act_clean,
            default_owner=default_owner,
            default_actor=actor,
            card_name=card_name,
        )
        return ReplacementParams(
            trigger_event=cond_low,
            replace_with_action=action_raw.lower(),
            condition=ReplacementCondition(
                condition_type="state_check" if ev_verbs else "raw",
                subject="opponent" if is_opp else "board",
                operator=">=",
                value=1,
                raw_clause=cond_raw,
            ),
            replacement_action=verb,
            replacement_target=repl_tgt,
            actor=actor,
            is_optional=is_optional,
            intercepted_actions=ev_verbs or None,
            intercepted_by=intercepted_by,  # type: ignore[arg-type]
            pattern_kind="opponent_action_replacement" if is_opp else "conditional_replacement",
            duration=dur,
        )

    # 9. Passive replacement sentences ("All cards that ... are revealed instead.", "Instead discard ...", etc.)
    ev_verbs = _extract_event_verbs(text)
    intercepted_by = _extract_intercepted_by(text)
    verb, repl_tgt, dur = _parse_action_phrase(
        text, default_owner="controller", default_actor="controller", card_name=card_name
    )
    if verb is not None:
        return ReplacementParams(
            trigger_event=ev_verbs[0] if ev_verbs else "replacement",
            replace_with_action=text.lower(),
            replacement_action=verb,
            replacement_target=repl_tgt,
            actor="controller",
            is_optional=bool(re.search(r"\bmay\b", text, re.I)),
            intercepted_actions=ev_verbs or None,
            intercepted_by=intercepted_by,  # type: ignore[arg-type]
            pattern_kind="passive_event_replacement",
            duration=dur,
        )
    return None


def _build_fallback_from_existing(
    existing: Optional[ReplacementParams],
    ability_effects: Sequence[ActionEffect],
) -> Optional[ReplacementParams]:
    """Builds minimal structured fields from existing strings or ability effects when text lacks 'instead'."""
    if not existing and not ability_effects:
        return None
    trig = existing.trigger_event if existing else "replacement"
    rep_str = existing.replace_with_action if existing else ""
    rep_low = rep_str.strip().lower()

    verb: Optional[ActionVerb] = None
    dest: Optional[Zone] = None
    dest_pos: Optional[str] = None
    if rep_low in _SIMPLE_VERB_MAP:
        verb, dest, dest_pos = _SIMPLE_VERB_MAP[rep_low]
    elif ability_effects:
        verb = ability_effects[0].action
        dest = ability_effects[0].destination
        dest_pos = ability_effects[0].destination_position

    tgt: Optional[ReplacementTarget] = None
    if ability_effects and ability_effects[0].target is not None:
        tgt = _selector_to_replacement_target(
            ability_effects[0].target,
            destination=dest,
            destination_owner=ability_effects[0].destination_owner,
            destination_position=dest_pos,
        )
    elif verb is not None and dest is not None:
        tgt = ReplacementTarget(
            selection_mode=SelectionMode.MANUAL_CONTROLLER,
            zone_owner="controller",
            scope=[Zone.IN_PLAY],
            destination=dest,
            destination_owner="controller",
            destination_position=dest_pos,  # type: ignore[arg-type]
        )

    ev_verbs = _extract_event_verbs(trig)
    if verb is None and not ev_verbs:
        return None

    return ReplacementParams(
        trigger_event=trig,
        replace_with_action=rep_str or (verb.value if verb else "replace"),
        replacement_action=verb,
        replacement_target=tgt,
        intercepted_actions=ev_verbs or None,
        pattern_kind="fallback_from_ast",
    )


def _extract_instead_candidates(raw_text: str) -> List[str]:
    """Splits sentences and parenthetical '(... instead)' subclauses into ranked candidates."""
    sentences = _split_sentences(raw_text)
    candidates: List[str] = []
    for idx, sent in enumerate(sentences):
        if "instead" not in sent.lower():
            continue
        # Extract nested parenthetical instead clauses separately so multi-clause rules disambiguate cleanly.
        paren_matches = re.findall(r"\(([^)]*\binstead\b[^)]*)\)", sent, flags=re.I)
        outer = re.sub(r"\s*\([^)]*\binstead\b[^)]*\)", "", sent, flags=re.I).strip()
        if outer and "instead" in outer.lower():
            cand = f"{sentences[idx - 1]}. {outer}" if re.match(r"^\s*instead\b", outer, re.I) and idx > 0 else outer
            candidates.append(cand)
        for pm in paren_matches:
            candidates.append(pm.strip())
    return candidates


def _score_candidate(
    cand_rp: ReplacementParams,
    existing_rp: Optional[ReplacementParams],
    ability_effects: Sequence[ActionEffect],
) -> int:
    """Scores how well a parsed candidate matches existing legacy hints and ability effects."""
    score = 0
    if existing_rp:
        trig_low = (existing_rp.trigger_event or "").lower()
        rep_low = (existing_rp.replace_with_action or "").lower()
        if "lost_soul" in trig_low or "lost soul" in trig_low:
            if cand_rp.pattern_kind == "target_type_replacement":
                score += 10
        elif cand_rp.pattern_kind == "target_type_replacement" and "if_lost_soul" not in trig_low and "lost soul" not in trig_low and "it is" not in trig_low:
            score -= 5
        if cand_rp.replacement_action and cand_rp.replacement_action.value in rep_low:
            score += 4
        if cand_rp.pattern_kind == "owner_optional_alternative" and ("owner" in rep_low or "on_discard" in trig_low or "on_capture" in trig_low or "on_reserve" in trig_low or "discard" == trig_low):
            score += 3
    if ability_effects and cand_rp.replacement_action == ability_effects[0].action:
        score += 2
    return score


def enrich_replacement_params(
    raw_text: str,
    existing_rp: Optional[ReplacementParams],
    ability_effects: Sequence[ActionEffect] = (),
    card_name: str = "",
) -> Optional[ReplacementParams]:
    """Enriches a ReplacementParams object with structured machine-readable fields.

    Preserves legacy `trigger_event` and `replace_with_action` strings whenever
    `existing_rp` is already populated.

    Args:
        raw_text: Raw ability text for the card side.
        existing_rp: Existing ReplacementParams instance or None.
        ability_effects: Optional list of effects on the enclosing ability.
        card_name: Optional card name used solely for self-reference matching.

    Returns:
        Enriched ReplacementParams instance, or existing_rp if no structuring applied.
    """
    sentences = _split_sentences(raw_text)
    candidates = _extract_instead_candidates(raw_text)
    scored: List[Tuple[int, int, ReplacementParams]] = []
    for order, cand in enumerate(candidates):
        rp = _parse_instead_sentence(cand, card_name=card_name, ability_effects=ability_effects)
        if rp is not None:
            scored.append((_score_candidate(rp, existing_rp, ability_effects), -order, rp))
    parsed: Optional[ReplacementParams] = max(scored, key=lambda item: (item[0], item[1]))[2] if scored else None

    # Secondary fallback for implicit replacement phrasing (e.g. 'would be discarded', 'about to be discarded', 'draws 1 less')
    if parsed is None:
        for sent in sentences:
            if re.search(r"\b(?:about\s+to\s+be\s+discarded|would\s+draw\s+.*draws?\s+1\s+less|is\s+not\s+in\s+play)\b", sent, re.I):
                verb, repl_tgt, dur = _parse_action_phrase(
                    sent, default_owner="opponent" if "draws 1 less" in sent.lower() else "controller",
                    default_actor="opponent" if "draws 1 less" in sent.lower() else "controller",
                    card_name=card_name,
                )
                if verb is not None:
                    ev_verbs = _extract_event_verbs(sent)
                    parsed = ReplacementParams(
                        trigger_event=ev_verbs[0] if ev_verbs else "implicit_replacement",
                        replace_with_action=existing_rp.replace_with_action if existing_rp else verb.value,
                        replacement_action=verb,
                        replacement_target=repl_tgt,
                        actor="opponent" if "draws 1 less" in sent.lower() else "controller",
                        is_optional=False,
                        intercepted_actions=ev_verbs or None,
                        pattern_kind="implicit_replacement",
                        duration=dur,
                    )
                    break

    if parsed is None:
        parsed = _build_fallback_from_existing(existing_rp, ability_effects)

    if parsed is None:
        return existing_rp

    if existing_rp is not None:
        parsed.trigger_event = existing_rp.trigger_event
        parsed.replace_with_action = existing_rp.replace_with_action

    # Attach exact turn count when the replacement sentence specifies 'for N turn(s)'
    turns = _extract_duration_turns(raw_text)
    if turns is not None and parsed.duration_turns is None:
        parsed.duration_turns = turns

    # Fill missing replacement_action or target fields from enclosing ability effect if available
    if parsed.replacement_action is None and ability_effects:
        parsed.replacement_action = ability_effects[0].action
    if parsed.replacement_target is None and ability_effects and ability_effects[0].target is not None:
        parsed.replacement_target = _selector_to_replacement_target(
            ability_effects[0].target,
            destination=ability_effects[0].destination,
            destination_owner=ability_effects[0].destination_owner,
            destination_position=ability_effects[0].destination_position,
        )

    return parsed


def _is_already_structured(rp: Optional[ReplacementParams]) -> bool:
    """Returns True when ReplacementParams already contains structured execution fields."""
    if rp is None:
        return False
    return rp.replacement_action is not None and rp.pattern_kind is not None


def sanitize_instead_modifiers(
    side_logic: CardSideLogic,
    raw_text: str,
    card_name: str = "",
    star_raw_text: str = "",
) -> bool:
    """Enriches all `modifier_type: 'instead'` modifiers on a card side in place.

    Args:
        side_logic: Parsed CardSideLogic object to normalize in place.
        raw_text: Standard Special Ability text for the card side.
        card_name: Card name for self-reference matching only.
        star_raw_text: Optional Star-section Special Ability text.

    Returns:
        True if at least one modifier was enriched.
    """
    changed = False

    for mod in side_logic.modifiers:
        if mod.modifier_type != ModifierType.INSTEAD:
            continue
        if _is_already_structured(mod.replacement_params):
            continue
        enriched = enrich_replacement_params(
            raw_text,
            mod.replacement_params,
            ability_effects=(),
            card_name=card_name,
        )
        if enriched is not None and enriched != mod.replacement_params:
            mod.replacement_params = enriched
            changed = True

    for ability in side_logic.abilities:
        src = (star_raw_text if ability.is_star and star_raw_text else raw_text) or ""
        for mod in ability.modifiers:
            if mod.modifier_type != ModifierType.INSTEAD:
                continue
            if _is_already_structured(mod.replacement_params):
                continue
            enriched = enrich_replacement_params(
                src,
                mod.replacement_params,
                ability_effects=ability.effects,
                card_name=card_name,
            )
            if enriched is not None and enriched != mod.replacement_params:
                mod.replacement_params = enriched
                changed = True

    return changed


_SELF_DEFEAT_REPLACEMENT_RE = re.compile(
    r"\bif\s+(?P<subj>this(?:\s+(?:card|hero|evil\s+character|character|site|fortress))?)\s+"
    r"(?:is|would\s+be|is\s+about\s+to\s+be)\s+defeated\s*,\s*"
    r"(?P<action>[^.;]+?)\s+instead\b",
    re.IGNORECASE,
)

_DEFEAT_TRIGGER_EVENTS = frozenset({
    TriggerEvent.ON_DEFEATED,
    TriggerEvent.ON_DEFEAT,
    TriggerEvent.WOULD_BE_DEFEATED,
})

_STANDALONE_CANNOT_BE_PREVENTED_RE = re.compile(
    r"(?:^|[.;]\s*)cannot\s+be\s+(?:interrupted\s+or\s+)?prevented\b(?!\s+(?:by|if|while)\b)",
    re.IGNORECASE,
)
_STANDALONE_CANNOT_BE_NEGATED_RE = re.compile(
    r"(?:^|[.;]\s*)cannot\s+be\s+(?:interrupted\s+or\s+)?negated\b(?!\s+(?:by|if|while)\b)",
    re.IGNORECASE,
)
_STANDALONE_CANNOT_BE_INTERRUPTED_RE = re.compile(
    r"(?:^|[.;]\s*)cannot\s+be\s+interrupted\b(?!\s+(?:by|if|while)\b)",
    re.IGNORECASE,
)

_SIDE_TYPE_TO_SELF_META = {
    "hero": ("hero", "good"),
    "evil character": ("evil_character", "evil"),
    "ge": ("enhancement", "good"),
    "ee": ("enhancement", "evil"),
    "site": ("site", None),
    "fortress": ("fortress", None),
}


def sanitize_missing_self_defeat_replacement_ability(
    side_logic: CardSideLogic,
    raw_text: str,
    side_card_type: str = "",
    card_name: str = "",
) -> bool:
    """Synthesizes a missing self-defeat replacement ability from raw card text.

    Why: Multi-sentence cards with a clause like "If this Hero is defeated, you
    may topdeck her instead." occasionally omit the defeat-replacement ability
    during extraction. Reconstructing it generically as an ``on_defeated``
    triggered ability with ``modifier_type='instead'`` (enriched subsequently by
    ``sanitize_instead_modifiers``) preserves full rules-engine fidelity.

    Args:
        side_logic: Parsed CardSideLogic object to normalize in place.
        raw_text: Standard Special Ability text for the card side.
        side_card_type: Canonical card type of the owning side (e.g. 'Hero').
        card_name: Optional card name for self-reference resolution only.

    Returns:
        True if a missing self-defeat replacement ability was added.
    """
    if not raw_text:
        return False

    match = _SELF_DEFEAT_REPLACEMENT_RE.search(_normalize_text_for_matching(raw_text))
    if not match:
        return False

    for existing in side_logic.abilities:
        trig = existing.trigger_event
        events = trig if isinstance(trig, list) else ([trig] if trig is not None else [])
        if any(ev in _DEFEAT_TRIGGER_EVENTS for ev in events):
            return False

    action_clause = match.group("action").strip()
    is_optional = bool(re.search(r"\b(?:you\s+)?may\b", action_clause, re.IGNORECASE))
    verb, repl_tgt, dur = _parse_action_phrase(
        action_clause,
        default_owner="controller",
        default_actor="controller",
        card_name=card_name,
        prefer_self_for_pronoun=True,
    )
    if verb is None or repl_tgt is None or repl_tgt.selection_mode != SelectionMode.AUTOMATIC_SELF:
        return False

    self_target_type, self_alignment = _SIDE_TYPE_TO_SELF_META.get(
        (side_card_type or "").strip().lower(), (None, None)
    )
    target_sel = TargetSelector(
        selection_mode=SelectionMode.AUTOMATIC_SELF,
        zone_owner="controller",
        scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
        target_type=self_target_type,
        alignment=self_alignment,  # type: ignore[arg-type]
    )

    is_preventable = True
    is_negatable = True
    is_interruptible = True
    modifiers: List[Modifier] = []

    if _STANDALONE_CANNOT_BE_PREVENTED_RE.search(raw_text):
        is_preventable = False
        modifiers.append(
            Modifier(modifier_type=ModifierType.CANNOT_BE_PREVENTED, applies_to="this_ability")
        )
    if _STANDALONE_CANNOT_BE_NEGATED_RE.search(raw_text):
        is_negatable = False
        modifiers.append(
            Modifier(modifier_type=ModifierType.CANNOT_BE_NEGATED, applies_to="this_ability")
        )
    if _STANDALONE_CANNOT_BE_INTERRUPTED_RE.search(raw_text):
        is_interruptible = False
        modifiers.append(
            Modifier(modifier_type=ModifierType.CANNOT_BE_INTERRUPTED, applies_to="this_ability")
        )

    modifiers.append(Modifier(modifier_type=ModifierType.INSTEAD, applies_to="this_ability"))

    existing_ids = {ab.ability_id for ab in side_logic.abilities}
    base_id = f"on_defeated_{verb.value}_instead"
    ability_id = base_id
    suffix = 2
    while ability_id in existing_ids:
        ability_id = f"{base_id}_{suffix}"
        suffix += 1

    new_ability = Ability(
        ability_id=ability_id,
        is_star=False,
        activation_mode=ActivationMode.TRIGGERED,
        is_optional=is_optional,
        is_preventable=is_preventable,
        is_interruptible=is_interruptible,
        is_negatable=is_negatable,
        trigger_event=TriggerEvent.ON_DEFEATED,
        effects=[
            ActionEffect(
                step=1,
                action=verb,
                effect_type="instant",
                duration=dur or Duration.INSTANT,
                target=target_sel,
                destination=repl_tgt.destination,
                destination_position=repl_tgt.destination_position or "as_is",
                dependency="always",
            )
        ],
        modifiers=modifiers,
    )

    insert_idx = next(
        (idx for idx, ab in enumerate(side_logic.abilities) if ab.is_star),
        len(side_logic.abilities),
    )
    side_logic.abilities.insert(insert_idx, new_ability)
    return True

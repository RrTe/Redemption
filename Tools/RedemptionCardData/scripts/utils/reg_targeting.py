"""Centralized REG v11.1.0 targeting scope and ownership rules.

Single Source of Truth for Stage 08 deterministic parsing, Stage 10 verification
gates, and dataset migrations regarding:
- Default playing-surface scopes (in_play + set_aside) vs explicit 'in play'
- Verb-specific default locations (REG v11.1.0 lines 453-475)
- Indefinite private-zone ownership ('a/any/either <private zone>' -> 'either')
"""

from __future__ import annotations

import re
from typing import Dict, FrozenSet, Tuple

from models.enums.action_verb import ActionVerb
from models.enums.zone import Zone

# REG v11.1.0 lines 404-408, 445-446, 451, 476-480:
# Without adding a new Zone enum value, "playing surface including set-aside areas"
# is represented as [Zone.IN_PLAY, Zone.SET_ASIDE].
PLAYING_SURFACE_SCOPE: Tuple[Zone, ...] = (Zone.IN_PLAY, Zone.SET_ASIDE)

PLAYING_SURFACE_DEFAULT_ACTIONS: FrozenSet[ActionVerb] = frozenset({
    ActionVerb.ACTIVATE_ABILITY,
    ActionVerb.INTERRUPT,
    ActionVerb.NEGATE,
    ActionVerb.PREVENT,
    ActionVerb.BANISH,
    ActionVerb.BOUNCE,
    ActionVerb.CAPTURE,
    ActionVerb.CONVERT,
    ActionVerb.COPY,
    ActionVerb.DISCARD,
    ActionVerb.EXCHANGE,
    ActionVerb.FIRST_STRIKE,
    ActionVerb.GAIN,
    ActionVerb.HEAL,
    ActionVerb.IGNORE,
    ActionVerb.IMMUNE,
    ActionVerb.PROTECT,
    ActionVerb.MODIFY_STATS,
    ActionVerb.PLACE,
    ActionVerb.POISON,
    ActionVerb.DISEASE,
    ActionVerb.RELEASE,
    ActionVerb.RESERVE,
    ActionVerb.SHUFFLE,
    ActionVerb.SITE_ACCESS,
    ActionVerb.TAKE,
    ActionVerb.GIVE,
    ActionVerb.TOPDECK,
    ActionVerb.UNDERDECK,
    ActionVerb.USE_OTHER_ENHANCEMENTS,
    ActionVerb.CANNOT_BE_IGNORED,
})

# REG v11.1.0 lines 453-475: verb-specific default target scopes.
VERB_DEFAULT_SCOPES: Dict[ActionVerb, Tuple[Zone, ...]] = {
    ActionVerb.SET_ASIDE: (Zone.IN_PLAY,),
    ActionVerb.PARALYZE: (Zone.TERRITORY,),
    ActionVerb.TRANSFER: (Zone.TERRITORY,),
    ActionVerb.WITHDRAW: (Zone.BATTLE,),
    ActionVerb.ADD_TO_BATTLE: (Zone.HAND, Zone.TERRITORY),
    ActionVerb.BAND: (Zone.HAND, Zone.TERRITORY),
    ActionVerb.PLAY: (Zone.HAND,),
    ActionVerb.PLAY_ENHANCEMENT: (Zone.HAND,),
    ActionVerb.RESURRECT: (Zone.DISCARD_PILE,),
    ActionVerb.DRAW: (Zone.DECK,),
    ActionVerb.ACTIVATE_ARTIFACT: (Zone.HAND, Zone.ARTIFACT_PILE),
    ActionVerb.CHOOSE_OPPONENT: (Zone.TERRITORY,),
    ActionVerb.PRESENT: (Zone.HAND, Zone.TERRITORY),
    ActionVerb.REDIRECT: (Zone.BATTLE,),
    ActionVerb.TOSS: (Zone.BATTLE,),
    ActionVerb.SIDE_BATTLE: (Zone.IN_PLAY, Zone.HAND),
    ActionVerb.DEACTIVATE: (Zone.IN_PLAY,),
}

PRIVATE_ZONES: FrozenSet[Zone] = frozenset({
    Zone.DECK,
    Zone.HAND,
    Zone.DISCARD_PILE,
    Zone.RESERVE_PILE,
})

PRIVATE_ZONE_TOKEN_MAP: Dict[str, Zone] = {
    "deck": Zone.DECK,
    "draw pile": Zone.DECK,
    "card pile": Zone.DECK,
    "hand": Zone.HAND,
    "discard pile": Zone.DISCARD_PILE,
    "reserve": Zone.RESERVE_PILE,
    "reserve pile": Zone.RESERVE_PILE,
}

# Matches indefinite private-zone references per REG v11.1.0 lines 482-484.
INDEFINITE_PRIVATE_ZONE_RE = re.compile(
    r"\b(?:(?:a|an|any|either)\s+(?:player'?s\s+)?|one\s+player'?s\s+)"
    r"(deck|draw\s+pile|card\s+pile|hand|discard\s+pile|reserve(?:\s+pile)?)\b",
    re.IGNORECASE,
)

# Compound indefinite private-zone conjunctions like "look at a hand or Reserve"
# where the determiner "a" distributes across the second zone noun.
COMPOUND_INDEFINITE_PRIVATE_ZONE_RE = re.compile(
    r"\b(?:a|an|any|either)\s+"
    r"(deck|draw\s+pile|hand|discard\s+pile|reserve(?:\s+pile)?)"
    r"\s+or\s+(?:(?:a|an)\s+)?"
    r"(deck|draw\s+pile|hand|discard\s+pile|reserve(?:\s+pile)?)\b",
    re.IGNORECASE,
)

_EXPLICIT_IN_PLAY_TOKEN_RE = re.compile(r"\b(?:in\s+play|field\s+of\s+play)\b", re.IGNORECASE)
_IN_PLAY_OR_SET_ASIDE_RE = re.compile(
    r"\b(?:in\s+play|field\s+of\s+play)\s*(?:,\s*)?(?:or|and)\s+(?:a\s+|an\s+|the\s+)?set[\s-]aside",
    re.IGNORECASE,
)
_DEST_PUT_IN_PLAY_RE = re.compile(
    r"\b(?:put|place|bring|brought|enter|enters|entering|come|comes|return|returned|play|played)\s+"
    r"(?:[^.;,]{0,40}\s+)?(?:in|into)\s+(?:the\s+)?(?:in\s+play|field\s+of\s+play|play)\b",
    re.IGNORECASE,
)
_LEADING_CONDITION_CLAUSE_RE = re.compile(
    r"^\s*(?:if|while|unless|when|whenever)\b",
    re.IGNORECASE,
)
_SET_ASIDE_TOKEN_RE = re.compile(r"\bset[\s-]aside\b", re.IGNORECASE)

_OUT_OF_PLAY_RE = re.compile(r"\bout\s+of\s+play\b", re.IGNORECASE)
_EXPLICIT_HAND_MENTION_RE = re.compile(
    r"\bhands?\b|\bdiscard\s+(?:the\s+)?drawn\b|\bdraws?\b[^.;]*\bdiscard\s+(?:it|them|that|those)\b",
    re.IGNORECASE,
)
_EXPLICIT_DECK_MENTION_RE = re.compile(
    r"\b(?:decks?|draw\s+piles?|card\s+piles?|"
    r"top\s+(?:\d+|x|one|two|three|four|card|cards)|"
    r"bottom\s+(?:\d+|x|one|two|three|four|card|cards)|"
    r"from\s+(?:the\s+)?top\s+of)\b",
    re.IGNORECASE,
)
_EXPLICIT_DISCARD_PILE_MENTION_RE = re.compile(
    r"\bdiscard\s+piles?\b|"
    r"\bpotter'?s\s+field\b|"
    r"\b(?:from|in|of|at|into)\s+(?:(?:a|an|the|your|own|any|either|each|opponent'?s|opponents'|their|holder'?s|owner'?s|one\s+player'?s|a\s+player'?s)\s+)*discard\b|"
    r"\bthat\s+pile\b|"
    r"\b(?:was|were|is|are)\s+discarded\b|"
    r"\bdiscarded\s+(?:from|by|this\s+turn|this\s+battle|during)\b",
    re.IGNORECASE,
)
_EXPLICIT_RESERVE_MENTION_RE = re.compile(
    r"\breserve\s+piles?\b|\breserves\b|"
    r"\b(?:from|in|of|at|into|on|search|look\s+at|reveal|or|and|,|\()\s*"
    r"(?:(?:a|an|the|your|own|any|either|each|opponent'?s|opponents'|their|holder'?s|owner'?s|one\s+player'?s|a\s+player'?s)\s+)*"
    r"reserves?(?:\s+piles?)?\b|"
    r"\b(?:your|opponent'?s|opponents'|their|holder'?s|owner'?s|a|an|any|either|each)\s+reserve\b",
    re.IGNORECASE,
)


def has_explicit_private_zone_mention(
    raw_text: str,
    zone: Zone,
    action: ActionVerb | None = None,
) -> bool:
    """Checks whether raw card text explicitly grounds targeting a specific private zone.

    Per REG v11.1.0 lines 450-480, playing-surface actions (discard, take, topdeck,
    underdeck, reserve, banish, bounce, give, exchange, etc.) default to
    [in_play, set_aside] unless the text explicitly names a private zone or a
    recognized REG equivalent (e.g. 'out of play', 'Potter's Field', 'hold').

    Args:
        raw_text: Raw ability text for the evaluated card side or Star ability.
        zone: Private Zone enum to check against the text.
        action: Optional ActionVerb for narrow REG contextual exceptions.

    Returns:
        True if the raw text explicitly supports targeting the given private zone.
    """
    if not raw_text:
        return False
    if _OUT_OF_PLAY_RE.search(raw_text):
        return True
    if zone == Zone.HAND:
        if _EXPLICIT_HAND_MENTION_RE.search(raw_text):
            return True
        if action == ActionVerb.USE_OTHER_ENHANCEMENTS and re.search(r"\bhold\b", raw_text, re.IGNORECASE):
            return True
        if action == ActionVerb.PLACE and re.search(r"\bwhen\s+drawn\b", raw_text, re.IGNORECASE):
            return True
        return False
    if zone == Zone.DECK:
        return bool(_EXPLICIT_DECK_MENTION_RE.search(raw_text))
    if zone == Zone.DISCARD_PILE:
        return bool(_EXPLICIT_DISCARD_PILE_MENTION_RE.search(raw_text))
    if zone == Zone.RESERVE_PILE:
        return bool(_EXPLICIT_RESERVE_MENTION_RE.search(raw_text))
    return True


def _mask_abbrev(text: str) -> str:
    """Masks O.T. / N.T. / e.g. / i.e. periods before clause splitting."""
    masked = re.sub(r"\bO\.T\.", "__OT__", text, flags=re.IGNORECASE)
    masked = re.sub(r"\bN\.T\.", "__NT__", masked, flags=re.IGNORECASE)
    masked = re.sub(r"\be\.g\.", "__EG__", masked, flags=re.IGNORECASE)
    masked = re.sub(r"\bi\.e\.", "__IE__", masked, flags=re.IGNORECASE)
    return masked


def clause_explicitly_restricts_in_play(text: str) -> bool:
    """Checks whether a clause explicitly restricts a target or condition to 'in play'.

    Excludes destination phrases such as 'put it in play' or 'play ... in play' and
    excludes phrases that explicitly include set-aside ('in play or set-aside area').

    Args:
        text: Raw clause or sentence fragment.

    Returns:
        True if the clause explicitly restricts targets to 'in play' / 'field of play'
        without including set-aside areas.
    """
    if not text or not _EXPLICIT_IN_PLAY_TOKEN_RE.search(text):
        return False
    if _IN_PLAY_OR_SET_ASIDE_RE.search(text):
        return False
    # Strip destination/trigger occurrences like "put it in play" or "enters play"
    stripped = _DEST_PUT_IN_PLAY_RE.sub(" ", text)
    return bool(_EXPLICIT_IN_PLAY_TOKEN_RE.search(stripped))


def has_explicit_effect_in_play(raw_text: str, action: str = "") -> bool:
    """Determines whether an effect's raw text explicitly restricts its target to 'in play'.

    Splits raw text on sentence/semicolon boundaries and excludes pure leading
    conditional gates ('While David is in play, negate an evil card') so a
    condition's 'in play' check does not leak onto the main effect's scope.

    Args:
        raw_text: Raw ability text of the card side (or Star ability).
        action: Optional canonical ActionVerb value for action-specific clause filtering.

    Returns:
        True when an effect clause explicitly specifies 'in play' or 'field of play'
        without 'set-aside'.
    """
    if not raw_text:
        return False
    masked = _mask_abbrev(raw_text)
    sentences = [s.strip() for s in re.split(r"[.;]+", masked) if s.strip()]
    for sent in sentences:
        if not _EXPLICIT_IN_PLAY_TOKEN_RE.search(sent):
            continue
        if _IN_PLAY_OR_SET_ASIDE_RE.search(sent):
            continue
        # If the sentence starts with a condition prefix ("If X is in play, <action>"),
        # evaluate only the main consequence after the comma if a comma exists.
        if _LEADING_CONDITION_CLAUSE_RE.match(sent) and "," in sent:
            _, tail = sent.split(",", 1)
            if clause_explicitly_restricts_in_play(tail):
                return True
            # Handle "If X is in play, Y" where X is not a pure condition? No,
            # "If/While/Unless/When ... in play, <effect>" restricts the condition, not the effect.
            continue
        # Handle inline trailing condition: "<effect> while/if/unless X is in play"
        inline_cond = re.split(r"\b(?:while|if|unless)\b", sent, maxsplit=1, flags=re.IGNORECASE)
        head = inline_cond[0]
        if clause_explicitly_restricts_in_play(head):
            return True
    return False


def has_explicit_condition_in_play(raw_text: str) -> bool:
    """Determines whether a condition clause explicitly restricts to 'in play'.

    Args:
        raw_text: Raw ability text of the card side.

    Returns:
        True when a condition phrase explicitly states 'in play' or 'field of play'
        without including 'set-aside' and without only being a destination ('put in play').
    """
    if not raw_text:
        return False
    masked = _mask_abbrev(raw_text)
    sentences = [s.strip() for s in re.split(r"[.;]+", masked) if s.strip()]
    for sent in sentences:
        if _IN_PLAY_OR_SET_ASIDE_RE.search(sent):
            continue
        if clause_explicitly_restricts_in_play(sent):
            # Prefer condition sentences, or return True if sentence has condition markers or is/are/remains in play
            if re.search(r"\b(?:if|while|unless|when|is|are|remains?|has|have|control)\b", sent, re.IGNORECASE):
                return True
    return False


def has_explicit_count_in_play(identifier_text: str, raw_text: str = "") -> bool:
    """Determines whether an X-count or dynamic count explicitly restricts to 'in play'.

    Checks the card's Identifier metadata ('X = # of ... in play') first, then
    falls back to raw ability text when no Identifier X-clause exists.

    Args:
        identifier_text: Card-level or side-level Identifier metadata string.
        raw_text: Optional raw ability text fallback.

    Returns:
        True if the count definition explicitly specifies 'in play' without 'set-aside'.
    """
    if identifier_text:
        m = re.search(r"\bX\s*(?:=|is\s+the\s+number\s+of)\s*([^.;|\]]+)", identifier_text, re.IGNORECASE)
        if m:
            x_clause = m.group(1)
            if _SET_ASIDE_TOKEN_RE.search(x_clause):
                return False
            return bool(_EXPLICIT_IN_PLAY_TOKEN_RE.search(x_clause))
    if raw_text and not _SET_ASIDE_TOKEN_RE.search(raw_text):
        return clause_explicitly_restricts_in_play(raw_text)
    return False


def normalize_private_zone_token(token: str) -> Zone | None:
    """Maps a private zone noun string to its canonical Zone enum.

    Args:
        token: Raw matched zone noun (e.g. 'draw pile', 'Reserve').

    Returns:
        Canonical Zone enum or None if unrecognized.
    """
    norm = re.sub(r"\s+", " ", token.strip().lower())
    return PRIVATE_ZONE_TOKEN_MAP.get(norm)

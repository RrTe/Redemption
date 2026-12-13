"""Centralized constants, token sets, and regex patterns for logic verification.

Extracted from Stage 10 logic verification so shared constants and regexes
live in a single authoritative module without changing verification behavior.
"""

from __future__ import annotations

import re
from typing import FrozenSet

from models.logic.target_decomposer import (
    CLASS_MAP,
    HUMAN_MAP,
    PLURAL_CARD_TYPE_MAP,
    SUBTYPE_MAP,
)

SIDE_SUFFIX_RE = re.compile(r"_(?:top|bottom|shared|star)$", re.IGNORECASE)

TRIVIAL_ABILITY_TEXTS: FrozenSet[str] = frozenset({
    "",
    "none",
    "n/a",
    "meek",
    "meek (has no special ability)",
    "-",
    "no special ability",
    "has no special ability",
})

PLURAL_SUBTYPE_SET: FrozenSet[str] = frozenset(
    {k for k, v in SUBTYPE_MAP.items() if v[2]} | set(PLURAL_CARD_TYPE_MAP.keys())
)

UNMIGRATED_HUMAN_TOKENS: FrozenSet[str] = frozenset(
    {"human", "humans", "non-human", "non-humans"} | set(HUMAN_MAP.keys())
)

UNMIGRATED_CLASS_TOKENS: FrozenSet[str] = frozenset(
    {
        "warrior",
        "warriors",
        "warrior class",
        "warrior-class",
        "weapon",
        "weapons",
        "weapon class",
        "weapon-class",
        "depicting a weapon",
        "depicting weapons",
        "illustration depicting a weapon",
        "territory class",
        "territory-class",
    }
    | set(CLASS_MAP.keys())
)

UNMIGRATED_GROUP_BOOL_TOKENS: FrozenSet[str] = frozenset({
    "meek",
    "gospel",
    "cloud",
    "cloud card",
    "cloud cards",
    "star",
    "star card",
    "star cards",
    "*",
    "* card",
    "* cards",
    "dual icon",
    "dual-icon",
    "dual icon card",
    "dual-icon card",
    "dual icon cards",
    "dual-icon cards",
})

UNMIGRATED_LAMB_ICON_TOKENS: FrozenSet[str] = frozenset({
    "lamb icon",
    "lamb icon card",
    "lamb icon cards",
    "bible icon",
    "bible icon card",
    "bible icon cards",
    "skull icon",
    "skull icon card",
    "skull icon cards",
    "grim-reaper icon",
    "grim-reaper icon card",
    "grim-reaper icon cards",
    "grim reaper",
    "grim reaper card",
    "grim reaper cards",
})

UNMIGRATED_ROYAL_TOKENS: FrozenSet[str] = frozenset({
    "royal",
    "royals",
    "royal family",
    "member of any royal family",
    "members of any royal family",
    "royalty (or royal or member of a royal family)",
})

EXCHANGE_CLAUSE_RE = re.compile(r"\bexchange\s+([^.;]+?)\s+(?:with|for)\b", re.IGNORECASE)

SELF_EXCHANGE_SUBJECT_RE = re.compile(
    r"^(?:this\s+(?:card|hero|evil\s+character|character|enhancement|artifact|fortress|site|lost\s+soul)|it)$",
    re.IGNORECASE,
)

MANUAL_ACTIVATION_WINDOW_RE = re.compile(
    r"\b(?:at\s+any\s+time|"
    r"during\s+(?:(?:your|any|each|opponent'?s|a|the)\s+)?(?:turn|preparation\s+phase|prep\s+phase|upkeep|battle\s+phase|discard\s+phase|draw\s+phase)|"
    r"(?:once|twice|three\s+times)\s+per\s+(?:turn|round|game|battle)|"
    r"may\s+be\s+used\s+(?:once|twice|each\s+turn)|"
    r"each\s+(?:turn|round|upkeep)|"
    r"per\s+(?:turn|game|round)|"
    r"place\s+(?:this\s+card\s+)?(?:in|on)\s+(?:a\s+|your\s+|opponent'?s\s+|any\s+)?(?:territory|hero|character|site|fortress|land\s+of\s+redemption|solomon'?s\s+temple)|"
    r"while\s+this\s+card\s+is\s+in\s+(?:your\s+|a\s+)?territory|"
    r"on\s+your\s+turn)\b",
    re.IGNORECASE,
)

COLON_REVEAL_LOOK_RE = re.compile(r"\b(?:reveal|look\s+at)\b[^.;]*:", re.IGNORECASE)

SELF_EXCHANGE_NAME_STOPWORDS: FrozenSet[str] = frozenset({
    "card",
    "cards",
    "hero",
    "heroes",
    "evil",
    "good",
    "character",
    "characters",
    "lost",
    "soul",
    "souls",
    "from",
    "with",
    "into",
    "your",
    "that",
    "this",
})

TERRITORY_RESTRICTED_SELF_EXCHANGE_RE = re.compile(
    r"\b(?:if\s+this\s+card\s+is\s+(?:put\s+)?in\s+your\s+territory|"
    r"while\s+(?:this\s+card\s+is\s+)?in\s+(?:a\s+|your\s+)?territory|"
    r"preparation\s+phase)\b",
    re.IGNORECASE,
)

EXTRA_ORDIR_CARD_TITLE_TOKENS: FrozenSet[str] = frozenset({
    "emperor",
    "son of anak",
    "opponent",
    "capture",
})

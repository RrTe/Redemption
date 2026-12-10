"""Generic parser for Redemption CCG 'X = ...' card Identifier definitions.

Translates printed 'X = # of ...' and 'X is the number of ...' clauses from card
Identifier metadata into canonical DynamicValueCalculation AST nodes with structured
TargetSelectors conforming to Phase 1-5b and ORDIR 7.1.0 invariants.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Tuple

from models.enums.selection_mode import SelectionMode
from models.enums.state_filter import StateFilter
from models.enums.zone import Zone
from models.logic.dynamic_value import DynamicValueCalculation
from models.logic.target_selector import TargetSelector, TargetSelectorBranch

try:
    from utils.target_parser import build_target_selector
    from utils.target_phase5a_helper import promote_phase5a_fields
    from utils.target_phase5b_helper import get_default_ordir_lookup, promote_phase5b_fields
except ImportError:
    from scripts.utils.target_parser import build_target_selector
    from scripts.utils.target_phase5a_helper import promote_phase5a_fields
    from scripts.utils.target_phase5b_helper import get_default_ordir_lookup, promote_phase5b_fields

_X_DEF_RE = re.compile(
    r"(?:\[\s*)?\bX\s*(?:=|is\s+the\s+number\s+of)\s*((?:[^\],;|]|,\s*(?:or|and)\b)+?)"
    r"(?=\s*\]|\s*;|\s*\||\s*,\s*(?!(?:or|and)\b)|$)",
    re.IGNORECASE,
)
_ACTION_EVENT_MARKERS = (
    "banished", "bounced", "underdecked", "shuffled", "resurrected",
    "withdrawn", "returned to hand",
    "discarded by this card", "removed from the game", "cards revealed",
    "turns in territory", "tokens placed", "players who control",
    "draw and/or search abilities", "captured heroes released",
)
_BOOK_REFS: Tuple[Tuple[str, str], ...] = (
    ("zechariah", "Zechariah"), ("revelation", "Revelation"), ("exodus", "Exodus"),
    ("joshua", "Joshua"), ("isaiah", "Isaiah"), ("daniel", "Daniel"),
    ("ruth", "Ruth"), ("genesis", "Genesis"),
)
_CHURCH_TAGS: Tuple[Tuple[str, str], ...] = (
    ("corinth", "Corinth Church"), ("thessalonica", "Thessalonica Church"),
    ("colossae", "Colossae Church"), ("ephesus", "Ephesus Church"),
    ("philippi", "Philippi Church"), ("berea", "Berea Church"),
    ("caesarea", "Caesarea Church"), ("damascus", "Damascus Church"),
    ("ethiopia", "Ethiopia Church"), ("jerusalem", "Jerusalem Church"), ("joppa", "Joppa Church"),
)
_IDENT_PROMOTIONS: Tuple[Tuple[str, str, Optional[str]], ...] = (
    (r"\barmor\s+of\s+god\b", "Armor of God Enhancement", None),
    (r"\bnativity\b", "Nativity Card", None),
    (r"\bpostexilic\b", "Postexilic", None),
    (r"\bsons?\s+of\s+zebedee\b", "Son of Zebedee", "character"),
    (r"\bsons?\s+of\s+jacob\b", "Son of Jacob", "character"),
    (r"\blions?\b", "Lion", "character"),
    (r"\bherods?\b", "Herod", "character"),
    (r"\b(?:thieves|thief)\b", "Thief", "character"),
    (r"\btokens?\b", "Token", None),
    (r"\bmissionar(?:y|ies)\b", "Missionary", "character"),
    (r"\bminor\s+prophets?\b", "Minor Prophet", "character"),
)
_ZONE_PATTERNS: Tuple[Tuple[str, Zone], ...] = (
    (r"\bin\s+(?:opponent's\s+)?banish\s+pile\b", Zone.BANISH_PILE),
    (r"\bin\s+(?:all\s+|your\s+|opponent's\s+)?discard\s+piles?\b", Zone.DISCARD_PILE),
    (r"\bin\s+(?:your\s+|opponent's\s+)?territory\b|\bin\s+this\s+territory\b", Zone.TERRITORY),
    (r"\bin\s+battle\b", Zone.BATTLE),
    (r"\bin\s+hand\b", Zone.HAND),
    (r"\bin\s+(?:a\s+|any\s+)?set[\s-]aside(?:\s+areas?)?\b", Zone.SET_ASIDE),
    (r"\bin\s+(?:the\s+field\s+of\s+)?play\b", Zone.IN_PLAY),
)


def extract_x_clause(identifier_text: str) -> Optional[str]:
    """Extracts the raw 'X = ...' definition phrase from a card Identifier string.

    Args:
        identifier_text: Raw Identifier metadata string from card data.

    Returns:
        Normalized X definition body without leading 'X =' prefix, or None.
    """
    if not identifier_text:
        return None
    m = _X_DEF_RE.search(identifier_text)
    if not m:
        return None
    clause = m.group(1).strip().rstrip(".,;")
    if clause.count("(") > clause.count(")"):
        clause = re.sub(r"\s*\([^)]*$", "", clause).strip()
    elif clause.endswith(")") and clause.count(")") > clause.count("("):
        clause = clause[:-1].strip()
    return clause or None


def _strip_count_prefix(clause: str) -> Tuple[str, Optional[int]]:
    """Removes '# of' / 'the number of' prefixes, trailing glosses, and extracts '(limit N)'."""
    limit_val: Optional[int] = None
    lim_m = re.search(r"\(\s*limit\s+(\d+)\s*\)", clause, re.IGNORECASE)
    if lim_m:
        limit_val = int(lim_m.group(1))
        clause = (clause[:lim_m.start()] + " " + clause[lim_m.end():]).strip()
    cleaned = re.sub(r"^(?:#\s*of|the\s+number\s+of|number\s+of)\s+", "", clause, flags=re.IGNORECASE).strip()
    cleaned = re.sub(r"\s*\([^)]*\)\s*$", "", cleaned).strip()
    return cleaned, limit_val


def _extract_owner_and_scope(phrase: str, default_scope: List[Zone], default_owner: str) -> Tuple[str, str, List[Zone]]:
    """Extracts ownership qualifiers and zone phrases from an X-count target phrase."""
    owner, scopes, low = default_owner, list(default_scope), phrase.lower()
    if re.search(r"\ball\s+players'\b|\ball\s+discard\s+piles\b", low):
        owner = "both"
    elif re.search(r"\beach\s+opponent's\b|\bopponent's\b|\bopponents'\b|\bopponents?\s+controls?\b|\bone\s+opponent\b|\bopponent\s+has\b", low):
        owner = "opponent"
    elif re.search(r"\b(?:your|you\s+control|you\s+own)\b", low):
        owner = "controller"
    elif re.search(r"\bthat\s+player\s+controls?\b", low):
        owner = "target_player"
    elif re.search(r"\btheir\b", low):
        owner = "both"

    cleaned = re.sub(
        r"\b(?:each\s+opponent's|opponent's|opponents'|all\s+players'|your|their|"
        r"that\s+player\s+controls?|you\s+control|you\s+own|opponents?\s+controls?|opponent\s+has)\b",
        "",
        phrase,
        flags=re.IGNORECASE,
    )
    matched_zones: List[Zone] = []
    for pat, zone in _ZONE_PATTERNS:
        if re.search(pat, cleaned, flags=re.IGNORECASE):
            if zone not in matched_zones:
                matched_zones.append(zone)
            cleaned = re.sub(pat, "", cleaned, flags=re.IGNORECASE)
    if matched_zones:
        scopes = matched_zones
    return re.sub(r"\s+", " ", cleaned).strip(" ,.;:"), owner, scopes


def _finalize_inner_selector(payload: Dict[str, Any]) -> TargetSelector:
    """Applies Phase 5a/5b normalization and forces automatic_all without nested count."""
    data = dict(payload)
    data["selection_mode"] = SelectionMode.AUTOMATIC_ALL
    data.pop("count", None)
    data.pop("ref_step", None)
    promote_phase5a_fields(data)
    promote_phase5b_fields(data, ordir_lookup=get_default_ordir_lookup())
    sel = TargetSelector.model_validate(data)
    sel.selection_mode = SelectionMode.AUTOMATIC_ALL
    sel.count = None
    return sel


def _parse_single_x_target(phrase: str, scopes: List[Zone], owner: str) -> TargetSelector:
    """Parses a single X-count target phrase into a canonical TargetSelector."""
    p, low = phrase.strip(), phrase.strip().lower()
    if "redeemed soul" in low:
        return _finalize_inner_selector({"zone_owner": owner, "scope": [Zone.LAND_OF_REDEMPTION], "target_type": "lost_soul"})
    site_m = re.match(r"^(media|samaria)\s+sites?$", low)
    if site_m:
        return _finalize_inner_selector({"zone_owner": owner, "scope": scopes, "target_type": "site", "card_titles": [site_m.group(1).capitalize()]})
    if re.match(r"^bethany\s+heroes?$", low):
        return _finalize_inner_selector({"zone_owner": owner, "scope": scopes, "target_type": "hero", "alignment": "good", "card_titles": ["Bethany"]})

    working, extra_refs, extra_idents, extra_type, extra_meek = p, [], [], None, None
    for pat, label, imp_type in _IDENT_PROMOTIONS:
        if re.search(pat, working, re.IGNORECASE):
            extra_idents.append(label)
            if imp_type and extra_type is None:
                extra_type = imp_type
            working = re.sub(pat, "", working, flags=re.IGNORECASE)
    for tok, ordir_tag in _CHURCH_TAGS:
        if re.search(rf"\b{tok}\b", working, re.IGNORECASE):
            extra_idents.append(ordir_tag)
            working = re.sub(rf"\b{tok}\b", "", working, flags=re.IGNORECASE)
    for tok, ref_name in _BOOK_REFS:
        if re.search(rf"\b{tok}\b", working, re.IGNORECASE):
            extra_refs.append(ref_name)
            working = re.sub(rf"\b{tok}\b", "", working, flags=re.IGNORECASE)
    if re.search(r"\bmeek\b", working, re.IGNORECASE):
        extra_meek = True
        working = re.sub(r"\bmeek\b", "", working, flags=re.IGNORECASE)
    working = re.sub(r"\s+", " ", re.sub(r"\(\s*\)", "", working)).strip()

    sel = (
        build_target_selector(working, "all", default_scope=scopes, default_owner=owner)
        if working
        else TargetSelector(selection_mode=SelectionMode.AUTOMATIC_ALL, zone_owner=owner, scope=scopes, target_type=extra_type or "card")  # type: ignore[arg-type]
    )
    data = sel.model_dump(exclude_none=True)
    data["zone_owner"] = owner
    data["scope"] = [z.value for z in scopes]
    if extra_type and data.get("target_type") in (None, "card"):
        data["target_type"] = extra_type
    if extra_meek is True:
        data["is_meek"] = True
    for key, extras in (("references", extra_refs), ("identifiers", extra_idents)):
        if extras:
            merged = list(data.get(key) or [])
            data[key] = merged + [item for item in extras if item not in merged]
    return _finalize_inner_selector(data)


def _to_branch(sub: TargetSelector) -> TargetSelectorBranch:
    """Converts a finalized TargetSelector into a TargetSelectorBranch without forbidden fields."""
    b_dict = {
        k: v for k, v in sub.model_dump(exclude_none=True).items()
        if k not in ("selection_mode", "count", "ref_step", "any_of") and v not in ([], False)
    }
    return TargetSelectorBranch.model_validate(b_dict)


def parse_x_identifier_calculation(
    identifier_text: str,
    raw_ability_text: str = "",
    limit_val: Optional[int] = None,
) -> Optional[DynamicValueCalculation]:
    """Parses a card's 'X = ...' Identifier clause into a structured DynamicValueCalculation.

    Args:
        identifier_text: Card-level or side-level Identifier metadata string.
        raw_ability_text: Optional ability text to disambiguate owner/context.
        limit_val: Optional explicit limit extracted from the ability clause.

    Returns:
        Populated DynamicValueCalculation with structured selector (for count_cards and
        count_brigades) or specialized DynamicValueSource, or None if no X definition exists.
    """
    raw_clause = extract_x_clause(identifier_text)
    if not raw_clause:
        return None
    body, clause_limit = _strip_count_prefix(raw_clause)
    eff_limit = limit_val if limit_val is not None else clause_limit
    low = body.lower()

    if re.search(r"\b(?:cards?\s+(?:opponent\s+)?drew|cards?\s+drawn\b)", low):
        return DynamicValueCalculation(source="cards_drawn", operation="add", multiplier=1, limit=eff_limit)

    if "brigade" in low and "revealed" in low:
        align = "good" if "good" in low else ("evil" if "evil" in low else None)
        owner = "opponent" if "opponent" in raw_ability_text.lower() else "both"
        sel = _finalize_inner_selector({
            "zone_owner": owner, "scope": [Zone.CONTEXT_SCOPE.value], "target_type": "card",
            "alignment": align, "state_filters": [StateFilter.REVEALED.value],
        })
        return DynamicValueCalculation(source="count_brigades", operation="add", multiplier=1, limit=eff_limit, selector=sel)

    if "set aside with this card" in low:
        sel = _finalize_inner_selector({
            "zone_owner": "controller", "scope": [Zone.SET_ASIDE.value],
            "target_type": "hero" if "hero" in low else "card",
            "alignment": "good" if "hero" in low else None, "state_filters": [StateFilter.SET_ASIDE.value],
        })
        return DynamicValueCalculation(source="count_cards", operation="add", multiplier=1, limit=eff_limit, selector=sel)

    if any(marker in low for marker in _ACTION_EVENT_MARKERS):
        return DynamicValueCalculation(source="card_x_identifier", operation="add", multiplier=1, limit=eff_limit)

    if "brigade" in low:
        cleaned, owner, scopes = _extract_owner_and_scope(body, [Zone.IN_PLAY, Zone.SET_ASIDE], "both")
        align = "good" if "good" in cleaned.lower() else ("evil" if "evil" in cleaned.lower() else None)
        if "on the card put in play" in low:
            scopes, owner = [Zone.BATTLE], "opponent"
        sel = _finalize_inner_selector({"zone_owner": owner, "scope": [z.value for z in scopes], "target_type": "card", "alignment": align})
        return DynamicValueCalculation(source="count_brigades", operation="add", multiplier=1, limit=eff_limit, selector=sel)

    cleaned, owner, scopes = _extract_owner_and_scope(body, [Zone.IN_PLAY, Zone.SET_ASIDE], "both")
    parts = [p.strip() for p in re.split(r"\s*(?:,\s*or|\band/or|\bor)\s+", cleaned, flags=re.IGNORECASE) if p.strip()]
    if len(parts) > 1:
        tail_m = re.search(r"\b(heroes?|evil\s+characters?|characters?|enhancements?|artifacts?|sites?|fortresses?|lost\s+souls?)\b", parts[-1], re.IGNORECASE)
        if tail_m:
            noun_pat = r"\b(?:hero|heroes|character|characters|enhancement|enhancements|artifact|artifacts|site|sites|fortress|fortresses|lost\s+soul|lost\s+souls|musician|musicians|disciple|disciples|angel|angels|pharisee|pharisees|sadducee|sadducees|son|sons)\b"
            for idx in range(len(parts) - 1):
                if not re.search(noun_pat, parts[idx], re.IGNORECASE):
                    parts[idx] = f"{parts[idx]} {tail_m.group(1)}".strip()
        sub_sels = [_parse_single_x_target(part, scopes, owner) for part in parts]
        u_types, u_aligns = {s.target_type for s in sub_sels}, {s.alignment for s in sub_sels}
        sel = TargetSelector(
            selection_mode=SelectionMode.AUTOMATIC_ALL, zone_owner=owner, scope=scopes,  # type: ignore[arg-type]
            target_type=next(iter(u_types)) if len(u_types) == 1 else "card",
            alignment=next(iter(u_aligns)) if len(u_aligns) == 1 else None,
            any_of=[_to_branch(sub) for sub in sub_sels],
        )
    else:
        sel = _parse_single_x_target(cleaned, scopes, owner)
    return DynamicValueCalculation(source="count_cards", operation="add", multiplier=1, limit=eff_limit, selector=sel)

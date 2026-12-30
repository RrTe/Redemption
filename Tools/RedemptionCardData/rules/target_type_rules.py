"""Centralized REG v11.1.0 target_type normalization and validation rules.

Prevents generic 'good/evil [O.T./N.T./Brigade/...] card(s)' clauses from being
over-narrowed to 'hero', 'evil_character', or 'character' in Stage 08/10.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Tuple

from models.enums import ActionVerb, SelectionMode, Zone
from models.logic.target_decomposer import CANONICAL_BOOKS, _BOOK_PATTERN_STR
from models.logic.target_selector import TargetSelector, TargetSelectorBranch

_CHARACTER_ONLY_TARGET_TYPES = frozenset({"hero", "evil_character", "character"})

_NON_TYPE_MOD = (
    r"(?!(?:hero|heroes|character|characters|human|humans|priest|priests|prophet|prophets|"
    r"king|kings|queen|queens|judge|judges|apostle|apostles|disciple|disciples|angel|angels|"
    r"demon|demons|warrior|warriors|pharisee|pharisees|sadducee|sadducees|scribe|scribes|"
    r"enhancement|enhancements|artifact|artifacts|site|sites|fortress|fortresses|"
    r"lost\s+soul|lost\s+souls|covenant|covenants|curse|curses|card|cards)\b)"
    r"[A-Za-z0-9.'/-]+"
)

_DET_PREFIX = (
    r"(?:(?:an?|the|your|own|opponent'?s|opponents'|either|any|each|one|two|three|four|five|six|"
    r"all|x|\d+|up\s+to\s+(?:\d+|x)|another|other)\s+)*"
)

_ALIGN_PREFIX = r"(?P<align>good|evil)(?:\s+(?:or|and)\s+(?P<align2>good|evil|neutral))?"

GOOD_EVIL_CARD_OBJ_RE = re.compile(
    rf"{_DET_PREFIX}{_ALIGN_PREFIX}\s+(?:{_NON_TYPE_MOD}\s+){{0,4}}cards?\b",
    re.IGNORECASE,
)

_CHAR_NOUN_RE = re.compile(
    r"\b(?:hero|heroes|evil\s+characters?|characters?|humans?|priests?|prophets?|kings?|queens?|"
    r"judges?|apostles?|disciples?|angels?|demons?|warriors?|pharisees?|sadducees?|scribes?|"
    r"captives?|seraphs?|cherubim)\b",
    re.IGNORECASE,
)

_PAREN_EXCEPT_RE = re.compile(r"\([^)]*\)", re.IGNORECASE)

_ABIL_ON_CARD_RE = re.compile(
    rf"\babilit(?:y|ies)\s+(?:on|of)\s+{_DET_PREFIX}{_ALIGN_PREFIX}\s+(?:{_NON_TYPE_MOD}\s+){{0,4}}cards?\b",
    re.IGNORECASE,
)

_SOURCE_CARD_RE = re.compile(
    rf"\b(?:from|by)\s+{_DET_PREFIX}{_ALIGN_PREFIX}\s+(?:{_NON_TYPE_MOD}\s+){{0,4}}cards?\b",
    re.IGNORECASE,
)

_SOURCE_CHAR_RE = re.compile(
    rf"\b(?:from|by)\s+[^.;:]*?\b{_CHAR_NOUN_RE.pattern}",
    re.IGNORECASE,
)

_ACTION_VERB_PATTERNS: Dict[str, str] = {
    ActionVerb.TAKE.value: r"(?:take|takes)",
    ActionVerb.DISCARD.value: r"(?:discard|discards)",
    ActionVerb.NEGATE.value: r"(?:negate|negates)",
    ActionVerb.UNDERDECK.value: r"(?:underdeck|underdecks|put\s+on\s+(?:the\s+)?bottom\s+of\s+deck|return\s+to\s+(?:the\s+)?bottom)",
    ActionVerb.TOPDECK.value: r"(?:topdeck|topdecks|put\s+on\s+(?:the\s+)?top\s+of\s+deck|return\s+to\s+(?:the\s+)?top)",
    ActionVerb.BANISH.value: r"(?:banish|banishes|remove\s+from\s+(?:the\s+)?game)",
    ActionVerb.RESERVE.value: r"(?:reserve|reserves)",
    ActionVerb.SEARCH.value: r"(?:search(?:\s+[^.;:()]+?)?\s+for)",
    ActionVerb.PLAY.value: r"(?:play|plays)",
    ActionVerb.SHUFFLE.value: r"(?:shuffle|shuffles)",
    ActionVerb.BOUNCE.value: r"(?:bounce|bounces|return)",
    ActionVerb.PREVENT.value: r"(?:prevent|prevents)",
    ActionVerb.INTERRUPT.value: r"(?:interrupt|interrupts)",
    ActionVerb.REVEAL.value: r"(?:reveal|reveals)",
    ActionVerb.PLACE.value: r"(?:place|places)",
    ActionVerb.DEACTIVATE.value: r"(?:deactivate|deactivates)",
    ActionVerb.WITHDRAW.value: r"(?:withdraw|withdraws|repel|repels|ignore|ignores)",
    ActionVerb.SET_ASIDE.value: r"(?:set\s+aside)",
}

_CLAUSE_SPLIT_RE = re.compile(
    r"(?<!\b[ON])(?<!\b[ON]\.T)\.|(?<=\b[ON]\.T)\.(?=\s+[A-Z])|[;:]+|\s+\bto\s+(?=[a-z])"
)

_ZONE_HINTS: Tuple[Tuple[re.Pattern[str], Zone], ...] = (
    (re.compile(r"\b(?:from|in)\s+(?:a|an|your|opponent'?s|either)?\s*hand\b", re.I), Zone.HAND),
    (re.compile(r"\b(?:from|in)\s+(?:a|an|your|opponent'?s|either)?\s*deck\b", re.I), Zone.DECK),
    (re.compile(r"\b(?:from|in)\s+(?:a|an|your|opponent'?s|either)?\s*reserve\b", re.I), Zone.RESERVE_PILE),
    (re.compile(r"\b(?:from|in)\s+(?:a|an|your|opponent'?s|either)?\s*discard\s+pile\b", re.I), Zone.DISCARD_PILE),
    (re.compile(r"\bin\s+(?:a\s+)?territor(?:y|ies)\b", re.I), Zone.TERRITORY),
    (re.compile(r"\bin\s+battle\b", re.I), Zone.BATTLE),
)


def _norm_enum_val(val: Any) -> str:
    """Extracts lowercase string value from an enum or raw string."""
    if val is None:
        return ""
    return str(getattr(val, "value", val)).strip().lower()


def _alignment_compatible(match: re.Match[str], sel_alignment: str) -> bool:
    """Checks that the matched 'good/evil' phrase does not contradict selector alignment."""
    if not sel_alignment:
        return True
    a1 = (match.group("align") or "").lower()
    a2 = (match.group("align2") or "").lower()
    if a2 in ("good", "evil") and a1 != a2:
        return True
    return a1 == sel_alignment


def _clause_testament(clause: str) -> Optional[str]:
    """Returns 'OT' or 'NT' if the clause explicitly names a testament, else None."""
    if re.search(r"\bo\.t\.|\bold\s+testament\b", clause, re.I):
        return "OT"
    if re.search(r"\bn\.t\.|\bnew\s+testament\b", clause, re.I):
        return "NT"
    return None


def _clause_zone_hints(clause: str) -> set[str]:
    """Extracts explicit zone hints from a single clause."""
    return {z.value for pat, z in _ZONE_HINTS if pat.search(clause)}


def _has_character_only_traits(sel: Any, is_dict: bool) -> bool:
    """Returns True when a selector carries traits that only apply to characters."""
    if is_dict:
        return bool(sel.get("is_human") or sel.get("gender") or sel.get("classes"))
    return bool(getattr(sel, "is_human", None) or getattr(sel, "gender", None) or getattr(sel, "classes", None))


def _should_fix_selector_to_card(
    sel: Any,
    raw_text: str,
    action: str = "",
    is_card_source: bool = False,
) -> bool:
    """Determines whether a selector's target_type was over-narrowed from generic 'card'.

    Args:
        sel: TargetSelector instance or dictionary.
        raw_text: Raw ability text for the owning card side.
        action: Enclosing step action string (e.g. 'take', 'negate').
        is_card_source: True when evaluating a protection_filter.card_sources entry.

    Returns:
        True if target_type is in {'hero', 'evil_character', 'character'} and the
        corresponding clause in raw_text unambiguously refers to 'good/evil ... card(s)'.
    """
    if not raw_text or not sel:
        return False

    is_dict = isinstance(sel, dict)
    target_type = _norm_enum_val(sel.get("target_type") if is_dict else getattr(sel, "target_type", None))
    if target_type not in _CHARACTER_ONLY_TARGET_TYPES:
        return False

    sel_mode = _norm_enum_val(sel.get("selection_mode") if is_dict else getattr(sel, "selection_mode", None))
    if sel_mode == SelectionMode.AUTOMATIC_SELF.value:
        return False

    if _has_character_only_traits(sel, is_dict):
        return False

    sel_align = _norm_enum_val(sel.get("alignment") if is_dict else getattr(sel, "alignment", None))

    if is_card_source:
        m = _SOURCE_CARD_RE.search(raw_text)
        if m and _alignment_compatible(m, sel_align) and not _SOURCE_CHAR_RE.search(raw_text):
            return True
        return False

    targets_abilities = bool(
        sel.get("targets_abilities") or sel.get("ability_target_actions")
        if is_dict
        else getattr(sel, "targets_abilities", False) or getattr(sel, "ability_target_actions", None)
    )
    if targets_abilities:
        m_ab = _ABIL_ON_CARD_RE.search(raw_text)
        if m_ab and _alignment_compatible(m_ab, sel_align):
            return True

    vpat = _ACTION_VERB_PATTERNS.get(_norm_enum_val(action))
    if not vpat:
        return False

    clean_raw = _PAREN_EXCEPT_RE.sub("", raw_text)
    clauses = [c.strip() for c in _CLAUSE_SPLIT_RE.split(clean_raw) if c.strip()]

    verb_card_clauses: List[str] = []
    verb_char_clauses: List[str] = []
    verb_obj_re = re.compile(rf"\b{vpat}(?:\s+and\s+[a-z]+)?\s+{GOOD_EVIL_CARD_OBJ_RE.pattern}", re.IGNORECASE)
    verb_char_re = re.compile(rf"\b{vpat}(?:\s+and\s+[a-z]+)?\s+[^.;:]*?\b{_CHAR_NOUN_RE.pattern}", re.IGNORECASE)

    for clause in clauses:
        m_card = verb_obj_re.search(clause)
        if m_card and _alignment_compatible(m_card, sel_align):
            verb_card_clauses.append(clause)
        if verb_char_re.search(clause):
            verb_char_clauses.append(clause)

    if not verb_card_clauses:
        return False

    if not verb_char_clauses:
        return True

    # Disambiguate when the same verb targets a character in one clause and a generic card in another.
    sel_scope = {
        _norm_enum_val(z)
        for z in ((sel.get("scope") if is_dict else getattr(sel, "scope", None)) or [])
    }
    sel_testament = (sel.get("testament") if is_dict else getattr(sel, "testament", None)) or None

    card_hints = set().union(*(_clause_zone_hints(c) for c in verb_card_clauses))
    char_hints = set().union(*(_clause_zone_hints(c) for c in verb_char_clauses))
    if sel_scope and (sel_scope & card_hints) and not (sel_scope & char_hints):
        return True

    card_testaments = {t for c in verb_card_clauses if (t := _clause_testament(c))}
    char_testaments = {t for c in verb_char_clauses if (t := _clause_testament(c))}
    if sel_testament and sel_testament in card_testaments and sel_testament not in char_testaments:
        return True

    return False


def sanitize_selector_card_target_type(
    sel: Dict[str, Any],
    raw_text: str,
    action: str = "",
    is_card_source: bool = False,
) -> bool:
    """Repairs over-narrowed target_type on a selector dict in Stage 08.

    Args:
        sel: Mutable TargetSelector dictionary.
        raw_text: Combined raw ability text of the owning card/side.
        action: Enclosing step action string.
        is_card_source: True when inside protection_filter.card_sources.

    Returns:
        True if ``sel['target_type']`` was changed to ``'card'``.
    """
    if _should_fix_selector_to_card(sel, raw_text, action=action, is_card_source=is_card_source):
        sel["target_type"] = "card"
        return True
    return False


def sanitize_generic_card_target_types(side_logic: Any, raw_text: str) -> bool:
    """Repairs over-narrowed target_type on a CardSideLogic AST in Stage 10.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text: Combined raw ability text for the card side.

    Returns:
        True if any selector's ``target_type`` was corrected to ``'card'``.
    """
    if not raw_text:
        return False
    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for step in list(getattr(ab, "costs", []) or []) + list(getattr(ab, "effects", []) or []):
            act = _norm_enum_val(getattr(step, "action", None))
            tgt = getattr(step, "target", None)
            if tgt is not None and _should_fix_selector_to_card(tgt, raw_text, action=act):
                tgt.target_type = "card"
                changed = True
            pf = getattr(step, "protection_filter", None)
            if pf is not None:
                for cs in getattr(pf, "card_sources", []) or []:
                    if _should_fix_selector_to_card(cs, raw_text, action=act, is_card_source=True):
                        cs.target_type = "card"
                        changed = True
    return changed


def audit_generic_card_target_types(
    side_logic: Any,
    side_key: str,
    raw_text: str,
    issues: List[str],
) -> None:
    """Validates that no 'good/evil ... card' target remains narrowed to hero/character.

    Args:
        side_logic: Validated CardSideLogic instance.
        side_key: Card side key ('top', 'bottom', 'shared').
        raw_text: Combined raw ability text for the card side.
        issues: Mutable list collecting blocking verification errors.

    Returns:
        None. Appends any detected violations to ``issues``.
    """
    if not raw_text:
        return
    for ab in getattr(side_logic, "abilities", []) or []:
        ab_id = getattr(ab, "ability_id", "unknown")
        for step in list(getattr(ab, "costs", []) or []) + list(getattr(ab, "effects", []) or []):
            act = _norm_enum_val(getattr(step, "action", None))
            tgt = getattr(step, "target", None)
            if tgt is not None and _should_fix_selector_to_card(tgt, raw_text, action=act):
                issues.append(
                    f"Over-narrowed target_type='{tgt.target_type}' for generic card target "
                    f"in '{ab_id}' ({side_key}); expected 'card'"
                )
            pf = getattr(step, "protection_filter", None)
            if pf is not None:
                for cs in getattr(pf, "card_sources", []) or []:
                    if _should_fix_selector_to_card(cs, raw_text, action=act, is_card_source=True):
                        issues.append(
                            f"Over-narrowed protection card_source target_type='{cs.target_type}' "
                            f"in '{ab_id}' ({side_key}); expected 'card'"
                        )


_SENTENCE_SPLIT_RE = re.compile(
    r"(?<!\b[ON])(?<!\b[ON]\.T)\.|(?<=\b[ON]\.T)\.(?=\s+[A-Z])|[;:]+"
)

_SITE_OR_FORTRESS_RE = re.compile(
    r"\b(?:site\s+or\s+(?:(?P<fort_align>good|evil)\s+)?fortress|"
    r"(?:(?P<fort_align2>good|evil)\s+)?fortress\s+or\s+site)\b",
    re.IGNORECASE,
)

_SCRIPTURE_CHAPTER_NOUN_RE = re.compile(
    rf"\b(?P<book>{_BOOK_PATTERN_STR})\s+(?P<chap>\d+(?:\s*[:\-–]\s*\d+)?)\s+"
    r"(?:[a-zA-Z0-9.'-]+\s+){0,2}"
    r"(?P<noun>hero|heroes|evil\s+characters?|characters?|cards?|enhancements?|artifacts?|sites?|fortresses?)\b",
    re.IGNORECASE,
)


def _walk_selectors(sel: Any):
    """Yields a selector and all nested TargetSelector / TargetSelectorBranch objects."""
    if sel is None:
        return
    yield sel
    for branch in getattr(sel, "any_of", None) or []:
        yield from _walk_selectors(branch)
    ub = getattr(sel, "used_by", None)
    if ub is not None and not isinstance(ub, str):
        yield from _walk_selectors(ub)
    excl = getattr(sel, "exclude", None)
    if excl is not None:
        yield from _walk_selectors(excl)
    cnt = getattr(sel, "count", None)
    dyn = getattr(cnt, "dynamic", None) if cnt else None
    if dyn is not None and getattr(dyn, "selector", None) is not None:
        yield from _walk_selectors(dyn.selector)


def sanitize_site_alignment(side_logic: Any) -> bool:
    """Clears invalid 'good'/'evil' alignment on any selector with target_type == 'site'.

    Sites in Redemption are always neutral, so 'good' or 'evil' alignment on a site
    selector causes zero runtime matches.

    Args:
        side_logic: Validated CardSideLogic instance.

    Returns:
        True if any selector's alignment was cleared.
    """
    changed = False

    def _clean(root_sel: Any) -> None:
        nonlocal changed
        for s in _walk_selectors(root_sel):
            tt = _norm_enum_val(getattr(s, "target_type", None))
            al = _norm_enum_val(getattr(s, "alignment", None))
            if tt == "site" and al in ("good", "evil"):
                s.alignment = None
                changed = True

    for ab in getattr(side_logic, "abilities", []) or []:
        _clean(getattr(ab, "trigger_subject", None))
        _clean(getattr(ab, "trigger_source", None))
        _clean(getattr(ab, "trigger_filter", None))
        for cond in getattr(ab, "conditions", []) or []:
            _clean(getattr(cond, "selector", None))
        for cost in getattr(ab, "costs", []) or []:
            _clean(getattr(cost, "target", None))
        for eff in getattr(ab, "effects", []) or []:
            _clean(getattr(eff, "target", None))
            pf = getattr(eff, "protection_filter", None)
            if pf is not None:
                for cs in getattr(pf, "card_sources", []) or []:
                    _clean(cs)
        for mod in getattr(ab, "modifiers", []) or []:
            dyn = getattr(mod, "dynamic", None)
            if dyn is not None:
                _clean(getattr(dyn, "selector", None))
    return changed


def sanitize_site_or_fortress_any_of(side_logic: Any, raw_text: str) -> bool:
    """Expands dropped 'Site or Fortress' targets into explicit any_of site + fortress branches.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text: Combined raw ability text for the card side.

    Returns:
        True if any effect target was expanded into site/fortress any_of branches.
    """
    if not raw_text or not _SITE_OR_FORTRESS_RE.search(raw_text):
        return False

    clauses = [c.strip() for c in _SENTENCE_SPLIT_RE.split(raw_text) if c.strip()]
    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for eff in getattr(ab, "effects", []) or []:
            tgt = getattr(eff, "target", None)
            if tgt is None:
                continue
            tt = _norm_enum_val(getattr(tgt, "target_type", None))
            if tt not in ("site", "fortress"):
                continue
            if getattr(tgt, "any_of", None) or getattr(tgt, "card_titles", None):
                continue
            act = _norm_enum_val(getattr(eff, "action", None))
            verb_pat = _ACTION_VERB_PATTERNS.get(act, re.escape(act))
            matched_fort_align: Optional[str] = None
            has_matching_clause = False
            for cl in clauses:
                if not re.search(rf"\b{verb_pat}\b", cl, re.IGNORECASE):
                    continue
                m_sf = _SITE_OR_FORTRESS_RE.search(cl)
                if m_sf:
                    has_matching_clause = True
                    fa = m_sf.group("fort_align") or m_sf.group("fort_align2")
                    if fa:
                        matched_fort_align = fa.lower()
                    break
            if not has_matching_clause:
                continue
            tgt.target_type = None
            if _norm_enum_val(getattr(tgt, "alignment", None)) in ("good", "evil"):
                tgt.alignment = None
            fort_branch = (
                TargetSelectorBranch(target_type="fortress", alignment=matched_fort_align)
                if matched_fort_align
                else TargetSelectorBranch(target_type="fortress")
            )
            tgt.any_of = [
                TargetSelectorBranch(target_type="site"),
                fort_branch,
            ]
            changed = True
    return changed


def sanitize_missing_scripture_references(side_logic: Any, raw_text: str) -> bool:
    """Recovers missing '<Book> <chapter[-chapter]>' references on targets from raw text.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text: Combined raw ability text for the card side.

    Returns:
        True if any target's ``references`` list was populated.
    """
    if not raw_text:
        return False

    clauses = [c.strip() for c in _SENTENCE_SPLIT_RE.split(raw_text) if c.strip()]
    clause_refs: List[Tuple[str, str]] = []
    for cl in clauses:
        for m in _SCRIPTURE_CHAPTER_NOUN_RE.finditer(cl):
            canon_book = CANONICAL_BOOKS.get(m.group("book").lower())
            if not canon_book:
                continue
            chap = re.sub(r"\s+", "", m.group("chap"))
            clause_refs.append((cl, f"{canon_book} {chap}"))

    if not clause_refs:
        return False

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for eff in getattr(ab, "effects", []) or []:
            tgt = getattr(eff, "target", None)
            if tgt is None:
                continue
            if getattr(tgt, "references", None) or getattr(tgt, "card_titles", None):
                continue
            if _norm_enum_val(getattr(tgt, "target_type", None)) == "lost_soul":
                continue
            act = _norm_enum_val(getattr(eff, "action", None))
            verb_pat = _ACTION_VERB_PATTERNS.get(act, re.escape(act))
            for cl, ref_str in clause_refs:
                if re.search(rf"\b{verb_pat}\b", cl, re.IGNORECASE):
                    tgt.references = [ref_str]
                    changed = True
                    break
    return changed


_CONVERT_TO_MEEK_RE = re.compile(r"\bconvert\b[^.;]*\bto\s+meek\b", re.IGNORECASE)
_CONVERT_SELF_MEEK_RE = re.compile(
    r"\bconvert\s+(?:this\s+card|this\s+hero|this\s+character|it|self)\s+to\s+meek\b",
    re.IGNORECASE,
)

_ACTION_TARGET_OR_PATTERNS: Tuple[Tuple[ActionVerb, re.Pattern[str]], ...] = (
    (
        ActionVerb.ADD_TO_BATTLE,
        re.compile(
            r"\badd\s+(?P<tgt>(?:[^.;]|(?:\b[ON]\.T\.))*?\bor\b(?:[^.;]|(?:\b[ON]\.T\.))*?)\s+to\s+battle\b",
            re.IGNORECASE,
        ),
    ),
    (
        ActionVerb.BAND,
        re.compile(
            r"\bband\s+(?:to\s+)?(?P<tgt>(?:[^.,;]|(?:\b[ON]\.T\.))*?\bor\b(?:[^.,;]|(?:\b[ON]\.T\.))*?)(?:\s+(?:from|in)\s+(?:[^.,;]|(?:\b[ON]\.T\.))+)?(?:\s*,\s*or\s+(?:you|holder|opponent|each\s+player|they|he|she)\b.*)?$",
            re.IGNORECASE,
        ),
    ),
)

_MODAL_CLAUSE_IN_TARGET_RE = re.compile(
    r"\b(?:you\s+may|holder\s+may|opponent\s+may|each\s+player\s+may|discard|take|exchange|banish|draw|search|play|negate|return|put)\b",
    re.IGNORECASE,
)


def sanitize_convert_to_meek(side_logic: Any, raw_text: str) -> bool:
    """Ensures 'convert <target> to meek' steps set target.is_meek = True.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text: Combined raw ability text for the card side.

    Returns:
        True if any convert step was updated with ``is_meek = True``.
    """
    if not raw_text or not _CONVERT_TO_MEEK_RE.search(raw_text):
        return False

    is_self_meek = bool(_CONVERT_SELF_MEEK_RE.search(raw_text))
    convert_steps: List[Any] = []
    for ab in getattr(side_logic, "abilities", []) or []:
        for step in list(getattr(ab, "costs", []) or []) + list(getattr(ab, "effects", []) or []):
            if getattr(step, "action", None) == ActionVerb.CONVERT:
                convert_steps.append(step)

    if not convert_steps:
        return False

    changed = False
    for step in convert_steps:
        tgt = getattr(step, "target", None)
        if len(convert_steps) > 1 and is_self_meek and tgt is not None:
            if getattr(tgt, "selection_mode", None) != SelectionMode.AUTOMATIC_SELF:
                continue
        if tgt is None:
            step.target = TargetSelector(
                selection_mode=SelectionMode.AUTOMATIC_SELF,
                zone_owner="controller",
                scope=[Zone.IN_PLAY, Zone.SET_ASIDE],
                is_meek=True,
            )
            changed = True
        elif getattr(tgt, "is_meek", None) is not True:
            tgt.is_meek = True
            changed = True

    return changed


def sanitize_collapsed_or_character_any_of(side_logic: Any, raw_text: str) -> bool:
    """Splits collapsed '<A> or <B>' character targets (e.g. 'evil Daniel human or a magician') into any_of.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text: Combined raw ability text for the card side.

    Returns:
        True if any target selector was expanded into ``any_of`` branches.
    """
    if not raw_text or " or " not in raw_text.lower():
        return False

    try:
        from scripts.utils.target_parser import build_target_selector
    except ImportError:
        from utils.target_parser import build_target_selector

    clauses = [c.strip() for c in _SENTENCE_SPLIT_RE.split(raw_text) if c.strip()]
    changed = False

    for ab in getattr(side_logic, "abilities", []) or []:
        for eff in getattr(ab, "effects", []) or []:
            tgt = getattr(eff, "target", None)
            if tgt is None or getattr(tgt, "any_of", None):
                continue
            if getattr(tgt, "selection_mode", None) in (
                SelectionMode.AUTOMATIC_SELF,
                SelectionMode.CHAINED_TARGET,
                SelectionMode.CONTEXT_REMAINDER,
            ):
                continue

            # Only repair targets that collapsed conflicting/distinct traits onto one selector.
            has_mixed_traits = bool(
                (getattr(tgt, "is_human", None) is True and getattr(tgt, "identifiers", None))
                or (getattr(tgt, "references", None) and getattr(tgt, "identifiers", None))
                or len(getattr(tgt, "identifiers", None) or []) >= 2
            )
            if not has_mixed_traits:
                continue

            act = getattr(eff, "action", None)
            matched_phrase: Optional[str] = None
            for verb, pat in _ACTION_TARGET_OR_PATTERNS:
                if act != verb:
                    continue
                for cl in clauses:
                    m = pat.search(cl)
                    if m:
                        candidate = m.group("tgt").strip()
                        if _MODAL_CLAUSE_IN_TARGET_RE.search(candidate):
                            continue
                        matched_phrase = candidate
                        break
                if matched_phrase:
                    break

            if not matched_phrase:
                continue

            parsed = build_target_selector(
                matched_phrase,
                "1",
                default_scope=list(tgt.scope) if tgt.scope else None,
            )
            if not parsed.any_of or len(parsed.any_of) < 2:
                continue

            tgt.any_of = parsed.any_of
            tgt.target_type = parsed.target_type
            tgt.alignment = parsed.alignment
            tgt.is_human = parsed.is_human
            tgt.references = list(parsed.references or [])
            tgt.identifiers = list(parsed.identifiers or [])
            tgt.classes = list(parsed.classes or [])
            tgt.brigades = list(parsed.brigades or [])
            tgt.testament = parsed.testament
            tgt.gender = parsed.gender
            changed = True

    return changed


_LOST_SOUL_ACTION_TARGET_RE = re.compile(
    r"\b(?P<verb>play|negate|search\s+for|take)\s+"
    r"(?:(?:a|an|all|any|up\s+to\s+\d+|opponent'?s|your|each)\s+)*"
    r"(?:(?:o\.t\.|n\.t\.|evil|good|meek|neutral)\s+)*"
    r"lost\s+souls?\b",
    re.IGNORECASE,
)

_LOST_SOUL_VERB_MAP: Dict[str, ActionVerb] = {
    "play": ActionVerb.PLAY,
    "negate": ActionVerb.NEGATE,
    "search for": ActionVerb.SEARCH,
    "take": ActionVerb.TAKE,
}

_BOOK_CARD_REF_RE = re.compile(
    rf"\b(?:(?:a|an|the|another|other|unique|generic|good|evil|neutral|human|non-human|male|female|o\.t\.|n\.t\.|warrior|weapon|territory)\s+)+"
    rf"(?P<book>{_BOOK_PATTERN_STR})\s+"
    r"(?:cards?|hero(?:es)?|evil\s+characters?|characters?|enhancements?|artifacts?|sites?|fortresses?|lost\s+souls?|"
    r"humans?|angels?|demons?|priests?|prophets?|kings?|queens?|judges?|disciples?|apostles?)\b",
    re.IGNORECASE,
)

_UNIQUE_GENERIC_OBJECT_RE = re.compile(
    r"\b(?P<verb>exchange(?:\s+this\s+card|\s+[a-z\s']+?)?\s+with|band\s+to|play|take|search(?:\s+[^.;,()]+?)?\s+for|"
    r"place|add|discard|banish|negate|convert|capture|resurrect|reserve|topdeck|underdeck|bounce|put)\s+"
    r"(?:(?:a|an|the|any|one|your|opponent'?s)\s+)?(?P<qual>unique|generic)\s+(?P<obj>[^.;,()]+)",
    re.IGNORECASE,
)

_UNIQUE_GENERIC_VERB_MAP: Dict[str, ActionVerb] = {
    "exchange": ActionVerb.EXCHANGE,
    "band": ActionVerb.BAND,
    "play": ActionVerb.PLAY,
    "take": ActionVerb.TAKE,
    "search": ActionVerb.SEARCH,
    "place": ActionVerb.PLACE,
    "add": ActionVerb.ADD_TO_BATTLE,
    "discard": ActionVerb.DISCARD,
    "banish": ActionVerb.BANISH,
    "negate": ActionVerb.NEGATE,
    "convert": ActionVerb.CONVERT,
    "capture": ActionVerb.CAPTURE,
    "resurrect": ActionVerb.RESURRECT,
    "reserve": ActionVerb.RESERVE,
    "topdeck": ActionVerb.TOPDECK,
    "underdeck": ActionVerb.UNDERDECK,
    "bounce": ActionVerb.BOUNCE,
    "put": ActionVerb.PLACE,
}

_EXCLUDE_BATTLE_HINT_RE = re.compile(r"\(\s*(?:except|other\s+than)[^)]*\bin\s+battle\b", re.IGNORECASE)
_EXCLUDE_YOUR_HINT_RE = re.compile(r"\(\s*(?:except|other\s+than)[^)]*\b(?:your|you\s+control)\b", re.IGNORECASE)
_EXCLUDE_POSSESSIVE_OPP_HINT_RE = re.compile(
    r"\bopponent\b[^.;]*\(\s*(?:except|other\s+than)\s+(?:their|his|her)\b",
    re.IGNORECASE,
)


def sanitize_lost_soul_target_types(
    side_logic: Any,
    raw_text_for_side: str,
    star_raw_text: str = "",
) -> bool:
    """Restores ``target_type='lost_soul'`` when text explicitly targets a Lost Soul.

    Prevents stale AI/merged entries (e.g. ``STAR: Play a Lost Soul from a deck.``
    or ``negate a Lost Soul``) from degrading the target to ``character`` or ``card``.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.
        star_raw_text: Optional dedicated raw Star ability text.

    Returns:
        True if any target_type was corrected, False otherwise.
    """
    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        text = star_raw_text if (getattr(ab, "is_star", False) and star_raw_text) else raw_text_for_side
        if not text:
            continue
        matched_actions = {
            _LOST_SOUL_VERB_MAP[re.sub(r"\s+", " ", m.group("verb").lower())]
            for m in _LOST_SOUL_ACTION_TARGET_RE.finditer(text)
            if re.sub(r"\s+", " ", m.group("verb").lower()) in _LOST_SOUL_VERB_MAP
        }
        if not matched_actions:
            continue
        for eff in getattr(ab, "effects", []) or []:
            if eff.action not in matched_actions:
                continue
            tgt = getattr(eff, "target", None)
            if tgt is None:
                continue
            if tgt.target_type not in ("character", "card"):
                continue
            if tgt.classes or tgt.card_titles or tgt.references or tgt.identifiers or tgt.brigades:
                continue
            tgt.target_type = "lost_soul"
            changed = True
    return changed


def sanitize_book_card_reference_targets(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Promotes canonical Bible book names from ``card_titles`` to ``references``.

    When card text reads e.g. "a Joshua card from deck" and the selector has
    only ``card_titles: ['Joshua']`` with empty ``references``, moves the book
    name into ``references`` and clears title-only ``card_titles`` / ``target_card_ids``.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any selector was normalized, False otherwise.
    """
    if not raw_text_for_side:
        return False
    book_hits = {
        m.group("book").strip().lower(): m.group("book").strip()
        for m in _BOOK_CARD_REF_RE.finditer(raw_text_for_side)
    }
    if not book_hits:
        return False

    canonical_by_low = {b.lower(): b for b in CANONICAL_BOOKS}
    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for step in list(getattr(ab, "costs", []) or []) + list(getattr(ab, "effects", []) or []):
            tgt = getattr(step, "target", None)
            if tgt is None:
                continue
            if tgt.references or len(tgt.card_titles or []) != 1:
                continue
            title_low = tgt.card_titles[0].strip().lower()
            if title_low not in book_hits or title_low not in canonical_by_low:
                continue
            tgt.references = [book_hits[title_low]]
            tgt.card_titles = []
            tgt.target_card_ids = []
            changed = True
    return changed


def sanitize_unique_generic_qualifier(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Propagates ``unique`` (is_generic=False) or ``generic`` (is_generic=True) onto matching targets.

    Only inspects direct action-verb object phrases so conditional clauses like
    ``if used by a unique character`` do not leak onto unrelated effect targets.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any selector's ``is_generic`` field was updated.
    """
    if not raw_text_for_side:
        return False
    low = raw_text_for_side.lower()
    if "unique " not in low and "generic " not in low:
        return False

    verb_quals: Dict[ActionVerb, bool] = {}
    for m in _UNIQUE_GENERIC_OBJECT_RE.finditer(raw_text_for_side):
        prefix = raw_text_for_side[max(0, m.start() - 18):m.start()].lower()
        if re.search(r"\b(?:if|when|whenever|unless|used\s+by)\s+(?:you\s+)?$", prefix):
            continue
        first_word = m.group("verb").strip().split()[0].lower()
        act = _UNIQUE_GENERIC_VERB_MAP.get(first_word)
        if act is None:
            continue
        is_gen = m.group("qual").lower() == "generic"
        if act in verb_quals and verb_quals[act] != is_gen:
            continue
        verb_quals[act] = is_gen

    if not verb_quals:
        return False

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for eff in getattr(ab, "effects", []) or []:
            tgt = getattr(eff, "target", None)
            if tgt is None or tgt.is_generic is not None:
                continue
            if tgt.selection_mode in (
                SelectionMode.AUTOMATIC_SELF,
                SelectionMode.CHAINED_TARGET,
                SelectionMode.CONTEXT_REMAINDER,
            ):
                continue
            if eff.action in verb_quals and tgt.target_type in ("hero", "evil_character", "character", "card"):
                tgt.is_generic = verb_quals[eff.action]
                changed = True
    return changed


def sanitize_exclude_scope_and_owner(
    side_logic: Any,
    raw_text_for_side: str,
) -> bool:
    """Replaces Pydantic default ``controller``/``['battle']`` on ``exclude`` with parent scope/owner.

    When an AI or parser emits a filter-only ``exclude`` dict (e.g.
    ``{"identifiers": ["Token"]}`` or ``{"state_filters": ["first_played_this_turn"]}``)
    without ``zone_owner``/``scope``, ``TargetSelector`` silently fills in
    ``zone_owner='controller'`` and ``scope=['battle']``. This sanitizer inherits
    the parent selector's ``zone_owner`` and ``scope`` unless the exception clause
    itself explicitly specifies ``in battle`` or ``your``.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text_for_side: Combined raw ability text for the side.

    Returns:
        True if any ``exclude`` selector was updated.
    """
    keep_battle = bool(raw_text_for_side and _EXCLUDE_BATTLE_HINT_RE.search(raw_text_for_side))
    keep_controller = bool(raw_text_for_side and _EXCLUDE_YOUR_HINT_RE.search(raw_text_for_side))
    force_opp = bool(raw_text_for_side and _EXCLUDE_POSSESSIVE_OPP_HINT_RE.search(raw_text_for_side))
    changed = False

    def _fix_sel(sel: Any) -> None:
        nonlocal changed
        if sel is None:
            return
        ex = getattr(sel, "exclude", None)
        if ex is not None:
            if ex.zone_owner == "controller" and ex.scope == [Zone.BATTLE]:
                parent_owner = getattr(sel, "zone_owner", None)
                parent_scope = list(getattr(sel, "scope", None) or [])
                if not keep_controller and parent_owner and parent_owner != "controller":
                    ex.zone_owner = parent_owner
                    changed = True
                elif force_opp and parent_owner == "opponent" and not keep_controller:
                    ex.zone_owner = "opponent"
                    changed = True
                if not keep_battle and parent_scope and parent_scope != [Zone.BATTLE]:
                    ex.scope = parent_scope
                    changed = True
        for branch in getattr(sel, "any_of", None) or []:
            _fix_sel(branch)

    for ab in getattr(side_logic, "abilities", []) or []:
        _fix_sel(getattr(ab, "trigger_subject", None))
        _fix_sel(getattr(ab, "trigger_source", None))
        for cond in getattr(ab, "conditions", []) or []:
            _fix_sel(getattr(cond, "selector", None))
        for step in list(getattr(ab, "costs", []) or []) + list(getattr(ab, "effects", []) or []):
            _fix_sel(getattr(step, "target", None))
            pf = getattr(step, "protection_filter", None)
            if pf is not None:
                for cs in getattr(pf, "card_sources", None) or []:
                    _fix_sel(cs)

    return changed


_TYPE_OR_CLASS_DISJUNCTION_RE = re.compile(
    r"\b(?P<t1>artifacts?|enhancements?|curses?|covenants?|sites?|fortresses?|heroes|hero|evil\s+characters?|characters?)\b"
    r"\s+or\s+"
    r"(?:(?:a|an|one)\s+)?"
    r"(?P<c2>weapons?|warriors?|territory(?:\s+class)?)\b",
    re.IGNORECASE,
)

_TYPE_TOKEN_MAP: Dict[str, str] = {
    "artifact": "artifact",
    "artifacts": "artifact",
    "enhancement": "enhancement",
    "enhancements": "enhancement",
    "curse": "curse",
    "curses": "curse",
    "covenant": "covenant",
    "covenants": "covenant",
    "site": "site",
    "sites": "site",
    "fortress": "fortress",
    "fortresses": "fortress",
    "hero": "hero",
    "heroes": "hero",
    "evil character": "evil_character",
    "evil characters": "evil_character",
    "character": "character",
    "characters": "character",
}

_CLASS_TOKEN_MAP: Dict[str, str] = {
    "weapon": "Weapon",
    "weapons": "Weapon",
    "warrior": "Warrior",
    "warriors": "Warrior",
    "territory": "Territory",
    "territory class": "Territory",
}

_REVEAL_DOMINANT_RE = re.compile(
    r"\breveal\s+(?:(?:a|an|one|any|your|opponent'?s)\s+)*(?:(?P<align>good|evil)\s+)?dominants?\b",
    re.IGNORECASE,
)

_REVEAL_CHARACTER_RE = re.compile(
    r"\breveal\s+(?:(?:a|an|one|any|your|opponent'?s)\s+)*(?:(?:good|evil)\s+)?(?:hero|heroes|evil\s+characters?|characters?)\b",
    re.IGNORECASE,
)


def sanitize_type_or_class_any_of(side_logic: Any, raw_text: str) -> bool:
    """Splits AND-collapsed '<card_type> or <class>' targets into explicit any_of branches.

    When raw text reads e.g. ``Artifact or weapon`` and a selector carries both
    ``target_type='artifact'`` and ``classes=['Weapon']`` simultaneously, those
    constraints are logically ANDed and match neither regular Artifacts nor
    regular Weapons. This sanitizer lifts them into ``any_of``.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text: Combined raw ability text for the card side.

    Returns:
        True if any selector was converted into ``any_of`` branches.
    """
    if not raw_text:
        return False

    pairs: List[Tuple[str, str]] = []
    for m in _TYPE_OR_CLASS_DISJUNCTION_RE.finditer(raw_text):
        t_key = re.sub(r"\s+", " ", m.group("t1").strip().lower())
        c_key = re.sub(r"\s+", " ", m.group("c2").strip().lower())
        canon_t = _TYPE_TOKEN_MAP.get(t_key)
        canon_c = _CLASS_TOKEN_MAP.get(c_key)
        if canon_t and canon_c:
            pairs.append((canon_t, canon_c))

    if not pairs:
        return False

    changed = False
    for ab in getattr(side_logic, "abilities", []) or []:
        for step in list(getattr(ab, "costs", []) or []) + list(getattr(ab, "effects", []) or []):
            tgt = getattr(step, "target", None)
            if tgt is None or getattr(tgt, "any_of", None):
                continue
            tt = _norm_enum_val(getattr(tgt, "target_type", None))
            classes = list(getattr(tgt, "classes", None) or [])
            if len(classes) != 1:
                continue
            for canon_t, canon_c in pairs:
                if tt == canon_t and classes[0] == canon_c:
                    tgt.target_type = None
                    tgt.classes = []
                    tgt.any_of = [
                        TargetSelectorBranch(target_type=canon_t),
                        TargetSelectorBranch(classes=[canon_c]),
                    ]
                    changed = True
                    break
    return changed


def sanitize_reveal_dominant_target_type(side_logic: Any, raw_text: str) -> bool:
    """Restores ``target_type='dominant'`` on reveal steps matching 'reveal a [good/evil] Dominant'.

    Args:
        side_logic: Validated CardSideLogic instance.
        raw_text: Combined raw ability text for the card side.

    Returns:
        True if any reveal step's target_type was corrected to ``dominant``.
    """
    if not raw_text:
        return False

    m = _REVEAL_DOMINANT_RE.search(raw_text)
    if not m:
        return False
    if _REVEAL_CHARACTER_RE.search(raw_text):
        return False

    matched_align = (m.group("align") or "").lower() or None
    changed = False

    for ab in getattr(side_logic, "abilities", []) or []:
        for step in list(getattr(ab, "costs", []) or []) + list(getattr(ab, "effects", []) or []):
            if step.action != ActionVerb.REVEAL:
                continue
            tgt = getattr(step, "target", None)
            if tgt is None or getattr(tgt, "any_of", None):
                continue
            if getattr(tgt, "selection_mode", None) == SelectionMode.AUTOMATIC_SELF:
                continue
            if getattr(tgt, "card_titles", None) or getattr(tgt, "identifiers", None) or getattr(tgt, "classes", None):
                continue
            tt = _norm_enum_val(getattr(tgt, "target_type", None))
            if tt not in ("hero", "character", "evil_character", "card", ""):
                continue
            tgt.target_type = "dominant"
            if matched_align and getattr(tgt, "alignment", None) is None:
                tgt.alignment = matched_align
            changed = True
    return changed

"""Generic AST sanitizers for modifier conversion and structured gain payloads."""

from __future__ import annotations

import re
from typing import Optional

from models.enums import ActionVerb, Duration, ModifierType
from models.enums.brigade import ALL_BRIGADES
from models.logic.card_logic import CardSideLogic
from models.logic.modifier import Modifier

# Sorted longest-first so 'Pale Green' matches before 'Green'.
_BRIGADE_NAMES_SORTED = sorted(
    (b for b in ALL_BRIGADES if b != "Multi"),
    key=len,
    reverse=True,
)
_BRIGADE_ALT = "|".join(re.escape(b) for b in _BRIGADE_NAMES_SORTED)

# Stop at sentence-ending punctuation, ignoring abbreviations like 'N.T.' / 'O.T.'
_ABBREV_DOT = r"(?<!\b[A-Z]\.[A-Z])(?<!\b[A-Z])"
_GAIN_CLAUSE_RE = re.compile(
    rf"\bgains?\b((?:[“\"][^”\"]*[”\"]|'(?:[^']|'(?=[a-z]))*'|(?!{_ABBREV_DOT}\.(?:\s|$))[^;])*)",
    re.IGNORECASE,
)
_BRIGADE_WORD_RE = re.compile(rf"\b({_BRIGADE_ALT})\b", re.IGNORECASE)
_ADDITIONAL_BRIGADE_CHOICE_RE = re.compile(
    r"\b(?:two|three|four|\d+|an?)\s+additional\s+brigade\s+colors?\b",
    re.IGNORECASE,
)
_QUOTED_PHRASE_RE = re.compile(r"[“\"]([^”\"]+)[”\"]|'((?:[^']|'(?=[a-z]))+)'")
_GAIN_ABILITY_COLON_RE = re.compile(
    rf"\bgains?\s+(?:the\s+)?ability[,:]?\s*(?:[“\"]([^”\"]+)[”\"]|'((?:[^']|'(?=[a-z]))+)'|((?:(?!{_ABBREV_DOT}\.(?:\s|$))[^;])+))",
    re.IGNORECASE,
)
_GAIN_NAMED_ABILITY_RE = re.compile(
    r"\bgains?\s+([a-z][a-z\s-]{1,25}?)\s+ability\b",
    re.IGNORECASE,
)
_GAIN_SPECIAL_ABILITIES_RE = re.compile(
    r"\bgains?\b[^.;]{0,60}?\b(?:cumulative\s+|special\s+)*abilit(?:y|ies)\b[^.;]*",
    re.IGNORECASE,
)
_NON_GAIN_RULE_TEXT_RE = re.compile(
    r"\b((?:is\s+treated\s+as|counts?\s+as|use\s+as|target\s+[^.;]*?\bas\s+if|"
    r"has\s+initiative|divided\s+by\s+two|negate\s+all\s+non-weapon)[^.;]*)",
    re.IGNORECASE,
)
_ABILITY_VERB_START_RE = re.compile(
    r"^(?:may|protect|heal|draw|take|negate|band|discard|banish|place|play|search|capture|convert|prevent|interrupt)\b",
    re.IGNORECASE,
)
_BRIGADE_CANONICAL_MAP = {b.lower(): b for b in ALL_BRIGADES}


def _has_gain_payload(effect: object) -> bool:
    """Returns True if an ActionEffect already carries a structured gain payload.

    Args:
        effect: ActionEffect instance to inspect.

    Returns:
        True when any granted_* field or stat modifier is populated.
    """
    return any(
        getattr(effect, field, None)
        for field in (
            "granted_brigades",
            "granted_classes",
            "granted_identifiers",
            "granted_alignment",
            "granted_ability",
        )
    ) or (
        getattr(effect, "strength_mod", None) is not None
        or getattr(effect, "toughness_mod", None) is not None
    )


def _is_ability_phrase(text: str) -> bool:
    """Heuristically distinguishes quoted ability sentences from short trait identifiers.

    Args:
        text: Quoted phrase extracted from a gain clause.

    Returns:
        True if the phrase reads like an ability clause rather than a trait name.
    """
    stripped = text.strip()
    if stripped.endswith(".") or stripped.endswith("!"):
        return True
    if _ABILITY_VERB_START_RE.match(stripped) and len(stripped.split()) >= 3:
        return True
    return False


def _extract_quoted_phrases(text: str) -> list[str]:
    """Extracts all quoted substrings from a text fragment in order.

    Args:
        text: Source clause text.

    Returns:
        List of stripped non-empty quoted phrases.
    """
    phrases: list[str] = []
    for match in _QUOTED_PHRASE_RE.finditer(text):
        phrase = (match.group(1) or match.group(2) or "").strip()
        if phrase:
            phrases.append(phrase)
    return phrases


def _match_brigades_in_clause(clause: str) -> list[str]:
    """Returns canonical brigade names mentioned inside a gain clause.

    Args:
        clause: Text following the verb 'gain' / 'gains'.

    Returns:
        Deduplicated list of canonical brigade strings in appearance order.
    """
    found: list[str] = []
    for match in _BRIGADE_WORD_RE.finditer(clause):
        canonical = _BRIGADE_CANONICAL_MAP.get(match.group(1).lower())
        if canonical and canonical not in found:
            found.append(canonical)
    return found


def sanitize_cannot_be_ignored_actions(side_logic: CardSideLogic) -> bool:
    """Converts legacy `action: 'cannot be ignored'` effects into `gain` + modifier.

    Aligns all cards with the canonical modifier pattern (`cannot_be_ignored` with
    `applies_to: 'target_cards'`) per REG p. 32.

    Args:
        side_logic: Parsed CardSideLogic object to normalize in place.

    Returns:
        True if at least one effect or modifier was modified.
    """
    changed = False
    for ability in side_logic.abilities:
        has_cbi_effect = False
        for effect in ability.effects:
            if effect.action == ActionVerb.CANNOT_BE_IGNORED:
                effect.action = ActionVerb.GAIN
                effect.effect_type = "ongoing"
                if effect.duration == Duration.INSTANT:
                    effect.duration = Duration.PERMANENT
                has_cbi_effect = True
                changed = True

        if has_cbi_effect:
            already_present = any(
                m.modifier_type == ModifierType.CANNOT_BE_IGNORED
                for m in ability.modifiers
            )
            if not already_present:
                ability.modifiers.append(
                    Modifier(
                        modifier_type=ModifierType.CANNOT_BE_IGNORED,
                        applies_to="target_cards",
                    )
                )
                changed = True
    return changed


def sanitize_gain_effect_payloads(
    side_logic: CardSideLogic,
    raw_text: str,
    star_raw_text: str = "",
) -> bool:
    """Populates structured `granted_*` fields on bare `action: 'gain'` effects.

    Only acts on `gain` effects that have no ability-level modifiers, no stat
    modifiers (`strength_mod`/`toughness_mod`), and no existing `granted_*` payload.

    Args:
        side_logic: Parsed CardSideLogic object to normalize in place.
        raw_text: Standard Special Ability text for the card side.
        star_raw_text: Optional Star-section Special Ability text.

    Returns:
        True if at least one effect was updated.
    """
    changed = False
    for ability in side_logic.abilities:
        if ability.modifiers:
            continue

        source_text = (star_raw_text if ability.is_star and star_raw_text else raw_text) or ""
        gain_clauses = [m.group(1) for m in _GAIN_CLAUSE_RE.finditer(source_text)]
        combined_gain_clause = " ".join(gain_clauses)

        bare_gains = [
            eff for eff in ability.effects
            if eff.action == ActionVerb.GAIN and not _has_gain_payload(eff)
        ]
        if not bare_gains:
            continue

        # 1. Distribute quoted trait identifiers when an ability splits them across
        # multiple bare gain steps (e.g., `gains "A" and "B"`).
        quoted_in_gain = _extract_quoted_phrases(combined_gain_clause)
        if quoted_in_gain:
            ability_quotes = [q for q in quoted_in_gain if _is_ability_phrase(q)]
            ident_quotes = [q for q in quoted_in_gain if not _is_ability_phrase(q)]

            if ident_quotes and len(bare_gains) >= len(ident_quotes):
                remaining_for_other: list[object] = []
                for idx, eff in enumerate(bare_gains):
                    if idx < len(ident_quotes):
                        # Only assign if no brigade/ident leak already belongs on this step.
                        if not (eff.target and (eff.target.brigades or eff.target.identifiers)):
                            eff.granted_identifiers = [ident_quotes[idx]]
                            changed = True
                        else:
                            remaining_for_other.append(eff)
                    else:
                        remaining_for_other.append(eff)
                if remaining_for_other and len(bare_gains) == len(ident_quotes):
                    bare_gains = remaining_for_other
                elif not remaining_for_other and len(bare_gains) == len(ident_quotes):
                    continue
            elif ability_quotes and len(bare_gains) == 1:
                bare_gains[0].granted_ability = ability_quotes[0]
                changed = True
                continue

        for eff in bare_gains:
            if _has_gain_payload(eff):
                continue

            eff_changed = False
            tgt = eff.target

            # 2. Brigade grants accidentally leaked into target.brigades.
            if tgt and tgt.brigades and combined_gain_clause:
                clause_brigades = _match_brigades_in_clause(combined_gain_clause)
                moved_brigades = [
                    b for b in tgt.brigades
                    if _BRIGADE_CANONICAL_MAP.get(b.lower()) in clause_brigades
                ]
                if moved_brigades:
                    eff.granted_brigades = moved_brigades
                    tgt.brigades = [b for b in tgt.brigades if b not in moved_brigades]
                    eff_changed = True

            # 3. Identifier grants accidentally leaked into target.identifiers.
            if tgt and tgt.identifiers and combined_gain_clause:
                clause_lower = combined_gain_clause.lower()
                moved_idents = [
                    ident for ident in tgt.identifiers
                    if ident.lower() in clause_lower
                ]
                if moved_idents:
                    eff.granted_identifiers = moved_idents
                    tgt.identifiers = [i for i in tgt.identifiers if i not in moved_idents]
                    eff_changed = True

            # 4. Additional brigade color choices (e.g., "two additional brigade colors").
            if not eff.granted_brigades and _ADDITIONAL_BRIGADE_CHOICE_RE.search(combined_gain_clause):
                eff.granted_brigades = ["choice"]
                eff_changed = True

            # 5. Explicit ability grants (quoted or clause after "gains the ability").
            if not eff.granted_ability and not eff.granted_identifiers:
                ab_match = _GAIN_ABILITY_COLON_RE.search(source_text)
                if ab_match:
                    extracted = (ab_match.group(1) or ab_match.group(2) or ab_match.group(3) or "").strip()
                    if extracted:
                        eff.granted_ability = extracted
                        eff_changed = True

            if not eff.granted_ability and not eff.granted_identifiers:
                named_match = _GAIN_NAMED_ABILITY_RE.search(source_text)
                if named_match:
                    eff.granted_ability = named_match.group(1).strip()
                    eff_changed = True

            if not eff.granted_ability and not eff.granted_identifiers and not eff.granted_brigades:
                special_match = _GAIN_SPECIAL_ABILITIES_RE.search(source_text)
                if special_match:
                    eff.granted_ability = special_match.group(0).strip()
                    eff_changed = True

            # 6. Quoted trait/ability fallback when there is a single remaining bare gain.
            if (
                not eff.granted_ability
                and not eff.granted_identifiers
                and not eff.granted_brigades
                and quoted_in_gain
            ):
                phrase = quoted_in_gain[0]
                if _is_ability_phrase(phrase):
                    eff.granted_ability = phrase
                else:
                    eff.granted_identifiers = [phrase]
                eff_changed = True

            # 7. Rule-text fallback for `treated as` / `counts as` / `use as` / etc.
            if not _has_gain_payload(eff):
                rule_match: Optional[re.Match[str]] = _NON_GAIN_RULE_TEXT_RE.search(source_text)
                if rule_match:
                    eff.granted_ability = rule_match.group(1).strip()
                    eff_changed = True

            if eff_changed:
                changed = True

    return changed

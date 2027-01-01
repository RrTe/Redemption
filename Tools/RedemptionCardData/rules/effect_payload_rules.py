"""Generic AST sanitizers for modifier conversion and structured gain payloads."""

from __future__ import annotations

import copy
import re
from typing import Optional

from models.enums import (
    ActionVerb,
    ActivationMode,
    ConditionType,
    Duration,
    ModifierType,
    SelectionMode,
    Zone,
)
from models.enums.brigade import ALL_BRIGADES
from models.logic.card_logic import CardSideLogic
from models.logic.dynamic_value import DynamicValue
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


# Matches the target phrase of a 'protect <target> from ...' clause containing 'other'
# (excluding 'protect abilities on other cards' and 'other player/opponent/than').
_PROTECT_TARGET_OTHER_RE = re.compile(
    r"(?<!\bnegate\s)\bprotect\b(?!\s+abilit(?:y|ies)\b)"
    r"(?:(?!\bfrom\b|[.;]).)*\bother\b(?!\s+(?:player'?s?|opponents?'?|than)\b)"
    r"(?:(?!\bfrom\b|[.;]).)*",
    re.IGNORECASE,
)

# Matches 'reveal/look at [owner] hand: If ...' where the condition applies to the
# follow-up effect after the hand has been revealed unconditionally.
_REVEAL_HAND_COLON_IF_RE = re.compile(
    r"\b(?:reveal|look\s+at)\s+(?:an?\s+)?(?:opponent'?s?|your|their|his|her|target\s+player'?s?)\s+hand\s*:\s*if\b",
    re.IGNORECASE,
)


def sanitize_protect_other_exclude_self(
    side_logic: CardSideLogic,
    raw_text: str,
) -> bool:
    """Sets ``exclude_self=True`` on protect targets whose clause specifies ``other``.

    Why: Phrases like "Protect hand and other evil cards in territory from ..."
    explicitly exclude the source card itself. Matching strictly before ``from``
    avoids false positives on clauses such as "from other Heroes".

    Args:
        side_logic: Parsed CardSideLogic object to normalize in place.
        raw_text: Standard Special Ability text for the card side.

    Returns:
        True if any protect target was updated.
    """
    if not raw_text or not _PROTECT_TARGET_OTHER_RE.search(raw_text):
        return False

    changed = False
    for ability in side_logic.abilities:
        protect_effects = [
            eff
            for eff in ability.effects
            if eff.action == ActionVerb.PROTECT and eff.target is not None
        ]
        if not protect_effects:
            continue
        # If one protect step in a multi-step ability already excludes self
        # (e.g. "other X in territories and Y in set-aside area"), leave the
        # remaining non-self-excluding branches untouched.
        if len(protect_effects) > 1 and any(
            bool(eff.target and eff.target.exclude_self) for eff in protect_effects
        ):
            continue
        for eff in protect_effects:
            tgt = eff.target
            if (
                tgt is not None
                and tgt.selection_mode != SelectionMode.AUTOMATIC_SELF
                and not tgt.exclude_self
            ):
                tgt.exclude_self = True
                changed = True
    return changed


def sanitize_static_ongoing_negate(side_logic: CardSideLogic) -> bool:
    """Converts unconditional continuous negate abilities from manual/instant to static/ongoing.

    Why: Permanent card negates without costs, limits, conditions, or optionality
    (e.g. "Negate opponents' Heroes.") apply continuously while active rather than
    as manually triggered instant effects.

    Args:
        side_logic: Parsed CardSideLogic object to normalize in place.

    Returns:
        True if any ability or effect was updated.
    """
    changed = False
    for ability in side_logic.abilities:
        if (
            ability.activation_mode != ActivationMode.MANUALLY_TRIGGERED
            or ability.is_optional
            or ability.costs
            or ability.conditions
            or any(m.modifier_type == ModifierType.LIMIT for m in (ability.modifiers or []))
            or len(ability.effects) != 1
        ):
            continue
        eff = ability.effects[0]
        if (
            eff.action == ActionVerb.NEGATE
            and eff.target is not None
            and eff.target.selection_mode == SelectionMode.AUTOMATIC_ALL
            and eff.effect_type == "instant"
            and eff.duration == Duration.INSTANT
        ):
            ability.activation_mode = ActivationMode.STATIC
            eff.effect_type = "ongoing"
            eff.duration = Duration.PERMANENT
            changed = True
    return changed


def sanitize_count_comparison_selector_count(side_logic: CardSideLogic) -> bool:
    """Hoists ``selector.count`` bounds onto ``count_comparison`` operator and value.

    Why: Some AI-generated ``count_comparison`` conditions encode "at least 3" as
    ``selector.count.min_value = 3`` with default ``operator == "=="`` and
    ``value = None``. Engines evaluate ``operator`` and ``value`` directly.

    Args:
        side_logic: Parsed CardSideLogic object to normalize in place.

    Returns:
        True if any condition expression was updated.
    """
    changed = False

    def _fix_conditions(conditions: Optional[list]) -> None:
        nonlocal changed
        for cond in conditions or []:
            if (
                cond.condition_type != ConditionType.COUNT_COMPARISON
                or cond.value is not None
                or cond.operator != "=="
                or cond.selector is None
                or cond.selector.count is None
            ):
                continue
            cnt = cond.selector.count
            if cnt.dynamic is not None:
                continue
            if cnt.min_value is not None and cnt.max_value is None and cnt.fixed_value is None:
                cond.operator = ">="
                cond.value = cnt.min_value
                cond.selector.count = None
                changed = True
            elif cnt.max_value is not None and cnt.min_value is None and cnt.fixed_value is None:
                cond.operator = "<="
                cond.value = cnt.max_value
                cond.selector.count = None
                changed = True
            elif cnt.fixed_value is not None and cnt.min_value is None and cnt.max_value is None:
                cond.value = cnt.fixed_value
                cond.selector.count = None
                changed = True

    for ability in side_logic.abilities:
        _fix_conditions(ability.conditions)
        for eff in ability.effects:
            _fix_conditions(eff.conditions)
    return changed


def sanitize_reveal_colon_if_step_conditions(
    side_logic: CardSideLogic,
    raw_text: str,
) -> bool:
    """Moves post-reveal hand conditions from ``ability.conditions`` onto follow-up step 2.

    Why: In Redemption phrasing like "Reveal opponent's hand: If X is at least 3,
    you may take...", revealing the hand always happens first unconditionally; the
    ``if`` clause gates only the subsequent step.

    Args:
        side_logic: Parsed CardSideLogic object to normalize in place.
        raw_text: Standard Special Ability text for the card side.

    Returns:
        True if any condition was relocated to a follow-up effect step.
    """
    if not raw_text or not _REVEAL_HAND_COLON_IF_RE.search(raw_text):
        return False

    changed = False
    for ability in side_logic.abilities:
        if not ability.conditions or len(ability.effects) < 2:
            continue
        first_eff = ability.effects[0]
        if (
            first_eff.action not in (ActionVerb.REVEAL, ActionVerb.LOOK)
            or first_eff.target is None
            or Zone.HAND not in (first_eff.target.scope or [])
        ):
            continue
        expected_owner = first_eff.target.zone_owner
        moved = []
        kept = []
        for cond in ability.conditions:
            sel = cond.selector
            if (
                sel is not None
                and Zone.HAND in (sel.scope or [])
                and (
                    expected_owner not in ("controller", "opponent")
                    or sel.zone_owner == expected_owner
                )
            ):
                moved.append(cond)
            else:
                kept.append(cond)
        if not moved:
            continue
        second_eff = ability.effects[1]
        second_eff.conditions = list(second_eff.conditions or []) + moved
        ability.conditions = kept
        changed = True
    return changed


# Matches an independent sentence beginning a banding action after a period
# (e.g. "You may resurrect a Gospel human Hero. Hero may band to up to 5 Gospel Heroes.").
_INDEPENDENT_BAND_SENTENCE_RE = re.compile(
    r"\.\s+(?:(?:your\s+)?(?:hero|evil\s+character|character|[A-Z][a-zA-Z'-]+)\s+)?may\s+band\s+to\b(?P<rest>[^.;]*)",
    re.IGNORECASE,
)

# Back-references that tie the banding sentence to the preceding step's target.
_DEPENDENT_BAND_BACKREF_RE = re.compile(
    r"\b(?:that|those|it|them|the\s+same)\b",
    re.IGNORECASE,
)


def sanitize_independent_band_step_dependency(
    side_logic: CardSideLogic,
    raw_text: str,
) -> bool:
    """Sets ``dependency='always'`` on independent follow-up ``band`` steps.

    Why: When a card has an optional first sentence (e.g. ``You may resurrect a
    Gospel human Hero.``) followed by a separate, standalone banding sentence
    (e.g. ``Hero may band to up to 5 Gospel Heroes.``) without back-references
    like ``that Hero`` / ``it`` / ``them``, declining the first sentence must
    not skip the independent banding step.

    Args:
        side_logic: Parsed CardSideLogic object to normalize in place.
        raw_text: Standard Special Ability text for the card side.

    Returns:
        True if any ``band`` step's dependency was changed to ``'always'``.
    """
    if not raw_text:
        return False

    has_independent_band = any(
        not _DEPENDENT_BAND_BACKREF_RE.search(m.group("rest") or "")
        for m in _INDEPENDENT_BAND_SENTENCE_RE.finditer(raw_text)
    )
    if not has_independent_band:
        return False

    changed = False
    for ability in side_logic.abilities:
        if ability.costs:
            continue
        effects = ability.effects or []
        for idx in range(1, len(effects)):
            eff = effects[idx]
            if eff.action != ActionVerb.BAND or eff.dependency != "if_previous_successful":
                continue
            if effects[idx - 1].action == ActionVerb.BAND:
                continue
            tgt = eff.target
            if tgt is None:
                continue
            if tgt.selection_mode == SelectionMode.CHAINED_TARGET or tgt.ref_step is not None:
                continue
            eff.dependency = "always"
            changed = True
    return changed


_STAR_NUMBER_WORDS: dict[str, int] = {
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

_STAR_SINGULAR_TOP_BOTTOM_RE = re.compile(
    r"\b(?:the\s+)?(?:top|bottom)\s+card\b",
    re.IGNORECASE,
)

_STAR_SINGULAR_ARTICLE_RE = re.compile(
    r"\b(?:a|an|one)\s+(?:[a-zA-Z0-9.'-]+\s+){0,3}"
    r"(?:card|lost\s+soul|hero|evil\s+character|character|enhancement|artifact|site|fortress|dominant|covenant|curse)\b",
    re.IGNORECASE,
)

_STAR_RANGE_HINT_RE = re.compile(r"\b(?:up\s+to|any\s+number)\b", re.IGNORECASE)


def sanitize_star_ability_counts(
    side_logic: CardSideLogic,
    star_raw_text: str = "",
) -> bool:
    """Repairs leaked counts on ``is_star=True`` abilities using exclusively ``StarAbility`` text.

    Why: AI extraction occasionally leaks range/numeric counts (e.g. ``up to 5``
    or ``up to 3``) from the card's regular ``SpecialAbility`` onto its
    ``StarAbility`` (such as ``Reserve the top card of a deck.`` or
    ``Play a Lost Soul from a deck.``). Evaluating strictly against
    ``star_raw_text`` restores ``fixed_value=1`` for singular targets.

    Args:
        side_logic: Parsed CardSideLogic object to normalize in place.
        star_raw_text: Dedicated raw ``StarAbility`` text (never ``SpecialAbility``).

    Returns:
        True if any star ability step's ``target.count`` was corrected.
    """
    if not star_raw_text:
        return False

    nums_in_star = {int(n) for n in re.findall(r"\b\d+\b", star_raw_text)}
    for word, val in _STAR_NUMBER_WORDS.items():
        if re.search(rf"\b{word}\b", star_raw_text, re.IGNORECASE):
            nums_in_star.add(val)

    has_range_hint = bool(_STAR_RANGE_HINT_RE.search(star_raw_text))
    is_singular_top_bottom = bool(_STAR_SINGULAR_TOP_BOTTOM_RE.search(star_raw_text))
    has_singular_article = bool(_STAR_SINGULAR_ARTICLE_RE.search(star_raw_text))

    changed = False
    for ability in side_logic.abilities:
        if not (ability.is_star or ability.ability_id.lower().startswith("star_")):
            continue
        for step in list(ability.costs or []) + list(ability.effects or []):
            tgt = step.target
            if tgt is None:
                continue
            cnt = tgt.count
            if (
                is_singular_top_bottom
                and not has_range_hint
                and tgt.scope == [Zone.DECK]
                and (
                    cnt is None
                    or cnt.fixed_value != 1
                    or cnt.min_value is not None
                    or cnt.max_value is not None
                )
            ):
                tgt.count = DynamicValue(fixed_value=1)
                changed = True
                continue

            if cnt is None:
                continue

            has_range = cnt.min_value is not None or cnt.max_value is not None
            if has_range and (
                not has_range_hint
                or (cnt.max_value is not None and cnt.max_value not in nums_in_star)
            ):
                if is_singular_top_bottom or (has_singular_article and not nums_in_star):
                    tgt.count = DynamicValue(fixed_value=1)
                    changed = True
                elif len(nums_in_star) == 1:
                    tgt.count = DynamicValue(fixed_value=next(iter(nums_in_star)))
                    changed = True
            elif (
                isinstance(cnt.fixed_value, int)
                and cnt.fixed_value > 1
                and cnt.fixed_value not in nums_in_star
                and (is_singular_top_bottom or (has_singular_article and not nums_in_star))
            ):
                tgt.count = DynamicValue(fixed_value=1)
                changed = True
    return changed


_SENTENCE_SPLIT_FOR_COND_RE = re.compile(
    r"(?<!\b[A-Z]\.[A-Z])(?<!\b[A-Z])\.\s+|!\s+"
)
_SENTENCE_HAS_CONDITIONAL_RE = re.compile(r"\b(?:if|while|when)\b", re.IGNORECASE)
_LEADING_CONDITIONAL_CLAUSE_RE = re.compile(r"^(?:if|while)\b", re.IGNORECASE)
_CONDITIONAL_BACKREF_CLAUSE_RE = re.compile(
    r"^(?:if|while)\s+(?:any|it|they|that|those|so|successful|you\s+do|none|no\s+cards?)\b",
    re.IGNORECASE,
)


def _sentence_contains_action_verb(sentence: str, action: ActionVerb) -> bool:
    """Returns True when ``sentence`` explicitly mentions ``action``'s verb."""
    action_val = action.value if isinstance(action, ActionVerb) else str(action)
    if action == ActionVerb.DISCARD:
        return bool(re.search(r"\bdiscard(?!\s+pile)\b", sentence, re.IGNORECASE))
    pat = re.sub(r"[-_]+", r"[\\s-]+", re.escape(action_val))
    return bool(re.search(rf"\b{pat}\b", sentence, re.IGNORECASE))


def sanitize_split_unconditional_then_conditional_sentences(
    side_logic: CardSideLogic,
    raw_text: str,
) -> bool:
    """Splits a merged ability when sentence 1 is unconditional and sentence 2 starts with ``If/While``.

    Why: When a card has an unconditional first sentence followed by an independent
    conditional sentence (e.g. ``Search discard pile for X. If opponent has drawn 5 or
    more cards this turn, protect this card...``), merging both into one conditional
    ability wrongly gates step 1 behind sentence 2's condition. Splitting produces an
    unconditional first ability and a separate conditional second ability (upgraded to
    ``static`` / ``while_condition`` when the second effect is ongoing).

    Args:
        side_logic: Parsed CardSideLogic object to normalize in place.
        raw_text: Standard Special Ability text for the card side.

    Returns:
        True if a merged ability was split into two independent abilities.
    """
    if not raw_text or len(side_logic.abilities) != 1:
        return False

    sentences = [s.strip() for s in _SENTENCE_SPLIT_FOR_COND_RE.split(raw_text.strip()) if s.strip()]
    if len(sentences) < 2:
        return False

    s0, s1 = sentences[0], sentences[1]
    if _SENTENCE_HAS_CONDITIONAL_RE.search(s0):
        return False
    if not _LEADING_CONDITIONAL_CLAUSE_RE.match(s1):
        return False
    if _CONDITIONAL_BACKREF_CLAUSE_RE.match(s1):
        return False
    if re.search(r"\binstead\b", s1, re.IGNORECASE):
        return False

    ab = side_logic.abilities[0]
    if (
        not ab.conditions
        or ab.costs
        or ab.choice_group
        or ab.trigger_event is not None
        or len(ab.effects) != 2
    ):
        return False

    eff0, eff1 = ab.effects[0], ab.effects[1]
    if (
        eff0.dependency != "always"
        or eff1.dependency != "always"
        or eff0.creates_context_scope
    ):
        return False
    tgt1 = eff1.target
    if tgt1 is not None and (
        tgt1.selection_mode == SelectionMode.CHAINED_TARGET or tgt1.ref_step is not None
    ):
        return False
    if not (
        _sentence_contains_action_verb(s0, eff0.action)
        and _sentence_contains_action_verb(s1, eff1.action)
    ):
        return False

    ab1 = copy.deepcopy(ab)
    ab1.conditions = []
    ab1.effects = [copy.deepcopy(eff0)]
    ab1.effects[0].step = 1

    ab2 = copy.deepcopy(ab)
    action_suffix = eff1.action.value if isinstance(eff1.action, ActionVerb) else str(eff1.action)
    if ab.ability_id.endswith(f"_{action_suffix}"):
        ab2.ability_id = f"{ab.ability_id}_conditional"
    else:
        ab2.ability_id = f"{ab.ability_id}_{action_suffix}"
    ab2.conditions = copy.deepcopy(ab.conditions)
    ab2.effects = [copy.deepcopy(eff1)]
    ab2.effects[0].step = 1
    if str(getattr(ab2.effects[0].effect_type, "value", ab2.effects[0].effect_type)) == "ongoing":
        ab2.activation_mode = ActivationMode.STATIC
        if ab2.effects[0].duration == Duration.PERMANENT:
            ab2.effects[0].duration = Duration.WHILE_CONDITION

    side_logic.abilities = [ab1, ab2]
    return True


_OPTIONAL_MAY_RE = re.compile(r"\bmay\b", re.IGNORECASE)
_INDEPENDENT_OPT_DISALLOWED_START_RE = re.compile(
    r"^(?:if|while|when|after|before|once|unless|otherwise|then|opponent|lost\s+soul'?s)\b",
    re.IGNORECASE,
)
_INDEPENDENT_OPT_BACKREF_RE = re.compile(
    r"\b(?:that|those|it|its|them|their|the\s+same|owner'?s|instead|may\s+then)\b",
    re.IGNORECASE,
)


def _sentence_matches_optional_action(sentence: str, action: ActionVerb) -> bool:
    """Returns True when ``sentence`` expresses ``action``'s verb phrase."""
    if action == ActionVerb.SEARCH:
        return bool(re.search(r"\b(?:search|take)\b", sentence, re.IGNORECASE))
    if action == ActionVerb.BOUNCE:
        return bool(re.search(r"\b(?:bounce|return)\b", sentence, re.IGNORECASE))
    return _sentence_contains_action_verb(sentence, action)


def sanitize_split_independent_optional_sentences(
    side_logic: CardSideLogic,
    raw_text: str,
) -> bool:
    """Splits a single ``is_optional=True`` ability covering two independent optional sentences.

    Why: When a card has two standalone optional sentences (e.g. ``You may resurrect a
    Gospel human Hero. Hero may band to up to 5 Gospel Heroes.``), keeping both steps
    inside one ``is_optional=True`` ability causes declining (or lacking targets for)
    step 1 to skip step 2 as well. Splitting them into two separate ``is_optional=True``
    abilities ensures each optional sentence can be accepted or declined independently.

    Args:
        side_logic: Parsed CardSideLogic object to normalize in place.
        raw_text: Standard Special Ability text for the card side.

    Returns:
        True if at least one merged optional ability was split into two abilities.
    """
    if not raw_text or not side_logic.abilities:
        return False

    sentences = [s.strip() for s in _SENTENCE_SPLIT_FOR_COND_RE.split(raw_text.strip()) if s.strip()]
    if len(sentences) < 2:
        return False

    existing_ids = {ab.ability_id for ab in side_logic.abilities}
    new_abilities = []
    changed = False

    for ab in side_logic.abilities:
        if (
            ab.is_star
            or not ab.is_optional
            or ab.costs
            or ab.choice_group
            or len(ab.effects) != 2
        ):
            new_abilities.append(ab)
            continue

        eff0, eff1 = ab.effects[0], ab.effects[1]
        if (
            eff0.action == eff1.action
            or eff0.dependency != "always"
            or eff1.dependency != "always"
            or eff0.creates_context_scope
        ):
            new_abilities.append(ab)
            continue

        tgt1 = eff1.target
        if tgt1 is not None and (
            tgt1.selection_mode in (SelectionMode.CHAINED_TARGET, SelectionMode.CONTEXT_REMAINDER)
            or tgt1.ref_step is not None
        ):
            new_abilities.append(ab)
            continue

        matched_pair = False
        for i in range(len(sentences) - 1):
            s0, s1 = sentences[i], sentences[i + 1]
            if not (_OPTIONAL_MAY_RE.search(s0) and _OPTIONAL_MAY_RE.search(s1)):
                continue
            if _INDEPENDENT_OPT_DISALLOWED_START_RE.match(s1):
                continue
            if _INDEPENDENT_OPT_BACKREF_RE.search(s1):
                continue
            if (
                _sentence_matches_optional_action(s0, eff0.action)
                and not _sentence_matches_optional_action(s0, eff1.action)
                and _sentence_matches_optional_action(s1, eff1.action)
                and not _sentence_matches_optional_action(s1, eff0.action)
            ):
                matched_pair = True
                break

        if not matched_pair:
            new_abilities.append(ab)
            continue

        ab1 = copy.deepcopy(ab)
        ab1.is_optional = True
        ab1.effects = [copy.deepcopy(eff0)]
        ab1.effects[0].step = 1
        ab1.effects[0].is_optional = False
        ab1.effects[0].optional_by = None

        ab2 = copy.deepcopy(ab)
        action_suffix = eff1.action.value if isinstance(eff1.action, ActionVerb) else str(eff1.action)
        base_id = (
            f"{ab.ability_id}_independent"
            if ab.ability_id.endswith(f"_{action_suffix}")
            else f"{ab.ability_id}_{action_suffix}"
        )
        candidate_id = base_id
        suffix_num = 2
        while candidate_id in existing_ids:
            candidate_id = f"{base_id}_{suffix_num}"
            suffix_num += 1
        existing_ids.add(candidate_id)

        ab2.ability_id = candidate_id
        ab2.is_optional = True
        ab2.effects = [copy.deepcopy(eff1)]
        ab2.effects[0].step = 1
        ab2.effects[0].is_optional = False
        ab2.effects[0].optional_by = None

        new_abilities.extend([ab1, ab2])
        changed = True

    if changed:
        side_logic.abilities = new_abilities
    return changed


_NEXT_PLAYED_IN_BATTLE_RE = re.compile(
    r"\bthe\s+next\b[^.;]*?\bplayed\b[^.;]*?\b(?:this|in)\s+battle\b",
    re.IGNORECASE,
)

_NEXT_BATTLE_INTERCEPT_ACTIONS = frozenset({
    ActionVerb.TOSS,
    ActionVerb.PREVENT,
    ActionVerb.NEGATE,
    ActionVerb.INTERRUPT,
    ActionVerb.DISCARD,
    ActionVerb.BANISH,
    ActionVerb.TOPDECK,
    ActionVerb.UNDERDECK,
    ActionVerb.BOUNCE,
    ActionVerb.CAPTURE,
    ActionVerb.CONVERT,
})


def sanitize_next_played_battle_effect_duration(
    side_logic: CardSideLogic,
    raw_text: str,
) -> bool:
    """Upgrades delayed 'the next <card> played this/in battle' effects to battle-long interceptors.

    Why: Effects targeting "the next <card> played this battle" (often following a
    paid cost or trigger) must linger as active battle interceptors until the end
    of battle rather than resolving instantly against only cards already in battle.

    Args:
        side_logic: Parsed CardSideLogic object to normalize in place.
        raw_text: Standard Special Ability text for the card side.

    Returns:
        True if at least one effect's duration/effect_type was upgraded.
    """
    if not raw_text or not _NEXT_PLAYED_IN_BATTLE_RE.search(raw_text):
        return False

    changed = False
    for ability in side_logic.abilities:
        if ability.is_star:
            continue
        for eff in ability.effects:
            if eff.duration != Duration.INSTANT:
                continue
            if eff.action not in _NEXT_BATTLE_INTERCEPT_ACTIONS:
                continue
            tgt = eff.target
            if tgt is None or tgt.selection_mode != SelectionMode.AUTOMATIC_NEXT:
                continue
            if Zone.DECK in (tgt.scope or []):
                continue
            eff.effect_type = "ongoing"
            eff.duration = Duration.UNTIL_END_OF_BATTLE
            changed = True
    return changed

"""Generic reprint and duplicate-card synchronization rules for Stage 10.

Ensures identical reprints or alternate-print variants sharing normalized title,
SpecialAbility text, Type, Brigade, Stats, and Class inherit missing ``ORDIR``
categories and missing verified ability ASTs without card-specific hardcodes.
"""

from __future__ import annotations

import copy
import re
from collections import defaultdict
from typing import Any, Dict, List, Optional, Set, Tuple

from utils.card_helpers import get_side_field

_NON_SCRIPTURE_CARD_ORDIR_TAGS = frozenset({
    "Cloud Card",
    "Covenant Card",
    "Curse Card",
    "Duplicate Card",
    "Gospel Card",
    "Star Card",
})

_TRIVIAL_ABILITY_TEXTS = frozenset({
    "",
    "-",
    "has no special ability",
    "meek",
    "meek (has no special ability)",
    "n/a",
    "no special ability",
    "none",
})

_BRACKET_BLOCK_RE = re.compile(r"\([^)]*\)|\[[^\]]*\]")
_PUNCT_TO_SPACE_RE = re.compile(r"[,.:;!?'\"]+")
_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
_WHITESPACE_RE = re.compile(r"\s+")

# Trailing visual/print disambiguation suffixes used on alternate-art/group reprints.
_VARIANT_SUFFIX_RES = (
    re.compile(
        r"\s+-\s+(?:(?:dark|light)\s+)?(?:black|blue|brown|gold|gray|green|grey|orange|purple|red|silver|white|yellow)"
        r"\s+background$",
        re.IGNORECASE,
    ),
    re.compile(r"\s+-\s+group\s+of\s+\d+$", re.IGNORECASE),
    # Punctuation normalization converts '8:3-4' into '8 3-4' before suffix stripping.
    re.compile(r"\s+-\s+(?:i{1,3}\s+)?[a-z]+\s+\d+\s+\d+(?:-\d+)?$", re.IGNORECASE),
)


def is_reference_dependent_ordir_tag(tag: str) -> bool:
    """Returns True when an ORDIR tag denotes a Scripture book/passage category.

    Why: Identical reprints (e.g. promo vs. starter prints) can carry different
    Bible references. Copying book tags across mismatched references corrupts
    deck-building and in-game book-card selectors.

    Args:
        tag: Canonical ORDIR category string.

    Returns:
        True if the tag ends with ' Card' and is not a card-type/meta category.
    """
    cleaned = (tag or "").strip()
    return cleaned.endswith(" Card") and cleaned not in _NON_SCRIPTURE_CARD_ORDIR_TAGS


def normalize_reprint_title(name: str, *, strip_variant_suffix: bool = False) -> str:
    """Normalizes a card title for reprint equivalence matching.

    Strips bracketed/parenthetical set and print qualifiers, harmonizes internal
    punctuation (e.g. commas like 'Pharaoh, Ramses II' vs. 'Pharaoh Ramses II'),
    and optionally strips generic alternate-art/group suffixes.

    Args:
        name: Raw card or side name.
        strip_variant_suffix: When True, removes trailing background/group/verse
            disambiguation suffixes after stripping brackets.

    Returns:
        Lowercase single-spaced normalized title string.
    """
    base = _BRACKET_BLOCK_RE.sub(" ", str(name or ""))
    base = base.replace("’", "'").replace("‘", "'").replace("“", '"').replace("”", '"')
    base = _PUNCT_TO_SPACE_RE.sub(" ", base.lower())
    base = _WHITESPACE_RE.sub(" ", base).strip()
    if strip_variant_suffix:
        for pat in _VARIANT_SUFFIX_RES:
            base = pat.sub("", base).strip()
    return base


def normalize_reprint_text(text: str) -> str:
    """Normalizes SpecialAbility text by collapsing whitespace and lowercasing.

    Args:
        text: Raw SpecialAbility string.

    Returns:
        Normalized ability text string.
    """
    return _WHITESPACE_RE.sub(" ", str(text or "").strip()).lower()


def normalize_reprint_reference(ref: str) -> str:
    """Normalizes a Scripture reference string for exact-reference comparison.

    Args:
        ref: Raw Reference field (e.g. 'Exodus 6:13').

    Returns:
        Lowercase alphanumeric normalized reference string.
    """
    return _NON_ALNUM_RE.sub(" ", str(ref or "").lower()).strip()


def _get_real_side_keys(card: Dict[str, Any]) -> List[str]:
    """Returns concrete side keys present on a card dictionary.

    Args:
        card: Extended card dictionary.

    Returns:
        List of non-'shared' dict side keys, or ['shared']/['top'] fallback.
    """
    sides = card.get("CardSides") or {}
    real = [k for k, v in sides.items() if k != "shared" and isinstance(v, dict)]
    if real:
        return real
    if isinstance(sides.get("shared"), dict):
        return ["shared"]
    return ["top"]


def _build_side_signature(
    card: Dict[str, Any],
    side_key: str,
    *,
    strip_variant_suffix: bool,
) -> Optional[Tuple[str, str, str, str, str, str, str]]:
    """Builds a reprint identity tuple for a single card side.

    Args:
        card: Extended card dictionary.
        side_key: Side key to inspect ('top', 'bottom', 'shared', etc.).
        strip_variant_suffix: Whether to strip alternate-art/group suffixes.

    Returns:
        Tuple of normalized (title, special_ability, type, brigade, strength,
        toughness, class), or None when title or type is empty.
    """
    title = normalize_reprint_title(
        get_side_field(card, side_key, "Name", default=""),
        strip_variant_suffix=strip_variant_suffix,
    )
    card_type = str(get_side_field(card, side_key, "Type", default="") or "").strip()
    if not title or not card_type:
        return None
    sa = normalize_reprint_text(get_side_field(card, side_key, "SpecialAbility", default=""))
    brigade = str(get_side_field(card, side_key, "Brigade", default="") or "").strip()
    strength = str(get_side_field(card, side_key, "Strength", default="") or "").strip()
    toughness = str(get_side_field(card, side_key, "Toughness", default="") or "").strip()
    cls = str(get_side_field(card, side_key, "Class", default="") or "").strip()
    return (title, sa, card_type, brigade, strength, toughness, cls)


def build_reprint_signature(
    card: Dict[str, Any],
    *,
    strip_variant_suffix: bool = False,
) -> Optional[Tuple[Tuple[str, str, str, str, str, str, str], ...]]:
    """Builds a full-card reprint signature across all concrete card sides.

    Args:
        card: Extended card dictionary.
        strip_variant_suffix: Whether to strip alternate-art/group suffixes.

    Returns:
        Tuple of per-side signatures in sorted side-key order, or None if invalid.
    """
    side_keys = sorted(_get_real_side_keys(card))
    parts: List[Tuple[str, str, str, str, str, str, str]] = []
    for sk in side_keys:
        sig = _build_side_signature(card, sk, strip_variant_suffix=strip_variant_suffix)
        if sig is None:
            return None
        parts.append(sig)
    return tuple(parts) if parts else None


def _select_inherited_ordir(
    recipient: Dict[str, Any],
    donors: List[Dict[str, Any]],
) -> List[str]:
    """Selects safe ORDIR categories to inherit from matching reprint donors.

    Why: When donors share the recipient's exact normalized Scripture reference,
    non-scripture tags are unioned and scripture tags are intersected (so noisy
    multi-reference promo donors cannot leak unrelated book tags when cleaner
    same-reference prints exist). Without a matching reference, only
    non-scripture tags are inherited.

    Args:
        recipient: Card dictionary currently missing ORDIR entries.
        donors: Candidate reprint cards with non-empty ORDIR lists.

    Returns:
        Sorted list of inherited ORDIR category strings.
    """
    rec_ref = normalize_reprint_reference(recipient.get("Reference", ""))
    same_ref_donors = (
        [d for d in donors if normalize_reprint_reference(d.get("Reference", "")) == rec_ref]
        if rec_ref
        else []
    )
    pool = same_ref_donors if same_ref_donors else donors

    non_scripture: Set[str] = set()
    scripture_sets: List[Set[str]] = []
    for donor in pool:
        d_tags = {str(t).strip() for t in (donor.get("ORDIR") or []) if str(t).strip()}
        non_scripture.update(t for t in d_tags if not is_reference_dependent_ordir_tag(t))
        if same_ref_donors:
            s_tags = {t for t in d_tags if is_reference_dependent_ordir_tag(t)}
            if s_tags:
                scripture_sets.append(s_tags)

    inherited = set(non_scripture)
    if same_ref_donors and scripture_sets:
        common_scripture = set.intersection(*scripture_sets)
        if common_scripture:
            inherited.update(common_scripture)
        else:
            # Fallback to the cleanest same-ref donor with the fewest book tags.
            cleanest = min(scripture_sets, key=lambda st: (len(st), sorted(st)))
            inherited.update(cleanest)

    return sorted(inherited)


def sync_reprint_ordir(cards: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Populates empty ORDIR arrays from identical reprint/variant donor cards.

    Mutates ``cards`` in place by filling both ``card['ORDIR']`` and each concrete
    side's ``ORDIR`` list when a matching donor with non-empty ORDIR exists.

    Args:
        cards: List of extended card dictionaries.

    Returns:
        Summary dict with ``ordir_inherited_cards`` count and
        ``ordir_inherited_ids`` list.
    """
    strict_donors: Dict[Tuple[Any, ...], List[Dict[str, Any]]] = defaultdict(list)
    variant_donors: Dict[Tuple[Any, ...], List[Dict[str, Any]]] = defaultdict(list)

    for card in cards:
        if not (card.get("ORDIR") or []):
            continue
        s_sig = build_reprint_signature(card, strip_variant_suffix=False)
        if s_sig is not None:
            strict_donors[s_sig].append(card)
        v_sig = build_reprint_signature(card, strip_variant_suffix=True)
        # Require non-empty ability text for suffix-stripped matching to avoid vanilla collisions.
        if v_sig is not None and any(part[1] for part in v_sig):
            variant_donors[v_sig].append(card)

    inherited_ids: List[str] = []
    for card in cards:
        if card.get("ORDIR"):
            continue
        cid = str(card.get("Id", "")).strip()
        donors: List[Dict[str, Any]] = []
        s_sig = build_reprint_signature(card, strip_variant_suffix=False)
        if s_sig is not None and s_sig in strict_donors:
            donors = [d for d in strict_donors[s_sig] if str(d.get("Id", "")).strip() != cid]
        if not donors:
            v_sig = build_reprint_signature(card, strip_variant_suffix=True)
            if v_sig is not None and any(part[1] for part in v_sig) and v_sig in variant_donors:
                donors = [d for d in variant_donors[v_sig] if str(d.get("Id", "")).strip() != cid]
        if not donors:
            continue

        inherited = _select_inherited_ordir(card, donors)
        if not inherited:
            continue

        card["ORDIR"] = list(inherited)
        sides = card.get("CardSides") or {}
        for sk in _get_real_side_keys(card):
            if sk in sides and isinstance(sides[sk], dict):
                sides[sk]["ORDIR"] = list(inherited)
        inherited_ids.append(cid)

    return {
        "ordir_inherited_cards": len(inherited_ids),
        "ordir_inherited_ids": inherited_ids,
    }


def _side_has_logic(side_dict: Optional[Dict[str, Any]]) -> bool:
    """Returns True if a card-logic side dict contains abilities or modifiers."""
    if not isinstance(side_dict, dict):
        return False
    return bool(side_dict.get("abilities") or side_dict.get("modifiers"))


def sync_reprint_abilities(
    verified_map: Dict[str, Dict[str, Any]],
    ext_cards: List[Dict[str, Any]],
    *,
    excluded_ids: Optional[Set[str]] = None,
) -> Dict[str, Any]:
    """Inherits missing verified ability AST sides from identical reprint donors.

    Targets cards with non-trivial printed ``SpecialAbility`` text whose verified
    logic side is absent or contains neither abilities nor modifiers, skipping any
    card ID explicitly listed in ``excluded_ids`` (e.g. verifier rejections).

    Args:
        verified_map: Mapping of card_id to exported card logic payload.
        ext_cards: Canonical extended card list.
        excluded_ids: Optional set of card IDs that must not be synthesized.

    Returns:
        Summary dict with ``abilities_inherited_cards`` count and
        ``abilities_inherited_ids`` list.
    """
    skip_ids = excluded_ids or set()
    strict_donors: Dict[Tuple[Any, ...], List[Tuple[Dict[str, Any], Dict[str, Any]]]] = defaultdict(list)

    for card in ext_cards:
        cid = str(card.get("Id", "")).strip()
        logic = verified_map.get(cid)
        if not cid or not logic:
            continue
        sides = logic.get("sides") or {}
        if not any(_side_has_logic(s) for s in sides.values()):
            continue
        sig = build_reprint_signature(card, strip_variant_suffix=False)
        if sig is not None:
            strict_donors[sig].append((card, logic))

    inherited_ids: List[str] = []
    for card in ext_cards:
        cid = str(card.get("Id", "")).strip()
        if not cid or cid in skip_ids:
            continue
        sig = build_reprint_signature(card, strip_variant_suffix=False)
        if sig is None or sig not in strict_donors:
            continue

        # Identify sides with non-trivial raw text that lack logic.
        real_keys = _get_real_side_keys(card)
        logic = verified_map.get(cid)
        logic_sides = (logic.get("sides") or {}) if logic else {}
        missing_sides: List[Tuple[str, str]] = []
        for sk in real_keys:
            raw_sa = normalize_reprint_text(get_side_field(card, sk, "SpecialAbility", default=""))
            if raw_sa in _TRIVIAL_ABILITY_TEXTS:
                continue
            target_key = "top" if sk == "shared" else sk
            if not _side_has_logic(logic_sides.get(target_key)) and not _side_has_logic(logic_sides.get(sk)):
                missing_sides.append((sk, target_key))
        if not missing_sides:
            continue

        donor_logic = next(
            (dl for dc, dl in strict_donors[sig] if str(dc.get("Id", "")).strip() != cid),
            None,
        )
        if donor_logic is None:
            continue
        donor_sides = donor_logic.get("sides") or {}

        copied_any = False
        for sk, target_key in missing_sides:
            d_side = donor_sides.get(target_key) or donor_sides.get(sk)
            if not _side_has_logic(d_side):
                continue
            if logic is None:
                logic = {
                    "card_id": cid,
                    "card_name": str(get_side_field(card, "top", "Name", default="") or ""),
                    "set": str(card.get("OfficialSet", "") or ""),
                    "sides": {},
                }
                verified_map[cid] = logic
                logic_sides = logic["sides"]
            logic_sides[target_key] = copy.deepcopy(d_side)
            copied_any = True

        if copied_any:
            inherited_ids.append(cid)

    return {
        "abilities_inherited_cards": len(inherited_ids),
        "abilities_inherited_ids": inherited_ids,
    }

"""Card title to canonical card ID resolution module.

Provides REG v11.1.0-compliant linking between human-readable card titles
(e.g., 'Nadab') and static Coliseum card IDs, enforcing strict word boundaries
to prevent false positive matches like 'Amminadab' for 'Nadab'.
"""

from __future__ import annotations

import re
from typing import Dict, List, Set, Any
try:
    from utils.card_helpers import get_card_name
except ImportError:
    from scripts.utils.card_helpers import get_card_name


class CardLinker:
    """Indexes cards from the canonical database and resolves card titles to IDs."""

    def __init__(self, cards: List[Dict[str, Any]]) -> None:
        """Initializes linker with pre-indexed card entries.

        Args:
            cards: List of raw or extended card dicts from the database.
        """
        self.cards: List[Dict[str, Any]] = cards
        self._index: List[tuple[str, str, List[str]]] = []
        self._non_char_ids: Set[str] = set()
        self._build_index()

    @staticmethod
    def _is_character_card(card: Dict[str, Any]) -> bool:
        """Determines whether a card entry represents a character (Hero / Evil Character)."""
        is_char = card.get("IsCharacter")
        if isinstance(is_char, bool):
            return is_char
        sides = card.get("CardSides", {})
        side_types = [
            str(sv.get("Type") or "").strip().lower()
            for sv in sides.values()
            if isinstance(sv, dict) and sv.get("Type")
        ]
        if not side_types:
            return True
        return any(
            t in ("hero", "evil character", "character", "dual")
            or "hero" in t
            or "evil character" in t
            for t in side_types
        )

    def _build_index(self) -> None:
        """Extracts and normalizes card names and side names for fast lookup."""
        for c in self.cards:
            cid = str(c.get("Id", "")).strip()
            if not cid:
                continue

            names: Set[str] = set()
            primary = get_card_name(c)
            if primary:
                names.add(primary)

            sides = c.get("CardSides", {})
            for side_val in sides.values():
                if isinstance(side_val, dict):
                    s_name = side_val.get("Name")
                    if s_name:
                        names.add(s_name)

            # Strip trailing edition/set qualifiers: e.g. "(GoC)", "[Promo]"
            clean_names = [
                re.sub(r"\s*[\(\[].*?[\)\]]", "", n).strip()
                for n in names if n
            ]
            self._index.append((cid, primary, clean_names))
            if not self._is_character_card(c):
                self._non_char_ids.add(cid)

    def resolve_title(self, target_title: str, character_only: bool = False) -> List[str]:
        """Resolves a single card title to all matching canonical card IDs.

        Follows REG v11.1.0 rules:
        - Matches exact full name (case-insensitive)
        - Matches whole-word boundary (\\bName\\b)
        - Rejects partial substrings (e.g., 'Amminadab' for 'Nadab')

        Args:
            target_title: Card or character name referenced in ability text.
            character_only: When True, excludes non-character cards (e.g., Enhancements,
                Artifacts, Fortresses, Covenants) from the resolved IDs.

        Returns:
            List of unique matching card IDs, sorted deterministically.
        """
        title_clean = target_title.strip()
        if not title_clean:
            return []

        matched_ids = self._match_exact_title(title_clean)
        if not matched_ids:
            # Retry after stripping trailing edition/set qualifiers, e.g. "(CoW AB)", "[IR]"
            stripped = re.sub(r"(?:\s*[\(\[].*?[\)\]])+$", "", title_clean).strip()
            if stripped and stripped != title_clean and len(stripped) >= 3:
                matched_ids = self._match_exact_title(stripped)

        if character_only and self._non_char_ids:
            matched_ids = {cid for cid in matched_ids if cid not in self._non_char_ids}

        return sorted(matched_ids)

    def _match_exact_title(self, title_clean: str) -> Set[str]:
        """Matches a normalized title string with strict whole-word boundaries.

        Args:
            title_clean: Stripped card title to match.

        Returns:
            Set of matching canonical card IDs.
        """
        pattern = re.compile(rf"(?<!\w){re.escape(title_clean)}(?!\w)", re.IGNORECASE)
        matched_ids: Set[str] = set()
        for cid, _, clean_names in self._index:
            for name in clean_names:
                if pattern.search(name):
                    matched_ids.add(cid)
                    break
        return matched_ids

    def resolve_titles(self, target_titles: List[str], character_only: bool = False) -> List[str]:
        """Resolves multiple card titles and returns unified list of matching IDs.

        Args:
            target_titles: List of referenced card titles.
            character_only: When True, excludes non-character cards from matches.

        Returns:
            List of unique matching card IDs.
        """
        all_ids: Set[str] = set()
        for title in target_titles:
            all_ids.update(self.resolve_title(title, character_only=character_only))
        return sorted(all_ids)


TITLE_SUBSTRING_PATTERNS: Dict[str, List[str]] = {
    "snare in the title": ["Snare"],
    "trumpet or trumpets in the title": ["Trumpet", "Trumpets"],
    "trumpet or censer in the title": ["Trumpet", "Censer"],
    "'false' in the title": ["False"],
    "false in the title": ["False"],
    "ship in the title": ["Ship"],
}


def _link_selector_targets(sel: Any, linker: CardLinker) -> None:
    """Recursively resolves card_titles and title-substring patterns, clearing group target_card_ids."""
    if not sel:
        return

    idents = list(getattr(sel, "identifiers", None) or [])
    if idents:
        titles = list(getattr(sel, "card_titles", None) or [])
        kept_idents: List[str] = []
        changed = False
        for ident in idents:
            low = str(ident).strip().lower()
            if low in TITLE_SUBSTRING_PATTERNS:
                for tok in TITLE_SUBSTRING_PATTERNS[low]:
                    if tok not in titles:
                        titles.append(tok)
                changed = True
            else:
                kept_idents.append(ident)
        if changed:
            sel.card_titles = titles
            sel.identifiers = kept_idents

    if getattr(sel, "card_titles", None):
        tt_raw = getattr(sel, "target_type", None)
        tt_str = str(getattr(tt_raw, "value", tt_raw) or "").strip().lower()
        char_only = tt_str in ("hero", "evil_character", "character")
        sel.target_card_ids = linker.resolve_titles(sel.card_titles, character_only=char_only)
    elif hasattr(sel, "target_card_ids") and getattr(sel, "target_card_ids", None) is not None:
        sel.target_card_ids = [] if type(sel).__name__ == "TargetSelector" else None

    for branch in getattr(sel, "any_of", None) or []:
        _link_selector_targets(branch, linker)
    ub = getattr(sel, "used_by", None)
    if ub is not None and not isinstance(ub, str):
        _link_selector_targets(ub, linker)
    excl = getattr(sel, "exclude", None)
    if excl is not None:
        _link_selector_targets(excl, linker)
    cnt = getattr(sel, "count", None)
    dyn = getattr(cnt, "dynamic", None) if cnt else None
    if dyn and getattr(dyn, "selector", None):
        _link_selector_targets(dyn.selector, linker)


def _link_stat_mod_targets(mod: Any, linker: CardLinker) -> None:
    """Resolves card_titles inside a DynamicValue stat modifier selector, if present."""
    dyn = getattr(mod, "dynamic", None) if mod else None
    if dyn and getattr(dyn, "selector", None):
        _link_selector_targets(dyn.selector, linker)


def link_side_logic_targets(side_logic: Any, linker: CardLinker) -> None:
    """Populates target_card_ids for all card_titles found in AST conditions, costs, and effects.

    Args:
        side_logic: CardSideLogic instance.
        linker: Pre-indexed CardLinker instance.
    """
    for ab in getattr(side_logic, "abilities", []):
        _link_selector_targets(getattr(ab, "trigger_subject", None), linker)
        _link_selector_targets(getattr(ab, "trigger_source", None), linker)
        _link_selector_targets(getattr(ab, "trigger_filter", None), linker)
        for cond in getattr(ab, "conditions", []):
            _link_selector_targets(getattr(cond, "selector", None), linker)
        for cost in getattr(ab, "costs", []):
            _link_selector_targets(getattr(cost, "target", None), linker)
            _link_stat_mod_targets(getattr(cost, "strength_mod", None), linker)
            _link_stat_mod_targets(getattr(cost, "toughness_mod", None), linker)
        for eff in getattr(ab, "effects", []):
            _link_selector_targets(getattr(eff, "target", None), linker)
            _link_stat_mod_targets(getattr(eff, "strength_mod", None), linker)
            _link_stat_mod_targets(getattr(eff, "toughness_mod", None), linker)
            pf = getattr(eff, "protection_filter", None)
            if pf:
                for cs in getattr(pf, "card_sources", []):
                    _link_selector_targets(cs, linker)


def normalize_chained_targets(side_logic: Any) -> List[str]:
    """Ensures chained targets have valid ref_step and inherit non-controller zone_owner.

    Why: Follow-up steps created with ``selection_mode='chained_target'`` often
    omit ``zone_owner``, causing TargetSelector's default ``'controller'`` to
    override an opponent/either/both owner established by the referenced step.

    Args:
        side_logic: CardSideLogic instance.

    Returns:
        List of error descriptions for ambiguous chained targets requiring LLM retry.
    """
    from models.enums.selection_mode import SelectionMode

    non_controller_owners = ("either", "opponent", "both", "target_player")
    ambiguous: List[str] = []
    for ab in getattr(side_logic, "abilities", []):
        target_source_steps: List[int] = []
        prior_steps: List[int] = []
        step_targets: Dict[int, Any] = {}

        for c in getattr(ab, "costs", []):
            c_step = getattr(c, "step", 1)
            c_tgt = getattr(c, "target", None)
            c_mode = getattr(c_tgt, "selection_mode", None)
            c_mode_val = c_mode.value if hasattr(c_mode, "value") else str(c_mode)
            if c_tgt and c_mode_val == "chained_target":
                resolved_ref = getattr(c_tgt, "ref_step", None)
                ref_tgt = step_targets.get(resolved_ref) if resolved_ref is not None else None
                ref_owner = getattr(ref_tgt, "zone_owner", None)
                if ref_owner in non_controller_owners and getattr(c_tgt, "zone_owner", None) == "controller":
                    c_tgt.zone_owner = ref_owner
                step_targets[c_step] = c_tgt
            elif c_tgt:
                target_source_steps.append(c_step)
                step_targets[c_step] = c_tgt
            prior_steps.append(c_step)

        for eff in getattr(ab, "effects", []):
            tgt = getattr(eff, "target", None)
            step = getattr(eff, "step", 1)
            sel_mode = getattr(tgt, "selection_mode", None)
            mode_val = sel_mode.value if hasattr(sel_mode, "value") else str(sel_mode)

            if tgt and mode_val == "chained_target":
                ref = getattr(tgt, "ref_step", None)
                if ref is None or ref >= step or ref not in prior_steps:
                    if step == 1 and not target_source_steps:
                        # Cannot chain if on step 1 and no prior cost targets: set to automatic_all
                        tgt.selection_mode = SelectionMode.AUTOMATIC_ALL
                        tgt.ref_step = None
                    elif target_source_steps:
                        # Link to the most recent prior step that introduced a target
                        tgt.ref_step = target_source_steps[-1]
                    elif prior_steps:
                        tgt.ref_step = prior_steps[-1]
                    else:
                        ambiguous.append(
                            f"Step {step} uses chained_target without valid ref_step among candidate steps {target_source_steps or prior_steps}"
                        )
                # Inherit non-controller zone_owner from the referenced step so
                # default 'controller' does not block targeting an opponent's card.
                resolved_ref = getattr(tgt, "ref_step", None)
                ref_tgt = step_targets.get(resolved_ref) if resolved_ref is not None else None
                ref_owner = getattr(ref_tgt, "zone_owner", None)
                if ref_owner in non_controller_owners and getattr(tgt, "zone_owner", None) == "controller":
                    tgt.zone_owner = ref_owner
                step_targets[step] = tgt
            elif tgt:
                target_source_steps.append(step)
                step_targets[step] = tgt

            prior_steps.append(step)

    return ambiguous


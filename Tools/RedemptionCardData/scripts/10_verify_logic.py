"""Pipeline Stage 10: Ability Logic Verification & Game Server Export

Audits the structured ability ASTs for semantic correctness, validates
chained target reference integrity, checks REG zone constraints, and exports
the production-ready cards_logic.json file for the Colyseus rules engine.
"""

from __future__ import annotations
import argparse
import copy
import json
import re
import shutil
import sys
from pathlib import Path
from typing import Dict, List, Any, Optional

BASE_DIR = Path(__file__).resolve().parent.parent
sys.path.append(str(Path(__file__).resolve().parent))
sys.path.append(str(BASE_DIR))

from models.logic.card_logic import CardLogic, CardSideLogic
from models.logic.target_selector import (
    AUTOMATIC_SELF_IDENTIFIER_WHITELIST,
    TargetSelector,
    VERB_ACTION_IDENTIFIER_NOISE,
)
from models.logic.stat_filter import parse_stat_filters, StatFilter
from models.logic.target_decomposer import (
    CANONICAL_CARD_TYPES, PLURAL_CARD_TYPE_MAP, SUBTYPE_MAP, HUMAN_MAP, CLASS_MAP,
)
from models.logic.dynamic_value import DynamicValue
from models.enums import (
    SelectionMode, Zone, ActionVerb, ActivationMode, Duration, ModifierType, ConditionType,
    TriggerEvent, CHARACTER_SIDE_TYPES, GENDERS,
)
from models.enums.action_verb import NON_CANONICAL_EFFECT_ACTIONS
from utils.card_linker import (
    CardLinker,
    TITLE_SUBSTRING_PATTERNS,
    _link_selector_targets,
    _link_stat_mod_targets,
    normalize_chained_targets,
)
from utils.card_helpers import check_is_star_card, get_card_name, get_side_field, get_star_ability
from utils.finding_logger import log_finding
from utils.target_phase5b_helper import (
    PRINTED_SELECTOR_IDENTIFIERS,
    get_default_ordir_lookup,
)
from utils.choice_group_helper import find_missing_choice_groups
from utils.step_optionality_helper import audit_side_step_optionality
from utils.finding_logger import log_finding
from utils.target_phase5a_helper import UNMIGRATED_PHASE5A_IDENTIFIER_TOKENS
from utils.ast_constants_exporter import export_ast_constants
from utils.card_hierarchy_exporter import export_card_hierarchy
from utils.reg_targeting import (
    COMPOUND_INDEFINITE_PRIVATE_ZONE_RE,
    INDEFINITE_PRIVATE_ZONE_RE,
    PLAYING_SURFACE_DEFAULT_ACTIONS,
    PRIVATE_ZONES,
    has_explicit_private_zone_mention,
    normalize_private_zone_token,
)
from fact_matrix import extract_ast_facts, verify_fact_matrix

_BAND_ZONE_RESTRICTION_RE = re.compile(
    r"\bband\b[^.;]*\b(?:in\s+play|in\s+battle|in\s+territory|in\s+territories|from\s+hand|in\s+hand|"
    r"from\s+deck|in\s+deck|from\s+discard|in\s+discard|from\s+reserve|in\s+reserve|from\s+set-aside|in\s+set-aside)\b",
    re.IGNORECASE,
)
_SIDE_SUFFIX_RE = re.compile(r"_(?:top|bottom|shared|star)$", re.IGNORECASE)
_TRIVIAL_ABILITY_TEXTS = {
    "",
    "none",
    "n/a",
    "meek",
    "meek (has no special ability)",
    "-",
    "no special ability",
    "has no special ability",
}
_PLURAL_SUBTYPE_SET = {k for k, v in SUBTYPE_MAP.items() if v[2]} | set(PLURAL_CARD_TYPE_MAP.keys())
_UNMIGRATED_HUMAN_TOKENS = {
    "human", "humans", "non-human", "non-humans",
} | set(HUMAN_MAP.keys())
_UNMIGRATED_CLASS_TOKENS = {
    "warrior", "warriors", "warrior class", "warrior-class",
    "weapon", "weapons", "weapon class", "weapon-class",
    "depicting a weapon", "depicting weapons", "illustration depicting a weapon",
    "territory class", "territory-class",
} | set(CLASS_MAP.keys())
_UNMIGRATED_GROUP_BOOL_TOKENS = {
    "meek", "gospel", "cloud", "cloud card", "cloud cards",
    "star", "star card", "star cards", "*", "* card", "* cards",
    "dual icon", "dual-icon", "dual icon card", "dual-icon card",
    "dual icon cards", "dual-icon cards",
}
_UNMIGRATED_LAMB_ICON_TOKENS = {
    "lamb icon", "lamb icon card", "lamb icon cards",
    "bible icon", "bible icon card", "bible icon cards",
    "skull icon", "skull icon card", "skull icon cards",
    "grim-reaper icon", "grim-reaper icon card", "grim-reaper icon cards",
    "grim reaper", "grim reaper card", "grim reaper cards",
}
_UNMIGRATED_ROYAL_TOKENS = {
    "royal", "royals", "royal family",
    "member of any royal family", "members of any royal family",
    "royalty (or royal or member of a royal family)",
}

_EXEMPT_AUTOMATIC_ALL_COUNT_ACTIONS = frozenset({
    ActionVerb.RESTRICT,
    ActionVerb.CHANGE_HAND_SIZE,
    ActionVerb.CREATE_TOKEN,
})
_PRIVATE_ZONES = frozenset({
    Zone.RESERVE_PILE,
    Zone.DECK,
    Zone.HAND,
    Zone.DISCARD_PILE,
})
_PRIVATE_SINGLE_PICK_ACTIONS = frozenset({
    ActionVerb.TAKE,
    ActionVerb.SEARCH,
    ActionVerb.PLAY,
    ActionVerb.BAND,
    ActionVerb.UNDERDECK,
    ActionVerb.TOPDECK,
    ActionVerb.EQUIP,
})
_MULTI_PLAYER_PRIVATE_ZONE_RE = re.compile(
    r"\b(?:each\s+(?:player|opponent|deck|hand|reserve|discard)|"
    r"both\s+(?:players?|decks?|hands?|reserves?|discard)|"
    r"all\s+(?:players?|decks?|hands?|reserves?|discard)|"
    r"players?'|everyone|decks|hands|reserves|discard\s+piles|"
    r"owner'?s\s+(?:deck|hand|reserve|discard))\b",
    re.IGNORECASE,
)
_CANONICAL_ZONE_MOVE_DESTINATIONS: Dict[ActionVerb, Zone] = {
    ActionVerb.DRAW: Zone.HAND,
    ActionVerb.DISCARD: Zone.DISCARD_PILE,
    ActionVerb.BANISH: Zone.BANISH_PILE,
    ActionVerb.UNDERDECK: Zone.DECK,
    ActionVerb.TOPDECK: Zone.DECK,
    ActionVerb.BOUNCE: Zone.HAND,
    ActionVerb.RESERVE: Zone.RESERVE_PILE,
}
_CANONICAL_ZONE_MOVE_POSITIONS: Dict[ActionVerb, str] = {
    ActionVerb.UNDERDECK: "bottom",
    ActionVerb.TOPDECK: "top",
    ActionVerb.SHUFFLE: "random",
}
_SHUFFLE_DISCARD_TEXT_RE = re.compile(
    r"\bshuffle\b[^.;]*\b(?:into\s+that\s+pile|into\s+(?:a\s+|your\s+|owner'?s\s+)?discard\s+pile)\b",
    re.IGNORECASE,
)
_EXCHANGE_CLAUSE_RE = re.compile(r"\bexchange\s+([^.;]+?)\s+(?:with|for)\b", re.IGNORECASE)
_SELF_EXCHANGE_SUBJECT_RE = re.compile(
    r"^(?:this\s+(?:card|hero|evil\s+character|character|enhancement|artifact|fortress|site|lost\s+soul)|it)$",
    re.IGNORECASE,
)
_MANUAL_ACTIVATION_WINDOW_RE = re.compile(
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
_COLON_REVEAL_LOOK_RE = re.compile(r"\b(?:reveal|look\s+at)\b[^.;]*:", re.IGNORECASE)
_SELF_EXCHANGE_NAME_STOPWORDS = frozenset({
    "card", "cards", "hero", "heroes", "evil", "good", "character", "characters",
    "lost", "soul", "souls", "from", "with", "into", "your", "that", "this",
})


def _is_self_exchange_text(raw_text: str, card_name: str) -> bool:
    """Returns True when an exchange clause explicitly swaps the source card itself.

    Args:
        raw_text: Raw ability text for the card side.
        card_name: Display name of the card being verified.

    Returns:
        True when at least one exchange clause names 'this card'/'it' or a token of card_name.
    """
    if not raw_text:
        return False
    base_name = re.sub(r"\s*(?:\([^)]*\)|\[[^\]]*\])", "", str(card_name or "")).strip()
    name_tokens = {
        tok.lower()
        for tok in re.findall(r"[A-Za-z][A-Za-z'-]{2,}", base_name)
        if tok.lower() not in _SELF_EXCHANGE_NAME_STOPWORDS
    }
    for match in _EXCHANGE_CLAUSE_RE.finditer(raw_text):
        subj = match.group(1).strip()
        if _SELF_EXCHANGE_SUBJECT_RE.match(subj):
            return True
        if name_tokens:
            subj_tokens = {tok.lower() for tok in re.findall(r"[A-Za-z][A-Za-z'-]{2,}", subj)}
            if subj_tokens & name_tokens:
                return True
    return False


def _audit_zone_move_destination(
    step: Any,
    block_name: str,
    ability_id: str,
    side_key: str,
    raw_text: str,
    issues: List[str],
) -> None:
    """Validates canonical destination and destination_position on zone-move steps.

    Args:
        step: EffectStep from costs or effects.
        block_name: 'cost' or 'effect' for clear error attribution.
        ability_id: Identifier of the enclosing Ability.
        side_key: Card side key ('top', 'bottom', 'shared').
        raw_text: Raw text context for text-faithful shuffle->discard checks.
        issues: Mutable list collecting blocking verification errors.
    """
    expected_dest = _CANONICAL_ZONE_MOVE_DESTINATIONS.get(step.action)
    if expected_dest is not None:
        if step.destination != expected_dest:
            issues.append(
                f"Invalid or missing destination '{step.destination.value if step.destination else None}' "
                f"on {block_name} '{step.action.value}' in '{ability_id}' ({side_key}); "
                f"expected '{expected_dest.value}'"
            )
    elif step.action == ActionVerb.SHUFFLE:
        if step.destination is None:
            issues.append(
                f"Missing required destination on {block_name} 'shuffle' in '{ability_id}' ({side_key}); "
                f"expected 'deck'"
            )
        elif step.destination != Zone.DECK and not (
            step.destination == Zone.DISCARD_PILE and raw_text and _SHUFFLE_DISCARD_TEXT_RE.search(raw_text)
        ):
            issues.append(
                f"Unexpected destination '{step.destination.value}' on {block_name} 'shuffle' "
                f"in '{ability_id}' ({side_key}); expected 'deck'"
            )
    elif step.action == ActionVerb.TAKE:
        if step.destination is None:
            issues.append(
                f"Missing required destination on {block_name} 'take' in '{ability_id}' ({side_key})"
            )

    expected_pos = _CANONICAL_ZONE_MOVE_POSITIONS.get(step.action)
    if expected_pos is not None and step.destination_position != expected_pos:
        issues.append(
            f"Non-canonical destination_position '{step.destination_position}' on {block_name} "
            f"'{step.action.value}' in '{ability_id}' ({side_key}); expected '{expected_pos}'"
        )

    # Gate 2: reject degenerate no-op zone transfers where source scope == [destination].
    tgt = getattr(step, "target", None)
    if step.destination is not None and tgt is not None and tgt.scope == [step.destination]:
        is_noop = False
        if step.action in (ActionVerb.DISCARD, ActionVerb.BANISH):
            is_noop = True
        elif step.action in (ActionVerb.TAKE, ActionVerb.BOUNCE, ActionVerb.RESERVE) and tgt.zone_owner == "controller":
            is_noop = True
        elif step.action in (ActionVerb.TOPDECK, ActionVerb.UNDERDECK) and (
            not raw_text or not has_explicit_private_zone_mention(raw_text, Zone.DECK, step.action)
        ):
            is_noop = True
        if is_noop:
            issues.append(
                f"No-op zone transfer on {block_name} '{step.action.value}' with scope==['{step.destination.value}'] "
                f"and destination='{step.destination.value}' in '{ability_id}' ({side_key})"
            )


_TERRITORY_RESTRICTED_SELF_EXCHANGE_RE = re.compile(
    r"\b(?:if\s+this\s+card\s+is\s+(?:put\s+)?in\s+your\s+territory|"
    r"while\s+(?:this\s+card\s+is\s+)?in\s+(?:a\s+|your\s+)?territory|"
    r"preparation\s+phase)\b",
    re.IGNORECASE,
)


def _audit_exchange_ability(
    ability: Any,
    side_key: str,
    card_name: str,
    raw_text: str,
    issues: List[str],
    side_card_type: str = "",
) -> None:
    """Validates canonical exchange structure and rejects split/hybrid/hand-LS/over-restricted swaps.

    Args:
        ability: Validated Ability instance.
        side_key: Card side key ('top', 'bottom', 'shared').
        card_name: Display name of the card being verified.
        raw_text: Combined raw ability text for this side.
        issues: Mutable list collecting blocking verification errors.
        side_card_type: Canonical card type of the owning side (e.g. 'Hero', 'Evil Character').
    """
    cost_exchanges = [c for c in ability.costs if c.action == ActionVerb.EXCHANGE]
    eff_exchanges = [e for e in ability.effects if e.action == ActionVerb.EXCHANGE]

    for step in cost_exchanges + eff_exchanges:
        tgt = getattr(step, "target", None)
        if tgt and tgt.target_type == "lost_soul" and tgt.scope == [Zone.HAND]:
            issues.append(
                f"Invalid Lost Soul exchange from hand in '{ability.ability_id}' ({side_key}); "
                f"expected in_play/land_of_bondage"
            )

    if cost_exchanges and eff_exchanges:
        issues.append(
            f"Split exchange across costs and effects in '{ability.ability_id}' ({side_key}); "
            f"move both exchange steps sequentially into effects"
        )
        return

    is_char_side = side_card_type in CHARACTER_SIDE_TYPES
    is_territory_restricted = bool(
        raw_text and _TERRITORY_RESTRICTED_SELF_EXCHANGE_RE.search(raw_text)
    )

    if len(eff_exchanges) == 2:
        ex1, ex2 = eff_exchanges[0], eff_exchanges[1]
        s1 = (ex1.target.scope if ex1.target else []) or []
        s2 = (ex2.target.scope if ex2.target else []) or []
        if s1 and s1 == s2 and ex2.destination is not None and s2 == [ex2.destination]:
            issues.append(
                f"Degenerate 2-step exchange with identical source scope {[z.value for z in s1]} "
                f"and no-op destination '{ex2.destination.value}' in '{ability.ability_id}' ({side_key})"
            )
        if (
            is_char_side
            and not is_territory_restricted
            and ex1.target is not None
            and ex1.target.selection_mode == SelectionMode.AUTOMATIC_SELF
            and ex2.destination == Zone.TERRITORY
        ):
            issues.append(
                f"Overly restrictive destination='territory' on character self-exchange "
                f"in '{ability.ability_id}' ({side_key}); use 'in_play'"
            )
        return

    if len(cost_exchanges) == 1 and not eff_exchanges:
        ex_cost = cost_exchanges[0]
        if (
            is_char_side
            and not is_territory_restricted
            and ex_cost.destination == Zone.TERRITORY
            and (not raw_text or _is_self_exchange_text(raw_text, card_name))
        ):
            issues.append(
                f"Overly restrictive destination='territory' on character self-exchange "
                f"in '{ability.ability_id}' ({side_key}); use 'in_play'"
            )
        return

    if len(eff_exchanges) == 1 and not cost_exchanges:
        ex = eff_exchanges[0]
        for eff in ability.effects:
            if eff.action != ActionVerb.TAKE or eff.step <= ex.step:
                continue
            take_scope = set((eff.target.scope if eff.target else []) or [])
            ex_scope = set((ex.target.scope if ex.target else []) or [])
            if (ex.destination is not None and ex.destination in take_scope) or (
                ex_scope == {Zone.HAND} and eff.destination == Zone.HAND
            ):
                if not raw_text or _EXCHANGE_CLAUSE_RE.search(raw_text):
                    issues.append(
                        f"Hybrid exchange+take swap in '{ability.ability_id}' ({side_key}); "
                        f"both sides must use action='exchange'"
                    )
                    return

        tgt = ex.target
        cnt = tgt.count if tgt else None
        is_multi_swap = bool(
            cnt
            and (
                (isinstance(cnt.fixed_value, int) and cnt.fixed_value >= 2)
                or (isinstance(cnt.max_value, int) and cnt.max_value >= 2)
            )
        )
        is_self_mode = bool(tgt and tgt.selection_mode == SelectionMode.AUTOMATIC_SELF)
        if not is_multi_swap and not is_self_mode:
            if raw_text and _EXCHANGE_CLAUSE_RE.search(raw_text) and not _is_self_exchange_text(raw_text, card_name):
                issues.append(
                    f"Incomplete 1-step non-self exchange in '{ability.ability_id}' ({side_key}); "
                    f"model both swapped targets as sequential exchange effects"
                )
            elif (
                is_char_side
                and not is_territory_restricted
                and ex.destination == Zone.TERRITORY
                and (not raw_text or _is_self_exchange_text(raw_text, card_name))
            ):
                issues.append(
                    f"Overly restrictive destination='territory' on character self-exchange "
                    f"in '{ability.ability_id}' ({side_key}); use 'in_play'"
                )


def _audit_selection_mode_and_private_owner(
    eff: Any,
    ability_id: str,
    side_key: str,
    raw_text_for_side: str,
    issues: List[str],
) -> None:
    """Rejects automatic_all combined with counts and bogus 'both' owners on private zones."""
    tgt = getattr(eff, "target", None)
    if tgt is None:
        return
    if tgt.selection_mode == SelectionMode.AUTOMATIC_ALL and tgt.count is not None:
        if eff.action not in _EXEMPT_AUTOMATIC_ALL_COUNT_ACTIONS:
            issues.append(
                f"Contradictory selection_mode='automatic_all' with count on '{eff.action.value}' "
                f"in '{ability_id}' ({side_key}); use manual_controller/manual_opponent/"
                f"automatic_next/automatic_last or count=None"
            )
        elif getattr(tgt.count, "fixed_value", None) == "all":
            issues.append(
                f"Non-numeric fixed_value='all' on exempt action '{eff.action.value}' "
                f"in '{ability_id}' ({side_key}); use count=None"
            )
    if (
        tgt.zone_owner == "both"
        and tgt.scope
        and set(tgt.scope).issubset(_PRIVATE_ZONES)
        and eff.action in _PRIVATE_SINGLE_PICK_ACTIONS
        and raw_text_for_side
        and not _MULTI_PLAYER_PRIVATE_ZONE_RE.search(raw_text_for_side)
    ):
        issues.append(
            f"Invalid zone_owner='both' on private zone {[z.value for z in tgt.scope]} "
            f"for '{eff.action.value}' in '{ability_id}' ({side_key}); expected 'controller' or 'either'"
        )


def _audit_reg_default_scopes(
    ability: Any,
    side_key: str,
    raw_text_for_side: str,
    issues: List[str],
) -> None:
    """Enforces REG v11.1.0 playing-surface vs explicit 'in play' and verb-specific defaults."""
    if not raw_text_for_side:
        return
    has_any_in_play = bool(re.search(r"\b(?:in\s+play|field\s+of\s+play)\b", raw_text_for_side, re.I))
    has_set_aside_src = bool(
        re.search(
            r"\b(?:from|in)\s+(?:a\s+|an\s+|the\s+|your\s+|opponent's\s+)?set[\s-]aside\b",
            raw_text_for_side,
            re.I,
        )
    )

    for cond in getattr(ability, "conditions", []) or []:
        csel = getattr(cond, "selector", None)
        if csel and csel.scope == [Zone.IN_PLAY] and not has_any_in_play:
            issues.append(
                f"Condition selector uses ['in_play'] without explicit 'in play' restriction "
                f"in '{ability.ability_id}' ({side_key}); expected ['in_play', 'set_aside']"
            )

    for step in list(getattr(ability, "costs", []) or []) + list(getattr(ability, "effects", []) or []):
        tgt = getattr(step, "target", None)
        if not tgt or not tgt.scope:
            continue
        if step.action == ActionVerb.SET_ASIDE and Zone.SET_ASIDE in tgt.scope and not has_set_aside_src:
            issues.append(
                f"set-aside action targets set_aside zone without explicit source location "
                f"in '{ability.ability_id}' ({side_key})"
            )
        elif (
            step.action in PLAYING_SURFACE_DEFAULT_ACTIONS
            and tgt.selection_mode != SelectionMode.CHAINED_TARGET
            and tgt.scope == [Zone.IN_PLAY]
            and not has_any_in_play
        ):
            issues.append(
                f"Default playing-surface action '{step.action.value}' uses bare ['in_play'] "
                f"without explicit 'in play' in '{ability.ability_id}' ({side_key}); expected ['in_play', 'set_aside']"
            )
        elif (
            step.action == ActionVerb.BAND
            and tgt.selection_mode != SelectionMode.CHAINED_TARGET
            and Zone.IN_PLAY in tgt.scope
            and not _BAND_ZONE_RESTRICTION_RE.search(raw_text_for_side)
        ):
            issues.append(
                f"Band action includes 'in_play' without explicit band zone restriction "
                f"in '{ability.ability_id}' ({side_key}); expected ['hand', 'territory']"
            )

        # Gate 1: reject hallucinated private zones on playing-surface actions (and invalid withdraw zones)
        # when raw card text does not ground that private zone.
        if tgt.selection_mode not in (SelectionMode.CHAINED_TARGET, SelectionMode.CONTEXT_REMAINDER):
            if step.action in PLAYING_SURFACE_DEFAULT_ACTIONS:
                for z in tgt.scope:
                    if z in PRIVATE_ZONES and not has_explicit_private_zone_mention(raw_text_for_side, z, step.action):
                        issues.append(
                            f"Hallucinated private zone '{z.value}' on playing-surface action '{step.action.value}' "
                            f"without text mention in '{ability.ability_id}' ({side_key}); expected ['in_play', 'set_aside']"
                        )
            elif step.action == ActionVerb.WITHDRAW:
                for z in tgt.scope:
                    if z in (Zone.DISCARD_PILE, Zone.DECK, Zone.RESERVE_PILE) and not has_explicit_private_zone_mention(
                        raw_text_for_side, z, step.action
                    ):
                        issues.append(
                            f"Invalid private zone '{z.value}' on 'withdraw' without text mention "
                            f"in '{ability.ability_id}' ({side_key}); expected ['battle']"
                        )


def _audit_self_target_alignment(
    tgt: Any,
    ability_id: str,
    side_key: str,
    side_card_type: str,
    issues: List[str],
) -> None:
    """Rejects automatic_self selectors whose target_type or alignment contradicts the owning card side.

    Args:
        tgt: TargetSelector instance to inspect.
        ability_id: Ability identifier for diagnostics.
        side_key: Card side key ('top', 'bottom', 'shared').
        side_card_type: Canonical card type of the owning side (e.g. 'Evil Character', 'Hero').
        issues: Mutable list collecting blocking verification errors.
    """
    if not tgt or not side_card_type or tgt.selection_mode != SelectionMode.AUTOMATIC_SELF:
        return
    if side_card_type in ("Evil Character", "EE", "Curse") and (
        tgt.target_type == "hero" or tgt.alignment == "good"
    ):
        issues.append(
            f"automatic_self target contradicts owning {side_card_type} "
            f"(target_type={tgt.target_type!r}, alignment={tgt.alignment!r}) in '{ability_id}' ({side_key})"
        )
    elif side_card_type in ("Hero", "GE", "Covenant") and (
        tgt.target_type == "evil_character" or tgt.alignment == "evil"
    ):
        issues.append(
            f"automatic_self target contradicts owning {side_card_type} "
            f"(target_type={tgt.target_type!r}, alignment={tgt.alignment!r}) in '{ability_id}' ({side_key})"
        )


def _audit_private_zone_either_owner(
    step: Any,
    ability: Any,
    side_key: str,
    raw_text_for_check: str,
    issues: List[str],
) -> None:
    """Flags zone_owner='controller' when relevant text uses 'a/any/either <private zone>' exclusively."""
    tgt = getattr(step, "target", None)
    if not tgt or not tgt.scope or not raw_text_for_check:
        return
    if step.action in (ActionVerb.DRAW, ActionVerb.BAND):
        return
    if step.action == ActionVerb.RESURRECT and not re.search(
        r"\bresurrect\b[^.;]*\b(?:from|in)\s+(?:a|an|any|either)\s+discard\s+pile\b",
        raw_text_for_check,
        re.I,
    ):
        return
    scope_set = set(tgt.scope)
    if not scope_set.issubset(PRIVATE_ZONES) or tgt.zone_owner != "controller":
        return

    matched_indef_zones: set[Zone] = set()
    for m in INDEFINITE_PRIVATE_ZONE_RE.finditer(raw_text_for_check):
        z = normalize_private_zone_token(m.group(1))
        if z:
            matched_indef_zones.add(z)
    for m in COMPOUND_INDEFINITE_PRIVATE_ZONE_RE.finditer(raw_text_for_check):
        for grp_idx in (1, 2):
            z = normalize_private_zone_token(m.group(grp_idx))
            if z:
                matched_indef_zones.add(z)

    overlap = scope_set & matched_indef_zones
    if not overlap:
        return

    if re.search(r"\byou\s+own\b", raw_text_for_check, re.I):
        return

    # Suppress multi-clause false positives where the same zone also appears with controller/unqualified/plural phrasing
    zone_regex_map = {
        Zone.DECK: r"(?:deck|draw\s+pile|card\s+pile)",
        Zone.HAND: r"hand",
        Zone.DISCARD_PILE: r"discard\s+pile",
        Zone.RESERVE_PILE: r"reserve(?:\s+pile)?",
    }
    plural_zone_regex_map = {
        Zone.DECK: r"decks",
        Zone.HAND: r"hands",
        Zone.DISCARD_PILE: r"discard\s+piles",
        Zone.RESERVE_PILE: r"reserves",
    }
    # Strip compound indefinite patterns before single indefinite patterns so the distributed second zone is removed cleanly
    stripped_indef = COMPOUND_INDEFINITE_PRIVATE_ZONE_RE.sub(" ", raw_text_for_check)
    stripped_indef = INDEFINITE_PRIVATE_ZONE_RE.sub(" ", stripped_indef)
    for z in overlap:
        z_pat = zone_regex_map.get(z)
        pz_pat = plural_zone_regex_map.get(z)
        if z_pat and re.search(
            rf"\b(?:your|own|holder's|from|in|of|into|search|at|or|and/or)\s+{z_pat}\b",
            stripped_indef,
            re.I,
        ):
            return
        if pz_pat and re.search(rf"\b{pz_pat}\b", stripped_indef, re.I):
            return

    issues.append(
        f"Private zone {[z.value for z in tgt.scope]} uses zone_owner='controller' despite indefinite "
        f"'a/any/either' phrasing in '{ability.ability_id}' ({side_key}); expected 'either'"
    )


def _audit_dynamic_value(
    dyn_val: Any,
    context_label: str,
    ab_id: str,
    side_key: str,
    issues: List[str],
    allowed_identifiers: frozenset[str] | None = None,
    finding_ctx: Dict[str, str] | None = None,
) -> None:
    """Validates DynamicValue hygiene: forbids fixed_value='all', legacy fields, and selectorless count_cards/count_brigades."""
    if dyn_val is None or isinstance(dyn_val, (int, bool)):
        return
    if getattr(dyn_val, "fixed_value", None) == "all":
        issues.append(
            f"Forbidden fixed_value='all' on {context_label} in '{ab_id}' ({side_key}); "
            f"use count=None or min_value=0"
        )
    dyn = getattr(dyn_val, "dynamic", None)
    if dyn is None:
        return
    src = getattr(dyn, "source", None)
    if src in ("count_cards", "count_brigades"):
        if getattr(dyn, "selector", None) is None:
            issues.append(
                f"Dynamic source '{src}' missing required structured selector on {context_label} "
                f"in '{ab_id}' ({side_key})"
            )
        if getattr(dyn, "scope", None) is not None or getattr(dyn, "target_type", None) is not None:
            issues.append(
                f"Legacy dynamic scope/target_type on '{src}' ({context_label}) in '{ab_id}' ({side_key}); "
                f"use structured dynamic.selector"
            )
    if getattr(dyn, "selector", None) is not None:
        _audit_selector_invariants(
            dyn.selector,
            ab_id,
            side_key,
            issues,
            allowed_identifiers=allowed_identifiers,
            finding_ctx=finding_ctx,
        )


def _resolve_side_metadata_value(
    side_map: Optional[Dict[str, Any]],
    side_key: str,
    side_types: Optional[Dict[str, str]],
) -> Any:
    """Resolves side metadata for top/bottom/named side or shared when all sides agree.

    Args:
        side_map: Dictionary mapping side key to resolved metadata value.
        side_key: Current AST side key (e.g. 'top', 'bottom', 'shared').
        side_types: Optional map of top/bottom concrete side types.

    Returns:
        Side-specific metadata value if unambiguous, otherwise None.
    """
    if not side_map:
        return None
    val = side_map.get(side_key)
    if val is None and side_key not in side_map and len(side_map) == 1 and "top" in side_map:
        if (side_key != "shared" and (not side_types or side_key not in side_types)) or (
            side_key == "shared" and (not side_types or len(side_types) == 1)
        ):
            return side_map["top"]
    if val is None and side_key == "shared":
        unique_vals = {
            tuple(v) if isinstance(v, list) else v for v in side_map.values()
        }
        if len(unique_vals) == 1 and (not side_types or len(side_map) == len(side_types)):
            first = next(iter(side_map.values()))
            return list(first) if isinstance(first, list) else first
    return val


_LINKER_ORDIR_CACHE: Dict[int, frozenset[str]] = {}
_ORDIR_EXACT_LOWER_CACHE: Dict[int, frozenset[str]] = {}
_EXTRA_ORDIR_CARD_TITLE_TOKENS: frozenset[str] = frozenset({
    "emperor",
    "son of anak",
    "opponent",
    "capture",
})


def _get_allowed_selector_identifiers(linker: CardLinker | None = None) -> frozenset[str]:
    """Returns exact canonical ORDIR tags present in the extended card database.

    When a CardLinker is supplied, enforces that every TargetSelector.identifiers
    value matches at least one actual card ORDIR tag in cards_extended_with_ordir_fuzzy.json.

    Args:
        linker: Optional CardLinker whose card list supplies authoritative ORDIR tags.

    Returns:
        Frozen set of exact permitted TargetSelector.identifiers strings.
    """
    cache_key = id(linker.cards) if linker is not None and getattr(linker, "cards", None) is not None else -1
    cached = _LINKER_ORDIR_CACHE.get(cache_key)
    if cached is not None:
        return cached

    if linker is not None and getattr(linker, "cards", None):
        allowed: set[str] = set()
        for card in linker.cards:
            if not isinstance(card, dict):
                continue
            for cat in card.get("ORDIR") or []:
                if cat:
                    allowed.add(str(cat).strip())
            for side in (card.get("CardSides") or {}).values():
                if isinstance(side, dict):
                    for cat in side.get("ORDIR") or []:
                        if cat:
                            allowed.add(str(cat).strip())
    else:
        allowed = set(get_default_ordir_lookup().values()) | set(PRINTED_SELECTOR_IDENTIFIERS)
    frozen = frozenset(allowed)
    _LINKER_ORDIR_CACHE[cache_key] = frozen
    return frozen


def _audit_selector_invariants(
    sel: Any,
    ab_id: str,
    side_key: str,
    issues: List[str],
    enforce_self_whitelist: bool = False,
    allowed_identifiers: frozenset[str] | None = None,
    finding_ctx: Dict[str, str] | None = None,
) -> None:
    """Checks that a TargetSelector or branch adheres to canonical Phase 1-5b invariants."""
    allowed_set = allowed_identifiers if allowed_identifiers is not None else _get_allowed_selector_identifiers(None)
    if sel.target_type and sel.target_type not in CANONICAL_CARD_TYPES:
        issues.append(f"Non-canonical target_type '{sel.target_type}' in '{ab_id}' ({side_key})")
    for brig in getattr(sel, "brigades", None) or []:
        if str(getattr(brig, "value", brig)).strip().lower() == "multi":
            issues.append(
                f"Non-canonical target brigade 'Multi' in '{ab_id}' ({side_key}); "
                f"use state_filters=['multi_brigade'] per REG v11.1.0"
            )
    idents_lower = {str(ident).strip().lower() for ident in (sel.identifiers or [])}
    if sel.target_type == "artifact" and "temple" in idents_lower:
        issues.append(f"Artifact selector uses 'Temple' instead of 'Temple Artifact' in '{ab_id}' ({side_key})")
    if sel.target_type in ("character", "hero") and "priest" in idents_lower:
        if "temple" in idents_lower:
            issues.append(f"Selector splits 'Temple' + 'Priest' instead of 'Temple Priest' in '{ab_id}' ({side_key})")
        if "tabernacle" in idents_lower:
            issues.append(f"Selector splits 'Tabernacle' + 'Priest' instead of 'Tabernacle Priest' in '{ab_id}' ({side_key})")
        if "zerubbabel's temple" in idents_lower:
            issues.append(f"Selector splits 'Zerubbabel's Temple' + 'Priest' instead of 'Zerubbabel's Temple Priest' in '{ab_id}' ({side_key})")
    if getattr(sel, "card_titles", None) and (idents_lower & {"temple", "tabernacle", "herod's temple"}):
        issues.append(f"Mixed card_titles and Temple/Tabernacle identifier without any_of split in '{ab_id}' ({side_key})")
    if sel.target_type == "site" and "temple" in idents_lower:
        issues.append(f"Temple selector cannot use target_type='site' in '{ab_id}' ({side_key})")
    if getattr(sel, "target_card_ids", None) and not getattr(sel, "card_titles", None):
        issues.append(f"target_card_ids populated without card_titles in '{ab_id}' ({side_key})")
    if getattr(sel, "selection_mode", None) == SelectionMode.AUTOMATIC_SELF and (
        getattr(sel, "card_titles", None) or getattr(sel, "target_card_ids", None)
    ):
        issues.append(
            f"automatic_self selector must not carry card_titles or target_card_ids in '{ab_id}' ({side_key})"
        )
    ordir_exact_lower = _ORDIR_EXACT_LOWER_CACHE.get(id(allowed_set))
    if ordir_exact_lower is None:
        ordir_exact_lower = frozenset(
            {str(x).strip().lower() for x in allowed_set} | _EXTRA_ORDIR_CARD_TITLE_TOKENS
        )
        _ORDIR_EXACT_LOWER_CACHE[id(allowed_set)] = ordir_exact_lower
    for title in getattr(sel, "card_titles", None) or []:
        if str(title).strip().lower() in ordir_exact_lower:
            issues.append(
                f"ORDIR identifier '{title}' placed in card_titles instead of identifiers in '{ab_id}' ({side_key})"
            )
    any_of_branches = getattr(sel, "any_of", None) or []
    if len(any_of_branches) == 1:
        issues.append(f"any_of must have >= 2 branches in '{ab_id}' ({side_key})")
    if any(low in TITLE_SUBSTRING_PATTERNS or low == "joseph in title or reference" for low in idents_lower):
        issues.append(f"Unresolved title-substring query in identifiers of '{ab_id}' ({side_key})")
    for ident in sel.identifiers or []:
        low = ident.strip().lower()
        if low in VERB_ACTION_IDENTIFIER_NOISE:
            issues.append(f"Verb/action fragment '{ident}' in identifiers of '{ab_id}' ({side_key})")
        if enforce_self_whitelist and getattr(sel, "selection_mode", None) == SelectionMode.AUTOMATIC_SELF and low not in AUTOMATIC_SELF_IDENTIFIER_WHITELIST:
            issues.append(f"Non-whitelist automatic_self identifier '{ident}' in '{ab_id}' ({side_key})")
        if low in ("o.t.", "n.t.", "ot", "nt", "old testament", "new testament"):
            issues.append(f"Unextracted testament '{ident}' in identifiers of '{ab_id}' ({side_key})")
        if low in ("male", "female"):
            issues.append(f"Unmigrated gender '{ident}' in identifiers of '{ab_id}' ({side_key})")
        if low in ("generic", "unique"):
            issues.append(f"Unmigrated generic qualifier '{ident}' in identifiers of '{ab_id}' ({side_key})")
        if low in _UNMIGRATED_HUMAN_TOKENS:
            issues.append(f"Unmigrated human qualifier '{ident}' in identifiers of '{ab_id}' ({side_key})")
        if low in _UNMIGRATED_CLASS_TOKENS:
            issues.append(f"Unmigrated class qualifier '{ident}' in identifiers of '{ab_id}' ({side_key})")
        if low in _UNMIGRATED_GROUP_BOOL_TOKENS:
            issues.append(f"Unmigrated group boolean token '{ident}' in identifiers of '{ab_id}' ({side_key})")
        if low in _UNMIGRATED_LAMB_ICON_TOKENS:
            issues.append(f"Unmigrated lamb icon token '{ident}' in identifiers of '{ab_id}' ({side_key})")
        if low in _UNMIGRATED_ROYAL_TOKENS:
            issues.append(f"Uncanonical royal token '{ident}' in identifiers of '{ab_id}' ({side_key})")
        if low in _PLURAL_SUBTYPE_SET:
            issues.append(f"Unsplit/plural identifier '{ident}' in '{ab_id}' ({side_key})")
        if low in UNMIGRATED_PHASE5A_IDENTIFIER_TOKENS:
            issues.append(f"Unmigrated Phase 5a filter '{ident}' in identifiers of '{ab_id}' ({side_key})")
        if parse_stat_filters(ident):
            issues.append(f"Unmigrated stat filter '{ident}' in identifiers of '{ab_id}' ({side_key})")
        ident_str = str(ident).strip()
        if ident_str not in allowed_set:
            msg = f"Unknown non-ORDIR selector identifier '{ident_str}' in '{ab_id}' ({side_key})"
            issues.append(msg)
            if finding_ctx is not None:
                log_finding(
                    card_name=finding_ctx.get("card_name", ab_id),
                    issue_type="UNKNOWN_SELECTOR_IDENTIFIER",
                    details=msg,
                    resolved=False,
                    raw_ability=finding_ctx.get("raw_ability", ""),
                    card_identifier=finding_ctx.get("card_identifier", ""),
                )
    for sf in sel.stat_filters or []:
        if sf.value is None and not sf.variable:
            issues.append(f"StatFilter without value or variable in '{ab_id}' ({side_key})")
    for branch in getattr(sel, "any_of", None) or []:
        _audit_selector_invariants(
            branch,
            ab_id,
            side_key,
            issues,
            enforce_self_whitelist=False,
            allowed_identifiers=allowed_set,
            finding_ctx=finding_ctx,
        )
    ub = getattr(sel, "used_by", None)
    if ub is not None and not isinstance(ub, str):
        _audit_selector_invariants(
            ub,
            ab_id,
            side_key,
            issues,
            enforce_self_whitelist=False,
            allowed_identifiers=allowed_set,
            finding_ctx=finding_ctx,
        )
    excl = getattr(sel, "exclude", None)
    if excl is not None:
        _audit_selector_invariants(
            excl,
            ab_id,
            side_key,
            issues,
            enforce_self_whitelist=False,
            allowed_identifiers=allowed_set,
            finding_ctx=finding_ctx,
        )
    cnt_dyn = getattr(getattr(sel, "count", None), "dynamic", None)
    if cnt_dyn and getattr(cnt_dyn, "selector", None):
        _audit_selector_invariants(
            cnt_dyn.selector,
            ab_id,
            side_key,
            issues,
            allowed_identifiers=allowed_set,
            finding_ctx=finding_ctx,
        )
CONFIG_FILE = BASE_DIR / "config.json"
with CONFIG_FILE.open("r", encoding="utf-8") as _cf:
    _config = json.load(_cf)

INPUT_FILE = BASE_DIR / _config.get("card_abilities_raw", "data/card_abilities_raw.json")
OUTPUT_LOGIC_FILE = BASE_DIR / _config.get("cards_logic_json", "data/dist/cards_logic.json")
OUTPUT_CONSTANTS_FILE = BASE_DIR / "data" / "dist" / "ast_constants.json"
OUTPUT_HIERARCHY_FILE = BASE_DIR / _config.get("card_hierarchy_json", "data/dist/cardHierarchy.json")
REPORT_LOG = BASE_DIR / _config.get("logic_verification_report", "data/logic_verification_report.log")
CARDS_EXT_FILE = BASE_DIR / _config.get("cards_extended_with_ordir_fuzzy", "data/cards_extended_with_ordir_fuzzy.json")


def merge_side_ast(
    existing_side: Optional[Dict[str, Any]],
    incoming_ast: Dict[str, Any],
    is_star_entry: bool = False,
) -> Dict[str, Any]:
    """Merges an incoming Stage 9 AST into an existing Stage 8/9 side payload without data loss.

    Preserves deterministic ``is_star=True`` abilities when merging regular ``top``/``shared`` AI
    abilities, and conversely preserves regular abilities when merging a ``side="star"`` AI entry.

    Args:
        existing_side: Existing serialized CardSideLogic dict on the target side, or None.
        incoming_ast: Incoming serialized CardSideLogic dict from Stage 9.
        is_star_entry: True when the incoming Stage 9 entry had ``side="star"``.

    Returns:
        Merged CardSideLogic dictionary ready for schema validation and verification.
    """
    incoming = copy.deepcopy(incoming_ast)
    if is_star_entry:
        for ab in incoming.get("abilities", []):
            ab["is_star"] = True
            raw_trig = ab.get("trigger_event")
            if isinstance(raw_trig, list):
                if not raw_trig:
                    ab["trigger_event"] = TriggerEvent.STAR_PHASE.value
            else:
                trig = str(raw_trig or "").strip().lower()
                if not trig or trig == "star":
                    ab["trigger_event"] = TriggerEvent.STAR_PHASE.value
            ab_id = ab.get("ability_id") or "ability"
            if not ab_id.lower().startswith("star_"):
                ab["ability_id"] = f"star_{ab_id}"
            if ab.get("activation_mode") != "triggered":
                ab["activation_mode"] = "triggered"

    if not existing_side:
        return incoming

    merged = copy.deepcopy(existing_side)
    existing_abs = list(merged.get("abilities", []))
    incoming_abs = list(incoming.get("abilities", []))

    if is_star_entry:
        # Keep existing regular (non-star) abilities and supply incoming Star abilities
        regular_abs = [ab for ab in existing_abs if not ab.get("is_star")]
        merged["abilities"] = regular_abs + incoming_abs
    else:
        incoming_has_star = any(bool(ab.get("is_star")) for ab in incoming_abs)
        incoming_has_reg = any(not bool(ab.get("is_star")) for ab in incoming_abs)
        if incoming_has_star and not incoming_has_reg:
            regular_abs = [ab for ab in existing_abs if not ab.get("is_star")]
            merged["abilities"] = regular_abs + incoming_abs
        elif incoming_has_star:
            merged["abilities"] = incoming_abs
        else:
            # Retain deterministically parsed is_star abilities alongside incoming regular abilities
            existing_star_abs = [ab for ab in existing_abs if ab.get("is_star")]
            merged["abilities"] = existing_star_abs + incoming_abs

    seen_mods = {
        (m.get("modifier_type"), m.get("applies_to"))
        for m in merged.get("modifiers", [])
        if isinstance(m, dict)
    }
    merged_mods = list(merged.get("modifiers", []))
    for m in incoming.get("modifiers", []):
        sig = (m.get("modifier_type"), m.get("applies_to")) if isinstance(m, dict) else None
        if sig not in seen_mods:
            merged_mods.append(m)
            seen_mods.add(sig)
    merged["modifiers"] = merged_mods

    for meta_key in ("gender", "is_generic", "is_human", "is_gospel", "is_cloud", "is_star", "is_meek"):
        if merged.get(meta_key) is None and incoming.get(meta_key) is not None:
            merged[meta_key] = incoming[meta_key]
    if not merged.get("classes") and incoming.get("classes"):
        merged["classes"] = list(incoming["classes"])

    return merged


def _combine_raw_texts_for_side(
    side_key: str,
    side_logic: CardSideLogic,
    raw_abilities: Dict[str, str],
) -> tuple[str, str]:
    """Resolves banding raw context text and fact-matrix raw text for a card side.

    Matches Star-only parsed sides solely against Star text so partially parsed cards
    with an unparsed regular side are not falsely rejected by ``verify_fact_matrix``.

    Args:
        side_key: Target side key (``top``, ``bottom``, or ``shared``).
        side_logic: Validated CardSideLogic instance for the side.
        raw_abilities: Mapping of raw text sources (``top``, ``bottom``, ``shared``, ``star``).

    Returns:
        Tuple of ``(raw_text_for_banding_checks, raw_text_for_fact_matrix)``.
    """
    base_reg = (raw_abilities.get(side_key) or raw_abilities.get("shared") or "").strip()
    star_txt = (raw_abilities.get("star") or "").strip()

    banding_parts = []
    if base_reg:
        banding_parts.append(base_reg)
    elif raw_abilities.get("top") and side_key != "bottom":
        banding_parts.append(raw_abilities["top"].strip())
    if star_txt and side_key in ("top", "shared") and star_txt not in " ".join(banding_parts):
        banding_parts.append(star_txt)
    banding_text = " ".join(p for p in banding_parts if p)

    has_star = any(ab.is_star for ab in side_logic.abilities)
    has_reg = any(not ab.is_star for ab in side_logic.abilities)

    if has_star and not has_reg:
        fact_text = star_txt or base_reg
    elif has_star and has_reg:
        if star_txt and star_txt.lower() not in base_reg.lower():
            fact_text = f"{base_reg} {star_txt}".strip()
        else:
            fact_text = base_reg or star_txt
    else:
        fact_text = base_reg

    return banding_text, fact_text


def _is_trivial_ability_text(text: Any) -> bool:
    """Returns True when a SpecialAbility text represents no executable ability."""
    cleaned = str(text or "").strip().lower()
    return cleaned in _TRIVIAL_ABILITY_TEXTS


def _collect_unresolved_selectors(node: Any, path: str = "") -> List[tuple[str, List[str]]]:
    """Walks a serialized CardSideLogic dict and collects selectors with unresolved card_titles."""
    hits: List[tuple[str, List[str]]] = []
    if isinstance(node, dict):
        titles = node.get("card_titles")
        if titles and not node.get("target_card_ids"):
            hits.append((path, list(titles)))
        for k, v in node.items():
            hits.extend(_collect_unresolved_selectors(v, f"{path}.{k}" if path else k))
    elif isinstance(node, list):
        for idx, item in enumerate(node):
            hits.extend(_collect_unresolved_selectors(item, f"{path}[{idx}]"))
    return hits


def audit_ext_coverage(
    ext_cards: List[Dict[str, Any]],
    raw_map: Dict[str, Dict[str, Any]],
    dist_map: Dict[str, Dict[str, Any]],
) -> Dict[str, List[str]]:
    """Audits Stage 10 logic coverage and structural consistency against extended card data.

    All checks are non-blocking and reported as structured sections in
    ``logic_verification_report.log`` without excluding otherwise valid cards from export.

    Args:
        ext_cards: Canonical extended card list from ``cards_extended_with_ordir_fuzzy.json``.
        raw_map: Combined Stage 8 + Stage 9 card logic map.
        dist_map: Exportable clean distribution card map.

    Returns:
        Dictionary mapping audit category names to formatted finding lines.
    """
    sections: Dict[str, List[str]] = {
        "missing_from_logic": [],
        "orphaned_ids": [],
        "missing_regular_sides": [],
        "missing_star_abilities": [],
        "shared_vs_top_deviations": [],
        "unresolved_card_titles": [],
    }
    ext_ids: set[str] = set()

    for c in ext_cards:
        cid = str(c.get("Id", "")).strip()
        if not cid:
            continue
        ext_ids.add(cid)
        cname = get_card_name(c) or f"Card {cid}"
        sides_dict = c.get("CardSides", {})
        is_dual = isinstance(sides_dict.get("bottom"), dict)

        logic_entry = dist_map.get(cid)
        if not logic_entry:
            status = "rejected_by_verifier" if cid in raw_map else "missing_from_raw_and_ai"
            sections["missing_from_logic"].append(f"[{cid}] {cname} ({status})")
            logic_entry = raw_map.get(cid)
            if not logic_entry:
                continue

        sides_ast = logic_entry.get("sides", {})
        star_sa = get_star_ability(c).strip()
        shared_sa = (
            (c.get("SpecialAbility") or "")
            or (sides_dict.get("shared", {}).get("SpecialAbility", "") if isinstance(sides_dict.get("shared"), dict) else "")
        ).strip()
        direct_top_sa = (
            sides_dict.get("top", {}).get("SpecialAbility", "")
            if isinstance(sides_dict.get("top"), dict)
            else ""
        ) or ""
        direct_bottom_sa = (
            sides_dict.get("bottom", {}).get("SpecialAbility", "")
            if isinstance(sides_dict.get("bottom"), dict)
            else ""
        ) or ""
        has_shared_regular_sa = bool(
            shared_sa and not re.match(r"^(?:STAR\s*:|\(\s*Star\s*\))", shared_sa, re.I)
        )

        def _has_regular_logic(s_node: Optional[Dict[str, Any]]) -> bool:
            if not s_node:
                return False
            has_reg_ab = any(not ab.get("is_star") for ab in s_node.get("abilities", []))
            return has_reg_ab or bool(s_node.get("modifiers"))

        # 1. Missing regular non-trivial SpecialAbility sides (uses direct CardSides keys without fallback)
        if is_dual:
            if not _is_trivial_ability_text(direct_top_sa):
                if not _has_regular_logic(sides_ast.get("top")):
                    sections["missing_regular_sides"].append(
                        f"[{cid}] {cname} | missing/empty 'top' side | ext_top={direct_top_sa!r}"
                    )
            if not _is_trivial_ability_text(direct_bottom_sa):
                if not _has_regular_logic(sides_ast.get("bottom")):
                    sections["missing_regular_sides"].append(
                        f"[{cid}] {cname} | missing/empty 'bottom' side | ext_bottom={direct_bottom_sa!r}"
                    )
            if has_shared_regular_sa and not _is_trivial_ability_text(shared_sa):
                if not _has_regular_logic(sides_ast.get("shared")):
                    sections["missing_regular_sides"].append(
                        f"[{cid}] {cname} | missing/empty 'shared' side | ext_shared={shared_sa!r}"
                    )
        else:
            expected_single_sa = shared_sa if has_shared_regular_sa else direct_top_sa
            if not _is_trivial_ability_text(expected_single_sa):
                if not _has_regular_logic(sides_ast.get("top")):
                    sections["missing_regular_sides"].append(
                        f"[{cid}] {cname} | missing/empty 'top' side | ext={expected_single_sa!r}"
                    )

        # 2. Missing StarAbility
        if not _is_trivial_ability_text(star_sa):
            has_star_ast = any(
                bool(ab.get("is_star"))
                for s_data in sides_ast.values()
                for ab in s_data.get("abilities", [])
            )
            if not has_star_ast:
                kind = "dual" if is_dual else "single"
                sections["missing_star_abilities"].append(
                    f"[{cid}] {cname} ({kind}) | missing is_star AST | star={star_sa!r}"
                )

        # 3. Shared vs Top side deviations
        has_shared_ast = "shared" in sides_ast
        has_top_ast = "top" in sides_ast
        if not is_dual and has_shared_ast:
            sections["shared_vs_top_deviations"].append(
                f"[{cid}] {cname} | single-sided card uses 'shared' in logic (sides={sorted(sides_ast)})"
            )
        elif (
            is_dual
            and has_shared_ast
            and not has_top_ast
            and not has_shared_regular_sa
            and not _is_trivial_ability_text(direct_top_sa)
        ):
            sections["shared_vs_top_deviations"].append(
                f"[{cid}] {cname} | dual card has 'shared' without 'top' despite non-trivial direct top SA"
            )
        elif not is_dual and isinstance(sides_dict.get("shared"), dict) and not isinstance(sides_dict.get("top"), dict):
            if has_shared_regular_sa and not _is_trivial_ability_text(shared_sa) and has_top_ast:
                sections["shared_vs_top_deviations"].append(
                    f"[{cid}] {cname} | ext CardSides uses 'shared' (no 'top') while logic stores under 'top'"
                )

        # 4. Unresolved card_titles without target_card_ids
        for skey, s_data in sides_ast.items():
            for path, titles in _collect_unresolved_selectors(s_data, skey):
                sections["unresolved_card_titles"].append(
                    f"[{cid}] {cname} | {path} | card_titles={titles}"
                )

    for rid in sorted(set(raw_map.keys()) - ext_ids):
        sections["orphaned_ids"].append(f"[{rid}] present in raw/AI logic but absent from extended DB")

    return sections


def verify_card_logic(
    card_id: str,
    card_data: Dict[str, Any],
    linker: CardLinker | None = None,
    has_star_ability: bool = False,
    is_dual_card: bool = False,
    side_types: Dict[str, str] | None = None,
    side_genders: Dict[str, str] | None = None,
    side_generics: Dict[str, bool] | None = None,
    side_humans: Dict[str, bool] | None = None,
    side_gospels: Dict[str, bool] | None = None,
    side_clouds: Dict[str, bool] | None = None,
    side_stars: Dict[str, bool] | None = None,
    side_meeks: Dict[str, bool] | None = None,
    side_classes: Dict[str, List[str]] | None = None,
    raw_abilities: Dict[str, str] | None = None,
    card_name: str = "",
) -> tuple[List[str], Dict[str, Any] | None]:
    """Audits CardLogic node integrity and links referenced card_titles to canonical IDs.

    Args:
        card_id: Unique card identifier.
        card_data: Raw dictionary representation of CardLogic.
        linker: Optional CardLinker instance for resolving card_titles to IDs.
        has_star_ability: True if the card has a card-wide StarAbility in extended card data.
        is_dual_card: True if the card has a bottom side in extended card data.
        side_types: Optional mapping of side keys ('top', 'bottom') to CardType strings.
        side_genders: Optional mapping of side keys to resolved character Gender strings.
        side_generics: Optional mapping of side keys to resolved IsGeneric booleans.
        side_humans: Optional mapping of side keys to resolved IsHuman booleans.
        side_classes: Optional mapping of side keys to normalized Classes lists.
        raw_abilities: Optional mapping of card sides to raw ability texts for factual matrix audit.

    Returns:
        Tuple of (issues list, compiled/linked data dict or None).
    """
    issues: List[str] = []

    try:
        card_logic = CardLogic.model_validate(card_data)
    except Exception as e:
        return [f"Schema validation failure: {e}"], None

    if "shared" in card_logic.sides and not is_dual_card and "bottom" not in card_logic.sides:
        if "top" in card_logic.sides:
            issues.append("Conflicting 'shared' and 'top' sides on single-sided card (expected 'top' only)")
        else:
            issues.append("Orphaned 'shared' side on single-sided card (expected 'top')")

    for side_key, side_logic in card_logic.sides.items():
        raw_text_for_side = ""
        raw_text_for_fact = ""
        if raw_abilities:
            raw_text_for_side, raw_text_for_fact = _combine_raw_texts_for_side(
                side_key, side_logic, raw_abilities
            )
        side_card_type = ""
        if side_types:
            side_card_type = side_types.get(side_key) or side_types.get("top", "")
        resolved_side_gender = _resolve_side_metadata_value(side_genders, side_key, side_types)
        if resolved_side_gender in GENDERS:
            side_logic.gender = resolved_side_gender  # type: ignore[assignment]
        resolved_side_generic = _resolve_side_metadata_value(side_generics, side_key, side_types)
        if isinstance(resolved_side_generic, bool):
            side_logic.is_generic = resolved_side_generic
        resolved_side_human = _resolve_side_metadata_value(side_humans, side_key, side_types)
        if isinstance(resolved_side_human, bool):
            side_logic.is_human = resolved_side_human
        resolved_side_gospel = _resolve_side_metadata_value(side_gospels, side_key, side_types)
        if isinstance(resolved_side_gospel, bool):
            side_logic.is_gospel = resolved_side_gospel
        resolved_side_cloud = _resolve_side_metadata_value(side_clouds, side_key, side_types)
        if isinstance(resolved_side_cloud, bool):
            side_logic.is_cloud = resolved_side_cloud
        resolved_side_star = _resolve_side_metadata_value(side_stars, side_key, side_types)
        if isinstance(resolved_side_star, bool):
            side_logic.is_star = resolved_side_star
        resolved_side_meek = _resolve_side_metadata_value(side_meeks, side_key, side_types)
        if isinstance(resolved_side_meek, bool):
            side_logic.is_meek = resolved_side_meek
        resolved_side_classes = _resolve_side_metadata_value(side_classes, side_key, side_types)
        if resolved_side_classes:
            side_logic.classes = list(resolved_side_classes)
        # Auto-renumber duplicate step indices before normalizing chained targets
        for ability in side_logic.abilities:
            cost_steps = [c.step for c in ability.costs]
            if len(cost_steps) != len(set(cost_steps)):
                for idx, cost in enumerate(ability.costs, start=1):
                    cost.step = idx
            eff_steps = [e.step for e in ability.effects]
            if len(eff_steps) != len(set(eff_steps)) or bool(set(cost_steps) & set(eff_steps)):
                offset = max(cost_steps) if cost_steps else 0
                for idx, eff in enumerate(ability.effects, start=1):
                    eff.step = offset + idx

        normalize_chained_targets(side_logic)
        has_explicit_star_ab = any(
            ability.is_star or ability.ability_id.lower().startswith("star_")
            for ability in side_logic.abilities
        )
        has_regular_shared_text = bool(
            raw_abilities
            and raw_abilities.get("shared")
            and raw_abilities["shared"].strip() != raw_abilities.get("star", "").strip()
        )
        for ability in side_logic.abilities:
            if (
                side_key == "shared"
                and has_star_ability
                and not has_explicit_star_ab
                and not has_regular_shared_text
            ) or (
                has_star_ability and (ability.is_star or ability.ability_id.lower().startswith("star_"))
            ):
                ability.is_star = True
                if not ability.trigger_event:
                    ability.trigger_event = TriggerEvent.STAR_PHASE
                if not ability.ability_id.lower().startswith("star_"):
                    ability.ability_id = f"star_{ability.ability_id}"
                if ability.activation_mode != ActivationMode.TRIGGERED:
                    ability.activation_mode = ActivationMode.TRIGGERED
            # Check sequential integrity within costs
            seen_cost_steps = set()
            for cost in ability.costs:
                if cost.step in seen_cost_steps:
                    issues.append(f"Duplicate step index {cost.step} in costs of '{ability.ability_id}' ({side_key})")
                seen_cost_steps.add(cost.step)

            # Check sequential integrity and chained references within effects
            seen_eff_steps = set()
            prior_steps = set(seen_cost_steps)
            for eff in ability.effects:
                if eff.step in seen_eff_steps:
                    issues.append(f"Duplicate step index {eff.step} in ability '{ability.ability_id}' ({side_key})")
                seen_eff_steps.add(eff.step)

                # Check chained target reference validity
                if eff.target and eff.target.selection_mode == SelectionMode.CHAINED_TARGET:
                    ref = eff.target.ref_step
                    if ref is None:
                        issues.append(f"Step {eff.step} uses CHAINED_TARGET but ref_step is missing in '{ability.ability_id}'")
                    elif ref >= eff.step or ref not in prior_steps:
                        issues.append(f"Step {eff.step} references non-prior step {ref} in '{ability.ability_id}'")
                prior_steps.add(eff.step)

                # Check Land of Bondage constraints per REG
                if eff.destination == Zone.LAND_OF_BONDAGE:
                    if eff.action != ActionVerb.CAPTURE and (not eff.target or eff.target.target_type != "lost_soul"):
                        # Characters are allowed via CAPTURE; lost souls are allowed directly
                        issues.append(f"Step {eff.step} moves to Land of Bondage without CAPTURE or Lost Soul in '{ability.ability_id}'")

                # Auto-normalize contradictory duration on instant actions (e.g. discard with permanent duration)
                if eff.action in (ActionVerb.DISCARD, ActionVerb.DRAW, ActionVerb.BANISH) and eff.duration in (Duration.PERMANENT, "permanent"):
                    eff.duration = Duration.INSTANT

                # Sanitize and normalize DRAW semantics across rule-based and AI-generated ASTs
                if eff.action == ActionVerb.DRAW:
                    if eff.destination is None:
                        eff.destination = Zone.HAND
                    if eff.target is None:
                        eff.target = TargetSelector(
                            selection_mode=SelectionMode.AUTOMATIC_NEXT,
                            zone_owner="controller",
                            scope=[Zone.DECK],
                            count=DynamicValue.from_int(1)
                        )
                    else:
                        if eff.target.scope != [Zone.DECK]:
                            eff.target.scope = [Zone.DECK]
                        if eff.target.selection_mode == SelectionMode.AUTOMATIC_ALL:
                            eff.target.selection_mode = SelectionMode.AUTOMATIC_NEXT
                        elif eff.target.selection_mode == SelectionMode.AUTOMATIC_LAST:
                            if raw_text_for_side and not re.search(r"\bbottom\b", raw_text_for_side, re.IGNORECASE):
                                issues.append(
                                    f"Draw effect uses selection_mode='automatic_last' without 'bottom' in text "
                                    f"in '{ability.ability_id}' ({side_key}); expected 'automatic_next'"
                                )
                        elif eff.target.selection_mode != SelectionMode.AUTOMATIC_NEXT:
                            issues.append(
                                f"Invalid selection_mode='{eff.target.selection_mode.value}' on 'draw' effect "
                                f"in '{ability.ability_id}' ({side_key}); expected 'automatic_next'"
                            )

                # Sanitize and normalize DISCARD semantics across rule-based and AI-generated ASTs
                if eff.action == ActionVerb.DISCARD:
                    if eff.destination is None:
                        eff.destination = Zone.DISCARD_PILE
                    if eff.target:
                        if eff.target.target_type == "evil card":
                            eff.target.target_type = "card"
                            if not eff.target.alignment:
                                eff.target.alignment = "evil"
                        elif eff.target.target_type == "good card":
                            eff.target.target_type = "card"
                            if not eff.target.alignment:
                                eff.target.alignment = "good"
                        if eff.target.alignment == "evil" and eff.target.zone_owner == "controller":
                            eff.target.zone_owner = "either"

                # Normalize standard BAND scope and validate against alignment hallucinations
                if eff.action == ActionVerb.BAND and eff.target:
                    if eff.target.scope in ([Zone.IN_PLAY], [Zone.BATTLE], [Zone.IN_PLAY, Zone.HAND]) and not _BAND_ZONE_RESTRICTION_RE.search(raw_text_for_side):
                        eff.target.scope = [Zone.HAND, Zone.TERRITORY]
                    if raw_text_for_side:
                        import re as _re
                        if side_card_type in ("EE", "Evil Character", "Curse") and (
                            eff.target.target_type == "hero" or eff.target.alignment == "good"
                        ):
                            if not _re.search(r"\b(?:hero|heroes|good)\b", raw_text_for_side, _re.I):
                                issues.append(
                                    f"Banding alignment hallucination in '{ability.ability_id}' ({side_key}): "
                                    f"{side_card_type} bands to hero/good without raw text support"
                                )
                        elif side_card_type in ("GE", "Hero", "Covenant") and (
                            eff.target.target_type == "evil_character" or eff.target.alignment == "evil"
                        ):
                            if not _re.search(r"\b(?:evil\s+characters?|evil)\b", raw_text_for_side, _re.I):
                                issues.append(
                                    f"Banding alignment hallucination in '{ability.ability_id}' ({side_key}): "
                                    f"{side_card_type} bands to evil_character/evil without raw text support"
                                )

            # Resolve card_titles and title-substring queries first when linker is provided
            if linker:
                _link_selector_targets(ability.trigger_subject, linker)
                _link_selector_targets(ability.trigger_source, linker)
                for cond in ability.conditions:
                    _link_selector_targets(cond.selector, linker)
                for cost in ability.costs:
                    _link_selector_targets(cost.target, linker)
                    _link_stat_mod_targets(cost.strength_mod, linker)
                    _link_stat_mod_targets(cost.toughness_mod, linker)
                for eff in ability.effects:
                    _link_selector_targets(eff.target, linker)
                    _link_stat_mod_targets(eff.strength_mod, linker)
                    _link_stat_mod_targets(eff.toughness_mod, linker)
                    if eff.protection_filter:
                        for cs in eff.protection_filter.card_sources:
                            _link_selector_targets(cs, linker)

            # Audit trigger_event, trigger_subject, trigger_source & selector invariants
            allowed_idents = _get_allowed_selector_identifiers(linker)
            resolved_card_name = str(card_name or card_data.get("card_name") or card_id)
            finding_ctx = {
                "card_name": resolved_card_name,
                "card_identifier": str(card_id),
                "raw_ability": str(raw_text_for_side or ""),
            }
            if ability.activation_mode == ActivationMode.TRIGGERED:
                if not ability.trigger_event:
                    issues.append(f"Missing required trigger_event on triggered ability '{ability.ability_id}' ({side_key})")
            elif ability.trigger_event or ability.trigger_subject or ability.trigger_source:
                issues.append(
                    f"Unexpected trigger_event/trigger_subject/trigger_source on non-triggered ({ability.activation_mode.value}) ability '{ability.ability_id}' ({side_key})"
                )
            if ability.trigger_subject:
                _audit_selector_invariants(
                    ability.trigger_subject,
                    ability.ability_id,
                    side_key,
                    issues,
                    allowed_identifiers=allowed_idents,
                    finding_ctx=finding_ctx,
                )
            if ability.trigger_source:
                _audit_selector_invariants(
                    ability.trigger_source,
                    ability.ability_id,
                    side_key,
                    issues,
                    allowed_identifiers=allowed_idents,
                    finding_ctx=finding_ctx,
                )
            for cond in ability.conditions:
                if cond.selector:
                    _audit_selector_invariants(
                        cond.selector,
                        ability.ability_id,
                        side_key,
                        issues,
                        allowed_identifiers=allowed_idents,
                        finding_ctx=finding_ctx,
                    )
            for cost in ability.costs:
                if cost.action == ActionVerb.UNKNOWN:
                    issues.append(f"Forbidden action 'unknown' in cost of '{ability.ability_id}' ({side_key})")
                elif cost.action in NON_CANONICAL_EFFECT_ACTIONS:
                    issues.append(f"Non-canonical action '{cost.action.value}' in cost of '{ability.ability_id}' ({side_key})")
                if (
                    cost.action in (ActionVerb.REVEAL, ActionVerb.LOOK)
                    and cost.target is not None
                    and cost.target.selection_mode in (
                        SelectionMode.AUTOMATIC_ALL,
                        SelectionMode.AUTOMATIC_NEXT,
                        SelectionMode.AUTOMATIC_LAST,
                    )
                    and raw_text_for_side
                    and _COLON_REVEAL_LOOK_RE.search(raw_text_for_side)
                ):
                    issues.append(
                        f"Colon context-scope '{cost.action.value}' placed in costs instead of effects[0] "
                        f"with creates_context_scope=True in '{ability.ability_id}' ({side_key})"
                    )
                if cost.action == ActionVerb.BAND and cost.target:
                    if cost.target.scope in ([Zone.IN_PLAY], [Zone.BATTLE], [Zone.IN_PLAY, Zone.HAND]) and not _BAND_ZONE_RESTRICTION_RE.search(raw_text_for_side):
                        cost.target.scope = [Zone.HAND, Zone.TERRITORY]
                if cost.target:
                    _audit_selector_invariants(
                        cost.target,
                        ability.ability_id,
                        side_key,
                        issues,
                        enforce_self_whitelist=True,
                        allowed_identifiers=allowed_idents,
                        finding_ctx=finding_ctx,
                    )
                    _audit_self_target_alignment(
                        cost.target,
                        ability.ability_id,
                        side_key,
                        side_card_type,
                        issues,
                    )
                    _audit_selection_mode_and_private_owner(
                        cost,
                        ability.ability_id,
                        side_key,
                        raw_text_for_side,
                        issues,
                    )
                    _audit_private_zone_either_owner(
                        cost,
                        ability,
                        side_key,
                        (raw_abilities.get("star") or raw_text_for_side) if (raw_abilities and ability.is_star) else (
                            (raw_abilities.get(side_key) or raw_abilities.get("shared") or raw_text_for_side) if raw_abilities else raw_text_for_side
                        ),
                        issues,
                    )
                    _audit_dynamic_value(
                        cost.target.count,
                        "cost.target.count",
                        ability.ability_id,
                        side_key,
                        issues,
                        allowed_identifiers=allowed_idents,
                        finding_ctx=finding_ctx,
                    )
                for mod_name, mod_attr in (("cost.strength_mod", cost.strength_mod), ("cost.toughness_mod", cost.toughness_mod)):
                    _audit_dynamic_value(
                        mod_attr,
                        mod_name,
                        ability.ability_id,
                        side_key,
                        issues,
                        allowed_identifiers=allowed_idents,
                        finding_ctx=finding_ctx,
                    )
                _audit_zone_move_destination(
                    cost,
                    "cost",
                    ability.ability_id,
                    side_key,
                    raw_text_for_side,
                    issues,
                )
            for eff in ability.effects:
                if eff.action == ActionVerb.UNKNOWN:
                    issues.append(f"Forbidden action 'unknown' in '{ability.ability_id}' ({side_key})")
                elif eff.action in NON_CANONICAL_EFFECT_ACTIONS:
                    issues.append(f"Non-canonical action '{eff.action.value}' in '{ability.ability_id}' ({side_key})")
                if eff.action == ActionVerb.BEGIN_NEW_PHASE and eff.target_phase is None:
                    issues.append(f"Missing required target_phase on 'begin a new phase' in '{ability.ability_id}' ({side_key})")
                if eff.action == ActionVerb.MODIFY_STATS and eff.strength_mod is None and eff.toughness_mod is None:
                    issues.append(f"modify_stats effect without strength_mod or toughness_mod in '{ability.ability_id}' ({side_key})")
                _audit_zone_move_destination(
                    eff,
                    "effect",
                    ability.ability_id,
                    side_key,
                    raw_text_for_side,
                    issues,
                )
                if eff.target:
                    _audit_selector_invariants(
                        eff.target,
                        ability.ability_id,
                        side_key,
                        issues,
                        enforce_self_whitelist=True,
                        allowed_identifiers=allowed_idents,
                        finding_ctx=finding_ctx,
                    )
                    _audit_self_target_alignment(
                        eff.target,
                        ability.ability_id,
                        side_key,
                        side_card_type,
                        issues,
                    )
                    _audit_selection_mode_and_private_owner(
                        eff,
                        ability.ability_id,
                        side_key,
                        raw_text_for_side,
                        issues,
                    )
                    _audit_private_zone_either_owner(
                        eff,
                        ability,
                        side_key,
                        (raw_abilities.get("star") or raw_text_for_side) if (raw_abilities and ability.is_star) else (
                            (raw_abilities.get(side_key) or raw_abilities.get("shared") or raw_text_for_side) if raw_abilities else raw_text_for_side
                        ),
                        issues,
                    )
                    _audit_dynamic_value(
                        eff.target.count,
                        "target.count",
                        ability.ability_id,
                        side_key,
                        issues,
                        allowed_identifiers=allowed_idents,
                        finding_ctx=finding_ctx,
                    )
                for mod_name, mod_attr in (("strength_mod", eff.strength_mod), ("toughness_mod", eff.toughness_mod)):
                    _audit_dynamic_value(
                        mod_attr,
                        mod_name,
                        ability.ability_id,
                        side_key,
                        issues,
                        allowed_identifiers=allowed_idents,
                        finding_ctx=finding_ctx,
                    )
                if eff.protection_filter:
                    for p_act in list(eff.protection_filter.actions) + list(eff.protection_filter.except_actions):
                        if p_act in (ActionVerb.UNKNOWN, ActionVerb.RETURN_TO_HAND, ActionVerb.REMOVE_FROM_GAME):
                            issues.append(f"Non-canonical action '{p_act.value}' in protection_filter of '{ability.ability_id}' ({side_key})")
                    for cs in eff.protection_filter.card_sources:
                        _audit_selector_invariants(
                            cs,
                            ability.ability_id,
                            side_key,
                            issues,
                            allowed_identifiers=allowed_idents,
                            finding_ctx=finding_ctx,
                        )
                    quals = eff.protection_filter.qualifiers or []
                    for q in quals:
                        if re.search(r"^\s*except\b", q, re.I) and not re.search(r"\bplayer\s+with\b", q, re.I):
                            issues.append(
                                f"Unstructured card-source exception qualifier '{q}' in protection_filter of '{ability.ability_id}' ({side_key}); model via card_sources[].exclude"
                            )
                    if (
                        eff.action in (ActionVerb.PROTECT, ActionVerb.IMMUNE)
                        and raw_text_for_side
                        and ActionVerb.RESCUE in eff.protection_filter.actions
                        and re.search(
                            r"\b(?:may\s+only\s+be\s+rescued\s+by|protected\s+from\s+rescue[^.]*\bexcept\s+by|protect\b[^.]*\bfrom\s+rescue[^.]*\bexcept\s+by)\b",
                            raw_text_for_side,
                            re.I,
                        )
                    ):
                        has_player_qual = any(re.search(r"\bplayer\s+with\b", q, re.I) for q in quals)
                        has_src_exclude = any(cs.exclude is not None for cs in eff.protection_filter.card_sources)
                        if not has_player_qual and (not eff.protection_filter.card_sources or not has_src_exclude):
                            issues.append(
                                f"Inverted or missing card_sources[].exclude for rescue exception in '{ability.ability_id}' ({side_key})"
                            )
                    if eff.action in (ActionVerb.DISCARD, ActionVerb.WITHDRAW) and eff.protection_filter.card_sources:
                        issues.append(
                            f"Unexpected protection_filter.card_sources on {eff.action.value} effect in '{ability.ability_id}' ({side_key}); use target.exclude instead"
                        )
                    if (
                        eff.action == ActionVerb.PROTECT
                        and eff.protection_filter.except_actions
                        and not eff.protection_filter.actions
                        and not eff.protection_filter.card_sources
                    ):
                        issues.append(
                            f"protection_filter has except_actions without base actions or card_sources in '{ability.ability_id}' ({side_key})"
                        )
                    if eff.protection_filter.actions and eff.protection_filter.except_actions:
                        issues.append(
                            f"Contradictory protection_filter has both actions and except_actions in '{ability.ability_id}' ({side_key})"
                        )
                if eff.action in (ActionVerb.PROTECT, ActionVerb.IMMUNE) and eff.target:
                    for ident in eff.target.identifiers:
                        if ident.lower() in ("harm", "rescue", "discard abilities", "capture abilities", "convert abilities"):
                            issues.append(f"Leaked protection cause in target.identifiers: '{ident}' in '{ability.ability_id}'")

            _audit_reg_default_scopes(
                ability,
                side_key,
                (raw_abilities.get("star") or raw_text_for_side) if (raw_abilities and ability.is_star) else (
                    (raw_abilities.get(side_key) or raw_abilities.get("shared") or raw_text_for_side) if raw_abilities else raw_text_for_side
                ),
                issues,
            )

            _audit_exchange_ability(
                ability,
                side_key,
                resolved_card_name,
                raw_text_for_side,
                issues,
                side_card_type=side_card_type,
            )

            # Gate 6: reject manually_triggered on non-permanent Hero/EC/GE/EE without manual activation window
            if (
                ability.activation_mode == ActivationMode.MANUALLY_TRIGGERED
                and not ability.is_star
                and side_card_type in ("Hero", "Evil Character", "GE", "EE")
                and "Territory" not in (side_logic.classes or [])
                and not any(m.modifier_type == ModifierType.LIMIT for m in (ability.modifiers or []))
                and raw_text_for_side
                and not _MANUAL_ACTIVATION_WINDOW_RE.search(raw_text_for_side)
            ):
                issues.append(
                    f"Invalid activation_mode='manually_triggered' on {side_card_type} ability "
                    f"'{ability.ability_id}' ({side_key}) without manual activation window; expected 'immediate'"
                )

            # Check for completely empty ability clause
            if not ability.effects and not ability.costs and not ability.modifiers:
                issues.append(f"Ability '{ability.ability_id}' ({side_key}) has no effects, costs, or modifiers")

        # Verify choice_group structural integrity (no singletons, no missing modal/split groups)
        for cg_name, cg_ab_ids in side_logic.find_singleton_choice_groups().items():
            issues.append(
                f"Singleton choice_group '{cg_name}' on '{cg_ab_ids[0]}' ({side_key}): must link >= 2 abilities"
            )
        if raw_abilities:
            reg_raw_cg = (raw_abilities.get(side_key) or raw_abilities.get("shared") or "").strip()
            star_raw_cg = (raw_abilities.get("star") or "").strip() if side_key in ("top", "shared") else ""
            for cg_match in find_missing_choice_groups(side_logic, reg_raw_cg, star_raw_cg):
                ab_ids = [side_logic.abilities[i].ability_id for i in cg_match.ability_indices]
                issues.append(
                    f"Missing choice_group ({side_key}, {cg_match.kind}) for abilities {ab_ids}: {cg_match.sentence!r}"
                )

        # Verify step-level optionality invariants (otherwise, opponent-may, colon-may)
        reg_raw_opt = (
            (raw_abilities.get(side_key) or raw_abilities.get("shared") or "").strip()
            if raw_abilities
            else ""
        )
        star_raw_opt = (
            (raw_abilities.get("star") or "").strip()
            if (raw_abilities and side_key in ("top", "shared"))
            else ""
        )
        issues.extend(audit_side_step_optionality(side_logic, side_key, reg_raw_opt, star_raw_opt))

        # Audit against raw ability text via factual game-mechanic matrix
        if raw_abilities:
            raw_text = raw_text_for_fact
            if raw_text and raw_text.strip().lower() not in ("none", "n/a", "meek"):
                is_valid, fact_issues = verify_fact_matrix(raw_text, extract_ast_facts(side_logic))
                if not is_valid:
                    for fi in fact_issues:
                        issues.append(f"Fact matrix issue ({side_key}): {fi}")

    return issues, card_logic.model_dump(exclude_none=True)


def run_logic_verifier(export_dist: bool = True) -> None:
    """Audits all raw logic models and generates the production distribution file.

    Args:
        export_dist: Whether to export production files under data/dist/.
    """
    if not INPUT_FILE.exists():
        print(f"Error: Raw logic file not found at {INPUT_FILE}")
        sys.exit(1)

    linker: CardLinker | None = None
    id_to_meta: Dict[str, tuple[str, str]] = {}
    star_card_ids: set[str] = set()
    dual_card_ids: set[str] = set()
    id_to_side_types: Dict[str, Dict[str, str]] = {}
    id_to_side_genders: Dict[str, Dict[str, str]] = {}
    id_to_side_generics: Dict[str, Dict[str, bool]] = {}
    id_to_side_humans: Dict[str, Dict[str, bool]] = {}
    id_to_side_gospels: Dict[str, Dict[str, bool]] = {}
    id_to_side_clouds: Dict[str, Dict[str, bool]] = {}
    id_to_side_stars: Dict[str, Dict[str, bool]] = {}
    id_to_side_meeks: Dict[str, Dict[str, bool]] = {}
    id_to_side_classes: Dict[str, Dict[str, List[str]]] = {}
    id_to_raw_abilities: Dict[str, Dict[str, str]] = {}
    if CARDS_EXT_FILE.exists():
        print(f"Loading extended cards for ID linking from: {CARDS_EXT_FILE}")
        with CARDS_EXT_FILE.open("r", encoding="utf-8") as f:
            ext_cards = json.load(f).get("cards", [])
            linker = CardLinker(ext_cards)
            for c in ext_cards:
                cid = str(c.get("Id", "")).strip()
                if not cid:
                    continue
                id_to_meta[cid] = (get_card_name(c), c.get("OfficialSet", ""))
                star_sa = get_star_ability(c)
                if star_sa or check_is_star_card(c):
                    star_card_ids.add(cid)
                sides_dict = c.get("CardSides", {})
                if "bottom" in sides_dict:
                    dual_card_ids.add(cid)
                st_map: Dict[str, str] = {}
                sg_map: Dict[str, str] = {}
                sgen_map: Dict[str, bool] = {}
                shum_map: Dict[str, bool] = {}
                sgos_map: Dict[str, bool] = {}
                scld_map: Dict[str, bool] = {}
                sstr_map: Dict[str, bool] = {}
                smek_map: Dict[str, bool] = {}
                scls_map: Dict[str, List[str]] = {}
                card_is_gospel = bool(c.get("IsGospel", False))
                card_is_star = bool(c.get("IsStarCard", False))
                real_side_keys = [
                    k for k, v in sides_dict.items()
                    if k != "shared" and isinstance(v, dict)
                ] or ["top"]
                for sk in ("top", "bottom"):
                    t_val = get_side_field(c, sk, "Type")
                    if t_val:
                        st_map[sk] = str(t_val)
                for sk in real_side_keys:
                    t_val = get_side_field(c, sk, "Type")
                    cls_val = get_side_field(c, sk, "Classes")
                    if isinstance(cls_val, list) and cls_val:
                        cls_list = [str(x) for x in cls_val if x]
                        if cls_list:
                            scls_map[sk] = cls_list
                            if sk not in ("top", "bottom"):
                                scls_map.setdefault("top", list(cls_list))
                    sgos_map[sk] = card_is_gospel
                    sstr_map[sk] = card_is_star
                    if sk not in ("top", "bottom"):
                        sgos_map.setdefault("top", card_is_gospel)
                        sstr_map.setdefault("top", card_is_star)
                    ic_val = get_side_field(c, sk, "IsCloud")
                    if isinstance(ic_val, bool):
                        scld_map[sk] = ic_val
                        if sk not in ("top", "bottom"):
                            scld_map.setdefault("top", ic_val)
                    im_val = get_side_field(c, sk, "IsMeek")
                    if isinstance(im_val, bool):
                        smek_map[sk] = im_val
                        if sk not in ("top", "bottom"):
                            smek_map.setdefault("top", im_val)
                    if t_val in CHARACTER_SIDE_TYPES:
                        g_val = get_side_field(c, sk, "Gender")
                        if g_val in GENDERS:
                            sg_map[sk] = str(g_val)
                            if sk not in ("top", "bottom"):
                                sg_map.setdefault("top", str(g_val))
                        ig_val = get_side_field(c, sk, "IsGeneric")
                        if isinstance(ig_val, bool):
                            sgen_map[sk] = ig_val
                            if sk not in ("top", "bottom"):
                                sgen_map.setdefault("top", ig_val)
                        ih_val = get_side_field(c, sk, "IsHuman")
                        if isinstance(ih_val, bool):
                            shum_map[sk] = ih_val
                            if sk not in ("top", "bottom"):
                                shum_map.setdefault("top", ih_val)
                id_to_side_types[cid] = st_map
                if sg_map:
                    id_to_side_genders[cid] = sg_map
                if sgen_map:
                    id_to_side_generics[cid] = sgen_map
                if shum_map:
                    id_to_side_humans[cid] = shum_map
                if sgos_map:
                    id_to_side_gospels[cid] = sgos_map
                if scld_map:
                    id_to_side_clouds[cid] = scld_map
                if sstr_map:
                    id_to_side_stars[cid] = sstr_map
                if smek_map:
                    id_to_side_meeks[cid] = smek_map
                if scls_map:
                    id_to_side_classes[cid] = scls_map
                sm: Dict[str, str] = {}
                top_sa = get_side_field(c, "top", "SpecialAbility")
                bottom_sa = get_side_field(c, "bottom", "SpecialAbility")
                shared_node = sides_dict.get("shared", {}) if isinstance(sides_dict.get("shared"), dict) else {}
                shared_sa = (c.get("SpecialAbility") or shared_node.get("SpecialAbility") or "").strip()
                if star_sa:
                    sm["star"] = star_sa
                if shared_sa and not re.match(r"^(?:STAR\s*:|\(\s*Star\s*\))", shared_sa, re.IGNORECASE):
                    sm["shared"] = shared_sa
                if top_sa:
                    sm["top"] = top_sa
                if bottom_sa:
                    sm["bottom"] = bottom_sa
                id_to_raw_abilities[cid] = sm
            print(f"CardLinker initialized with {len(linker._index)} cards.")
    else:
        ext_cards = []

    print(f"Loading raw card abilities from: {INPUT_FILE}")
    with INPUT_FILE.open("r", encoding="utf-8") as f:
        raw_map: Dict[str, Dict[str, Any]] = json.load(f)

    # Merge AI generated abilities (Stage 9) cleanly without dropping Star or partial sides
    AI_INPUT_FILE = BASE_DIR / "data" / "ai_generated_abilities.json"
    if AI_INPUT_FILE.exists():
        print(f"Merging AI generated abilities from: {AI_INPUT_FILE}")
        with AI_INPUT_FILE.open("r", encoding="utf-8") as f_ai:
            ai_data = json.load(f_ai)
        for entry in ai_data.values():
            cid = _SIDE_SUFFIX_RE.sub("", str(entry.get("card_id", "")).strip())
            raw_side = entry.get("side", "shared")
            is_star_entry = raw_side == "star"
            target_side = ("shared" if cid in dual_card_ids else "top") if is_star_entry else raw_side
            ast = entry.get("ast")
            raw_ab = entry.get("raw_ability", "").strip()
            if not cid or not ast:
                continue
            if cid not in id_to_raw_abilities:
                id_to_raw_abilities[cid] = {}
            if raw_ab:
                if is_star_entry:
                    id_to_raw_abilities[cid].setdefault("star", raw_ab)
                else:
                    id_to_raw_abilities[cid].setdefault(target_side, raw_ab)
            if cid not in raw_map:
                raw_map[cid] = {"card_identifier": cid, "sides": {}}
            existing_side_ast = raw_map[cid]["sides"].get(target_side)
            raw_map[cid]["sides"][target_side] = merge_side_ast(
                existing_side_ast, ast, is_star_entry=is_star_entry
            )

    total_cards = len(raw_map)
    clean_cards = 0
    total_issues = 0
    issue_report: Dict[str, List[str]] = {}
    verified_distribution_map: Dict[str, Dict[str, Any]] = {}

    print(f"Verifying {total_cards} card logic trees...")
    for card_id, card_data in raw_map.items():
        meta_name, meta_set = id_to_meta.get(card_id, ("", ""))
        card_issues, linked_data = verify_card_logic(
            card_id,
            card_data,
            linker=linker,
            has_star_ability=(card_id in star_card_ids),
            is_dual_card=(card_id in dual_card_ids),
            side_types=id_to_side_types.get(card_id),
            side_genders=id_to_side_genders.get(card_id),
            side_generics=id_to_side_generics.get(card_id),
            side_humans=id_to_side_humans.get(card_id),
            side_gospels=id_to_side_gospels.get(card_id),
            side_clouds=id_to_side_clouds.get(card_id),
            side_stars=id_to_side_stars.get(card_id),
            side_meeks=id_to_side_meeks.get(card_id),
            side_classes=id_to_side_classes.get(card_id),
            raw_abilities=id_to_raw_abilities.get(card_id),
            card_name=meta_name,
        )
        node = linked_data or card_data
        entry_payload = {
            "card_id": card_id,
            "card_name": meta_name or card_data.get("card_name", ""),
            "set": meta_set or card_data.get("set", ""),
            "sides": node.get("sides", {})
        }
        if card_issues:
            total_issues += len(card_issues)
            issue_report[card_id] = card_issues
            trig_errs = [
                err for err in card_issues
                if "trigger_event" in err or "trigger_subject" in err or "trigger_source" in err
            ]
            if trig_errs:
                card_raw_summary = " | ".join(
                    f"{k}: {v}" for k, v in (id_to_raw_abilities.get(card_id) or {}).items() if v
                )
                log_finding(
                    meta_name or card_data.get("card_name", "") or card_id,
                    "MISSING_OR_INVALID_TRIGGER_EVENT",
                    "; ".join(trig_errs),
                    resolved=False,
                    raw_ability=card_raw_summary,
                    card_identifier=card_id,
                )
        else:
            clean_cards += 1
            verified_distribution_map[card_id] = entry_payload

    if export_dist:
        # Ensure output dist directory exists
        OUTPUT_LOGIC_FILE.parent.mkdir(parents=True, exist_ok=True)
        with OUTPUT_LOGIC_FILE.open("w", encoding="utf-8") as out:
            json.dump(verified_distribution_map, out, indent=2, ensure_ascii=False)

        # Export canonical AST constants and enums as single source of truth
        export_ast_constants(OUTPUT_CONSTANTS_FILE)

        # Export canonical card type hierarchy (types, groups, IS-A inheritance)
        export_card_hierarchy(OUTPUT_HIERARCHY_FILE)

        # Bundle complete production card databases into dist/
        dist_dir = OUTPUT_LOGIC_FILE.parent
        if CARDS_EXT_FILE.exists():
            shutil.copy2(CARDS_EXT_FILE, dist_dir / "cards_extended_with_ordir_fuzzy.json")
        raw_carddata = BASE_DIR / "data" / "carddata.json"
        if raw_carddata.exists():
            shutil.copy2(raw_carddata, dist_dir / "carddata.json")

    coverage_audit = audit_ext_coverage(ext_cards, raw_map, verified_distribution_map)

    # Write audit log report
    with REPORT_LOG.open("w", encoding="utf-8") as rep:
        rep.write(f"# Redemption Ability Logic Verification Report\n# Total Cards Evaluated: {total_cards}\n"
                  f"# Clean Verified Cards:  {clean_cards} ({clean_cards / max(1, total_cards):.1%})\n"
                  f"# Total Issues Found:    {total_issues}\n\n")

        if issue_report:
            rep.write("## Issues Detected:\n")
            for cid, errs in issue_report.items():
                rep.write(f"- Card [{cid}]:\n")
                for err in errs:
                    rep.write(f"    * {err}\n")
        else:
            rep.write("All evaluated cards passed semantic and structural validation without errors.\n")

        section_titles = {
            "missing_from_logic": "## Audit (Non-Blocking): Missing Cards vs. Extended DB",
            "orphaned_ids": "## Audit (Non-Blocking): Orphaned Card IDs",
            "missing_regular_sides": "## Audit (Non-Blocking): Missing Non-Trivial SpecialAbility Sides",
            "missing_star_abilities": "## Audit (Non-Blocking): Missing StarAbilities (is_star=True)",
            "shared_vs_top_deviations": "## Audit (Non-Blocking): Shared vs. Top Side Deviations",
            "unresolved_card_titles": "## Audit (Non-Blocking): Unresolved card_titles Without target_card_ids",
        }
        rep.write("\n## Coverage & Structural Audit Summary (Non-Blocking):\n")
        for key, title in section_titles.items():
            rep.write(f"- {title.split(': ', 1)[1]}: {len(coverage_audit[key])}\n")
        rep.write("\n")
        for key, title in section_titles.items():
            items = coverage_audit[key]
            rep.write(f"{title} ({len(items)}):\n")
            for item in items:
                rep.write(f"  - {item}\n")
            rep.write("\n")

    print(f"\nStage 10 Complete:\n - Evaluated Cards:        {total_cards}\n"
          f" - Clean Verified Cards:   {clean_cards} ({clean_cards / max(1, total_cards):.1%})\n"
          f" - Total Issues Found:     {total_issues}\n"
          f" - Coverage Audit (non-blocking): "
          f"missing_cards={len(coverage_audit['missing_from_logic'])}, "
          f"orphaned={len(coverage_audit['orphaned_ids'])}, "
          f"missing_sides={len(coverage_audit['missing_regular_sides'])}, "
          f"missing_stars={len(coverage_audit['missing_star_abilities'])}, "
          f"shared_vs_top={len(coverage_audit['shared_vs_top_deviations'])}, "
          f"unresolved_titles={len(coverage_audit['unresolved_card_titles'])}\n"
          f" - Production File Export: {OUTPUT_LOGIC_FILE}\n"
          f" - AST Constants Export:   {OUTPUT_CONSTANTS_FILE}\n"
          f" - Card Hierarchy Export:  {OUTPUT_HIERARCHY_FILE}")

def _parse_args() -> argparse.Namespace:
    """Parses Stage 10 verifier command-line arguments."""
    parser = argparse.ArgumentParser(description="Stage 10 ability logic verification and dist export.")
    parser.add_argument(
        "--export-dist",
        action="store_true",
        default=True,
        help="Export cards_logic.json, cardHierarchy.json, ast_constants.json, and card databases to data/dist/.",
    )
    parser.add_argument(
        "--no-export-dist",
        action="store_false",
        dest="export_dist",
        help="Run verification report only without overwriting data/dist/ exports.",
    )
    return parser.parse_args()


if __name__ == "__main__":
    _args = _parse_args()
    run_logic_verifier(export_dist=_args.export_dist)

"""Pipeline Stage 8: Rule-Based Card Ability Parser

Parses raw card ability texts into structured ASTs using deterministic pattern
matching, abbreviation protection (O.T./N.T.), dynamic variable support (X),
multi-zone scope parsing, cost-benefit decomposition, and strict all-or-nothing
card side validation.
"""

from __future__ import annotations
import json
import re
import sys
from pathlib import Path
from typing import Dict, List, Optional, Tuple, Any

BASE_DIR = Path(__file__).resolve().parent.parent
sys.path.append(str(Path(__file__).resolve().parent))
sys.path.append(str(BASE_DIR))

from utils.card_helpers import get_card_name, get_side_field, get_star_ability
from utils.card_linker import CardLinker
from utils.ordir_71_sanitizer import sanitize_side_dict
from utils.ability_patterns import (
    extract_conditional_protection_abilities,
    extract_modifiers_from_text,
    extract_star_trigger,
    extract_condition_prefix,
    parse_target_zone_suffix,
    build_target_selector,
    protect_abbreviations,
    restore_abbreviations,
)
from utils.choice_group_helper import split_modal_or_clauses
from utils.target_parser import UNPARSED_CLAUSE_GUARD, _map_zone_token, parse_protection_filter
from utils.reg_targeting import (
    COMPOUND_INDEFINITE_PRIVATE_ZONE_RE,
    INDEFINITE_PRIVATE_ZONE_RE,
    PLAYING_SURFACE_SCOPE,
    VERB_DEFAULT_SCOPES,
)
from utils.x_identifier_parser import parse_x_identifier_calculation
from rules.trigger_rules import (
    CAUSAL_DRAW_PREFIX_RE,
    build_causal_draw_trigger_source,
)
from rules.zone_scope_rules import FROM_EACH_HAND_CLAUSE_RE, expand_each_hand_effects

from mappings.special_ability_overrides import SPECIAL_ABILITY_OVERRIDES

from models.logic.card_logic import CardLogic, CardSideLogic
from models.logic.ability import Ability
from models.logic.action_effect import ActionEffect
from models.logic.protection_filter import ProtectionFilter
from models.logic.target_selector import TargetSelector, TargetSelectorBranch
from models.logic.modifier import Modifier
from models.logic.dynamic_value import DynamicValue, DynamicValueCalculation
from models.logic.condition_expression import ConditionExpression
from models.enums.activation_mode import ActivationMode
from models.enums.condition_type import ConditionType
from models.enums.trigger_event import TriggerEvent
from models.enums.action_verb import ActionVerb
from models.enums.zone import Zone
from models.enums.duration import Duration
from models.enums.selection_mode import SelectionMode

CONFIG_FILE = BASE_DIR / "config.json"
with CONFIG_FILE.open("r", encoding="utf-8") as _cf:
    _config = json.load(_cf)

_possible_inputs = [
    BASE_DIR / _config.get("cards_extended_with_ordir_fuzzy", ""),
    BASE_DIR / _config.get("cards_file", ""),
    BASE_DIR / _config.get("carddata_json", ""),
]
INPUT_FILE = next((p for p in _possible_inputs if p and p.exists()), None)
OUTPUT_FILE = BASE_DIR / _config.get("card_abilities_raw", "data/card_abilities_raw.json")
UNPARSED_LOG = BASE_DIR / _config.get("unparsed_abilities_log", "data/unparsed_abilities.log")

_COUNT_GROUP = r"(?:(one|two|three|four|\d+|up\s+to\s+x|up\s+to\s+\d+|x|all|any|an?)\b\s*)?"

DRAW_PATTERN = re.compile(
    r"^(?:you\s+may\s+|holder\s+may\s+)?draw\s+(?:(a|an|one|\d+|x|all)\b(?:\s+cards?)?)(?:\s*\(\s*limit\s+(\d+)\s*\))?\.?$",
    re.IGNORECASE,
)
DISCARD_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?discard\s+{_COUNT_GROUP}([a-zA-Z0-9\s\(\)\'\-\.,]+?)(?:\s*\(\s*limit\s+(\d+)\s*\))?\.?$",
    re.IGNORECASE,
)
NEGATE_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?negate\s+{_COUNT_GROUP}([a-zA-Z0-9\s\(\)\'\-\.,]+?)\.?$",
    re.IGNORECASE,
)
INTERRUPT_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?interrupt\s+{_COUNT_GROUP}([a-zA-Z0-9\s\(\)\'\-\.,]+?)\.?$",
    re.IGNORECASE,
)
BAND_PATTERN = re.compile(
    rf"^(?:you\s+|holder\s+)?may\s+band\s+to\s+{_COUNT_GROUP}([a-zA-Z0-9\s,\(\)\'\-\.]+?)\.?$",
    re.IGNORECASE,
)
SEARCH_PATTERN = re.compile(
    r"^(?:you\s+may\s+|holder\s+may\s+)?search\s+"
    r"((?:your\s+|opponent's\s+|one\s+player's\s+|a\s+player's\s+|any\s+player's\s+|either\s+player's\s+|a\s+|an\s+|any\s+|either\s+|each\s+)?(?:deck|draw\s+pile|reserve(?:\s+pile)?|discard\s+pile)"
    r"(?:\s*(?:,\s*|\s+or\s+|\s+and\s+)(?:deck|draw\s+pile|reserve(?:\s+pile)?|discard\s+pile))*)\s+"
    rf"for\s+{_COUNT_GROUP}(?:the\s+)?([a-zA-Z0-9\s,\(\)\'\-\.]+?)"
    r"(?:\s+and\s+(?:put\s+(?:it|them)\s+in\s+|add\s+(?:it|them)\s+to\s+)(?:your\s+)?(hand|play|battle|territory))?\.?$",
    re.IGNORECASE,
)
TOPDECK_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?topdeck\s+{_COUNT_GROUP}(?:the\s+)?([a-zA-Z0-9\s\(\)\'\-\.,]+?)\.?$",
    re.IGNORECASE,
)
UNDERDECK_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?underdeck\s+{_COUNT_GROUP}(?:the\s+)?([a-zA-Z0-9\s\(\)\'\-\.,]+?)\.?$",
    re.IGNORECASE,
)
RESERVE_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?reserve\s+{_COUNT_GROUP}([a-zA-Z0-9\s\(\)\'\-\.,]+?)\.?$",
    re.IGNORECASE,
)
DECREASE_STATS_PATTERN = re.compile(
    r"^(?:you\s+may\s+|holder\s+may\s+)?decrease\s+([a-zA-Z0-9\s\(\)\'\-\.,]+?)\s+(?:by\s+)?(\d+)/(\d+)\.?$",
    re.IGNORECASE,
)
TAKE_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?take\s+{_COUNT_GROUP}(?:the\s+)?([a-zA-Z0-9\s\(\)\'\-\.,]+?)\.?$",
    re.IGNORECASE,
)
ADD_TO_BATTLE_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?add\s+{_COUNT_GROUP}(?:the\s+)?([a-zA-Z0-9\s\(\)\'\-\.,]+?)\s+to\s+(?:the\s+)?battle\.?$",
    re.IGNORECASE,
)
REMOVE_FROM_GAME_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?(?:remove\s+{_COUNT_GROUP}([a-zA-Z0-9\s\(\)\'\-\.,]+?)\s+from\s+the\s+game|remove\s+from\s+the\s+game\s+{_COUNT_GROUP}([a-zA-Z0-9\s\(\)\'\-\.,]+?)|banish\s+{_COUNT_GROUP}([a-zA-Z0-9\s\(\)\'\-\.,]+?))\.?$",
    re.IGNORECASE,
)
RETURN_TO_HAND_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?(?:(?:return|remove)\s+{_COUNT_GROUP}([a-zA-Z0-9\s\(\)\'\-\.,]+?)\s+to\s+(?:your\s+|owner's\s+|their\s+)?hand|bounce\s+{_COUNT_GROUP}([a-zA-Z0-9\s\(\)\'\-\.,]+?))\.?$",
    re.IGNORECASE,
)
RETURN_DECK_POS_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?return\s+{_COUNT_GROUP}(?:the\s+)?([a-zA-Z0-9\s\(\)\'\-\.,]+?)\s+to\s+(?:the\s+)?(top|bottom)\s+of\s+(?:your\s+|owner's\s+|their\s+)?(?:deck|draw\s+pile)\.?$",
    re.IGNORECASE,
)
RETURN_TO_TERRITORY_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?return\s+{_COUNT_GROUP}(?:the\s+)?([a-zA-Z0-9\s\(\)\'\-\.,]+?)\s+to\s+(?:your\s+|its\s+|owner's\s+|their\s+)?territory\.?$",
    re.IGNORECASE,
)
SHUFFLE_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?shuffle\s+{_COUNT_GROUP}([a-zA-Z0-9\s\(\)\'\-\.,]+?)\.?$",
    re.IGNORECASE,
)
PROTECT_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?protect\s+{_COUNT_GROUP}([a-zA-Z0-9\s\(\)\'\-\.]+?)\s+from\s+([a-zA-Z0-9\s\(\)\'\-\.,]+?)\.?$",
    re.IGNORECASE,
)
SELF_CANNOT_BE_PROTECT_PATTERN = re.compile(
    r"^(?:this\s+(?:character|hero|evil\s+character|card)\s+)?(?:can\s*\[?not\]?|cannot)\s+be\s+(taken\s+prisoner|captured|redirected)\.?$",
    re.IGNORECASE,
)
IMMUNE_PATTERN = re.compile(
    rf"^(?:this\s+(?:character|hero|evil\s+character|card)\s+is\s+)?immune\s+to\s+([a-zA-Z0-9\s\(\)\'\-\.,]+?)\.?$",
    re.IGNORECASE,
)
WITHDRAW_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?(?:withdraw|ignore|repel)\s+{_COUNT_GROUP}([a-zA-Z0-9\s\(\)\'\-\.,]+?)\.?$",
    re.IGNORECASE,
)
PARALYZE_BLOCKED_BY_PATTERN = re.compile(
    r"^(?:this\s+(?:character|hero|evil\s+character|card)\s+)?(?:cannot|may\s+not)\s+be\s+blocked\s+by\s+(.+?)\.?$",
    re.IGNORECASE,
)
PARALYZE_ENTER_BATTLE_PATTERN = re.compile(
    rf"^{_COUNT_GROUP}([a-zA-Z0-9\s\(\)\'\-\.,]+?)\s+(?:cannot|may\s+not)\s+enter\s+(?:the\s+)?battle\.?$",
    re.IGNORECASE,
)
ACTIVATE_ARTIFACT_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?activate\s+{_COUNT_GROUP}([a-zA-Z0-9\s\(\)\'\-\.,]*?(?:artifact|covenant|curse|idol)[a-zA-Z0-9\s\(\)\'\-\.,]*?)\.?$",
    re.IGNORECASE,
)
FIRST_STRIKE_PATTERN = re.compile(
    r"^(?:this\s+hero\s+has\s+|holder\s+has\s+)?first\s+strike\b\.?$",
    re.IGNORECASE,
)

# Compound action pattern: Negate/Interrupt and rescue a Lost Soul (e.g., Son of God)
NEGATE_AND_RESCUE_PATTERN = re.compile(
    r"^(?:you\s+may\s+|holder\s+may\s+)?(negate|interrupt(?:\s+the\s+battle)?)\s+and\s+rescue\s+(?:(an?|1|all|any)\s+)?lost\s+souls?\.?$",
    re.IGNORECASE,
)

# Compound action pattern: Interrupt the battle and <effect_clause>
INTERRUPT_BATTLE_AND_EFFECT_PATTERN = re.compile(
    r"^(?:you\s+may\s+|holder\s+may\s+)?interrupt\s+(?:the\s+)?(?:current\s+)?battle\s+and\s+(.+?)\.?$",
    re.IGNORECASE,
)

# Compound dual action on same target: Negate/Interrupt and discard/banish/underdeck/reserve <target>
COMPOUND_DUAL_PATTERN = re.compile(
    rf"^(?:you\s+may\s+|holder\s+may\s+)?(negate|interrupt)\s+and\s+(discard|banish|remove\s+from\s+the\s+game|underdeck|topdeck|reserve)\s+{_COUNT_GROUP}([a-zA-Z0-9\s\(\)\'\-\.,]+?)\.?$",
    re.IGNORECASE,
)

# Generic Cost-Benefit Pattern: [Discard/Negate-and-Discard/Banish X] to [Action Y]
COST_BENEFIT_PATTERN = re.compile(
    r"^(?:you\s+may\s+|holder\s+may\s+)?((?:negate\s+and\s+)?discard\s+.+?|remove\s+.+?\s+from\s+the\s+game|banish\s+.+?)\s+to\s+"
    r"((?:negate\s+and\s+discard|discard|draw|take|underdeck|topdeck|negate|interrupt|withdraw|protect|add|return|release|bounce|banish|remove|shuffle|activate)\b.+?)\.?$",
    re.IGNORECASE,
)

# Colon Context Scope Pattern: Look/Reveal ... : ... and underdeck the rest
COLON_LOOK_REVEAL_PATTERN = re.compile(
    r"^(?:you\s+may\s+|holder\s+may\s+)?(look\s+at|reveal)\s+(.*?)\s*:\s*(.*)$",
    re.IGNORECASE,
)


def _build_count_value(
    token: str,
    limit_val: Optional[int] = None,
    x_dynamic: Optional[DynamicValueCalculation] = None,
) -> DynamicValue:
    """Helper creating a DynamicValue from token ('x', 'all', 'up to N', word number, or numeric)."""
    t = (token or "1").lower().strip()
    is_up_to = False
    if t.startswith("up to "):
        is_up_to = True
        t = t.replace("up to ", "").strip()
    if t == "all":
        return DynamicValue.all_targets()
    if t == "x":
        if x_dynamic is not None:
            calc = x_dynamic.model_copy(deep=True)
            if limit_val is not None and calc.limit is None:
                calc.limit = limit_val
        else:
            calc = DynamicValueCalculation(source="card_x_identifier", limit=limit_val)
        return DynamicValue(min_value=0 if is_up_to else None, dynamic=calc)
    word_map = {"a": 1, "an": 1, "one": 1, "any": 1, "two": 2, "three": 3, "four": 4}
    val = word_map.get(t)
    if val is None:
        try:
            val = int(t)
        except ValueError:
            val = 1
    if is_up_to:
        return DynamicValue.up_to(val)
    return DynamicValue.from_int(val)


def _extract_duration_suffix(clause: str) -> Tuple[str, Optional[Duration]]:
    """Extracts trailing duration phrases ('until end of turn', 'this turn', etc.) from a clause."""
    m = re.search(
        r"\s+\b(until\s+end\s+of\s+turn|for\s+remainder\s+of\s+turn|this\s+turn|"
        r"until\s+end\s+of\s+battle|until\s+end\s+of\s+phase|"
        r"for\s+remainder\s+of\s+(?:the\s+)?game)\.?$",
        clause,
        re.IGNORECASE,
    )
    if not m:
        return clause, None
    phrase = m.group(1).lower()
    clean = clause[:m.start()].strip()
    if "turn" in phrase:
        return clean, Duration.THIS_TURN
    if "battle" in phrase or "phase" in phrase:
        return clean, Duration.UNTIL_END_OF_BATTLE
    return clean, Duration.PERMANENT


def parse_colon_clause(
    clause: str,
    ability_idx: int,
    x_dynamic: Optional[DynamicValueCalculation] = None,
) -> Optional[Ability]:
    """Parses colon-separated look/reveal abilities creating context scopes."""
    m = COLON_LOOK_REVEAL_PATTERN.match(clause)
    if not m:
        return None

    action_word, target_desc, action_desc = m.groups()
    colon_prefix = clause.split(":", 1)[0]
    is_optional = bool(re.search(r"\bmay\b(?!\s+not\b)", colon_prefix, re.IGNORECASE))
    step_is_optional = (not is_optional) and bool(
        re.search(r"\bmay\b(?!\s+not\b)", action_desc, re.IGNORECASE)
    )
    first_verb = ActionVerb.LOOK if "look" in action_word.lower() else ActionVerb.REVEAL

    count_match = re.search(
        r"(?:(?:top|bottom)?\s*(up\s+to\s+(?:\d+|x)|\d+|x)\s+(?:random\s+)?cards?|until\s+(\d+|x)\b)",
        target_desc,
        re.IGNORECASE,
    )
    if count_match:
        token = count_match.group(1) or count_match.group(2)
        insp_count = _build_count_value(token, x_dynamic=x_dynamic)
    elif "hand" in target_desc.lower() or "reserve" in target_desc.lower():
        insp_count = None
    else:
        insp_count = DynamicValue.from_int(1)
    td_low = target_desc.lower()
    if "hand" in td_low:
        scope_zone = Zone.HAND
    elif "reserve" in td_low:
        scope_zone = Zone.RESERVE_PILE
    elif "discard" in td_low:
        scope_zone = Zone.DISCARD_PILE
    else:
        scope_zone = Zone.DECK

    if "opponent" in td_low:
        owner_str = "opponent"
    elif re.search(r"\b(?:each|both|all)\s+(?:player'?s\s+)?(?:hand|deck|draw\s+pile|reserve|discard)", td_low):
        owner_str = "both"
    elif INDEFINITE_PRIVATE_ZONE_RE.search(target_desc) or COMPOUND_INDEFINITE_PRIVATE_ZONE_RE.search(target_desc):
        owner_str = "either"
    else:
        owner_str = "controller"

    if scope_zone in (Zone.HAND, Zone.RESERVE_PILE, Zone.DISCARD_PILE):
        if "random" in td_low and count_match:
            insp_mode = SelectionMode.RANDOM
        elif count_match:
            insp_mode = SelectionMode.MANUAL_CONTROLLER
        else:
            insp_mode = SelectionMode.AUTOMATIC_ALL
    elif "bottom" in td_low and "top" not in td_low:
        insp_mode = SelectionMode.AUTOMATIC_LAST
    else:
        insp_mode = SelectionMode.AUTOMATIC_NEXT

    effects: List[ActionEffect] = [
        ActionEffect(
            step=1,
            action=first_verb,
            effect_type="instant",
            creates_context_scope=True,
            target=TargetSelector(
                selection_mode=insp_mode,
                scope=[scope_zone],
                zone_owner=owner_str,
                count=insp_count,
            ),
        )
    ]

    has_underdeck_remainder = bool(
        re.search(r"\b(?:and\s+)?underdeck\s+(?:the\s+)?rest\b", action_desc, re.IGNORECASE)
    )
    cleaned_action = re.sub(
        r"\b(?:and\s+)?underdeck\s+(?:the\s+)?rest\b", "", action_desc, flags=re.IGNORECASE
    ).strip(" ;,")

    if cleaned_action:
        if UNPARSED_CLAUSE_GUARD.search(cleaned_action):
            return None
        if FROM_EACH_HAND_CLAUSE_RE.search(cleaned_action):
            single_parsed = _parse_single_action_effects(cleaned_action, x_dynamic=x_dynamic)
            if single_parsed:
                _, sub_effects, _ = single_parsed
                for sub_eff in sub_effects:
                    sub_eff.step = len(effects) + 1
                    sub_eff.is_optional = step_is_optional
                    sub_eff.optional_by = "controller" if step_is_optional else None
                    effects.append(sub_eff)
                cleaned_action = ""
        cnt_m = re.search(
            r"\b(up\s+to\s+(?:\d+|one|two|three|four|five|six)|\d+|one|two|three|four|a|an)\b",
            cleaned_action,
            re.IGNORECASE,
        )
        act_cnt = _build_count_value(cnt_m.group(1) if cnt_m else "1")
        if not cleaned_action:
            pass
        elif re.search(r"\bdiscard\b", cleaned_action, re.IGNORECASE):
            effects.append(
                ActionEffect(
                    step=2,
                    action=ActionVerb.DISCARD,
                    effect_type="instant",
                    destination=Zone.DISCARD_PILE,
                    is_optional=step_is_optional,
                    optional_by="controller" if step_is_optional else None,
                    target=TargetSelector(
                        selection_mode=SelectionMode.MANUAL_CONTROLLER,
                        zone_owner=owner_str,
                        scope=[Zone.CONTEXT_SCOPE],
                        count=act_cnt,
                    ),
                )
            )
        elif re.search(r"\btake\b", cleaned_action, re.IGNORECASE):
            effects.append(
                ActionEffect(
                    step=2,
                    action=ActionVerb.TAKE,
                    effect_type="instant",
                    destination=Zone.HAND,
                    is_optional=step_is_optional,
                    optional_by="controller" if step_is_optional else None,
                    target=TargetSelector(
                        selection_mode=SelectionMode.MANUAL_CONTROLLER,
                        zone_owner=owner_str,
                        scope=[Zone.CONTEXT_SCOPE],
                        count=act_cnt,
                    ),
                )
            )
        elif re.search(r"\bunderdeck\b", cleaned_action, re.IGNORECASE):
            effects.append(
                ActionEffect(
                    step=2,
                    action=ActionVerb.UNDERDECK,
                    effect_type="instant",
                    destination=Zone.DECK,
                    destination_position="bottom",
                    is_optional=step_is_optional,
                    optional_by="controller" if step_is_optional else None,
                    target=TargetSelector(
                        selection_mode=SelectionMode.MANUAL_CONTROLLER,
                        zone_owner=owner_str,
                        scope=[Zone.CONTEXT_SCOPE],
                        count=act_cnt,
                    ),
                )
            )

    if has_underdeck_remainder:
        effects.append(
            ActionEffect(
                step=len(effects) + 1,
                action=ActionVerb.UNDERDECK,
                effect_type="instant",
                destination=Zone.DECK,
                destination_position="bottom",
                target=TargetSelector(
                    selection_mode=SelectionMode.CONTEXT_REMAINDER,
                    zone_owner=owner_str,
                    scope=[Zone.CONTEXT_SCOPE],
                    count=None,
                ),
            )
        )

    return Ability(
        ability_id=f"ab_{ability_idx}_context_scope",
        activation_mode=ActivationMode.IMMEDIATE,
        is_optional=is_optional,
        effects=effects,
    )


def _has_unparsed_clause(target_str: str) -> bool:
    """Checks for unparsed compound clauses after stripping any trailing zone suffix.

    Prevents trailing multi-zone suffixes such as ``in play or set aside area`` or
    ``in play or a set-aside area`` from triggering the ``set aside`` / ``or a``
    compound-target guards while still rejecting genuine multi-target clauses.

    Args:
        target_str: Raw target fragment extracted from a single-action pattern.

    Returns:
        True if the target (excluding a clean trailing zone suffix) contains an
        unparsed compound clause.
    """
    clean_for_guard, _, _, _ = parse_target_zone_suffix(target_str)
    return bool(UNPARSED_CLAUSE_GUARD.search(clean_for_guard))


def _parse_single_action_effects(
    clause: str,
    x_dynamic: Optional[DynamicValueCalculation] = None,
) -> Optional[Tuple[str, List[ActionEffect], Optional[ActivationMode]]]:
    """Parses a single-verb or compound-dual clause and expands 'from each hand' targets."""
    parsed = _parse_single_action_effects_raw(clause, x_dynamic=x_dynamic)
    if parsed is None:
        return None
    suffix_name, effects, override_mode = parsed
    return suffix_name, expand_each_hand_effects(effects, clause), override_mode


def _parse_single_action_effects_raw(
    clause: str,
    x_dynamic: Optional[DynamicValueCalculation] = None,
) -> Optional[Tuple[str, List[ActionEffect], Optional[ActivationMode]]]:
    """Parses a single-verb or compound-dual clause into (suffix_name, effects_list, override_mode).

    Returns None if the target contains unparsed compound clauses or cannot be mapped cleanly.
    """
    cleaned, trailing_duration = _extract_duration_suffix(clause.strip())

    # 1. Compound Dual on same target: Negate/Interrupt and discard/banish/underdeck/reserve
    comp_match = COMPOUND_DUAL_PATTERN.match(cleaned)
    if comp_match:
        act_verb = comp_match.group(1).lower()
        sec_verb_str = comp_match.group(2).lower()
        cnt_token = comp_match.group(3)
        target_str = comp_match.group(4).strip()
        if UNPARSED_CLAUSE_GUARD.search(target_str):
            return None

        first_action = ActionVerb.NEGATE if act_verb == "negate" else ActionVerb.INTERRUPT
        sec_map = {
            "discard": (ActionVerb.DISCARD, Zone.DISCARD_PILE, "as_is"),
            "banish": (ActionVerb.BANISH, Zone.BANISH_PILE, "as_is"),
            "remove from the game": (ActionVerb.BANISH, Zone.BANISH_PILE, "as_is"),
            "underdeck": (ActionVerb.UNDERDECK, Zone.DECK, "bottom"),
            "topdeck": (ActionVerb.TOPDECK, Zone.DECK, "top"),
            "reserve": (ActionVerb.RESERVE, Zone.RESERVE_PILE, "as_is"),
        }
        sec_action, sec_dest, sec_pos = sec_map.get(sec_verb_str, (ActionVerb.DISCARD, Zone.DISCARD_PILE, "as_is"))
        step1_sel = build_target_selector(
            target_str,
            cnt_token,
            default_scope=list(PLAYING_SURFACE_SCOPE),
            x_dynamic=x_dynamic,
        )
        return (
            f"{act_verb}_and_{sec_action.value}",
            [
                ActionEffect(
                    step=1,
                    action=first_action,
                    effect_type="instant",
                    target=step1_sel,
                ),
                ActionEffect(
                    step=2,
                    action=sec_action,
                    effect_type="instant",
                    destination=sec_dest,
                    destination_position=sec_pos,
                    target=TargetSelector(
                        selection_mode=SelectionMode.CHAINED_TARGET,
                        zone_owner=step1_sel.zone_owner,
                        scope=list(step1_sel.scope),
                        ref_step=1,
                    ),
                    dependency="if_previous_successful",
                ),
            ],
            None,
        )

    # 2. Draw
    draw_match = DRAW_PATTERN.match(cleaned)
    if draw_match:
        cnt_token = draw_match.group(1)
        limit_val = int(draw_match.group(2)) if draw_match.group(2) else None
        return (
            "draw",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.DRAW,
                    effect_type="instant",
                    destination=Zone.HAND,
                    target=TargetSelector(
                        selection_mode=SelectionMode.AUTOMATIC_NEXT,
                        zone_owner="controller",
                        scope=[Zone.DECK],
                        count=_build_count_value(cnt_token, limit_val, x_dynamic=x_dynamic),
                    ),
                )
            ],
            None,
        )

    # 3. Discard
    discard_match = DISCARD_PATTERN.match(cleaned)
    if discard_match:
        cnt_token = discard_match.group(1) or "1"
        raw_target = discard_match.group(2).strip()
        limit_val = int(discard_match.group(3)) if discard_match.group(3) else None
        if UNPARSED_CLAUSE_GUARD.search(raw_target):
            return None
        return (
            "discard",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.DISCARD,
                    effect_type="instant",
                    destination=Zone.DISCARD_PILE,
                    target=build_target_selector(
                        raw_target,
                        cnt_token,
                        limit_val,
                        default_scope=list(PLAYING_SURFACE_SCOPE),
                        x_dynamic=x_dynamic,
                    ),
                )
            ],
            None,
        )

    # 4. Negate
    negate_match = NEGATE_PATTERN.match(cleaned)
    if negate_match:
        cnt_token = negate_match.group(1) or "all"
        target_str = negate_match.group(2).strip()
        if _has_unparsed_clause(target_str):
            return None
        sel = build_target_selector(
            target_str,
            cnt_token,
            default_scope=list(PLAYING_SURFACE_SCOPE),
            x_dynamic=x_dynamic,
        )
        eff_type = "ongoing" if trailing_duration else "instant"
        dur = trailing_duration or Duration.INSTANT
        return (
            "negate",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.NEGATE,
                    effect_type=eff_type,
                    duration=dur,
                    target=sel,
                )
            ],
            None,
        )

    # 5. Interrupt
    interrupt_match = INTERRUPT_PATTERN.match(cleaned)
    if interrupt_match:
        cnt_token = interrupt_match.group(1)
        target_str = interrupt_match.group(2).strip()
        if UNPARSED_CLAUSE_GUARD.search(target_str):
            return None
        sel = build_target_selector(
            target_str,
            cnt_token,
            default_scope=list(PLAYING_SURFACE_SCOPE),
            x_dynamic=x_dynamic,
        )
        return (
            "interrupt",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.INTERRUPT,
                    effect_type="instant",
                    target=sel,
                )
            ],
            None,
        )

    # 6. Band (default scope=[Zone.HAND, Zone.TERRITORY]; controller unless any/either/opponent qualifier)
    band_match = BAND_PATTERN.match(cleaned)
    if band_match:
        cnt_token = band_match.group(1)
        target_str = band_match.group(2).strip()
        if UNPARSED_CLAUSE_GUARD.search(target_str):
            return None
        sel = build_target_selector(
            target_str,
            cnt_token,
            default_scope=list(VERB_DEFAULT_SCOPES[ActionVerb.BAND]),
            x_dynamic=x_dynamic,
        )
        if sel.zone_owner == "either":
            has_cross_owner = bool(
                re.search(
                    r"\b(?:any(?!\s+number\s+of)\b|either\b|opponent'?s?\b|"
                    r"a\s+territory\b|territories\b|in\s+play\b)",
                    f"{cnt_token or ''} {target_str}",
                    re.IGNORECASE,
                )
            )
            sel.zone_owner = "both" if has_cross_owner else "controller"
        return (
            "band",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.BAND,
                    effect_type="instant",
                    target=sel,
                )
            ],
            None,
        )

    # 7. Search (supports multi-zone 'deck or discard pile', 'deck, discard pile or Reserve')
    search_match = SEARCH_PATTERN.match(cleaned)
    if search_match:
        zone_clause, cnt_token, target_str, dest_str = search_match.groups()
        target_str = target_str.strip()
        if UNPARSED_CLAUSE_GUARD.search(target_str):
            return None
        raw_z_parts = re.split(r"\s*(?:,\s*(?:or\s+|and\s+)?|\s+or\s+|\s+and\s+)\s*", zone_clause, flags=re.I)
        search_scopes: List[Zone] = []
        for zp in raw_z_parts:
            zm = _map_zone_token(zp)
            if zm and zm not in search_scopes:
                search_scopes.append(zm)
        if not search_scopes:
            search_scopes = [Zone.DECK]

        sel = build_target_selector(target_str, cnt_token or "1", default_scope=search_scopes, x_dynamic=x_dynamic)
        sel.scope = search_scopes
        zc_low = zone_clause.lower().strip()
        if "opponent" in zc_low:
            sel.zone_owner = "opponent"
        elif re.match(r"^(?:each|both|all)\b", zc_low):
            sel.zone_owner = "both"
        elif re.match(r"^(?:a|an|any|either|one\s+player's|a\s+player's)\b", zc_low):
            sel.zone_owner = "either"
        else:
            sel.zone_owner = "controller"

        dest_zone = Zone.HAND
        if dest_str:
            dl = dest_str.lower()
            if dl == "play":
                dest_zone = Zone.IN_PLAY
            elif dl == "battle":
                dest_zone = Zone.BATTLE
            elif dl == "territory":
                dest_zone = Zone.TERRITORY

        return (
            "search",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.SEARCH,
                    effect_type="instant",
                    destination=dest_zone,
                    target=sel,
                )
            ],
            None,
        )

    # 8. Topdeck
    topdeck_match = TOPDECK_PATTERN.match(cleaned)
    if topdeck_match:
        cnt_token = topdeck_match.group(1) or "1"
        target_str = topdeck_match.group(2).strip()
        if UNPARSED_CLAUSE_GUARD.search(target_str):
            return None
        sel = build_target_selector(target_str, cnt_token, default_scope=list(PLAYING_SURFACE_SCOPE), x_dynamic=x_dynamic)
        return (
            "topdeck",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.TOPDECK,
                    effect_type="instant",
                    destination=Zone.DECK,
                    destination_position="top",
                    target=sel,
                )
            ],
            None,
        )

    # 9. Underdeck
    underdeck_match = UNDERDECK_PATTERN.match(cleaned)
    if underdeck_match:
        cnt_token = underdeck_match.group(1) or "1"
        target_str = underdeck_match.group(2).strip()
        if _has_unparsed_clause(target_str):
            return None
        sel = build_target_selector(target_str, cnt_token, default_scope=list(PLAYING_SURFACE_SCOPE), x_dynamic=x_dynamic)
        return (
            "underdeck",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.UNDERDECK,
                    effect_type="instant",
                    destination=Zone.DECK,
                    destination_position="bottom",
                    target=sel,
                )
            ],
            None,
        )

    # 9b. Reserve
    reserve_match = RESERVE_PATTERN.match(cleaned)
    if reserve_match:
        cnt_token = reserve_match.group(1) or "1"
        target_str = reserve_match.group(2).strip()
        if not re.match(r"^(?:the\s+)?(?:top|bottom)\b", target_str, re.IGNORECASE) and not _has_unparsed_clause(target_str):
            sel = build_target_selector(target_str, cnt_token, default_scope=list(PLAYING_SURFACE_SCOPE), x_dynamic=x_dynamic)
            return (
                "reserve",
                [
                    ActionEffect(
                        step=1,
                        action=ActionVerb.RESERVE,
                        effect_type="instant",
                        destination=Zone.RESERVE_PILE,
                        target=sel,
                    )
                ],
                None,
            )

    # 9c. Decrease stats (numeric S/T)
    dec_match = DECREASE_STATS_PATTERN.match(cleaned)
    if dec_match:
        target_str, str_tok, tgh_tok = dec_match.groups()
        target_str = target_str.strip()
        if not _has_unparsed_clause(target_str):
            sel = build_target_selector(target_str, "all", default_scope=list(PLAYING_SURFACE_SCOPE))
            return (
                "modify_stats",
                [
                    ActionEffect(
                        step=1,
                        action=ActionVerb.MODIFY_STATS,
                        effect_type="ongoing",
                        duration=trailing_duration or Duration.THIS_TURN,
                        strength_mod=-int(str_tok),
                        toughness_mod=-int(tgh_tok),
                        target=sel,
                    )
                ],
                None,
            )

    # 10. Take
    take_match = TAKE_PATTERN.match(cleaned)
    if take_match:
        cnt_token = take_match.group(1) or "1"
        target_str = take_match.group(2).strip()
        if UNPARSED_CLAUSE_GUARD.search(target_str):
            return None
        sel = build_target_selector(target_str, cnt_token, default_scope=list(PLAYING_SURFACE_SCOPE), x_dynamic=x_dynamic)
        return (
            "take",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.TAKE,
                    effect_type="instant",
                    destination=Zone.HAND,
                    target=sel,
                )
            ],
            None,
        )

    # 11. Add to Battle (REG v11.1.0 line 454: default scope=[Zone.HAND, Zone.TERRITORY])
    add_match = ADD_TO_BATTLE_PATTERN.match(cleaned)
    if add_match:
        cnt_token = add_match.group(1) or "1"
        target_str = add_match.group(2).strip()
        if UNPARSED_CLAUSE_GUARD.search(target_str):
            return None
        sel = build_target_selector(
            target_str,
            cnt_token,
            default_scope=list(VERB_DEFAULT_SCOPES[ActionVerb.ADD_TO_BATTLE]),
            x_dynamic=x_dynamic,
        )
        return (
            "add_to_battle",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.ADD_TO_BATTLE,
                    effect_type="instant",
                    destination=Zone.BATTLE,
                    target=sel,
                )
            ],
            None,
        )

    # 12. Remove from the game / Banish
    rem_match = REMOVE_FROM_GAME_PATTERN.match(cleaned)
    if rem_match:
        cnt_token = rem_match.group(1) or rem_match.group(3) or rem_match.group(5) or "1"
        target_str = (rem_match.group(2) or rem_match.group(4) or rem_match.group(6) or "").strip()
        if UNPARSED_CLAUSE_GUARD.search(target_str):
            return None
        sel = build_target_selector(target_str, cnt_token, default_scope=list(PLAYING_SURFACE_SCOPE), x_dynamic=x_dynamic)
        return (
            "banish",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.BANISH,
                    effect_type="instant",
                    destination=Zone.BANISH_PILE,
                    target=sel,
                )
            ],
            None,
        )

    # 13. Return to hand / Bounce
    bounce_match = RETURN_TO_HAND_PATTERN.match(cleaned)
    if bounce_match:
        cnt_token = bounce_match.group(1) or bounce_match.group(3) or "1"
        target_str = (bounce_match.group(2) or bounce_match.group(4) or "").strip()
        if UNPARSED_CLAUSE_GUARD.search(target_str):
            return None
        sel = build_target_selector(target_str, cnt_token, default_scope=list(PLAYING_SURFACE_SCOPE), x_dynamic=x_dynamic)
        return (
            "bounce",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.BOUNCE,
                    effect_type="instant",
                    destination=Zone.HAND,
                    target=sel,
                )
            ],
            None,
        )

    # 14. Shuffle
    shuf_match = SHUFFLE_PATTERN.match(cleaned)
    if shuf_match:
        cnt_token = shuf_match.group(1) or "1"
        target_str = shuf_match.group(2).strip()
        if UNPARSED_CLAUSE_GUARD.search(target_str):
            return None
        sel = build_target_selector(target_str, cnt_token, default_scope=list(PLAYING_SURFACE_SCOPE), x_dynamic=x_dynamic)
        return (
            "shuffle",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.SHUFFLE,
                    effect_type="instant",
                    destination=Zone.DECK,
                    destination_position="random",
                    target=sel,
                )
            ],
            None,
        )

    # 15. Activate an Artifact (REG v11.1.0 line 453: default scope=[Zone.HAND, Zone.ARTIFACT_PILE], zone_owner='controller')
    act_art_match = ACTIVATE_ARTIFACT_PATTERN.match(cleaned)
    if act_art_match:
        cnt_token = act_art_match.group(1) or "1"
        target_str = act_art_match.group(2).strip()
        if UNPARSED_CLAUSE_GUARD.search(target_str):
            return None
        sel = build_target_selector(
            target_str,
            cnt_token,
            default_scope=list(VERB_DEFAULT_SCOPES[ActionVerb.ACTIVATE_ARTIFACT]),
            x_dynamic=x_dynamic,
        )
        sel.zone_owner = "controller"
        if sel.selection_mode == SelectionMode.CHAINED_TARGET:
            sel.selection_mode = SelectionMode.MANUAL_CONTROLLER
            sel.ref_step = None
        return (
            "activate_artifact",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.ACTIVATE_ARTIFACT,
                    effect_type="instant",
                    target=sel,
                )
            ],
            None,
        )

    # 16. Protect
    protect_match = PROTECT_PATTERN.match(cleaned)
    if protect_match:
        cnt_token = protect_match.group(1) or "all"
        target_str = protect_match.group(2).strip()
        from_str = protect_match.group(3).strip()
        if UNPARSED_CLAUSE_GUARD.search(target_str) or UNPARSED_CLAUSE_GUARD.search(from_str):
            return None
        sel = build_target_selector(target_str, cnt_token, default_scope=list(PLAYING_SURFACE_SCOPE), x_dynamic=x_dynamic)
        if sel.selection_mode not in (SelectionMode.AUTOMATIC_SELF, SelectionMode.CHAINED_TARGET):
            sel.selection_mode = SelectionMode.AUTOMATIC_ALL
            sel.count = None
        prot_filter = parse_protection_filter(from_str)
        return (
            "protect",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.PROTECT,
                    effect_type="ongoing",
                    duration=trailing_duration or Duration.PERMANENT,
                    target=sel,
                    protection_filter=prot_filter,
                )
            ],
            ActivationMode.STATIC,
        )

    # 16b. Self-protection against capture/prisoner or redirect
    self_prot_match = SELF_CANNOT_BE_PROTECT_PATTERN.match(cleaned)
    if self_prot_match:
        protected_token = self_prot_match.group(1).strip().lower()
        prot_action = ActionVerb.REDIRECT if protected_token == "redirected" else ActionVerb.CAPTURE
        return (
            f"protect_from_{prot_action.value}",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.PROTECT,
                    effect_type="ongoing",
                    duration=Duration.PERMANENT,
                    target=TargetSelector(
                        selection_mode=SelectionMode.AUTOMATIC_SELF,
                        zone_owner="controller",
                        scope=list(PLAYING_SURFACE_SCOPE),
                    ),
                    protection_filter=ProtectionFilter(actions=[prot_action]),
                )
            ],
            ActivationMode.STATIC,
        )

    # 17. Immune
    immune_match = IMMUNE_PATTERN.match(cleaned)
    if immune_match:
        to_str = immune_match.group(1).strip()
        if UNPARSED_CLAUSE_GUARD.search(to_str):
            return None
        sel = TargetSelector(
            selection_mode=SelectionMode.AUTOMATIC_SELF,
            zone_owner="controller",
            scope=list(PLAYING_SURFACE_SCOPE),
        )
        prot_filter = parse_protection_filter(to_str)
        return (
            "immune",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.IMMUNE,
                    effect_type="ongoing",
                    duration=trailing_duration or Duration.PERMANENT,
                    target=sel,
                    protection_filter=prot_filter,
                )
            ],
            ActivationMode.STATIC,
        )

    # 17. Withdraw
    withdraw_match = WITHDRAW_PATTERN.match(cleaned)
    if withdraw_match:
        cnt_token = withdraw_match.group(1) or "1"
        target_str = withdraw_match.group(2).strip()
        if UNPARSED_CLAUSE_GUARD.search(target_str):
            return None
        sel = build_target_selector(target_str, cnt_token, default_scope=[Zone.BATTLE], x_dynamic=x_dynamic)
        return (
            "withdraw",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.WITHDRAW,
                    effect_type="instant",
                    target=sel,
                )
            ],
            None,
        )

    # 18. First Strike
    if FIRST_STRIKE_PATTERN.match(cleaned):
        return (
            "first_strike",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.FIRST_STRIKE,
                    effect_type="ongoing",
                    duration=Duration.PERMANENT,
                    target=TargetSelector(
                        selection_mode=SelectionMode.AUTOMATIC_SELF,
                        zone_owner="controller",
                        scope=list(PLAYING_SURFACE_SCOPE),
                    ),
                )
            ],
            ActivationMode.STATIC,
        )

    # 19. Return to top/bottom of deck (REG v11.1.0 -> TOPDECK / UNDERDECK)
    return_deck_match = RETURN_DECK_POS_PATTERN.match(cleaned)
    if return_deck_match:
        cnt_token = return_deck_match.group(1) or "1"
        target_str = return_deck_match.group(2).strip()
        pos = return_deck_match.group(3).lower()
        if UNPARSED_CLAUSE_GUARD.search(target_str):
            return None
        sel = build_target_selector(target_str, cnt_token, default_scope=list(PLAYING_SURFACE_SCOPE), x_dynamic=x_dynamic)
        action_verb = ActionVerb.TOPDECK if pos == "top" else ActionVerb.UNDERDECK
        return (
            action_verb.value,
            [
                ActionEffect(
                    step=1,
                    action=action_verb,
                    effect_type="instant",
                    destination=Zone.DECK,
                    destination_position=pos,
                    target=sel,
                )
            ],
            None,
        )

    # 20. Return to territory (REG v11.1.0: captured/captive -> RELEASE, in battle -> WITHDRAW)
    ret_terr_match = RETURN_TO_TERRITORY_PATTERN.match(cleaned)
    if ret_terr_match:
        cnt_token = ret_terr_match.group(1) or "1"
        target_str = ret_terr_match.group(2).strip()
        if UNPARSED_CLAUSE_GUARD.search(target_str):
            return None
        is_captive = bool(
            re.search(r"\b(?:captured|captive|land\s+of\s+bondage)\b", target_str, re.IGNORECASE)
        )
        if is_captive:
            sel = build_target_selector(
                target_str, cnt_token, default_scope=[Zone.LAND_OF_BONDAGE]
            )
            return (
                "release",
                [
                    ActionEffect(
                        step=1,
                        action=ActionVerb.RELEASE,
                        effect_type="instant",
                        destination=Zone.TERRITORY,
                        target=sel,
                    )
                ],
                None,
            )
        sel = build_target_selector(target_str, cnt_token, default_scope=[Zone.BATTLE], x_dynamic=x_dynamic)
        return (
            "withdraw",
            [
                ActionEffect(
                    step=1,
                    action=ActionVerb.WITHDRAW,
                    effect_type="instant",
                    destination=Zone.TERRITORY,
                    target=sel,
                )
            ],
            None,
        )

    # 21. Paralyze: Cannot / may not be blocked by (REG v11.1.0)
    paralyze_blk_match = PARALYZE_BLOCKED_BY_PATTERN.match(cleaned)
    if paralyze_blk_match:
        sel = _parse_paralyze_blocked_by_selector(paralyze_blk_match.group(1).strip())
        if sel is not None:
            return (
                "paralyze",
                [
                    ActionEffect(
                        step=1,
                        action=ActionVerb.PARALYZE,
                        effect_type="ongoing",
                        duration=Duration.WHILE_CONDITION,
                        target=sel,
                    )
                ],
                ActivationMode.STATIC,
            )

    # 22. Paralyze: Cannot / may not enter battle (REG v11.1.0 line 463: territory)
    paralyze_ent_match = PARALYZE_ENTER_BATTLE_PATTERN.match(cleaned)
    if paralyze_ent_match:
        cnt_token = paralyze_ent_match.group(1) or "all"
        target_str = paralyze_ent_match.group(2).strip()
        if not UNPARSED_CLAUSE_GUARD.search(target_str):
            sel = build_target_selector(
                target_str,
                cnt_token,
                default_scope=list(VERB_DEFAULT_SCOPES[ActionVerb.PARALYZE]),
                x_dynamic=x_dynamic,
            )
            return (
                "paralyze",
                [
                    ActionEffect(
                        step=1,
                        action=ActionVerb.PARALYZE,
                        effect_type="ongoing",
                        duration=Duration.WHILE_CONDITION,
                        target=sel,
                    )
                ],
                ActivationMode.STATIC,
            )

    return None


def _parse_paralyze_blocked_by_selector(blocker_clause: str) -> Optional[TargetSelector]:
    """Parses the blocker phrase in 'cannot/may not be blocked by <target>' into a TargetSelector.

    Splits simple disjunctive target lists (e.g. 'Pharisees or Sadducees') before running
    the unparsed clause guard so disjunctive character identifiers parse deterministically
    per REG v11.1.0 without swallowing conditional/compound sentences.

    Args:
        blocker_clause: Raw blocker target text following 'blocked by'.

    Returns:
        Populated TargetSelector with opposing blocker scope, or None if too complex.
    """
    raw_parts = [p.strip() for p in re.split(r"\s+or\s+", blocker_clause, flags=re.IGNORECASE) if p.strip()]
    if not raw_parts:
        return None

    selectors: List[TargetSelector] = []
    for part in raw_parts:
        clean_part = re.sub(r"^(?:a|an|any)\s+", "", part, flags=re.IGNORECASE).strip()
        if not clean_part or UNPARSED_CLAUSE_GUARD.search(clean_part):
            return None
        selectors.append(
            build_target_selector(clean_part, "all", default_scope=list(VERB_DEFAULT_SCOPES[ActionVerb.PARALYZE]))
        )

    if len(selectors) == 1:
        merged = selectors[0].model_copy(deep=True)
    elif all(
        s.card_titles and not s.brigades and not s.classes and not s.references and not s.identifiers and s.gender is None
        for s in selectors
    ) and len({s.target_type for s in selectors}) == 1 and len({s.alignment for s in selectors}) == 1:
        merged = selectors[0].model_copy(deep=True)
        for extra in selectors[1:]:
            for val in extra.card_titles:
                if val not in merged.card_titles:
                    merged.card_titles.append(val)
    else:
        branches: List[TargetSelectorBranch] = []
        for s in selectors:
            b_kw: Dict[str, Any] = {}
            if s.target_type is not None:
                b_kw["target_type"] = s.target_type
            if s.alignment is not None:
                b_kw["alignment"] = s.alignment
            if s.brigades:
                b_kw["brigades"] = list(s.brigades)
            if s.gender is not None:
                b_kw["gender"] = s.gender
            if s.classes:
                b_kw["classes"] = list(s.classes)
            if s.testament is not None:
                b_kw["testament"] = s.testament
            if s.references:
                b_kw["references"] = list(s.references)
            if s.identifiers:
                b_kw["identifiers"] = list(s.identifiers)
            if s.card_titles:
                b_kw["card_titles"] = list(s.card_titles)
            branches.append(TargetSelectorBranch(**b_kw))
        u_types = {s.target_type for s in selectors}
        u_aligns = {s.alignment for s in selectors}
        merged = TargetSelector(
            selection_mode=selectors[0].selection_mode,
            zone_owner=selectors[0].zone_owner,
            scope=list(selectors[0].scope),
            target_type=next(iter(u_types)) if len(u_types) == 1 else "character",
            alignment=next(iter(u_aligns)) if len(u_aligns) == 1 else None,
            any_of=branches,
        )

    # Only opposing characters can block; restrict implicit 'both' ownership to opponent.
    if merged.zone_owner == "both":
        merged.zone_owner = "opponent"
    return merged


_OPPONENT_BRIGADE_COND_RE = re.compile(
    r"\s+of\s+(?:any|an)\s+opponent\s+with\s+"
    r"(more\s+than|at\s+least|fewer\s+than|less\s+than)\s+"
    r"(one|two|three|four|five|six|\d+)\s+"
    r"(good|evil)?\s*brigades(?:\s+in\s+(play|battle|territory))?\.?$",
    re.IGNORECASE,
)

_TRAILING_AFTER_BLOCK_RE = re.compile(
    r"\s+after\s+(?:one|a)\s+block\.?$",
    re.IGNORECASE,
)

_SET_TAG_STRIP_RE = re.compile(r"(?:\s*[\(\[].*?[\)\]])+$")


def parse_deterministic_clause(
    clause: str,
    ability_idx: int,
    condition: Optional[ConditionExpression] = None,
    activation_mode: ActivationMode = ActivationMode.IMMEDIATE,
    x_dynamic: Optional[DynamicValueCalculation] = None,
    card_name: str = "",
) -> Optional[Ability]:
    """Matches an individual clause against deterministic regex patterns."""
    cleaned = clause.strip()
    is_optional = bool(re.search(r"\b(?:you\s+may|holder\s+may|may(?!\s+not))\b", cleaned, re.IGNORECASE))
    conditions = [condition] if condition else []
    trigger_event: Optional[TriggerEvent] = None
    trigger_subject: Optional[TargetSelector] = None
    trigger_source: Optional[TargetSelector] = None
    force_opponent_owner = False

    # 0. Causal draw trigger prefix:
    # e.g. 'If an opponent draws because of their special ability, you may discard a card in their territory.'
    causal_draw_m = CAUSAL_DRAW_PREFIX_RE.match(cleaned)
    if causal_draw_m:
        subj_txt, would_tok, cause_txt, rest_txt = causal_draw_m.groups()
        cleaned = rest_txt.strip()
        is_optional = bool(re.search(r"\b(?:you\s+may|holder\s+may|may(?!\s+not))\b", cleaned, re.IGNORECASE))
        activation_mode = ActivationMode.TRIGGERED
        trigger_event = TriggerEvent.WOULD_DRAW if would_tok else TriggerEvent.ON_DRAW
        is_opp_subj = "opponent" in subj_txt.lower()
        trigger_subject = TargetSelector(
            selection_mode=SelectionMode.AUTOMATIC_ALL,
            zone_owner="opponent" if is_opp_subj else "either",
            scope=[Zone.DECK],
            target_type="card",
        )
        trigger_source = build_causal_draw_trigger_source(subj_txt, cause_txt)
        if is_opp_subj and re.search(
            r"\bin\s+(?:their|his|her|that\s+player'?s)\s+territory\b",
            cleaned,
            re.IGNORECASE,
        ):
            force_opponent_owner = True

    # 0a. Trailing temporal block trigger: e.g. 'Discard <self> after one block.'
    after_block_m = _TRAILING_AFTER_BLOCK_RE.search(cleaned)
    if after_block_m:
        cleaned = cleaned[:after_block_m.start()].strip()
        activation_mode = ActivationMode.TRIGGERED
        trigger_event = TriggerEvent.AFTER_BATTLE

    # 0b. Trailing opponent brigade-count condition:
    # e.g. 'Negate Hero special abilities of any opponent with more than three good brigades in play.'
    opp_brig_m = _OPPONENT_BRIGADE_COND_RE.search(cleaned)
    if opp_brig_m:
        op_phrase = opp_brig_m.group(1).lower().strip()
        val_tok = opp_brig_m.group(2).lower().strip()
        align_tok = (opp_brig_m.group(3) or "").lower().strip() or None
        zone_tok = (opp_brig_m.group(4) or "play").lower().strip()
        op_map = {
            "more than": ">",
            "at least": ">=",
            "fewer than": "<",
            "less than": "<",
        }
        num_map = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6}
        zone_map = {"play": Zone.IN_PLAY, "battle": Zone.BATTLE, "territory": Zone.TERRITORY}
        cond_val = num_map.get(val_tok, int(val_tok) if val_tok.isdigit() else 1)
        conditions.append(
            ConditionExpression(
                condition_type=ConditionType.BRIGADE_COUNT,
                selector=TargetSelector(
                    selection_mode=SelectionMode.AUTOMATIC_ALL,
                    zone_owner="opponent",
                    scope=[zone_map.get(zone_tok, Zone.IN_PLAY)],
                    target_type="card",
                    alignment=align_tok,
                ),
                operator=op_map[op_phrase],
                value=cond_val,
            )
        )
        cleaned = cleaned[:opp_brig_m.start()].strip()
        force_opponent_owner = True

    # 0c. Self-name discard targeting (REG v11.1.0 lines 420-435):
    # e.g. 'Discard <CardName> after one block.' -> automatic_self without card_titles/identifiers.
    if card_name:
        base_cname = _SET_TAG_STRIP_RE.sub("", card_name).strip().lower()
        self_disc_m = re.match(
            r"^(?:you\s+may\s+|holder\s+may\s+)?discard\s+(.+?)\.?$",
            cleaned,
            re.IGNORECASE,
        )
        if self_disc_m and base_cname and self_disc_m.group(1).strip().lower() == base_cname:
            self_scope = (
                [Zone.BATTLE]
                if trigger_event == TriggerEvent.AFTER_BATTLE
                else list(PLAYING_SURFACE_SCOPE)
            )
            return Ability(
                ability_id=f"ab_{ability_idx}_discard",
                activation_mode=activation_mode,
                trigger_event=trigger_event,
                is_optional=is_optional,
                conditions=conditions,
                effects=[
                    ActionEffect(
                        step=1,
                        action=ActionVerb.DISCARD,
                        effect_type="instant",
                        destination=Zone.DISCARD_PILE,
                        target=TargetSelector(
                            selection_mode=SelectionMode.AUTOMATIC_SELF,
                            zone_owner="controller",
                            scope=self_scope,
                        ),
                    )
                ],
            )

    # 1. Colon Context Scope (Look/Reveal ... : ...)
    colon_ab = parse_colon_clause(cleaned, ability_idx, x_dynamic=x_dynamic)
    if colon_ab:
        colon_ab.conditions = conditions
        colon_ab.activation_mode = activation_mode
        return colon_ab

    # 2. Negate/Interrupt and rescue a Lost Soul (e.g. Son of God)
    nr_match = NEGATE_AND_RESCUE_PATTERN.match(cleaned)
    if nr_match:
        first_word = nr_match.group(1).lower()
        quant = (nr_match.group(2) or "").lower()
        is_all = quant == "all"
        first_act = ActionVerb.NEGATE if "negate" in first_word else ActionVerb.INTERRUPT
        if "battle" in first_word:
            return Ability(
                ability_id=f"ab_{ability_idx}_{first_act.value}_and_rescue",
                activation_mode=activation_mode,
                is_optional=is_optional,
                conditions=conditions,
                effects=[
                    ActionEffect(
                        step=1,
                        action=first_act,
                        effect_type="instant",
                        target=TargetSelector(
                            selection_mode=SelectionMode.AUTOMATIC_ALL,
                            zone_owner="both",
                            scope=[Zone.BATTLE],
                            target_type=None,
                        ),
                    ),
                    ActionEffect(
                        step=2,
                        action=ActionVerb.RESCUE,
                        effect_type="instant",
                        destination=Zone.LAND_OF_REDEMPTION,
                        target=TargetSelector(
                            selection_mode=SelectionMode.AUTOMATIC_ALL if is_all else SelectionMode.MANUAL_CONTROLLER,
                            zone_owner="opponent",
                            scope=[Zone.LAND_OF_BONDAGE],
                            target_type="lost_soul",
                            alignment="neutral",
                            count=None if is_all else DynamicValue.from_int(1),
                        ),
                    ),
                ],
            )
        return Ability(
            ability_id=f"ab_{ability_idx}_{first_act.value}_and_rescue",
            activation_mode=activation_mode,
            is_optional=is_optional,
            conditions=conditions,
            effects=[
                ActionEffect(
                    step=1,
                    action=first_act,
                    effect_type="instant",
                    creates_context_scope=True,
                    target=TargetSelector(
                        selection_mode=SelectionMode.AUTOMATIC_ALL if is_all else SelectionMode.MANUAL_CONTROLLER,
                        zone_owner="opponent",
                        scope=[Zone.LAND_OF_BONDAGE],
                        target_type="lost_soul",
                        alignment="neutral",
                        count=None if is_all else DynamicValue.from_int(1),
                    ),
                ),
                ActionEffect(
                    step=2,
                    action=ActionVerb.RESCUE,
                    effect_type="instant",
                    destination=Zone.LAND_OF_REDEMPTION,
                    dependency="if_previous_successful",
                    target=TargetSelector(
                        selection_mode=SelectionMode.CHAINED_TARGET,
                        ref_step=1,
                        zone_owner="opponent",
                        scope=[Zone.LAND_OF_BONDAGE],
                        target_type="lost_soul",
                        alignment="neutral",
                    ),
                ),
            ],
        )

    # 3. Interrupt the battle and <effect_clause>
    ibe_match = INTERRUPT_BATTLE_AND_EFFECT_PATTERN.match(cleaned)
    if ibe_match:
        follow_clause = ibe_match.group(1).strip()
        follow_parsed = _parse_single_action_effects(follow_clause, x_dynamic=x_dynamic)
        if follow_parsed:
            f_suffix, f_effects, _ = follow_parsed
            combined_effects: List[ActionEffect] = [
                ActionEffect(
                    step=1,
                    action=ActionVerb.INTERRUPT,
                    effect_type="instant",
                    target=TargetSelector(
                        selection_mode=SelectionMode.AUTOMATIC_ALL,
                        zone_owner="both",
                        scope=[Zone.BATTLE],
                        target_type=None,
                    ),
                )
            ]
            for idx_e, eff in enumerate(f_effects, start=2):
                eff.step = idx_e
                combined_effects.append(eff)
            return Ability(
                ability_id=f"ab_{ability_idx}_interrupt_and_{f_suffix}",
                activation_mode=activation_mode,
                is_optional=is_optional,
                conditions=conditions,
                effects=combined_effects,
            )
        return None

    # 4. Generic Cost-Benefit: [Cost Clause] to [Effect Clause]
    cb_match = COST_BENEFIT_PATTERN.match(cleaned)
    if cb_match:
        cost_clause, effect_clause = cb_match.group(1).strip(), cb_match.group(2).strip()
        cost_parsed = _parse_single_action_effects(cost_clause, x_dynamic=x_dynamic)
        eff_parsed = _parse_single_action_effects(effect_clause, x_dynamic=x_dynamic)
        if cost_parsed and eff_parsed:
            c_suffix, c_effects, _ = cost_parsed
            e_suffix, e_effects, _ = eff_parsed
            for idx_c, ce in enumerate(c_effects, start=1):
                ce.step = idx_c
            next_step = len(c_effects) + 1
            for idx_e, ee in enumerate(e_effects, start=next_step):
                ee.step = idx_e
                if idx_e == next_step:
                    ee.dependency = "if_you_do"
                elif ee.target and ee.target.selection_mode == SelectionMode.CHAINED_TARGET:
                    ee.target.ref_step = next_step
            return Ability(
                ability_id=f"ab_{ability_idx}_cost_{c_suffix}_to_{e_suffix}",
                activation_mode=activation_mode,
                is_optional=is_optional,
                conditions=conditions,
                costs=c_effects,
                effects=e_effects,
            )
        return None

    # 5. Single or Compound-Dual Action Clause
    single_parsed = _parse_single_action_effects(cleaned, x_dynamic=x_dynamic)
    if single_parsed:
        s_suffix, s_effects, override_mode = single_parsed
        if force_opponent_owner:
            for eff in s_effects:
                if eff.target is not None:
                    eff.target.zone_owner = "opponent"
        return Ability(
            ability_id=f"ab_{ability_idx}_{s_suffix}",
            activation_mode=override_mode or activation_mode,
            trigger_event=trigger_event,
            trigger_subject=trigger_subject,
            trigger_source=trigger_source,
            is_optional=is_optional,
            conditions=conditions,
            effects=s_effects,
        )

    return None


def parse_side_ability(
    card_name: str,
    side_key: str,
    raw_text: str,
    is_star_clause: bool = False,
    x_dynamic: Optional[DynamicValueCalculation] = None,
) -> Tuple[Optional[CardSideLogic], Optional[str]]:
    """Parses a card side's special ability with strict all-or-nothing validation."""
    text = (raw_text or "").strip()

    # 1. Vanilla / Meek check
    if not text or text.lower() in ("none", "n/a", "meek", "star:", "star", "(star)"):
        return CardSideLogic(abilities=[], modifiers=[]), None

    # 2. Check Layer C (Manual Overrides)
    override_key = (card_name, side_key)
    if override_key in SPECIAL_ABILITY_OVERRIDES and not is_star_clause:
        return SPECIAL_ABILITY_OVERRIDES[override_key], None

    # 3. Extract STAR trigger prefix and split mixed ', or redirected' suffix from modifier clauses
    text_after_star, extracted_star = extract_star_trigger(text)
    text_after_star = re.sub(
        r"\b(negated|interrupted|prevented)\s*(?:,\s*(?:or|and)?|\bor\b|\band\b)\s*redirected\b",
        r"\1. Cannot be redirected",
        text_after_star,
        flags=re.IGNORECASE,
    )
    is_star = is_star_clause or extracted_star
    activation_mode = ActivationMode.TRIGGERED if is_star else ActivationMode.IMMEDIATE

    # 4. Extract Modifiers (Layer A) and conditional protection clauses
    remainder, modifiers = extract_modifiers_from_text(text_after_star)
    remainder, cond_prot_abilities = extract_conditional_protection_abilities(
        remainder, start_idx=1, is_star=is_star
    )

    # If the entire ability was modifiers and/or conditional protections
    if not remainder:
        side_logic = CardSideLogic(modifiers=modifiers, abilities=cond_prot_abilities)
        side_logic.propagate_side_modifiers()
        return side_logic, None

    # 5. Abbreviation Protection: Protect O.T., N.T., e.g., i.e. before condition extraction and splitting
    masked_text = protect_abbreviations(remainder)

    # 6. Extract Condition Prefix (e.g. "If used by a Hero,")
    clause_text, leading_condition = extract_condition_prefix(masked_text)

    # Split into sentences / major clauses (and deterministic modal-OR branches)
    raw_sentences = [s.strip() for s in re.split(r"\.\s+", clause_text) if s.strip()]
    parsed_abilities: List[Ability] = []
    next_ab_idx = 1
    next_choice_idx = 1

    # Strict all-or-nothing: every single sentence (and modal branch) must parse successfully
    for idx, raw_sentence in enumerate(raw_sentences, start=1):
        sentence_masked = raw_sentence
        cond_for_clause = leading_condition if idx == 1 else None
        if idx > 1:
            sentence_masked, cond_for_clause = extract_condition_prefix(sentence_masked)
        clean_sentence = restore_abbreviations(sentence_masked).strip(" .")
        if not clean_sentence:
            continue

        modal_clauses = split_modal_or_clauses(clean_sentence)
        is_modal_split = len(modal_clauses) >= 2
        branch_group = f"choice_{next_choice_idx}" if is_modal_split else None
        if is_modal_split:
            next_choice_idx += 1
        inherited_optional = is_modal_split and bool(
            re.match(r"^(?:(?:you|holder)\s+)?may\b(?!\s+not\b)", modal_clauses[0], re.IGNORECASE)
        )

        for branch in modal_clauses:
            ability = parse_deterministic_clause(
                branch,
                next_ab_idx,
                cond_for_clause,
                activation_mode,
                x_dynamic=x_dynamic,
                card_name=card_name,
            )
            if not ability:
                return None, f"Unmatched clause: '{clean_sentence}'"

            if inherited_optional and not ability.is_optional:
                ability.is_optional = True
            if branch_group:
                ability.choice_group = branch_group
            if is_star:
                ability.is_star = True
                ability.is_optional = True
                ability.trigger_event = TriggerEvent.STAR_PHASE
                if not ability.ability_id.startswith("star_"):
                    ability.ability_id = f"star_{ability.ability_id}"

            parsed_abilities.append(ability)
            next_ab_idx += 1

    next_idx = len(parsed_abilities) + 1
    for offset, prot_ab in enumerate(cond_prot_abilities):
        prot_ab.ability_id = re.sub(
            r'ab_\d+_',
            f'ab_{next_idx + offset}_',
            prot_ab.ability_id,
            count=1,
        )
        parsed_abilities.append(prot_ab)

    side_logic = CardSideLogic(modifiers=modifiers, abilities=parsed_abilities)
    side_logic.propagate_side_modifiers()
    return side_logic, None


def parse_card_record(
    card: Dict[str, Any],
) -> Tuple[str, Optional[Dict[str, Any]], int, int, List[Dict[str, Any]]]:
    """Parses all sides and Star abilities of a single extended card record.

    Deterministically parsed sides are retained independently even when another side
    or Star clause on the same card fails parsing. Failed Star clauses are emitted
    with ``side="star"`` so Stage 9 can distinguish them from regular ``top`` or
    ``shared`` abilities without schema changes to ``CardLogic.sides``.

    Args:
        card: Raw or extended card dictionary containing ``Id`` and ``CardSides``.

    Returns:
        Tuple of ``(card_id, serialized_card_logic_or_none, evaluated_sides, parsed_sides, unparsed_records)``.
    """
    card_id = str(card.get("Id", "")).strip() or (card.get("OfficialSet", "") + "_" + card.get("Name", ""))
    card_name = get_card_name(card)
    sides_dict = card.get("CardSides", {})
    shared_data = sides_dict.get("shared", {}) if isinstance(sides_dict.get("shared"), dict) else {}
    top_data = sides_dict.get("top", {}) if isinstance(sides_dict.get("top"), dict) else {}
    bottom_data = sides_dict.get("bottom") if isinstance(sides_dict.get("bottom"), dict) else None

    card_logic_entry = CardLogic(card_identifier=card_id)
    sides_to_process: List[Tuple[str, str, bool]] = []
    star_sa = get_star_ability(card)
    shared_sa = (shared_data.get("SpecialAbility") or "").strip()
    top_sa = (top_data.get("SpecialAbility") or "").strip()
    bottom_sa = (bottom_data.get("SpecialAbility") or "").strip() if bottom_data else ""

    if star_sa:
        star_target_side = "shared" if bottom_data is not None else "top"
        sides_to_process.append((star_target_side, star_sa, True))
    if shared_sa and not re.match(r"^(?:STAR\s*:|\(\s*Star\s*\))", shared_sa, re.IGNORECASE):
        target_side = "shared" if bottom_data is not None else "top"
        sides_to_process.append((target_side, shared_sa, False))
    if top_sa:
        sides_to_process.append(("top", top_sa, False))
    if bottom_sa:
        sides_to_process.append(("bottom", bottom_sa, False))

    if not sides_to_process:
        default_empty_side = "shared" if (bottom_data is not None and not top_data) else "top"
        sides_to_process = [(default_empty_side, "", False)]

    total_sides = 0
    parsed_sides = 0
    unparsed_records: List[Dict[str, Any]] = []

    card_ident = str(card.get("Identifier") or "").strip()

    for side_key, raw_ability, is_star_clause in sides_to_process:
        total_sides += 1
        side_node = sides_dict.get(side_key) if isinstance(sides_dict.get(side_key), dict) else {}
        side_ident = str(side_node.get("Identifier") or card_ident).strip()
        x_dyn = parse_x_identifier_calculation(side_ident, raw_ability) if side_ident else None
        side_logic, failure_reason = parse_side_ability(
            card_name, side_key, raw_ability, is_star_clause=is_star_clause, x_dynamic=x_dyn
        )

        if side_logic is not None:
            if side_key in card_logic_entry.sides:
                existing_side = card_logic_entry.sides[side_key]
                seen_mods = {(m.modifier_type, m.applies_to) for m in existing_side.modifiers}
                for mod in side_logic.modifiers:
                    sig = (mod.modifier_type, mod.applies_to)
                    if sig not in seen_mods:
                        existing_side.modifiers.append(mod)
                        seen_mods.add(sig)
                existing_groups = {ab.choice_group for ab in existing_side.abilities if ab.choice_group}
                group_remap: Dict[str, str] = {}
                next_cg = 1
                for ab in side_logic.abilities:
                    if ab.choice_group and ab.choice_group in existing_groups:
                        if ab.choice_group not in group_remap:
                            while f"choice_{next_cg}" in existing_groups or f"choice_{next_cg}" in group_remap.values():
                                next_cg += 1
                            group_remap[ab.choice_group] = f"choice_{next_cg}"
                        ab.choice_group = group_remap[ab.choice_group]
                existing_side.abilities.extend(side_logic.abilities)
            else:
                card_logic_entry.sides[side_key] = side_logic
            parsed_sides += 1
        else:
            # Separate failed StarAbility from regular top/shared SpecialAbility in unparsed logs
            unparsed_side = "star" if is_star_clause else side_key
            unparsed_records.append(
                {
                    "card_identifier": card_id,
                    "card_name": card_name,
                    "side": unparsed_side,
                    "raw_ability": f"STAR: {raw_ability}" if is_star_clause else raw_ability,
                    "reason": failure_reason,
                }
            )

    serialized = card_logic_entry.model_dump() if card_logic_entry.sides else None
    return card_id, serialized, total_sides, parsed_sides, unparsed_records


def run_ability_parser() -> None:
    """Executes the ability parsing pipeline over all cards in the database."""
    if not INPUT_FILE or not INPUT_FILE.exists():
        print(f"Error: No valid card data file found at {INPUT_FILE}")
        sys.exit(1)

    print(f"Loading cards from: {INPUT_FILE}")
    with INPUT_FILE.open("r", encoding="utf-8") as f:
        data = json.load(f)

    cards = data if isinstance(data, list) else data.get("cards", [])
    linker = CardLinker(cards)
    total_sides = 0
    parsed_sides = 0
    unparsed_records: List[Dict[str, Any]] = []
    output_logic_map: Dict[str, Dict[str, Any]] = {}

    print(f"Processing {len(cards)} cards (Abbreviation Protection, X, Colon Scope, Partial-Side Retention)...")
    for card in cards:
        card_id, serialized, card_total, card_parsed, card_unparsed = parse_card_record(card)
        total_sides += card_total
        parsed_sides += card_parsed
        unparsed_records.extend(card_unparsed)
        if serialized is not None:
            cname = get_card_name(card)
            raw_parts = [
                get_star_ability(card),
                get_side_field(card, "top", "SpecialAbility") or "",
                get_side_field(card, "bottom", "SpecialAbility") or "",
                card.get("SpecialAbility") or "",
            ]
            ext_raw = " ".join(p for p in raw_parts if p)
            for s_key, s_dict in list((serialized.get("sides") or {}).items()):
                if isinstance(s_dict, dict):
                    cleaned_side, changed = sanitize_side_dict(s_dict, cname, ext_raw, linker=linker)
                    if changed:
                        serialized["sides"][s_key] = cleaned_side
            output_logic_map[card_id] = serialized

    OUTPUT_FILE.parent.mkdir(parents=True, exist_ok=True)
    with OUTPUT_FILE.open("w", encoding="utf-8") as out:
        json.dump(output_logic_map, out, indent=2, ensure_ascii=False)

    with UNPARSED_LOG.open("w", encoding="utf-8") as log:
        log.write(f"# Unparsed Abilities Log - Generated {len(unparsed_records)} unparsed sides\n")
        log.write(
            f"# Total Sides: {total_sides} | Parsed: {parsed_sides} ({parsed_sides / max(1, total_sides):.1%})\n\n"
        )
        for rec in unparsed_records:
            log.write(f"[{rec['card_identifier']}] ({rec['side']}) {rec['card_name']}\n")
            log.write(f"  Ability: {rec['raw_ability']}\n")
            log.write(f"  Reason:  {rec['reason']}\n\n")

    print("\nStage 8 Complete:")
    print(f" - Total Card Sides Evaluated: {total_sides}")
    print(f" - Successfully Parsed Sides:  {parsed_sides} ({parsed_sides / max(1, total_sides):.1%})")
    print(f" - Unparsed Sides Logged:      {len(unparsed_records)} -> {UNPARSED_LOG}")
    print(f" - Cards with Parsed Sides:    {len(output_logic_map)} cards -> {OUTPUT_FILE}")


if __name__ == "__main__":
    run_ability_parser()

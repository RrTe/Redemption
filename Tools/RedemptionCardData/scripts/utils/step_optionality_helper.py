"""Shared step-level optionality validation helpers for Stages 09 and 10.

Enforces consistent semantics between Ability.is_optional, ActionEffect.is_optional,
ActionEffect.optional_by, SelectionMode, and dependency='otherwise' so multi-step
and opponent-choice abilities cannot regress in future AI or deterministic runs.
"""

from __future__ import annotations

import re
from typing import Any, List

from models.enums.action_verb import ActionVerb
from models.enums.selection_mode import SelectionMode

_OPPONENT_MAY_IF_NOT_RE = re.compile(
    r"\b(?:opponent|opponents|active\s+player)\s+may\b(?!\s+not\b)[^.]*\.\s*"
    r"(?:if\s+(?:they|he|she)\s+do(?:es)?\s*,[^.]*\.\s*)?"
    r"if\s+(?:they|he|she)\s+do(?:es)?\s+not\b([^.]*)",
    re.IGNORECASE,
)

_YOU_MAY_IF_NOT_RE = re.compile(
    r"\byou\s+may\b(?!\s+not\b)[^.]*\.\s*"
    r"(?:if\s+you\s+do\s*,[^.]*\.\s*)?"
    r"if\s+you\s+do\s+not\b([^.]*)",
    re.IGNORECASE,
)

_COLON_MAY_AFTER_RE = re.compile(
    r"(?P<pre>(?:^|[.;]\s*)(?:(?:if|while|when|whenever|each)\b[^:,.;]*,\s*)?)"
    r"(?P<verb>look\s+at|reveal)\s+[^:.;]{1,90}:\s*"
    r"(?P<after>[^.]+)",
    re.IGNORECASE,
)


def _clause_has_positive_may(clause: str) -> bool:
    """Returns True when a clause contains an affirmative 'may' (excluding 'may not').

    Args:
        clause: Raw English sub-clause text.

    Returns:
        True when an affirmative optional 'may' is present.
    """
    return bool(re.search(r"\bmay\b(?!\s+not\b)", clause or "", re.IGNORECASE))


def audit_side_step_optionality(
    side_logic: Any,
    side_key: str,
    raw_text: str,
    star_text: str = "",
) -> List[str]:
    """Validates step-level optionality invariants across all abilities of a card side.

    Checks structural consistency (no orphaned 'otherwise', no conflicting
    ability.is_optional on 'otherwise' abilities, consistent optional_by vs
    selection_mode) as well as text-grounded invariants for opponent-may /
    you-may 'if not' patterns and mandatory-inspect colon clauses.

    Args:
        side_logic: Validated CardSideLogic instance.
        side_key: Card side key ('top', 'bottom', or 'shared').
        raw_text: Regular raw ability text for the side.
        star_text: Optional Star ability raw text for Star clauses.

    Returns:
        List of blocking validation issue strings (empty if clean).
    """
    issues: List[str] = []
    abilities = list(getattr(side_logic, "abilities", None) or [])

    reg_abilities = [ab for ab in abilities if not getattr(ab, "is_star", False)]
    star_abilities = [ab for ab in abilities if getattr(ab, "is_star", False)]

    # 1. Per-ability structural and text-aligned checks
    for ab in abilities:
        ab_id = getattr(ab, "ability_id", "unknown")
        ab_text = (star_text if getattr(ab, "is_star", False) and star_text else raw_text) or ""
        costs = list(getattr(ab, "costs", None) or [])
        effects = list(getattr(ab, "effects", None) or [])
        all_steps = costs + effects

        # 1a. Consistent optional_by vs selection_mode on every step
        for step in all_steps:
            if not getattr(step, "is_optional", False):
                continue
            tgt = getattr(step, "target", None)
            opt_by = getattr(step, "optional_by", None)
            if tgt is not None:
                if tgt.selection_mode == SelectionMode.MANUAL_OPPONENT and opt_by != "opponent":
                    issues.append(
                        f"Step {step.step} in '{ab_id}' ({side_key}) has selection_mode='manual_opponent' "
                        f"with is_optional=True but optional_by={opt_by!r}; expected 'opponent'"
                    )
                elif tgt.selection_mode == SelectionMode.MANUAL_CONTROLLER and opt_by == "opponent":
                    issues.append(
                        f"Step {step.step} in '{ab_id}' ({side_key}) has selection_mode='manual_controller' "
                        f"with is_optional=True but optional_by='opponent'; expected 'controller'"
                    )

        # 1b. Dependency 'otherwise' structural invariants
        otherwise_indices = [
            idx for idx, eff in enumerate(effects) if getattr(eff, "dependency", "always") == "otherwise"
        ]
        if otherwise_indices:
            first_oth = otherwise_indices[0]
            if first_oth == 0 and not costs:
                issues.append(
                    f"Orphaned dependency='otherwise' on first step of '{ab_id}' ({side_key}); "
                    f"preceding decision step must be in the same ability"
                )
            if getattr(ab, "is_optional", False):
                issues.append(
                    f"Ability '{ab_id}' ({side_key}) uses dependency='otherwise' but sets ability.is_optional=True; "
                    f"set ability.is_optional=False and mark individual steps with effect.is_optional=True"
                )

            prior_steps = costs + effects[:first_oth]
            opp_match = _OPPONENT_MAY_IF_NOT_RE.search(ab_text)
            you_match = _YOU_MAY_IF_NOT_RE.search(ab_text) if not opp_match else None

            if opp_match:
                if not any(
                    getattr(s, "is_optional", False) and getattr(s, "optional_by", None) == "opponent"
                    for s in prior_steps
                ):
                    issues.append(
                        f"Ability '{ab_id}' ({side_key}) models 'opponent may ... if they do not' without "
                        f"a preceding step having is_optional=True and optional_by='opponent'"
                    )
                otherwise_tail = opp_match.group(1) or ""
                tail_is_optional = _clause_has_positive_may(otherwise_tail)
                first_oth_step = effects[first_oth]
                if tail_is_optional and not getattr(first_oth_step, "is_optional", False):
                    issues.append(
                        f"Step {first_oth_step.step} (dependency='otherwise') in '{ab_id}' ({side_key}) "
                        f"corresponds to optional 'if they do not, you may ...' but lacks is_optional=True"
                    )
                elif not tail_is_optional and getattr(first_oth_step, "is_optional", False):
                    issues.append(
                        f"Step {first_oth_step.step} (dependency='otherwise') in '{ab_id}' ({side_key}) "
                        f"corresponds to mandatory 'if they do not' outcome but sets is_optional=True"
                    )
            elif you_match:
                if not any(
                    getattr(s, "is_optional", False) and getattr(s, "optional_by", None) == "controller"
                    for s in prior_steps
                ):
                    issues.append(
                        f"Ability '{ab_id}' ({side_key}) models 'you may ... if you do not' without "
                        f"a preceding step having is_optional=True and optional_by='controller'"
                    )
                otherwise_tail = you_match.group(1) or ""
                tail_is_optional = _clause_has_positive_may(otherwise_tail)
                first_oth_step = effects[first_oth]
                if not tail_is_optional and getattr(first_oth_step, "is_optional", False):
                    issues.append(
                        f"Step {first_oth_step.step} (dependency='otherwise') in '{ab_id}' ({side_key}) "
                        f"corresponds to mandatory 'if you do not' outcome but sets is_optional=True"
                    )

        # 1c. Mandatory-inspect colon clause: "Look at / Reveal ... : [If ...,] you may ..."
        if (
            len(effects) >= 2
            and effects[0].action in (ActionVerb.LOOK, ActionVerb.REVEAL)
            and not getattr(ab, "choice_group", None)
            and ab_text
        ):
            for cm in _COLON_MAY_AFTER_RE.finditer(ab_text):
                pre = cm.group("pre") or ""
                after = cm.group("after") or ""
                # Only trigger when 'may' appears AFTER the colon and NOT before look/reveal
                if _clause_has_positive_may(after) and not _clause_has_positive_may(pre):
                    if getattr(ab, "is_optional", False):
                        issues.append(
                            f"Mandatory '{effects[0].action.value}: ... may ...' ability '{ab_id}' ({side_key}) "
                            f"sets ability.is_optional=True instead of step-level effect.is_optional=True"
                        )
                    elif not any(getattr(e, "is_optional", False) for e in effects[1:]):
                        issues.append(
                            f"Mandatory '{effects[0].action.value}: ... may ...' ability '{ab_id}' ({side_key}) "
                            f"missing effect.is_optional=True on optional post-inspect step"
                        )
                    break

    # 2. Side-level check: 'Opponent may ... . If they do not, ...' must not be split into unrelated abilities
    for scope_text, scope_abs in ((raw_text, reg_abilities), (star_text, star_abilities)):
        if not scope_text or not scope_abs:
            continue
        if _OPPONENT_MAY_IF_NOT_RE.search(scope_text):
            has_otherwise_ab = any(
                any(getattr(e, "dependency", "always") == "otherwise" for e in (getattr(ab, "effects", None) or []))
                for ab in scope_abs
            )
            if not has_otherwise_ab:
                issues.append(
                    f"Side ({side_key}) text contains 'opponent may ... If they do not, ...' "
                    f"but no ability links the branch via dependency='otherwise' and step-level is_optional=True"
                )

    return issues

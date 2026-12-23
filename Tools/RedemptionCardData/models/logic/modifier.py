"""Modifier model representing non-ability meta rules in Redemption CCG.

Includes usage limits, replacement effects ('instead'), and protection
clauses ('cannot be negated/interrupted/prevented') per REG guidelines.
"""

from __future__ import annotations

from typing import Optional, Literal, Any, List, Union
from pydantic import BaseModel, Field, model_validator
from models.enums.action_verb import ActionVerb
from models.enums.duration import Duration
from models.enums.modifier_type import ModifierType
from models.enums.selection_mode import SelectionMode
from models.enums.state_filter import StateFilter
from models.enums.zone import Zone
from models.logic.dynamic_value import DynamicValue
from models.logic.relative_filter import RelativeFilter
from models.logic.stat_filter import StatFilter

ReplacementZoneOwner = Literal[
    "controller",
    "opponent",
    "target_owner",
    "both",
    "either",
    "target_player",
]

ReplacementActor = Literal[
    "controller",
    "opponent",
    "target_owner",
    "active_player",
    "any_player",
    "rescuing_player",
    "self",
]

ReplacementConditionType = Literal[
    "zone_check",
    "count_comparison",
    "target_match",
    "state_check",
    "absence_check",
    "usage_check",
    "raw",
]


class LimitParams(BaseModel):
    """Specification of usage limits for abilities and modifiers.

    Attributes:
        count: Maximum number of allowable activations.
        per: Scope boundary ('turn', 'battle', 'round', 'game').
    """
    count: int = 1
    per: Literal["turn", "battle", "round", "game"] = "battle"


class ReplacementCondition(BaseModel):
    """Structured precondition gating an 'instead' replacement effect.

    Attributes:
        condition_type: Semantic category of the condition check.
        subject: Entity evaluated by the condition (e.g. 'target_owner', 'intercepted_target').
        zone_owner: Owner of the zone inspected by the condition.
        scope: Zones inspected by the condition.
        target_type: Optional canonical CardType filter.
        alignment: Optional alignment filter ('good', 'evil', 'neutral').
        brigades: Optional required brigade filters.
        classes: Optional card class filters ('Warrior', 'Weapon', 'Territory').
        testament: Optional testament filter ('OT', 'NT').
        references: Optional scripture reference filters.
        identifiers: Optional ORDIR trait/subtype filters.
        card_titles: Optional specific card titles.
        gender: Optional character gender filter.
        is_generic: Optional generic/unique filter.
        is_human: Optional human/non-human filter.
        is_star: Optional star-card filter.
        is_meek: Optional meek filter.
        is_cloud: Optional cloud filter.
        is_gospel: Optional gospel filter.
        stat_filters: Optional stat comparisons.
        state_filters: Optional state filters.
        operator: Relational operator for comparison ('==', '>=', etc.).
        value: Expected count, state, or boolean comparison value.
        raw_clause: Original condition text fragment when nuance exceeds structured fields.
    """
    condition_type: ReplacementConditionType
    subject: Optional[
        Literal["intercepted_target", "target_owner", "controller", "opponent", "self", "source", "board"]
    ] = None
    zone_owner: Optional[ReplacementZoneOwner] = None
    scope: Optional[List[Zone]] = None
    target_type: Optional[str] = None
    alignment: Optional[str] = None
    brigades: Optional[List[str]] = None
    classes: Optional[List[Literal["Warrior", "Weapon", "Territory"]]] = None
    testament: Optional[Literal["OT", "NT"]] = None
    references: Optional[List[str]] = None
    identifiers: Optional[List[str]] = None
    card_titles: Optional[List[str]] = None
    gender: Optional[Literal["male", "female"]] = None
    is_generic: Optional[bool] = None
    is_human: Optional[bool] = None
    is_star: Optional[bool] = None
    is_meek: Optional[bool] = None
    is_cloud: Optional[bool] = None
    is_gospel: Optional[bool] = None
    stat_filters: Optional[List[StatFilter]] = None
    state_filters: Optional[List[StateFilter]] = None
    operator: Literal["==", "!=", ">", ">=", "<", "<="] = ">="
    value: Optional[Union[int, str, bool]] = 1
    raw_clause: Optional[str] = None


class ReplacementTarget(BaseModel):
    """Structured target selector for replacement actions and intercepted events.

    Extends standard TargetSelector ownership semantics with 'target_owner' so
    the rules engine can dynamically resolve 'that Hero's owner' / 'its owner'
    at runtime without mutating core TargetSelector literals.

    Attributes:
        selection_mode: Decision mechanism for picking the target card(s).
        zone_owner: Owner of the zone containing the target ('target_owner', 'opponent', etc.).
        scope: Source zones scanned for valid targets.
        target_type: Canonical singular CardType (e.g. 'card', 'hero', 'lost_soul').
        alignment: Optional alignment requirement ('good', 'evil', 'neutral').
        brigades: Optional brigade filters.
        classes: Optional canonical card classes ('Warrior', 'Weapon', 'Territory').
        testament: Optional testament filter ('OT', 'NT').
        references: Optional scripture reference filters.
        identifiers: Optional ORDIR trait/subtype filters.
        card_titles: Optional specific card titles.
        gender: Optional character gender filter.
        is_generic: Optional generic/unique filter.
        is_human: Optional human/non-human filter.
        is_star: Optional star-card filter.
        is_meek: Optional meek filter.
        is_cloud: Optional cloud filter.
        is_gospel: Optional gospel filter.
        stat_filters: Optional numeric stat constraints.
        state_filters: Optional state constraints.
        relative_filters: Optional relative comparisons (e.g. matching brigade/alignment).
        exclude_self: True when the source card cannot be targeted.
        count: Optional target count specification.
        destination: Optional destination zone for zone-moving replacement actions.
        destination_owner: Optional owner of the destination zone.
        destination_position: Optional placement position within destination zone.
    """
    selection_mode: SelectionMode = SelectionMode.MANUAL_CONTROLLER
    zone_owner: ReplacementZoneOwner = "controller"
    scope: List[Zone] = Field(default_factory=lambda: [Zone.IN_PLAY])
    target_type: Optional[str] = None
    alignment: Optional[str] = None
    brigades: List[str] = Field(default_factory=list)
    classes: List[Literal["Warrior", "Weapon", "Territory"]] = Field(default_factory=list)
    testament: Optional[Literal["OT", "NT"]] = None
    references: List[str] = Field(default_factory=list)
    identifiers: List[str] = Field(default_factory=list)
    card_titles: List[str] = Field(default_factory=list)
    gender: Optional[Literal["male", "female"]] = None
    is_generic: Optional[bool] = None
    is_human: Optional[bool] = None
    is_star: Optional[bool] = None
    is_meek: Optional[bool] = None
    is_cloud: Optional[bool] = None
    is_gospel: Optional[bool] = None
    stat_filters: List[StatFilter] = Field(default_factory=list)
    state_filters: List[StateFilter] = Field(default_factory=list)
    relative_filters: List[RelativeFilter] = Field(default_factory=list)
    exclude_self: bool = False
    count: Optional[DynamicValue] = None
    destination: Optional[Zone] = None
    destination_owner: Optional[ReplacementZoneOwner] = None
    destination_position: Optional[Literal["top", "bottom", "random", "as_is"]] = None


class ReplacementParams(BaseModel):
    """Specification of 'instead' replacement mechanics.

    Preserves legacy string fields (`trigger_event`, `replace_with_action`) for
    backward compatibility while adding optional structured, machine-readable
    fields for rules-engine execution.

    Attributes:
        trigger_event: The original event to intercept (e.g. 'on_discard').
        replace_with_action: The substituted action text (e.g. 'underdeck').
        condition: Optional structured precondition required for replacement.
        replacement_action: Canonical ActionVerb executed instead.
        replacement_target: Structured target/destination for the replacement action.
        actor: Player responsible for executing/deciding the replacement action.
        is_optional: True when 'may', False when mandatory ('must' or passive).
        intercepted_actions: Canonical event/action verbs intercepted by this modifier.
        intercepted_target: Structured selector describing which entity is protected/intercepted.
        intercepted_by: Source constraint for who caused the intercepted event.
        pattern_kind: Normalized grammatical replacement pattern category.
        duration: Optional duration when the replacement sets aside or applies temporarily.
        duration_turns: Optional turn count (e.g. 1, 2, 3) for 'for N turns' replacements.
    """
    trigger_event: str
    replace_with_action: str
    condition: Optional[ReplacementCondition] = None
    replacement_action: Optional[ActionVerb] = None
    replacement_target: Optional[ReplacementTarget] = None
    actor: Optional[ReplacementActor] = None
    is_optional: Optional[bool] = None
    intercepted_actions: Optional[List[str]] = None
    intercepted_target: Optional[ReplacementTarget] = None
    intercepted_by: Optional[
        Literal["opponent", "opponent_ability", "opponent_evil_card", "controller", "any"]
    ] = None
    pattern_kind: Optional[str] = None
    duration: Optional[Duration] = None
    duration_turns: Optional[int] = None


class Modifier(BaseModel):
    """Represents a modifier that alters the behavior of cards or abilities.

    Attributes:
        modifier_type: The REG modifier category.
        applies_to: Scope of what is affected ('this_side', 'this_ability', etc.).
        limit_params: Optional configuration when modifier_type is LIMIT.
        replacement_params: Optional configuration when modifier_type is INSTEAD.
    """
    modifier_type: ModifierType
    applies_to: str = "this_ability"
    limit_params: Optional[LimitParams] = None
    replacement_params: Optional[ReplacementParams] = None

    @model_validator(mode="before")
    @classmethod
    def parse_raw_modifier(cls, v: Any) -> Any:
        """Parses raw text strings into structured Modifier objects."""
        if isinstance(v, str):
            text = v.lower().strip()
            if "negat" in text:
                return {"modifier_type": ModifierType.CANNOT_BE_NEGATED, "applies_to": "this_ability"}
            if "interrupt" in text:
                return {"modifier_type": ModifierType.CANNOT_BE_INTERRUPTED, "applies_to": "this_ability"}
            if "prevent" in text:
                return {"modifier_type": ModifierType.CANNOT_BE_PREVENTED, "applies_to": "this_ability"}
            if "per turn" in text or "once per turn" in text:
                return {"modifier_type": ModifierType.LIMIT, "applies_to": "this_ability", "limit_params": {"count": 1, "per": "turn"}}
            if "per battle" in text or "once per battle" in text:
                return {"modifier_type": ModifierType.LIMIT, "applies_to": "this_ability", "limit_params": {"count": 1, "per": "battle"}}
            return {"modifier_type": ModifierType.CANNOT_BE_NEGATED, "applies_to": "this_ability"}
        return v

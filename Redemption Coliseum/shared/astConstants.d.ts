// shared/astConstants.d.ts

export declare const AST_ACTIONS: {
  readonly DRAW: "draw";
  readonly DISCARD: "discard";
  readonly SEARCH: "search";
  readonly LOOK: "look";
  readonly REVEAL: "reveal";
  readonly NEGATE: "negate";
  readonly INTERRUPT: "interrupt";
  readonly PLAY: "play";
  readonly REPEAT: "repeat";
  readonly MODIFY_STATS: "modify_stats";
  readonly BAND: "band";
  readonly ADD_TO_BATTLE: "add to battle";
  readonly IMMUNE: "immune";
  readonly PROTECT: "protect";
  readonly SET_IMMUNITY: "set_immunity";
  readonly PARALYZE: "paralyze";
  readonly RELEASE: "release";
  readonly RESCUE: "rescue";
  readonly WITHDRAW: "withdraw";
  readonly CHOOSE_OPPONENT: "choose opponent";
  readonly PRESENT: "present";
  readonly BOUNCE: "bounce";
  readonly TOPDECK: "topdeck";
  readonly UNDERDECK: "underdeck";
  readonly BANISH: "banish";
  readonly PLACE: "place";
  readonly TAKE: "take";
  readonly SHUFFLE: "shuffle";
  readonly CAPTURE: "capture";
  readonly RESERVE: "reserve";
  readonly SET_ASIDE: "set-aside";
  readonly EXCHANGE: "exchange";
  readonly DEACTIVATE: "deactivate";
  readonly BEGIN_A_NEW_PHASE: "begin a new phase";
};

export declare const MAX_INSTANT_ACTIVATIONS_PER_CARD_PER_TURN: 4;

export declare const AST_EFFECT_TYPES: {
  readonly INSTANT: "instant";
  readonly ONGOING: "ongoing";
};

export declare const AST_LIMIT_SCOPES: {
  readonly BATTLE: "battle";
  readonly TURN: "turn";
  readonly ROUND: "round";
  readonly GAME: "game";
};

export declare const AST_DIRECTIONAL_FILTER_ACTIONS: {
  readonly INCREASE: "increase";
  readonly DECREASE: "decrease";
};

export declare const AST_TARGET_PHASES: {
  readonly CURRENT: "current";
  readonly DRAW_PHASE: "draw_phase";
  readonly UPKEEP_PHASE: "upkeep_phase";
  readonly PREPARATION_PHASE: "preparation_phase";
  readonly BATTLE_PHASE: "battle_phase";
  readonly DISCARD_PHASE: "discard_phase";
};

export declare const AST_BATTLE_RESTRICTIONS: {
  readonly RESCUE_ATTEMPT: "rescue_attempt";
  readonly BATTLE_CHALLENGE: "battle_challenge";
  readonly ATTACK: "attack";
};

export declare const AST_STAT_MOD_OPERATIONS: {
  readonly ADD: "add";
  readonly MULTIPLY: "multiply";
  readonly SET: "set";
};

export declare const AST_DYNAMIC_VALUE_SOURCES: {
  readonly COUNT_CARDS: "count_cards";
  readonly COUNT_BRIGADES: "count_brigades";
  readonly STAT_VALUE: "stat_value";
  readonly CARDS_DRAWN: "cards_drawn";
  readonly LOST_SOULS_IN_PLAY: "lost_souls_in_play";
  readonly SELF_STAT: "self_stat";
  readonly TARGET_STAT: "target_stat";
  readonly CHAINED_TARGET_STATS: "chained_target_stats";
  readonly COST_TARGET_STATS: "cost_target_stats";
  readonly CARD_X_IDENTIFIER: "card_x_identifier";
  readonly PLAYER_CHOICE: "player_choice";
};

export declare const AST_SELECTION_MODES: {
  readonly AUTOMATIC_NEXT: "automatic_next";
  readonly AUTOMATIC_ALL: "automatic_all";
  readonly AUTOMATIC_LAST: "automatic_last";
  readonly AUTOMATIC_SELF: "automatic_self";
  readonly MANUAL_CONTROLLER: "manual_controller";
  readonly MANUAL_OPPONENT: "manual_opponent";
  readonly CHAINED_TARGET: "chained_target";
  readonly CONTEXT_REMAINDER: "context_remainder";
  readonly RANDOM: "random";
};

export declare const AST_SCOPES: {
  readonly BATTLE: "battle";
  readonly TERRITORY: "territory";
  readonly IN_PLAY: "in_play";
  readonly HAND: "hand";
  readonly DECK: "deck";
  readonly DISCARD_PILE: "discard_pile";
  readonly BANISH_PILE: "banish_pile";
  readonly RESERVE_PILE: "reserve_pile";
  readonly SET_ASIDE: "set_aside";
  readonly LAND_OF_BONDAGE: "land_of_bondage";
  readonly LAND_OF_REDEMPTION: "land_of_redemption";
  readonly ARTIFACT_PILE: "artifact_pile";
  readonly CONTEXT_SCOPE: "context_scope";
  readonly ANY: "any";
};

export declare const AST_ZONE_OWNERS: {
  readonly CONTROLLER: "controller";
  readonly OPPONENT: "opponent";
  readonly EITHER: "either";
  readonly BOTH: "both";
  readonly TARGET_PLAYER: "target_player";
};

export declare const AST_CARD_SIDES: {
  readonly SHARED: "shared";
  readonly TOP: "top";
  readonly BOTTOM: "bottom";
};

export declare const AST_ACTIVATION_MODES: {
  readonly IMMEDIATE: "immediate";
  readonly TRIGGERED: "triggered";
  readonly MANUALLY_TRIGGERED: "manually_triggered";
  readonly STATIC: "static";
};

export declare const AST_DEPENDENCIES: {
  readonly ALWAYS: "always";
  readonly IF_PREVIOUS_SUCCESSFUL: "if_previous_successful";
  readonly IF_YOU_DO: "if_you_do";
  readonly IF_YOU_CANNOT: "if_you_cannot";
  readonly OTHERWISE: "otherwise";
};

export declare const AST_OPTIONAL_ACTORS: {
  readonly CONTROLLER: "controller";
  readonly OPPONENT: "opponent";
  readonly BOTH: "both";
};

export declare const AST_ALIGNMENTS: {
  readonly GOOD: "good";
  readonly EVIL: "evil";
  readonly NEUTRAL: "neutral";
};

export declare const AST_MESSAGES: {
  readonly REQUEST_TARGET_SELECTION: "requestTargetSelection";
  readonly SELECT_TARGET: "selectTarget";
  readonly REQUEST_OPTIONAL_ABILITY: "requestOptionalAbility";
  readonly RESPOND_OPTIONAL_ABILITY: "respondOptionalAbility";
  readonly ACTION_TELEGRAPH: "actionTelegraph";
  readonly CLEAR_ACTION_TELEGRAPH: "clearActionTelegraph";
  readonly CANCEL_INTERACTION: "cancelInteraction";
};

export declare const AST_STAT_FILTER_STATS: {
  readonly STRENGTH: "strength";
  readonly TOUGHNESS: "toughness";
  readonly BOTH: "both";
  readonly EITHER: "either";
};

export declare const AST_STAT_FILTER_OPERATORS: {
  readonly GTE: ">=";
  readonly LTE: "<=";
  readonly EQ: "==";
  readonly GT: ">";
  readonly LT: "<";
  readonly NEQ: "!=";
};

export declare const AST_GENDERS: {
  readonly MALE: "male";
  readonly FEMALE: "female";
};

export declare const CARD_GENDERS: {
  readonly MALE: "male";
  readonly FEMALE: "female";
  readonly BOTH: "both";
  readonly GENDERLESS: "genderless";
};

export type AstAction = typeof AST_ACTIONS[keyof typeof AST_ACTIONS];
export type AstEffectType = typeof AST_EFFECT_TYPES[keyof typeof AST_EFFECT_TYPES];
export type AstLimitScope = typeof AST_LIMIT_SCOPES[keyof typeof AST_LIMIT_SCOPES];
export type AstDirectionalFilterAction = typeof AST_DIRECTIONAL_FILTER_ACTIONS[keyof typeof AST_DIRECTIONAL_FILTER_ACTIONS];
export type AstTargetPhase = typeof AST_TARGET_PHASES[keyof typeof AST_TARGET_PHASES];
export type AstBattleRestriction = typeof AST_BATTLE_RESTRICTIONS[keyof typeof AST_BATTLE_RESTRICTIONS];
export type AstStatModOperation = typeof AST_STAT_MOD_OPERATIONS[keyof typeof AST_STAT_MOD_OPERATIONS];
export type AstDynamicValueSource = typeof AST_DYNAMIC_VALUE_SOURCES[keyof typeof AST_DYNAMIC_VALUE_SOURCES];
export type AstSelectionMode = typeof AST_SELECTION_MODES[keyof typeof AST_SELECTION_MODES];
export type AstScope = typeof AST_SCOPES[keyof typeof AST_SCOPES];
export type AstZoneOwner = typeof AST_ZONE_OWNERS[keyof typeof AST_ZONE_OWNERS];
export type AstCardSide = typeof AST_CARD_SIDES[keyof typeof AST_CARD_SIDES];
export type AstActivationMode = typeof AST_ACTIVATION_MODES[keyof typeof AST_ACTIVATION_MODES];
export type AstDependency = typeof AST_DEPENDENCIES[keyof typeof AST_DEPENDENCIES];
export type AstOptionalActor = typeof AST_OPTIONAL_ACTORS[keyof typeof AST_OPTIONAL_ACTORS];
export type AstAlignment = typeof AST_ALIGNMENTS[keyof typeof AST_ALIGNMENTS];
export type AstMessage = typeof AST_MESSAGES[keyof typeof AST_MESSAGES];
export type AstStatFilterStat = typeof AST_STAT_FILTER_STATS[keyof typeof AST_STAT_FILTER_STATS];
export type AstStatFilterOperator = typeof AST_STAT_FILTER_OPERATORS[keyof typeof AST_STAT_FILTER_OPERATORS];
export type AstGender = typeof AST_GENDERS[keyof typeof AST_GENDERS];
export type CardGender = typeof CARD_GENDERS[keyof typeof CARD_GENDERS];

export interface StatFilter {
  stat: AstStatFilterStat;
  operator?: AstStatFilterOperator;
  value?: number | null;
  variable?: string | null;
}

export type StateFilter =
  | "attacking"
  | "blocking"
  | "rescuing"
  | "opposed"
  | "unblocked"
  | "blocked"
  | "in_battle"
  | "not_in_battle"
  | "banded"
  | "lone"
  | "activated"
  | "inactive"
  | "captured"
  | "face_down"
  | "face_up"
  | "set_aside"
  | "equipped"
  | "holding_weapon"
  | "occupied"
  | "unoccupied"
  | "protected"
  | "immune"
  | "converted"
  | "poisoned"
  | "diseased"
  | "revealed"
  | "about_to_be_discarded"
  | "lowest_toughness"
  | "not_owned_by_controller"
  | "successful_in_battle"
  | "side_battle_loser"
  | "treated_as_evil_character"
  | "treated_as_lost_soul"
  | "single_brigade"
  | "multi_brigade"
  | "attached_to_self"
  | "held_by_self"
  | "in_same_zone"
  | "played_this_turn"
  | "played_this_battle"
  | "drawn_this_turn"
  | "entered_battle_this_turn"
  | "first_played_this_battle"
  | "first_played_this_turn"
  | "next_played"
  | "last_played";

export type ConditionType =
  | "zone_check"
  | "count_comparison"
  | "brigade_count"
  | "hand_advantage"
  | "board_advantage"
  | "brigade_advantage"
  | "play_advantage"
  | "lost_soul_advantage"
  | "redeemed_soul_advantage"
  | "was_cost_paid"
  | "is_turn_of"
  | "calendar_month";

export type RelativeFilterAttribute =
  | "gender"
  | "brigade"
  | "alignment"
  | "strength"
  | "toughness"
  | "testament"
  | "type"
  | "controller"
  | "title"
  | "book"
  | "church"
  | "identifier";

export type RelativeFilterRelation =
  | "same"
  | "different"
  | "opposite"
  | "<"
  | "<="
  | "=="
  | "!="
  | ">"
  | ">=";

export type RelativeFilterReference =
  | "self"
  | "actor"
  | "chained_target"
  | "selected"
  | "bearer"
  | "trigger_subject"
  | { ref_step: number };

export interface RelativeFilter {
  attribute: RelativeFilterAttribute;
  relation: RelativeFilterRelation;
  reference: RelativeFilterReference;
}

export interface TargetSelectorBranch {
  selection_mode?: AstSelectionMode;
  zone_owner?: AstZoneOwner;
  scope?: AstScope | AstScope[];
  target_type?: string;
  brigades?: string[];
  alignment?: AstAlignment;
  testament?: "OT" | "NT";
  gender?: AstGender;
  is_generic?: boolean;
  is_human?: boolean;
  is_cloud?: boolean;
  is_meek?: boolean;
  is_star?: boolean;
  is_gospel?: boolean;
  is_dual_icon?: boolean;
  classes?: string[];
  references?: string[];
  identifiers?: string[];
  card_titles?: string[];
  target_card_ids?: string[];
  stat_filters?: StatFilter[];
  exclude_self?: boolean;
  exclude?: TargetSelector;
  state_filters?: StateFilter[];
  relative_filters?: RelativeFilter[];
  used_by?: "self" | "controller" | "opponent" | TargetSelector;
  targets_abilities?: boolean;
  ability_target_actions?: string[];
  exclude_ability_actions?: string[];
  ability_text_contains?: string[];
  any_of?: TargetSelectorBranch[];
  count?: number | string | {
    fixed_value?: number | string | null;
    min_value?: number | null;
    max_value?: number | string | null;
    dynamic?: Record<string, unknown> | null;
  };
  ref_step?: number;
  prompt_text?: string;
  can_cancel?: boolean;
}

export interface TargetSelector extends TargetSelectorBranch {}

export interface AbilityCondition {
  condition_type: ConditionType | "phase_check";
  selector?: TargetSelector;
  operator?: AstStatFilterOperator;
  value?: number | boolean | string;
  phase?: string;
  zone?: string | string[];
}

export interface ActionEffect {
  step?: number;
  action: string;
  effect_type?: AstEffectType;
  duration?: string;
  target?: TargetSelector;
  destination?: AstScope | string;
  destination_position?: "top" | "bottom" | "random" | "as_is";
  target_phase?: AstTargetPhase;
  battle_restriction?: AstBattleRestriction;
  creates_context_scope?: boolean;
  is_optional?: boolean;
  optional_by?: AstOptionalActor;
  dependency?: AstDependency | string;
  conditions?: AbilityCondition[];
  strength_mod?: number | { dynamic?: Record<string, unknown> };
  toughness_mod?: number | { dynamic?: Record<string, unknown> };
  protection_filter?: {
    all_cards?: boolean;
    all_abilities?: boolean;
    from_harm?: boolean;
    actions?: string[];
    except_actions?: string[];
    card_sources?: TargetSelector[];
  };
}

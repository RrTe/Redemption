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
  readonly POISON: "poison";
  readonly DISEASE: "disease";
  readonly HEAL: "heal";
  readonly FIRST_STRIKE: "first strike";
  readonly RESURRECT: "resurrect";
  readonly END_THE_BATTLE: "end the battle";
  readonly RELEASE: "release";
  readonly RESCUE: "rescue";
  readonly WITHDRAW: "withdraw";
  readonly IGNORE: "ignore";
  readonly GAIN: "gain";
  readonly PREVENT: "prevent";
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
  readonly GIVE: "give";
  readonly RESERVE: "reserve";
  readonly SET_ASIDE: "set-aside";
  readonly EXCHANGE: "exchange";
  readonly CONVERT: "convert";
  readonly ACTIVATE_ARTIFACT: "activate an artifact";
  readonly ACTIVATE_AN_ABILITY: "activate an ability";
  readonly DEACTIVATE: "deactivate";
  readonly BEGIN_A_NEW_PHASE: "begin a new phase";
  readonly RESTRICT: "restrict";
  readonly CREATE_TOKEN: "create a token";
  readonly CHANGE_HAND_SIZE: "change hand size";
  readonly SITE_ACCESS: "site access";
  readonly USE_OTHER_ENHANCEMENTS: "use other enhancements";
  readonly TAUNT: "taunt";
  readonly SIDE_BATTLE: "side battle";
  readonly COPY: "copy";
  readonly REDIRECT: "redirect";
  readonly EQUIP: "equip";
  readonly TOSS: "toss";
  readonly HOLD: "hold";
  readonly TRANSFER: "transfer";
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

export declare const AST_TRIGGER_EVENTS: {
  readonly STAR_PHASE: "star_phase";
  readonly DRAW_PHASE: "draw_phase";
  readonly UPKEEP: "upkeep";
  readonly PREPARATION_PHASE: "preparation_phase";
  readonly BATTLE_PHASE: "battle_phase";
  readonly DISCARD_PHASE: "discard_phase";
  readonly ON_TURN_START: "on_turn_start";
  readonly AFTER_DRAW_PHASE: "after_draw_phase";
  readonly AFTER_BATTLE: "after_battle";
  readonly END_OF_TURN: "end_of_turn";
  readonly ON_ATTACK: "on_attack";
  readonly ON_BLOCK: "on_block";
  readonly ON_PRESENT: "on_present";
  readonly ON_TAUNT: "on_taunt";
  readonly ON_ENTERS_BATTLE: "on_enters_battle";
  readonly ON_BAND: "on_band";
  readonly ON_PLAY: "on_play";
  readonly ON_PUT_IN_PLAY: "on_put_in_play";
  readonly ON_PUT_IN_TERRITORY: "on_put_in_territory";
  readonly ON_PLACE: "on_place";
  readonly ON_DRAW: "on_draw";
  readonly ON_DISCARD: "on_discard";
  readonly ON_BANISH: "on_banish";
  readonly ON_BOUNCE: "on_bounce";
  readonly ON_CAPTURE: "on_capture";
  readonly ON_CONVERT: "on_convert";
  readonly ON_REPENT: "on_repent";
  readonly ON_RELEASE: "on_release";
  readonly ON_WITHDRAW: "on_withdraw";
  readonly ON_RESCUE_ATTEMPT: "on_rescue_attempt";
  readonly ON_RESCUE: "on_rescue";
  readonly ON_SUCCESSFUL_RESCUE: "on_successful_rescue";
  readonly ON_FAILED_RESCUE: "on_failed_rescue";
  readonly ON_SUCCESSFUL_BLOCK: "on_successful_block";
  readonly ON_WIN_BATTLE: "on_win_battle";
  readonly ON_LOSE_BATTLE: "on_lose_battle";
  readonly ON_DEFEAT: "on_defeat";
  readonly ON_MUTUAL_DESTRUCTION: "on_mutual_destruction";
  readonly ON_END_BATTLE: "on_end_battle";
  readonly ON_SEARCH: "on_search";
  readonly ON_LOOK: "on_look";
  readonly ON_REVEAL: "on_reveal";
  readonly ON_SHUFFLE: "on_shuffle";
  readonly ON_EXCHANGE: "on_exchange";
  readonly ON_EQUIP: "on_equip";
  readonly ON_RESERVE: "on_reserve";
  readonly ON_SET_ASIDE: "on_set_aside";
  readonly ON_UNDERDECK: "on_underdeck";
  readonly ON_TOPDECK: "on_topdeck";
  readonly ON_ACTIVATE: "on_activate";
  readonly ON_ACTIVATE_ARTIFACT: "on_activate_artifact";
  readonly ON_DEACTIVATE: "on_deactivate";
  readonly ON_ATTACKED: "on_attacked";
  readonly ON_BLOCKED: "on_blocked";
  readonly ON_BANDED: "on_banded";
  readonly ON_PLAYED: "on_played";
  readonly ON_PLACED: "on_placed";
  readonly ON_DRAWN: "on_drawn";
  readonly ON_DISCARDED: "on_discarded";
  readonly ON_BANISHED: "on_banished";
  readonly ON_BOUNCED: "on_bounced";
  readonly ON_CAPTURED: "on_captured";
  readonly ON_CONVERTED: "on_converted";
  readonly ON_DEFEATED: "on_defeated";
  readonly ON_HARMED: "on_harmed";
  readonly ON_DISEASED: "on_diseased";
  readonly ON_TARGETED: "on_targeted";
  readonly ON_RESCUED: "on_rescued";
  readonly ON_REMOVED_FROM_BATTLE: "on_removed_from_battle";
  readonly ON_LEAVES_BATTLE: "on_leaves_battle";
  readonly ON_RETURNED_TO_TERRITORY: "on_returned_to_territory";
  readonly ON_LEAVES_PLAY: "on_leaves_play";
  readonly ON_ENTERS_SITE: "on_enters_site";
  readonly ON_INTERRUPTED: "on_interrupted";
  readonly ON_NEGATED: "on_negated";
  readonly ON_DEACTIVATED: "on_deactivated";
  readonly ON_UNDERDECKED: "on_underdecked";
  readonly ON_TOPDECKED: "on_topdecked";
  readonly ON_RESERVED: "on_reserved";
  readonly ON_RETURN_FROM_SET_ASIDE: "on_return_from_set_aside";
  readonly ON_ZERO_TOUGHNESS: "on_zero_toughness";
  readonly ON_DECK_EMPTY: "on_deck_empty";
  readonly WOULD_BE_DISCARDED: "would_be_discarded";
  readonly WOULD_BE_BANISHED: "would_be_banished";
  readonly WOULD_BE_BOUNCED: "would_be_bounced";
  readonly WOULD_BE_CAPTURED: "would_be_captured";
  readonly WOULD_BE_CONVERTED: "would_be_converted";
  readonly WOULD_BE_DEFEATED: "would_be_defeated";
  readonly WOULD_BE_HARMED: "would_be_harmed";
  readonly WOULD_BE_RESCUED: "would_be_rescued";
  readonly WOULD_BE_NEGATED: "would_be_negated";
  readonly WOULD_BE_INTERRUPTED: "would_be_interrupted";
  readonly WOULD_BE_UNDERDECKED: "would_be_underdecked";
  readonly WOULD_BE_TOPDECKED: "would_be_topdecked";
  readonly WOULD_BE_REMOVED_FROM_BATTLE: "would_be_removed_from_battle";
  readonly WOULD_BE_DEACTIVATED: "would_be_deactivated";
  readonly WOULD_BE_TORN: "would_be_torn";
  readonly WOULD_DRAW: "would_draw";
  readonly WOULD_SEARCH: "would_search";
  readonly WOULD_WIN_BATTLE: "would_win_battle";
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
export type AstTriggerEvent = typeof AST_TRIGGER_EVENTS[keyof typeof AST_TRIGGER_EVENTS];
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

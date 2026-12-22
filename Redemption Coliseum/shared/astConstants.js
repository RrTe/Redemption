// shared/astConstants.js

/**
 * Supported AST action types.
 */
export const AST_ACTIONS = /** @type {const} */ ({
  DRAW: "draw",
  DISCARD: "discard",
  SEARCH: "search",
  LOOK: "look",
  REVEAL: "reveal",
  NEGATE: "negate",
  INTERRUPT: "interrupt",
  PLAY: "play",
  REPEAT: "repeat",
  MODIFY_STATS: "modify_stats",
  BAND: "band",
  ADD_TO_BATTLE: "add to battle",
  IMMUNE: "immune",
  PROTECT: "protect",
  SET_IMMUNITY: "set_immunity",
  PARALYZE: "paralyze",
  POISON: "poison",
  DISEASE: "disease",
  HEAL: "heal",
  FIRST_STRIKE: "first strike",
  RESURRECT: "resurrect",
  END_THE_BATTLE: "end the battle",
  RELEASE: "release",
  RESCUE: "rescue",
  WITHDRAW: "withdraw",
  IGNORE: "ignore",
  GAIN: "gain",
  PREVENT: "prevent",
  CHOOSE_OPPONENT: "choose opponent",
  PRESENT: "present",
  BOUNCE: "bounce",
  TOPDECK: "topdeck",
  UNDERDECK: "underdeck",
  BANISH: "banish",
  PLACE: "place",
  TAKE: "take",
  SHUFFLE: "shuffle",
  CAPTURE: "capture",
  GIVE: "give",
  RESERVE: "reserve",
  SET_ASIDE: "set-aside",
  EXCHANGE: "exchange",
  CONVERT: "convert",
  ACTIVATE_ARTIFACT: "activate an artifact",
  ACTIVATE_AN_ABILITY: "activate an ability",
  DEACTIVATE: "deactivate",
  BEGIN_A_NEW_PHASE: "begin a new phase",
  RESTRICT: "restrict",
  CREATE_TOKEN: "create a token",
  CHANGE_HAND_SIZE: "change hand size",
  SITE_ACCESS: "site access",
  USE_OTHER_ENHANCEMENTS: "use other enhancements",
  TAUNT: "taunt",
  SIDE_BATTLE: "side battle",
  COPY: "copy",
  REDIRECT: "redirect",
  EQUIP: "equip",
  TOSS: "toss",
  HOLD: "hold",
  TRANSFER: "transfer",
});

/**
 * Maximum number of times instant effects on the same card can be activated per turn (REG S. 91).
 */
export const MAX_INSTANT_ACTIVATIONS_PER_CARD_PER_TURN = 4;

/**
 * AST effect types (instant vs. ongoing).
 */
export const AST_EFFECT_TYPES = /** @type {const} */ ({
  INSTANT: "instant",
  ONGOING: "ongoing",
});

/**
 * AST limit modifier scopes (limit_params.per).
 */
export const AST_LIMIT_SCOPES = /** @type {const} */ ({
  BATTLE: "battle",
  TURN: "turn",
  ROUND: "round",
  GAME: "game",
});

/**
 * Directional stat-modification predicates allowed in ability filter lists (protection_filter / ability_target_actions).
 */
export const AST_DIRECTIONAL_FILTER_ACTIONS = /** @type {const} */ ({
  INCREASE: "increase",
  DECREASE: "decrease",
});

/**
 * Target phase identifiers for phase-switching AST effects (ActionEffect.target_phase).
 */
export const AST_TARGET_PHASES = /** @type {const} */ ({
  CURRENT: "current",
  DRAW_PHASE: "draw_phase",
  UPKEEP_PHASE: "upkeep_phase",
  PREPARATION_PHASE: "preparation_phase",
  BATTLE_PHASE: "battle_phase",
  DISCARD_PHASE: "discard_phase",
});

/**
 * Battle restriction identifiers (ActionEffect.battle_restriction).
 */
export const AST_BATTLE_RESTRICTIONS = /** @type {const} */ ({
  RESCUE_ATTEMPT: "rescue_attempt",
  BATTLE_CHALLENGE: "battle_challenge",
  ATTACK: "attack",
});

/**
 * Operations for DynamicValue computations.
 */
export const AST_STAT_MOD_OPERATIONS = /** @type {const} */ ({
  ADD: "add",
  MULTIPLY: "multiply",
  SET: "set",
});

/**
 * Value sources for DynamicValue computations.
 */
export const AST_DYNAMIC_VALUE_SOURCES = /** @type {const} */ ({
  COUNT_CARDS: "count_cards",
  COUNT_BRIGADES: "count_brigades",
  STAT_VALUE: "stat_value",
  CARDS_DRAWN: "cards_drawn",
  LOST_SOULS_IN_PLAY: "lost_souls_in_play",
  SELF_STAT: "self_stat",
  TARGET_STAT: "target_stat",
  CHAINED_TARGET_STATS: "chained_target_stats",
  COST_TARGET_STATS: "cost_target_stats",
  CARD_X_IDENTIFIER: "card_x_identifier",
  PLAYER_CHOICE: "player_choice",
});

/**
 * AST targeting selection modes.
 */
export const AST_SELECTION_MODES = /** @type {const} */ ({
  AUTOMATIC_NEXT: "automatic_next",
  AUTOMATIC_ALL: "automatic_all",
  AUTOMATIC_LAST: "automatic_last",
  AUTOMATIC_SELF: "automatic_self",
  MANUAL_CONTROLLER: "manual_controller",
  MANUAL_OPPONENT: "manual_opponent",
  CHAINED_TARGET: "chained_target",
  CONTEXT_REMAINDER: "context_remainder",
  RANDOM: "random",
});

/**
 * AST targeting scopes (source / destination zone scopes).
 */
export const AST_SCOPES = /** @type {const} */ ({
  BATTLE: "battle",
  TERRITORY: "territory",
  IN_PLAY: "in_play",
  HAND: "hand",
  DECK: "deck",
  DISCARD_PILE: "discard_pile",
  BANISH_PILE: "banish_pile",
  RESERVE_PILE: "reserve_pile",
  SET_ASIDE: "set_aside",
  LAND_OF_BONDAGE: "land_of_bondage",
  LAND_OF_REDEMPTION: "land_of_redemption",
  ARTIFACT_PILE: "artifact_pile",
  CONTEXT_SCOPE: "context_scope",
  ANY: "any",
});

/**
 * AST zone ownership filters.
 */
export const AST_ZONE_OWNERS = /** @type {const} */ ({
  CONTROLLER: "controller",
  OPPONENT: "opponent",
  EITHER: "either",
  BOTH: "both",
  TARGET_PLAYER: "target_player",
});

/**
 * AST card side identifiers.
 */
export const AST_CARD_SIDES = /** @type {const} */ ({
  SHARED: "shared",
  TOP: "top",
  BOTTOM: "bottom",
});

/**
 * AST ability activation modes.
 */
export const AST_ACTIVATION_MODES = /** @type {const} */ ({
  IMMEDIATE: "immediate",
  TRIGGERED: "triggered",
  MANUALLY_TRIGGERED: "manually_triggered",
  STATIC: "static",
});

/**
 * Canonical AST trigger event identifiers (synchronized with shared/ast_constants.json).
 */
export const AST_TRIGGER_EVENTS = /** @type {const} */ ({
  STAR_PHASE: "star_phase",
  DRAW_PHASE: "draw_phase",
  UPKEEP: "upkeep",
  PREPARATION_PHASE: "preparation_phase",
  BATTLE_PHASE: "battle_phase",
  DISCARD_PHASE: "discard_phase",
  ON_TURN_START: "on_turn_start",
  AFTER_DRAW_PHASE: "after_draw_phase",
  AFTER_BATTLE: "after_battle",
  END_OF_TURN: "end_of_turn",
  ON_ATTACK: "on_attack",
  ON_BLOCK: "on_block",
  ON_PRESENT: "on_present",
  ON_TAUNT: "on_taunt",
  ON_ENTERS_BATTLE: "on_enters_battle",
  ON_BAND: "on_band",
  ON_PLAY: "on_play",
  ON_PUT_IN_PLAY: "on_put_in_play",
  ON_PUT_IN_TERRITORY: "on_put_in_territory",
  ON_PLACE: "on_place",
  ON_DRAW: "on_draw",
  ON_DISCARD: "on_discard",
  ON_BANISH: "on_banish",
  ON_BOUNCE: "on_bounce",
  ON_CAPTURE: "on_capture",
  ON_CONVERT: "on_convert",
  ON_REPENT: "on_repent",
  ON_RELEASE: "on_release",
  ON_WITHDRAW: "on_withdraw",
  ON_RESCUE_ATTEMPT: "on_rescue_attempt",
  ON_RESCUE: "on_rescue",
  ON_SUCCESSFUL_RESCUE: "on_successful_rescue",
  ON_FAILED_RESCUE: "on_failed_rescue",
  ON_SUCCESSFUL_BLOCK: "on_successful_block",
  ON_WIN_BATTLE: "on_win_battle",
  ON_LOSE_BATTLE: "on_lose_battle",
  ON_DEFEAT: "on_defeat",
  ON_MUTUAL_DESTRUCTION: "on_mutual_destruction",
  ON_END_BATTLE: "on_end_battle",
  ON_SEARCH: "on_search",
  ON_LOOK: "on_look",
  ON_REVEAL: "on_reveal",
  ON_SHUFFLE: "on_shuffle",
  ON_EXCHANGE: "on_exchange",
  ON_EQUIP: "on_equip",
  ON_RESERVE: "on_reserve",
  ON_SET_ASIDE: "on_set_aside",
  ON_UNDERDECK: "on_underdeck",
  ON_TOPDECK: "on_topdeck",
  ON_ACTIVATE: "on_activate",
  ON_ACTIVATE_ARTIFACT: "on_activate_artifact",
  ON_DEACTIVATE: "on_deactivate",
  ON_ATTACKED: "on_attacked",
  ON_BLOCKED: "on_blocked",
  ON_BANDED: "on_banded",
  ON_PLAYED: "on_played",
  ON_PLACED: "on_placed",
  ON_DRAWN: "on_drawn",
  ON_DISCARDED: "on_discarded",
  ON_BANISHED: "on_banished",
  ON_BOUNCED: "on_bounced",
  ON_CAPTURED: "on_captured",
  ON_CONVERTED: "on_converted",
  ON_DEFEATED: "on_defeated",
  ON_HARMED: "on_harmed",
  ON_DISEASED: "on_diseased",
  ON_TARGETED: "on_targeted",
  ON_RESCUED: "on_rescued",
  ON_REMOVED_FROM_BATTLE: "on_removed_from_battle",
  ON_LEAVES_BATTLE: "on_leaves_battle",
  ON_RETURNED_TO_TERRITORY: "on_returned_to_territory",
  ON_LEAVES_PLAY: "on_leaves_play",
  ON_ENTERS_SITE: "on_enters_site",
  ON_INTERRUPTED: "on_interrupted",
  ON_NEGATED: "on_negated",
  ON_DEACTIVATED: "on_deactivated",
  ON_UNDERDECKED: "on_underdecked",
  ON_TOPDECKED: "on_topdecked",
  ON_RESERVED: "on_reserved",
  ON_RETURN_FROM_SET_ASIDE: "on_return_from_set_aside",
  ON_ZERO_TOUGHNESS: "on_zero_toughness",
  ON_DECK_EMPTY: "on_deck_empty",
  WOULD_BE_DISCARDED: "would_be_discarded",
  WOULD_BE_BANISHED: "would_be_banished",
  WOULD_BE_BOUNCED: "would_be_bounced",
  WOULD_BE_CAPTURED: "would_be_captured",
  WOULD_BE_CONVERTED: "would_be_converted",
  WOULD_BE_DEFEATED: "would_be_defeated",
  WOULD_BE_HARMED: "would_be_harmed",
  WOULD_BE_RESCUED: "would_be_rescued",
  WOULD_BE_NEGATED: "would_be_negated",
  WOULD_BE_INTERRUPTED: "would_be_interrupted",
  WOULD_BE_UNDERDECKED: "would_be_underdecked",
  WOULD_BE_TOPDECKED: "would_be_topdecked",
  WOULD_BE_REMOVED_FROM_BATTLE: "would_be_removed_from_battle",
  WOULD_BE_DEACTIVATED: "would_be_deactivated",
  WOULD_BE_TORN: "would_be_torn",
  WOULD_DRAW: "would_draw",
  WOULD_SEARCH: "would_search",
  WOULD_WIN_BATTLE: "would_win_battle",
});

/**
 * AST effect step dependency modes (ast_constants.json -> dependencies).
 */
export const AST_DEPENDENCIES = /** @type {const} */ ({
  ALWAYS: "always",
  IF_PREVIOUS_SUCCESSFUL: "if_previous_successful",
  IF_YOU_DO: "if_you_do",
  IF_YOU_CANNOT: "if_you_cannot",
  OTHERWISE: "otherwise",
});

/**
 * AST optional decision actors on effect steps (ast_constants.json -> optional_actors).
 */
export const AST_OPTIONAL_ACTORS = /** @type {const} */ ({
  CONTROLLER: "controller",
  OPPONENT: "opponent",
  BOTH: "both",
});

/**
 * AST alignment identifiers.
 */
export const AST_ALIGNMENTS = /** @type {const} */ ({
  GOOD: "good",
  EVIL: "evil",
  NEUTRAL: "neutral",
});

/**
 * AST network message identifiers.
 */
export const AST_MESSAGES = /** @type {const} */ ({
  REQUEST_TARGET_SELECTION: "requestTargetSelection",
  SELECT_TARGET: "selectTarget",
  REQUEST_OPTIONAL_ABILITY: "requestOptionalAbility",
  RESPOND_OPTIONAL_ABILITY: "respondOptionalAbility",
  ACTION_TELEGRAPH: "actionTelegraph",
  CLEAR_ACTION_TELEGRAPH: "clearActionTelegraph",
  CANCEL_INTERACTION: "cancelInteraction",
});

/**
 * AST stat filter attribute identifiers.
 */
export const AST_STAT_FILTER_STATS = /** @type {const} */ ({
  STRENGTH: "strength",
  TOUGHNESS: "toughness",
  BOTH: "both",
  EITHER: "either",
});

/**
 * AST stat filter relational comparison operators.
 */
export const AST_STAT_FILTER_OPERATORS = /** @type {const} */ ({
  GTE: ">=",
  LTE: "<=",
  EQ: "==",
  GT: ">",
  LT: "<",
  NEQ: "!=",
});

/**
 * Allowed gender values on AST TargetSelector nodes (ast_constants.json).
 */
export const AST_GENDERS = /** @type {const} */ ({
  MALE: "male",
  FEMALE: "female",
});

/**
 * All valid character-side gender values per ORDIR 7.0.0 (cardHierarchy.json).
 */
export const CARD_GENDERS = /** @type {const} */ ({
  MALE: "male",
  FEMALE: "female",
  BOTH: "both",
  GENDERLESS: "genderless",
});

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    AST_ACTIONS,
    MAX_INSTANT_ACTIVATIONS_PER_CARD_PER_TURN,
    AST_EFFECT_TYPES,
    AST_LIMIT_SCOPES,
    AST_DIRECTIONAL_FILTER_ACTIONS,
    AST_TARGET_PHASES,
    AST_BATTLE_RESTRICTIONS,
    AST_STAT_MOD_OPERATIONS,
    AST_DYNAMIC_VALUE_SOURCES,
    AST_SELECTION_MODES,
    AST_SCOPES,
    AST_ZONE_OWNERS,
    AST_CARD_SIDES,
    AST_ACTIVATION_MODES,
    AST_TRIGGER_EVENTS,
    AST_DEPENDENCIES,
    AST_OPTIONAL_ACTORS,
    AST_ALIGNMENTS,
    AST_MESSAGES,
    AST_STAT_FILTER_STATS,
    AST_STAT_FILTER_OPERATORS,
    AST_GENDERS,
    CARD_GENDERS,
  };
}

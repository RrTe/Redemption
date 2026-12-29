// shared/protocolConstants.js

/**
 * Canonical Colyseus room names shared across server, client, and bot.
 */
export const ROOM_NAMES = /** @type {const} */ ({
  GAME: "game_room",
  LOBBY: "lobby",
});

/**
 * Client-to-server Colyseus message identifiers for core match lifecycle and turn flows.
 */
export const CLIENT_MESSAGES = /** @type {const} */ ({
  PLAYER_READY: "playerReady",
  PING: "ping",
  NEXT_PHASE: "nextPhase",
  SUBMIT_DRAW_SEQUENCE: "submitDrawSequence",
  PASS_INITIATIVE: "passInitiative",
  RESPOND_PHASE_TRANSITION: "respondPhaseTransition",
  RESOLVE_UNDO: "resolveUndo",
  VALIDATE_BOT_DECK: "validateBotDeck",
  REQUEST_MANUAL_ABILITIES: "requestManualAbilities",
  ACTIVATE_ABILITY: "activateAbility",
  SET_BOT_SPEED: "setBotSpeed",
  CHOOSE_FIRST_PLAYER: "chooseFirstPlayer",
});

/**
 * Server-to-client Colyseus message identifiers for prompts, lobby updates, and feedback.
 */
export const SERVER_MESSAGES = /** @type {const} */ ({
  ROOMS: "rooms",
  PHASE_TRANSITION_PROMPT: "phaseTransitionPrompt",
  PHASE_TRANSITION_WAITING: "phaseTransitionWaiting",
  PHASE_TRANSITION_RESOLVED: "phaseTransitionResolved",
  UNDO_CONFIRMATION_PROMPT: "undoConfirmationPrompt",
  GAME_ERROR: "gameError",
  GAME_LOG: "gameLog",
  GAME_TOAST: "gameToast",
  BOT_DECK_VALIDATION_RESULT: "botDeckValidationResult",
  MANUAL_ABILITIES_RESULT: "manualAbilitiesResult",
  BOT_SPEED_UPDATED: "botSpeedUpdated",
});

/**
 * Shared ability/action identifier for Special Initiative prompts and responses.
 */
export const SPECIAL_INITIATIVE_KEY = "special_initiative";

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    ROOM_NAMES,
    CLIENT_MESSAGES,
    SERVER_MESSAGES,
    SPECIAL_INITIATIVE_KEY,
  };
}

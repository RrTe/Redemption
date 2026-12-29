// shared/protocolConstants.d.ts

export declare const ROOM_NAMES: {
  readonly GAME: "game_room";
  readonly LOBBY: "lobby";
};

export declare const CLIENT_MESSAGES: {
  readonly PLAYER_READY: "playerReady";
  readonly PING: "ping";
  readonly NEXT_PHASE: "nextPhase";
  readonly SUBMIT_DRAW_SEQUENCE: "submitDrawSequence";
  readonly PASS_INITIATIVE: "passInitiative";
  readonly RESPOND_PHASE_TRANSITION: "respondPhaseTransition";
  readonly RESOLVE_UNDO: "resolveUndo";
  readonly VALIDATE_BOT_DECK: "validateBotDeck";
  readonly REQUEST_MANUAL_ABILITIES: "requestManualAbilities";
  readonly ACTIVATE_ABILITY: "activateAbility";
  readonly SET_BOT_SPEED: "setBotSpeed";
  readonly CHOOSE_FIRST_PLAYER: "chooseFirstPlayer";
};

export declare const SERVER_MESSAGES: {
  readonly ROOMS: "rooms";
  readonly PHASE_TRANSITION_PROMPT: "phaseTransitionPrompt";
  readonly PHASE_TRANSITION_WAITING: "phaseTransitionWaiting";
  readonly PHASE_TRANSITION_RESOLVED: "phaseTransitionResolved";
  readonly UNDO_CONFIRMATION_PROMPT: "undoConfirmationPrompt";
  readonly GAME_ERROR: "gameError";
  readonly GAME_LOG: "gameLog";
  readonly GAME_TOAST: "gameToast";
  readonly BOT_DECK_VALIDATION_RESULT: "botDeckValidationResult";
  readonly MANUAL_ABILITIES_RESULT: "manualAbilitiesResult";
  readonly BOT_SPEED_UPDATED: "botSpeedUpdated";
};

export declare const SPECIAL_INITIATIVE_KEY: "special_initiative";

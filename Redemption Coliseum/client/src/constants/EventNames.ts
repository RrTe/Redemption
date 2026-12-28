export const GameEvents = {
  // Network Events (Server -> Client via Coordinator)
  NET_GAME_ERROR: "net:gameError",
  NET_SEARCH_RESULT: "net:searchResult",
  NET_CARDS_DRAWN: "net:cardsDrawn",
  NET_PILE_SHUFFLED: "net:pileShuffled",
  NET_CHAT: "net:chat",
  NET_CHAT_HISTORY: "net:chatHistory",
  NET_GAME_LOG: "net:gameLog",
  NET_SAVE_GAME_DATA: "net:saveGameData",
  NET_STATE_CHANGED: "net:stateChanged",
  NET_GAME_OVER: "net:gameOver",
  NET_PLAYER_JOINED: "net:playerJoined",
  NET_PLAYER_LEFT: "net:playerLeft",
  NET_PLAYER_STATE_CHANGED: "net:playerStateChanged",
  NET_REVEALED_CARDS_ADDED: "net:revealedCardsAdded",
  NET_REVEALED_CARDS_REMOVED: "net:revealedCardsRemoved",
  NET_REVEALED_SELECTION_CHANGED: "net:revealedSelectionChanged",
  NET_STAR_CARDS_REVEALED: "net:starCardsRevealed",
  NET_OFFLINE: "net:offline",
  NET_ONLINE: "net:online",
  NET_RECONNECTING: "net:reconnecting",
  NET_DISCONNECTED: "net:disconnected",
  NET_UNDO_CONFIRMATION_PROMPT: "net:undoConfirmationPrompt",
  NET_UNDO_RESOLVED: "net:undoResolved",
  NET_TARGET_SELECTION_REQUESTED: "net:targetSelectionRequested",
  NET_OPTIONAL_ABILITY_REQUESTED: "net:optionalAbilityRequested",
  NET_ACTION_TELEGRAPH: "net:actionTelegraph",
  NET_CLEAR_ACTION_TELEGRAPH: "net:clearActionTelegraph",
  NET_CANCEL_INTERACTION: "net:cancelInteraction",
  NET_PHASE_TRANSITION_WAITING: "net:phaseTransitionWaiting",
  NET_PHASE_TRANSITION_PROMPT: "net:phaseTransitionPrompt",
  NET_PHASE_TRANSITION_RESOLVED: "net:phaseTransitionResolved",
  NET_CARD_MOVE_FAILED: "net:cardMoveFailed",

  // UI & Logic Events
  UI_REQUEST_CARD_ACTION: "request-card-action",
  UI_NEXT_PHASE_CLICKED: "nextPhaseButtonClicked",
  UI_UNDO_CLICKED: "undoButtonClicked",
  UI_CARDS_RENDERED: "cardsRendered",
  UI_TARGETING_STATE_CHANGED: "ui:targetingStateChanged",

  // Global System Events
  SYSTEM_PLAY_SOUND: "playSound",
  SYSTEM_SETTINGS_CHANGED: "settings-changed",
} as const;

export type GameEvents = (typeof GameEvents)[keyof typeof GameEvents];

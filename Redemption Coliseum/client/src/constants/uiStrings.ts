// client/src/constants/uiStrings.ts

/**
 * Centralized user-facing UI strings across Redemption Coliseum.
 * Prepares the codebase for multi-language localization (i18n).
 */
export const UI_STRINGS = Object.freeze({
  DRAW_SEQUENCE: {
    PROMPT: (isStars: boolean, hasPriority: boolean, showHelp: boolean) => {
      if (hasPriority) {
        if (showHelp) {
          return isStars
            ? "Select Star Cards to play (Click to order 1, 2...)"
            : "Select Lost Souls to activate (Click to order 1, 2...)";
        }
        return isStars
          ? "Draw Phase: Stars – Your Priority"
          : "Draw Phase: Lost Souls – Your Priority";
      }
      if (showHelp) {
        return isStars
          ? "Waiting for opponent's Star card actions..."
          : "Waiting for opponent's Lost Soul actions...";
      }
      return isStars
        ? "Draw Phase: Stars – Opponent's Priority..."
        : "Draw Phase: Lost Souls – Opponent's Priority...";
    },
    BTN_CONFIRM: (count: number) => `Confirm (${count})`,
    BTN_PASS: "Pass",
    CHRONICLE_ACTIVE: (hasPriority: boolean) =>
      hasPriority
        ? "Effect Chronicle active: Resolve abilities via the Chronicle icon."
        : "Effect Chronicle active: Waiting for opponent to resolve abilities...",
  },
  ROOM_MODE: {
    STANDARD_TITLE: "Standard Mode",
    STANDARD_TOOLTIP: "Standard Mode: Full rules and chronicle enforcement",
    ARENA_TITLE: "Arena Mode",
    ARENA_TOOLTIP: "Arena Mode: Free tabletop play (core rules only)",
    TOGGLE_LABEL: "Mode:",
  },
  SINGLE_PLAYER: {
    EXPERIMENTAL_LABEL: "Experimental:",
    EXPERIMENTAL_TOOLTIP: "Experimental AI Bot — please report unusual card interactions!",
    BTN_LABEL: "Single Player",
    STATUS_CREATING: "Starting Single Player...",
    ERROR_MESSAGE: (message: string) => `Error: ${message}`,
    ROOM_NAME: (playerName: string) => `${playerName}'s Solo Match`,
    DEFAULT_DECK_NAME: "Random Deck",
    DIFFICULTY_LABELS: Object.freeze({
      easy: "Easy",
      normal: "Normal",
      hard: "Hard",
    }),
    DIFFICULTY_TOOLTIPS: Object.freeze({
      easy: "Easy: Basic plays without battle Enhancement tactics",
      normal: "Normal: Tactical battle lookahead and Special Initiative",
      hard: "Hard: Aggressive 2-ply initiative and control tactics",
    }),
    BOT_DECK_LABELS: Object.freeze({
      bot_tournament_meta: "Bot Tournament Meta",
      bot_tactical: "Bot Tactical",
      bot_starter: "Bot Starter",
      stress_covenant_convert: "Stress: Covenant/Convert",
      stress_trigger_artifact: "Stress: Trigger/Artifact",
    }),
    BOT_DECK_CUSTOM_OPTION: "Custom Deck (.json / Code)...",
    BTN_BOT_DECK_DEFAULT: "Bot Deck: Bot Tournament Meta",
    BTN_BOT_DECK_PRESET: (name: string) => `Bot Deck: ${name}`,
    BTN_BOT_DECK_CUSTOM: (name: string, count: number) => `Bot Deck: ${name} (${count})`,
    STATUS_VALIDATING_BOT_DECK: "Checking bot deck compatibility...",
    STATUS_BOT_DECK_LOADED: (name: string) => `Bot deck ready: ${name}`,
    STATUS_BOT_DECK_RESET: "Bot deck reset to Bot Tournament Meta.",
    STATUS_BOT_DECK_PARSE_ERROR: (message: string) => `Bot deck failed: ${message}`,
    BOT_DECK_INCOMPATIBLE_TITLE: "Bot Deck Not Compatible",
    BOT_DECK_INCOMPATIBLE_INTRO: (name: string) =>
      `"${name}" cannot be used for the Computer Opponent yet due to unimplemented effects or deck rule violations:`,
    BOT_DECK_MISSING_EFFECTS_LABEL: "Unimplemented effects",
    BOT_DECK_MISSING_CONDITIONS_LABEL: "Unimplemented conditions",
    BOT_DECK_TABLETOP_ONLY_LABEL: "Manual tabletop abilities (no AST yet)",
    BOT_DECK_TYPE1_ERRORS_LABEL: "Type I deck rule violations",
    BOT_DECK_MISSING_CARDS_LABEL: "Unrecognized cards",
    BOT_DECK_DIALOG_CLOSE: "Close",
    BOT_DECK_VALIDATION_TIMEOUT: "Bot deck compatibility check timed out. Please try again.",
    BOT_DECK_NOT_CONNECTED: "Lobby is not connected yet.",
  },
  TOASTS: {
    DECK_EMPTY: "Deck is empty!",
    HAND_LIMIT: (current: number, max: number) => `Hand limit reached (${current}/${max})!`,
    ZONE_SHUFFLED: (zoneName: string) => `${zoneName} shuffled.`,
    NO_UNDO_ACTIONS: "No actions to undo in the current phase.",
    PARALYZED_BATTLE_RESTRICTED: "Paralyzed cards cannot enter the Field of Battle!",
    SET_ASIDE_BATTLE_RESTRICTED: "Cards in Set Aside cannot enter the Field of Battle!",
    NO_HERO_IN_BATTLE: "No Hero in battle to block!",
    ABILITIES_MUST_RESOLVE: "Abilities must resolve first!",
    NO_INITIATIVE: "You do not have initiative!",
    ONLY_ENHANCEMENTS_IN_SI: "Only Enhancements in Special Initiative!",
  },
  DIALOGS: {
    CONFIRM_DEFAULT_ACCEPT: "Accept",
    CONFIRM_DEFAULT_DECLINE: "Decline",
    ROOM_NO_OPEN_GAMES: "No open games.",
  },
  LOBBY: {
    BTN_PLAYER_DECK_DEFAULT: "Your Deck: Random",
    BTN_PLAYER_DECK_SELECTED: (name: string, countLabel: string) =>
      `Your Deck: ${name} ${countLabel}`,
  },
  BATTLE_HUD: {
    ROLE_RESCUER: "RESCUER",
    ROLE_BLOCKER: "BLOCKER",
    YOU_SUFFIX: "(YOU)",
    AWAITING_ATTACKER: "Battle Phase: Awaiting Attacker",
    AWAITING_BLOCKER: "Rescue Attempt (Awaiting Blocker)",
    AWAITING_BLOCKER_CHALLENGE: "Battle Challenge (Awaiting Blocker)",
    BLOCK_DECLINED: "Unblocked (No Blocker)",
    HOLDING_PRIORITY: "Holding Priority",
    BLOCKER_REMOVED: "Blocker Defeated (Rescue Successful)",
    BLOCKER_REMOVED_CHALLENGE: "Blocker Defeated (Challenge Won)",
    HERO_REMOVED: "Hero Removed (Rescue Failed)",
    HERO_REMOVED_CHALLENGE: "Hero Removed (Challenge Lost)",
    INITIATIVE_NUMBERS: (isMine: boolean) =>
      isMine
        ? "You Have Initiative (Losing by Numbers)"
        : "Opponent Initiative (Losing by Numbers)",
    INITIATIVE_STALEMATE: (isMine: boolean) =>
      isMine
        ? "You Have Initiative (Stalemate)"
        : "Opponent Initiative (Stalemate)",
    INITIATIVE_MUTUAL: (isMine: boolean) =>
      isMine
        ? "You Have Initiative (Mutual Destruction)"
        : "Opponent Initiative (Mutual Destruction)",
    SPECIAL_INITIATIVE: (isMine: boolean) =>
      isMine
        ? "⚡ SPECIAL INITIATIVE (Play Enhancement)"
        : "⚡ OPPONENT SPECIAL INITIATIVE",
    BTN_PASS: "PASS",
  },
  MANUAL_ABILITY: {
    RADIAL_TOOLTIP: "Activate Manual Ability",
    PICKER_TITLE: (cardName: string) => `Activate Ability: ${cardName}`,
    PICKER_CANCEL: "Cancel",
    NONE_AVAILABLE: "No eligible manual abilities available on this card right now.",
  },
  CONVERT: {
    RADIAL_TOOLTIP: "Convert Character",
    PICKER_TITLE: (cardName: string, targetType: string) => `Convert ${cardName} to ${targetType}`,
    BRIGADE_HINT: (alignmentLabel: string) => `Select a target ${alignmentLabel} Brigade:`,
    DEFAULT_CARD_NAME: "Card",
    GOOD_LABEL: "Good",
    EVIL_LABEL: "Evil",
    HERO_LABEL: "Hero",
    EC_LABEL: "Evil Character",
    MEEK_OPTION_LABEL: "Convert to Meek Side",
    REVERT_MEEK_LABEL: "Flip Back from Meek Side",
    PICKER_CANCEL: "Cancel",
  },
  SETTINGS: {
    MUSIC_TOOLTIP: "Music Volume (0% = Muted)",
    SFX_TOOLTIP: "Sound Effects Volume (0% = Muted)",
    ANIMATIONS_TOOLTIP: "Toggle Card Animations",
    SUPPORT_TOOLTIP: "Toggle In-Game Support Highlights & Hints",
    BACKGROUND_TOOLTIP: "Toggle Animated Background Effects",
    HAND_FAN_TOOLTIP: "Toggle Fanned Hand Card Layout",
    CLOSE_TOOLTIP: "Close Settings",
    BOT_SPEED_LABEL: "Bot Speed",
    BOT_SPEED_LEVELS: Object.freeze({
      fast: "Fast",
      normal: "Normal",
      slow: "Slow",
    }),
    BOT_SPEED_TOOLTIP: (levelLabel: string, delaySec: string) =>
      `Bot Action Speed: ${levelLabel} (${delaySec}s pause)`,
  },
});


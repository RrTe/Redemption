// client/src/constants/uiStrings.ts
import { PLAY_RULE_ERRORS } from "../../../shared/rules/MovementRules.js";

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
    STANDARD_SHORT_LABEL: "Standard",
    ARENA_SHORT_LABEL: "Arena",
    STANDARD_TITLE: "Standard Mode",
    STANDARD_TOOLTIP: "Standard Mode: Full rules and chronicle enforcement",
    ARENA_TITLE: "Arena Mode",
    ARENA_TOOLTIP: "Arena Mode: Free tabletop play (core rules only)",
    TOGGLE_LABEL: "Mode:",
  },
  SINGLE_PLAYER: {
    EXPERIMENTAL_LABEL: "Experimental:",
    EXPERIMENTAL_TOOLTIP: "Experimental AI Bot — please report unusual card interactions!",
    BTN_LABEL: "Start Game",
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
    END_TURN_HAND_LIMIT: (current: number, limit: number) =>
      `Discard down to ${limit} card(s) before ending your turn (${current}/${limit})!`,
    ZONE_SHUFFLED: (zoneName: string) => `${zoneName} shuffled.`,
    NO_UNDO_ACTIONS: "No actions to undo in the current phase.",
    PARALYZED_BATTLE_RESTRICTED: "Paralyzed cards cannot enter the Field of Battle!",
    SET_ASIDE_BATTLE_RESTRICTED: "Cards in Set Aside cannot enter the Field of Battle!",
    NO_HERO_IN_BATTLE: "No Hero in battle to block!",
    ABILITIES_MUST_RESOLVE: "Abilities must resolve first!",
    NO_INITIATIVE: "You do not have initiative!",
    ONLY_ENHANCEMENTS_IN_SI: "Only Enhancements in Special Initiative!",
    HIDDEN_PILE_RESTRICTED: "Cannot view or search hidden piles without an active card effect!",
    MANUAL_MOVE_RESTRICTED: "Cards can only be moved by a valid game action or active card effect!",
    VIEW_ONLY_NO_MOVE: "Cannot move cards while viewing a pile without an active card effect!",
    ARTIFACT_ACTIVATE_PHASE_ONLY: "Artifacts can only be toggled during your Preparation or Discard Phase!",
    DRAW_UPKEEP_RESTRICTED: PLAY_RULE_ERRORS.DRAW_UPKEEP_RESTRICTED,
    PREP_DISCARD_ONLY: PLAY_RULE_ERRORS.PREP_DISCARD_ONLY,
    ONLY_IN_BATTLE: PLAY_RULE_ERRORS.ONLY_IN_BATTLE,
    ENHANCEMENT_BATTLE_ONLY: PLAY_RULE_ERRORS.ENHANCEMENT_BATTLE_ONLY,
    BATTLE_PERMANENT_BLOCKED: PLAY_RULE_ERRORS.BATTLE_PERMANENT_BLOCKED,
    ARTIFACT_ONLY_IN_ARTIFACT_PILE: PLAY_RULE_ERRORS.ARTIFACT_ONLY_IN_ARTIFACT_PILE,
    ONLY_ARTIFACTS_IN_ARTIFACT_PILE: PLAY_RULE_ERRORS.ONLY_ARTIFACTS_IN_ARTIFACT_PILE,
    SITE_TERRITORY_ONLY: PLAY_RULE_ERRORS.SITE_TERRITORY_ONLY,
    COVENANT_CURSE_OUTSIDE_BATTLE: PLAY_RULE_ERRORS.COVENANT_CURSE_OUTSIDE_BATTLE,
    TERRITORY_ENH_REQUIRES_MATCH: PLAY_RULE_ERRORS.TERRITORY_ENH_REQUIRES_MATCH,
    TERRITORY_ENH_LIMIT: PLAY_RULE_ERRORS.TERRITORY_ENH_LIMIT,
    WEAPON_ENH_REQUIRES_WARRIOR: PLAY_RULE_ERRORS.WEAPON_ENH_REQUIRES_WARRIOR,
    WAITING_OPPONENT_SI: PLAY_RULE_ERRORS.WAITING_OPPONENT_SI,
    MANUAL_DRAW_ARENA_ONLY: PLAY_RULE_ERRORS.MANUAL_DRAW_ARENA_ONLY,
    AWAITING_FIRST_PLAYER: PLAY_RULE_ERRORS.AWAITING_FIRST_PLAYER,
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
    MULTIPLAYER_HEADER: "Multiplayer",
    SINGLE_PLAYER_HEADER: "Single Player",
    OPEN_GAMES_HEADER: "Open Games",
    FIRST_PLAYER_METHOD_BADGE: (methodLabel: string) => `First Player: ${methodLabel}`,
    ROOM_FIRST_PLAYER_TOOLTIP: (methodLabel: string) => `Starting Player: ${methodLabel}`,
    ROTATE_LANDSCAPE_HINT: "Rotate device to landscape for best experience",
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
    FIRST_PLAYER_METHODS: Object.freeze({
      dice: "Dice Roll",
      coin: "Coin Flip",
      rps: "Rock-Paper-Scissors",
      rarity_draw: "Rarity Draw",
      auto: "Automatic",
    }),
    FIRST_PLAYER_SHORT_LABELS: Object.freeze({
      dice: "Dice",
      coin: "Coin",
      rps: "RPS",
      rarity_draw: "Rarity",
      auto: "Auto",
    }),
    FIRST_PLAYER_METHOD_TOOLTIP: (methodLabel: string) =>
      `Starting Player Draw Method: ${methodLabel}`,
    SKIP_FIRST_PLAYER_ANIM_TOOLTIP: "Skip Starting Player Draw Animation",
  },
  MATCH_HUD: Object.freeze({
    SOULS_SCORE: (mine: number, opponent: number) => `Souls: ${mine} : ${opponent}`,
    SOULS_TOOLTIP: "Redeemed Souls (You : Opponent)",
    TIMER_TOOLTIP: "Elapsed Match Time",
    FIRST_PLAYER_BADGE: "1st",
    FIRST_PLAYER_TOOLTIP: "Starting Player",
  }),
  FIRST_PLAYER: Object.freeze({
    TITLE_BY_METHOD: Object.freeze({
      dice: "Starting Player — Dice Roll",
      coin: "Starting Player — Coin Flip",
      rps: "Starting Player — Rock-Paper-Scissors",
      rarity_draw: "Starting Player — Rarity Draw",
    }),
    YOU_LABEL: "You",
    OPPONENT_DEFAULT: "Opponent",
    VS_LABEL: "VS",
    ROLLING_HINT: "Inspect your starting hand below • Click or tap here to skip animation",
    HUMAN_WON_PROMPT: "You won the draw! Inspect your hand and choose turn order:",
    OPPONENT_WON_WAITING: (name: string) =>
      `${name} won the draw and is choosing turn order...`,
    BOT_WON_PROMPT: (name: string, goesFirst: boolean) =>
      goesFirst
        ? `${name} won the draw and chooses to Go First.`
        : `${name} won the draw and chooses to Go Second.`,
    HAND_INSPECT_HINT: "Hover (PC) or long-press (Mobile) your hand cards below to inspect",
    RARITY_PICK_YOUR_CARD: "Choose 1 of the 4 face-down cards:",
    RARITY_WAIT_OPPONENT_CARD: (name: string) =>
      `Waiting for ${name} to choose one of the remaining cards...`,
    RARITY_CARD_SLOT: (num: number) => `Card ${num}`,
    COIN_PICK_PROMPT: "Choose your side of the coin:",
    COIN_PLAYER_CALL: (playerLabel: string, faceLabel: string) =>
      `${playerLabel}: ${faceLabel}`,
    RPS_PICK_PROMPT: "Choose your symbol (revealed simultaneously):",
    RPS_LOCKED_WAITING: (name: string) =>
      `Choice locked! Waiting for ${name}...`,
    RPS_OPPONENT_READY: (name: string) =>
      `${name} is ready — choose your symbol!`,
    RPS_TIE_PROMPT: "Tie! Choose again",
    RPS_TIE_DETAIL: (symbolLabel: string) =>
      `Both chose ${symbolLabel} — Tie! Choose again:`,
    DICE_ROLLED_VALUE: (val: number) => `Rolled ${val}`,
    BTN_GO_FIRST: "Go First",
    BTN_GO_SECOND: "Go Second",
    BTN_CONTINUE: "Continue",
    COIN_HEADS: "Heads",
    COIN_TAILS: "Tails",
    COIN_ASSIGNED: (faceLabel: string) => `Call: ${faceLabel}`,
    RPS_LABELS: Object.freeze({
      rock: "Rock",
      paper: "Paper",
      scissors: "Scissors",
    }),
    RARITY_BADGES: Object.freeze({
      common: "COMMON",
      uncommon: "UNCOMMON",
      rare: "RARE",
      ultra_rare: "ULTRA RARE",
    }),
    MINI_PILE_HINT: "4-Card Pile: 1 Common • 1 Uncommon • 1 Rare • 1 Ultra Rare",
  }),
  GAME_OVER: Object.freeze({
    TITLE_VICTORY: "Victory!",
    TITLE_DEFEAT: "Defeat",
    TITLE_DRAW: "Draw",
    BTN_BACK_TO_LOBBY: "Back to Lobby",
    PANEL_HEADER: "Match Summary",
    OUTCOME_FULL_VICTORY: "Full Victory",
    OUTCOME_PARTIAL_VICTORY: "Partial Victory",
    OUTCOME_FULL_DEFEAT: "Full Defeat",
    OUTCOME_PARTIAL_DEFEAT: "Partial Defeat",
    OUTCOME_DRAW: "Draw",
    FINAL_SCORE: (mine: number, opponent: number) => `Final Score: ${mine} – ${opponent}`,
    SOULS_SUBTITLE: "Redeemed Souls",
    DURATION_LABEL: "Match Time",
    TURNS_LABEL: "Turns Played",
    STARTING_PLAYER_LABEL: "Starting Player",
    STARTING_PLAYER_FALLBACK: "—",
    STARTING_PLAYER_VALUE: (name: string) => `${name} (1st)`,
    DECK_UPDATED_HEADER: "Deck Stats Updated ✓",
    DECK_RECORD_FORMAT: (
      winsFull: number,
      winsPartial: number,
      lossesFull: number,
      lossesPartial: number,
      ties: number,
    ) => `W: ${winsFull}/${winsPartial}  •  L: ${lossesFull}/${lossesPartial}  •  T: ${ties}`,
    DECK_CARDS_FORMAT: (main: number, reserve: number) => `M: ${main}  R: ${reserve}`,
    STAT_DELTA_BADGE: "+1",
  }),
  CARD_STATUS: {
    NEGATED: "Negated",
    CONVERTED: (targetLabel: string) =>
      targetLabel ? `Converted: ${targetLabel}` : "Converted",
    PARALYZED: (count: number) => `Paralyzed (${count})`,
    SET_ASIDE: (count: number) => `Set Aside (${count})`,
    POISONED: (count: number) => (count > 1 ? `Poisoned (${count})` : "Poisoned"),
    DISEASED: "Diseased",
    MEEK: "Meek",
    PROTECTED: "Protected",
    NEG_BADGE: "NEG",
    POISON_BADGE: (count: number) => (count > 1 ? `${count}` : ""),
    TITLE_WITH_STATUS: (name: string, statuses: string[]) =>
      statuses.length > 0 ? `${name} (${statuses.join(", ")})` : name,
    HOVER_PREFIX: (statuses: string[]) => statuses.join(" • "),
  },
  POISON: {
    RADIAL_TOOLTIP: "Poison Counter",
    DIALOG_TITLE: "Poison Value",
  },
  VIEW_BOARD: {
    BTN_SHOW_BOARD: "👁 View Board",
    BTN_RETURN_DIALOG: "👁 Return to Dialog",
    TOOLTIP_SHOW_BOARD: "Temporarily hide this dialog to inspect the board and hand",
    TOOLTIP_RETURN_DIALOG: "Return to the open dialog (selections preserved)",
  },
  SOURCE_CARD_PREVIEW: {
    LABEL: "Source Card",
    TOOLTIP: "Hover or tap to inspect the triggering card",
  },
  CHRONICLE: {
    TITLE: "Phase Inspector",
    BTN_LIVE: "Live",
    BTN_PREV_TOOLTIP: "Previous phase",
    BTN_NEXT_TOOLTIP: "Next phase",
    BTN_LIVE_TOOLTIP: "Return to current live phase",
    SORT_NEWEST: "Newest First",
    SORT_OLDEST: "Oldest First",
    SORT_TOOLTIP: "Toggle chronological entry order",
    TURN_LABEL: (turnNum: number, turnOwner: string, phaseName: string, phaseOwner?: string) => {
      const ownerPart = turnOwner ? ` • ${turnOwner}` : "";
      const phaseOwnerPart =
        phaseOwner && phaseOwner !== turnOwner ? ` (${phaseOwner})` : "";
      return `Turn ${turnNum}${ownerPart} • ${phaseName}${phaseOwnerPart}`;
    },
    EMPTY_SUPPORT: "No effects pending or resolved in this phase.",
    EMPTY_TOURNAMENT: "No resolved effects in this phase.",
    FOOTER_LIVE: "Chronicle Phase-Log (archived on next phase)",
    FOOTER_ARCHIVE: "Viewing archived phase snapshot",
  },
  TARGETING: {
    SUB_HINT_SINGLE: "Click a highlighted target",
    SUB_HINT_MULTI: (min: number, max: number) =>
      min === max ? `Click ${max} highlighted targets` : `Select ${min}–${max} highlighted targets`,
    BTN_PASS_ALL: "Pass All",
    SUB_OPTIONAL_COUNT: (remaining: number) =>
      remaining > 1 ? `${remaining} triggers remaining in this chain` : "Optional effect",
  },
  PHASE_TOOLTIPS: Object.freeze({
    ACTIVE_SUFFIX: " (Active Phase)",
    LABELS: Object.freeze({
      draw: "Draw Phase",
      upkeep: "Upkeep Phase",
      prep: "Preparation Phase",
      battle: "Battle Phase",
      discard: "Discard Phase",
    }),
    DESCRIPTIONS: Object.freeze({
      draw: "Draw 3 cards and resolve Star cards and Lost Souls.",
      upkeep: "Trigger start-of-turn abilities and tick down counters.",
      prep: "Play characters, Sites, Fortresses, and activate Artifacts.",
      battle: "Initiate a rescue attempt or battle challenge.",
      discard: "Play territory cards, manage Artifacts, and discard to hand limit.",
    }),
    FORMAT: (name: string, description: string, isCurrent: boolean) =>
      `${name}${isCurrent ? " (Active Phase)" : ""}\n${description}`,
  }),
});


import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PHASES, DRAW_STEPS } from "../../shared/phases.js";
import {
  AST_ACTIONS,
  AST_MESSAGES,
  AST_SCOPES,
  AST_ZONE_OWNERS,
} from "../../shared/astConstants.js";
import {
  BATTLE_RESCUE_SELECTION_ID,
  BATTLE_RESOLUTION_OUTCOME,
} from "../../shared/battleConstants.js";
import { ActionType } from "../../shared/actions.js";
import {
  CHRONICLE_MESSAGES,
  CHRONICLE_ACTIONS,
} from "../../shared/effectChronicleConstants.js";
import { NETWORK_CONFIG } from "../../shared/networkConfig.js";
import {
  ROOM_NAMES,
  CLIENT_MESSAGES,
  SERVER_MESSAGES,
  SPECIAL_INITIATIVE_KEY,
} from "../../shared/protocolConstants.js";
import {
  BOT_DIFFICULTIES,
  DEFAULT_BOT_DIFFICULTY,
  BOT_DECK_FILES,
  BOT_SERVER_CONFIG,
} from "../../shared/botConstants.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BOT_ROOT_DIR = path.resolve(__dirname, "..");
const DECKS_DIR = path.resolve(__dirname, "../decks");
const DEFAULT_DECK_PATH = path.resolve(DECKS_DIR, "bot_starter.json");
export const DEFAULT_CARDS_LOGIC_PATH = path.resolve(__dirname, "../../shared/cards_logic.json");

/**
 * Resolves either a whitelisted built-in deck ID (e.g. `bot_tournament_meta`) or a
 * relative/absolute file path (e.g. `decks\\bot_tournament_meta.json`) to an absolute JSON path.
 *
 * @param {string} rawValue Deck ID or file path argument.
 * @returns {string} Resolved file path.
 */
export function resolveDeckPath(rawValue) {
  const trimmed = String(rawValue ?? "").trim();
  if (!trimmed) return DEFAULT_DECK_PATH;
  if (BOT_DECK_FILES[trimmed]) {
    return path.join(DECKS_DIR, BOT_DECK_FILES[trimmed]);
  }
  const candidates = [
    path.resolve(trimmed),
    path.resolve(BOT_ROOT_DIR, trimmed),
    path.join(DECKS_DIR, trimmed),
    path.join(DECKS_DIR, `${trimmed}.json`),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.resolve(trimmed);
}

export {
  ROOM_NAMES,
  CLIENT_MESSAGES,
  SERVER_MESSAGES,
  SPECIAL_INITIATIVE_KEY,
  BOT_DIFFICULTIES,
  DEFAULT_BOT_DIFFICULTY,
  AST_ACTIONS,
  AST_SCOPES,
  AST_ZONE_OWNERS,
  BATTLE_RESCUE_SELECTION_ID,
  BATTLE_RESOLUTION_OUTCOME,
  ActionType,
};

export const ROOM_MODES = Object.freeze({
  AUTO: "auto",
  JOIN: "join",
  CREATE: "create",
});

export const LOG_LEVELS = Object.freeze({
  DEBUG: "debug",
  INFO: "info",
  WARN: "warn",
  ERROR: "error",
  SILENT: "silent",
});

export const TOAST_TYPES = Object.freeze({
  WARNING: "warning",
  INFO: "info",
  ERROR: "error",
});

export const TERRITORY_LAYOUT = Object.freeze({
  START_X: 260,
  STEP_X: 90,
  COLUMNS: 8,
  HERO_ROW_Y: 520,
  SUPPORT_ROW_Y: 600,
  EC_ROW_Y: 680,
  ROW_OVERFLOW_OFFSET_Y: 36,
});

export const POLICY_WEIGHTS = Object.freeze({
  PREP_CHARACTER_BASE: 1000,
  PREP_SUPPORT_BASE: 100,
  PREP_USEFUL_SUPPORT_BASE: 1500,
  PREP_ARTIFACT_BASE: 1400,
  PREP_DOMINANT_BASE: 3000,
  PREP_DOMINANT_MATCHPOINT_BONUS: 1000,
  PREP_BRIGADE_SYNERGY: 100,
  ARTIFACT_REPLACE_MARGIN: 20,
  SUPPORT_UTILITY_DRAW_SEARCH: 40,
  SUPPORT_UTILITY_PROTECT: 35,
  SUPPORT_UTILITY_BUFF: 30,
  SUPPORT_UTILITY_RESCUE: 50,
  SUPPORT_UTILITY_CONTROL: 25,
  IMPORTANT_EC_STAT_THRESHOLD: 10,
  RESCUE_BRIGADE_BONUS: 4,
  DISCARD_SUPPORT_BASE: 10,
  DISCARD_ENHANCEMENT_BASE: 20,
  DISCARD_ENHANCEMENT_SYNERGY_BONUS: 15,
  DISCARD_CHARACTER_BASE: 40,
  DISCARD_CHARACTER_STAT_MULT: 2,
  DISCARD_CHARACTER_SYNERGY_BONUS: 5,
  DISCARD_DOMINANT_BASE: 200,
  DUAL_ALIGN_BATTLE_TARGET_BONUS: 200,
  DUAL_ALIGN_BATTLE_ENHANCEMENT_BONUS: 40,
});

export const EFFECT_POLARITY = Object.freeze({
  DESTRUCTIVE: "destructive",
  SUPPORT: "support",
  NEUTRAL: "neutral",
});

export const DESTRUCTIVE_AST_ACTIONS = new Set([
  AST_ACTIONS.DISCARD, AST_ACTIONS.BANISH, AST_ACTIONS.CAPTURE,
  AST_ACTIONS.WITHDRAW, AST_ACTIONS.BOUNCE, AST_ACTIONS.TOPDECK,
  AST_ACTIONS.UNDERDECK, AST_ACTIONS.SET_ASIDE, AST_ACTIONS.RESERVE,
  AST_ACTIONS.PARALYZE, AST_ACTIONS.DEACTIVATE, AST_ACTIONS.NEGATE,
  AST_ACTIONS.INTERRUPT,
]);

export const SUPPORT_AST_ACTIONS = new Set([
  AST_ACTIONS.BAND, AST_ACTIONS.ADD_TO_BATTLE, AST_ACTIONS.PROTECT,
  AST_ACTIONS.IMMUNE, AST_ACTIONS.SET_IMMUNITY, AST_ACTIONS.TAKE,
  AST_ACTIONS.DRAW, AST_ACTIONS.PLAY, AST_ACTIONS.RELEASE,
  AST_ACTIONS.RESCUE, AST_ACTIONS.SEARCH,
]);

export const STRONG_BATTLE_EFFECT_ACTIONS = new Set([
  AST_ACTIONS.DISCARD, AST_ACTIONS.BANISH, AST_ACTIONS.CAPTURE,
  AST_ACTIONS.WITHDRAW, AST_ACTIONS.BOUNCE, AST_ACTIONS.BAND,
  AST_ACTIONS.ADD_TO_BATTLE, AST_ACTIONS.PROTECT, AST_ACTIONS.IMMUNE,
  AST_ACTIONS.SET_IMMUNITY, AST_ACTIONS.DRAW, AST_ACTIONS.RESCUE,
  AST_ACTIONS.NEGATE, AST_ACTIONS.INTERRUPT, AST_ACTIONS.PLAY,
  AST_ACTIONS.SEARCH,
]);

export const EXTRA_VALUE_AST_ACTIONS = new Set([
  AST_ACTIONS.DRAW, AST_ACTIONS.RESCUE, AST_ACTIONS.TAKE,
  AST_ACTIONS.SEARCH, AST_ACTIONS.PLAY,
]);

export const INFO_AST_ACTIONS = new Set([
  AST_ACTIONS.LOOK, AST_ACTIONS.REVEAL,
]);

export const PROTECTIVE_AST_ACTIONS = new Set([
  AST_ACTIONS.PROTECT, AST_ACTIONS.IMMUNE, AST_ACTIONS.SET_IMMUNITY,
]);

export const SPECIAL_INITIATIVE_CONTROL_ACTIONS = new Set([
  AST_ACTIONS.INTERRUPT, AST_ACTIONS.NEGATE,
]);

export const REINFORCEMENT_AST_ACTIONS = new Set([
  AST_ACTIONS.BAND, AST_ACTIONS.ADD_TO_BATTLE,
]);

export const REMOVAL_AST_ACTIONS = new Set([
  AST_ACTIONS.DISCARD, AST_ACTIONS.BANISH, AST_ACTIONS.CAPTURE,
  AST_ACTIONS.WITHDRAW, AST_ACTIONS.BOUNCE, AST_ACTIONS.TOPDECK,
  AST_ACTIONS.UNDERDECK, AST_ACTIONS.SET_ASIDE, AST_ACTIONS.RESERVE,
]);

export const AST_PROTECTION_MODIFIERS = Object.freeze({
  CANNOT_BE_INTERRUPTED: "cannot_be_interrupted",
  CANNOT_BE_NEGATED: "cannot_be_negated",
});

export const AST_MODIFIER_SCOPES = Object.freeze({
  THIS_ABILITY: "this_ability",
  THIS_SIDE: "this_side",
  THIS_CARD: "this_card",
  ALL_ABILITIES: "all_abilities",
});

export const BATTLE_TACTICS_WEIGHTS = Object.freeze({
  OUTCOME_RANK_WIN: 4,
  ATTACKER_OUTCOME_RANKS: Object.freeze({
    [BATTLE_RESOLUTION_OUTCOME.HERO_WINS]: 4,
    [BATTLE_RESOLUTION_OUTCOME.MUTUAL_DESTRUCTION]: 3,
    [BATTLE_RESOLUTION_OUTCOME.STALEMATE]: 2,
    [BATTLE_RESOLUTION_OUTCOME.MUTUAL_REMOVAL]: 2,
    [BATTLE_RESOLUTION_OUTCOME.EVIL_WINS]: 1,
    [BATTLE_RESOLUTION_OUTCOME.NO_BATTLE]: 0,
  }),
  DEFENDER_OUTCOME_RANKS: Object.freeze({
    [BATTLE_RESOLUTION_OUTCOME.EVIL_WINS]: 4,
    [BATTLE_RESOLUTION_OUTCOME.STALEMATE]: 3,
    [BATTLE_RESOLUTION_OUTCOME.MUTUAL_REMOVAL]: 2.5,
    [BATTLE_RESOLUTION_OUTCOME.MUTUAL_DESTRUCTION]: 2,
    [BATTLE_RESOLUTION_OUTCOME.HERO_WINS]: 1,
    [BATTLE_RESOLUTION_OUTCOME.NO_BATTLE]: 0,
  }),
  OUTCOME_IMPROVEMENT_MULT: 100,
  REMOVAL_EFFECT_BONUS: 60,
  DEFENSIVE_EFFECT_BONUS: 50,
  CONTROL_NEGATE_BONUS: 65,
  CONTROL_INTERRUPT_BONUS: 55,
  REINFORCEMENT_EFFECT_BONUS: 55,
  VALUE_EFFECT_BONUS: 35,
  INFO_EFFECT_BONUS: 20,
  RESCUE_EFFECT_BONUS: 80,
  STAT_DELTA_WEIGHT: 3,
  MIN_WINNING_EXTRA_VALUE: 35,
  SI_NEGATE_SCORE: 110,
  SI_INTERRUPT_SCORE: 100,
  SI_PAIRED_EFFECT_BONUS: 20,
  SI_MIN_PLAY_SCORE: 50,
  BLOCK_OUTCOME_MULT: 1000,
  BLOCK_BRIGADE_BONUS: 4,
  RESCUE_BRIGADE_BONUS: 4,
  RESCUE_OUTCOME_BONUS: 12,
  RESCUE_HAS_ENHANCEMENT_BONUS: 18,
  RESCUE_STRONG_ABILITY_BONUS: 16,
  RESCUE_VALUE_ABILITY_BONUS: 10,
  DOMINANT_DEFENSE_SCORE: 320,
  DOMINANT_RESCUE_SCORE: 400,
  DOMINANT_MATCHPOINT_BONUS: 200,
  HARD_TWO_PLY_INITIATIVE_BONUS: 48,
  HARD_TWO_PLY_STRONG_EFFECT_MIN: 50,
  HARD_TWO_PLY_EFFECT_CAP: 60,
  HARD_TWO_PLY_EFFECT_SCALE: 0.25,
  HARD_TWO_PLY_BLOCK_INITIATIVE_BONUS: 150,
  HARD_TWO_PLY_BLOCK_OUTCOME_DISCOUNT: 0.85,
  HARD_TWO_PLY_BLOCK_STRONG_EFFECT_RANK: 3.5,
  CONSERVATION_SI_COUNTER_COST: 40,
  CONSERVATION_EFFECT_COST_MULT: 1.0,
  CONSERVATION_EXTRA_VALUE_COST_MULT: 0.5,
  CONSERVATION_STAT_COST_WEIGHT: 1.0,
});

export const DIFFICULTY_PROFILE_CONFIGS = Object.freeze({
  [BOT_DIFFICULTIES.EASY]: Object.freeze({
    enableEnhancementTactics: false,
    enableSpecialInitiative: false,
    enableDrawSequencing: false,
    enableTwoPlyRescueCheck: false,
    enableTwoPlyBlockCheck: false,
    enableEnhancementConservation: false,
    decisionNoiseAmplitude: 6,
    targetNoiseAmplitude: 18,
    optionalAcceptThreshold: 45,
    outcomeWeightMultiplier: 0.7,
    controlWeightMultiplier: 0.7,
    removalWeightMultiplier: 0.7,
    rescueWeightMultiplier: 0.7,
    lastCombatantMultiplier: 0.6,
  }),
  [BOT_DIFFICULTIES.NORMAL]: Object.freeze({
    enableEnhancementTactics: true,
    enableSpecialInitiative: true,
    enableDrawSequencing: true,
    enableTwoPlyRescueCheck: false,
    enableTwoPlyBlockCheck: false,
    enableEnhancementConservation: false,
    decisionNoiseAmplitude: 0,
    targetNoiseAmplitude: 0,
    optionalAcceptThreshold: 0,
    outcomeWeightMultiplier: 1.0,
    controlWeightMultiplier: 1.0,
    removalWeightMultiplier: 1.0,
    rescueWeightMultiplier: 1.0,
    lastCombatantMultiplier: 1.0,
  }),
  [BOT_DIFFICULTIES.HARD]: Object.freeze({
    enableEnhancementTactics: true,
    enableSpecialInitiative: true,
    enableDrawSequencing: true,
    enableTwoPlyRescueCheck: true,
    enableTwoPlyBlockCheck: true,
    enableEnhancementConservation: true,
    decisionNoiseAmplitude: 0,
    targetNoiseAmplitude: 0,
    optionalAcceptThreshold: 0,
    outcomeWeightMultiplier: 1.25,
    controlWeightMultiplier: 1.3,
    removalWeightMultiplier: 1.25,
    rescueWeightMultiplier: 1.25,
    lastCombatantMultiplier: 1.4,
  }),
});

export const DRAW_SEQUENCE_WEIGHTS = Object.freeze({
  RESOURCE_PRIORITY: 100,
  BOARD_PRIORITY: 50,
  MANDATORY_BONUS: 20,
});

export const AST_SCORER_WEIGHTS = Object.freeze({
  OPT_RESCUE: 90,
  OPT_REMOVAL: 60,
  OPT_NEGATE: 65,
  OPT_INTERRUPT: 55,
  OPT_BAND: 55,
  OPT_DRAW: 50,
  OPT_PROTECT: 45,
  OPT_BUFF_BASE: 25,
  OPT_DEBUFF_BASE: 30,
  OPT_PLAY: 45,
  OPT_UTILITY: 35,
  OPT_INFO: 20,
  OPT_EXCHANGE: 20,
  OPT_SHUFFLE: 5,
  OPT_STAT_MULT: 4,
  OPT_COST_PENALTY: 35,
  OPT_SELF_HARM: 60,
  OPT_LOSING_BATTLE_BONUS: 20,
  OPT_PILE_NONEMPTY_BONUS: 10,
  ZONE_BATTLEFIELD: 100,
  ZONE_TERRITORY: 60,
  ZONE_HAND: 30,
  ZONE_LOB: 25,
  ZONE_OTHER: 20,
  ZONE_PILE: 15,
  STAT_MULT: 4,
  CHARACTER_BONUS: 20,
  DOMINANT_BONUS: 35,
  LAST_COMBATANT_BONUS: 50,
  ABILITY_BONUS: 8,
  BAND_OUTCOME_MULT: 120,
  BAND_SYNERGY_BONUS: 6,
  RESCUE_SPECIAL_SOUL_SCORE: 50,
  RESCUE_VANILLA_SOUL_SCORE: 20,
  SURRENDER_VANILLA_SOUL_SCORE: 50,
  SURRENDER_SPECIAL_SOUL_SCORE: 10,
  PILE_OPPONENT_BONUS: 40,
  PILE_SELF_BONUS: 40,
  PILE_NONEMPTY_BONUS: 20,
  PILE_SIZE_WEIGHT: 1,
  SI_TRIGGER_TARGET_BONUS: 500,
  ACTIVE_CHRONICLE_THREAT_BONUS: 250,
  RESERVE_NEEDED_BLOCKER_BONUS: 65,
  RESERVE_NEEDED_ATTACKER_BONUS: 65,
  RESERVE_BATTLE_BRIGADE_ENH_BONUS: 60,
  RESERVE_BOARD_BRIGADE_ENH_BONUS: 35,
  RESERVE_OPT_SYNERGY_BONUS: 25,
});

export const BOT_MESSAGES = Object.freeze({
  ...CLIENT_MESSAGES,
  ...SERVER_MESSAGES,
  MOVE_CARD: "moveCard",
  CARD_MOVE_FAILED: "cardMoveFailed",
  AST_MESSAGES,
  CHRONICLE_MESSAGES,
  CHRONICLE_ACTIONS,
  PHASES,
  DRAW_STEPS,
  NETWORK_CONFIG,
});

export const DEFAULT_CONFIG = Object.freeze({
  serverUrl: `ws://localhost:${NETWORK_CONFIG.DEFAULT_SERVER_PORT}`,
  roomMode: ROOM_MODES.AUTO,
  roomId: "",
  playerName: "Redemption Bot",
  roomName: "",
  deckPath: DEFAULT_DECK_PATH,
  difficulty: DEFAULT_BOT_DIFFICULTY,
  botToken: "",
  reactionDelayMs: 400,
  phaseRetryDelayMs: 1500,
  lobbyDiscoveryTimeoutMs: 4000,
  heartbeatIntervalMs: NETWORK_CONFIG.HEARTBEAT_INTERVAL_MS,
  logLevel: LOG_LEVELS.INFO,
  humanOpponent: false,
  exitOnGameOver: false,
  help: false,
});

const VALID_MODES = new Set(Object.values(ROOM_MODES));
const VALID_LOG_LEVELS = new Set(Object.values(LOG_LEVELS));
const VALID_DIFFICULTIES = new Set(Object.values(BOT_DIFFICULTIES));
const TRUE_BOOL_TOKENS = new Set(["1", "true", "yes", "on"]);
const FALSE_BOOL_TOKENS = new Set(["0", "false", "no", "off", ""]);

/**
 * Parses a boolean value from CLI or environment input.
 *
 * @param {string} rawValue Raw string input.
 * @param {string} optionName Human-readable option name for error reporting.
 * @returns {boolean} Parsed boolean value.
 */
export function parseBooleanEnv(rawValue, optionName) {
  const normalized = String(rawValue ?? "").trim().toLowerCase();
  if (TRUE_BOOL_TOKENS.has(normalized)) return true;
  if (FALSE_BOOL_TOKENS.has(normalized)) return false;
  throw new Error(
    `Invalid boolean value '${rawValue}' for ${optionName}: expected true/false or 1/0.`,
  );
}

function parseNonNegativeInt(rawValue, optionName) {
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) {
    throw new Error(`Invalid value '${rawValue}' for ${optionName}: expected a non-negative integer.`);
  }
  return parsed;
}

function readFlagValue(argv, index, flag) {
  const current = argv[index];
  const eqIndex = current.indexOf("=");
  if (eqIndex !== -1) {
    return { value: current.slice(eqIndex + 1), nextIndex: index };
  }
  if (index + 1 >= argv.length) {
    throw new Error(`Missing value for CLI flag '${flag}'.`);
  }
  return { value: argv[index + 1], nextIndex: index + 1 };
}

const VALUE_FLAG_HANDLERS = {
  "--url": (cfg, val) => { cfg.serverUrl = val; },
  "--mode": (cfg, val) => { cfg.roomMode = val; },
  "--room-id": (cfg, val) => { cfg.roomId = val; },
  "--deck": (cfg, val) => {
    cfg.deckPath = resolveDeckPath(val);
  },
  "--difficulty": (cfg, val) => { cfg.difficulty = String(val || "").trim().toLowerCase(); },
  "--name": (cfg, val) => { cfg.playerName = val; },
  "--room-name": (cfg, val) => { cfg.roomName = val; },
  "--delay": (cfg, val) => { cfg.reactionDelayMs = parseNonNegativeInt(val, "--delay"); },
  "--phase-retry-delay": (cfg, val) => { cfg.phaseRetryDelayMs = parseNonNegativeInt(val, "--phase-retry-delay"); },
  "--log-level": (cfg, val) => { cfg.logLevel = val; },
};

/**
 * Parses bot configuration from environment variables and CLI arguments.
 *
 * @param {string[]} [argv=process.argv.slice(2)] CLI arguments.
 * @param {Record<string, string | undefined>} [env=process.env] Environment variables.
 * @returns {object} Resolved bot configuration object.
 */
export function parseCliConfig(argv = process.argv.slice(2), env = process.env) {
  const config = {
    ...DEFAULT_CONFIG,
    serverUrl: env.BOT_SERVER_URL || DEFAULT_CONFIG.serverUrl,
    roomMode: env.BOT_ROOM_MODE || DEFAULT_CONFIG.roomMode,
    roomId: env.BOT_ROOM_ID || DEFAULT_CONFIG.roomId,
    deckPath: env.BOT_DECK_PATH
      ? resolveDeckPath(env.BOT_DECK_PATH)
      : DEFAULT_CONFIG.deckPath,
    difficulty: env.BOT_DIFFICULTY
      ? String(env.BOT_DIFFICULTY).trim().toLowerCase()
      : DEFAULT_CONFIG.difficulty,
    botToken: env[BOT_SERVER_CONFIG.AUTH_TOKEN_ENV_VAR] || DEFAULT_CONFIG.botToken,
    playerName: env.BOT_PLAYER_NAME || DEFAULT_CONFIG.playerName,
    roomName: env.BOT_ROOM_NAME || DEFAULT_CONFIG.roomName,
    reactionDelayMs: env.BOT_REACTION_DELAY_MS !== undefined
      ? parseNonNegativeInt(env.BOT_REACTION_DELAY_MS, "BOT_REACTION_DELAY_MS")
      : DEFAULT_CONFIG.reactionDelayMs,
    phaseRetryDelayMs: env.BOT_PHASE_RETRY_DELAY_MS !== undefined
      ? parseNonNegativeInt(env.BOT_PHASE_RETRY_DELAY_MS, "BOT_PHASE_RETRY_DELAY_MS")
      : DEFAULT_CONFIG.phaseRetryDelayMs,
    logLevel: env.BOT_LOG_LEVEL || DEFAULT_CONFIG.logLevel,
    humanOpponent: env.BOT_HUMAN_OPPONENT !== undefined
      ? parseBooleanEnv(env.BOT_HUMAN_OPPONENT, "BOT_HUMAN_OPPONENT")
      : DEFAULT_CONFIG.humanOpponent,
    exitOnGameOver: env.BOT_EXIT_ON_GAME_OVER !== undefined
      ? parseBooleanEnv(env.BOT_EXIT_ON_GAME_OVER, "BOT_EXIT_ON_GAME_OVER")
      : DEFAULT_CONFIG.exitOnGameOver,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const eqIndex = token.indexOf("=");
    const flag = eqIndex !== -1 ? token.slice(0, eqIndex) : token;

    if (flag === "--help" || flag === "-h") {
      config.help = true;
    } else if (flag === "--human-opponent") {
      config.humanOpponent = eqIndex !== -1
        ? parseBooleanEnv(token.slice(eqIndex + 1), "--human-opponent")
        : true;
    } else if (flag === "--no-human-opponent") {
      config.humanOpponent = false;
    } else if (flag === "--exit-on-game-over") {
      config.exitOnGameOver = eqIndex !== -1
        ? parseBooleanEnv(token.slice(eqIndex + 1), "--exit-on-game-over")
        : true;
    } else if (flag === "--no-exit-on-game-over") {
      config.exitOnGameOver = false;
    } else if (VALUE_FLAG_HANDLERS[flag]) {
      const res = readFlagValue(argv, i, flag);
      VALUE_FLAG_HANDLERS[flag](config, res.value);
      i = res.nextIndex;
    } else {
      throw new Error(`Unknown CLI argument '${token}'. Use --help for usage.`);
    }
  }

  if (!VALID_MODES.has(config.roomMode)) {
    throw new Error(
      `Invalid room mode '${config.roomMode}'. Expected one of: ${Array.from(VALID_MODES).join(", ")}.`,
    );
  }
  if (!VALID_LOG_LEVELS.has(config.logLevel)) {
    throw new Error(
      `Invalid log level '${config.logLevel}'. Expected one of: ${Array.from(VALID_LOG_LEVELS).join(", ")}.`,
    );
  }
  if (!VALID_DIFFICULTIES.has(config.difficulty)) {
    throw new Error(
      `Invalid difficulty '${config.difficulty}'. Expected one of: ${Array.from(VALID_DIFFICULTIES).join(", ")}.`,
    );
  }

  return config;
}

/**
 * Formats CLI usage documentation for the headless bot.
 *
 * @returns {string} Multi-line CLI help text.
 */
export function formatHelpText() {
  return [
    "Redemption Coliseum Headless Bot (Slice 4)",
    "",
    "Usage: node src/index.js [options]",
    "",
    "Options:",
    `  --url <ws-url>               Colyseus WebSocket endpoint (default: ${DEFAULT_CONFIG.serverUrl})`,
    `  --mode <auto|join|create>    Room selection strategy (default: ${DEFAULT_CONFIG.roomMode})`,
    "  --room-id <id>               Join a specific GameRoom ID directly",
    "  --deck <path>                Path to deck JSON (default: bot_starter.json)",
    `  --difficulty <easy|normal|hard> Bot difficulty level (default: ${DEFAULT_CONFIG.difficulty}, env: BOT_DIFFICULTY)`,
    `  --name <player-name>         Bot player display name (default: "${DEFAULT_CONFIG.playerName}")`,
    "  --room-name <name>           Room name used when creating a room",
    `  --delay <ms>                 Reaction delay in ms (default: ${DEFAULT_CONFIG.reactionDelayMs})`,
    `  --phase-retry-delay <ms>     Retry delay after declined phase prompt (default: ${DEFAULT_CONFIG.phaseRetryDelayMs})`,
    `  --log-level <level>          debug | info | warn | error | silent (default: ${DEFAULT_CONFIG.logLevel})`,
    "  --human-opponent             Wait without timeouts for human opponent reactions (env: BOT_HUMAN_OPPONENT)",
    "  --exit-on-game-over          Disconnect and exit cleanly once winnerId is set (env: BOT_EXIT_ON_GAME_OVER)",
    "  -h, --help                   Show this help text",
  ].join("\n");
}

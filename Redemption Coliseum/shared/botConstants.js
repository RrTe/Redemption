// shared/botConstants.js

/**
 * Supported computer opponent difficulty identifiers.
 */
export const BOT_DIFFICULTIES = /** @type {const} */ ({
  EASY: "easy",
  NORMAL: "normal",
  HARD: "hard",
});

/**
 * Default difficulty used when none is specified.
 */
export const DEFAULT_BOT_DIFFICULTY = BOT_DIFFICULTIES.NORMAL;

/**
 * Ordered list of supported difficulty identifiers.
 */
export const BOT_DIFFICULTY_LIST = /** @type {const} */ ([
  BOT_DIFFICULTIES.EASY,
  BOT_DIFFICULTIES.NORMAL,
  BOT_DIFFICULTIES.HARD,
]);

/**
 * Configurable bot action pacing presets (minimum delay in milliseconds).
 */
export const BOT_SPEED_PRESETS = /** @type {const} */ ({
  fast: 500,
  normal: 2000,
  slow: 3500,
});

/**
 * Ordered list of supported bot speed preset keys.
 */
export const BOT_SPEED_LIST = /** @type {const} */ ([
  "fast",
  "normal",
  "slow",
]);

/**
 * Default bot speed preset key.
 */
export const DEFAULT_BOT_SPEED = "normal";

/**
 * Whitelisted built-in curated bot deck identifiers.
 * Clients may only reference these IDs (never arbitrary server file paths).
 */
export const BOT_DECK_IDS = /** @type {const} */ ({
  STARTER: "bot_starter",
  TACTICAL: "bot_tactical",
  STRESS_COVENANT_CONVERT: "stress_covenant_convert",
  STRESS_TRIGGER_ARTIFACT: "stress_trigger_artifact",
  TOURNAMENT_META: "bot_tournament_meta",
});

/**
 * Default built-in bot deck identifier.
 */
export const DEFAULT_BOT_DECK_ID = BOT_DECK_IDS.TOURNAMENT_META;

/**
 * Server-side whitelist mapping from `BOT_DECK_IDS` to filenames under `bot/decks/`.
 */
export const BOT_DECK_FILES = /** @type {const} */ ({
  [BOT_DECK_IDS.STARTER]: "bot_starter.json",
  [BOT_DECK_IDS.TACTICAL]: "bot_tactical.json",
  [BOT_DECK_IDS.STRESS_COVENANT_CONVERT]: "stress_covenant_convert.json",
  [BOT_DECK_IDS.STRESS_TRIGGER_ARTIFACT]: "stress_trigger_artifact.json",
  [BOT_DECK_IDS.TOURNAMENT_META]: "bot_tournament_meta.json",
});

/**
 * Centralized server/bot lifecycle defaults and limits.
 */
export const BOT_SERVER_CONFIG = /** @type {const} */ ({
  MAX_CONCURRENT_BOTS: 4,
  SPAWN_TIMEOUT_MS: 10000,
  SHUTDOWN_TIMEOUT_MS: 3000,
  LOCAL_HOST: "127.0.0.1",
  AUTH_TOKEN_ENV_VAR: "BOT_AUTH_TOKEN",
  MAX_CONCURRENT_ENV_VAR: "BOT_MAX_CONCURRENT",
  TEMP_DECK_DIR_NAME: "redemption-bot-decks",
  BOT_PLAYER_NAMES: /** @type {const} */ ({
    [BOT_DIFFICULTIES.EASY]: "Bot (Easy)",
    [BOT_DIFFICULTIES.NORMAL]: "Bot (Normal)",
    [BOT_DIFFICULTIES.HARD]: "Bot (Hard)",
  }),
});

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    BOT_DIFFICULTIES,
    DEFAULT_BOT_DIFFICULTY,
    BOT_DIFFICULTY_LIST,
    BOT_SPEED_PRESETS,
    BOT_SPEED_LIST,
    DEFAULT_BOT_SPEED,
    BOT_DECK_IDS,
    DEFAULT_BOT_DECK_ID,
    BOT_DECK_FILES,
    BOT_SERVER_CONFIG,
  };
}

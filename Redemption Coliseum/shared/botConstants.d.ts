// shared/botConstants.d.ts

export declare const BOT_DIFFICULTIES: {
  readonly EASY: "easy";
  readonly NORMAL: "normal";
  readonly HARD: "hard";
};

export type BotDifficulty =
  (typeof BOT_DIFFICULTIES)[keyof typeof BOT_DIFFICULTIES];

export declare const DEFAULT_BOT_DIFFICULTY: BotDifficulty;

export declare const BOT_DIFFICULTY_LIST: readonly BotDifficulty[];

export declare const BOT_SPEED_PRESETS: {
  readonly fast: 500;
  readonly normal: 2000;
  readonly slow: 3500;
};

export type BotSpeedKey = keyof typeof BOT_SPEED_PRESETS;

export declare const BOT_SPEED_LIST: readonly BotSpeedKey[];

export declare const DEFAULT_BOT_SPEED: BotSpeedKey;

export declare const BOT_DECK_IDS: {
  readonly STARTER: "bot_starter";
  readonly TACTICAL: "bot_tactical";
  readonly STRESS_COVENANT_CONVERT: "stress_covenant_convert";
  readonly STRESS_TRIGGER_ARTIFACT: "stress_trigger_artifact";
  readonly TOURNAMENT_META: "bot_tournament_meta";
};

export type BotDeckId = (typeof BOT_DECK_IDS)[keyof typeof BOT_DECK_IDS];

export declare const DEFAULT_BOT_DECK_ID: BotDeckId;

export declare const BOT_DECK_FILES: {
  readonly [K in BotDeckId]: string;
};

export declare const BOT_SERVER_CONFIG: {
  readonly MAX_CONCURRENT_BOTS: number;
  readonly SPAWN_TIMEOUT_MS: number;
  readonly SHUTDOWN_TIMEOUT_MS: number;
  readonly LOCAL_HOST: "127.0.0.1";
  readonly AUTH_TOKEN_ENV_VAR: "BOT_AUTH_TOKEN";
  readonly MAX_CONCURRENT_ENV_VAR: "BOT_MAX_CONCURRENT";
  readonly TEMP_DECK_DIR_NAME: "redemption-bot-decks";
  readonly BOT_PLAYER_NAMES: {
    readonly [K in BotDifficulty]: string;
  };
};

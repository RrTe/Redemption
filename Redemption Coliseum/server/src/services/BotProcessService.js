// server/src/services/BotProcessService.js
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const logger = require("../utils/logger");
const { NETWORK_CONFIG } = require("../../../shared/networkConfig");
const {
  BOT_DIFFICULTIES,
  DEFAULT_BOT_DIFFICULTY,
  BOT_DECK_IDS,
  DEFAULT_BOT_DECK_ID,
  BOT_DECK_FILES,
  BOT_SERVER_CONFIG,
  BOT_SPEED_PRESETS,
  DEFAULT_BOT_SPEED,
} = require("../../../shared/botConstants");
const { BotDeckAuditService } = require("./BotDeckAuditService");

const VALID_DIFFICULTIES = new Set(Object.values(BOT_DIFFICULTIES));
const VALID_DECK_IDS = new Set(Object.values(BOT_DECK_IDS));

const DEFAULT_BOT_ENTRY_PATH = path.resolve(__dirname, "../../../bot/src/index.js");
const DEFAULT_BOT_DECKS_DIR = path.resolve(__dirname, "../../../bot/decks");
const DEFAULT_TEMP_DECK_DIR = path.join(os.tmpdir(), BOT_SERVER_CONFIG.TEMP_DECK_DIR_NAME);

/**
 * Manages headless bot child processes for private server-hosted single-player matches.
 * Enforces strict whitelisting for difficulty/deck IDs, authoritative AST auditing for
 * custom bot decks, concurrency limits, and Windows-compatible process cleanup.
 */
class BotProcessService {
  /**
   * @param {{
   *   spawnFn?: typeof spawn,
   *   botEntryPath?: string,
   *   botDecksDir?: string,
   *   tempDeckDir?: string,
   *   maxConcurrentBots?: number,
   *   shutdownTimeoutMs?: number,
   *   auditCustomDeckFn?: (deck: object) => object,
   *   logger?: object
   * }} [options={}] Optional dependency injection overrides for tests.
   */
  constructor(options = {}) {
    this.spawnFn = options.spawnFn || spawn;
    this.botEntryPath = options.botEntryPath || DEFAULT_BOT_ENTRY_PATH;
    this.botDecksDir = options.botDecksDir || DEFAULT_BOT_DECKS_DIR;
    this.tempDeckDir = options.tempDeckDir || DEFAULT_TEMP_DECK_DIR;
    this.shutdownTimeoutMs =
      options.shutdownTimeoutMs ?? BOT_SERVER_CONFIG.SHUTDOWN_TIMEOUT_MS;
    this.auditCustomDeckFn =
      options.auditCustomDeckFn ||
      ((deck) => BotDeckAuditService.auditCustomBotDeck(deck));
    this.logger = options.logger || logger;
    this._maxConcurrentOverride = options.maxConcurrentBots;

    /** @type {Map<string, { child: any, roomId: string, difficulty: string, tempDeckPath: string | null, stopping: boolean, exitPromise: Promise<void> }>} */
    this.activeBots = new Map();
  }

  /**
   * Resolves the maximum allowed concurrent bot processes.
   *
   * @returns {number} Maximum concurrent bot count.
   */
  getMaxConcurrentBots() {
    if (Number.isInteger(this._maxConcurrentOverride) && this._maxConcurrentOverride > 0) {
      return this._maxConcurrentOverride;
    }
    const envVal = Number.parseInt(
      process.env[BOT_SERVER_CONFIG.MAX_CONCURRENT_ENV_VAR] || "",
      10,
    );
    if (Number.isInteger(envVal) && envVal > 0) {
      return envVal;
    }
    return BOT_SERVER_CONFIG.MAX_CONCURRENT_BOTS;
  }

  /**
   * Returns the number of currently active bot processes.
   *
   * @returns {number} Active bot process count.
   */
  getActiveCount() {
    return this.activeBots.size;
  }

  /**
   * Validates bot match options against strict shared whitelists (and authoritative AST
   * audit for custom decks) and checks concurrency capacity before spawning.
   *
   * @param {{
   *   botDifficulty?: string,
   *   botDeckId?: string,
   *   botCustomDeck?: { main: string[], reserve?: string[], name?: string } | null
   * }} [options={}] Client-supplied bot match options.
   * @returns {{
   *   difficulty: string,
   *   deckId: string | null,
   *   deckPath: string | null,
   *   sanitizedCustomDeck: { main: string[], reserve: string[], name: string } | null,
   *   botName: string
   * }} Validated launch specification.
   */
  validateAndPrepare(options = {}) {
    const maxBots = this.getMaxConcurrentBots();
    if (this.activeBots.size >= maxBots) {
      throw new Error(
        `Maximum concurrent bot matches reached (${maxBots}). Please try again later.`,
      );
    }

    const rawDifficulty =
      options.botDifficulty !== undefined && options.botDifficulty !== ""
        ? String(options.botDifficulty).trim().toLowerCase()
        : DEFAULT_BOT_DIFFICULTY;
    if (!VALID_DIFFICULTIES.has(rawDifficulty)) {
      throw new Error(
        `Invalid bot difficulty '${options.botDifficulty}'. Expected one of: ${Array.from(VALID_DIFFICULTIES).join(", ")}.`,
      );
    }

    const botName =
      BOT_SERVER_CONFIG.BOT_PLAYER_NAMES[rawDifficulty] ||
      BOT_SERVER_CONFIG.BOT_PLAYER_NAMES[DEFAULT_BOT_DIFFICULTY];

    if (options.botCustomDeck) {
      const audit = this.auditCustomDeckFn(options.botCustomDeck);
      if (!audit || !audit.valid || !audit.sanitizedDeck) {
        const reasons = [
          ...(audit?.type1Violations || []),
          ...(audit?.missingActions?.length
            ? [`Unsupported effects: ${audit.missingActions.join(", ")}`]
            : []),
          ...(audit?.unsupportedConditions?.length
            ? [`Unsupported conditions: ${audit.unsupportedConditions.join(", ")}`]
            : []),
          ...(audit?.tabletopFallbackCards?.length
            ? [`Tabletop-only cards: ${audit.tabletopFallbackCards.slice(0, 5).join(", ")}`]
            : []),
        ];
        throw new Error(
          `Custom bot deck is not compatible: ${reasons.join(" | ") || "Invalid deck"}`,
        );
      }

      return {
        difficulty: rawDifficulty,
        deckId: null,
        deckPath: null,
        sanitizedCustomDeck: {
          main: audit.sanitizedDeck.main,
          reserve: audit.sanitizedDeck.reserve,
          name: audit.deckName || "Custom Bot Deck",
        },
        botName,
      };
    }

    const rawDeckId =
      options.botDeckId !== undefined && options.botDeckId !== ""
        ? String(options.botDeckId).trim()
        : DEFAULT_BOT_DECK_ID;
    if (!VALID_DECK_IDS.has(rawDeckId)) {
      throw new Error(
        `Invalid bot deck ID '${options.botDeckId}'. Only whitelisted deck IDs are permitted.`,
      );
    }

    const fileName = BOT_DECK_FILES[rawDeckId];
    const resolvedDeckPath = path.resolve(this.botDecksDir, fileName);
    const normalizedRoot = path.resolve(this.botDecksDir);
    if (!resolvedDeckPath.startsWith(normalizedRoot + path.sep)) {
      throw new Error(`Resolved deck path escaped allowed bot decks directory.`);
    }

    return {
      difficulty: rawDifficulty,
      deckId: rawDeckId,
      deckPath: resolvedDeckPath,
      sanitizedCustomDeck: null,
      botName,
    };
  }

  /**
   * Spawns a controlled headless bot child process for a newly created GameRoom.
   *
   * @param {{
   *   roomId: string,
   *   prepared: ReturnType<BotProcessService["validateAndPrepare"]>,
   *   botToken?: string,
   *   port?: number | string
   * }} params Launch parameters.
   * @returns {object} Tracked process entry.
   */
  spawnBotForRoom({ roomId, prepared, botToken = "", port }) {
    if (!roomId || typeof roomId !== "string") {
      throw new Error("Cannot spawn bot process without a valid roomId.");
    }
    if (this.activeBots.has(roomId)) {
      throw new Error(`A bot process is already registered for room '${roomId}'.`);
    }
    if (this.activeBots.size >= this.getMaxConcurrentBots()) {
      throw new Error(
        `Maximum concurrent bot matches reached (${this.getMaxConcurrentBots()}).`,
      );
    }

    let deckPath = prepared.deckPath;
    let tempDeckPath = null;
    if (prepared.sanitizedCustomDeck) {
      tempDeckPath = this._writeTempDeckFile(roomId, prepared.sanitizedCustomDeck);
      deckPath = tempDeckPath;
    }

    const effectivePort = port || process.env.PORT || NETWORK_CONFIG.DEFAULT_SERVER_PORT;
    const wsUrl = `ws://${BOT_SERVER_CONFIG.LOCAL_HOST}:${effectivePort}`;
    const args = [
      this.botEntryPath,
      "--url",
      wsUrl,
      "--mode",
      "join",
      "--room-id",
      roomId,
      "--difficulty",
      prepared.difficulty,
      "--deck",
      deckPath,
      "--name",
      prepared.botName,
      "--delay",
      String(BOT_SPEED_PRESETS[DEFAULT_BOT_SPEED]),
      "--human-opponent",
      "--exit-on-game-over",
    ];

    const childEnv = { ...process.env };
    if (botToken) {
      childEnv[BOT_SERVER_CONFIG.AUTH_TOKEN_ENV_VAR] = botToken;
    }

    let child;
    try {
      child = this.spawnFn(process.execPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv,
        windowsHide: true,
      });
    } catch (err) {
      this._removeTempDeckFile(tempDeckPath);
      throw err;
    }

    let resolveExit;
    const exitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });

    const entry = {
      child,
      roomId,
      difficulty: prepared.difficulty,
      tempDeckPath,
      stopping: false,
      exited: false,
      exitPromise,
    };

    const finalize = (reasonText) => {
      if (entry.exited) return;
      entry.exited = true;
      this.activeBots.delete(roomId);
      this._removeTempDeckFile(entry.tempDeckPath);
      this.logger.info?.(`[BotProcessService] Bot for room '${roomId}' terminated (${reasonText}).`);
      resolveExit();
    };

    child.stdout?.on?.("data", (chunk) => {
      const line = String(chunk).trim();
      if (line) this.logger.debug?.(`[Bot:${roomId}] ${line}`);
    });
    child.stderr?.on?.("data", (chunk) => {
      const line = String(chunk).trim();
      if (line) this.logger.warn?.(`[Bot:${roomId}] ${line}`);
    });

    child.once?.("exit", (code, signal) => {
      finalize(`code=${code ?? "null"}, signal=${signal ?? "none"}`);
    });
    child.once?.("error", (err) => {
      this.logger.error?.(`[BotProcessService] Child process error for room '${roomId}':`, err);
      finalize(`error=${err?.message || "unknown"}`);
    });

    this.activeBots.set(roomId, entry);
    this.logger.info?.(
      `[BotProcessService] Spawned bot process (pid=${child.pid ?? "mock"}) for room '${roomId}' (difficulty=${prepared.difficulty}, active=${this.activeBots.size}).`,
    );
    return entry;
  }

  /**
   * Reliably terminates the bot child process associated with a room (Windows-compatible).
   *
   * @param {string} roomId GameRoom identifier.
   * @returns {Promise<void>} Resolves when the child process exits or fallback completes.
   */
  async stopBotForRoom(roomId) {
    const entry = this.activeBots.get(roomId);
    if (!entry) return;
    if (entry.exited) {
      this.activeBots.delete(roomId);
      this._removeTempDeckFile(entry.tempDeckPath);
      return;
    }
    if (entry.stopping) {
      return entry.exitPromise;
    }

    entry.stopping = true;
    const { child } = entry;

    if (child.exitCode !== null && child.exitCode !== undefined) {
      entry.exited = true;
      this.activeBots.delete(roomId);
      this._removeTempDeckFile(entry.tempDeckPath);
      return;
    }

    try {
      child.kill();
    } catch (err) {
      this.logger.warn?.(`[BotProcessService] Initial kill() failed for room '${roomId}':`, err);
    }

    let fallbackTimer = null;
    const fallbackPromise = new Promise((resolve) => {
      fallbackTimer = setTimeout(() => {
        if (!entry.exited) {
          this.logger.warn?.(
            `[BotProcessService] Bot for room '${roomId}' did not exit within ${this.shutdownTimeoutMs}ms; forcing termination.`,
          );
          try {
            child.kill("SIGKILL");
          } catch {
            // Process may have exited right before fallback kill.
          }
          entry.exited = true;
          this.activeBots.delete(roomId);
          this._removeTempDeckFile(entry.tempDeckPath);
        }
        resolve();
      }, this.shutdownTimeoutMs);
      if (typeof fallbackTimer.unref === "function") {
        fallbackTimer.unref();
      }
    });

    await Promise.race([entry.exitPromise, fallbackPromise]);
    if (fallbackTimer) clearTimeout(fallbackTimer);
  }

  /**
   * Stops all active bot child processes cleanly during server shutdown.
   *
   * @returns {Promise<void>} Resolves once all bot processes have been terminated.
   */
  async shutdownAll() {
    const roomIds = Array.from(this.activeBots.keys());
    if (roomIds.length === 0) return;
    this.logger.info?.(`[BotProcessService] Shutting down ${roomIds.length} active bot process(es)...`);
    await Promise.allSettled(roomIds.map((id) => this.stopBotForRoom(id)));
  }

  /** @private */
  _writeTempDeckFile(roomId, sanitizedDeck) {
    fs.mkdirSync(this.tempDeckDir, { recursive: true });
    const safeRoomId = String(roomId).replace(/[^a-zA-Z0-9_-]/g, "_");
    const filePath = path.join(this.tempDeckDir, `bot-deck-${safeRoomId}-${Date.now()}.json`);
    const payload = {
      deck: {
        main: sanitizedDeck.main,
        reserve: sanitizedDeck.reserve,
      },
      meta: {
        name: sanitizedDeck.name || "Custom Bot Deck",
        format: "type_1",
        temporary: true,
      },
    };
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), "utf8");
    return filePath;
  }

  /** @private */
  _removeTempDeckFile(filePath) {
    if (!filePath) return;
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch (err) {
      this.logger.warn?.(`[BotProcessService] Failed to delete temp deck '${filePath}':`, err);
    }
  }
}

const botProcessService = new BotProcessService();

module.exports = { BotProcessService, botProcessService };

import { BOT_MESSAGES } from "./config.js";
import { SERVER_MESSAGES } from "../../shared/protocolConstants.js";
import { loadDeckFromFile } from "./deck/DeckLoader.js";
import { getDefaultAstMetadataLookup } from "./engine/AstMetadataLookup.js";
import { PromptRouter } from "./engine/PromptRouter.js";
import { ColyseusTransport } from "./transport/ColyseusTransport.js";
import { createBotLogger } from "./utils/logger.js";

/**
 * Coordinates deck loading, Colyseus connection lifecycle, readiness handshake,
 * and headless prompt/FSM routing for a single bot session.
 */
export class BotRunner {
  /**
   * @param {object} config Validated bot configuration from `parseCliConfig`.
   * @param {{
   *   transport?: ColyseusTransport,
   *   astMetadataLookup?: object,
   *   logger?: { debug?: Function, info?: Function, warn?: Function, error?: Function },
   *   onDisconnected?: (code: number) => void,
   *   onGameOver?: (info: { winnerId: string, reason: string }) => void
   * }} [deps={}] Optional injected dependencies for testing.
   */
  constructor(config, deps = {}) {
    this.config = config;
    this.logger = deps.logger || createBotLogger(config.logLevel);
    this.transport = deps.transport || new ColyseusTransport({ logger: this.logger });
    this.astMetadataLookup = deps.astMetadataLookup || getDefaultAstMetadataLookup();
    this.onDisconnected = deps.onDisconnected || null;
    this.onGameOver = deps.onGameOver || null;
    this.router = null;
    this.running = false;
    this.gameOverHandled = false;
  }

  /**
   * Loads the configured deck, joins or creates a standard GameRoom, and emits `playerReady`.
   *
   * @returns {Promise<{ roomId: string, sessionId: string, deckName: string }>} Active session info.
   */
  async start() {
    this.gameOverHandled = false;
    const { deck, deckName, sourcePath } = loadDeckFromFile(this.config.deckPath);
    this.logger.info(
      `[BotRunner] Loaded deck '${deckName}' (${deck.main.length} main, ${deck.reserve.length} reserve) from ${sourcePath}`,
    );

    const { roomId, sessionId } = await this.transport.connect({
      serverUrl: this.config.serverUrl,
      roomMode: this.config.roomMode,
      roomId: this.config.roomId,
      playerName: this.config.playerName,
      roomName: this.config.roomName,
      deck,
      deckName,
      botToken: this.config.botToken || undefined,
      lobbyDiscoveryTimeoutMs: this.config.lobbyDiscoveryTimeoutMs,
      heartbeatIntervalMs: this.config.heartbeatIntervalMs,
      onStateChange: (state) => {
        try {
          this.router?.handleStateChange(state);
          this._handleGameOverState(state);
        } catch (err) {
          this.logger.error("[BotRunner] Uncaught error in onStateChange:", err?.stack || err);
        }
      },
      onMessage: (type, payload) => {
        try {
          if (type === SERVER_MESSAGES.BOT_SPEED_UPDATED && typeof payload?.delayMs === "number") {
            this.router?.setReactionDelayMs(payload.delayMs);
            this.logger.info(`[BotRunner] Bot reaction delay updated to ${payload.delayMs} ms (${payload.speed || "custom"}).`);
            return;
          }
          this._logIncomingMessage(type, payload);
          this.router?.handleMessage(type, payload);
        } catch (err) {
          this.logger.error(`[BotRunner] Uncaught error in onMessage('${type}'):`, err?.stack || err);
        }
      },
      onError: (code, message) => {
        this.logger.error(`[BotRunner] Room error (${code}): ${message || "unknown"}`);
      },
      onLeave: (code) => {
        this.logger.info(`[BotRunner] Left room (code=${code}).`);
        this.router?.dispose();
        this.running = false;
        this.onDisconnected?.(code);
      },
    });

    this.router = new PromptRouter({
      sessionId,
      send: (type, payload) => this.transport.send(type, payload),
      reactionDelayMs: this.config.reactionDelayMs,
      phaseRetryDelayMs: this.config.phaseRetryDelayMs,
      humanOpponent: this.config.humanOpponent,
      astLookup: this.astMetadataLookup,
      difficulty: this.config.difficulty,
      logger: this.logger,
    });

    this.running = true;
    this.logger.info(
      `[BotRunner] Connected as '${this.config.playerName}' (difficulty=${this.config.difficulty}, sessionId=${sessionId}, roomId=${roomId}). Sending playerReady...`,
    );
    this.transport.sendPlayerReady();

    return { roomId, sessionId, deckName };
  }

  /**
   * Gracefully shuts down pending timers and disconnects from the room.
   */
  async stop() {
    this.running = false;
    this.router?.dispose();
    await this.transport.disconnect();
  }

  /** @private */
  _handleGameOverState(state) {
    if (!state?.winnerId || this.gameOverHandled) return;
    this.gameOverHandled = true;
    const gameOverInfo = {
      winnerId: state.winnerId,
      reason: state.gameOverReason || "none",
    };
    this.logger.info(
      `[BotRunner] Match finished! winnerId='${gameOverInfo.winnerId}', reason='${gameOverInfo.reason}'`,
    );
    if (this.config.exitOnGameOver) {
      void this.stop()
        .catch((err) => {
          this.logger.error("[BotRunner] Error during game-over disconnect:", err);
        })
        .finally(() => {
          this.onGameOver?.(gameOverInfo);
        });
    } else {
      this.onGameOver?.(gameOverInfo);
    }
  }

  /** @private */
  _logIncomingMessage(type, payload) {
    if (type === BOT_MESSAGES.GAME_ERROR) {
      this.logger.error("[Server gameError]", payload);
    } else if (type === BOT_MESSAGES.GAME_LOG) {
      this.logger.debug("[GameLog]", payload);
    } else if (type === BOT_MESSAGES.GAME_TOAST) {
      this.logger.debug("[GameToast]", payload);
    }
  }
}

import { Client } from "colyseus.js";
import { BOT_MESSAGES, ROOM_MODES, ROOM_NAMES } from "../config.js";

/**
 * Selects the first open standard (non-Arena) GameRoom from a lobby room list.
 *
 * @param {Array<object>} rooms Available rooms broadcast by `LobbyRoom`.
 * @returns {object | null} Matching room metadata entry or null.
 */
export function selectOpenStandardRoom(rooms) {
  if (!Array.isArray(rooms)) return null;
  return (
    rooms.find(
      (room) =>
        room &&
        room.roomId &&
        !room.metadata?.isArenaMode &&
        !room.metadata?.isSandboxMode &&
        Number(room.clients || 0) < Number(room.maxClients || 2),
    ) || null
  );
}

/**
 * Manages the Colyseus WebSocket client, standard GameRoom discovery/join/create,
 * heartbeat pings, and message/state event dispatch.
 */
export class ColyseusTransport {
  /**
   * @param {{
   *   clientFactory?: (serverUrl: string) => any,
   *   logger?: { debug?: Function, info?: Function, warn?: Function, error?: Function }
   * }} [options={}] Optional client factory and logger.
   */
  constructor(options = {}) {
    this.clientFactory = options.clientFactory || ((url) => new Client(url));
    this.logger = options.logger || console;
    this.client = null;
    this.room = null;
    this.heartbeatTimer = null;
  }

  /**
   * Connects to an existing or newly created standard GameRoom (`isArenaMode: false`).
   *
   * @param {{
   *   serverUrl: string,
   *   roomMode: string,
   *   roomId?: string,
   *   playerName: string,
   *   roomName?: string,
   *   deck: { main: string[], reserve: string[] },
   *   deckName: string,
   *   lobbyDiscoveryTimeoutMs?: number,
   *   heartbeatIntervalMs?: number,
   *   onStateChange?: (state: any) => void,
   *   onMessage?: (type: string, payload: any) => void,
   *   onError?: (code: number, message?: string) => void,
   *   onLeave?: (code: number) => void
   * }} params Connection options and event callbacks.
   * @returns {Promise<{ roomId: string, sessionId: string }>} Connected room identifiers.
   */
  async connect(params) {
    this.client = this.clientFactory(params.serverUrl);

    const joinOptions = {
      deck: params.deck,
      playerName: params.playerName,
      deckName: params.deckName,
      ...(params.botToken ? { botToken: params.botToken } : {}),
    };

    const createOptions = {
      ...joinOptions,
      roomName: params.roomName || `${params.playerName}'s Match`,
      isArenaMode: false,
      isSandboxMode: false,
    };

    if (params.roomId) {
      this.logger.info?.(`[Transport] Joining GameRoom by ID '${params.roomId}'...`);
      this.room = await this.client.joinById(params.roomId, joinOptions);
    } else if (params.roomMode === ROOM_MODES.CREATE) {
      this.logger.info?.("[Transport] Creating new standard GameRoom (isArenaMode=false)...");
      this.room = await this.client.create(ROOM_NAMES.GAME, createOptions);
    } else {
      const candidate = await this._findOpenStandardRoom(
        this.client,
        params.lobbyDiscoveryTimeoutMs ?? 4000,
      );

      if (candidate) {
        this.logger.info?.(
          `[Transport] Joining open standard GameRoom '${candidate.roomId}' (${candidate.metadata?.name || "unnamed"})...`,
        );
        this.room = await this.client.joinById(candidate.roomId, joinOptions);
      } else if (params.roomMode === ROOM_MODES.AUTO) {
        this.logger.info?.(
          "[Transport] No open standard GameRoom found. Creating a new standard GameRoom...",
        );
        this.room = await this.client.create(ROOM_NAMES.GAME, createOptions);
      } else {
        throw new Error("No open standard GameRoom found in lobby.");
      }
    }

    this._bindRoomEvents(params);
    this._startHeartbeat(
      params.heartbeatIntervalMs ?? BOT_MESSAGES.NETWORK_CONFIG.HEARTBEAT_INTERVAL_MS,
    );

    return {
      roomId: this.room.roomId,
      sessionId: this.room.sessionId,
    };
  }

  /**
   * Sends a typed message to the active GameRoom.
   *
   * @param {string} type Message identifier.
   * @param {any} [payload] Optional message payload.
   */
  send(type, payload) {
    if (!this.room || !this.room.connection?.isOpen) {
      this.logger.warn?.(`[Transport] Dropped '${type}': room connection is not open.`);
      return;
    }

    try {
      this.room.send(type, payload);
    } catch (err) {
      this.logger.error?.(`[Transport] Failed to send '${type}':`, err);
    }
  }

  /**
   * Signals readiness to the GameRoom so the match can begin.
   */
  sendPlayerReady() {
    if (!this.room || !this.room.connection?.isOpen) {
      throw new Error("Cannot send playerReady: room connection is not open.");
    }
    this.room.send(BOT_MESSAGES.PLAYER_READY);
  }

  /**
   * Stops heartbeats and leaves the GameRoom cleanly.
   */
  async disconnect() {
    this._stopHeartbeat();
    if (!this.room) return;

    const activeRoom = this.room;
    this.room = null;

    try {
      await activeRoom.leave(true);
    } catch (err) {
      this.logger.warn?.("[Transport] Error while leaving room:", err?.message || err);
    }
  }

  /** @private */
  _bindRoomEvents(params) {
    if (!this.room) return;

    if (typeof params.onMessage === "function") {
      this.room.onMessage("*", (type, payload) => {
        params.onMessage(String(type), payload);
      });
    }

    if (typeof params.onStateChange === "function") {
      this.room.onStateChange((state) => {
        params.onStateChange(state);
      });
    }

    if (typeof params.onError === "function") {
      this.room.onError((code, message) => {
        params.onError(code, message);
      });
    }

    if (typeof params.onLeave === "function") {
      this.room.onLeave((code) => {
        this._stopHeartbeat();
        params.onLeave(code);
      });
    }
  }

  /** @private */
  _startHeartbeat(intervalMs) {
    this._stopHeartbeat();
    const safeInterval = Math.max(1000, Number(intervalMs) || 10000);
    this.heartbeatTimer = setInterval(() => {
      if (this.room?.connection?.isOpen) {
        try {
          this.room.send(BOT_MESSAGES.PING);
        } catch (err) {
          this.logger.warn?.("[Transport] Heartbeat ping failed:", err?.message || err);
        }
      }
    }, safeInterval);
  }

  /** @private */
  _stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /** @private */
  async _findOpenStandardRoom(client, timeoutMs) {
    let lobbyRoom = null;
    try {
      lobbyRoom = await client.joinOrCreate(ROOM_NAMES.LOBBY);
      const rooms = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve([]), timeoutMs);
        lobbyRoom.onMessage(BOT_MESSAGES.ROOMS, (list) => {
          clearTimeout(timer);
          resolve(Array.isArray(list) ? list : []);
        });
      });
      return selectOpenStandardRoom(rooms);
    } catch (err) {
      this.logger.warn?.(
        "[Transport] Lobby discovery failed, falling back:",
        err?.message || err,
      );
      return null;
    } finally {
      if (lobbyRoom) {
        try {
          await lobbyRoom.leave(true);
        } catch {
          // Ignore cleanup errors when leaving temporary lobby subscription.
        }
      }
    }
  }
}

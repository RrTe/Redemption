import { Client, type Room, type RoomAvailable } from "colyseus.js";
import Phaser from "phaser";
import { log, error } from "../utils/logger";
import { type TypedRoom } from "../ui/gameUI";
import { type SoundManager } from "../managers/SoundManager";
import { type DeckData } from "../utils/DeckUtils";
import { setClient } from "./connection";
import { NETWORK_CONFIG } from "../../../shared/networkConfig.js";
import {
  ROOM_NAMES,
  CLIENT_MESSAGES,
  SERVER_MESSAGES,
} from "../../../shared/protocolConstants.js";
import {
  DEFAULT_BOT_DECK_ID,
  type BotDeckId,
  type BotDifficulty,
} from "../../../shared/botConstants.js";
import {
  DEFAULT_FIRST_PLAYER_METHOD,
  normalizeFirstPlayerMethod,
} from "../../../shared/firstPlayerConstants.js";
import type { SettingsManager } from "../managers/SettingsManager";
import { UI_STRINGS } from "../constants/uiStrings";

export interface BotDeckValidationResult {
  requestId?: string;
  valid: boolean;
  deckName: string;
  type1Violations: string[];
  missingActions: string[];
  unsupportedConditions: string[];
  tabletopFallbackCards: string[];
  missingCardIds: string[];
  incompatibleCount: number;
}

const BOT_DECK_VALIDATION_TIMEOUT_MS = 8000;

export class LobbyNetworkManager {
  private client!: Client;
  private lobbyRoom?: Room;
  private scene: Phaser.Scene;
  public endpoint!: string;
  public httpEndpoint!: string;
  private soundManager: SoundManager;
  private isTransitioning: boolean = false; // ✨ NEU: Verhindert Doppel-Klicks/Lobby-Updates
  private pendingBotDeckChecks = new Map<
    string,
    { resolve: (res: BotDeckValidationResult) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  // Callbacks für UI-Updates
  public onRoomsUpdated?: (rooms: RoomAvailable[]) => void;
  public onGameJoined?: (room: TypedRoom) => void;
  public onStatusChange?: (status: string) => void;
  public onPlayMusic?: (data: { path: string; name: string }) => void;
  public onMusicRequest?: () => void;

  constructor(scene: Phaser.Scene) {
    this.scene = scene;
    this.initializeClient();
  }

  private initializeClient() {
    const protocol = window.location.protocol.replace("http", "ws");
    const port = window.location.port ? `:${window.location.port}` : "";
    let serverPort = port;

    // Dev-Port Logik
    if (
      window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1" ||
      port === ":5173"
    ) {
      serverPort = `:${NETWORK_CONFIG.DEFAULT_SERVER_PORT}`;
    }

    this.endpoint = `${protocol}//${window.location.hostname}${serverPort}`;

    // Prod-URL Logik (Beispiel)
    if (window.location.hostname.includes("vercel.app")) {
      this.endpoint = "wss://redemptionctcg-server.onrender.com";
    }

    this.httpEndpoint = this.endpoint
      .replace("wss", "https")
      .replace("ws", "http");

    log("LobbyNetwork", "Initializing Client with endpoint:", this.endpoint);
    this.client = new Client(this.endpoint);
    setClient(this.client);
  }

  public async connectToLobby() {
    try {
      // ✨ FIX: Alle Sperr-Flags zurücksetzen, wenn wir die Lobby (neu) betreten
      this.isTransitioning = false;

      this.onStatusChange?.("Joining Lobby...");
      this.lobbyRoom = await this.client.joinOrCreate(ROOM_NAMES.LOBBY);

      log("LobbyNetwork", "Joined Lobby Room successfully.");
      this.onStatusChange?.("Ready");

      this.lobbyRoom.onMessage(SERVER_MESSAGES.ROOMS, (rooms: RoomAvailable[]) => {
        // ✨ FIX: Wenn wir gerade ein Spiel erstellen/beitreten, ignorieren wir Liste-Updates
        // Aber wir blockieren nicht komplett, falls nur die UI gesperrt ist.

        log("LobbyNetwork", "Received rooms update", rooms);

        // ✨ NEU: Filtere den Raum aus, für den wir eine aktive Sitzung haben
        const activeRoomId = localStorage.getItem("reconnectionRoomId");
        const filteredRooms = activeRoomId
          ? rooms.filter((r) => r.roomId !== activeRoomId)
          : rooms;

        this.onRoomsUpdated?.(filteredRooms);
      });

      this.lobbyRoom.onMessage(
        SERVER_MESSAGES.BOT_DECK_VALIDATION_RESULT,
        (result: BotDeckValidationResult) => {
          const reqId = result?.requestId || "";
          const pending = this.pendingBotDeckChecks.get(reqId);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.pendingBotDeckChecks.delete(reqId);
          pending.resolve(result);
        },
      );


    } catch (e: any) {
      error("LobbyNetwork", "Failed to connect to lobby:", e);
      this.onStatusChange?.("Lobby Error: " + e.message);
    }
  }

  public requestNextMusic() {
    log("LobbyNetwork", "Requesting next music track from server.");
    this.lobbyRoom?.send("requestMusic");
  }

  private resolveFirstPlayerMethod(): string {
    const settings = this.scene?.registry?.get?.("settingsManager") as SettingsManager | undefined;
    return normalizeFirstPlayerMethod(
      settings?.get?.("firstPlayerMethod") || DEFAULT_FIRST_PLAYER_METHOD,
    );
  }

  public async createGame(options: {
    playerName: string;
    deck: DeckData;
    savedState?: any;
    isArenaMode?: boolean;
    isSandboxMode?: boolean;
  }) {
    log("LobbyNetwork", "createGame called. Current isTransitioning:", this.isTransitioning);

    if (this.isTransitioning) {
      log("LobbyNetwork", "Create Game blocked: isTransitioning is true");
      return;
    }
    this.isTransitioning = true;
    this.onStatusChange?.("Creating Game...");

    try {
      const isArena = Boolean(options.isArenaMode ?? options.isSandboxMode);
      const roomOptions = {
        roomName: `${options.playerName}'s Game`,
        deck: options.deck,
        playerName: options.playerName,
        deckName: options.deck.name || "Random Deck",
        savedState: options.savedState,
        isArenaMode: isArena,
        isSandboxMode: isArena,
        firstPlayerMethod: this.resolveFirstPlayerMethod(),
      };

      log("LobbyNetwork", `[LobbyNetwork] Calling client.create('${ROOM_NAMES.GAME}') with isArenaMode=${isArena}:`, roomOptions);
      const room = await this.client.create(ROOM_NAMES.GAME, roomOptions);
      this.handleJoinSuccess(room as TypedRoom);
    } catch (e: any) {
      this.isTransitioning = false; // Reset bei Fehler
      throw e; // Fehler an UI weitergeben
    }
  }

  /**
   * Authoritatively validates a custom bot deck on the server via LobbyRoom.
   *
   * @param deck Parsed deck data (`main` and `reserve`).
   * @returns Structured server AST and Type I validation result.
   */
  public async validateBotDeck(deck: DeckData): Promise<BotDeckValidationResult> {
    if (!this.lobbyRoom) {
      throw new Error(UI_STRINGS.SINGLE_PLAYER.BOT_DECK_NOT_CONNECTED);
    }

    const requestId = `bot_deck_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    return new Promise<BotDeckValidationResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBotDeckChecks.delete(requestId);
        reject(new Error(UI_STRINGS.SINGLE_PLAYER.BOT_DECK_VALIDATION_TIMEOUT));
      }, BOT_DECK_VALIDATION_TIMEOUT_MS);

      this.pendingBotDeckChecks.set(requestId, { resolve, reject, timer });
      try {
        this.lobbyRoom?.send(CLIENT_MESSAGES.VALIDATE_BOT_DECK, {
          requestId,
          name: deck.name || "",
          main: deck.main || [],
          reserve: deck.reserve || [],
        });
      } catch (err: any) {
        clearTimeout(timer);
        this.pendingBotDeckChecks.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * Creates a private Standard-mode GameRoom paired with a server-managed computer opponent.
   *
   * @param options Player name, player deck, bot difficulty, and bot deck preset or validated custom deck.
   */
  public async createBotGame(options: {
    playerName: string;
    deck: DeckData;
    botDifficulty: BotDifficulty;
    botDeckId?: BotDeckId;
    botCustomDeck?: DeckData | null;
  }) {
    if (this.isTransitioning) {
      log("LobbyNetwork", "Create Bot Game blocked: isTransitioning is true");
      return;
    }
    this.isTransitioning = true;
    this.onStatusChange?.(UI_STRINGS.SINGLE_PLAYER.STATUS_CREATING);

    try {
      const roomOptions: Record<string, any> = {
        roomName: UI_STRINGS.SINGLE_PLAYER.ROOM_NAME(options.playerName),
        deck: options.deck,
        playerName: options.playerName,
        deckName: options.deck.name || UI_STRINGS.SINGLE_PLAYER.DEFAULT_DECK_NAME,
        isArenaMode: false,
        isSandboxMode: false,
        isBotMatch: true,
        botDifficulty: options.botDifficulty,
        firstPlayerMethod: this.resolveFirstPlayerMethod(),
      };

      if (options.botCustomDeck) {
        roomOptions.botCustomDeck = {
          name: options.botCustomDeck.name || "",
          main: options.botCustomDeck.main || [],
          reserve: options.botCustomDeck.reserve || [],
        };
      } else {
        roomOptions.botDeckId = options.botDeckId ?? DEFAULT_BOT_DECK_ID;
      }

      log("LobbyNetwork", `[LobbyNetwork] Creating private bot GameRoom (difficulty=${options.botDifficulty})...`);
      const room = await this.client.create(ROOM_NAMES.GAME, roomOptions);
      this.handleJoinSuccess(room as TypedRoom);
    } catch (e: any) {
      this.isTransitioning = false;
      throw e;
    }
  }

  public async joinGame(
    roomId: string,
    options: { playerName: string; deck: DeckData },
  ) {
    log("LobbyNetwork", "joinGame called. Current isTransitioning:", this.isTransitioning);

    if (this.isTransitioning) {
      log("LobbyNetwork", "Join Game blocked: isTransitioning is true");
      return;
    }
    this.isTransitioning = true;

    try {
      const joinOptions = {
        deck: options.deck,
        playerName: options.playerName,
        deckName: options.deck.name || "Random Deck",
        firstPlayerMethod: this.resolveFirstPlayerMethod(),
      };
      const room = await this.client.joinById(roomId, joinOptions);
      this.handleJoinSuccess(room as TypedRoom);
    } catch (e: any) {
      this.isTransitioning = false;
      throw e;
    }
  }

  public async reconnectToGame(token: string) {
    try {
      const room = await this.client.reconnect(token);
      this.handleJoinSuccess(room as TypedRoom);
    } catch (e: any) {
      throw e;
    }
  }

  /** ✨ NEU: Erlaubt der UI, den Sperrzustand bei Fehlern aufzuheben */
  public resetTransition() {
    this.isTransitioning = false;
  }

  public hasActiveSession(): boolean {
    return !!localStorage.getItem("reconnectionToken");
  }

  public clearSession() {
    this.isTransitioning = false;
    localStorage.removeItem("reconnectionToken");
    localStorage.removeItem("reconnectionRoomId");
  }

  private handleJoinSuccess(room: TypedRoom) {
    // Token speichern
    localStorage.setItem("reconnectionToken", room.reconnectionToken);
    localStorage.setItem("reconnectionRoomId", room.roomId); // ✨ NEU: RoomId für Filterung merken
    // Lobby verlassen
    this.lobbyRoom?.leave();
    // Callback feuern
    this.onGameJoined?.(room);
  }
}

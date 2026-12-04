import Phaser from "phaser";
import { type TypedRoom, type StateCallback } from "../ui/gameUI.js";
import { log, error } from "../utils/logger.js";
import { GameEvents } from "../constants/EventNames.js";
import { AST_MESSAGES } from "../../../shared/astConstants.js";
import { SERVER_MESSAGES } from "../../../shared/protocolConstants.js";
import type {
  RequestTargetSelectionMessage,
  RequestOptionalAbilityMessage,
  ActionTelegraphMessage,
  ClearActionTelegraphMessage,
  CancelInteractionMessage,
} from "../../../shared/messages.js";

/**
 * Translates network messages and state changes into Phaser events.
 * This decouples the NetworkManager from the UI Managers.
 */
export class GameEventCoordinator {
  private scene: Phaser.Scene;
  private room: TypedRoom;
  private $: StateCallback;
  private roomListeners: (() => void)[] = [];
  private stateListeners: (() => void)[] = [];

  constructor(
    scene: Phaser.Scene,
    room: TypedRoom,
    stateCallback: StateCallback,
  ) {
    this.scene = scene;
    this.room = room;
    this.$ = stateCallback;
  }

  public registerHandlers() {
    log("GameEventCoordinator", "Registering network-to-ui event mapping...");

    // --- Message Mapping ---
    this.roomListeners.push(
      this.room.onMessage(SERVER_MESSAGES.GAME_ERROR, (data) => {
        // Log to browser console so errors are visible in DevTools even without a UI dialog.
        error("GameEventCoordinator", "NET GAME ERROR", data);
        this.scene.events.emit(GameEvents.NET_GAME_ERROR, data);
      }),
    );

    this.roomListeners.push(
      this.room.onMessage("presentPileSearchResult", (msg) =>
        this.scene.events.emit(GameEvents.NET_SEARCH_RESULT, msg),
      ),
    );

    this.roomListeners.push(
      this.room.onMessage("cardsDrawn", (msg) =>
        this.scene.events.emit(GameEvents.NET_CARDS_DRAWN, msg),
      ),
    );

    this.roomListeners.push(
      this.room.onMessage("pileShuffled", (msg) =>
        this.scene.events.emit("net:pileShuffled", msg),
      ),
    );

    this.roomListeners.push(
      this.room.onMessage("chat", (msg) =>
        this.scene.events.emit("net:chat", msg),
      ),
    );

    this.roomListeners.push(
      this.room.onMessage("chatHistory", (history) =>
        this.scene.events.emit("net:chatHistory", history),
      ),
    );

    this.roomListeners.push(
      this.room.onMessage(SERVER_MESSAGES.GAME_LOG, (msg) =>
        this.scene.events.emit("net:gameLog", msg),
      ),
    );

    this.roomListeners.push(
      this.room.onMessage("saveGameData", (data) =>
        this.scene.events.emit("net:saveGameData", data),
      ),
    );

    this.roomListeners.push(
      this.room.onMessage("revealedCardsCleared", () =>
        this.scene.events.emit(GameEvents.NET_REVEALED_CARDS_REMOVED),
      ),
    );

    this.roomListeners.push(
      this.room.onMessage(SERVER_MESSAGES.GAME_TOAST, (msg: { message: string; type?: "info" | "warning" | "error" }) =>
        this.scene.events.emit("net:gameToast", msg),
      ),
    );

    this.roomListeners.push(
      this.room.onMessage("cardMoveFailed", (msg: { cardId: string; from?: string; to?: string; error?: string }) => {
        log("GameEventCoordinator", `[NET] cardMoveFailed received: cardId=${msg.cardId}, error=${msg.error}`);
        this.scene.events.emit(GameEvents.NET_CARD_MOVE_FAILED, msg);
      }),
    );

    this.roomListeners.push(
      this.room.onMessage(SERVER_MESSAGES.UNDO_CONFIRMATION_PROMPT, (msg: { requestingPlayerId: string; requestingPlayerName: string; count: number }) =>
        this.scene.events.emit("net:undoConfirmationPrompt", msg),
      ),
    );

    this.roomListeners.push(
      this.room.onMessage("undoStateChanged", (msg: { availableCount: number }) => {
        log("GameEventCoordinator", `[NET] undoStateChanged received: availableCount=${msg.availableCount}`);
        this.scene.events.emit("net:undoStateChanged", msg);
      }),
    );

    this.roomListeners.push(
      this.room.onMessage("undoResolved", (msg: { accepted: boolean; count: number }) => {
        log("GameEventCoordinator", `[NET] undoResolved received: accepted=${msg.accepted}, count=${msg.count}`);
        this.scene.events.emit(GameEvents.NET_UNDO_RESOLVED, msg);
      }),
    );

    this.roomListeners.push(
      this.room.onMessage("starCardsRevealed", (msg: { playerName: string; sessionId: string; cards: any[] }) => {
        this.scene.events.emit(GameEvents.NET_STAR_CARDS_REVEALED, msg);
      }),
    );

    this.roomListeners.push(
      this.room.onMessage(AST_MESSAGES.REQUEST_TARGET_SELECTION, (msg: RequestTargetSelectionMessage) => {
        log("GameEventCoordinator", "[NET] requestTargetSelection received:", msg);
        this.scene.events.emit(GameEvents.NET_TARGET_SELECTION_REQUESTED, msg);
      }),
    );

    this.roomListeners.push(
      this.room.onMessage(AST_MESSAGES.REQUEST_OPTIONAL_ABILITY, (msg: RequestOptionalAbilityMessage) => {
        log("GameEventCoordinator", "[NET] requestOptionalAbility received:", msg);
        this.scene.events.emit(GameEvents.NET_OPTIONAL_ABILITY_REQUESTED, msg);
      }),
    );

    this.roomListeners.push(
      this.room.onMessage(AST_MESSAGES.ACTION_TELEGRAPH, (msg: ActionTelegraphMessage) => {
        log("GameEventCoordinator", "[NET] actionTelegraph received:", msg);
        this.scene.events.emit(GameEvents.NET_ACTION_TELEGRAPH, msg);
      }),
    );

    this.roomListeners.push(
      this.room.onMessage(AST_MESSAGES.CLEAR_ACTION_TELEGRAPH, (msg: ClearActionTelegraphMessage) => {
        log("GameEventCoordinator", "[NET] clearActionTelegraph received:", msg);
        this.scene.events.emit(GameEvents.NET_CLEAR_ACTION_TELEGRAPH, msg);
      }),
    );

    this.roomListeners.push(
      this.room.onMessage(AST_MESSAGES.CANCEL_INTERACTION, (msg: CancelInteractionMessage) => {
        log("GameEventCoordinator", "[NET] cancelInteraction received:", msg);
        this.scene.events.emit(GameEvents.NET_CANCEL_INTERACTION, msg);
      }),
    );

    this.roomListeners.push(
      this.room.onMessage(SERVER_MESSAGES.PHASE_TRANSITION_WAITING, (msg) =>
        this.scene.events.emit(GameEvents.NET_PHASE_TRANSITION_WAITING, msg),
      ),
    );

    this.roomListeners.push(
      this.room.onMessage(SERVER_MESSAGES.PHASE_TRANSITION_PROMPT, (msg) =>
        this.scene.events.emit(GameEvents.NET_PHASE_TRANSITION_PROMPT, msg),
      ),
    );

    this.roomListeners.push(
      this.room.onMessage(SERVER_MESSAGES.PHASE_TRANSITION_RESOLVED, (msg) =>
        this.scene.events.emit(GameEvents.NET_PHASE_TRANSITION_RESOLVED, msg),
      ),
    );

    // --- State Mapping ---
    this.stateListeners.push(
      this.$(this.room.state).revealedCards.onAdd((card, index) =>
        this.scene.events.emit(GameEvents.NET_REVEALED_CARDS_ADDED, { card, index }),
      ),
    );

    this.stateListeners.push(
      this.$(this.room.state).revealedCards.onRemove(() =>
        this.scene.events.emit(GameEvents.NET_REVEALED_CARDS_REMOVED),
      ),
    );

    this.stateListeners.push(
      this.$(this.room.state).revealedSelectedCardIds.onAdd(() =>
        this.scene.events.emit(GameEvents.NET_REVEALED_SELECTION_CHANGED, {
          selectedIds: [...this.room.state.revealedSelectedCardIds],
        }),
      ),
    );

    this.stateListeners.push(
      this.$(this.room.state).revealedSelectedCardIds.onRemove(() =>
        this.scene.events.emit(GameEvents.NET_REVEALED_SELECTION_CHANGED, {
          selectedIds: [...this.room.state.revealedSelectedCardIds],
        }),
      ),
    );

    this.stateListeners.push(
      this.$(this.room.state).listen("actionTakerId", (actionTakerId) => {
        if (!actionTakerId) {
          this.scene.events.emit(GameEvents.NET_REVEALED_CARDS_REMOVED);
        }
      }),
    );

    this.stateListeners.push(
      this.$(this.room.state).onChange(() =>
        this.scene.events.emit(GameEvents.NET_STATE_CHANGED),
      ),
    );

    this.stateListeners.push(
      this.$(this.room.state).listen("winnerId", (winnerId, prev) => {
        if (winnerId) {
          // ✨ FIX: Nur emittieren, wenn ein echter Gewinner feststeht
          this.scene.events.emit("net:gameOver", { winnerId, prev });
        }
      }),
    );

    this.stateListeners.push(
      this.$(this.room.state).players.onAdd((player, sessionId) => {
        this.scene.events.emit("net:playerJoined", { player, sessionId });
        // Sub-listener for individual player changes (like connection status)
        this.stateListeners.push(
          this.$(player).onChange(() =>
            this.scene.events.emit("net:playerStateChanged", {
              player,
              sessionId,
            }),
          ),
        );
      }, true),
    );

    this.stateListeners.push(
      this.$(this.room.state).players.onRemove((player, sessionId) =>
        this.scene.events.emit("net:playerLeft", { player, sessionId }),
      ),
    );
  }

  public destroy() {
    this.roomListeners.forEach((l) => l());
    this.stateListeners.forEach((l) => (l as any).remove());
    this.roomListeners = [];
    this.stateListeners = [];
  }
}

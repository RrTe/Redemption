const logger = require("../utils/logger");
const { ActionType } = require("../../../shared/actions");
const { CardAction } = require("../../../shared/actionSchema");
const cardService = require("./cardService");
const { ZONES } = require("../../../shared/zones");
const { PHASES } = require("../../../shared/phases");
const { DrawPhaseStepService } = require("./DrawPhaseStepService");

const STARTING_HAND_SIZE = 8;

class MatchService {
  /**
   * Initializes the game state, picks a starting player, and draws starting hands.
   * @param {import('../rooms/GameRoom').GameRoom} room
   */
  static initializeGame(room) {
    if (room._gameInitialized) {
      logger.warn(
        `[MatchService] Game already initialized for room ${room.roomId}. Aborting duplicate initialization.`
      );
      return;
    }
    room._gameInitialized = true;
    room._gameStarting = false;

    const isArena = Boolean(room.state.isArenaMode ?? room.state.isSandboxMode);
    logger.info(
      `[MatchService] Initializing game for room ${room.roomId} (Mode: ${isArena ? "Arena" : "Standard"}). Locking room.`,
    );

    room.lock(); // Prevent new players from joining

    // Pick starting player randomly
    const firstPlayerIndex = Math.floor(Math.random() * room.clients.length);
    const startingClientId = room.clients[firstPlayerIndex] ? room.clients[firstPlayerIndex].sessionId : room.clients[0].sessionId;
    room.state.activePlayer = startingClientId;

    logger.info(`[MatchService] Starting player (random): ${startingClientId}`);

    // Draw hands for all players and collect Lost Souls diverted during initial draw
    const initialDivertedLostSoulIds = [];
    room.state.players.forEach((player, sessionId) => {
      const divertedIds = this._drawStartingHand(room, player, sessionId);
      if (Array.isArray(divertedIds) && divertedIds.length > 0) {
        initialDivertedLostSoulIds.push(...divertedIds);
      }
    });

    // Set initial turn, round, starting player, and phase
    room.state.startingPlayerId = startingClientId;
    room.state.round = 1;
    const firstPlayer = room.state.players.get(room.state.activePlayer);
    if (firstPlayer) {
      firstPlayer.turn = 1;
      room.broadcastGameLog(`Game started! ${firstPlayer.name} is the starting player.`);
    }
    room.state.currentPhase = PHASES.DRAW;
    try {
      const { ChronicleHistoryService } = require("./ChronicleHistoryService");
      ChronicleHistoryService.syncPhaseMeta(room);
    } catch (_e) {}

    logger.info(
      `[MatchService] Initialization complete. Starting player: ${startingClientId}, Round: 1, Phase: ${room.state.currentPhase}, Mode: ${isArena ? "Arena" : "Standard"}`,
    );

    // ✨ Coordinated Draw Phase sequence for game start (Turn 1)
    if (!isArena) {
      DrawPhaseStepService.startInitialSequence(room, {
        drawnLostSoulIds: initialDivertedLostSoulIds,
      });
    } else {
      logger.info(
        `[MatchService] Arena mode active: bypassing automated DrawPhaseStepService sequence.`
      );
      room.state.drawStep = "completed";
    }
  }

  /**
   * Handles player ready signal and starts the game if all players are ready.
   */
  static handlePlayerReady(room, client) {
    room.readyClients.add(client.sessionId);
    const player = room.state.players.get(client.sessionId);
    if (player) player.ready = true;

    if (room.chatHistory.length > 0) {
      client.send("chatHistory", room.chatHistory);
    }

    if (room.state.currentPhase || room._gameInitialized) {
      const RoomLifecycleService = require("./RoomLifecycleService");
      RoomLifecycleService.resendPendingPrompts(room, client);
    } else if (
      !room._gameStarting &&
      room.clients.length === room.maxClients &&
      room.readyClients.size === room.maxClients
    ) {
      room._gameStarting = true;
      room.clock.setTimeout(() => MatchService.initializeGame(room), 500);
    }
  }

  /**
   * Ends the game and handles cleanup.
   */
  static endGame(room, winnerId, loserId, reason) {
    if (!room?.state || room.state.winnerId) return;

    room.state.winnerId = winnerId;
    room.state.gameOverReason = reason;
    room._pendingBattleResolution = null;
    room.pendingPhaseTransition = null;

    const winner = room.state.players.get(winnerId);
    if (winner && typeof room.broadcastGameLog === "function") {
      room.broadcastGameLog(`${winner.name} has won the game!`);
    }

    logger.info(`[GAME OVER] Winner: ${winnerId}, Loser: ${loserId || "unknown"}, Reason: ${reason}`);
    try {
      const { TelemetryService } = require("./TelemetryService");
      TelemetryService.recordEvent(room, {
        actor: winnerId || "",
        action: "game_over",
        targets: loserId ? [loserId] : [],
        outcome: String(reason || "win"),
      });
    } catch (_e) {}
    if (typeof room.lock === "function") {
      room.lock();
    }

    // Safety auto-cleanup after 10 minutes of inactivity if players stay on game over screen
    if (room.clock && typeof room.clock.setTimeout === "function") {
      room.clock.setTimeout(() => {
        if (room.state.winnerId) {
          logger.info(`[MatchService] Disposing ended room after safety timeout: ${room.roomId}`);
          room
            .disconnect()
            .catch((e) => logger.error("[MatchService] Disconnect error:", e));
        }
      }, 10 * 60 * 1000);
    }
  }

  /**
   * Internal helper to draw the starting hand for a specific player.
   * @private
   */
  static _drawStartingHand(room, player, sessionId) {
    try {
      logger.debug(
        `[MatchService] Drawing starting hand for ${player.name} (${sessionId})`,
      );

      const result = cardService.moveCard(
        player,
        room.state,
        room.cardLookup,
        ZONES.DECK,
        ZONES.HAND,
        0, // index (ignored for deck draw)
        STARTING_HAND_SIZE,
      );

      const movedCards = result.movedCards || [];

      if (movedCards.length > 0) {
        const cardIds = movedCards.map((c) => c.id);

        const client = room.clients.find((c) => c.sessionId === sessionId);

        if (client) {
          client.send("cardsDrawn", { cardIds });
        }

        // ✨ NEU: Star-Fähigkeit für gezogene Star-Karten in der Start-Hand aktivieren
        movedCards.forEach(card => {
          if (card.IsStarCard || (card.Class && (card.Class.includes("Star") || card.Class.includes("star")))) {
            const action = new CardAction();
            action.id = `star_${Date.now()}_${card.id}`;
            action.type = ActionType.ACTIVATE_STAR_ABILITY;
            action.description = "Activate Star Ability";
            action.isMandatory = false;
            
            // ✨ FIX: Verwende zentrale Hilfsmethode
            cardService.addAvailableAction(room.state, card, action);
          }
        });

        // Correct log for initial game setup
        room.broadcastGameLog(`${player.name} draws their starting hand.`);
      }
      return Array.isArray(result?.divertedCards)
        ? result.divertedCards.map((c) => c?.id).filter(Boolean)
        : [];
    } catch (err) {
      logger.error(
        `[MatchService] Error drawing hand for player ${sessionId}:`,
        err,
      );
      return [];
    }
  }

  /**
   * Handles automatic counter reduction and due set-aside card return during Upkeep phase.
   * @param {import('../rooms/GameRoom').GameRoom} room
   * @returns {Array<object>} Cards returned from Set-Aside this upkeep.
   */
  static handleUpkeepPhase(room) {
    if (!room?.state || !room?.cardLookup) return [];
    const activePlayerId = room.state.activePlayer;
    logger.debug(
      `[MatchService] Processing Upkeep Phase for player ${activePlayerId}`,
    );
    const returnedSetAsideCards = [];

    for (const card of Array.from(room.cardLookup.values())) {
      // Only reduce counters on cards controlled by the active player
      if (card.controllerId !== activePlayerId) continue;

      let returnedFromSetAside = false;
      let expiredFromPoison = false;
      let expiredFromDisease = false;
      const hasSetAsideCounter = Boolean(card.counters?.has?.("setaside"));

      if (card.counters && card.counters.size > 0) {
        const keys = Array.from(card.counters.keys());
        for (const key of keys) {
          if (key === "paralyze" && card._paralyzePermanent) continue;
          const val = card.counters.get(key);
          const newVal = val - 1;
          if (newVal <= 0) {
            card.counters.delete(key);
            if (key === "setaside") {
              card.isSetAside = false;
              card.setAsideRounds = 0;
              returnedFromSetAside = true;
            } else if (key === "poison") {
              card.isPoisoned = false;
              expiredFromPoison = true;
            } else if (key === "disease") {
              card.isDiseased = false;
              expiredFromDisease = true;
            } else if (key === "paralyze") {
              card.isParalyzed = false;
              card.paralyzeRounds = 0;
              card._paralyzeDuration = "";
            }
          } else {
            card.counters.set(key, newVal);
            if (key === "setaside") {
              card.setAsideRounds = newVal;
            } else if (key === "paralyze") {
              card.paralyzeRounds = newVal;
            }
          }
        }
      }

      // Discard character when final poison or disease counter expires unless protected/immune (REG p. 62-63, 76-77)
      if ((expiredFromPoison || expiredFromDisease) && !card.isProtected && !card.isImmune) {
        const fromZone = card.zone;
        const inPlayForExpiry =
          fromZone === ZONES.TERRITORY ||
          fromZone === ZONES.BATTLEFIELD ||
          fromZone === ZONES.SET_ASIDE;
        if (inPlayForExpiry) {
          const ownerPlayer = room.state.players?.get(card.controllerId || card.originalOwnerId || card.ownerId);
          if (ownerPlayer) {
            cardService.moveCard(
              ownerPlayer,
              room.state,
              room.cardLookup,
              fromZone,
              ZONES.DISCARD,
              card.id,
              1,
              { targetPlayerId: card.originalOwnerId || ownerPlayer.sessionId },
              "",
              "",
              { isAbilityAction: true },
            );
            if (typeof room.broadcastGameLog === "function") {
              const cause = expiredFromPoison ? "poison" : "disease";
              room.broadcastGameLog(`${card.Name || "Character"} expires from ${cause} and is discarded.`);
            }
          }
        }
      }

      if (!hasSetAsideCounter && (card.zone === ZONES.SET_ASIDE || card.isSetAside) && Number(card.setAsideRounds) > 0) {
        const newRounds = Number(card.setAsideRounds) - 1;
        card.setAsideRounds = Math.max(0, newRounds);
        if (newRounds <= 0) {
          card.isSetAside = false;
          returnedFromSetAside = true;
        }
      }

      if (returnedFromSetAside) {
        if (card.zone === ZONES.SET_ASIDE) {
          const ownerPlayer = room.state.players?.get(card.controllerId || card.ownerId);
          if (ownerPlayer) {
            cardService.moveCard(
              ownerPlayer,
              room.state,
              room.cardLookup,
              ZONES.SET_ASIDE,
              ZONES.TERRITORY,
              card.id,
              1,
              { targetPlayerId: ownerPlayer.sessionId },
              "",
              "",
              { isAbilityAction: true },
            );
          }
        }
        returnedSetAsideCards.push(card);
      }
    }

    if (returnedSetAsideCards.length > 0) {
      if (typeof room.broadcastGameLog === "function") {
        const { formatCardLink } = require("../utils/gameLogFormatter");
        const names = returnedSetAsideCards.map((c) => formatCardLink(c)).join(", ");
        room.broadcastGameLog(`${names} returned from Set-Aside.`);
      }
      const { TriggeredEffectService } = require("./TriggeredEffectService");
      const { AST_TRIGGER_EVENTS } = require("../../../shared/astConstants");
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_RETURN_FROM_SET_ASIDE, {
        subjectCards: returnedSetAsideCards,
        extraSourceCards: returnedSetAsideCards,
      });
    }

    return returnedSetAsideCards;
  }
}

module.exports = MatchService;

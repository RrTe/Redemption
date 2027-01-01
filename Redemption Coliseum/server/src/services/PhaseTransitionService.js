const { PHASES } = require("../../../shared/phases");
const { ALL_ZONES, ZONES } = require("../../../shared/zones");
const { ActionType } = require("../../../shared/actions");
const { CardAction } = require("../../../shared/actionSchema");
const MatchService = require("./MatchService");
const { DrawPhaseStepService } = require("./DrawPhaseStepService");
const { EffectChronicleService } = require("./EffectChronicleService");
const { BattleService } = require("./BattleService");
const { PhasePlayTracker } = require("./PhasePlayTracker");
const { SearchTracker } = require("./SearchTracker");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const { BattleEntryTracker } = require("../../../shared/rules/BattleEntryTracker");
const logger = require("../utils/logger");

/**
 * Service orchestrating bilateral phase transitions and phase advancement logic.
 */
class PhaseTransitionService {
  /**
   * Computes the subsequent phase in the turn cycle.
   *
   * @param {string} currentPhase Current game phase.
   * @returns {string} The next turn phase.
   */
  static getNextPhase(currentPhase) {
    const phaseOrder = Object.values(PHASES);
    const currentIndex = phaseOrder.indexOf(currentPhase);
    if (currentIndex === -1 || currentIndex === phaseOrder.length - 1) {
      return PHASES.DRAW;
    }
    return phaseOrder[currentIndex + 1];
  }

  /**
   * Executes Battle Resolution (in Standard Mode when leaving Battle Phase) and advances the phase.
   *
   * @param {any} room The Colyseus GameRoom instance.
   * @param {any} state The RoomState schema.
   * @param {any} player The active PlayerState triggering progression.
   */
  static executePhaseAdvance(room, state, player) {
    if (!room || !state || state.winnerId) return;

    const isArena = Boolean(state.isArenaMode ?? state.isSandboxMode);
    if (!isArena && state.currentPhase === PHASES.BATTLE) {
      const { BattleResolutionService } = require("./BattleResolutionService");
      BattleResolutionService.resolveBattleAndAdvance(room, state, player, () => {
        this.completePhaseAdvance(room, state, player);
      });
      return;
    }

    if (!isArena && state.currentPhase === PHASES.DISCARD) {
      const { TriggeredEffectService } = require("./TriggeredEffectService");
      const { AST_TRIGGER_EVENTS } = require("../../../shared/astConstants");
      const res = TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.END_OF_TURN, {
        onComplete: () => this.completePhaseAdvance(room, state, player),
      });
      if (res.flushed > 0) return;
    }

    this.completePhaseAdvance(room, state, player);
  }

  /**
   * Executes the actual phase transition and associated board resets.
   *
   * @param {any} room The Colyseus GameRoom instance.
   * @param {any} state The RoomState schema.
   * @param {any} player The active PlayerState triggering progression.
   */
  static completePhaseAdvance(room, state, player) {
    let result = null;
    try {
      // Clear all transient card actions across all player zones before phase switch
      const playerZones = ALL_ZONES.filter((z) => z !== ZONES.BATTLEFIELD);
      state.players.forEach((p) => {
        playerZones.forEach((zone) => {
          if (p[zone]) {
            p[zone].forEach((card) => {
              if (card.availableActions && card.availableActions.length > 0) {
                card.availableActions.splice(0, card.availableActions.length);
              }
            });
          }
        });
      });

      const prevActivePlayer = state.activePlayer;
      const prevPhase = state.currentPhase;
      const prevRound = state.round;

      // Delegate phase calculation to room phaseService (honor pending Begin a New Phase request)
      if (state._pendingBeginNewPhase && prevPhase === PHASES.BATTLE) {
        const pendingPhase = state._pendingBeginNewPhase;
        state._pendingBeginNewPhase = null;
        state.currentPhase = pendingPhase.targetPhase;
        state._battleRestriction = pendingPhase.battleRestriction || "";
        result = { movedCards: [], logEntry: `Beginning new ${pendingPhase.targetPhase} phase.` };
      } else {
        result = room.phaseService.advancePhase(
          state,
          player,
          room.clients,
          room.cardLookup,
        );
      }

      const isNewTurn =
        state.activePlayer !== prevActivePlayer ||
        (state.currentPhase === PHASES.DRAW && prevPhase !== PHASES.DRAW);
      if (isNewTurn) {
        room._turnPlayedEnhancements = {};
        state._turnPlayedTerritoryEnhancements = {};
        SearchTracker.resetTurn(room);
        AbilityActivationTracker.resetTurn(state);
        BattleEntryTracker.resetTurn(state, room.cardLookup);
        const { NegateSuppressionService } = require("./NegateSuppressionService");
        const { RestrictService } = require("./RestrictService");
        const { PreventService } = require("./PreventService");
        const { ProtectionStatusService } = require("./ProtectionStatusService");
        const { GainHandler } = require("../ast/handlers/GainHandler");
        const { FirstStrikeHandler } = require("../ast/handlers/FirstStrikeHandler");
        const { ParalyzeHandler } = require("../ast/handlers/ParalyzeHandler");
        const { SiteAccessHandler } = require("../ast/handlers/SiteAccessHandler");
        const { UseOtherEnhancementsHandler } = require("../ast/handlers/UseOtherEnhancementsHandler");
        const { TauntHandler } = require("../ast/handlers/TauntHandler");
        const { CopyHandler } = require("../ast/handlers/CopyHandler");
        NegateSuppressionService.onTurnEnd(room);
        RestrictService.onTurnEnd(room);
        PreventService.onTurnEnd(room);
        ProtectionStatusService.onTurnEnd(room);
        GainHandler.expireGrantedModifiers(room, ["this_turn", "until_end_of_phase"]);
        FirstStrikeHandler.expireFirstStrike(room, ["this_turn", "until_end_of_phase", "until_end_of_battle"]);
        ParalyzeHandler.expireParalyzeEffects(room, ["this_turn", "until_end_of_phase", "until_end_of_battle"]);
        SiteAccessHandler.expireSiteAccess(room, ["this_turn", "until_end_of_phase", "until_end_of_battle"]);
        UseOtherEnhancementsHandler.expireEffects(room, ["this_turn", "until_end_of_phase", "until_end_of_battle"]);
        TauntHandler.expireTauntEffects(room, ["this_turn", "until_end_of_phase", "until_end_of_battle"]);
        CopyHandler.expireCopyEffects(room, ["this_turn", "until_end_of_phase", "until_end_of_battle"]);
      }
      if (state.round !== prevRound) {
        AbilityActivationTracker.resetRound(state);
        const { NegateSuppressionService } = require("./NegateSuppressionService");
        const { RestrictService } = require("./RestrictService");
        const { PreventService } = require("./PreventService");
        const { ProtectionStatusService } = require("./ProtectionStatusService");
        NegateSuppressionService.onRoundAdvance(room);
        RestrictService.onRoundAdvance(room);
        PreventService.onRoundAdvance(room);
        ProtectionStatusService.onRoundAdvance(room);
      }
      if (state.currentPhase !== prevPhase || state.activePlayer !== prevActivePlayer) {
        PhasePlayTracker.resetPhase(room);
        SearchTracker.resetPhase(room);
        const { RestrictService } = require("./RestrictService");
        const { PreventService } = require("./PreventService");
        const { GainHandler } = require("../ast/handlers/GainHandler");
        const { FirstStrikeHandler } = require("../ast/handlers/FirstStrikeHandler");
        const { ParalyzeHandler } = require("../ast/handlers/ParalyzeHandler");
        const { SiteAccessHandler } = require("../ast/handlers/SiteAccessHandler");
        const { UseOtherEnhancementsHandler } = require("../ast/handlers/UseOtherEnhancementsHandler");
        const { TauntHandler } = require("../ast/handlers/TauntHandler");
        const { CopyHandler } = require("../ast/handlers/CopyHandler");
        const { NegateSuppressionService } = require("./NegateSuppressionService");
        const { NegateStatusService } = require("./NegateStatusService");
        const { ProtectionStatusService } = require("./ProtectionStatusService");
        const { AbilityExecutionLedger } = require("./AbilityExecutionLedger");
        RestrictService.onPhaseEnd(room);
        PreventService.onPhaseEnd(room);
        GainHandler.expireGrantedModifiers(room, ["until_end_of_phase"]);
        FirstStrikeHandler.expireFirstStrike(room, ["until_end_of_phase", "until_end_of_battle"]);
        ParalyzeHandler.expireParalyzeEffects(room, ["until_end_of_phase", "until_end_of_battle"]);
        SiteAccessHandler.expireSiteAccess(room, ["until_end_of_phase", "until_end_of_battle"]);
        UseOtherEnhancementsHandler.expireEffects(room, ["until_end_of_phase", "until_end_of_battle"]);
        TauntHandler.expireTauntEffects(room, ["until_end_of_phase", "until_end_of_battle"]);
        CopyHandler.expireCopyEffects(room, ["until_end_of_phase", "until_end_of_battle"]);
        NegateSuppressionService.onPhaseEnd(room);
        const { BattleNextCardInterceptorService } = require("./BattleNextCardInterceptorService");
        BattleNextCardInterceptorService.clearAll(room);
        ProtectionStatusService.onPhaseEnd(room);
        AbilityExecutionLedger.advancePhase(room);
        NegateStatusService.sync(room);
        ProtectionStatusService.sync(room);
        state.phaseHoldPlayerId = "";
        room._heldPhaseTransition = null;
      }

      // Reset undo stack and archive chronicle history
      if (room.undoManager) {
        room.undoManager.clear();
      }
      const { ChronicleHistoryService } = require("./ChronicleHistoryService");
      EffectChronicleService.purgeHistory(room);
      ChronicleHistoryService.syncPhaseMeta(room);

      // Decrement upkeep counters
      if (state.currentPhase === PHASES.UPKEEP) {
        MatchService.handleUpkeepPhase(room);
      }

      // Update Battle state & tracker upon phase transition
      if (state.currentPhase === PHASES.BATTLE) {
        BattleService.recalculate(room);
      } else {
        BattleService.reset(room);
      }

      this._emitPhaseEntryTriggers(room, state, {
        isNewTurn,
        movedCards: result?.movedCards || [],
      });

      if (result) {
        this.handlePhaseDraw(room, state, result, player);
      }
    } catch (err) {
      logger.error("[PhaseTransitionService] Critical error advancing phase:", err);
    }
  }

  /**
   * Emits turn-start and phase-entry triggered abilities in non-Arena mode.
   *
   * @param {any} room GameRoom instance.
   * @param {any} state RoomState schema.
   * @param {{ isNewTurn: boolean, movedCards: Array<any> }} meta Transition metadata.
   * @private
   */
  static _emitPhaseEntryTriggers(room, state, { isNewTurn, movedCards }) {
    const isArena = Boolean(state?.isArenaMode ?? state?.isSandboxMode);
    if (isArena) return;

    const { TriggeredEffectService } = require("./TriggeredEffectService");
    const { AST_TRIGGER_EVENTS } = require("../../../shared/astConstants");
    const activeId = state.activePlayer;

    if (isNewTurn) {
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_TURN_START, {
        controllerFilter: activeId,
      });
    }

    const phaseEventMap = {
      [PHASES.DRAW]: AST_TRIGGER_EVENTS.DRAW_PHASE,
      [PHASES.UPKEEP]: AST_TRIGGER_EVENTS.UPKEEP,
      [PHASES.PREP]: AST_TRIGGER_EVENTS.PREPARATION_PHASE,
      [PHASES.DISCARD]: AST_TRIGGER_EVENTS.DISCARD_PHASE,
    };
    const phaseEvent = phaseEventMap[state.currentPhase];
    if (phaseEvent) {
      const ctx = { controllerFilter: activeId };
      if (state.currentPhase === PHASES.DRAW && movedCards.length > 0) {
        ctx.subjectCards = movedCards;
      }
      TriggeredEffectService.emitEvent(room, phaseEvent, ctx);
    }

    if (state.currentPhase === PHASES.UPKEEP && activeId) {
      const activePlayer = state.players?.get?.(activeId);
      if (activePlayer) {
        const { TerritoryPlayTriggerService } = require("./TerritoryPlayTriggerService");
        TerritoryPlayTriggerService.emitUpkeepArtifactImmediateAbilities(room, activePlayer);
      }
    }
  }

  /**
   * Handles card distribution, logs, and Star triggers for draw phases.
   *
   * @param {any} room GameRoom instance.
   * @param {any} state RoomState schema.
   * @param {any} result Result object from phase advance.
   * @param {any} player Active player schema.
   */
  static handlePhaseDraw(room, state, result, player) {
    const movedCards = result.movedCards || [];
    if (movedCards.length > 0) {
      const receivingClient = room.clients.find(
        (c) => c.sessionId === state.activePlayer,
      );
      if (receivingClient) {
        receivingClient.send("cardsDrawn", {
          cardIds: movedCards.map((c) => c.id),
        });
      }

      if (state.currentPhase === PHASES.DRAW) {
        movedCards.forEach((card) => {
          if (
            card.IsStarCard ||
            (card.Class && (card.Class.includes("Star") || card.Class.includes("star")))
          ) {
            const action = new CardAction();
            action.id = `star_${Date.now()}_${card.id}`;
            action.type = ActionType.ACTIVATE_STAR_ABILITY;
            action.description = "Activate Star Ability";
            action.isMandatory = false;

            const cardService = require("./cardService");
            cardService.addAvailableAction(state, card, action);
          }
        });
      }
    }

    if (result.logEntry) {
      room.broadcastGameLog(result.logEntry);
    }

    if (state.currentPhase === PHASES.DRAW) {
      const isArena = Boolean(state.isArenaMode ?? state.isSandboxMode);
      if (!isArena) {
        const drawnLostSoulIds = Array.isArray(result?.divertedCards)
          ? result.divertedCards.map((c) => c?.id).filter(Boolean)
          : [];
        DrawPhaseStepService.startTurnDrawSequence(room, { drawnLostSoulIds });
      } else {
        logger.info(
          `[PhaseTransitionService] Arena mode active: bypassing DrawPhaseStepService turn sequence.`
        );
        state.drawStep = "completed";
      }
    }
  }
}

module.exports = { PhaseTransitionService };

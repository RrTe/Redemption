// server/src/services/DrawPhaseStepService.js
const logger = require("../utils/logger");
const { DRAW_STEPS, PHASES } = require("../../../shared/phases");
const { ActionType } = require("../../../shared/actions");
const { ZONES } = require("../../../shared/zones");

/**
 * Service to orchestrate the sequential resolution flow for Star Cards
 * and Lost Souls during the Draw Phase.
 */
class DrawPhaseStepService {
  /**
   * Starts the 4-step sequence for initial game setup (Turn 1 / game start).
   * Sequence: ACTIVE_STARS -> OPPONENT_STARS -> ACTIVE_SOULS -> OPPONENT_SOULS -> COMPLETED.
   * @param {import('../rooms/GameRoom').GameRoom} room
   * @param {{ drawnLostSoulIds?: string[] }} [options={}]
   */
  static startInitialSequence(room, options = {}) {
    room._drawSequencePlan = [
      DRAW_STEPS.ACTIVE_STARS,
      DRAW_STEPS.OPPONENT_STARS,
      DRAW_STEPS.ACTIVE_SOULS,
      DRAW_STEPS.OPPONENT_SOULS,
    ];
    room._drawSequenceIndex = 0;
    room._drawStepLostSoulIds = Array.isArray(options?.drawnLostSoulIds)
      ? new Set(options.drawnLostSoulIds)
      : null;
    room._pendingChainedLostSouls = new Map();
    room._isMidTurnDrawSequence = false;
    this._executeCurrentStep(room);
  }

  /**
   * Starts the 2-step sequence for regular turns.
   * Sequence: ACTIVE_STARS -> ACTIVE_SOULS -> COMPLETED.
   * @param {import('../rooms/GameRoom').GameRoom} room
   * @param {{ drawnLostSoulIds?: string[] }} [options={}]
   */
  static startTurnDrawSequence(room, options = {}) {
    room._drawSequencePlan = [
      DRAW_STEPS.ACTIVE_STARS,
      DRAW_STEPS.ACTIVE_SOULS,
    ];
    room._drawSequenceIndex = 0;
    room._drawStepLostSoulIds = Array.isArray(options?.drawnLostSoulIds)
      ? new Set(options.drawnLostSoulIds)
      : null;
    room._pendingChainedLostSouls = new Map();
    room._isMidTurnDrawSequence = false;
    this._executeCurrentStep(room);
  }

  /**
   * Starts a single-step Lost Soul activation ordering sequence mid-turn when 2+ Lost Souls
   * are drawn simultaneously via a card effect outside the Draw Phase.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {string} playerId Player who drew the Lost Souls.
   * @param {string[]} drawnLostSoulIds IDs of the newly drawn Lost Souls.
   */
  static startMidTurnLostSoulSequence(room, playerId, drawnLostSoulIds) {
    if (!room || !playerId || !Array.isArray(drawnLostSoulIds) || drawnLostSoulIds.length === 0) {
      return;
    }
    const step =
      playerId === room.state?.activePlayer ? DRAW_STEPS.ACTIVE_SOULS : DRAW_STEPS.OPPONENT_SOULS;
    room._drawSequencePlan = [step];
    room._drawSequenceIndex = 0;
    room._drawStepLostSoulIds = new Set(drawnLostSoulIds);
    room._pendingChainedLostSouls = new Map();
    room._isMidTurnDrawSequence = true;
    if (typeof room._chronicleOnComplete === "function") {
      room._midTurnSavedOnComplete = room._chronicleOnComplete;
      room._chronicleOnComplete = null;
    }
    this._executeCurrentStep(room);
  }

  /**
   * Returns true while a Draw Phase or Mid-Turn Lost Soul ordering sequence is active.
   * @param {import('../rooms/GameRoom').GameRoom} room
   * @returns {boolean}
   */
  static isSequenceActive(room) {
    return Boolean(Array.isArray(room?._drawSequencePlan) && room._drawSequencePlan.length > 0);
  }

  /**
   * Registers newly drawn Lost Souls so they receive a fresh ordering round
   * before the active Draw / Lost-Soul sequence completes.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room
   * @param {string} playerId
   * @param {string[]} lostSoulIds
   */
  static registerChainedLostSouls(room, playerId, lostSoulIds) {
    if (!room || !playerId || !Array.isArray(lostSoulIds) || lostSoulIds.length === 0) {
      return;
    }
    if (!(room._pendingChainedLostSouls instanceof Map)) {
      room._pendingChainedLostSouls = new Map();
    }
    let set = room._pendingChainedLostSouls.get(playerId);
    if (!set) {
      set = new Set();
      room._pendingChainedLostSouls.set(playerId, set);
    }
    for (const id of lostSoulIds) {
      if (id) set.add(id);
    }
  }

  /**
   * Consumes pending chained Lost Soul IDs for a player, keeping only unactivated souls
   * currently in that player's Land of Bondage with an executable ACTIVATE_ABILITY action.
   * @private
   */
  static _consumePendingChainedSoulsForPlayer(room, playerId) {
    if (!room || !playerId || !(room._pendingChainedLostSouls instanceof Map)) return [];
    const pendingSet = room._pendingChainedLostSouls.get(playerId);
    if (!pendingSet || pendingSet.size === 0) return [];
    room._pendingChainedLostSouls.delete(playerId);

    const player = room.state?.players?.get(playerId);
    const landOfBondage = player ? (player[ZONES.LAND_OF_BONDAGE] || player.landOfBondage || []) : [];
    const validIds = [];
    for (const card of landOfBondage) {
      if (!card || !pendingSet.has(card.id) || card._lostSoulActivated) continue;
      if (card.availableActions?.some((a) => a.type === ActionType.ACTIVATE_ABILITY)) {
        validIds.push(card.id);
      }
    }
    return validIds;
  }

  /**
   * Advances to the next sub-step in the planned sequence.
   * @param {import('../rooms/GameRoom').GameRoom} room
   */
  static advanceStep(room) {
    if (room.state.activeSequenceCardIds) {
      room.state.activeSequenceCardIds.splice(0, room.state.activeSequenceCardIds.length);
    }

    if (!room._drawSequencePlan) {
      this._completeSequence(room);
      return;
    }

    const currentStep = room._drawSequencePlan[room._drawSequenceIndex];
    const isSoulStep =
      currentStep === DRAW_STEPS.ACTIVE_SOULS || currentStep === DRAW_STEPS.OPPONENT_SOULS;
    if (isSoulStep) {
      const currentPlayerId = this._getTargetPlayerId(room, currentStep);
      const chainedForCurrent = this._consumePendingChainedSoulsForPlayer(room, currentPlayerId);
      if (chainedForCurrent.length > 0) {
        room._drawStepLostSoulIds = new Set(chainedForCurrent);
        this._executeCurrentStep(room);
        return;
      }
    }

    room._drawSequenceIndex = (room._drawSequenceIndex || 0) + 1;
    if (room._drawSequenceIndex >= room._drawSequencePlan.length) {
      const nextStep = this._findNextPendingChainedSoulStep(room);
      if (nextStep) {
        room._drawSequencePlan.push(nextStep.step);
        room._drawStepLostSoulIds = new Set(nextStep.soulIds);
        this._executeCurrentStep(room);
        return;
      }
      this._completeSequence(room);
    } else {
      this._executeCurrentStep(room);
    }
  }

  /** @private */
  static _findNextPendingChainedSoulStep(room) {
    if (!room?.state?.players || !(room._pendingChainedLostSouls instanceof Map)) return null;
    const activePlayerId = room.state.activePlayer;
    const orderedCandidates = [
      { playerId: activePlayerId, step: DRAW_STEPS.ACTIVE_SOULS },
    ];
    for (const [sessionId] of room.state.players.entries()) {
      if (sessionId !== activePlayerId) {
        orderedCandidates.push({ playerId: sessionId, step: DRAW_STEPS.OPPONENT_SOULS });
      }
    }
    for (const candidate of orderedCandidates) {
      if (!candidate.playerId) continue;
      const soulIds = this._consumePendingChainedSoulsForPlayer(room, candidate.playerId);
      if (soulIds.length > 0) {
        return { step: candidate.step, soulIds };
      }
    }
    return null;
  }

  /**
   * Internal runner for the current sub-step. Automatically skips if player has 0 eligible cards.
   * @private
   */
  static _executeCurrentStep(room) {
    const step = room._drawSequencePlan[room._drawSequenceIndex];
    const targetPlayerId = this._getTargetPlayerId(room, step);
    const player = targetPlayerId ? room.state.players.get(targetPlayerId) : null;

    if (!player) {
      logger.warn(`[DrawPhaseStepService] Player not found for step '${step}'. Advancing.`);
      this.advanceStep(room);
      return;
    }

    // Merge any chained Lost Souls drawn during earlier steps (e.g., Star abilities) for this player
    if (step === DRAW_STEPS.ACTIVE_SOULS || step === DRAW_STEPS.OPPONENT_SOULS) {
      const pendingForPlayer = this._consumePendingChainedSoulsForPlayer(room, targetPlayerId);
      if (pendingForPlayer.length > 0) {
        if (!(room._drawStepLostSoulIds instanceof Set)) {
          room._drawStepLostSoulIds = new Set();
        }
        for (const id of pendingForPlayer) {
          room._drawStepLostSoulIds.add(id);
        }
      }
    }

    const eligibleCards = this.getEligibleCards(room, step, player);

    // Auto-skip if player has no actionable cards
    if (eligibleCards.length === 0) {
      logger.debug(`[DrawPhaseStepService] Player ${player.name} (${targetPlayerId}) has 0 cards for '${step}'. Auto-skipping.`);
      this.advanceStep(room);
      return;
    }

    // Set state for active sub-step
    room.state.drawStep = step;
    room.state.priorityPlayerId = targetPlayerId;

    logger.info(
      `[DrawPhaseStepService] Active step: '${step}' for player ${player.name} (${targetPlayerId}) with ${eligibleCards.length} eligible cards.`
    );
  }

  /**
   * Evaluates eligible cards for a given player and sub-step.
   * @param {any} room
   * @param {string} step
   * @param {any} player
   * @returns {any[]}
   */
  static getEligibleCards(room, step, player) {
    if (!player) return [];

    if (step === DRAW_STEPS.ACTIVE_STARS || step === DRAW_STEPS.OPPONENT_STARS) {
      const hand = player.hand || [];
      return hand.filter(card => {
        if (!card.availableActions || card.availableActions.length === 0) return false;
        return card.availableActions.some(
          a => a.type === ActionType.ACTIVATE_STAR_ABILITY ||
               (a.type === ActionType.ACTIVATE_ABILITY && (card.IsStarCard || (card.Class && (card.Class.includes("Star") || card.Class.includes("star")))))
        );
      });
    }

    if (step === DRAW_STEPS.ACTIVE_SOULS || step === DRAW_STEPS.OPPONENT_SOULS) {
      const landOfBondage = player[ZONES.LAND_OF_BONDAGE] || player.landOfBondage || [];
      const batchSoulIds = room?._drawStepLostSoulIds instanceof Set ? room._drawStepLostSoulIds : null;
      return landOfBondage.filter(card => {
        if (card._lostSoulActivated) return false;
        if (batchSoulIds && !batchSoulIds.has(card.id)) return false;
        if (!card.availableActions || card.availableActions.length === 0) return false;
        return card.availableActions.some(a => a.type === ActionType.ACTIVATE_ABILITY);
      });
    }

    return [];
  }

  /**
   * Completes the sequence and returns the game to normal DRAW phase state.
   * @private
   */
  static _completeSequence(room) {
    room.state.drawStep = DRAW_STEPS.NONE;
    room.state.priorityPlayerId = "";
    if (room.state.activeSequenceCardIds) {
      room.state.activeSequenceCardIds.splice(0, room.state.activeSequenceCardIds.length);
    }
    const isMidTurn = Boolean(room._isMidTurnDrawSequence);
    const savedOnComplete = room._midTurnSavedOnComplete;
    room._drawSequencePlan = null;
    room._drawSequenceIndex = 0;
    room._drawStepLostSoulIds = null;
    room._pendingChainedLostSouls = null;
    room._isMidTurnDrawSequence = false;
    room._midTurnSavedOnComplete = null;
    logger.info("[DrawPhaseStepService] Draw sequence completed.");

    if (typeof savedOnComplete === "function") {
      savedOnComplete(room);
    }

    if (!isMidTurn && room.state?.currentPhase === PHASES.DRAW) {
      const { TriggeredEffectService } = require("./TriggeredEffectService");
      const { AST_TRIGGER_EVENTS } = require("../../../shared/astConstants");
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.AFTER_DRAW_PHASE, {
        controllerFilter: room.state.activePlayer,
      });
    }
  }

  /**
   * Resolves the target player sessionId for a given sub-step.
   * @private
   */
  static _getTargetPlayerId(room, step) {
    const activePlayerId = room.state.activePlayer;

    if (step === DRAW_STEPS.ACTIVE_STARS || step === DRAW_STEPS.ACTIVE_SOULS) {
      return activePlayerId;
    }

    if (step === DRAW_STEPS.OPPONENT_STARS || step === DRAW_STEPS.OPPONENT_SOULS) {
      for (const [sessionId] of room.state.players.entries()) {
        if (sessionId !== activePlayerId) {
          return sessionId;
        }
      }
    }

    return null;
  }
}

module.exports = { DrawPhaseStepService };

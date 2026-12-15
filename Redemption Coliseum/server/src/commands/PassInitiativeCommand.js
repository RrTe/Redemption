const { BaseCommand } = require("./BaseCommand");
const { PHASES } = require("../../../shared/phases");
const { BATTLE_STATE_REASON } = require("../../../shared/battleConstants");
const { BattleService } = require("../services/BattleService");
const { PhaseTransitionService } = require("../services/PhaseTransitionService");
const { SpecialInitiativeService } = require("../services/SpecialInitiativeService");
const { ChronicleRollbackService } = require("../services/ChronicleRollbackService");
const logger = require("../utils/logger");

/**
 * Command triggered when a player clicks 'Pass' on the BattleHUD to pass
 * a Phase Priority Hold, Unblocked Battle block window, Special Initiative,
 * or normal Battle Initiative.
 */
class PassInitiativeCommand extends BaseCommand {
  constructor(room, client) {
    super(room, client);
    this._mode = "";
    this._prevOverride = "";
    this._prevConsecutivePasses = 0;
    this._prevPhaseHoldPlayerId = "";
    this._prevHeldPhaseTransition = null;
    this.chronicleTx = null;
    this._undone = false;
  }

  execute() {
    if (this.state?.winnerId) return;

    const player = this.state.players.get(this.client.sessionId);
    if (!player) return;

    const inBattle = this.state.currentPhase === PHASES.BATTLE && Boolean(this.state.battle);
    const hasActiveSpecialInitiative =
      inBattle && this.state.battle.specialInitiativePlayerId === this.client.sessionId;
    const hasActiveBattleInitiative =
      inBattle &&
      !this.state.battle.specialInitiativePlayerId &&
      this.state.battle.initiativePlayerId === this.client.sessionId;

    // 0. Releasing a Phase Priority Hold ("Wait / React" -> "Pass") works in any phase,
    //    unless the player currently holds active Special or Battle Initiative (which takes priority).
    if (
      this.state.phaseHoldPlayerId === this.client.sessionId &&
      !hasActiveSpecialInitiative &&
      !hasActiveBattleInitiative
    ) {
      if (this.room?._pendingBattleResolution) {
        logger.warn("[PassInitiativeCommand] Blocked phase hold pass while Battle Resolution is pending.");
        return;
      }
      if (this.state.effectChronicle && this.state.effectChronicle.items.length > 0) {
        logger.warn("[PassInitiativeCommand] Blocked phase hold pass: Effect Chronicle items are still pending.");
        return;
      }

      this._prevPhaseHoldPlayerId = this.state.phaseHoldPlayerId;
      this._prevHeldPhaseTransition = this.room._heldPhaseTransition
        ? { ...this.room._heldPhaseTransition }
        : null;
      this.state.phaseHoldPlayerId = "";
      this.room._heldPhaseTransition = null;

      if (typeof this.room.broadcastGameLog === "function") {
        this.room.broadcastGameLog(`${player.name} passes priority.`);
      }

      const held = this._prevHeldPhaseTransition;
      const shouldAutoAdvanceHeldBotPhase = Boolean(
        held &&
          this.state.isBotMatch &&
          held.fromPhase === this.state.currentPhase &&
          held.requestingPlayerId === this.state.activePlayer &&
          held.requestingPlayerId !== this.client.sessionId &&
          !this.room.pendingPhaseTransition &&
          !this.room._pendingBattleResolution,
      );

      if (shouldAutoAdvanceHeldBotPhase) {
        const activePlayer = this.state.players.get(held.requestingPlayerId);
        logger.info(
          `[PassInitiativeCommand] Player '${this.client.sessionId}' released hold; advancing held bot phase (${held.fromPhase} -> ${held.toPhase}).`,
        );
        this._mode = "hold_pass_advance";
        this.canUndo = false;
        if (activePlayer) {
          PhaseTransitionService.executePhaseAdvance(this.room, this.state, activePlayer);
        }
        return;
      }

      this._mode = "hold_pass";
      this.canUndo = true;
      logger.info(
        `[PassInitiativeCommand] Player '${this.client.sessionId}' released phase priority hold.`,
      );
      return;
    }

    if (this.state.currentPhase !== PHASES.BATTLE || !this.state.battle) {
      return;
    }

    // 1. Passing Special Initiative: resolves the paused removal/discard ability
    if (this.state.battle.specialInitiativePlayerId) {
      if (this.state.battle.specialInitiativePlayerId !== this.client.sessionId) {
        logger.warn(
          `[PassInitiativeCommand] Client '${this.client.sessionId}' attempted to pass Special Initiative held by '${this.state.battle.specialInitiativePlayerId}'.`
        );
        return;
      }

      logger.info(`[PassInitiativeCommand] Player '${this.client.sessionId}' passes Special Initiative.`);
      this._clearStalePhaseHoldIfOwned();
      const tx = ChronicleRollbackService.beginTransaction(this.room, { command: "PassInitiativeCommand" });
      try {
        SpecialInitiativeService.resolveSpecialInitiativePass(this.room, player);
      } finally {
        this.chronicleTx = ChronicleRollbackService.endTransaction(this.room, tx);
      }
      this._mode = "si_pass";
      this.canUndo = true;
      return;
    }

    // 2. Passing an Unblocked Battle: defender explicitly declines to block
    const defenderPlayerId = BattleService.getDefenderSessionId(this.state);
    if (
      this.state.battle.stateReason === BATTLE_STATE_REASON.UNBLOCKED &&
      !this.state.battle.blockDeclined &&
      !this.state.battle.initiativePlayerId &&
      this.client.sessionId === defenderPlayerId
    ) {
      if (this.state.effectChronicle && this.state.effectChronicle.items.length > 0) {
        logger.warn(
          "[PassInitiativeCommand] Blocked unblocked pass: Effect Chronicle items are still pending."
        );
        return;
      }

      this._clearStalePhaseHoldIfOwned();
      this.state.battle.blockDeclined = true;
      logger.info(
        `[PassInitiativeCommand] Defender '${this.client.sessionId}' declined to block unblocked rescue attempt; initiating Battle Resolution.`
      );
      this._triggerBattleResolution(
        "block_pass_resolve",
        `${player.name} declines to block — initiating Battle Resolution.`
      );
      return;
    }

    // 3. Passing Normal Initiative
    if (this.state.battle.initiativePlayerId !== this.client.sessionId) {
      logger.warn(
        `[PassInitiativeCommand] Client '${this.client.sessionId}' attempted to pass normal initiative without holding it.`
      );
      return;
    }

    if (this.state.effectChronicle && this.state.effectChronicle.items.length > 0) {
      logger.warn(
        "[PassInitiativeCommand] Blocked passInitiative: Effect Chronicle items are still pending."
      );
      return;
    }

    const activePlayerId = this.state.activePlayer || "";
    const opponentId = this.client.sessionId === activePlayerId ? defenderPlayerId : activePlayerId;
    if (!opponentId) return;

    this._clearStalePhaseHoldIfOwned();

    // Rule B (REG 4106-4107): A losing player cannot pass initiative to the winning player;
    // declining to play an Enhancement while losing immediately initiates Battle Resolution.
    if (this.state.battle.stateReason === BATTLE_STATE_REASON.LOSING_NUMBERS) {
      logger.info(
        `[PassInitiativeCommand] Losing player '${this.client.sessionId}' passed initiative; initiating Battle Resolution.`
      );
      this._triggerBattleResolution(
        "losing_pass_resolve",
        `${player.name} passes initiative while losing — initiating Battle Resolution.`
      );
      return;
    }

    // Rule A (REG 4312-4314): During Stalemate / Mutual Destruction, 3 consecutive passes initiate Battle Resolution.
    this._prevOverride = this.state.battle.initiativeOverridePlayerId || "";
    this._prevConsecutivePasses = Number(this.state.battle.consecutivePasses || 0);
    const nextPasses = this._prevConsecutivePasses + 1;
    this.state.battle.consecutivePasses = nextPasses;

    if (nextPasses >= 3) {
      logger.info(
        `[PassInitiativeCommand] Player '${this.client.sessionId}' made consecutive pass ${nextPasses}/3; initiating Battle Resolution.`
      );
      this._triggerBattleResolution(
        "consecutive_pass_resolve",
        `${player.name} passes initiative (${nextPasses}/3) — initiating Battle Resolution.`
      );
      return;
    }

    this.state.battle.initiativeOverridePlayerId = opponentId;
    BattleService.recalculate(this.room);
    this._mode = "normal_pass";
    this.canUndo = true;

    const opponent = this.state.players.get(opponentId);
    if (typeof this.room.broadcastGameLog === "function") {
      this.room.broadcastGameLog(
        `${player.name} passes initiative to ${opponent?.name || "opponent"} (${nextPasses}/3).`
      );
    }
    logger.info(
      `[PassInitiativeCommand] Player '${this.client.sessionId}' passed initiative to '${opponentId}' (${nextPasses}/3).`
    );
  }

  undo() {
    if (this._undone || !this._mode) return;
    this._undone = true;

    const player = this.state.players.get(this.client.sessionId);
    if (!player) return;

    if (this._mode === "hold_pass") {
      this.state.phaseHoldPlayerId = this._prevPhaseHoldPlayerId;
      this.room._heldPhaseTransition = this._prevHeldPhaseTransition;
      if (typeof this.room.broadcastGameLog === "function") {
        this.room.broadcastGameLog(`[UNDO] ${player.name} restored phase priority hold.`);
      }
      return;
    }

    if (this._mode === "block_pass" && this.state.battle) {
      this.state.battle.blockDeclined = false;
      if (typeof this.room.broadcastGameLog === "function") {
        this.room.broadcastGameLog(`[UNDO] ${player.name} reverted block decline.`);
      }
      return;
    }

    if (this._mode === "si_pass" && this.chronicleTx) {
      ChronicleRollbackService.rollbackTransaction(this.room, this.chronicleTx, player, {
        reprompt: true,
      });
      this._restoreStalePhaseHoldIfCleared();
      if (typeof this.room.broadcastGameLog === "function") {
        this.room.broadcastGameLog(`[UNDO] ${player.name} rewound Special Initiative pass.`);
      }
      return;
    }

    if (this._mode === "normal_pass" && this.state.battle) {
      this.state.battle.initiativeOverridePlayerId = this._prevOverride;
      this.state.battle.consecutivePasses = this._prevConsecutivePasses;
      this._restoreStalePhaseHoldIfCleared();
      BattleService.recalculate(this.room);
      if (typeof this.room.broadcastGameLog === "function") {
        this.room.broadcastGameLog(`[UNDO] ${player.name} reverted battle initiative pass.`);
      }
    }
  }

  /**
   * Triggers immediate Battle Resolution via PhaseTransitionService for the active player.
   *
   * @private
   * @param {string} mode Command mode identifier for audit/undo tracking.
   * @param {string} logMessage Game log line describing the resolution trigger.
   */
  _triggerBattleResolution(mode, logMessage) {
    const activePlayer = this.state.players.get(this.state.activePlayer);
    this._mode = mode;
    this.canUndo = false;
    if (this.room) {
      this.room.pendingPhaseTransition = null;
    }
    if (typeof this.room.broadcastGameLog === "function" && logMessage) {
      this.room.broadcastGameLog(logMessage);
    }
    if (activePlayer) {
      PhaseTransitionService.executePhaseAdvance(this.room, this.state, activePlayer);
    }
  }

  /** @private */
  _clearStalePhaseHoldIfOwned() {
    if (this.state.phaseHoldPlayerId === this.client.sessionId) {
      this._prevPhaseHoldPlayerId = this.state.phaseHoldPlayerId;
      this._prevHeldPhaseTransition = this.room._heldPhaseTransition
        ? { ...this.room._heldPhaseTransition }
        : null;
      this.state.phaseHoldPlayerId = "";
      this.room._heldPhaseTransition = null;
    }
  }

  /** @private */
  _restoreStalePhaseHoldIfCleared() {
    if (this._prevPhaseHoldPlayerId) {
      this.state.phaseHoldPlayerId = this._prevPhaseHoldPlayerId;
      this.room._heldPhaseTransition = this._prevHeldPhaseTransition;
    }
  }
}

module.exports = { PassInitiativeCommand };


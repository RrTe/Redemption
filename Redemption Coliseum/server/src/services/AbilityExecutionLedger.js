// server/src/services/AbilityExecutionLedger.js
const { AST_ACTIONS, AST_EFFECT_TYPES, AST_ACTIVATION_MODES } = require("../../../shared/astConstants");
const { ZONES } = require("../../../shared/zones");
const { PHASES } = require("../../../shared/phases");

const ONGOING_DURATIONS = new Set([
  "permanent",
  "until_end_of_battle",
  "until_end_of_phase",
  "this_turn",
  "one_round",
  "while_condition",
]);

const EXECUTION_STATUS = Object.freeze({
  ACTIVE: "active",
  COMPLETED: "completed",
  SUSPENDED: "suspended",
  NEGATED: "negated",
});

const ACTIVE_OR_COMPLETED_STATUSES = new Set([
  EXECUTION_STATUS.ACTIVE,
  EXECUTION_STATUS.COMPLETED,
]);

/**
 * Phase- and battle-scoped execution ledger for resolved AST abilities.
 * Stored as a non-schema object on `room.state` (mirroring AbilityActivationTracker)
 * and integrated with ChronicleRollbackService for atomic player Undo.
 */
class AbilityExecutionLedger {
  /**
   * Resolves the backing state object from a room or state reference.
   *
   * @param {object} roomOrState GameRoom instance or RoomState.
   * @returns {object|null} State object or null.
   */
  static _getState(roomOrState) {
    if (!roomOrState) return null;
    return roomOrState.state || roomOrState;
  }

  /**
   * Ensures the ledger store exists on `room.state`.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @returns {{ seq: number, phaseEpoch: number, battleEpoch: number, entries: Array<object> }|null}
   */
  static ensureStore(roomOrState) {
    const state = this._getState(roomOrState);
    if (!state) return null;
    if (roomOrState?.state && !state._roomRef) {
      state._roomRef = roomOrState;
    }
    if (!state._abilityExecutionLedger) {
      state._abilityExecutionLedger = {
        seq: 0,
        phaseEpoch: 0,
        battleEpoch: 0,
        entries: [],
      };
    }
    return state._abilityExecutionLedger;
  }

  /**
   * Returns the current monotonic sequence counter without incrementing it.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @returns {number} Latest sequence number.
   */
  static getCurrentSeq(roomOrState) {
    const store = this.ensureStore(roomOrState);
    return store ? store.seq : 0;
  }

  /**
   * Records a resolved ability execution (and its per-step snapshots) in the ledger.
   * Automatically registers a reversible undo delta if a ChronicleRollbackService tx is open.
   *
   * @param {object} room Active GameRoom (or state in unit tests).
   * @param {object} params Execution descriptor.
   * @returns {object|null} Created ExecutionRecord.
   */
  static recordExecution(room, params = {}) {
    const store = this.ensureStore(room);
    if (!store) return null;

    const chronicleItemId = params.chronicleItemId || "";
    if (chronicleItemId) {
      const existing = store.entries.find(
        (e) =>
          e.chronicleItemId === chronicleItemId &&
          e.phaseEpoch === store.phaseEpoch &&
          e.stepGroupKey === (params.stepGroupKey || "")
      );
      if (existing) return existing;
    }

    const seq = ++store.seq;
    const rawSnapshots = Array.isArray(params.snapshots) ? params.snapshots : [];
    const steps = Array.isArray(params.steps) && params.steps.length > 0
      ? params.steps.map((s, idx) => ({
          stepIndex: typeof s.stepIndex === "number" ? s.stepIndex : idx,
          action: s.action || s.snapshot?.action || "",
          effect: s.effect || null,
          selectionMode: s.selectionMode || s.effect?.target?.selection_mode || "",
          selectedTargetIds: Array.isArray(s.selectedTargetIds) ? [...s.selectedTargetIds] : [],
          snapshot: s.snapshot || null,
          reverted: Boolean(s.reverted),
        }))
      : rawSnapshots.map((snap, idx) => ({
          stepIndex: typeof snap?.effectStepIndex === "number" ? snap.effectStepIndex : idx,
          action: snap?.action || "",
          effect: snap?._effect || null,
          selectionMode: snap?._selectionMode || snap?._effect?.target?.selection_mode || "",
          selectedTargetIds: this._extractStepTargetIds(snap),
          snapshot: snap,
          reverted: false,
        }));

    const isOngoing =
      params.isOngoing !== undefined
        ? Boolean(params.isOngoing)
        : this._inferIsOngoing(params.ability, steps);

    const card = params.card || (params.cardId ? room?.cardLookup?.get?.(params.cardId) : null);
    const inBattle =
      params.playedInBattle !== undefined
        ? Boolean(params.playedInBattle)
        : Boolean(
            card?.zone === ZONES.BATTLEFIELD ||
            (room?.state?.currentPhase === PHASES.BATTLE && Boolean(room?.state?.battle?.rescueAttemptOccurred)) ||
            steps.some((s) => this._stepTouchedBattlefield(s.snapshot))
          );

    const defeatingPlayerIds =
      Array.isArray(params.defeatingPlayerIds)
        ? [...params.defeatingPlayerIds]
        : this._inferDefeatingPlayerIds(room, params.controllerId, steps);

    const record = {
      execId: `exec_${seq}`,
      seq,
      phaseEpoch: store.phaseEpoch,
      battleEpoch: store.battleEpoch,
      chronicleItemId,
      stepGroupKey: params.stepGroupKey || "",
      cardId: params.cardId || card?.id || "",
      templateId: params.templateId || card?.templateId || "",
      abilityId: params.abilityId || params.ability?.ability_id || "",
      ability: params.ability || null,
      controllerId: params.controllerId || card?.controllerId || "",
      isStarAbility: Boolean(params.isStarAbility || params.ability?.is_star),
      playedAtSeq: typeof params.playedAtSeq === "number" ? params.playedAtSeq : seq,
      playedInBattle: inBattle,
      defeatingPlayerIds,
      isOngoing,
      status: params.status || (isOngoing ? EXECUTION_STATUS.ACTIVE : EXECUTION_STATUS.COMPLETED),
      steps,
      suppressedByNegateIds: [],
    };

    store.entries.push(record);
    this._recordUndoDelta(room, { op: "ADD", execId: record.execId });
    return record;
  }

  /**
   * Retrieves an ExecutionRecord by its unique `execId`.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} execId Execution record identifier.
   * @returns {object|null} Matching record or null.
   */
  static getById(roomOrState, execId) {
    const store = this.ensureStore(roomOrState);
    if (!store || !execId) return null;
    return store.entries.find((e) => e.execId === execId) || null;
  }

  /**
   * Updates the status (and optionally step reverted flags) of a ledger record with Undo tracking.
   *
   * @param {object} room Active GameRoom.
   * @param {string} execId Target execution ID.
   * @param {string} newStatus New status from EXECUTION_STATUS.
   * @param {object} [options={}] Optional `{ stepIndices, markReverted, skipUndo }`.
   * @returns {{ prevStatus: string, prevStepReverted: Record<number, boolean> }|null}
   */
  static setStatus(room, execId, newStatus, options = {}) {
    const record = this.getById(room, execId);
    if (!record) return null;

    const prevStatus = record.status;
    const prevStepReverted = {};
    const stepIndices = Array.isArray(options.stepIndices) ? options.stepIndices : null;

    if (typeof options.markReverted === "boolean") {
      record.steps.forEach((step, idx) => {
        if (!stepIndices || stepIndices.includes(idx) || stepIndices.includes(step.stepIndex)) {
          prevStepReverted[idx] = Boolean(step.reverted);
          step.reverted = options.markReverted;
        }
      });
    }

    record.status = newStatus;

    if (!options.skipUndo) {
      this._recordUndoDelta(room, {
        op: "SET_STATUS",
        execId,
        prevStatus,
        prevStepReverted,
      });
    }

    try {
      const { NegateStatusService } = require("./NegateStatusService");
      NegateStatusService.sync(room);
    } catch (_e) {}

    return { prevStatus, prevStepReverted };
  }

  /**
   * Queries execution records from the current phase matching optional criteria.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} [filters={}] Optional `{ cardId, cardIds, controllerId, playedInBattle, statuses, excludeExecId, includeAllPhases }`.
   * @returns {Array<object>} Matching records in chronological (ascending `seq`) order.
   */
  static queryEntries(roomOrState, filters = {}) {
    const store = this.ensureStore(roomOrState);
    if (!store) return [];

    const cardIdSet = Array.isArray(filters.cardIds) ? new Set(filters.cardIds) : null;
    const statusSet = Array.isArray(filters.statuses) ? new Set(filters.statuses) : null;

    return store.entries.filter((rec) => {
      if (!filters.includeAllPhases && rec.phaseEpoch !== store.phaseEpoch) return false;
      if (filters.currentBattleOnly && rec.battleEpoch !== store.battleEpoch) return false;
      if (filters.excludeExecId && rec.execId === filters.excludeExecId) return false;
      if (filters.cardId && rec.cardId !== filters.cardId) return false;
      if (cardIdSet && !cardIdSet.has(rec.cardId)) return false;
      if (filters.controllerId && rec.controllerId !== filters.controllerId) return false;
      if (typeof filters.playedInBattle === "boolean" && rec.playedInBattle !== filters.playedInBattle) return false;
      if (statusSet && !statusSet.has(rec.status)) return false;
      return true;
    });
  }

  /**
   * Returns current-phase active/completed entries for the current battle.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} [filters={}] Optional extra filters.
   * @returns {Array<object>} Matching battle records.
   */
  static getCurrentBattleEntries(roomOrState, filters = {}) {
    return this.queryEntries(roomOrState, {
      currentBattleOnly: true,
      playedInBattle: true,
      statuses: Array.from(ACTIVE_OR_COMPLETED_STATUSES),
      ...filters,
    });
  }

  /**
   * Returns the most recent active/completed ability record(s) played by an opponent
   * in the current battle (REG Interrupt -> Special Conditions, item 3).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} actingPlayerId Session ID of player executing the interrupt.
   * @returns {Array<object>} All current-battle entries belonging to the last card played by opponent.
   */
  static getLastOpponentBattleCardEntries(roomOrState, actingPlayerId) {
    const battleEntries = this.getCurrentBattleEntries(roomOrState).filter(
      (e) => e.controllerId && e.controllerId !== actingPlayerId
    );
    if (battleEntries.length === 0) return [];
    const lastCardId = battleEntries[battleEntries.length - 1].cardId;
    return battleEntries.filter((e) => e.cardId === lastCardId);
  }

  /**
   * Returns the most recently resolved ability execution matching `filters` (`automatic_last`).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} [filters={}] Query filters.
   * @returns {object|null} Latest matching record or null.
   */
  static getLastEntry(roomOrState, filters = {}) {
    const matches = this.queryEntries(roomOrState, {
      statuses: Array.from(ACTIVE_OR_COMPLETED_STATUSES),
      ...filters,
    });
    return matches.length > 0 ? matches[matches.length - 1] : null;
  }

  /**
   * Reverts multiple ExecutionRecords simultaneously from most recent (`seq` desc) to least recent
   * per REG Negate -> Special Conditions (lines 2039-2042).
   *
   * @param {object} room Active GameRoom.
   * @param {Array<object>} records Target ExecutionRecords to reverse.
   * @param {object} actingPlayer Player executing the interrupt or negate.
   * @param {object} [options={}] Reversal flags forwarded to EffectMutationReverser.
   * @returns {{
   *   reversedMovements: Array<object>,
   *   extraDetails: string[],
   *   battlefieldAffected: boolean,
   *   reactivateExecIds: string[],
   *   removedSuppressionIds: string[],
   *   abortedFrameIds: string[],
   *   affectedExecs: Array<{ execId: string, prevStatus: string, stepIndices: number[], prevActivationIds: number[] }>
   * }}
   */
  static revertRecordsSimultaneously(room, records, actingPlayer, options = {}) {
    const { EffectMutationReverser } = require("../ast/EffectMutationReverser");
    const aggregated = {
      reversedMovements: [],
      extraDetails: [],
      battlefieldAffected: false,
      reactivateExecIds: [],
      removedSuppressionIds: [],
      abortedFrameIds: [],
      retriggerSiContexts: [],
      cancelRetriggeredSiContexts: [],
      affectedExecs: [],
    };
    if (!Array.isArray(records) || records.length === 0) return aggregated;

    // Reverse chronologically: newest -> oldest so chained moves unwind back to the first origin
    const ordered = [...records].sort((a, b) => (b.seq || 0) - (a.seq || 0));
    const targetStatus = options.targetStatus || EXECUTION_STATUS.NEGATED;
    const reverserOpts = {
      requireCurrentZoneMatch: options.requireCurrentZoneMatch !== false,
      skipDivertedLostSouls: options.skipDivertedLostSouls !== false,
      refundActivation: options.refundActivation !== undefined ? options.refundActivation : true,
      actionFilter: options.actionFilter || null,
      isUndo: Boolean(options.isUndo),
      refundReason: options.refundReason || (targetStatus === EXECUTION_STATUS.NEGATED ? "negated" : "interrupted"),
      excludeCardIds: Array.isArray(options.excludeCardIds) ? options.excludeCardIds : null,
      preserveBattlePresence: Boolean(options.preserveBattlePresence),
    };

    for (const rec of ordered) {
      if (!rec || !Array.isArray(rec.steps)) continue;
      const revertedStepIndices = [];
      const prevActivationIds = [];

      for (let s = rec.steps.length - 1; s >= 0; s--) {
        const step = rec.steps[s];
        if (!step || step.reverted || !step.snapshot) continue;
        if (reverserOpts.actionFilter && !EffectMutationReverser.matchesActionFilter(step.snapshot, reverserOpts.actionFilter)) {
          continue;
        }
        if (reverserOpts.refundActivation && step.snapshot.activationId) {
          prevActivationIds.push(step.snapshot.activationId);
        }

        const res = EffectMutationReverser.revertSnapshot(room, step.snapshot, actingPlayer, reverserOpts);
        if (res.reversedMovements.length) aggregated.reversedMovements.push(...res.reversedMovements);
        if (res.extraDetails.length) aggregated.extraDetails.push(...res.extraDetails);
        if (res.battlefieldAffected) aggregated.battlefieldAffected = true;
        if (res.reactivateExecIds?.length) aggregated.reactivateExecIds.push(...res.reactivateExecIds);
        if (res.removedSuppressionIds?.length) aggregated.removedSuppressionIds.push(...res.removedSuppressionIds);
        if (res.abortedFrameIds?.length) aggregated.abortedFrameIds.push(...res.abortedFrameIds);
        if (res.retriggerSiContexts?.length) aggregated.retriggerSiContexts.push(...res.retriggerSiContexts);
        if (res.cancelRetriggeredSiContexts?.length) {
          aggregated.cancelRetriggeredSiContexts.push(...res.cancelRetriggeredSiContexts);
        }
        revertedStepIndices.push(s);
      }

      const prev = this.setStatus(room, rec.execId, targetStatus, {
        stepIndices: revertedStepIndices.length > 0 ? revertedStepIndices : null,
        markReverted: revertedStepIndices.length > 0 ? true : undefined,
      });

      aggregated.affectedExecs.push({
        execId: rec.execId,
        prevStatus: prev?.prevStatus || rec.status,
        stepIndices: revertedStepIndices,
        prevActivationIds,
      });
    }

    return aggregated;
  }

  /**
   * Advances the phase epoch so previous-phase instant effects are no longer reverted by Interrupt/Negate.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   */
  static advancePhase(roomOrState) {
    const store = this.ensureStore(roomOrState);
    if (store) store.phaseEpoch++;
    try {
      const { NegateStatusService } = require("./NegateStatusService");
      NegateStatusService.sync(roomOrState);
    } catch (_e) {}
  }

  /**
   * Advances the battle epoch on battle start/end boundaries.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   */
  static advanceBattle(roomOrState) {
    const store = this.ensureStore(roomOrState);
    if (store) store.battleEpoch++;
  }

  /**
   * Applies a recorded undo delta from ChronicleRollbackService.
   *
   * @param {object} room Active GameRoom.
   * @param {object} delta Undo delta payload.
   */
  static applyUndoDelta(room, delta) {
    const store = this.ensureStore(room);
    if (!store || !delta) return;

    if (delta.op === "ADD" && delta.execId) {
      const idx = store.entries.findIndex((e) => e.execId === delta.execId);
      if (idx !== -1) store.entries.splice(idx, 1);
      try {
        const { NegateStatusService } = require("./NegateStatusService");
        NegateStatusService.sync(room);
      } catch (_e) {}
      return;
    }

    if (delta.op === "SET_STATUS" && delta.execId) {
      const rec = store.entries.find((e) => e.execId === delta.execId);
      if (!rec) return;
      rec.status = delta.prevStatus;
      if (delta.prevStepReverted && typeof delta.prevStepReverted === "object") {
        for (const [idxStr, prevVal] of Object.entries(delta.prevStepReverted)) {
          const step = rec.steps[Number(idxStr)];
          if (step) step.reverted = Boolean(prevVal);
        }
      }
      try {
        const { NegateStatusService } = require("./NegateStatusService");
        NegateStatusService.sync(room);
      } catch (_e) {}
    }
  }

  /** @private */
  static _recordUndoDelta(room, delta) {
    if (!room || !Array.isArray(room._undoTxStack) || room._undoTxStack.length === 0) return;
    const { ChronicleRollbackService } = require("./ChronicleRollbackService");
    ChronicleRollbackService.recordLedgerMutation(room, delta);
  }

  /** @private */
  static _extractStepTargetIds(snap) {
    if (!snap || typeof snap !== "object") return [];
    const ids = new Set();
    if (Array.isArray(snap._selectedTargetIds)) snap._selectedTargetIds.forEach((id) => id && ids.add(id));
    if (Array.isArray(snap.targetCardIds)) snap.targetCardIds.forEach((id) => id && ids.add(id));
    for (const m of snap.movedCards || []) if (m?.cardId) ids.add(m.cardId);
    for (const d of snap.discardedCards || []) if (d?.cardId) ids.add(d.cardId);
    for (const mod of snap.modifications || []) if (mod?.cardId) ids.add(mod.cardId);
    for (const imm of snap.immunityChanges || []) if (imm?.cardId) ids.add(imm.cardId);
    for (const sa of snap.setAsideChanges || []) if (sa?.cardId) ids.add(sa.cardId);
    return Array.from(ids);
  }

  /**
   * Determines whether an ability remains ACTIVE (ongoing) after firing per REG v11.1.0 L164-166 & L390:
   * an ability is only instant (`COMPLETED`) if it only has immediate instant effects;
   * triggered/recurring triggers, static/manually-triggered abilities, and ongoing-duration effects stay `ACTIVE`.
   *
   * @private
   */
  static _inferIsOngoing(ability, steps) {
    const mode = String(ability?.activation_mode || "").toLowerCase().trim();
    if (
      mode === AST_ACTIVATION_MODES.TRIGGERED ||
      mode === AST_ACTIVATION_MODES.STATIC ||
      mode === AST_ACTIVATION_MODES.MANUALLY_TRIGGERED
    ) {
      return true;
    }
    const isOngoingEffect = (ef) => {
      if (!ef) return false;
      if (ef.effect_type === AST_EFFECT_TYPES.ONGOING) return true;
      const dur = String(ef.duration || "").toLowerCase().trim();
      return Boolean(dur && ONGOING_DURATIONS.has(dur));
    };
    if (Array.isArray(steps) && steps.some((s) => isOngoingEffect(s?.effect))) {
      return true;
    }
    if (Array.isArray(ability?.effects) && ability.effects.some(isOngoingEffect)) {
      return true;
    }
    return false;
  }

  /** @private */
  static _stepTouchedBattlefield(snap) {
    if (!snap) return false;
    const moves = [...(snap.movedCards || []), ...(snap.discardedCards || [])];
    return moves.some((m) => m?.fromZone === ZONES.BATTLEFIELD || m?.toZone === ZONES.BATTLEFIELD);
  }

  /** @private */
  static _inferDefeatingPlayerIds(room, controllerId, steps) {
    const defeated = new Set();
    for (const s of steps) {
      const snap = s?.snapshot;
      if (!snap) continue;
      const moves = [...(snap.movedCards || []), ...(snap.discardedCards || [])];
      for (const m of moves) {
        if (m?.fromZone === ZONES.BATTLEFIELD && m?.toZone !== ZONES.BATTLEFIELD) {
          const ownerId = m.previousControllerId || m.ownerId || m.cardSnapshot?.controllerId || "";
          if (ownerId && ownerId !== controllerId) {
            defeated.add(ownerId);
          }
        }
      }
      if (snap.action === AST_ACTIONS.DISCARD && snap.targetOwnerId && snap.targetOwnerId !== controllerId) {
        defeated.add(snap.targetOwnerId);
      }
    }
    return Array.from(defeated);
  }
}

module.exports = {
  AbilityExecutionLedger,
  EXECUTION_STATUS,
};

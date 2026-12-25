// server/src/services/NegateSuppressionService.js
const { AST_ACTIONS, AST_EFFECT_TYPES, AST_SELECTION_MODES } = require("../../../shared/astConstants");
const { ZONES } = require("../../../shared/zones");
const { AbilityModifierService } = require("../../../shared/rules/AbilityModifierService");
const { AbilityExecutionLedger, EXECUTION_STATUS } = require("./AbilityExecutionLedger");
const { BattleService } = require("./BattleService");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { ConditionEvaluator } = require("../ast/ConditionEvaluator");
const { EffectMutationReverser } = require("../ast/EffectMutationReverser");
const { NegateStatusService } = require("./NegateStatusService");
const logger = require("../utils/logger");

const SUPPRESSION_DURATIONS = Object.freeze({
  PERMANENT: "permanent",
  UNTIL_END_OF_BATTLE: "until_end_of_battle",
  UNTIL_END_OF_PHASE: "until_end_of_phase",
  THIS_TURN: "this_turn",
  ONE_ROUND: "one_round",
  WHILE_CONDITION: "while_condition",
});

const IN_PLAY_ZONES = new Set([ZONES.BATTLEFIELD, ZONES.TERRITORY, ZONES.ARTIFACT]);

function _isCardActiveInPlay(card) {
  if (!card || !IN_PLAY_ZONES.has(card.zone)) return false;
  if (card.zone === ZONES.ARTIFACT) {
    return !card.isFaceDown && card.isFaceUp !== false;
  }
  return true;
}
const ONGOING_ACTION_TYPES = new Set([
  AST_ACTIONS.MODIFY_STATS,
  AST_ACTIONS.IMMUNE,
  AST_ACTIONS.PROTECT,
  AST_ACTIONS.SET_IMMUNITY,
]);

/**
 * Non-schema registry for active ongoing Negate effects (REG v11.1.0 Negate -> Ongoing).
 * Blocks newly attempted activations, reversibly suppresses active ongoing effects,
 * respects CBN/Dominant immunity and CBI play-order timing via AbilityModifierService,
 * re-evaluates `while_condition` and board departures, and supports Chronicle Undo.
 */
class NegateSuppressionService {
  /**
   * Ensures the non-schema suppression store exists on room state.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @returns {{ seq: number, entries: Array<object> }|null} Suppression store.
   */
  static ensureStore(roomOrState) {
    const state = roomOrState?.state || roomOrState;
    if (!state) return null;
    if (roomOrState?.state && !state._roomRef) {
      state._roomRef = roomOrState;
    }
    if (!state._negateSuppressions) {
      state._negateSuppressions = { seq: 0, entries: [] };
    }
    return state._negateSuppressions;
  }

  /**
   * Builds a room-like context even when invoked from low-level state services (e.g. `moveCard`).
   *
   * @private
   */
  static _resolveRoomContext(roomOrState, options = {}) {
    if (roomOrState?.state) return roomOrState;
    if (roomOrState?._roomRef?.state) return roomOrState._roomRef;
    return {
      state: roomOrState,
      cardLookup: options.cardLookup || null,
    };
  }

  /**
   * Determines whether an ExecutionRecord represents an ongoing effect that should be
   * reversibly suppressed and restored when an ongoing negate starts/ends.
   *
   * @param {object} record ExecutionRecord from AbilityExecutionLedger.
   * @returns {boolean} True if record contains an ongoing effect.
   */
  static isOngoingExecutionRecord(record) {
    if (!record || !Array.isArray(record.steps) || record.steps.length === 0) return false;
    if (record.isOngoing && String(record.ability?.activation_mode || "").toLowerCase().trim() === "static") {
      return true;
    }
    return record.steps.some((step) => {
      const eff = step?.snapshot?._effect;
      if (eff?.effect_type === AST_EFFECT_TYPES.ONGOING) return true;
      if (step?.snapshot?.isDynamicAura) return true;
      const dur = String(eff?.duration || "").toLowerCase().trim();
      if (Object.values(SUPPRESSION_DURATIONS).includes(dur)) return true;
      if (ONGOING_ACTION_TYPES.has(step?.action)) {
        const snap = step.snapshot;
        return Boolean(
          (Array.isArray(snap?.modifications) && snap.modifications.length > 0) ||
          (Array.isArray(snap?.immunityChanges) && snap.immunityChanges.length > 0)
        );
      }
      return false;
    });
  }

  /**
   * Registers an active ongoing negate suppression and reversibly suppresses any
   * currently active matching ongoing abilities.
   *
   * @param {object} room Active GameRoom.
   * @param {object} params Registration parameters.
   * @returns {object|null} Registered suppression entry.
   */
  static registerSuppression(room, params = {}) {
    const store = this.ensureStore(room);
    if (!store || !params.effect) return null;

    const { AbilityControlHelper } = require("../ast/handlers/AbilityControlHelper");
    const effect = params.effect;
    const ability = params.ability || null;
    const sourceCard = params.sourceCard || (params.sourceCardId ? room.cardLookup?.get?.(params.sourceCardId) : null);
    const targetDef = effect.target || {};
    const rawDuration = String(effect.duration || "").toLowerCase().trim();
    const duration = Object.values(SUPPRESSION_DURATIONS).includes(rawDuration)
      ? rawDuration
      : SUPPRESSION_DURATIONS.PERMANENT;

    const whileConditions =
      effect.while_condition ||
      effect.conditions ||
      (Array.isArray(ability?.conditions) && ability.conditions.length > 0 ? ability.conditions : null);

    const isAutoAll = !targetDef.selection_mode || targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_ALL;
    const explicitTargetCardIds =
      !isAutoAll && Array.isArray(params.targetCardIds) && params.targetCardIds.length > 0
        ? [...new Set(params.targetCardIds)]
        : [];
    if (!isAutoAll && explicitTargetCardIds.length === 0) {
      return null;
    }

    const requiresSourceInPlay = Boolean(
      (duration === SUPPRESSION_DURATIONS.PERMANENT || duration === SUPPRESSION_DURATIONS.WHILE_CONDITION) &&
      _isCardActiveInPlay(sourceCard)
    );

    const createdAtSeq =
      typeof params.sourcePlayedAtSeq === "number"
        ? params.sourcePlayedAtSeq
        : AbilityExecutionLedger.getCurrentSeq(room) + 1;

    const sup = {
      suppressionId: `sup_${++store.seq}`,
      sourceCardId: sourceCard?.id || params.sourceCardId || "",
      sourceAbilityId: ability?.ability_id || "",
      sourceAbility: ability,
      controllerId: params.controllerId || sourceCard?.controllerId || "",
      effect,
      targetDef,
      actionFilter: AbilityControlHelper.buildActionFilter(targetDef),
      duration,
      whileConditions,
      explicitTargetCardIds,
      requiresSourceInPlay,
      createdAtSeq,
      createdRound: room.state?.round || 1,
      active: true,
      pausedByInterrupt: false,
      conditionMet: true,
      suppressedExecIds: Array.isArray(params.initialSuppressedExecIds)
        ? [...new Set(params.initialSuppressedExecIds)]
        : [],
    };

    if (sup.whileConditions) {
      sup.conditionMet = this._evaluateWhileCondition(room, sup);
    }

    store.entries.push(sup);

    let extraSuppressed = [];
    if (sup.conditionMet) {
      const res = this._suppressActiveOngoingForRecord(room, sup);
      extraSuppressed = res.suppressedExecIds;
      if (res.battlefieldAffected) {
        BattleService.recalculate(room);
      }
    }

    if (!params.skipUndo) {
      this._recordUndoDelta(room, {
        op: "ADD",
        suppressionId: sup.suppressionId,
        extraSuppressedExecIds: extraSuppressed,
      });
    }

    logger.debug(
      `[NegateSuppressionService] Registered ${sup.suppressionId} (duration=${sup.duration}, source=${sup.sourceCardId}, condMet=${sup.conditionMet}).`
    );
    NegateStatusService.sync(room);
    return sup;
  }

  /**
   * Permanently removes an ongoing negate suppression and restores any ongoing effects
   * it was holding suppressed (if still valid and not suppressed by another entry).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} suppressionId Suppression identifier.
   * @param {object} [options={}] Removal options (`skipUndo`, `cardLookup`).
   * @returns {{ removed: boolean, restoredExecIds: string[], snapshots: Array<object>, battlefieldAffected: boolean }}
   */
  static removeSuppression(roomOrState, suppressionId, options = {}) {
    const empty = { removed: false, restoredExecIds: [], snapshots: [], battlefieldAffected: false };
    const store = this.ensureStore(roomOrState);
    if (!store || !suppressionId) return empty;

    const idx = store.entries.findIndex((e) => e && e.suppressionId === suppressionId);
    if (idx === -1) return empty;

    const room = this._resolveRoomContext(roomOrState, options);
    const [sup] = store.entries.splice(idx, 1);
    const snapshotCopy = this._cloneSuppression(sup);
    sup.active = false;

    const restoreRes = this._restoreSuppressedOngoing(room, sup, options);
    if (restoreRes.battlefieldAffected) {
      BattleService.recalculate(room);
    }

    if (!options.skipUndo && room?.state) {
      this._recordUndoDelta(room, {
        op: "REMOVE",
        suppressionIndex: idx,
        suppressionSnapshot: snapshotCopy,
        restoredSnapshots: restoreRes.snapshots,
      });
    }

    NegateStatusService.sync(room);
    return {
      removed: true,
      restoredExecIds: restoreRes.reactivatedExecIds,
      snapshots: restoreRes.snapshots,
      battlefieldAffected: restoreRes.battlefieldAffected,
    };
  }

  /**
   * Temporarily pauses an active ongoing suppression while its source is interrupted.
   *
   * @param {object} room Active GameRoom.
   * @param {string} suppressionId Suppression identifier.
   * @returns {{ paused: boolean, restoredExecIds: string[], snapshots: Array<object>, battlefieldAffected: boolean }}
   */
  static pauseSuppression(room, suppressionId) {
    const empty = { paused: false, restoredExecIds: [], snapshots: [], battlefieldAffected: false };
    const store = this.ensureStore(room);
    if (!store || !suppressionId) return empty;

    const sup = store.entries.find((e) => e && e.suppressionId === suppressionId && e.active);
    if (!sup || sup.pausedByInterrupt) return empty;

    sup.pausedByInterrupt = true;
    const restoreRes = this._restoreSuppressedOngoing(room, sup, { keepTrackedIds: false });
    if (restoreRes.battlefieldAffected) {
      BattleService.recalculate(room);
    }

    this._recordUndoDelta(room, {
      op: "PAUSE",
      suppressionId,
      restoredSnapshots: restoreRes.snapshots,
    });

    NegateStatusService.sync(room);
    return {
      paused: true,
      restoredExecIds: restoreRes.reactivatedExecIds,
      snapshots: restoreRes.snapshots,
      battlefieldAffected: restoreRes.battlefieldAffected,
    };
  }

  /**
   * Resumes a paused ongoing suppression when its Interrupt frame closes.
   * If the source card left play while interrupted, permanently removes the suppression.
   *
   * @param {object} room Active GameRoom.
   * @param {string} suppressionId Suppression identifier.
   * @returns {{ resumed: boolean, removed?: boolean, suppressedExecIds: string[], battlefieldAffected: boolean }}
   */
  static resumeSuppression(room, suppressionId) {
    const empty = { resumed: false, suppressedExecIds: [], battlefieldAffected: false };
    const store = this.ensureStore(room);
    if (!store || !suppressionId) return empty;

    const sup = store.entries.find((e) => e && e.suppressionId === suppressionId && e.active);
    if (!sup || !sup.pausedByInterrupt) return empty;

    if (sup.requiresSourceInPlay) {
      const sourceCard = sup.sourceCardId ? room.cardLookup?.get?.(sup.sourceCardId) : null;
      if (!_isCardActiveInPlay(sourceCard)) {
        const rem = this.removeSuppression(room, suppressionId);
        return { resumed: false, removed: rem.removed, suppressedExecIds: [], battlefieldAffected: rem.battlefieldAffected };
      }
    }

    sup.pausedByInterrupt = false;
    if (sup.whileConditions) {
      sup.conditionMet = this._evaluateWhileCondition(room, sup);
    }

    let suppressedExecIds = [];
    let battlefieldAffected = false;
    if (sup.conditionMet) {
      const res = this._suppressActiveOngoingForRecord(room, sup);
      suppressedExecIds = res.suppressedExecIds;
      battlefieldAffected = res.battlefieldAffected;
      if (battlefieldAffected) {
        BattleService.recalculate(room);
      }
    }

    this._recordUndoDelta(room, {
      op: "RESUME",
      suppressionId,
      suppressedExecIds,
    });

    NegateStatusService.sync(room);
    return { resumed: true, suppressedExecIds, battlefieldAffected };
  }

  /**
   * Checks whether an ability on a card is currently suppressed by any active ongoing negate.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} targetCard Target card instance.
   * @param {object|null} targetAbility Target AST ability node.
   * @param {object} [options={}] Optional timing (`playedAtSeq`) and `cardLookup`.
   * @returns {boolean} True if suppressed.
   */
  static isAbilitySuppressed(roomOrState, targetCard, targetAbility, options = {}) {
    return Boolean(this.findBlockingSuppression(roomOrState, targetCard, targetAbility, options));
  }

  /**
   * Returns the first active ongoing suppression blocking the given card/ability, or null.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} targetCard Target card instance.
   * @param {object|null} targetAbility Target AST ability node.
   * @param {object} [options={}] Optional timing (`playedAtSeq`) and `cardLookup`.
   * @returns {object|null} Blocking suppression record or null.
   */
  static findBlockingSuppression(roomOrState, targetCard, targetAbility, options = {}) {
    const store = this.ensureStore(roomOrState);
    if (!store || store.entries.length === 0 || !targetCard) return null;

    const room = this._resolveRoomContext(roomOrState, options);
    const hasExplicitSeq = typeof options.playedAtSeq === "number";
    const baseNextSeq = AbilityExecutionLedger.getCurrentSeq(room) + 1;

    for (const sup of store.entries) {
      if (!sup || !sup.active || sup.pausedByInterrupt) continue;
      if (sup.requiresSourceInPlay) {
        const src = sup.sourceCardId ? room.cardLookup?.get?.(sup.sourceCardId) : null;
        if (!_isCardActiveInPlay(src)) continue;
      }
      if (sup.whileConditions && !this._evaluateWhileCondition(room, sup)) {
        continue;
      }
      const targetPlayedAtSeq = hasExplicitSeq
        ? options.playedAtSeq
        : Math.max(baseNextSeq, (sup.createdAtSeq || 0) + 1);
      if (this._matchesSuppression(room, sup, targetCard, targetAbility, { playedAtSeq: targetPlayedAtSeq })) {
        return sup;
      }
    }
    return null;
  }

  /**
   * Re-evaluates all active ongoing suppressions after board state changes:
   * removes suppressions whose source left play (when required) and toggles `while_condition` entries.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} [options={}] Optional `{ cardLookup, skipUndo }`.
   * @returns {{ removedIds: string[], toggledIds: string[], battlefieldAffected: boolean }}
   */
  static reevaluateSuppressions(roomOrState, options = {}) {
    const summary = { removedIds: [], toggledIds: [], battlefieldAffected: false };
    const store = this.ensureStore(roomOrState);
    if (!store) return summary;

    const room = this._resolveRoomContext(roomOrState, options);
    const snapshot = [...store.entries];

    for (const sup of snapshot) {
      if (!sup || !sup.active) continue;

      if (sup.requiresSourceInPlay) {
        const sourceCard = sup.sourceCardId ? room.cardLookup?.get?.(sup.sourceCardId) : null;
        if (!_isCardActiveInPlay(sourceCard)) {
          const rem = this.removeSuppression(room, sup.suppressionId, options);
          if (rem.removed) summary.removedIds.push(sup.suppressionId);
          if (rem.battlefieldAffected) summary.battlefieldAffected = true;
          continue;
        }
      }

      if (!sup.pausedByInterrupt && sup.whileConditions) {
        const nowMet = this._evaluateWhileCondition(room, sup);
        if (sup.conditionMet && !nowMet) {
          sup.conditionMet = false;
          summary.toggledIds.push(sup.suppressionId);
          const rest = this._restoreSuppressedOngoing(room, sup, { ...options, keepTrackedIds: false });
          if (rest.battlefieldAffected) summary.battlefieldAffected = true;
        } else if (!sup.conditionMet && nowMet) {
          sup.conditionMet = true;
          summary.toggledIds.push(sup.suppressionId);
          const app = this._suppressActiveOngoingForRecord(room, sup);
          if (app.battlefieldAffected) summary.battlefieldAffected = true;
        }
      }
    }

    this._reevaluateOngoingLedgerConditions(room, summary);

    if (summary.battlefieldAffected && room?.state?.battle) {
      BattleService.recalculate(room);
    }
    NegateStatusService.sync(room);
    return summary;
  }

  /**
   * Removes all active ongoing suppressions owned by `sourceCardId` that require
   * their source card to remain active in play (e.g. when an Artifact is deactivated,
   * flipped face-down, or removed from the Artifact pile).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} sourceCardId Source card instance ID.
   * @param {object} [options={}] Removal options forwarded to `removeSuppression`.
   * @returns {string[]} Removed suppression IDs.
   */
  static removeSuppressionsBySourceCard(roomOrState, sourceCardId, options = {}) {
    const store = this.ensureStore(roomOrState);
    if (!store || !sourceCardId) return [];
    const matchingIds = store.entries
      .filter((s) => s && s.active && s.sourceCardId === sourceCardId && s.requiresSourceInPlay)
      .map((s) => s.suppressionId);
    const removed = [];
    for (const supId of matchingIds) {
      const res = this.removeSuppression(roomOrState, supId, options);
      if (res?.removed) removed.push(supId);
    }
    return removed;
  }

  /**
   * Re-evaluates `while` conditions on active/suspended ongoing ledger records (e.g. `modify_stats`)
   * so ongoing effects cease immediately when their condition fails and reactivate if restored.
   *
   * @private
   */
  static _reevaluateOngoingLedgerConditions(room, summary) {
    const candidates = AbilityExecutionLedger.queryEntries(room, {
      includeAllPhases: true,
      statuses: [EXECUTION_STATUS.ACTIVE, EXECUTION_STATUS.COMPLETED, EXECUTION_STATUS.SUSPENDED],
    });
    if (candidates.length === 0) return;

    const { AbilityControlHelper } = require("../ast/handlers/AbilityControlHelper");
    for (const rec of candidates) {
      if (!rec || !this.isOngoingExecutionRecord(rec)) continue;
      if (rec.steps?.every((s) => s?.action === AST_ACTIONS.NEGATE)) continue;

      const stepCond = rec.steps?.find((s) => s?.effect?.while_condition || s?.effect?.conditions)?.effect;
      const whileConditions =
        stepCond?.while_condition ||
        stepCond?.conditions ||
        (Array.isArray(rec.ability?.conditions) && rec.ability.conditions.length > 0 ? rec.ability.conditions : null);
      if (!whileConditions) continue;

      const sourceCard = rec.cardId ? room.cardLookup?.get?.(rec.cardId) : null;
      const controller = rec.controllerId ? room.state?.players?.get?.(rec.controllerId) : null;
      const inPlayValid = _isCardActiveInPlay(sourceCard);
      const condValid = Boolean(
        inPlayValid &&
        controller &&
        ConditionEvaluator.evaluate(whileConditions, { room, player: controller, card: sourceCard }).valid
      );

      if ((rec.status === EXECUTION_STATUS.ACTIVE || rec.status === EXECUTION_STATUS.COMPLETED) && !condValid) {
        const rev = AbilityExecutionLedger.revertRecordsSimultaneously(room, [rec], controller, {
          targetStatus: EXECUTION_STATUS.SUSPENDED,
          refundActivation: false,
          requireCurrentZoneMatch: true,
          skipDivertedLostSouls: true,
        });
        if (rev.affectedExecs.length > 0) {
          rec._suspendedByCondition = true;
          summary.toggledIds.push(rec.execId);
          if (rev.battlefieldAffected) summary.battlefieldAffected = true;
        }
      } else if (rec.status === EXECUTION_STATUS.SUSPENDED && rec._suspendedByCondition && condValid) {
        if (!this.isAbilitySuppressed(room, sourceCard, rec.ability, { playedAtSeq: rec.playedAtSeq })) {
          const reactRes = AbilityControlHelper.reactivateRecords(room, [rec.execId], {
            onlyRevertedSteps: false,
            skipSpecialInitiative: true,
            preserveExactTargets: true,
            skipUndo: true,
          });
          if (reactRes.reactivatedExecIds.length > 0) {
            rec._suspendedByCondition = false;
            summary.toggledIds.push(rec.execId);
            if (reactRes.battlefieldAffected) summary.battlefieldAffected = true;
          }
        }
      }
    }
  }

  /** Expires `until_end_of_battle` suppressions on battle reset. */
  static onBattleEnd(roomOrState) {
    return this._expireByDurations(roomOrState, [SUPPRESSION_DURATIONS.UNTIL_END_OF_BATTLE]);
  }

  /** Expires `until_end_of_phase` suppressions on phase transition. */
  static onPhaseEnd(roomOrState) {
    return this._expireByDurations(roomOrState, [SUPPRESSION_DURATIONS.UNTIL_END_OF_PHASE]);
  }

  /** Expires `this_turn` suppressions on turn transition. */
  static onTurnEnd(roomOrState) {
    return this._expireByDurations(roomOrState, [SUPPRESSION_DURATIONS.THIS_TURN]);
  }

  /** Expires `one_round` suppressions when round advances past creation round. */
  static onRoundAdvance(roomOrState) {
    const store = this.ensureStore(roomOrState);
    if (!store) return [];
    const currentRound = (roomOrState?.state || roomOrState)?.round || 1;
    const toExpire = store.entries
      .filter((s) => s?.active && s.duration === SUPPRESSION_DURATIONS.ONE_ROUND && currentRound > (s.createdRound || 0))
      .map((s) => s.suppressionId);
    for (const id of toExpire) {
      this.removeSuppression(roomOrState, id, { skipUndo: true });
    }
    return toExpire;
  }

  /**
   * Immediately applies all active ongoing negate suppressions (e.g. `until_end_of_phase`
   * battle negates like Amazing Faith) to a card entering battle or play, suspending any
   * matching active/completed ongoing ledger records (static/passive/modifier abilities).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} card Card instance that just entered play/battle.
   * @param {object} [options={}] Optional `{ cardLookup, skipUndo }`.
   * @returns {{ suppressedExecIds: string[], battlefieldAffected: boolean }}
   */
  static applySuppressionsToCard(roomOrState, card, options = {}) {
    const empty = { suppressedExecIds: [], battlefieldAffected: false };
    const store = this.ensureStore(roomOrState);
    if (!store || store.entries.length === 0 || !card?.id) return empty;

    const room = this._resolveRoomContext(roomOrState, options);
    const suppressedExecIds = [];
    let battlefieldAffected = false;

    for (const sup of store.entries) {
      if (!sup || !sup.active || sup.pausedByInterrupt) continue;
      if (sup.requiresSourceInPlay) {
        const src = sup.sourceCardId ? room.cardLookup?.get?.(sup.sourceCardId) : null;
        if (!_isCardActiveInPlay(src)) continue;
      }
      if (sup.whileConditions) {
        if (!this._evaluateWhileCondition(room, sup)) continue;
      } else if (!sup.conditionMet) {
        continue;
      }

      const res = this._suppressActiveOngoingForRecord(room, sup, { targetCardId: card.id });
      if (res.suppressedExecIds.length > 0) {
        suppressedExecIds.push(...res.suppressedExecIds);
        if (!options.skipUndo && room?.state) {
          this._recordUndoDelta(room, {
            op: "SUPPRESS_CARD",
            suppressionId: sup.suppressionId,
            suppressedExecIds: res.suppressedExecIds,
          });
        }
      }
      if (res.battlefieldAffected) battlefieldAffected = true;
    }

    return { suppressedExecIds, battlefieldAffected };
  }

  /**
   * Lists active suppression records for inspection/testing. */
  static getActiveSuppressions(roomOrState) {
    const store = this.ensureStore(roomOrState);
    if (!store) return [];
    return store.entries.filter((s) => s && s.active);
  }

  /**
   * Reverts a recorded `SUPPRESSION_MUTATION` delta during Chronicle Undo rollback.
   *
   * @param {object} room Active GameRoom.
   * @param {object} delta Undo delta descriptor.
   */
  static applyUndoDelta(room, delta) {
    const store = this.ensureStore(room);
    if (!store || !delta) return;

    if (delta.op === "ADD" && delta.suppressionId) {
      const idx = store.entries.findIndex((e) => e && e.suppressionId === delta.suppressionId);
      if (idx !== -1) {
        const [sup] = store.entries.splice(idx, 1);
        sup.active = false;
        if (Array.isArray(delta.extraSuppressedExecIds) && delta.extraSuppressedExecIds.length > 0) {
          this._restoreSuppressedOngoing(room, { ...sup, suppressedExecIds: delta.extraSuppressedExecIds }, { skipUndo: true });
        }
      }
      NegateStatusService.sync(room);
      return;
    }

    if (delta.op === "REMOVE" && delta.suppressionSnapshot) {
      if (Array.isArray(delta.restoredSnapshots) && delta.restoredSnapshots.length > 0) {
        EffectMutationReverser.revertSnapshots(room, delta.restoredSnapshots, null, { isUndo: true });
      }
      const restored = this._cloneSuppression(delta.suppressionSnapshot);
      restored.active = true;
      if (typeof delta.suppressionIndex === "number" && delta.suppressionIndex >= 0 && delta.suppressionIndex <= store.entries.length) {
        store.entries.splice(delta.suppressionIndex, 0, restored);
      } else {
        store.entries.push(restored);
      }
      NegateStatusService.sync(room);
      return;
    }

    if (delta.op === "PAUSE" && delta.suppressionId) {
      if (Array.isArray(delta.restoredSnapshots) && delta.restoredSnapshots.length > 0) {
        EffectMutationReverser.revertSnapshots(room, delta.restoredSnapshots, null, { isUndo: true });
      }
      const sup = store.entries.find((e) => e && e.suppressionId === delta.suppressionId);
      if (sup) sup.pausedByInterrupt = false;
      NegateStatusService.sync(room);
      return;
    }

    if (delta.op === "RESUME" && delta.suppressionId) {
      const sup = store.entries.find((e) => e && e.suppressionId === delta.suppressionId);
      if (sup) {
        sup.pausedByInterrupt = true;
        if (Array.isArray(delta.suppressedExecIds) && delta.suppressedExecIds.length > 0) {
          this._restoreSuppressedOngoing(room, { ...sup, suppressedExecIds: delta.suppressedExecIds }, { skipUndo: true });
        }
      }
      NegateStatusService.sync(room);
      return;
    }

    if (delta.op === "SUPPRESS_CARD" && delta.suppressionId) {
      const sup = store.entries.find((e) => e && e.suppressionId === delta.suppressionId);
      if (sup && Array.isArray(delta.suppressedExecIds) && delta.suppressedExecIds.length > 0) {
        const removeSet = new Set(delta.suppressedExecIds);
        sup.suppressedExecIds = (sup.suppressedExecIds || []).filter((id) => !removeSet.has(id));
        this._restoreSuppressedOngoing(room, { ...sup, suppressedExecIds: delta.suppressedExecIds }, { skipUndo: true, keepTrackedIds: true });
      }
    }
    NegateStatusService.sync(room);
  }

  /** @private */
  static _expireByDurations(roomOrState, durations) {
    const store = this.ensureStore(roomOrState);
    if (!store) return [];
    const set = new Set(durations);
    const toExpire = store.entries
      .filter((s) => s?.active && set.has(s.duration))
      .map((s) => s.suppressionId);
    for (const id of toExpire) {
      this.removeSuppression(roomOrState, id, { skipUndo: true });
    }
    return toExpire;
  }

  /** @private */
  static _evaluateWhileCondition(room, sup) {
    if (!sup?.whileConditions) return true;
    const sourceCard = sup.sourceCardId ? room.cardLookup?.get?.(sup.sourceCardId) : null;
    const player = sup.controllerId ? room.state?.players?.get?.(sup.controllerId) : null;
    if (!player) return false;
    const res = ConditionEvaluator.evaluate(sup.whileConditions, { room, player, card: sourceCard });
    return Boolean(res?.valid);
  }

  /** @private */
  static _matchesSuppression(room, sup, targetCard, targetAbility, { playedAtSeq }) {
    if (!sup || !targetCard) return false;
    if (sup.sourceCardId && targetCard.id === sup.sourceCardId) {
      if (!sup.sourceAbilityId || !targetAbility?.ability_id || targetAbility.ability_id === sup.sourceAbilityId) {
        return false;
      }
    }

    if (sup.explicitTargetCardIds.length > 0) {
      if (!sup.explicitTargetCardIds.includes(targetCard.id)) return false;
    } else {
      const targetDef = sup.targetDef || {};
      if (!this._matchesScope(targetCard.zone, targetDef.scope)) return false;

      const controller = sup.controllerId ? room.state?.players?.get?.(sup.controllerId) : null;
      const { AbilityControlHelper } = require("../ast/handlers/AbilityControlHelper");
      if (!AbilityControlHelper.matchesCardCriteria(room, controller, targetCard, targetDef, {})) {
        return false;
      }
      if (targetDef.exclude && AbilityControlHelper.matchesCardCriteria(room, controller, targetCard, targetDef.exclude, {})) {
        return false;
      }
    }

    if (!this._matchesAbilityFilters(targetAbility, sup.targetDef, sup.actionFilter)) {
      return false;
    }

    const sourceCard = sup.sourceCardId ? room.cardLookup?.get?.(sup.sourceCardId) : null;
    const allTargetAbilities = targetCard.templateId
      ? AbilityLookup.resolveAbilities(targetCard.templateId, {
          card: targetCard,
          inGameType: targetCard.inGameType,
          inGameAlignment: targetCard.inGameAlignment,
          includePassiveModifiers: true,
        })
      : [];

    const check = AbilityModifierService.canAffectAbility({
      sourceCard,
      sourceAbility: sup.sourceAbility || null,
      targetCard,
      targetAbility: targetAbility || null,
      actionType: AST_ACTIONS.NEGATE,
      sourcePlayedAtSeq: sup.createdAtSeq,
      targetPlayedAtSeq: playedAtSeq,
      allTargetAbilities,
      sideProtectedResolver: (tc, modType, ctx) =>
        tc?.templateId
          ? AbilityLookup.isSideProtectedFrom(tc.templateId, modType, {
              room,
              card: tc,
              inGameType: tc.inGameType,
              inGameAlignment: tc.inGameAlignment,
              ...ctx,
            })
          : false,
      context: { room, sourceCard, actionType: AST_ACTIONS.NEGATE },
    });

    return Boolean(check.affected);
  }

  /** @private */
  static _matchesScope(zone, scope) {
    const tokens = Array.isArray(scope) ? scope : (scope ? [scope] : []);
    if (tokens.length === 0) return true;
    const z = String(zone || "").toLowerCase();
    for (const raw of tokens) {
      const s = String(raw || "").toLowerCase().trim();
      if (s === "any" || s === "all") return true;
      if (s === "in_play" && (z === ZONES.BATTLEFIELD || z === ZONES.TERRITORY)) return true;
      if ((s === "battle" || s === "battlefield") && z === ZONES.BATTLEFIELD) return true;
      if (s === z) return true;
    }
    return false;
  }

  /** @private */
  static _matchesAbilityFilters(targetAbility, targetDef = {}, actionFilter = null) {
    if (targetDef.is_star === true && !targetAbility?.is_star) return false;
    if (targetDef.is_star === false && targetAbility?.is_star) return false;
    if (!actionFilter || !targetAbility) return true;

    const actions = (Array.isArray(targetAbility.effects) ? targetAbility.effects : [])
      .map((e) => String(e?.action || "").toLowerCase().trim())
      .filter(Boolean);
    if (actions.length === 0) return false;
    if (actionFilter.abilityTargetActions?.length > 0) {
      if (!actions.some((a) => actionFilter.abilityTargetActions.includes(a))) return false;
    }
    if (actionFilter.excludeAbilityActions?.length > 0) {
      if (actions.every((a) => actionFilter.excludeAbilityActions.includes(a))) return false;
    }
    return true;
  }

  /** @private */
  static _suppressActiveOngoingForRecord(room, sup, options = {}) {
    const suppressedExecIds = [];
    let battlefieldAffected = false;
    const query = {
      includeAllPhases: true,
      statuses: [EXECUTION_STATUS.ACTIVE, EXECUTION_STATUS.COMPLETED],
    };
    if (options.targetCardId) {
      query.cardId = options.targetCardId;
    }
    const candidates = AbilityExecutionLedger.queryEntries(room, query);
    const controller = sup.controllerId ? room.state?.players?.get?.(sup.controllerId) : null;

    for (const rec of candidates) {
      if (!rec || !this.isOngoingExecutionRecord(rec)) continue;
      if (sup.suppressedExecIds.includes(rec.execId)) continue;
      const targetCard = rec.cardId ? room.cardLookup?.get?.(rec.cardId) : null;
      if (!targetCard) continue;
      const effectivePlayedAtSeq = options.targetCardId
        ? Math.max(rec.playedAtSeq || 0, (sup.createdAtSeq || 0) + 1)
        : rec.playedAtSeq;
      if (!this._matchesSuppression(room, sup, targetCard, rec.ability, { playedAtSeq: effectivePlayedAtSeq })) {
        continue;
      }

      const revertRes = AbilityExecutionLedger.revertRecordsSimultaneously(room, [rec], controller, {
        targetStatus: EXECUTION_STATUS.SUSPENDED,
        refundActivation: false,
        requireCurrentZoneMatch: true,
        skipDivertedLostSouls: true,
        actionFilter: sup.actionFilter,
      });
      if (revertRes.affectedExecs.length > 0) {
        sup.suppressedExecIds.push(rec.execId);
        suppressedExecIds.push(rec.execId);
        if (revertRes.battlefieldAffected) battlefieldAffected = true;
      }
    }
    return { suppressedExecIds, battlefieldAffected };
  }

  /** @private */
  static _restoreSuppressedOngoing(room, sup, options = {}) {
    const empty = { reactivatedExecIds: [], skippedExecIds: [], snapshots: [], logEntries: [], battlefieldAffected: false };
    if (!sup || !Array.isArray(sup.suppressedExecIds) || sup.suppressedExecIds.length === 0) {
      return empty;
    }
    const execIds = [...sup.suppressedExecIds];
    if (!options.keepTrackedIds) {
      sup.suppressedExecIds = [];
    }

    const { AbilityControlHelper } = require("../ast/handlers/AbilityControlHelper");
    return AbilityControlHelper.reactivateRecords(room, execIds, {
      onlyRevertedSteps: false,
      skipSpecialInitiative: true,
      preserveExactTargets: true,
      skipUndo: Boolean(options.skipUndo),
      validateRecord: (r, rec) => {
        if (!rec) return { valid: false, reason: "MISSING_RECORD" };
        if (rec.status !== EXECUTION_STATUS.SUSPENDED && rec.status !== EXECUTION_STATUS.NEGATED) {
          return { valid: false, reason: "ALREADY_ACTIVE" };
        }
        const card = rec.cardId ? r.cardLookup?.get?.(rec.cardId) : null;
        if (!_isCardActiveInPlay(card)) {
          return { valid: false, reason: "CARD_NOT_IN_PLAY" };
        }
        if (this.isAbilitySuppressed(r, card, rec.ability, { playedAtSeq: rec.playedAtSeq })) {
          return { valid: false, reason: "STILL_SUPPRESSED" };
        }
        return { valid: true };
      },
    });
  }

  /** @private */
  static _cloneSuppression(sup) {
    return {
      ...sup,
      explicitTargetCardIds: [...(sup.explicitTargetCardIds || [])],
      suppressedExecIds: [...(sup.suppressedExecIds || [])],
    };
  }

  /** @private */
  static _recordUndoDelta(room, delta) {
    if (!room || !delta) return;
    const { ChronicleRollbackService } = require("./ChronicleRollbackService");
    ChronicleRollbackService.recordSuppressionMutation(room, delta);
  }
}

module.exports = {
  NegateSuppressionService,
  SUPPRESSION_DURATIONS,
};

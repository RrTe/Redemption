// server/src/services/InterruptFrameService.js
const { ZONES } = require("../../../shared/zones");
const { ProtectionService } = require("../../../shared/rules/ProtectionService");
const { AbilityExecutionLedger, EXECUTION_STATUS } = require("./AbilityExecutionLedger");
const { BattleService } = require("./BattleService");
const logger = require("../utils/logger");

const FRAME_STATUS = Object.freeze({
  OPEN: "open",
  CLOSED: "closed",
  ABORTED: "aborted",
});

/**
 * Manages the LIFO Interrupt-Frame stack per Redemption REG v11.1.0 (Interrupt -> How to Play).
 * Keeps interrupted ExecutionRecords suspended until ALL paired effects (including sibling steps,
 * banded/played cards' enqueued Chronicle items, and nested counter-interrupts) finish, then
 * validates and reactivates surviving records in their original activation order.
 */
class InterruptFrameService {
  /** @private */
  static _getState(roomOrState) {
    if (!roomOrState) return null;
    return roomOrState.state || roomOrState;
  }

  /**
   * Ensures the non-schema frame store exists on `room.state`.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @returns {{ seq: number, stack: Array<object> }|null}
   */
  static ensureStore(roomOrState) {
    const state = this._getState(roomOrState);
    if (!state) return null;
    if (!state._interruptFrames) {
      state._interruptFrames = { seq: 0, stack: [] };
    }
    return state._interruptFrames;
  }

  /**
   * Returns the top open frame on the stack, or null if none exist.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @returns {object|null}
   */
  static getTopFrame(roomOrState) {
    const store = this.ensureStore(roomOrState);
    if (!store || store.stack.length === 0) return null;
    return store.stack[store.stack.length - 1] || null;
  }

  /**
   * Checks whether at least one Interrupt frame is currently open.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @returns {boolean}
   */
  static hasOpenFrames(roomOrState) {
    const store = this.ensureStore(roomOrState);
    return Boolean(store && store.stack.length > 0);
  }

  /**
   * Opens a new Interrupt frame on the stack, capturing baseline zone/type metadata
   * for each suspended ExecutionRecord (used for REG L1945-1949 reactivation checks)
   * and registering any sibling Chronicle items belonging to the interrupting card.
   *
   * @param {object} room Active GameRoom.
   * @param {object} params Frame parameters.
   * @returns {object|null} Created InterruptFrame.
   */
  static openFrame(room, params = {}) {
    const store = this.ensureStore(room);
    if (!store) return null;

    const frameId = `frame_${++store.seq}`;
    const rawRecords = Array.isArray(params.suspendedRecords) ? params.suspendedRecords : [];
    const suspendedRecords = rawRecords.map((rec) => {
      const card = rec.cardId ? room.cardLookup?.get?.(rec.cardId) : null;
      const originalZone = card?.zone || "";
      const originalWasInPlay = originalZone === ZONES.BATTLEFIELD || originalZone === ZONES.TERRITORY;
      const originalType = String(card?.inGameType || card?.Type || "");
      const wasEnhancementInBattle = Boolean(
        originalZone === ZONES.BATTLEFIELD && ProtectionService._isEnhancementCard(card)
      );
      return {
        execId: rec.execId,
        cardId: rec.cardId || "",
        originalZone,
        originalWasInPlay,
        originalType,
        wasEnhancementInBattle,
      };
    });

    const pendingSet = new Set();
    if (params.sourceChronicleItemId) {
      const items = room.state?.effectChronicle?.items || [];
      const inChronicle = items.some((it) => it && it.id === params.sourceChronicleItemId);
      if (inChronicle) {
        pendingSet.add(params.sourceChronicleItemId);
      }
    }

    // Track remaining sibling Chronicle items from the same ability group or card (paired effects)
    const chronicleItems = room.state?.effectChronicle?.items || [];
    for (const it of chronicleItems) {
      if (!it || !it.id) continue;
      if (params.sourceAbilityGroupId && it._abilityGroupId === params.sourceAbilityGroupId) {
        pendingSet.add(it.id);
      } else if (params.sourceCardId && it.cardId === params.sourceCardId) {
        pendingSet.add(it.id);
      }
    }

    const frame = {
      frameId,
      sourceExecId: params.sourceExecId || "",
      sourceCardId: params.sourceCardId || "",
      sourceChronicleItemId: params.sourceChronicleItemId || "",
      sourceAbilityGroupId: params.sourceAbilityGroupId || "",
      controllerId: params.controllerId || "",
      suspendedRecords,
      pendingItemIds: Array.from(pendingSet),
      pausedSuppressionIds: Array.isArray(params.pausedSuppressionIds) ? [...params.pausedSuppressionIds] : [],
      status: FRAME_STATUS.OPEN,
    };

    store.stack.push(frame);
    this._recordUndoDelta(room, { op: "PUSH", frameId });
    logger.debug(`[InterruptFrameService] Opened ${frameId} with ${suspendedRecords.length} suspended record(s), ${frame.pendingItemIds.length} pending item(s).`);
    return frame;
  }

  /**
   * Registers newly enqueued Chronicle items (e.g. from Band / Play paired effects)
   * onto the currently open top Interrupt frame so reactivation waits until they complete.
   *
   * @param {object} room Active GameRoom.
   * @param {string[]} itemIds Newly enqueued Chronicle item IDs.
   */
  static trackEnqueuedItems(room, itemIds) {
    if (!Array.isArray(itemIds) || itemIds.length === 0) return;
    const top = this.getTopFrame(room);
    if (!top || top.status !== FRAME_STATUS.OPEN) return;

    const added = [];
    for (const id of itemIds) {
      if (id && !top.pendingItemIds.includes(id)) {
        top.pendingItemIds.push(id);
        added.push(id);
      }
    }
    if (added.length > 0) {
      this._recordUndoDelta(room, { op: "ADD_PENDING", frameId: top.frameId, itemIds: added });
    }
  }

  /**
   * Called when a Chronicle item settles (executed, passed, or skipped).
   * Removes the item ID from tracked frames and drains any top frames whose pending items are empty.
   *
   * @param {object} room Active GameRoom.
   * @param {string|string[]} settledItemIds Settled Chronicle item ID(s).
   * @returns {{ closedFrameIds: string[], reactivatedExecIds: string[], skippedExecIds: Array<object>, snapshots: Array<object>, battlefieldAffected: boolean }}
   */
  static onItemsSettled(room, settledItemIds) {
    const store = this.ensureStore(room);
    const summary = {
      closedFrameIds: [],
      reactivatedExecIds: [],
      skippedExecIds: [],
      snapshots: [],
      battlefieldAffected: false,
    };
    if (!store || store.stack.length === 0) return summary;

    const ids = Array.isArray(settledItemIds) ? settledItemIds : [settledItemIds];
    const idSet = new Set(ids.filter(Boolean));
    for (const frame of store.stack) {
      if (!frame || frame.status !== FRAME_STATUS.OPEN) continue;
      const before = frame.pendingItemIds.length;
      if (before === 0) continue;
      frame.pendingItemIds = frame.pendingItemIds.filter((pid) => !idSet.has(pid));
    }

    return this.drainReadyFrames(room, summary);
  }

  /**
   * Closes a specific frame after a synchronous multi-step `AstEffectRunner.runAbility` completes
   * (when no Chronicle items remain pending for it).
   *
   * @param {object} room Active GameRoom.
   * @param {string} frameId Frame identifier to close if ready.
   * @returns {object} Drain summary.
   */
  static onSynchronousAbilityComplete(room, frameId) {
    const store = this.ensureStore(room);
    if (!store || store.stack.length === 0) {
      return { closedFrameIds: [], reactivatedExecIds: [], skippedExecIds: [], snapshots: [], battlefieldAffected: false };
    }
    const top = this.getTopFrame(room);
    if (!top || (frameId && top.frameId !== frameId)) {
      return { closedFrameIds: [], reactivatedExecIds: [], skippedExecIds: [], snapshots: [], battlefieldAffected: false };
    }
    if (top.pendingItemIds.length > 0) {
      return { closedFrameIds: [], reactivatedExecIds: [], skippedExecIds: [], snapshots: [], battlefieldAffected: false };
    }
    return this.closeTopFrame(room);
  }

  /**
   * Prunes any tracked `pendingItemIds` that are no longer present in `effectChronicle.items`.
   * Prevents open Interrupt frames from stalling permanently if an item settled outside `executeItem`.
   *
   * @param {object} room Active GameRoom.
   */
  static pruneStalePendingItems(room) {
    const store = this.ensureStore(room);
    if (!store || store.stack.length === 0) return;
    const activeIds = new Set(
      (room?.state?.effectChronicle?.items || []).map((it) => it?.id).filter(Boolean)
    );
    for (const frame of store.stack) {
      if (!frame || frame.status !== FRAME_STATUS.OPEN || frame.pendingItemIds.length === 0) continue;
      frame.pendingItemIds = frame.pendingItemIds.filter((pid) => activeIds.has(pid));
    }
  }

  /**
   * Closes all consecutive top frames whose `pendingItemIds` are empty.
   *
   * @param {object} room Active GameRoom.
   * @param {object} [summary] Optional accumulator.
   * @returns {object} Aggregated close summary.
   */
  static drainReadyFrames(room, summary = null) {
    const acc = summary || {
      closedFrameIds: [],
      reactivatedExecIds: [],
      skippedExecIds: [],
      snapshots: [],
      battlefieldAffected: false,
    };
    const store = this.ensureStore(room);
    if (!store) return acc;

    while (store.stack.length > 0) {
      const top = store.stack[store.stack.length - 1];
      if (!top || top.status !== FRAME_STATUS.OPEN || top.pendingItemIds.length > 0) {
        break;
      }
      const res = this.closeTopFrame(room);
      acc.closedFrameIds.push(...res.closedFrameIds);
      acc.reactivatedExecIds.push(...res.reactivatedExecIds);
      acc.skippedExecIds.push(...res.skippedExecIds);
      acc.snapshots.push(...res.snapshots);
      if (res.battlefieldAffected) acc.battlefieldAffected = true;
    }
    return acc;
  }

  /**
   * Closes the top Interrupt frame on the stack and reactivates all surviving suspended records
   * in their original activation order (`seq` asc) per REG Interrupt -> How to Play (L1945-1952).
   *
   * @param {object} room Active GameRoom.
   * @returns {{ closedFrameIds: string[], reactivatedExecIds: string[], skippedExecIds: Array<object>, snapshots: Array<object>, battlefieldAffected: boolean }}
   */
  static closeTopFrame(room) {
    const store = this.ensureStore(room);
    const empty = { closedFrameIds: [], reactivatedExecIds: [], skippedExecIds: [], snapshots: [], battlefieldAffected: false };
    if (!store || store.stack.length === 0) return empty;

    const frame = store.stack.pop();
    const prevSnapshot = {
      ...frame,
      suspendedRecords: frame.suspendedRecords.map((r) => ({ ...r })),
      pendingItemIds: [...frame.pendingItemIds],
      pausedSuppressionIds: [...(frame.pausedSuppressionIds || [])],
    };
    frame.status = FRAME_STATUS.CLOSED;

    const res = this._reactivateFrameRecords(room, frame);
    if (frame.pausedSiContext) {
      const { SpecialInitiativeRuleHelper } = require("./SpecialInitiativeRuleHelper");
      const siRes = SpecialInitiativeRuleHelper.resolveInterruptedSiOnFrameClose(room, frame.pausedSiContext);
      if (siRes?.resumed || siRes?.battlefieldAffected) res.battlefieldAffected = true;
    }
    this._recordUndoDelta(room, {
      op: "CLOSE",
      frameSnapshot: prevSnapshot,
      reactivatedSnapshots: res.snapshots,
    });

    if (res.battlefieldAffected) {
      BattleService.recalculate(room);
    }

    return {
      closedFrameIds: [frame.frameId],
      reactivatedExecIds: res.reactivatedExecIds,
      skippedExecIds: res.skippedExecIds,
      snapshots: res.snapshots,
      battlefieldAffected: res.battlefieldAffected,
    };
  }

  /**
   * Aborts an open frame immediately (used by Negate-on-Interrupt and Interrupt-on-Interrupt)
   * and reactivates its surviving suspended records right away.
   *
   * @param {object} room Active GameRoom.
   * @param {string} frameId Frame identifier to abort.
   * @returns {{ aborted: boolean, reactivatedExecIds: string[], skippedExecIds: Array<object>, snapshots: Array<object>, battlefieldAffected: boolean }}
   */
  static abortFrame(room, frameId) {
    const store = this.ensureStore(room);
    const empty = { aborted: false, reactivatedExecIds: [], skippedExecIds: [], snapshots: [], battlefieldAffected: false };
    if (!store || !frameId) return empty;

    const idx = store.stack.findIndex((f) => f && f.frameId === frameId);
    if (idx === -1) return empty;

    const [frame] = store.stack.splice(idx, 1);
    const prevSnapshot = {
      ...frame,
      suspendedRecords: frame.suspendedRecords.map((r) => ({ ...r })),
      pendingItemIds: [...frame.pendingItemIds],
      pausedSuppressionIds: [...(frame.pausedSuppressionIds || [])],
    };
    frame.status = FRAME_STATUS.ABORTED;

    const res = this._reactivateFrameRecords(room, frame);
    if (frame.pausedSiContext) {
      const { SpecialInitiativeRuleHelper } = require("./SpecialInitiativeRuleHelper");
      const siRes = SpecialInitiativeRuleHelper.resolveInterruptedSiOnFrameClose(room, frame.pausedSiContext);
      if (siRes?.resumed || siRes?.battlefieldAffected) res.battlefieldAffected = true;
    }
    this._recordUndoDelta(room, {
      op: "ABORT",
      frameIndex: idx,
      frameSnapshot: prevSnapshot,
      reactivatedSnapshots: res.snapshots,
    });

    if (res.battlefieldAffected) {
      BattleService.recalculate(room);
    }

    return {
      aborted: true,
      reactivatedExecIds: res.reactivatedExecIds,
      skippedExecIds: res.skippedExecIds,
      snapshots: res.snapshots,
      battlefieldAffected: res.battlefieldAffected,
      abortedSiContext: frame.pausedSiContext || null,
    };
  }

  /**
   * Validates whether a suspended ExecutionRecord is still legal to reactivate per
   * REG v11.1.0 Interrupt -> How to Play (L1945-1949).
   *
   * @param {object} room Active GameRoom.
   * @param {object} suspendedEntry Captured baseline entry from `frame.suspendedRecords`.
   * @returns {{ valid: boolean, reason?: string }}
   */
  static validateSuspendedRecord(room, suspendedEntry) {
    if (!room || !suspendedEntry?.execId) {
      return { valid: false, reason: "INVALID_ENTRY" };
    }
    const rec = AbilityExecutionLedger.getById(room, suspendedEntry.execId);
    if (!rec || rec.status !== EXECUTION_STATUS.SUSPENDED) {
      return { valid: false, reason: "NEGATED_OR_STATUS_CHANGED" };
    }

    const card = suspendedEntry.cardId ? room.cardLookup?.get?.(suspendedEntry.cardId) : null;
    if (!card) {
      return { valid: false, reason: "CARD_MISSING" };
    }

    const curInPlay = card.zone === ZONES.BATTLEFIELD || card.zone === ZONES.TERRITORY;
    // REG L1946-1947: moved from in-play to out-of-play
    if (suspendedEntry.originalWasInPlay && !curInPlay) {
      return { valid: false, reason: "MOVED_OUT_OF_PLAY" };
    }
    // REG L1947-1948: moved from one out-of-play zone to another
    if (!suspendedEntry.originalWasInPlay && suspendedEntry.originalZone && card.zone !== suspendedEntry.originalZone) {
      return { valid: false, reason: "MOVED_BETWEEN_OUT_OF_PLAY_ZONES" };
    }
    // REG L1948: changed card type
    const curType = String(card.inGameType || card.Type || "");
    if (suspendedEntry.originalType && curType && curType.toLowerCase() !== suspendedEntry.originalType.toLowerCase()) {
      return { valid: false, reason: "CARD_TYPE_CHANGED" };
    }
    // REG L1949: Enhancement in battle no longer has a usable character in battle
    if (suspendedEntry.wasEnhancementInBattle && card.zone === ZONES.BATTLEFIELD) {
      const usingChars = ProtectionService._resolveUsingCharacters(card, { room });
      if (!Array.isArray(usingChars) || usingChars.length === 0) {
        return { valid: false, reason: "NO_USABLE_CHARACTER_IN_BATTLE" };
      }
    }

    // Slice 5 hook: check if an ongoing negate suppression currently suppresses this ability
    try {
      const { NegateSuppressionService } = require("./NegateSuppressionService");
      if (
        NegateSuppressionService &&
        typeof NegateSuppressionService.isAbilitySuppressed === "function" &&
        NegateSuppressionService.isAbilitySuppressed(room, card, rec.ability, { playedAtSeq: rec.playedAtSeq })
      ) {
        return { valid: false, reason: "SUPPRESSED_BY_ONGOING_NEGATE" };
      }
    } catch (_err) {
      // NegateSuppressionService is introduced in Slice 5.
    }

    return { valid: true };
  }

  /**
   * Reverts a recorded FRAME_MUTATION delta during Chronicle Undo rollback.
   *
   * @param {object} room Active GameRoom.
   * @param {object} delta Undo delta descriptor.
   */
  static applyUndoDelta(room, delta) {
    const store = this.ensureStore(room);
    if (!store || !delta) return;

    if (delta.op === "PUSH") {
      const idx = store.stack.findIndex((f) => f && f.frameId === delta.frameId);
      if (idx !== -1) store.stack.splice(idx, 1);
      return;
    }

    if (delta.op === "ADD_PENDING") {
      const frame = store.stack.find((f) => f && f.frameId === delta.frameId);
      if (frame && Array.isArray(delta.itemIds)) {
        const rm = new Set(delta.itemIds);
        frame.pendingItemIds = frame.pendingItemIds.filter((id) => !rm.has(id));
      }
      return;
    }

    if (delta.op === "CLOSE" || delta.op === "ABORT") {
      if (Array.isArray(delta.reactivatedSnapshots) && delta.reactivatedSnapshots.length > 0) {
        const { EffectMutationReverser } = require("../ast/EffectMutationReverser");
        EffectMutationReverser.revertSnapshots(room, delta.reactivatedSnapshots, null, { isUndo: true });
      }
      if (delta.frameSnapshot) {
        const restored = {
          ...delta.frameSnapshot,
          status: FRAME_STATUS.OPEN,
          suspendedRecords: (delta.frameSnapshot.suspendedRecords || []).map((r) => ({ ...r })),
          pendingItemIds: [...(delta.frameSnapshot.pendingItemIds || [])],
          pausedSuppressionIds: [...(delta.frameSnapshot.pausedSuppressionIds || [])],
        };
        if (typeof delta.frameIndex === "number" && delta.frameIndex >= 0 && delta.frameIndex <= store.stack.length) {
          store.stack.splice(delta.frameIndex, 0, restored);
        } else {
          store.stack.push(restored);
        }
      }
    }
  }

  /**
   * Clears all open frames on phase transition (safety net).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   */
  static clearFrames(roomOrState) {
    const store = this.ensureStore(roomOrState);
    if (store) {
      store.stack.length = 0;
    }
  }

  /** @private */
  static _reactivateFrameRecords(room, frame) {
    const { AbilityControlHelper } = require("../ast/handlers/AbilityControlHelper");
    const { NegateSuppressionService } = require("./NegateSuppressionService");
    const byExecId = new Map(frame.suspendedRecords.map((e) => [e.execId, e]));
    const pausedSet = new Set(frame.pausedSuppressionIds || []);
    const handledPausedSupIds = new Set();
    const regularExecIds = [];
    let extraBattlefieldAffected = false;

    for (const entry of frame.suspendedRecords) {
      const rec = AbilityExecutionLedger.getById(room, entry.execId);
      const supIds = rec
        ? (rec.steps || [])
            .map((s) => s?.snapshot?.negateRecord?.createdSuppressionId)
            .filter((id) => id && pausedSet.has(id))
        : [];
      if (supIds.length > 0) {
        const validity = this.validateSuspendedRecord(room, entry);
        for (const supId of supIds) {
          handledPausedSupIds.add(supId);
          if (validity.valid) {
            const res = NegateSuppressionService.resumeSuppression(room, supId);
            if (res?.battlefieldAffected) extraBattlefieldAffected = true;
          } else {
            const rem = NegateSuppressionService.removeSuppression(room, supId);
            if (rem?.battlefieldAffected) extraBattlefieldAffected = true;
          }
        }
        if (validity.valid) {
          AbilityExecutionLedger.setStatus(room, rec.execId, EXECUTION_STATUS.COMPLETED, { markReverted: false });
        }
        continue;
      }
      regularExecIds.push(entry.execId);
    }

    const res = AbilityControlHelper.reactivateRecords(room, regularExecIds, {
      onlyRevertedSteps: true,
      skipSpecialInitiative: true, // REG Special Initiative (L4642-4646): reactivating does NOT trigger a 2nd SI
      validateRecord: (r, rec) => this.validateSuspendedRecord(r, byExecId.get(rec.execId)),
    });

    // REG L1948-1949: Discard any battle Enhancement that failed reactivation due to no usable character in battle
    const orphanCardIds = new Set();
    for (const skipped of res.skippedExecIds || []) {
      if (skipped?.reason !== "NO_USABLE_CHARACTER_IN_BATTLE") continue;
      const rec = AbilityExecutionLedger.getById(room, skipped.execId);
      const cardId = rec?.cardId || byExecId.get(skipped.execId)?.cardId;
      if (cardId) orphanCardIds.add(cardId);
    }
    for (const cardId of orphanCardIds) {
      const orphanCard = room.cardLookup?.get?.(cardId);
      if (orphanCard && orphanCard.zone === ZONES.BATTLEFIELD && ProtectionService._isEnhancementCard(orphanCard)) {
        if (BattleService.discardEnhancementFromBattle(room, orphanCard)) {
          res.battlefieldAffected = true;
        }
      }
      // Drop any remaining pending Chronicle items for this discarded Enhancement
      const items = room.state?.effectChronicle?.items;
      if (Array.isArray(items) && items.length > 0) {
        for (let i = items.length - 1; i >= 0; i--) {
          if (items[i]?.cardId === cardId) {
            items.splice(i, 1);
          }
        }
      }
    }

    // Resume any remaining paused ongoing negate suppressions not directly tied to a suspended record
    for (const supId of pausedSet) {
      if (handledPausedSupIds.has(supId)) continue;
      const resumeRes = NegateSuppressionService.resumeSuppression(room, supId);
      if (resumeRes?.battlefieldAffected) extraBattlefieldAffected = true;
    }

    if (extraBattlefieldAffected) {
      res.battlefieldAffected = true;
    }

    if (res.logEntries.length > 0 && typeof room.broadcastGameLog === "function") {
      res.logEntries.forEach((msg) => room.broadcastGameLog(`[Reactivate] ${msg}`));
    }

    return res;
  }

  /** @private */
  static _recordUndoDelta(room, delta) {
    if (!room || !delta) return;
    const { ChronicleRollbackService } = require("./ChronicleRollbackService");
    ChronicleRollbackService.recordFrameMutation(room, delta);
  }
}

module.exports = {
  InterruptFrameService,
  FRAME_STATUS,
};

// server/src/ast/handlers/InterruptHandler.js
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { MODIFIER_BLOCK_REASONS } = require("../../../../shared/rules/AbilityModifierService");
const { AbilityExecutionLedger, EXECUTION_STATUS } = require("../../services/AbilityExecutionLedger");
const { InterruptFrameService } = require("../../services/InterruptFrameService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { SpecialInitiativeRuleHelper } = require("../../services/SpecialInitiativeRuleHelper");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const { AbilityControlHelper } = require("./AbilityControlHelper");
const logger = require("../../utils/logger");

const BLOCK_REASON_LABELS = Object.freeze({
  [MODIFIER_BLOCK_REASONS.DOMINANT_CBN]: "Dominant cannot be interrupted",
  [MODIFIER_BLOCK_REASONS.CANNOT_BE_NEGATED]: "cannot be negated or interrupted",
  [MODIFIER_BLOCK_REASONS.CANNOT_BE_INTERRUPTED]: "cannot be interrupted",
  [MODIFIER_BLOCK_REASONS.CARD_OR_ABILITY_PROTECTED]: "protected from interrupt",
});

/**
 * AST handler for INTERRUPT effects (REG v11.1.0 Interrupt -> How to Play / Special Conditions).
 * Always executes as instant (REG L1958). Temporarily reverses current-phase target abilities
 * without refunding activation limits, opens a LIFO InterruptFrame to await all paired effects,
 * and supports "Interrupt the battle" (REG L1964-1968), Interrupt-on-Interrupt, and Interrupt-on-Negate.
 */
class InterruptHandler {
  /**
   * Executes an INTERRUPT AST effect step.
   *
   * @param {object} context Execution context from AstEffectRunner.
   * @returns {{
   *   success?: boolean,
   *   awaitingTargetSelection?: boolean,
   *   eligible?: object,
   *   snapshot?: object,
   *   logEntry?: string,
   *   error?: string
   * }}
   */
  static execute(context) {
    const {
      room,
      player,
      effect,
      item,
      ability = null,
      options = {},
      previousSnapshot = null,
      stepSnapshots = {},
      sourceExecId = "",
      sourcePlayedAtSeq,
    } = context || {};

    if (!room || !player || !effect) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const sourceCard = context.card || (item?.cardId ? room.cardLookup?.get?.(item.cardId) : null);
    const targetDef = effect.target || {};
    const actionFilter = AbilityControlHelper.buildActionFilter(targetDef);

    const isInterruptTheBattle =
      AbilityControlHelper.isBattleScope(targetDef) &&
      (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_ALL || !targetDef.selection_mode) &&
      (!targetDef.target_type || targetDef.target_type === "card") &&
      !(Array.isArray(options.targetCardIds) && options.targetCardIds.length > 0);

    let candidateRecords = [];
    let resolvedCardIds = [];

    if (isInterruptTheBattle) {
      candidateRecords = this._resolveInterruptTheBattleRecords(
        room,
        player,
        sourceCard,
        sourceExecId,
        targetDef,
        actionFilter
      );
      resolvedCardIds = Array.from(new Set(candidateRecords.map((r) => r.cardId).filter(Boolean)));
    } else {
      const resolved = AbilityControlHelper.resolveTargetRecords(room, player, effect, {
        sourceCard,
        ability,
        options,
        previousSnapshot,
        stepSnapshots,
        sourceExecId,
        action: AST_ACTIONS.INTERRUPT,
      });
      if (resolved.awaitingTargetSelection) {
        return {
          awaitingTargetSelection: true,
          eligible: resolved.eligible,
        };
      }
      candidateRecords = resolved.records;
      resolvedCardIds = resolved.targetCardIds;
    }

    // Never self-interrupt the exact currently executing record
    if (sourceExecId) {
      candidateRecords = candidateRecords.filter((r) => r.execId !== sourceExecId);
    }

    const { affectable, blocked } = AbilityControlHelper.filterAffectableRecords(
      room,
      sourceCard,
      ability,
      AST_ACTIONS.INTERRUPT,
      candidateRecords,
      { sourcePlayedAtSeq }
    );

    const siMatch = SpecialInitiativeRuleHelper.matchActiveSiContext(room, player, sourceCard, ability, effect, options);
    const matchedSiCtx = siMatch.matched ? siMatch.siCtx : null;

    const telegraphIds = Array.from(
      new Set([
        ...resolvedCardIds,
        ...affectable.map((r) => r.cardId).filter(Boolean),
        ...(matchedSiCtx?.sourceCardId ? [matchedSiCtx.sourceCardId] : []),
      ])
    );

    if (telegraphIds.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard?.id || item?.cardId || "",
        targetCardIds: telegraphIds,
        action: AST_ACTIONS.INTERRUPT,
        durationMs: 500,
      });
    }

    // Temporarily reverse affectable abilities without refunding activation count (REG Interrupt -> How to Play).
    // Never revert movements that brought the interrupting sourceCard itself into play.
    const revertRes = AbilityExecutionLedger.revertRecordsSimultaneously(room, affectable, player, {
      targetStatus: EXECUTION_STATUS.SUSPENDED,
      refundActivation: false,
      requireCurrentZoneMatch: true,
      skipDivertedLostSouls: true,
      actionFilter,
      refundReason: "interrupted",
      excludeCardIds: sourceCard?.id ? [sourceCard.id] : [],
    });

    // Chained Interrupt-on-Interrupt: abort/release inner interrupt frames so their targets resume during outer paired effects
    const reactivatedSnapshots = [];
    if (revertRes.abortedFrameIds.length > 0) {
      for (const innerFrameId of revertRes.abortedFrameIds) {
        const abortRes = InterruptFrameService.abortFrame(room, innerFrameId);
        if (abortRes?.snapshots?.length) reactivatedSnapshots.push(...abortRes.snapshots);
        if (abortRes?.battlefieldAffected) revertRes.battlefieldAffected = true;
      }
    }

    // Pause ongoing negate suppressions during this Interrupt frame (restores suppressed ongoing effects while paused)
    const pausedRestoredIds = new Set();
    if (revertRes.removedSuppressionIds.length > 0) {
      const pauseRes = this._pauseOngoingSuppressions(room, revertRes.removedSuppressionIds);
      if (pauseRes.snapshots.length > 0) reactivatedSnapshots.push(...pauseRes.snapshots);
      if (pauseRes.battlefieldAffected) revertRes.battlefieldAffected = true;
      for (const id of pauseRes.restoredExecIds) pausedRestoredIds.add(id);
    }

    // Chained Interrupt-on-Negate: immediately reactivate abilities that the interrupted Negate had negated
    const remainingReactIds = revertRes.reactivateExecIds.filter((id) => !pausedRestoredIds.has(id));
    if (remainingReactIds.length > 0) {
      const reactRes = AbilityControlHelper.reactivateRecords(room, remainingReactIds, {
        onlyRevertedSteps: false,
        skipSpecialInitiative: true,
      });
      if (reactRes.snapshots.length > 0) reactivatedSnapshots.push(...reactRes.snapshots);
      if (reactRes.battlefieldAffected) revertRes.battlefieldAffected = true;
    }

    // Open LIFO InterruptFrame when at least one ability or paused SI removal was suspended
    let frame = null;
    if (affectable.length > 0 || matchedSiCtx) {
      frame = InterruptFrameService.openFrame(room, {
        sourceExecId,
        sourceCardId: sourceCard?.id || item?.cardId || "",
        sourceChronicleItemId: item?.id || "",
        sourceAbilityGroupId: item?._abilityGroupId || "",
        controllerId: player.sessionId,
        suspendedRecords: affectable,
        pausedSuppressionIds: revertRes.removedSuppressionIds,
      });
      if (matchedSiCtx && frame) {
        SpecialInitiativeRuleHelper.attachSiToInterruptFrame(room, matchedSiCtx, frame);
      }
    }

    if (revertRes.battlefieldAffected) {
      BattleService.recalculate(room);
    }

    const snapshot = {
      action: AST_ACTIONS.INTERRUPT,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: sourceCard?.id || item?.cardId || "",
      targetCardIds: telegraphIds,
      interruptRecord: {
        frameId: frame?.frameId || null,
        suspendedExecIds: affectable.map((r) => r.execId),
        affectedExecs: revertRes.affectedExecs,
        reactivatedSnapshots,
        interruptedSiContext: matchedSiCtx,
      },
    };

    const logEntry = this._buildLogEntry(
      room,
      player,
      sourceCard,
      affectable,
      blocked,
      isInterruptTheBattle,
      resolvedCardIds
    );
    logger.debug(`[InterruptHandler] Interrupted ${affectable.length} record(s), blocked ${blocked.length}, frame=${frame?.frameId || "none"}.`);

    return {
      success: true,
      snapshot,
      logEntry,
    };
  }

  /**
   * Resolves the 3 target sets of "Interrupt the battle" per REG Interrupt -> Special Conditions (L1964-1968):
   * 1. All active/completed abilities on cards in or played in the current battle.
   * 2. Abilities with effects defeating one of controller's characters in battle.
   * 3. Abilities on the last card played in the current battle if played by an opponent.
   *
   * @private
   */
  static _resolveInterruptTheBattleRecords(room, player, sourceCard, sourceExecId, targetDef, actionFilter) {
    const byId = new Map();
    const addIfValid = (rec) => {
      if (!rec || byId.has(rec.execId)) return;
      if (sourceExecId && rec.execId === sourceExecId) return;
      if (sourceCard && rec.cardId === sourceCard.id) return;
      if (!AbilityControlHelper.matchesRecordAbilityFilters(rec, targetDef, actionFilter)) return;
      byId.set(rec.execId, rec);
    };

    // 1. All active (ongoing, not completed) abilities in the current battle (REG L390, L1966)
    for (const rec of AbilityExecutionLedger.getCurrentBattleEntries(room, {
      statuses: [EXECUTION_STATUS.ACTIVE],
    })) {
      addIfValid(rec);
    }

    // 2. Abilities defeating one of controller's characters in battle
    const phaseEntries = AbilityExecutionLedger.queryEntries(room, {
      statuses: [EXECUTION_STATUS.ACTIVE, EXECUTION_STATUS.COMPLETED],
    });
    for (const rec of phaseEntries) {
      if (Array.isArray(rec.defeatingPlayerIds) && rec.defeatingPlayerIds.includes(player.sessionId)) {
        addIfValid(rec);
      }
    }

    // 3. Abilities on the last card played in current battle if played by opponent
    for (const rec of AbilityExecutionLedger.getLastOpponentBattleCardEntries(room, player.sessionId)) {
      addIfValid(rec);
    }

    return Array.from(byId.values()).sort((a, b) => (a.seq || 0) - (b.seq || 0));
  }

  /** @private */
  static _pauseOngoingSuppressions(room, suppressionIds) {
    const out = { restoredExecIds: [], snapshots: [], battlefieldAffected: false };
    const { NegateSuppressionService } = require("../../services/NegateSuppressionService");
    for (const supId of suppressionIds) {
      const res = NegateSuppressionService.pauseSuppression(room, supId);
      if (res?.restoredExecIds?.length) out.restoredExecIds.push(...res.restoredExecIds);
      if (res?.snapshots?.length) out.snapshots.push(...res.snapshots);
      if (res?.battlefieldAffected) out.battlefieldAffected = true;
    }
    return out;
  }

  /** @private */
  static _buildLogEntry(room, player, sourceCard, affectable, blocked, isInterruptTheBattle, targetCardIds = []) {
    const srcLabel = sourceCard ? formatCardLink(sourceCard) : "ability";
    const parts = [];

    const formatCardIdList = (ids) =>
      Array.from(
        new Set(
          (Array.isArray(ids) ? ids : [])
            .filter((cid) => cid && cid !== sourceCard?.id)
            .map((cid) => {
              const c = room.cardLookup?.get?.(cid);
              return c ? formatCardLink(c) : null;
            })
            .filter(Boolean)
        )
      );

    if (affectable.length > 0) {
      const names = Array.from(
        new Set(
          affectable.map((rec) => {
            const c = rec.cardId ? room.cardLookup?.get?.(rec.cardId) : null;
            return c ? formatCardLink(c) : (rec.abilityId || "ability");
          })
        )
      );
      if (isInterruptTheBattle) {
        parts.push(`${player.name}'s ${srcLabel} interrupts the battle (${names.join(", ")}).`);
      } else {
        parts.push(`${player.name}'s ${srcLabel} interrupts ${names.join(", ")}.`);
      }
    }

    if (blocked.length > 0) {
      const notes = blocked.map((b) => {
        const c = b.record?.cardId ? room.cardLookup?.get?.(b.record.cardId) : null;
        const label = c ? formatCardLink(c) : (b.record?.abilityId || "ability");
        const reasonText = BLOCK_REASON_LABELS[b.reason] || "unaffected";
        return `${label} (${reasonText})`;
      });
      if (affectable.length === 0) {
        const targetNames = formatCardIdList(targetCardIds);
        if (targetNames.length > 0) {
          parts.push(`${player.name}'s ${srcLabel} targets ${targetNames.join(", ")}.`);
        }
      }
      parts.push(`Unaffected: ${notes.join(", ")}.`);
    }

    if (parts.length === 0) {
      const targetNames = formatCardIdList(targetCardIds);
      if (targetNames.length > 0) {
        return isInterruptTheBattle
          ? `${player.name}'s ${srcLabel} interrupts the battle (${targetNames.join(", ")}; no active ability to interrupt).`
          : `${player.name}'s ${srcLabel} targets ${targetNames.join(", ")} (no active ability to interrupt).`;
      }
      return isInterruptTheBattle
        ? `${player.name}'s ${srcLabel} interrupts the battle (no active abilities affected).`
        : `${player.name}'s ${srcLabel} finds no active abilities to interrupt.`;
    }

    return parts.join(" ");
  }
}

module.exports = { InterruptHandler };

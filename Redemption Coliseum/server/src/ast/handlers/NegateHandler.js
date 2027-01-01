// server/src/ast/handlers/NegateHandler.js
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { MODIFIER_BLOCK_REASONS } = require("../../../../shared/rules/AbilityModifierService");
const { AbilityExecutionLedger, EXECUTION_STATUS } = require("../../services/AbilityExecutionLedger");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { NegateStatusService } = require("../../services/NegateStatusService");
const { SpecialInitiativeRuleHelper } = require("../../services/SpecialInitiativeRuleHelper");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const { AbilityControlHelper } = require("./AbilityControlHelper");
const logger = require("../../utils/logger");

const MAX_NEGATE_CASCADE_DEPTH = 32;

const BLOCK_REASON_LABELS = Object.freeze({
  [MODIFIER_BLOCK_REASONS.DOMINANT_CBN]: "Dominant cannot be negated",
  [MODIFIER_BLOCK_REASONS.CANNOT_BE_NEGATED]: "cannot be negated",
  [MODIFIER_BLOCK_REASONS.CANNOT_BE_INTERRUPTED]: "cannot be interrupted",
  [MODIFIER_BLOCK_REASONS.CANNOT_BE_PREVENTED]: "cannot be prevented",
  [MODIFIER_BLOCK_REASONS.CARD_OR_ABILITY_PROTECTED]: "protected from negate",
  [MODIFIER_BLOCK_REASONS.SELF_NEGATE]: "cannot negate itself",
});

/**
 * AST handler for NEGATE effects (REG v11.1.0 Negate -> How to Play / Special Conditions).
 * Supports instant reversal of active/completed current-phase abilities, simultaneous
 * newest-to-oldest rollback, CBI/CBN/Dominant immunity, chained Negate-on-Negate reactivation,
 * Negate-on-Interrupt frame abortion, and clean delegation to ongoing suppression (Slice 5).
 */
class NegateHandler {
  /**
   * Executes a NEGATE AST effect step.
   *
   * @param {object} context Execution context from AstEffectRunner.
   * @param {import('../../rooms/GameRoom').GameRoom} context.room Active game room.
   * @param {object} context.player Acting player.
   * @param {object} context.effect AST effect node.
   * @param {object} context.item Chronicle item being executed.
   * @param {object} [context.ability] Resolved AST ability.
   * @param {object} [context.options] Execution options (`targetCardIds`, etc.).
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
    const resolved = AbilityControlHelper.resolveTargetRecords(room, player, effect, {
      sourceCard,
      ability,
      options,
      previousSnapshot,
      stepSnapshots,
      sourceExecId,
      action: AST_ACTIONS.NEGATE,
    });

    if (resolved.awaitingTargetSelection) {
      return {
        awaitingTargetSelection: true,
        eligible: resolved.eligible,
      };
    }

    const { affectable, blocked } = AbilityControlHelper.filterAffectableRecords(
      room,
      sourceCard,
      ability,
      AST_ACTIONS.NEGATE,
      resolved.records,
      { sourcePlayedAtSeq }
    );

    const siMatch = SpecialInitiativeRuleHelper.matchActiveSiContext(room, player, sourceCard, ability, effect, options);
    let negatedSiContext = null;
    if (siMatch.matched && siMatch.siCtx) {
      SpecialInitiativeRuleHelper.markSiNegated(room, siMatch.siCtx);
      negatedSiContext = siMatch.siCtx;
    }

    const telegraphIds = Array.from(
      new Set([
        ...resolved.targetCardIds,
        ...affectable.map((r) => r.cardId).filter(Boolean),
        ...(negatedSiContext?.sourceCardId ? [negatedSiContext.sourceCardId] : []),
      ])
    );

    if (telegraphIds.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard?.id || item?.cardId || "",
        targetCardIds: telegraphIds,
        action: AST_ACTIONS.NEGATE,
        durationMs: 500,
      });
    }

    const { AbilityModifierService } = require("../../../../shared/rules/AbilityModifierService");
    // A Dominant negating "in battle" (e.g. Son of God) negates abilities of cards in battle
    // without unwinding battle-entry movements (play/add_to_battle/band) or aborting the battle.
    const preserveBattlePresence = Boolean(
      AbilityModifierService.isDominant(sourceCard) &&
      AbilityControlHelper.isBattleScope(effect?.target)
    );

    // Simultaneously reverse all affectable target abilities (newest -> oldest per REG L2039-2042)
    const revertRes = AbilityExecutionLedger.revertRecordsSimultaneously(room, affectable, player, {
      targetStatus: EXECUTION_STATUS.NEGATED,
      refundActivation: true,
      requireCurrentZoneMatch: true,
      skipDivertedLostSouls: true,
      actionFilter: resolved.actionFilter,
      refundReason: "negated",
      preserveBattlePresence,
    });

    const cascadeRes = this.applyNegateCascade(room, player, revertRes, {
      sourceCardId: sourceCard?.id || item?.cardId || "",
      sourceExecId,
    });
    if (cascadeRes.battlefieldAffected) {
      revertRes.battlefieldAffected = true;
    }
    const reactivateRes = {
      reactivatedExecIds: cascadeRes.reactivatedExecIds,
      skippedExecIds: cascadeRes.skippedExecIds,
      snapshots: cascadeRes.reactivatedSnapshots,
      logEntries: cascadeRes.logEntries,
      battlefieldAffected: cascadeRes.battlefieldAffected,
    };

    // Hook 4: Ongoing negate suppression registration (Slice 5 & REG p. 58).
    // Per REG p. 58: "A negate effect that prevents uncompleted abilities from activating
    // is ongoing, as a prevent." When an instant targeted negate hits a card in play/set-aside
    // (e.g. Territory) whose abilities have not yet completed/activated, suppress it until
    // end of battle so entering battle cannot trigger its immediate or choice_group abilities.
    let createdSuppressionId = null;
    let suppressionSpec = null;
    if (
      AbilityControlHelper.isOngoingNegateEffect(effect) &&
      this._shouldRegisterOngoingSuppression(effect, resolved)
    ) {
      const rawTargetIds = Array.isArray(resolved.targetCardIds) ? resolved.targetCardIds : [];
      const isTargetedOngoing = rawTargetIds.length > 0;
      const filteredTargetIds = isTargetedOngoing
        ? this._collectPreventableTargetIds(
            room,
            sourceCard,
            ability,
            rawTargetIds,
            blocked,
            sourcePlayedAtSeq
          )
        : [];
      if (!isTargetedOngoing || filteredTargetIds.length > 0) {
        suppressionSpec = {
          sourceCardId: sourceCard?.id || item?.cardId || "",
          controllerId: player.sessionId,
          ability,
          effect,
          targetCardIds: [...filteredTargetIds],
          sourcePlayedAtSeq,
        };
        createdSuppressionId = this._registerOngoingSuppression(room, player, sourceCard, ability, effect, {
          targetCardIds: filteredTargetIds,
          sourcePlayedAtSeq,
          affectableRecords: affectable,
        });
      }
    } else if (this._shouldRegisterPreventUncompletedSuppression(room, sourceCard, ability, effect, resolved)) {
      const targetIdsForSuppression = this._collectPreventableTargetIds(
        room,
        sourceCard,
        ability,
        resolved.targetCardIds,
        blocked,
        sourcePlayedAtSeq
      );
      if (targetIdsForSuppression.length > 0) {
        const suppressEffect = {
          ...effect,
          duration: "until_end_of_battle",
        };
        suppressionSpec = {
          sourceCardId: sourceCard?.id || item?.cardId || "",
          controllerId: player.sessionId,
          ability,
          effect: suppressEffect,
          targetCardIds: [...targetIdsForSuppression],
          sourcePlayedAtSeq,
        };
        createdSuppressionId = this._registerOngoingSuppression(room, player, sourceCard, ability, suppressEffect, {
          targetCardIds: targetIdsForSuppression,
          sourcePlayedAtSeq,
          affectableRecords: affectable,
        });
      }
    }

    if (revertRes.battlefieldAffected || reactivateRes.battlefieldAffected) {
      BattleService.recalculate(room);
    }
    NegateStatusService.sync(room);

    const reactivatedSnapshots = cascadeRes.reactivatedSnapshots;

    const allTargetsBlocked = Boolean(
      affectable.length === 0 &&
      !negatedSiContext &&
      !createdSuppressionId &&
      blocked.length > 0
    );
    const isManualSelection =
      effect?.target?.selection_mode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
      effect?.target?.selection_mode === AST_SELECTION_MODES.MANUAL_OPPONENT;
    const resolvedTargetWithoutBlock = Boolean(
      isManualSelection &&
      resolved.targetCardIds.length > 0 &&
      !allTargetsBlocked
    );

    const snapshot = {
      action: AST_ACTIONS.NEGATE,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: sourceCard?.id || item?.cardId || "",
      targetCardIds: telegraphIds,
      negateRecord: {
        affectedExecs: revertRes.affectedExecs,
        createdSuppressionId,
        suppressionSpec,
        reactivatedSnapshots,
        abortedFrameIds: revertRes.abortedFrameIds,
        negatedSiContext,
        retriggeredSiContexts: cascadeRes.retriggeredSiContexts,
        allTargetsBlocked,
        resolvedTargetWithoutBlock,
      },
    };

    const logEntry = this._buildLogEntry(
      room,
      player,
      sourceCard,
      affectable,
      blocked,
      reactivateRes,
      createdSuppressionId,
      resolved.targetCardIds,
      negatedSiContext
    );
    logger.debug(`[NegateHandler] Negated ${affectable.length} record(s), blocked ${blocked.length}.`);

    return {
      success: true,
      snapshot,
      logEntry,
    };
  }

  /**
   * Executes the shared post-reversal Negate cascade for arbitrary-depth N-level chains:
   * 1. Removes ongoing suppressions owned by negated targets.
   * 2. Aborts open Interrupt frames owned by negated targets.
   * 3. Cancels any Special Initiative windows re-triggered by negated targets.
   * 4. Reactivates previously negated abilities (recursively re-applying prior Negates).
   * 5. Re-triggers Special Initiative contexts negated by negated targets on the settled board.
   *
   * @param {object} room Active GameRoom.
   * @param {object|null} player Acting player.
   * @param {object} revertRes Aggregated result from `AbilityExecutionLedger.revertRecordsSimultaneously`.
   * @param {object} [options={}] Optional `{ sourceCardId, sourceExecId, visitedExecIds, cascadeDepth }`.
   * @returns {{
   *   reactivatedSnapshots: Array<object>,
   *   reactivatedExecIds: string[],
   *   skippedExecIds: Array<object>,
   *   logEntries: string[],
   *   retriggeredSiContexts: Array<object>,
   *   battlefieldAffected: boolean
   * }}
   */
  static applyNegateCascade(room, player, revertRes, options = {}) {
    const empty = {
      reactivatedSnapshots: [],
      reactivatedExecIds: [],
      skippedExecIds: [],
      logEntries: [],
      retriggeredSiContexts: [],
      battlefieldAffected: false,
    };
    if (!room || !revertRes) return empty;

    const cascadeDepth = Number(options.cascadeDepth || 0);
    if (cascadeDepth >= MAX_NEGATE_CASCADE_DEPTH) {
      logger.warn(`[NegateHandler] Max negate cascade depth (${MAX_NEGATE_CASCADE_DEPTH}) reached; stopping recursion.`);
      return empty;
    }

    const visitedExecIds = options.visitedExecIds instanceof Set ? options.visitedExecIds : new Set();
    let battlefieldAffected = false;

    // Hook 1: Remove ongoing suppressions owned by negated targets
    const removedSupRes = revertRes.removedSuppressionIds?.length > 0
      ? this._removeSuppressedOngoingNegates(room, revertRes.removedSuppressionIds)
      : { restoredExecIds: [], snapshots: [], battlefieldAffected: false };
    if (removedSupRes.battlefieldAffected) battlefieldAffected = true;

    // Hook 2: Abort open Interrupt frames owned by negated targets
    const abortedFrameReactivations = [];
    const pendingRetriggerSiContexts = [...(revertRes.retriggerSiContexts || [])];
    if (revertRes.abortedFrameIds?.length > 0) {
      const frameRes = this._abortInterruptedFrames(room, revertRes.abortedFrameIds);
      abortedFrameReactivations.push(...frameRes.snapshots);
      if (frameRes.abortedSiContexts?.length) {
        pendingRetriggerSiContexts.push(...frameRes.abortedSiContexts);
      }
      if (frameRes.battlefieldAffected) battlefieldAffected = true;
    }

    // Hook 2a: Cancel Special Initiative windows that were opened by the just-negated counter-Negate
    for (const cancelCtx of revertRes.cancelRetriggeredSiContexts || []) {
      SpecialInitiativeRuleHelper.cancelRetriggeredSpecialInitiative(room, cancelCtx);
    }

    // Hook 3: Reactivate abilities restored by negating a prior Negate (recursive for depth N)
    const alreadyRestoredSet = new Set(removedSupRes.restoredExecIds);
    const remainingReactivateIds = (revertRes.reactivateExecIds || []).filter(
      (id) => id && !alreadyRestoredSet.has(id) && !visitedExecIds.has(id)
    );
    const reactivatedExecIds = [...removedSupRes.restoredExecIds];
    const skippedExecIds = [];
    const subSnapshots = [];
    const logEntries = [];

    if (remainingReactivateIds.length > 0) {
      const subReact = AbilityControlHelper.reactivateRecords(room, remainingReactivateIds, {
        onlyRevertedSteps: false,
        skipSpecialInitiative: true,
        restoreAsMuchAsPossible: true,
        visitedExecIds,
        cascadeDepth: cascadeDepth + 1,
      });
      reactivatedExecIds.push(...subReact.reactivatedExecIds);
      skippedExecIds.push(...subReact.skippedExecIds);
      subSnapshots.push(...subReact.snapshots);
      logEntries.push(...subReact.logEntries);
      if (subReact.battlefieldAffected) battlefieldAffected = true;
    }

    // Hook 2b: REG Special Initiative (L4638-4640) — re-trigger SI on the settled post-reactivation board
    const retriggeredSiContexts = [];
    const seenSiItemIds = new Set();
    for (const siCtx of pendingRetriggerSiContexts) {
      if (!siCtx) continue;
      const itemKey = siCtx.siItem?.id || "";
      if (itemKey && seenSiItemIds.has(itemKey)) continue;
      if (itemKey) seenSiItemIds.add(itemKey);

      const retRes = SpecialInitiativeRuleHelper.retriggerSpecialInitiative(room, siCtx, {
        retriggeredByCardId: options.sourceCardId || "",
        retriggeredByExecId: options.sourceExecId || "",
      });
      if (retRes?.retriggered || retRes?.resumedWithoutSi) {
        retriggeredSiContexts.push(siCtx);
      }
    }

    return {
      reactivatedSnapshots: [
        ...removedSupRes.snapshots,
        ...abortedFrameReactivations,
        ...subSnapshots,
      ],
      reactivatedExecIds,
      skippedExecIds,
      logEntries,
      retriggeredSiContexts,
      battlefieldAffected,
    };
  }

  /**
   * Re-registers an ongoing/prevent suppression from a serialized spec when a previously
   * negated Negate ability reactivates in a depth-4+ chain.
   *
   * @param {object} room Active GameRoom.
   * @param {object|null} spec Saved suppression specification from `negateRecord.suppressionSpec`.
   * @param {Array<object>} [affectableRecords=[]] Records just re-negated by the reactivating Negate.
   * @returns {string|null} Newly registered suppressionId or null.
   */
  static registerSuppressionFromSpec(room, spec, affectableRecords = []) {
    if (!room || !spec || !spec.effect) return null;
    const sourceCard = spec.sourceCardId ? room.cardLookup?.get?.(spec.sourceCardId) : null;
    const player = spec.controllerId ? room.state?.players?.get?.(spec.controllerId) : null;
    if (!player) return null;
    return this._registerOngoingSuppression(room, player, sourceCard, spec.ability || null, spec.effect, {
      targetCardIds: Array.isArray(spec.targetCardIds) ? [...spec.targetCardIds] : [],
      sourcePlayedAtSeq: spec.sourcePlayedAtSeq,
      affectableRecords,
    });
  }

  /**
   * Optional Slice 4 hook: aborts any active Interrupt frames owned by a negated Interrupt.
   *
   * @private
   */
  static _abortInterruptedFrames(room, frameIds) {
    try {
      const { InterruptFrameService } = require("../../services/InterruptFrameService");
      if (InterruptFrameService && typeof InterruptFrameService.abortFrame === "function") {
        const snapshots = [];
        const abortedSiContexts = [];
        let battlefieldAffected = false;
        for (const frameId of frameIds) {
          const res = InterruptFrameService.abortFrame(room, frameId);
          if (res?.snapshots?.length) snapshots.push(...res.snapshots);
          if (res?.abortedSiContext) abortedSiContexts.push(res.abortedSiContext);
          if (res?.battlefieldAffected) battlefieldAffected = true;
        }
        return { snapshots, abortedSiContexts, battlefieldAffected };
      }
    } catch (_err) {
      // InterruptFrameService is introduced in Slice 4.
    }
    return { snapshots: [], abortedSiContexts: [], battlefieldAffected: false };
  }

  /**
   * Optional Slice 5 hook: removes ongoing negate suppressions whose source negate was negated.
   *
   * @private
   */
  static _removeSuppressedOngoingNegates(room, suppressionIds) {
    const out = { restoredExecIds: [], snapshots: [], battlefieldAffected: false };
    const { NegateSuppressionService } = require("../../services/NegateSuppressionService");
    for (const supId of suppressionIds) {
      const res = NegateSuppressionService.removeSuppression(room, supId);
      if (res?.restoredExecIds?.length) out.restoredExecIds.push(...res.restoredExecIds);
      if (res?.snapshots?.length) out.snapshots.push(...res.snapshots);
      if (res?.battlefieldAffected) out.battlefieldAffected = true;
    }
    return out;
  }

  /**
   * Targeted ongoing negates (e.g. manual_controller / manual_opponent) must only register
   * an ongoing suppression when at least one valid target was resolved.
   *
   * @private
   */
  static _shouldRegisterOngoingSuppression(effect, resolved) {
    const mode = effect?.target?.selection_mode;
    const isAutoAll = !mode || mode === AST_SELECTION_MODES.AUTOMATIC_ALL;
    if (isAutoAll) return true;
    return Array.isArray(resolved?.targetCardIds) && resolved.targetCardIds.length > 0;
  }

  /**
   * Determines whether an instant targeted negate should register an `until_end_of_battle`
   * prevent suppression per REG p. 58 (e.g., negating a card in Territory before it blocks).
   *
   * @private
   */
  static _shouldRegisterPreventUncompletedSuppression(room, sourceCard, ability, effect, resolved) {
    if (!effect || effect.action !== AST_ACTIONS.NEGATE) return false;
    const mode = effect?.target?.selection_mode;
    if (!mode || mode === AST_SELECTION_MODES.AUTOMATIC_ALL || mode === AST_SELECTION_MODES.AUTOMATIC_LAST) {
      return false;
    }
    if (!Array.isArray(resolved?.targetCardIds) || resolved.targetCardIds.length === 0) {
      return false;
    }
    const { AbilityLookup } = require("../AbilityLookup");
    const { ZONES } = require("../../../../shared/zones");
    const eligibleZones = new Set([ZONES.TERRITORY, ZONES.BATTLEFIELD, ZONES.ARTIFACT, ZONES.SET_ASIDE, ZONES.LAND_OF_BONDAGE]);
    return resolved.targetCardIds.some((cid) => {
      if (!cid || cid === sourceCard?.id) return false;
      const targetCard = room.cardLookup?.get?.(cid);
      if (!targetCard || !eligibleZones.has(targetCard.zone)) return false;
      if (!targetCard.templateId) return false;
      const abs = AbilityLookup.resolveAbilities(targetCard.templateId, {
        card: targetCard,
        inGameType: targetCard.inGameType,
        inGameAlignment: targetCard.inGameAlignment,
        includePassiveModifiers: false,
      });
      return Array.isArray(abs) && abs.length > 0;
    });
  }

  /**
   * Filters target card IDs to those eligible for ongoing prevent suppression,
   * excluding self and targets protected against negate by side-level modifiers.
   *
   * @private
   */
  static _collectPreventableTargetIds(room, sourceCard, ability, targetCardIds, blocked, sourcePlayedAtSeq) {
    const { AbilityModifierService } = require("../../../../shared/rules/AbilityModifierService");
    const { AbilityLookup } = require("../AbilityLookup");
    const { ZONES } = require("../../../../shared/zones");
    const eligibleZones = new Set([ZONES.TERRITORY, ZONES.BATTLEFIELD, ZONES.ARTIFACT, ZONES.SET_ASIDE, ZONES.LAND_OF_BONDAGE]);
    const blockedCardIds = new Set(
      (Array.isArray(blocked) ? blocked : [])
        .map((b) => b?.record?.cardId)
        .filter(Boolean)
    );
    const out = [];
    for (const cid of Array.isArray(targetCardIds) ? targetCardIds : []) {
      if (!cid || cid === sourceCard?.id || blockedCardIds.has(cid)) continue;
      const tc = room.cardLookup?.get?.(cid);
      if (!tc || !eligibleZones.has(tc.zone)) continue;
      if (AbilityControlHelper.isCardCannotBeNegated(room, tc, sourceCard, ability)) continue;
      if (!tc.templateId) {
        out.push(cid);
        continue;
      }
      const sideCheck = AbilityModifierService.canAffectAbility({
        sourceCard,
        sourceAbility: ability || null,
        targetCard: tc,
        targetAbility: null,
        actionType: AST_ACTIONS.NEGATE,
        sourcePlayedAtSeq,
        sideProtectedResolver: (card, modType, ctx) =>
          card?.templateId
            ? AbilityLookup.isSideProtectedFrom(card.templateId, modType, {
                room,
                card,
                inGameType: card.inGameType,
                inGameAlignment: card.inGameAlignment,
                ...ctx,
              })
            : false,
        context: { room, sourceCard, actionType: AST_ACTIONS.NEGATE },
      });
      if (sideCheck.affected) {
        out.push(cid);
      }
    }
    return out;
  }

  /**
   * Registers an ongoing negate suppression record via NegateSuppressionService.
   *
   * @private
   */
  static _registerOngoingSuppression(room, player, sourceCard, ability, effect, meta) {
    const { NegateSuppressionService } = require("../../services/NegateSuppressionService");
    const initialSuppressedExecIds = Array.isArray(meta?.affectableRecords)
      ? meta.affectableRecords
          .filter((r) => NegateSuppressionService.isOngoingExecutionRecord(r))
          .map((r) => r.execId)
      : [];
    const rec = NegateSuppressionService.registerSuppression(room, {
      sourceCard,
      sourceCardId: sourceCard?.id || "",
      controllerId: player.sessionId,
      ability,
      effect,
      targetCardIds: meta?.targetCardIds || [],
      sourcePlayedAtSeq: meta?.sourcePlayedAtSeq,
      initialSuppressedExecIds,
    });
    return rec?.suppressionId || null;
  }

  /** @private */
  static _buildLogEntry(
    room,
    player,
    sourceCard,
    affectable,
    blocked,
    reactivateRes,
    createdSuppressionId,
    targetCardIds = [],
    negatedSiContext = null
  ) {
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
      parts.push(`${player.name}'s ${srcLabel} negates ${names.join(", ")}.`);
    } else if (negatedSiContext?.sourceCardId) {
      const siCard = negatedSiContext.sourceCard || room.cardLookup?.get?.(negatedSiContext.sourceCardId);
      const siLabel = siCard ? formatCardLink(siCard) : "paused ability";
      parts.push(`${player.name}'s ${srcLabel} negates ${siLabel}.`);
    }

    if (reactivateRes?.reactivatedExecIds?.length > 0) {
      parts.push(`Restored ${reactivateRes.reactivatedExecIds.length} previously negated ability(ies).`);
    }

    if (blocked.length > 0) {
      const blockedNotes = blocked
        .filter((b) => b.reason !== MODIFIER_BLOCK_REASONS.SELF_NEGATE)
        .map((b) => {
          const c = b.record?.cardId ? room.cardLookup?.get?.(b.record.cardId) : null;
          const label = c ? formatCardLink(c) : (b.record?.abilityId || "ability");
          const reasonText = BLOCK_REASON_LABELS[b.reason] || "unaffected";
          return `${label} (${reasonText})`;
        });
      if (blockedNotes.length > 0) {
        if (parts.length === 0) {
          const targetNames = formatCardIdList(targetCardIds);
          if (targetNames.length > 0) {
            parts.push(`${player.name}'s ${srcLabel} targets ${targetNames.join(", ")}.`);
          }
        }
        parts.push(`Unaffected: ${blockedNotes.join(", ")}.`);
      }
    }

    if (parts.length === 0) {
      const targetNames = formatCardIdList(targetCardIds);
      if (createdSuppressionId) {
        return targetNames.length > 0
          ? `${player.name}'s ${srcLabel} establishes an ongoing negate targeting ${targetNames.join(", ")}.`
          : `${player.name}'s ${srcLabel} establishes an ongoing negate.`;
      }
      if (targetNames.length > 0) {
        return `${player.name}'s ${srcLabel} targets ${targetNames.join(", ")} (no active ability to negate).`;
      }
      return `${player.name}'s ${srcLabel} finds no active abilities to negate.`;
    }

    return parts.join(" ");
  }
}

module.exports = { NegateHandler };

// server/src/ast/handlers/AbilityControlHelper.js
const {
  AST_ACTIONS,
  AST_SELECTION_MODES,
  AST_SCOPES,
  AST_EFFECT_TYPES,
} = require("../../../../shared/astConstants");
const { ZONES } = require("../../../../shared/zones");
const { AbilityModifierService, ABILITY_MODIFIER_TYPES } = require("../../../../shared/rules/AbilityModifierService");
const { AbilityExecutionLedger, EXECUTION_STATUS } = require("../../services/AbilityExecutionLedger");
const { TargetSelectionService } = require("../TargetSelectionService");
const { AbilityLookup } = require("../AbilityLookup");
const { EffectMutationReverser } = require("../EffectMutationReverser");
const { parseTargetCount } = require("../TargetCountResolver");
const { SelectorComposer } = require("../../../../shared/rules/SelectorComposer");
const logger = require("../../utils/logger");

const BATTLE_SCOPE_TOKENS = new Set([AST_SCOPES.BATTLE, ZONES.BATTLEFIELD]);
const ONGOING_DURATIONS = new Set([
  "permanent",
  "until_end_of_battle",
  "while_condition",
  "this_turn",
  "until_end_of_phase",
  "one_round",
]);

/**
 * Shared ability-targeting, protection-filtering, and reactivation helpers
 * used by both NegateHandler (Slice 3) and InterruptHandler (Slice 4).
 */
class AbilityControlHelper {
  /**
   * Determines whether an AST effect node represents an ongoing negate effect.
   * Note: Per REG Interrupt -> How to Play (L1958), Interrupt is ALWAYS instant.
   *
   * @param {object} effect AST effect node.
   * @returns {boolean} True if effect should also register an ongoing suppression.
   */
  static isOngoingNegateEffect(effect) {
    if (!effect || effect.action !== AST_ACTIONS.NEGATE) return false;
    if (effect.effect_type === AST_EFFECT_TYPES.ONGOING) return true;
    const dur = String(effect.duration || "").toLowerCase().trim();
    return ONGOING_DURATIONS.has(dur);
  }

  /**
   * Checks whether a target definition scopes strictly to the current battle.
   *
   * @param {object} [targetDef={}] AST target definition.
   * @returns {boolean} True if scope targets battle.
   */
  static isBattleScope(targetDef = {}) {
    const raw = Array.isArray(targetDef.scope)
      ? targetDef.scope
      : (targetDef.scope ? [targetDef.scope] : []);
    return raw.length > 0 && raw.every((s) => BATTLE_SCOPE_TOKENS.has(String(s).toLowerCase().trim()));
  }

  /**
   * Builds an actionFilter descriptor for EffectMutationReverser from a target definition.
   *
   * @param {object} [targetDef={}] AST target definition.
   * @returns {{ abilityTargetActions: string[], excludeAbilityActions: string[] }|null}
   */
  static buildActionFilter(targetDef = {}) {
    const abilityTargetActions = Array.isArray(targetDef.ability_target_actions)
      ? targetDef.ability_target_actions.map((a) => String(a || "").toLowerCase().trim()).filter(Boolean)
      : [];
    const excludeAbilityActions = Array.isArray(targetDef.exclude_ability_actions)
      ? targetDef.exclude_ability_actions.map((a) => String(a || "").toLowerCase().trim()).filter(Boolean)
      : [];
    if (abilityTargetActions.length === 0 && excludeAbilityActions.length === 0) {
      return null;
    }
    return { abilityTargetActions, excludeAbilityActions };
  }

  /**
   * Evaluates whether a ledger record matches star-ability and action-filter constraints.
   * Per REG Negate -> Special Conditions (L2043-2044), generic "abilities" includes star abilities.
   *
   * @param {object} record ExecutionRecord.
   * @param {object} [targetDef={}] AST target definition.
   * @param {object|null} [actionFilter=null] Pre-built action filter.
   * @returns {boolean} True if the record matches ability-level filters.
   */
  static matchesRecordAbilityFilters(record, targetDef = {}, actionFilter = null) {
    if (!record) return false;
    if (targetDef.is_star === true && !record.isStarAbility) return false;
    if (targetDef.is_star === false && record.isStarAbility) return false;

    const filter = actionFilter !== undefined ? actionFilter : this.buildActionFilter(targetDef);
    if (!filter) return true;

    return Array.isArray(record.steps) && record.steps.some(
      (step) => step && !step.reverted && step.snapshot && EffectMutationReverser.matchesActionFilter(step.snapshot, filter)
    );
  }

  /**
   * Checks whether a card matches a target definition's non-zone criteria.
   * Used when matching ledger records whose source card may have already moved
   * (e.g. self-removed battle Enhancements).
   *
   * @param {object} room Active GameRoom.
   * @param {object} actingPlayer Acting player.
   * @param {object} card Candidate card instance.
   * @param {object} targetDef AST target definition.
   * @param {object} [context={}] Filter context.
   * @returns {boolean} True if card matches.
   */
  static matchesCardCriteria(room, actingPlayer, card, targetDef = {}, context = {}) {
    if (!card) return false;
    const ownerId = card.controllerId || card.ownerId || "";
    const zoneOwner = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0
      ? SelectorComposer.resolveScanZoneOwner(targetDef)
      : (targetDef.zone_owner || "either");

    if (zoneOwner === "controller" && actingPlayer && ownerId !== actingPlayer.sessionId) {
      return false;
    }
    if (zoneOwner === "opponent" && actingPlayer && ownerId === actingPlayer.sessionId) {
      return false;
    }

    return TargetSelectionService.matchesFilter(card, targetDef, {
      ...context,
      room,
      actingPlayer,
      candidateZone: card.zone,
      candidateOwnerId: ownerId,
    });
  }

  /**
   * Extracts target card IDs from a prior step's snapshot for `chained_target` selection.
   *
   * @param {object|null} snapshot Previous step snapshot.
   * @returns {string[]} Extracted card IDs.
   */
  static extractChainedCardIds(snapshot) {
    if (!snapshot) return [];
    const ids = new Set();
    if (Array.isArray(snapshot.targetCardIds)) {
      snapshot.targetCardIds.forEach((id) => id && ids.add(id));
    }
    if (Array.isArray(snapshot.movedCards)) {
      snapshot.movedCards.forEach((m) => m?.cardId && ids.add(m.cardId));
    }
    if (Array.isArray(snapshot.discardedCards)) {
      snapshot.discardedCards.forEach((m) => m?.cardId && ids.add(m.cardId));
    }
    if (Array.isArray(snapshot.modifications)) {
      snapshot.modifications.forEach((m) => m?.cardId && ids.add(m.cardId));
    }
    if (Array.isArray(snapshot.immunityChanges)) {
      snapshot.immunityChanges.forEach((m) => m?.cardId && ids.add(m.cardId));
    }
    if (snapshot.cardId && ids.size === 0) {
      ids.add(snapshot.cardId);
    }
    return Array.from(ids);
  }

  /**
   * Determines whether a card is fully protected from `negate` by `cannot_be_negated`
   * (Dominant inherent CBN, card/side-level `cannot_be_negated`, runtime granted CBN,
   * or every resolved ability on the card carrying `cannot_be_negated` / `is_negatable: false`).
   *
   * @param {object} room Active GameRoom.
   * @param {object|null} card Candidate target card.
   * @param {object|null} [sourceCard=null] Source card attempting to negate.
   * @param {object|null} [sourceAbility=null] Source ability attempting to negate.
   * @returns {boolean} True if the card cannot be negated.
   */
  static isCardCannotBeNegated(room, card, sourceCard = null, sourceAbility = null) {
    if (!card) return false;
    if (AbilityModifierService.isDominant(card)) return true;

    const sideProtectedResolver = (tc, modType, ctx) =>
      tc?.templateId
        ? AbilityLookup.isSideProtectedFrom(tc.templateId, modType, {
            room,
            card: tc,
            inGameType: tc.inGameType,
            inGameAlignment: tc.inGameAlignment,
            ...ctx,
          })
        : false;

    const modOpts = {
      sideProtectedResolver,
      context: { room, sourceCard, sourceAbility, actionType: AST_ACTIONS.NEGATE },
    };

    if (AbilityModifierService.hasModifier(card, null, ABILITY_MODIFIER_TYPES.CANNOT_BE_NEGATED, modOpts)) {
      return true;
    }

    if (card.templateId) {
      const abilities = AbilityLookup.resolveAbilities(card.templateId, {
        card,
        inGameType: card.inGameType,
        inGameAlignment: card.inGameAlignment,
        includePassiveModifiers: false,
      });
      if (Array.isArray(abilities) && abilities.length > 0) {
        const allCbn = abilities.every((ab) =>
          AbilityModifierService.hasModifier(card, ab, ABILITY_MODIFIER_TYPES.CANNOT_BE_NEGATED, {
            ...modOpts,
            allTargetAbilities: abilities,
          })
        );
        if (allCbn) return true;
        return false;
      }
    }

    // Fallback for synthetic test cards without a cards_logic.json templateId
    if (!card.templateId && /\bcannot\s+be\s+negated\b/i.test(String(card.SpecialAbility || ""))) {
      return true;
    }
    return false;
  }

  /**
   * Resolves target ExecutionRecords and target card IDs for a Negate or Interrupt effect.
   *
   * @param {object} room Active GameRoom.
   * @param {object} actingPlayer Acting player.
   * @param {object} effect AST effect node.
   * @param {object} [context={}] Execution context (`sourceCard`, `options`, `previousSnapshot`, `stepSnapshots`, `action`).
   * @returns {{
   *   awaitingTargetSelection?: boolean,
   *   eligible?: object,
   *   records: Array<object>,
   *   targetCardIds: string[],
   *   actionFilter: object|null
   * }}
   */
  static resolveTargetRecords(room, actingPlayer, effect, context = {}) {
    const targetDef = effect?.target || {};
    const action = context.action || effect?.action || AST_ACTIONS.NEGATE;
    const sourceCard = context.sourceCard || context.card || null;
    const options = context.options || {};
    const actionFilter = this.buildActionFilter(targetDef);
    const mode = targetDef.selection_mode || AST_SELECTION_MODES.AUTOMATIC_ALL;
    const excludeExecId = context.sourceExecId || "";

    const activeStatuses = [EXECUTION_STATUS.ACTIVE, EXECUTION_STATUS.COMPLETED];
    const queryBase = {
      statuses: activeStatuses,
      excludeExecId,
      currentBattleOnly: this.isBattleScope(targetDef),
    };

    // 1. Automatic self targeting
    if (mode === AST_SELECTION_MODES.AUTOMATIC_SELF) {
      if (!sourceCard) return { records: [], targetCardIds: [], actionFilter };
      const records = AbilityExecutionLedger.queryEntries(room, {
        ...queryBase,
        cardId: sourceCard.id,
      }).filter((r) => this.matchesRecordAbilityFilters(r, targetDef, actionFilter));
      return { records, targetCardIds: [sourceCard.id], actionFilter };
    }

    // 2. Automatic last played/activated ability
    if (mode === AST_SELECTION_MODES.AUTOMATIC_LAST) {
      const candidates = AbilityExecutionLedger.queryEntries(room, queryBase);
      for (let i = candidates.length - 1; i >= 0; i--) {
        const rec = candidates[i];
        if (sourceCard && rec.cardId === sourceCard.id && action === AST_ACTIONS.NEGATE && rec.abilityId === context.ability?.ability_id) {
          continue;
        }
        if (!this.matchesRecordAbilityFilters(rec, targetDef, actionFilter)) continue;
        const recCard = room.cardLookup?.get?.(rec.cardId);
        if (recCard && !this.matchesCardCriteria(room, actingPlayer, recCard, targetDef, { sourceCard, actionType: action })) {
          continue;
        }
        return { records: [rec], targetCardIds: rec.cardId ? [rec.cardId] : [], actionFilter };
      }
      return { records: [], targetCardIds: [], actionFilter };
    }

    // 3. Chained target from previous step (or ref_step)
    if (mode === AST_SELECTION_MODES.CHAINED_TARGET) {
      const refSnap =
        (targetDef.ref_step && context.stepSnapshots?.[targetDef.ref_step]) ||
        context.previousSnapshot ||
        null;
      const chainedIds = Array.isArray(options.targetCardIds) && options.targetCardIds.length > 0
        ? options.targetCardIds
        : this.extractChainedCardIds(refSnap);
      if (chainedIds.length === 0) {
        return { records: [], targetCardIds: [], actionFilter };
      }
      const records = AbilityExecutionLedger.queryEntries(room, {
        ...queryBase,
        cardIds: chainedIds,
      }).filter((r) => this.matchesRecordAbilityFilters(r, targetDef, actionFilter));
      return { records, targetCardIds: chainedIds, actionFilter };
    }

    // 4. Explicit card IDs provided (from manual selection or reactivation)
    if (Array.isArray(options.targetCardIds) && options.targetCardIds.length > 0) {
      const records = AbilityExecutionLedger.queryEntries(room, {
        ...queryBase,
        cardIds: options.targetCardIds,
      }).filter((r) => this.matchesRecordAbilityFilters(r, targetDef, actionFilter));
      return { records, targetCardIds: [...options.targetCardIds], actionFilter };
    }

    // 5. Evaluate eligible target cards via TargetSelectionService
    const eligible = TargetSelectionService.resolveEligibleTargets(room, actingPlayer, targetDef, {
      room,
      sourceCard,
      actorCard: options.actorCard || context.actorCard,
      actionType: action,
      effect,
      effectType: effect?.effect_type,
      previousSnapshot: context.previousSnapshot || null,
      options,
    });

    const isManual =
      mode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
      mode === AST_SELECTION_MODES.MANUAL_OPPONENT;

    // Also include current-battle/phase ledger cards that moved out of play (e.g. self-discarded Enhancement)
    const eligibleIdSet = new Set(eligible.eligibleCardIds || []);
    const ledgerCandidates = AbilityExecutionLedger.queryEntries(room, queryBase);
    for (const rec of ledgerCandidates) {
      if (!rec.cardId || eligibleIdSet.has(rec.cardId)) continue;
      if (!this.matchesRecordAbilityFilters(rec, targetDef, actionFilter)) continue;
      const recCard = room.cardLookup?.get?.(rec.cardId);
      if (!recCard) continue;
      if (action === AST_ACTIONS.NEGATE && this.isCardCannotBeNegated(room, recCard, sourceCard, context.ability)) {
        continue;
      }
      if (this.isBattleScope(targetDef) && !rec.playedInBattle) continue;
      if (this.matchesCardCriteria(room, actingPlayer, recCard, targetDef, { sourceCard, actionType: action })) {
        eligibleIdSet.add(rec.cardId);
      }
    }

    // REG Special Initiative (L4631-4633): Keep self-removed SI source card targetable
    const activeSiCtx = room?._activeSpecialInitiativeContext;
    if (activeSiCtx?.state === "PENDING_RESPONSE" && activeSiCtx.sourceCardId && !eligibleIdSet.has(activeSiCtx.sourceCardId)) {
      const siSrcCard = activeSiCtx.sourceCard || room.cardLookup?.get?.(activeSiCtx.sourceCardId);
      const siBlockedCbn = action === AST_ACTIONS.NEGATE && this.isCardCannotBeNegated(room, siSrcCard, sourceCard, context.ability);
      if (siSrcCard && !siBlockedCbn && this.matchesCardCriteria(room, actingPlayer, siSrcCard, targetDef, { sourceCard, actionType: action })) {
        eligibleIdSet.add(activeSiCtx.sourceCardId);
      }
    }

    const mergedCardIds = Array.from(eligibleIdSet);

    if (isManual && !options.isReactivation && mergedCardIds.length > 0) {
      const countInfo = parseTargetCount(targetDef, effect?.count, {
        room,
        player: actingPlayer,
        sourceCard,
        eligibleCount: mergedCardIds.length,
        previousSnapshot: context.previousSnapshot,
        options,
      });
      const updatedEligible = {
        ...eligible,
        eligibleCardIds: mergedCardIds,
        minTargets: countInfo.hasCustomMin
          ? Math.min(targetDef.count.min_value, mergedCardIds.length)
          : Math.min(countInfo.count || 1, mergedCardIds.length),
        maxTargets: countInfo.hasCustomMax
          ? Math.min(targetDef.count.max_value, mergedCardIds.length)
          : (countInfo.isAll ? mergedCardIds.length : Math.min(countInfo.count || 1, mergedCardIds.length)),
        requiresSelection: true,
      };
      return {
        awaitingTargetSelection: true,
        eligible: updatedEligible,
        records: [],
        targetCardIds: [],
        actionFilter,
      };
    }

    if (mergedCardIds.length === 0) {
      return { records: [], targetCardIds: [], actionFilter };
    }

    const records = ledgerCandidates.filter(
      (r) => eligibleIdSet.has(r.cardId) && this.matchesRecordAbilityFilters(r, targetDef, actionFilter)
    );
    return { records, targetCardIds: mergedCardIds, actionFilter };
  }

  /**
   * Evaluates viability of a Negate or Interrupt step for AbilityResolver pre-checks.
   *
   * @param {object} room Active GameRoom.
   * @param {object} actingPlayer Acting player.
   * @param {object} effect AST effect node.
   * @param {object|null} sourceCard Source card instance.
   * @returns {boolean} True if step has viable targets or establishes an ongoing suppression.
   */
  static hasViableTargets(room, actingPlayer, effect, sourceCard = null) {
    if (!effect) return false;
    if (this.isOngoingNegateEffect(effect)) return true;

    const { SpecialInitiativeRuleHelper } = require("../../services/SpecialInitiativeRuleHelper");
    if (SpecialInitiativeRuleHelper.matchActiveSiContext(room, actingPlayer, sourceCard, null, effect).matched) {
      return true;
    }

    const targetDef = effect.target || {};
    if (effect.action === AST_ACTIONS.INTERRUPT && this.isBattleScope(targetDef)) {
      const battleEntries = AbilityExecutionLedger.getCurrentBattleEntries(room);
      if (battleEntries.length > 0) return true;
      const bfCards = room?.state?.battlefield || [];
      return bfCards.some((c) => c && c.id !== sourceCard?.id);
    }

    const resolved = this.resolveTargetRecords(room, actingPlayer, effect, {
      sourceCard,
      action: effect.action,
    });
    if (resolved.awaitingTargetSelection) {
      return (resolved.eligible?.eligibleCardIds?.length || 0) > 0;
    }
    return resolved.records.length > 0 || resolved.targetCardIds.length > 0;
  }

  /**
   * Filters candidate ExecutionRecords through AbilityModifierService (CBI/CBN/Dominant/Self-Negate/Protection).
   * CBI/CBN/Dominant targets remain targetable (never throw); blocked entries are returned separately for logging.
   *
   * @param {object} room Active GameRoom.
   * @param {object|null} sourceCard Card executing negate/interrupt.
   * @param {object|null} sourceAbility AST ability executing negate/interrupt.
   * @param {string} action AST_ACTIONS.NEGATE or AST_ACTIONS.INTERRUPT.
   * @param {Array<object>} records Candidate ExecutionRecords.
   * @param {object} [options={}] Optional `{ sourcePlayedAtSeq }`.
   * @returns {{ affectable: Array<object>, blocked: Array<{ record: object, reason: string }> }}
   */
  static filterAffectableRecords(room, sourceCard, sourceAbility, action, records, options = {}) {
    const affectable = [];
    const blocked = [];
    if (!Array.isArray(records) || records.length === 0) {
      return { affectable, blocked };
    }

    const sourcePlayedAtSeq =
      typeof options.sourcePlayedAtSeq === "number"
        ? options.sourcePlayedAtSeq
        : AbilityExecutionLedger.getCurrentSeq(room) + 1;

    const sideProtectedResolver = (targetCard, modType, ctx) => {
      if (!targetCard?.templateId) return false;
      return AbilityLookup.isSideProtectedFrom(targetCard.templateId, modType, {
        room,
        card: targetCard,
        inGameType: targetCard.inGameType,
        inGameAlignment: targetCard.inGameAlignment,
        ...ctx,
      });
    };

    for (const rec of records) {
      if (!rec) continue;
      const targetCard = rec.cardId ? room.cardLookup?.get?.(rec.cardId) : null;
      const targetTemplateId = targetCard?.templateId || rec.templateId || "";
      const allTargetAbilities = targetTemplateId
        ? AbilityLookup.resolveAbilities(targetTemplateId, {
            card: targetCard,
            inGameType: targetCard?.inGameType,
            inGameAlignment: targetCard?.inGameAlignment,
            includePassiveModifiers: true,
          })
        : [];

      const check = AbilityModifierService.canAffectAbility({
        sourceCard,
        sourceAbility,
        targetCard: targetCard || { id: rec.cardId, templateId: rec.templateId },
        targetAbility: rec.ability || null,
        actionType: action,
        sourcePlayedAtSeq,
        targetPlayedAtSeq: rec.playedAtSeq,
        allTargetAbilities,
        sideProtectedResolver,
        context: { room, sourceCard, actionType: action },
      });

      if (check.affected) {
        affectable.push(rec);
      } else {
        logger.debug(
          `[AbilityControlHelper] Blocked ${action} by ${sourceCard?.Name || sourceCard?.id || "unknown"} on ${targetCard?.Name || rec.cardId || "?"} (${rec.abilityId || "unknown"}): reason=${check.reason}`
        );
        blocked.push({ record: rec, reason: check.reason });
      }
    }

    return { affectable, blocked };
  }

  /**
   * Reactivates (re-executes) a list of ExecutionRecords in original activation order (`seq` asc).
   * Shared by Negate-on-Negate (Slice 3), InterruptFrameService (Slice 4), and Chronicle Undo.
   *
   * @param {object} room Active GameRoom.
   * @param {Array<string|object>} execIdsOrRecords Execution IDs or ExecutionRecord objects.
   * @param {object} [options={}] Reactivation options:
   *   `onlyRevertedSteps` (default false), `validateRecord`, `skipSpecialInitiative` (default true),
   *   `preserveExactTargets` (default false), `skipUndo` (default false).
   * @returns {{
   *   reactivatedExecIds: string[],
   *   skippedExecIds: Array<{ execId: string, reason: string }>,
   *   snapshots: Array<object>,
   *   logEntries: string[],
   *   battlefieldAffected: boolean
   * }}
   */
  static reactivateRecords(room, execIdsOrRecords, options = {}) {
    const { AstEffectRunner } = require("../AstEffectRunner");
    const result = {
      reactivatedExecIds: [],
      skippedExecIds: [],
      snapshots: [],
      logEntries: [],
      battlefieldAffected: false,
    };

    if (!room || !Array.isArray(execIdsOrRecords) || execIdsOrRecords.length === 0) {
      return result;
    }

    const uniqueMap = new Map();
    for (const entry of execIdsOrRecords) {
      const rec = typeof entry === "string" ? AbilityExecutionLedger.getById(room, entry) : entry;
      if (rec && !uniqueMap.has(rec.execId)) {
        uniqueMap.set(rec.execId, rec);
      }
    }

    const ordered = Array.from(uniqueMap.values()).sort((a, b) => (a.seq || 0) - (b.seq || 0));
    const visitedExecIds = options.visitedExecIds instanceof Set ? options.visitedExecIds : new Set();
    const cascadeDepth = Number(options.cascadeDepth || 0);

    room._isReactivatingEffects = (room._isReactivatingEffects || 0) + 1;
    try {
      for (const rec of ordered) {
        if (visitedExecIds.has(rec.execId)) {
          result.skippedExecIds.push({ execId: rec.execId, reason: "CYCLE_GUARD" });
          continue;
        }
        visitedExecIds.add(rec.execId);

        if (typeof options.validateRecord === "function") {
          const check = options.validateRecord(room, rec);
          if (!check?.valid) {
            result.skippedExecIds.push({ execId: rec.execId, reason: check?.reason || "INVALID_ON_REACTIVATION" });
            continue;
          }
        }

        const card = rec.cardId ? room.cardLookup?.get?.(rec.cardId) : null;
        const controller = rec.controllerId ? room.state?.players?.get?.(rec.controllerId) : null;
        if (!controller) {
          result.skippedExecIds.push({ execId: rec.execId, reason: "MISSING_CONTROLLER" });
          continue;
        }

        const sortedSteps = [...(rec.steps || [])].sort((a, b) => (a.stepIndex || 0) - (b.stepIndex || 0));
        let prevSnap = null;
        let anyStepExecuted = false;

        for (const step of sortedSteps) {
          if (!step) continue;
          if (options.onlyRevertedSteps && !step.reverted) continue;
          if (
            options.skipControlSteps &&
            (step.action === AST_ACTIONS.NEGATE || step.action === AST_ACTIONS.INTERRUPT)
          ) {
            continue;
          }

          const isInterruptStep = step.action === AST_ACTIONS.INTERRUPT;
          const isAutoAll = step.selectionMode === AST_SELECTION_MODES.AUTOMATIC_ALL;

          // REG L1950-1952: automatic_all outside interrupted Interrupts refreshes targets via handler
          // (with isReactivation & room._isReactivatingEffects suppressing triggers, prompts, SI, telegraphs).
          // All other steps (including interrupted Interrupts per REG L1969 and Negate-on-Negate partial restore)
          // restore their recorded mutation via EffectMutationReverser.reapplySnapshot.
          const shouldRefreshAutoAll = Boolean(
            !options.preserveExactTargets &&
            !options.restoreAsMuchAsPossible &&
            isAutoAll &&
            !isInterruptStep &&
            step.effect
          );

          if (!shouldRefreshAutoAll && step.snapshot) {
            const reapplyRes = EffectMutationReverser.reapplySnapshot(room, step.snapshot, controller, {
              requireCurrentZoneMatch: true,
              skipDivertedLostSouls: true,
              restoreAsMuchAsPossible: Boolean(options.restoreAsMuchAsPossible),
              sourceExecId: rec.execId,
              visitedExecIds,
              cascadeDepth,
            });
            if (reapplyRes?.snapshot) {
              step.snapshot = reapplyRes.snapshot;
              step.reverted = false;
              prevSnap = reapplyRes.snapshot;
              result.snapshots.push(reapplyRes.snapshot);
              anyStepExecuted = true;
              if (reapplyRes.battlefieldAffected || AbilityExecutionLedger._stepTouchedBattlefield(reapplyRes.snapshot)) {
                result.battlefieldAffected = true;
              }
            }
            continue;
          }

          if (!step.effect) continue;

          const stepOptions = {
            isReactivation: true,
            skipSpecialInitiative: true,
          };

          const syntheticItem = {
            id: rec.chronicleItemId || `${rec.execId}_reactivate`,
            cardId: rec.cardId,
            templateId: rec.templateId,
            controllerId: rec.controllerId,
            abilityId: rec.abilityId,
            title: card?.Name || "Card",
          };

          const runRes = AstEffectRunner.runSingleEffect(step.effect, {
            room,
            player: controller,
            card,
            item: syntheticItem,
            ability: rec.ability,
            options: stepOptions,
            previousSnapshot: prevSnap,
            sourceExecId: rec.execId,
            sourcePlayedAtSeq: rec.playedAtSeq,
          });

          if (runRes?.handled && runRes.snapshot) {
            step.snapshot = runRes.snapshot;
            step.reverted = false;
            prevSnap = runRes.snapshot;
            result.snapshots.push(runRes.snapshot);
            anyStepExecuted = true;
            if (AbilityExecutionLedger._stepTouchedBattlefield(runRes.snapshot)) {
              result.battlefieldAffected = true;
            }
          }
          if (runRes?.logEntry) {
            result.logEntries.push(runRes.logEntry);
          }
        }

        if (anyStepExecuted || options.onlyRevertedSteps) {
          const restoredStatus = rec.isOngoing ? EXECUTION_STATUS.ACTIVE : EXECUTION_STATUS.COMPLETED;
          AbilityExecutionLedger.setStatus(room, rec.execId, restoredStatus, {
            markReverted: false,
            skipUndo: Boolean(options.skipUndo),
          });
          result.reactivatedExecIds.push(rec.execId);
        }
      }
    } finally {
      room._isReactivatingEffects = Math.max(0, (room._isReactivatingEffects || 1) - 1);
    }

    return result;
  }
}

module.exports = { AbilityControlHelper };

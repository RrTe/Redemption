// server/src/ast/ContextScopeHelper.js
const { AST_SCOPES, AST_SELECTION_MODES } = require("../../../shared/astConstants");

/**
 * Pure helper resolving chained target and context_scope card IDs across multi-step AST effects.
 */
class ContextScopeHelper {
  /**
   * Returns true if a scope definition explicitly references `context_scope`.
   *
   * @param {string|string[]} scope AST scope value.
   * @returns {boolean} True when `context_scope` is present.
   */
  static hasContextScopeToken(scope) {
    if (Array.isArray(scope)) return scope.includes(AST_SCOPES.CONTEXT_SCOPE);
    return scope === AST_SCOPES.CONTEXT_SCOPE;
  }

  /**
   * Extracts deduplicated card IDs carried by an AST mutation/inspection snapshot.
   *
   * @param {object|null} snapshot Prior step snapshot.
   * @returns {string[]} Deduplicated card IDs.
   */
  static extractContextCardIds(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return [];
    const candidates = [];
    if (Array.isArray(snapshot.contextCardIds) && snapshot.contextCardIds.length > 0) {
      candidates.push(...snapshot.contextCardIds);
    } else if (Array.isArray(snapshot.foundCardIds) && snapshot.foundCardIds.length > 0) {
      candidates.push(...snapshot.foundCardIds);
    } else if (Array.isArray(snapshot.revealedCardIds) && snapshot.revealedCardIds.length > 0) {
      candidates.push(...snapshot.revealedCardIds);
    } else if (Array.isArray(snapshot.lookedCardIds) && snapshot.lookedCardIds.length > 0) {
      candidates.push(...snapshot.lookedCardIds);
    } else if (Array.isArray(snapshot.movedCards) && snapshot.movedCards.length > 0) {
      for (const m of snapshot.movedCards) {
        if (m?.cardId) candidates.push(m.cardId);
      }
    } else if (Array.isArray(snapshot.discardedCards) && snapshot.discardedCards.length > 0) {
      for (const d of snapshot.discardedCards) {
        if (d?.cardId) candidates.push(d.cardId);
      }
    } else if (Array.isArray(snapshot.modifications) && snapshot.modifications.length > 0) {
      for (const m of snapshot.modifications) {
        if (m?.cardId) candidates.push(m.cardId);
      }
    } else if (Array.isArray(snapshot.immunityChanges) && snapshot.immunityChanges.length > 0) {
      for (const ic of snapshot.immunityChanges) {
        if (ic?.cardId) candidates.push(ic.cardId);
      }
    } else if (Array.isArray(snapshot.setAsideChanges) && snapshot.setAsideChanges.length > 0) {
      for (const sa of snapshot.setAsideChanges) {
        if (sa?.cardId) candidates.push(sa.cardId);
      }
    } else if (Array.isArray(snapshot.targetCardIds) && snapshot.targetCardIds.length > 0) {
      candidates.push(...snapshot.targetCardIds);
    } else if (Array.isArray(snapshot._selectedTargetIds) && snapshot._selectedTargetIds.length > 0) {
      candidates.push(...snapshot._selectedTargetIds);
    }
    return Array.from(new Set(candidates.filter(Boolean)));
  }

  /**
   * Resolves the referenced step snapshot via `targetDef.ref_step` or falls back to `previousSnapshot`.
   *
   * @param {object} [targetDef={}] AST target selector.
   * @param {object|null} [previousSnapshot=null] Immediate previous step snapshot.
   * @param {object|null} [stepSnapshots=null] Map of step number to snapshot.
   * @returns {object|null} Referenced snapshot or null.
   */
  static resolveStepSnapshot(targetDef = {}, previousSnapshot = null, stepSnapshots = null) {
    if (typeof targetDef?.ref_step === "number" && stepSnapshots && stepSnapshots[targetDef.ref_step]) {
      return stepSnapshots[targetDef.ref_step];
    }
    return previousSnapshot || null;
  }

  /**
   * Checks whether a target selector relies on context cards from a preceding step.
   *
   * @param {object} [targetDef={}] AST target selector.
   * @param {object|null} [previousSnapshot=null] Immediate previous step snapshot.
   * @returns {boolean} True when context-scope resolution applies.
   */
  static usesContextScope(targetDef = {}, previousSnapshot = null) {
    if (!targetDef || typeof targetDef !== "object") return false;
    const mode = targetDef.selection_mode;
    if (mode === AST_SELECTION_MODES.CHAINED_TARGET || mode === AST_SELECTION_MODES.CONTEXT_REMAINDER) {
      return true;
    }
    if (this.hasContextScopeToken(targetDef.scope)) {
      return true;
    }
    const hasExplicitScope = Array.isArray(targetDef.scope)
      ? targetDef.scope.length > 0
      : Boolean(targetDef.scope);
    if (
      !hasExplicitScope &&
      previousSnapshot?.createsContextScope &&
      Array.isArray(previousSnapshot.contextCardIds) &&
      mode !== AST_SELECTION_MODES.AUTOMATIC_SELF
    ) {
      return true;
    }
    return false;
  }

  /**
   * Resolves eligible context card IDs for chained, context_scope, or context_remainder selectors.
   *
   * @param {object} [targetDef={}] AST target selector.
   * @param {object} [context={}] Execution context (`previousSnapshot`, `stepSnapshots`, `accumulatedSnapshots`).
   * @returns {string[]} Resolved context card IDs.
   */
  static resolveContextCardIds(targetDef = {}, context = {}) {
    const { previousSnapshot = null, stepSnapshots = null, accumulatedSnapshots = null } = context || {};
    let baseSnap = null;

    if (typeof targetDef?.ref_step === "number" && stepSnapshots?.[targetDef.ref_step]) {
      baseSnap = stepSnapshots[targetDef.ref_step];
    } else if (
      this.hasContextScopeToken(targetDef?.scope) ||
      targetDef?.selection_mode === AST_SELECTION_MODES.CONTEXT_REMAINDER
    ) {
      if (Array.isArray(accumulatedSnapshots) && accumulatedSnapshots.length > 0) {
        for (let i = accumulatedSnapshots.length - 1; i >= 0; i--) {
          const snap = accumulatedSnapshots[i];
          if (snap && (snap.createsContextScope || Array.isArray(snap.contextCardIds))) {
            baseSnap = snap;
            break;
          }
        }
      }
      if (!baseSnap && stepSnapshots && typeof stepSnapshots === "object") {
        const orderedSteps = Object.entries(stepSnapshots)
          .map(([k, v]) => [Number(k), v])
          .sort((a, b) => b[0] - a[0]);
        for (const [, snap] of orderedSteps) {
          if (snap && (snap.createsContextScope || Array.isArray(snap.contextCardIds))) {
            baseSnap = snap;
            break;
          }
        }
      }
    }

    if (!baseSnap) {
      baseSnap = this.resolveStepSnapshot(targetDef, previousSnapshot, stepSnapshots);
    }

    const baseIds = this.extractContextCardIds(baseSnap);
    if (baseIds.length === 0) return [];

    if (targetDef?.selection_mode !== AST_SELECTION_MODES.CONTEXT_REMAINDER) {
      return baseIds;
    }

    const consumedIds = new Set();
    const laterSnapshots = this._collectLaterSnapshots(baseSnap, accumulatedSnapshots, stepSnapshots);
    for (const snap of laterSnapshots) {
      for (const m of snap.movedCards || []) {
        if (m?.cardId) consumedIds.add(m.cardId);
      }
      for (const d of snap.discardedCards || []) {
        if (d?.cardId) consumedIds.add(d.cardId);
      }
      for (const sid of snap._selectedTargetIds || []) {
        if (sid) consumedIds.add(sid);
      }
    }

    return baseIds.filter((id) => !consumedIds.has(id));
  }

  /**
   * Returns true if the immediately following effect consumes cards staged by the current step.
   *
   * @param {Array<object>} [sortedEffects=[]] Ordered ability steps.
   * @param {number} [effectIndex=0] Current step index.
   * @returns {boolean} True when the next step chains from this step's context.
   */
  static hasPairedConsumerNextStep(sortedEffects = [], effectIndex = 0) {
    if (!Array.isArray(sortedEffects) || effectIndex < 0 || effectIndex + 1 >= sortedEffects.length) {
      return false;
    }
    const currentStep = sortedEffects[effectIndex]?.step || effectIndex + 1;
    const nextTarget = sortedEffects[effectIndex + 1]?.target;
    if (!nextTarget) return false;
    if (
      nextTarget.selection_mode === AST_SELECTION_MODES.CHAINED_TARGET ||
      nextTarget.selection_mode === AST_SELECTION_MODES.CONTEXT_REMAINDER
    ) {
      return true;
    }
    if (typeof nextTarget.ref_step === "number" && nextTarget.ref_step === currentStep) {
      return true;
    }
    return this.hasContextScopeToken(nextTarget.scope);
  }

  /**
   * Resolves explicit or context-scoped card IDs for a step handler.
   * Indicates `abortedEmptyContext: true` when a context-scoped selector has zero remaining cards.
   *
   * @param {object} [targetDef={}] AST target selector.
   * @param {object} [options={}] Handler options (`targetCardIds`).
   * @param {object} [context={}] Execution context (`previousSnapshot`, `stepSnapshots`, `accumulatedSnapshots`).
   * @returns {{ explicitIds: string[], hasContextFilter: boolean, abortedEmptyContext: boolean }}
   */
  static resolveScopedExplicitIds(targetDef = {}, options = {}, context = {}) {
    if (Array.isArray(options?.targetCardIds)) {
      const manualIds = options.targetCardIds.filter(Boolean);
      return {
        explicitIds: manualIds,
        hasContextFilter: true,
        abortedEmptyContext: manualIds.length === 0,
      };
    }
    if (!this.usesContextScope(targetDef, context?.previousSnapshot)) {
      return { explicitIds: [], hasContextFilter: false, abortedEmptyContext: false };
    }
    const resolved = this.resolveContextCardIds(targetDef, context);
    return {
      explicitIds: resolved,
      hasContextFilter: true,
      abortedEmptyContext: resolved.length === 0,
    };
  }

  /**
   * Resolves concrete zone names to scan when context-scoped cards may reside in any zone.
   *
   * @param {object} room Active game room.
   * @param {string[]} explicitIds Resolved context card IDs.
   * @param {string[]} defaultZones Fallback zones from `TargetSelectionService.resolveZonesForAction`.
   * @param {object} [targetDef={}] AST target selector.
   * @param {object|null} [previousSnapshot=null] Previous step snapshot.
   * @returns {string[]} Concrete zone names to scan.
   */
  static resolveContextZones(room, explicitIds, defaultZones, targetDef = {}, previousSnapshot = null) {
    const hasExplicitScope = Array.isArray(targetDef?.scope)
      ? targetDef.scope.length > 0
      : Boolean(targetDef?.scope);
    const isContextMode =
      targetDef?.selection_mode === AST_SELECTION_MODES.CHAINED_TARGET ||
      targetDef?.selection_mode === AST_SELECTION_MODES.CONTEXT_REMAINDER;
    if (
      Array.isArray(explicitIds) &&
      explicitIds.length > 0 &&
      (this.hasContextScopeToken(targetDef?.scope) ||
        isContextMode ||
        (!hasExplicitScope && previousSnapshot?.createsContextScope) ||
        defaultZones.length === 0)
    ) {
      const liveZones = new Set();
      for (const cid of explicitIds) {
        const card = room?.cardLookup?.get?.(cid);
        if (card?.zone) liveZones.add(card.zone);
      }
      if (liveZones.size > 0) {
        return Array.from(liveZones);
      }
    }
    return defaultZones;
  }

  /** @private */
  static _collectLaterSnapshots(baseSnap, accumulatedSnapshots, stepSnapshots) {
    if (Array.isArray(accumulatedSnapshots) && accumulatedSnapshots.length > 0) {
      const idx = accumulatedSnapshots.indexOf(baseSnap);
      if (idx !== -1) {
        return accumulatedSnapshots.slice(idx + 1).filter(Boolean);
      }
    }
    if (stepSnapshots && typeof stepSnapshots === "object") {
      const entries = Object.entries(stepSnapshots)
        .map(([k, v]) => [Number(k), v])
        .sort((a, b) => a[0] - b[0]);
      const baseEntry = entries.find(([, v]) => v === baseSnap);
      if (baseEntry) {
        return entries.filter(([step]) => step > baseEntry[0]).map(([, v]) => v).filter(Boolean);
      }
    }
    return [];
  }
}

module.exports = { ContextScopeHelper };

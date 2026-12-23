// server/src/ast/StepDependencyHelper.js
const {
  AST_DEPENDENCIES,
  AST_OPTIONAL_ACTORS,
} = require("../../../shared/astConstants");
const { AstEffectRunner } = require("./AstEffectRunner");

/**
 * Pure and room-aware helper for AST effect-step dependencies
 * (`always`, `if_previous_successful`, `if_you_do`, `if_you_cannot`, `otherwise`)
 * and per-step optionality (`effect.is_optional`, `effect.optional_by`).
 */
class StepDependencyHelper {
  /**
   * Normalizes a raw AST dependency token.
   *
   * @param {string | undefined | null} dep Raw dependency value.
   * @returns {string} Normalized lowercase dependency token.
   */
  static normalizeDependency(dep) {
    return String(dep || AST_DEPENDENCIES.ALWAYS).toLowerCase().trim();
  }

  /**
   * Returns true if the dependency is a fallback/else branch (`otherwise` or `if_you_cannot`).
   *
   * @param {string | undefined | null} dep Raw dependency value.
   * @returns {boolean} True for fallback dependencies.
   */
  static isFallbackDependency(dep) {
    const norm = this.normalizeDependency(dep);
    return norm === AST_DEPENDENCIES.OTHERWISE || norm === AST_DEPENDENCIES.IF_YOU_CANNOT;
  }

  /**
   * Returns true if the dependency requires the prior step to succeed (`if_previous_successful` or `if_you_do`).
   *
   * @param {string | undefined | null} dep Raw dependency value.
   * @returns {boolean} True for positive dependencies.
   */
  static isPositiveDependency(dep) {
    const norm = this.normalizeDependency(dep);
    return norm === AST_DEPENDENCIES.IF_PREVIOUS_SUCCESSFUL || norm === AST_DEPENDENCIES.IF_YOU_DO;
  }

  /**
   * Resolves the branch-anchor step index for an `otherwise` or `if_you_cannot` step.
   * Walks backward across consecutive fallback siblings and across any intermediate
   * `if_you_do` / non-optional `if_previous_successful` then-branch steps so cards like
   * Plague of Boils (LoC), Hired Sword (LoC), Struggle Against Saul, and Inspection
   * bind to the exact decision step that controls the branch.
   *
   * @param {Array<object>} sortedEffects Ordered effect steps of the ability.
   * @param {number} stepIdx Zero-based index of the current fallback step.
   * @returns {number} Zero-based anchor step index.
   */
  static findOtherwiseAnchorStepIndex(sortedEffects, stepIdx) {
    if (!Array.isArray(sortedEffects) || stepIdx <= 0) return 0;
    let idx = stepIdx - 1;

    while (idx > 0 && this.isFallbackDependency(sortedEffects[idx]?.dependency)) {
      idx--;
    }

    while (idx > 0) {
      const dep = this.normalizeDependency(sortedEffects[idx]?.dependency);
      if (dep === AST_DEPENDENCIES.IF_YOU_DO) {
        idx--;
        continue;
      }
      if (dep === AST_DEPENDENCIES.IF_PREVIOUS_SUCCESSFUL && !sortedEffects[idx]?.is_optional) {
        idx--;
        continue;
      }
      break;
    }

    return Math.max(0, idx);
  }

  /**
   * Evaluates whether a step's dependency condition is satisfied given prior step outcomes.
   *
   * @param {Array<object>} sortedEffects Ordered effect steps of the ability.
   * @param {number} stepIdx Zero-based step index.
   * @param {Record<number, boolean>} [stepOutcomes={}] Map of prior step index -> succeeded boolean.
   * @returns {boolean} True if the step should execute; false if it must be skipped.
   */
  static isDependencyMet(sortedEffects, stepIdx, stepOutcomes = {}) {
    if (!Array.isArray(sortedEffects) || stepIdx <= 0) return true;
    const effect = sortedEffects[stepIdx];
    if (!effect) return false;

    const dep = this.normalizeDependency(effect.dependency);
    if (!dep || dep === AST_DEPENDENCIES.ALWAYS) return true;

    const outcomes = stepOutcomes && typeof stepOutcomes === "object" ? stepOutcomes : {};

    if (this.isPositiveDependency(dep)) {
      const prevIdx = stepIdx - 1;
      if (Object.prototype.hasOwnProperty.call(outcomes, prevIdx)) {
        return outcomes[prevIdx] === true;
      }
      return Object.keys(outcomes).length === 0;
    }

    if (this.isFallbackDependency(dep)) {
      const anchorIdx = this.findOtherwiseAnchorStepIndex(sortedEffects, stepIdx);
      return outcomes[anchorIdx] === false;
    }

    return true;
  }

  /**
   * Determines whether an executed effect snapshot produced a concrete game effect.
   *
   * @param {object | null | undefined} snapshot Effect execution snapshot.
   * @returns {boolean} True if the step succeeded with a game-state effect.
   */
  static isSnapshotSuccessful(snapshot) {
    if (!snapshot) return false;
    if (AstEffectRunner.isCostSnapshotPaid(snapshot)) return true;
    return Boolean(
      snapshot.exchangePhase === "staged" ||
      snapshot.stagedCardId ||
      snapshot.chosenOpponentId ||
      snapshot.presentedCardId ||
      snapshot.phaseChanged ||
      snapshot.battleEnded ||
      snapshot.restrictionApplied ||
      snapshot.negateRecord?.resolvedTargetWithoutBlock ||
      (Array.isArray(snapshot.replacementSnapshots) &&
        snapshot.replacementSnapshots.some((rs) => AstEffectRunner.isCostSnapshotPaid(rs)))
    );
  }

  /**
   * Returns true if any later step in the ability is a fallback branch (`otherwise`/`if_you_cannot`).
   *
   * @param {Array<object>} sortedEffects Ordered effect steps.
   * @param {number} stepIdx Current step index.
   * @returns {boolean} True if a later fallback step exists.
   */
  static hasLaterFallbackStep(sortedEffects, stepIdx) {
    if (!Array.isArray(sortedEffects)) return false;
    for (let i = stepIdx + 1; i < sortedEffects.length; i++) {
      if (this.isFallbackDependency(sortedEffects[i]?.dependency)) return true;
    }
    return false;
  }

  /**
   * Resolves the optional actor for a step (`controller`, `opponent`, `both`, or `null` if mandatory).
   *
   * @param {object | null | undefined} effect AST effect step.
   * @returns {string | null} Optional actor identifier or null.
   */
  static resolveOptionalActor(effect) {
    if (!effect || effect.is_optional !== true) return null;
    const raw = String(effect.optional_by || AST_OPTIONAL_ACTORS.CONTROLLER).toLowerCase().trim();
    if (raw === AST_OPTIONAL_ACTORS.OPPONENT) return AST_OPTIONAL_ACTORS.OPPONENT;
    if (raw === AST_OPTIONAL_ACTORS.BOTH) return AST_OPTIONAL_ACTORS.BOTH;
    return AST_OPTIONAL_ACTORS.CONTROLLER;
  }

  /**
   * Resolves the ordered list of players who must decide an optional step.
   * For `both`, the ability controller decides first, followed by the opponent.
   *
   * @param {object} room Active GameRoom.
   * @param {object} controllerPlayer Acting ability controller PlayerState.
   * @param {object} effect AST effect step.
   * @returns {Array<{ playerId: string, player: object, isOpponent: boolean }>} Ordered deciders.
   */
  static getDeciderPlayers(room, controllerPlayer, effect) {
    const actor = this.resolveOptionalActor(effect);
    if (!actor || !controllerPlayer) return [];

    const opponent = this._findOpponentPlayer(room, controllerPlayer);
    if (actor === AST_OPTIONAL_ACTORS.CONTROLLER) {
      return [{ playerId: controllerPlayer.sessionId, player: controllerPlayer, isOpponent: false }];
    }
    if (actor === AST_OPTIONAL_ACTORS.OPPONENT) {
      return opponent ? [{ playerId: opponent.sessionId, player: opponent, isOpponent: true }] : [];
    }
    if (actor === AST_OPTIONAL_ACTORS.BOTH) {
      const list = [{ playerId: controllerPlayer.sessionId, player: controllerPlayer, isOpponent: false }];
      if (opponent) {
        list.push({ playerId: opponent.sessionId, player: opponent, isOpponent: true });
      }
      return list;
    }
    return [];
  }

  /**
   * Returns the next undecided player for an optional effect step, or null if all deciders answered.
   *
   * @param {object} room Active GameRoom.
   * @param {object} controllerPlayer Acting ability controller PlayerState.
   * @param {object} item Chronicle item.
   * @param {object} effect AST effect step.
   * @param {number} stepIdx Zero-based step index.
   * @returns {{ playerId: string, player: object, isOpponent: boolean, actor: string } | null}
   */
  static getNextPendingDecider(room, controllerPlayer, item, effect, stepIdx) {
    const actor = this.resolveOptionalActor(effect);
    if (!actor) return null;
    const deciders = this.getDeciderPlayers(room, controllerPlayer, effect);
    const decisions = item?._stepOptionalDecisions?.[stepIdx] || {};

    for (const decider of deciders) {
      if (!Object.prototype.hasOwnProperty.call(decisions, decider.playerId)) {
        return { ...decider, actor };
      }
    }
    return null;
  }

  /**
   * Records a player's accept/decline decision for an optional step on the Chronicle item.
   *
   * @param {object} item Chronicle item.
   * @param {number} stepIdx Zero-based step index.
   * @param {string} playerId Deciding player's session ID.
   * @param {boolean} accepted Whether the player accepted.
   */
  static recordStepDecision(item, stepIdx, playerId, accepted) {
    if (!item || !playerId) return;
    if (!item._stepOptionalDecisions || typeof item._stepOptionalDecisions !== "object") {
      item._stepOptionalDecisions = {};
    }
    if (!item._stepOptionalDecisions[stepIdx] || typeof item._stepOptionalDecisions[stepIdx] !== "object") {
      item._stepOptionalDecisions[stepIdx] = {};
    }
    item._stepOptionalDecisions[stepIdx][playerId] = Boolean(accepted);
  }

  /**
   * Returns the list of player session IDs that accepted an optional step.
   *
   * @param {object} item Chronicle item.
   * @param {number} stepIdx Zero-based step index.
   * @returns {string[]} Accepted player session IDs.
   */
  static getAcceptedPlayerIds(item, stepIdx) {
    const decisions = item?._stepOptionalDecisions?.[stepIdx];
    if (!decisions || typeof decisions !== "object") return [];
    return Object.entries(decisions)
      .filter(([, accepted]) => accepted === true)
      .map(([playerId]) => playerId);
  }

  /**
   * Retrieves merged step outcomes for an item and its sibling ability group.
   *
   * @param {object} room Active GameRoom.
   * @param {object} item Chronicle item.
   * @returns {Record<number, boolean>} Map of step index -> succeeded boolean.
   */
  static getStepOutcomes(room, item) {
    const merged = {};
    const groupId = item?._abilityGroupId;
    if (groupId && room?._abilityGroupStepOutcomes?.has(groupId)) {
      Object.assign(merged, room._abilityGroupStepOutcomes.get(groupId));
    }
    if (item?._stepOutcomes && typeof item._stepOutcomes === "object") {
      Object.assign(merged, item._stepOutcomes);
    }
    return merged;
  }

  /**
   * Records the outcome (succeeded/failed) of a step on both the item and its ability group.
   *
   * @param {object} room Active GameRoom.
   * @param {object} item Chronicle item.
   * @param {number} stepIdx Zero-based step index.
   * @param {boolean} succeeded True if the step succeeded.
   */
  static recordStepOutcome(room, item, stepIdx, succeeded) {
    if (!item || typeof stepIdx !== "number" || stepIdx < 0) return;
    const val = Boolean(succeeded);
    if (!item._stepOutcomes || typeof item._stepOutcomes !== "object") {
      item._stepOutcomes = {};
    }
    item._stepOutcomes[stepIdx] = val;

    const groupId = item._abilityGroupId;
    if (groupId && room) {
      if (!room._abilityGroupStepOutcomes) {
        room._abilityGroupStepOutcomes = new Map();
      }
      const existing = room._abilityGroupStepOutcomes.get(groupId) || {};
      existing[stepIdx] = val;
      room._abilityGroupStepOutcomes.set(groupId, existing);
    }
  }

  /**
   * Finds the opposing PlayerState relative to controllerPlayer.
   *
   * @private
   * @param {object} room Active GameRoom.
   * @param {object} controllerPlayer Acting controller PlayerState.
   * @returns {object | null} Opposing PlayerState or null.
   */
  static _findOpponentPlayer(room, controllerPlayer) {
    if (!room?.state?.players || !controllerPlayer) return null;
    let opponent = null;
    room.state.players.forEach((p, sid) => {
      if (!opponent && sid !== controllerPlayer.sessionId) {
        opponent = p;
      }
    });
    return opponent;
  }
}

module.exports = { StepDependencyHelper };

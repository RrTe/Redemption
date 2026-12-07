/**
 * @module shared/rules/AbilityActivationTracker
 * Deterministic tracker for per-card instant ability activation caps (max 4/turn),
 * AST `limit` modifiers (battle/turn/round/game per player), and `repeat` accounting.
 */

const {
  MAX_INSTANT_ACTIVATIONS_PER_CARD_PER_TURN,
  AST_EFFECT_TYPES,
  AST_LIMIT_SCOPES,
  AST_ACTIVATION_MODES,
} = require("../astConstants");

const VALID_LIMIT_SCOPES = new Set(Object.values(AST_LIMIT_SCOPES));
const EXCLUDED_LIMIT_APPLIES_TO = new Set(["target_cards", "deck"]);
const CARD_WIDE_APPLIES_TO = new Set(["this_side", "this_card", "all_abilities", "battle"]);

/**
 * Tracks ability activations and enforces instant-effect and explicit limit rules.
 */
class AbilityActivationTracker {
  /**
   * Resolves the underlying RoomState (or plain mock state) from a room or state object.
   *
   * @param {object} roomOrState GameRoom instance or RoomState object.
   * @returns {object|null} State object or null.
   */
  static _getState(roomOrState) {
    if (!roomOrState) return null;
    return roomOrState.state || roomOrState;
  }

  /**
   * Ensures the non-schema tracker store exists on the state object.
   *
   * @param {object} roomOrState GameRoom instance or RoomState object.
   * @returns {object|null} Tracker store `{ seq, battleEpoch, turnEpoch, roundEpoch, records }`.
   */
  static _ensureStore(roomOrState) {
    const state = this._getState(roomOrState);
    if (!state) return null;
    if (!state._abilityActivationTracker) {
      state._abilityActivationTracker = {
        seq: 0,
        battleEpoch: 0,
        turnEpoch: 0,
        roundEpoch: 0,
        records: [],
      };
    }
    return state._abilityActivationTracker;
  }

  /**
   * Resolves the canonical ability key, unifying expanded multi-pile choice branches
   * onto their parent `ability_id` so shared limits apply across branches.
   *
   * @param {object|null} ability AST ability object.
   * @returns {string} Canonical ability identifier.
   */
  static _resolveAbilityKey(ability) {
    return String(ability?.parent_ability_id || ability?.ability_id || "default");
  }

  /**
   * Determines whether an AST ability contains at least one instant effect step.
   * Ongoing-only or static-only abilities return false; mixed abilities return true.
   *
   * @param {object|null} ability AST ability object.
   * @param {object} [options={}] Optional context (`stepEffect`).
   * @returns {boolean} True when the ability activates one or more instant effects.
   */
  static hasInstantEffect(ability, options = {}) {
    if (!ability && !options.stepEffect) return false;
    const steps = [
      ...(Array.isArray(ability?.costs) ? ability.costs : []),
      ...(Array.isArray(ability?.effects) ? ability.effects : []),
    ];
    if (steps.length === 0 && options.stepEffect) {
      steps.push(options.stepEffect);
    }
    if (steps.length === 0) return false;

    const mode = String(ability?.activation_mode || "").toLowerCase();
    return steps.some((step) => {
      if (!step || typeof step !== "object") return false;
      const effectType = String(step.effect_type || "").toLowerCase();
      const duration = String(step.duration || "").toLowerCase();
      if (effectType === AST_EFFECT_TYPES.INSTANT) return true;
      if (effectType === AST_EFFECT_TYPES.ONGOING) return false;
      if (duration === AST_EFFECT_TYPES.INSTANT) return true;
      if (duration) return false;
      return mode !== AST_ACTIVATION_MODES.STATIC;
    });
  }

  /**
   * Extracts normalized numeric usage `limit` modifiers from ability and side/card definitions.
   * Excludes variable/target-count caps (e.g. `applies_to: "target_cards"` or `"deck"`).
   *
   * @param {object|null} card Source card instance.
   * @param {object|null} ability AST ability object.
   * @param {object} [options={}] Optional `{ sideModifiers }`.
   * @returns {Array<{ count: number, per: string, cardWide: boolean, appliesTo: string }>} Extracted usage limits.
   */
  static extractLimitModifiers(card, ability, options = {}) {
    const limits = [];
    const pushModifier = (mod, defaultCardWide) => {
      if (!mod || mod.modifier_type !== "limit") return;
      const appliesTo = String(mod.applies_to || "").toLowerCase();
      if (EXCLUDED_LIMIT_APPLIES_TO.has(appliesTo)) return;

      const lp = mod.limit_params;
      if (!lp || typeof lp.count !== "number" || !Number.isFinite(lp.count) || lp.count < 0) return;

      const per = String(lp.per || "").toLowerCase();
      if (!VALID_LIMIT_SCOPES.has(per)) return;

      let cardWide = defaultCardWide;
      if (appliesTo === "this_ability") {
        cardWide = false;
      } else if (CARD_WIDE_APPLIES_TO.has(appliesTo)) {
        cardWide = true;
      }

      limits.push({ count: lp.count, per, cardWide, appliesTo });
    };

    if (Array.isArray(ability?.modifiers)) {
      for (const mod of ability.modifiers) pushModifier(mod, false);
    }
    if (Array.isArray(options.sideModifiers)) {
      for (const mod of options.sideModifiers) pushModifier(mod, true);
    }
    if (Array.isArray(card?.modifiers)) {
      for (const mod of card.modifiers) pushModifier(mod, true);
    }
    return limits;
  }

  /**
   * Counts non-refunded instant-effect activations for `(playerId, cardId)` in the current turn.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} playerId Acting player session ID.
   * @param {string} cardId Card instance ID.
   * @returns {number} Instant activations used this turn by this player on this card.
   */
  static getInstantActivationCount(roomOrState, playerId, cardId) {
    const store = this._ensureStore(roomOrState);
    if (!store || !playerId || !cardId) return 0;
    let count = 0;
    for (const rec of store.records) {
      if (
        !rec.refunded &&
        rec.hasInstantEffect &&
        rec.playerId === playerId &&
        rec.cardId === cardId &&
        rec.turnEpoch === store.turnEpoch
      ) {
        count++;
      }
    }
    return count;
  }

  /**
   * Counts non-refunded activations matching an explicit `limit` scope for `(playerId, cardId)`.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} playerId Acting player session ID.
   * @param {string} cardId Card instance ID.
   * @param {string} abilityKey Canonical ability key.
   * @param {string} per Scope (`battle`, `turn`, `round`, `game`).
   * @param {boolean} [cardWide=false] True if limit spans all abilities on the card.
   * @returns {number} Used count within the requested scope.
   */
  static getLimitUsageCount(roomOrState, playerId, cardId, abilityKey, per, cardWide = false) {
    const store = this._ensureStore(roomOrState);
    if (!store || !playerId || !cardId) return 0;
    let count = 0;
    for (const rec of store.records) {
      if (rec.refunded || rec.playerId !== playerId || rec.cardId !== cardId) continue;
      if (!cardWide && rec.abilityKey !== abilityKey) continue;
      if (per === AST_LIMIT_SCOPES.BATTLE && rec.battleEpoch !== store.battleEpoch) continue;
      if (per === AST_LIMIT_SCOPES.TURN && rec.turnEpoch !== store.turnEpoch) continue;
      if (per === AST_LIMIT_SCOPES.ROUND && rec.roundEpoch !== store.roundEpoch) continue;
      count++;
    }
    return count;
  }

  /**
   * Evaluates whether `playerId` may activate `ability` on `card` under the 4/turn instant cap
   * and any explicit `limit` modifiers. Allows subsequent steps sharing an active `abilityGroupId`.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} params Evaluation parameters.
   * @param {string} params.playerId Acting player session ID.
   * @param {object} params.card Source card instance.
   * @param {object} params.ability AST ability object.
   * @param {string} [params.abilityGroupId=""] Group ID for multi-step Chronicle items.
   * @param {Array<object>} [params.sideModifiers=[]] Side-level AST modifiers.
   * @returns {{
   *   allowed: boolean,
   *   used: number,
   *   max: number,
   *   remaining: number,
   *   limitType?: string,
   *   scope?: string,
   *   reason?: string,
   *   alreadyActiveGroup?: boolean,
   *   bypassedArena?: boolean
   * }}
   */
  static canActivate(roomOrState, { playerId, card, ability, abilityGroupId = "", sideModifiers = [] } = {}) {
    const state = this._getState(roomOrState);
    const isArena = Boolean(state?.isArenaMode ?? state?.isSandboxMode);
    if (isArena) {
      return { allowed: true, used: 0, max: Infinity, remaining: Infinity, bypassedArena: true };
    }

    const store = this._ensureStore(state);
    if (!store || !playerId || !card?.id) {
      return { allowed: true, used: 0, max: Infinity, remaining: Infinity };
    }

    const isInstant = this.hasInstantEffect(ability);
    const abilityKey = this._resolveAbilityKey(ability);
    const limits = this.extractLimitModifiers(card, ability, { sideModifiers });

    if (abilityGroupId) {
      const existingGroup = store.records.find(
        (r) =>
          !r.refunded &&
          r.abilityGroupId === abilityGroupId &&
          r.playerId === playerId &&
          r.cardId === card.id &&
          r.turnEpoch === store.turnEpoch
      );
      if (existingGroup) {
        const remaining = this._computeTightestRemaining(
          state,
          playerId,
          card.id,
          abilityKey,
          isInstant,
          limits
        );
        return { allowed: true, alreadyActiveGroup: true, used: 0, max: Infinity, remaining };
      }
    }

    let tightestRemaining = Infinity;
    let primaryUsed = 0;
    let primaryMax = Infinity;

    if (isInstant) {
      const usedInstant = this.getInstantActivationCount(state, playerId, card.id);
      const maxInstant = MAX_INSTANT_ACTIVATIONS_PER_CARD_PER_TURN;
      const remInstant = Math.max(0, maxInstant - usedInstant);
      primaryUsed = usedInstant;
      primaryMax = maxInstant;
      tightestRemaining = Math.min(tightestRemaining, remInstant);

      if (usedInstant >= maxInstant) {
        return {
          allowed: false,
          limitType: "instant_per_turn",
          scope: AST_LIMIT_SCOPES.TURN,
          used: usedInstant,
          max: maxInstant,
          remaining: 0,
          reason: `Card has reached the maximum of ${maxInstant} instant ability activations this turn.`,
        };
      }
    }

    for (const lim of limits) {
      const usedLim = this.getLimitUsageCount(state, playerId, card.id, abilityKey, lim.per, lim.cardWide);
      const remLim = Math.max(0, lim.count - usedLim);
      if (remLim < tightestRemaining) {
        tightestRemaining = remLim;
        primaryUsed = usedLim;
        primaryMax = lim.count;
      }
      if (usedLim >= lim.count) {
        return {
          allowed: false,
          limitType: "modifier_limit",
          scope: lim.per,
          used: usedLim,
          max: lim.count,
          remaining: 0,
          reason: `Ability usage limit reached (${lim.count} per ${lim.per}).`,
        };
      }
    }

    return {
      allowed: true,
      used: primaryUsed,
      max: primaryMax,
      remaining: tightestRemaining,
    };
  }

  /** @private */
  static _computeTightestRemaining(state, playerId, cardId, abilityKey, isInstant, limits) {
    let remaining = Infinity;
    if (isInstant) {
      remaining = Math.min(
        remaining,
        Math.max(0, MAX_INSTANT_ACTIVATIONS_PER_CARD_PER_TURN - this.getInstantActivationCount(state, playerId, cardId))
      );
    }
    for (const lim of limits) {
      const used = this.getLimitUsageCount(state, playerId, cardId, abilityKey, lim.per, lim.cardWide);
      remaining = Math.min(remaining, Math.max(0, lim.count - used));
    }
    return remaining;
  }

  /**
   * Records a resolved ability activation for usage limit tracking.
   * Deduplicates multi-step activations sharing the same `abilityGroupId`.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} params Recording parameters.
   * @param {string} params.playerId Acting player session ID.
   * @param {object} params.card Source card instance.
   * @param {object} params.ability AST ability object.
   * @param {string} [params.abilityGroupId=""] Multi-step group identifier.
   * @param {string} [params.itemId=""] Chronicle item identifier.
   * @returns {{ activationId: number, isNewActivation: boolean }}
   */
  static recordActivation(roomOrState, { playerId, card, ability, abilityGroupId = "", itemId = "" } = {}) {
    const store = this._ensureStore(roomOrState);
    if (!store || !playerId || !card?.id) {
      return { activationId: 0, isNewActivation: false };
    }

    if (abilityGroupId) {
      const existing = store.records.find(
        (r) =>
          !r.refunded &&
          r.abilityGroupId === abilityGroupId &&
          r.playerId === playerId &&
          r.cardId === card.id &&
          r.turnEpoch === store.turnEpoch
      );
      if (existing) {
        return { activationId: existing.activationId, isNewActivation: false };
      }
    }

    const activationId = ++store.seq;
    store.records.push({
      activationId,
      playerId,
      cardId: card.id,
      abilityKey: this._resolveAbilityKey(ability),
      abilityGroupId: abilityGroupId || "",
      itemId: itemId || "",
      hasInstantEffect: this.hasInstantEffect(ability),
      battleEpoch: store.battleEpoch,
      turnEpoch: store.turnEpoch,
      roundEpoch: store.roundEpoch,
      refunded: false,
      refundReason: "",
    });

    return { activationId, isNewActivation: true };
  }

  /**
   * Refunds one or more recorded activations (used by Undo and future Negate/Interrupt per REG S. 22).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} [criteria={}] Match criteria (`activationId`, `itemId`, `abilityGroupId`, `reason`).
   * @returns {number} Number of refunded activation records.
   */
  static refundActivation(roomOrState, { activationId = 0, itemId = "", abilityGroupId = "", reason = "negated" } = {}) {
    const store = this._ensureStore(roomOrState);
    if (!store) return 0;
    let count = 0;
    for (const rec of store.records) {
      if (rec.refunded) continue;
      const matches =
        (activationId && rec.activationId === activationId) ||
        (itemId && rec.itemId === itemId) ||
        (abilityGroupId && rec.abilityGroupId === abilityGroupId);
      if (matches) {
        rec.refunded = true;
        rec.refundReason = reason;
        count++;
      }
    }
    return count;
  }

  /**
   * Restores a previously refunded activation record (used when a Negate is itself negated or undone).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} [criteria={}] Match criteria (`activationId`).
   * @returns {number} Number of restored activation records.
   */
  static unrefundActivation(roomOrState, { activationId = 0 } = {}) {
    const store = this._ensureStore(roomOrState);
    if (!store || !activationId) return 0;
    let count = 0;
    for (const rec of store.records) {
      if (rec.refunded && rec.activationId === activationId) {
        rec.refunded = false;
        rec.refundReason = "";
        count++;
      }
    }
    return count;
  }

  /**
   * Computes total activations resulting from a `repeat` effect per REG S. 69
   * (`1 initial activation + repetitions`).
   *
   * @param {number} repetitions Number of repetitions specified by repeat effect.
   * @returns {number} Total activation count.
   */
  static calculateTotalActivationsWithRepeat(repetitions) {
    const reps = Math.max(0, Math.floor(Number(repetitions) || 0));
    return 1 + reps;
  }

  /**
   * Resolves how many times a `repeat` effect can actually repeat without exceeding
   * the 4/turn instant cap or any explicit `limit` modifier on the card/ability.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} params Planning parameters.
   * @param {string} params.playerId Acting player session ID.
   * @param {object} params.card Source card instance.
   * @param {object} params.ability AST ability object.
   * @param {number} params.repetitions Requested repeat count.
   * @param {boolean} [params.initialAlreadyRecorded=false] True if initial activation was already recorded.
   * @param {Array<object>} [params.sideModifiers=[]] Side-level AST modifiers.
   * @returns {{
   *   requestedRepetitions: number,
   *   requestedTotalActivations: number,
   *   allowedRepetitions: number,
   *   allowedTotalActivations: number,
   *   cappedByLimit: boolean,
   *   remainingAfterPlan: number
   * }}
   */
  static resolveRepeatPlan(
    roomOrState,
    { playerId, card, ability, repetitions, initialAlreadyRecorded = false, sideModifiers = [] } = {}
  ) {
    const requestedRepetitions = Math.max(0, Math.floor(Number(repetitions) || 0));
    const requestedTotalActivations = this.calculateTotalActivationsWithRepeat(requestedRepetitions);
    const check = this.canActivate(roomOrState, { playerId, card, ability, sideModifiers });

    if (check.remaining === Infinity) {
      return {
        requestedRepetitions,
        requestedTotalActivations,
        allowedRepetitions: requestedRepetitions,
        allowedTotalActivations: requestedTotalActivations,
        cappedByLimit: false,
        remainingAfterPlan: Infinity,
      };
    }

    const totalBudget = initialAlreadyRecorded ? 1 + check.remaining : check.remaining;
    const allowedTotalActivations = Math.min(requestedTotalActivations, Math.max(0, totalBudget));
    const allowedRepetitions = Math.max(0, allowedTotalActivations - 1);
    const remainingAfterPlan = Math.max(0, totalBudget - allowedTotalActivations);

    return {
      requestedRepetitions,
      requestedTotalActivations,
      allowedRepetitions,
      allowedTotalActivations,
      cappedByLimit: allowedTotalActivations < requestedTotalActivations,
      remainingAfterPlan,
    };
  }

  /** Advances the battle epoch (resets `per: "battle"` limits). */
  static resetBattle(roomOrState) {
    const store = this._ensureStore(roomOrState);
    if (store) store.battleEpoch++;
  }

  /** Advances the turn epoch (resets 4/turn instant cap and `per: "turn"` limits). */
  static resetTurn(roomOrState) {
    const store = this._ensureStore(roomOrState);
    if (store) store.turnEpoch++;
  }

  /** Advances the round epoch (resets `per: "round"` limits). */
  static resetRound(roomOrState) {
    const store = this._ensureStore(roomOrState);
    if (store) store.roundEpoch++;
  }
}

module.exports = { AbilityActivationTracker };

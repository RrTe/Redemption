// server/src/services/PreventService.js
const { ZONES } = require("../../../shared/zones");
const { AST_ACTIONS, AST_ZONE_OWNERS } = require("../../../shared/astConstants");
const {
  AbilityModifierService,
  ABILITY_MODIFIER_TYPES,
  MODIFIER_BLOCK_REASONS,
} = require("../../../shared/rules/AbilityModifierService");
const { ConditionEvaluator } = require("../ast/ConditionEvaluator");
const logger = require("../utils/logger");

const VALID_DURATIONS = new Set([
  "until_end_of_phase",
  "until_end_of_battle",
  "this_turn",
  "one_round",
  "permanent",
  "while_condition",
]);

const IN_PLAY_ZONES = new Set([
  ZONES.TERRITORY,
  ZONES.BATTLEFIELD,
  ZONES.ARTIFACT,
  ZONES.LAND_OF_BONDAGE,
]);

function _isSourceActiveInPlay(card) {
  if (!card || !IN_PLAY_ZONES.has(card.zone)) return false;
  if (card.zone === ZONES.ARTIFACT) {
    return !card.isFaceDown && card.isFaceUp !== false;
  }
  return true;
}

/**
 * Non-schema registry and generic evaluator for proactive `prevent` effects (REG v11.1.0 p. 77).
 * Prevent stops matching abilities (or specific effect actions within an ability) from activating.
 * All prevent effects are ongoing; default duration is `until_end_of_phase` (or until target limit is hit).
 */
class PreventService {
  /**
   * Ensures the non-schema prevention store exists on room state.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @returns {{ seq: number, entries: Array<object> }|null} Prevention store.
   */
  static ensureStore(roomOrState) {
    const state = roomOrState?.state || roomOrState;
    if (!state) return null;
    if (roomOrState?.state && !state._roomRef) {
      state._roomRef = roomOrState;
    }
    if (!state._preventions) {
      state._preventions = { seq: 0, entries: [] };
    }
    return state._preventions;
  }

  /** @private */
  static _resolveRoomContext(roomOrState, options = {}) {
    if (roomOrState?.state) return roomOrState;
    if (roomOrState?._roomRef?.state) return roomOrState._roomRef;
    return {
      state: roomOrState,
      cardLookup: options.cardLookup || null,
    };
  }

  /**
   * Normalizes an AST prevent duration per REG v11.1.0 p. 77:
   * all prevent effects are ongoing and default to `until_end_of_phase` when unspecified or `instant`.
   *
   * @param {string} [rawDuration] Raw AST duration token.
   * @returns {string} Normalized duration.
   */
  static normalizeDuration(rawDuration) {
    const dur = String(rawDuration || "").toLowerCase().trim();
    if (VALID_DURATIONS.has(dur)) return dur;
    return "until_end_of_phase";
  }

  /**
   * Extracts prevented action verbs from `target.ability_target_actions` or `protection_filter.actions`.
   * Empty array means "prevent the entire ability from activating".
   *
   * @param {object} effect AST effect node.
   * @returns {Array<string>} Normalized prevented action verbs.
   */
  static resolvePreventedActions(effect = {}) {
    const actions = new Set();
    const targetDef = effect?.target || {};

    if (Array.isArray(targetDef.ability_target_actions)) {
      for (const act of targetDef.ability_target_actions) {
        const norm = String(act || "").toLowerCase().trim();
        if (norm) actions.add(norm);
      }
    }
    if (Array.isArray(effect?.protection_filter?.actions)) {
      for (const act of effect.protection_filter.actions) {
        const norm = String(act || "").toLowerCase().trim();
        if (norm) actions.add(norm);
      }
    }
    return Array.from(actions);
  }

  /**
   * Resolves numeric target limit from `target.count` / `effect.count` if present.
   *
   * @param {object} targetDef AST target definition.
   * @param {object} [effect={}] AST effect node.
   * @returns {number|null} Max activations to prevent, or null if unlimited.
   */
  static resolveMaxCount(targetDef = {}, effect = {}) {
    const cnt = targetDef?.count ?? effect?.count;
    if (typeof cnt === "number" && Number.isFinite(cnt) && cnt > 0) return cnt;
    if (!cnt || typeof cnt !== "object") return null;
    if (typeof cnt.fixed_value === "number" && cnt.fixed_value > 0) return cnt.fixed_value;
    if (typeof cnt.max_value === "number" && cnt.max_value > 0) return cnt.max_value;
    return null;
  }

  /**
   * Registers a new proactive prevention entry in room state.
   *
   * @param {object} room Active GameRoom.
   * @param {object} params Registration parameters.
   * @returns {object|null} Registered prevention entry.
   */
  static registerPrevention(room, params = {}) {
    const store = this.ensureStore(room);
    if (!store || !params.effect) return null;

    const {
      effect,
      ability = null,
      player = null,
      sourceCard = null,
      sourceCardId = "",
      abilityId = "",
      explicitTargetCardIds = null,
      previousSnapshot = null,
    } = params;

    const state = room.state || room;
    const targetDef = effect.target || {};
    const duration = this.normalizeDuration(effect.duration);
    const resolvedSourceId = String(sourceCardId || sourceCard?.id || "");
    const resolvedSourceCard = sourceCard || (resolvedSourceId ? room.cardLookup?.get?.(resolvedSourceId) : null);
    const preventedActions = this.resolvePreventedActions(effect);

    const requiresSourceInPlay = Boolean(
      (duration === "permanent" || duration === "while_condition") &&
      _isSourceActiveInPlay(resolvedSourceCard)
    );

    const whileConditions =
      effect.while_condition ||
      effect.conditions ||
      (Array.isArray(ability?.conditions) && ability.conditions.length > 0 ? ability.conditions : null);

    const entry = {
      id: `prv_${++store.seq}`,
      sourceCardId: resolvedSourceId,
      abilityId: String(abilityId || ability?.ability_id || ability?.id || ""),
      controllerId: String(player?.sessionId || resolvedSourceCard?.controllerId || ""),
      duration,
      requiresSourceInPlay,
      whileConditions: whileConditions ? JSON.parse(JSON.stringify(whileConditions)) : null,
      targetDef: JSON.parse(JSON.stringify(targetDef)),
      preventedActions,
      maxCount: this.resolveMaxCount(targetDef, effect),
      usedCount: 0,
      explicitTargetCardIds: Array.isArray(explicitTargetCardIds) && explicitTargetCardIds.length > 0
        ? [...new Set(explicitTargetCardIds)]
        : null,
      referenceSnapshot: previousSnapshot
        ? {
            movedCards: Array.isArray(previousSnapshot.movedCards) ? [...previousSnapshot.movedCards] : [],
            revealedCardIds: Array.isArray(previousSnapshot.revealedCardIds) ? [...previousSnapshot.revealedCardIds] : [],
            lookedCardIds: Array.isArray(previousSnapshot.lookedCardIds) ? [...previousSnapshot.lookedCardIds] : [],
          }
        : null,
      createdRound: Number(state?.round || 1),
      createdTurnPlayerId: String(state?.activePlayer || ""),
      createdPhase: String(state?.currentPhase || ""),
    };

    store.entries.push(entry);
    logger.info(
      `[PreventService] Registered ${entry.id} (${preventedActions.join(",") || "all_abilities"}) duration=${entry.duration} limit=${entry.maxCount ?? "unlimited"} source=${entry.sourceCardId}`
    );
    return entry;
  }

  /**
   * Removes a prevention entry by ID (used by Chronicle Undo and Negate).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} entryId Prevention entry ID.
   * @returns {boolean} True if removed.
   */
  static removeById(roomOrState, entryId) {
    const store = this.ensureStore(roomOrState);
    if (!store || !entryId) return false;
    const idx = store.entries.findIndex((e) => e.id === entryId);
    if (idx === -1) return false;
    store.entries.splice(idx, 1);
    return true;
  }

  /**
   * Restores a previously removed prevention entry (e.g. Undo of a Negate).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} entry Prevention entry snapshot.
   * @returns {boolean} True if restored.
   */
  static restoreEntry(roomOrState, entry) {
    const store = this.ensureStore(roomOrState);
    if (!store || !entry?.id) return false;
    if (store.entries.some((e) => e.id === entry.id)) return true;
    store.entries.push(JSON.parse(JSON.stringify(entry)));
    return true;
  }

  /**
   * Decrements `usedCount` on a prevention entry (used on Undo of a prevented activation).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} entryId Prevention entry ID.
   * @param {object} [entrySnapshot=null] Fallback snapshot if entry was exhausted and removed.
   */
  static decrementUsage(roomOrState, entryId, entrySnapshot = null) {
    const store = this.ensureStore(roomOrState);
    if (!store || !entryId) return;
    let entry = store.entries.find((e) => e.id === entryId);
    if (!entry && entrySnapshot) {
      this.restoreEntry(roomOrState, entrySnapshot);
      entry = store.entries.find((e) => e.id === entryId);
    }
    if (entry && entry.usedCount > 0) {
      entry.usedCount -= 1;
    }
  }

  /**
   * Lists active prevention entries for diagnostics/tests.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @returns {Array<object>} Active prevention entries.
   */
  static getActivePreventions(roomOrState) {
    const store = this.ensureStore(roomOrState);
    if (!store) return [];
    return [...store.entries];
  }

  /**
   * Cleans up preventions expiring at phase end.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   */
  static onPhaseEnd(roomOrState) {
    this._removeByDurations(roomOrState, new Set(["until_end_of_phase"]));
  }

  /**
   * Cleans up preventions expiring at battle end.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   */
  static onBattleEnd(roomOrState) {
    this._removeByDurations(roomOrState, new Set(["until_end_of_battle"]));
  }

  /**
   * Cleans up preventions expiring at turn end.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   */
  static onTurnEnd(roomOrState) {
    this._removeByDurations(roomOrState, new Set(["this_turn", "until_end_of_phase"]));
  }

  /**
   * Cleans up `one_round` preventions once round advances past creation round.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   */
  static onRoundAdvance(roomOrState) {
    const store = this.ensureStore(roomOrState);
    if (!store) return;
    const state = roomOrState?.state || roomOrState;
    const currentRound = Number(state?.round || 1);
    store.entries = store.entries.filter(
      (entry) => entry.duration !== "one_round" || currentRound <= entry.createdRound
    );
  }

  /**
   * Re-evaluates board-bound preventions after zone moves.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} [options={}] Optional `{ cardLookup }`.
   */
  static reevaluatePreventions(roomOrState, options = {}) {
    const store = this.ensureStore(roomOrState);
    if (!store || store.entries.length === 0) return;
    const room = this._resolveRoomContext(roomOrState, options);
    const state = room.state;

    store.entries = store.entries.filter((entry) => {
      if (!entry.requiresSourceInPlay) return true;
      const src = this._findCard(room, state, entry.sourceCardId);
      return _isSourceActiveInPlay(src);
    });
  }

  /**
   * Evaluates whether a target ability or specific effect action is prevented by any active rule.
   * Respects `cannot_be_prevented`, `cannot_be_negated`, Dominant inherent CBN, and `regardless`.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} query `{ player, card, ability, actionType, consume, checkWholeAbilityOnly }`.
   * @returns {{ prevented: boolean, entry?: object, reason?: string, bypassReason?: string }} Verdict.
   */
  static checkPrevention(roomOrState, query = {}) {
    const store = this.ensureStore(roomOrState);
    if (!store || store.entries.length === 0) {
      return { prevented: false };
    }

    const room = this._resolveRoomContext(roomOrState);
    const {
      player = null,
      card = null,
      ability = null,
      actionType = "",
      consume = false,
      checkWholeAbilityOnly = false,
      onlyActionSpecific = false,
    } = query;

    if (!card) return { prevented: false };

    // A `regardless` ability bypasses prevent rules (REG Modifier Listing -> Regardless)
    if (this._hasRegardless(room, card, ability)) {
      return { prevented: false, bypassReason: "REGARDLESS" };
    }

    const normAction = String(actionType || "").toLowerCase().trim();
    const actorId = player?.sessionId || card.controllerId || card.ownerId || "";

    for (let i = 0; i < store.entries.length; i++) {
      const entry = store.entries[i];
      if (!this._isEntryCurrentlyActive(room, entry)) continue;
      if (entry.maxCount !== null && entry.usedCount >= entry.maxCount) continue;

      // Do not prevent the source ability itself
      if (entry.sourceCardId && card.id === entry.sourceCardId) {
        if (!entry.abilityId || !ability?.ability_id || entry.abilityId === ability.ability_id) {
          continue;
        }
      }

      if (actorId && !this._matchesZoneOwner(entry, actorId)) continue;

      const hasActionRestriction = Array.isArray(entry.preventedActions) && entry.preventedActions.length > 0;
      if (checkWholeAbilityOnly && hasActionRestriction) continue;
      if (onlyActionSpecific && !hasActionRestriction) continue;
      if (hasActionRestriction) {
        if (!normAction || !entry.preventedActions.includes(normAction)) continue;
      }

      if (!this._matchesCard(room, entry, card)) continue;

      // Respect Dominant CBN, cannot_be_negated, and cannot_be_prevented modifiers (REG p. 77)
      const sourceCard = entry.sourceCardId ? this._findCard(room, room.state, entry.sourceCardId) : null;
      const { AbilityLookup } = require("../ast/AbilityLookup");
      const allTargetAbilities = card.templateId
        ? AbilityLookup.resolveAbilities(card.templateId, {
            card,
            inGameType: card.inGameType,
            inGameAlignment: card.inGameAlignment,
            includePassiveModifiers: true,
          })
        : [];

      const modCheck = AbilityModifierService.canAffectAbility({
        sourceCard,
        targetCard: card,
        targetAbility: ability,
        actionType: AST_ACTIONS.PREVENT,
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
        context: { room, sourceCard, actionType: AST_ACTIONS.PREVENT },
      });

      if (!modCheck.affected) {
        if (
          modCheck.reason === MODIFIER_BLOCK_REASONS.CANNOT_BE_PREVENTED ||
          modCheck.reason === MODIFIER_BLOCK_REASONS.CANNOT_BE_NEGATED ||
          modCheck.reason === MODIFIER_BLOCK_REASONS.DOMINANT_CBN
        ) {
          return { prevented: false, bypassReason: modCheck.reason };
        }
        continue;
      }

      const entrySnapshot = JSON.parse(JSON.stringify(entry));
      if (consume && entry.maxCount !== null) {
        entry.usedCount += 1;
        if (entry.usedCount >= entry.maxCount) {
          store.entries.splice(i, 1);
        }
      }

      const sourceLabel = sourceCard?.Name || "an active prevent effect";
      const targetLabel = hasActionRestriction ? entry.preventedActions.join("/") : "ability";
      return {
        prevented: true,
        entry: entrySnapshot,
        reason: `Prevented by ${sourceLabel} (${targetLabel} cannot activate).`,
      };
    }

    return { prevented: false };
  }

  /** @private */
  static _hasRegardless(room, card, ability) {
    if (
      Array.isArray(ability?.modifiers) &&
      ability.modifiers.some((m) => m?.modifier_type === "regardless")
    ) {
      return true;
    }
    if (
      Array.isArray(card?._grantedModifiers) &&
      card._grantedModifiers.some(
        (gm) => gm?.modifierType === "regardless" && (typeof gm.isConditionMet !== "function" || gm.isConditionMet(room))
      )
    ) {
      return true;
    }
    if (card?.templateId) {
      const { AbilityLookup } = require("../ast/AbilityLookup");
      if (AbilityLookup.isSideProtectedFrom(card.templateId, "regardless", { room, card, abilityId: ability?.ability_id })) {
        return true;
      }
    }
    return false;
  }

  /** @private */
  static _removeByDurations(roomOrState, durationSet) {
    const store = this.ensureStore(roomOrState);
    if (!store || store.entries.length === 0) return;
    store.entries = store.entries.filter((entry) => !durationSet.has(entry.duration));
  }

  /** @private */
  static _findCard(room, state, cardId) {
    if (!cardId) return null;
    if (room?.cardLookup?.get) {
      const c = room.cardLookup.get(cardId);
      if (c) return c;
    }
    if (!state) return null;
    for (const c of state.battlefield || []) {
      if (c?.id === cardId) return c;
    }
    if (state.players) {
      for (const p of state.players.values()) {
        for (const zone of Object.values(ZONES)) {
          if (zone === ZONES.BATTLEFIELD) continue;
          const col = p?.[zone];
          if (!col) continue;
          for (const c of col) {
            if (c?.id === cardId) return c;
          }
        }
      }
    }
    return null;
  }

  /** @private */
  static _isEntryCurrentlyActive(room, entry) {
    const state = room?.state;
    if (entry.requiresSourceInPlay) {
      const src = this._findCard(room, state, entry.sourceCardId);
      if (!_isSourceActiveInPlay(src)) return false;
    }
    if (entry.duration === "while_condition" && entry.whileConditions) {
      const src = this._findCard(room, state, entry.sourceCardId);
      const controller = state?.players?.get?.(entry.controllerId) || null;
      const condRes = ConditionEvaluator.evaluate(entry.whileConditions, {
        room,
        player: controller,
        card: src,
      });
      if (!condRes?.valid) return false;
    }
    return true;
  }

  /** @private */
  static _matchesZoneOwner(entry, playerId) {
    const zo = String(entry.targetDef?.zone_owner || AST_ZONE_OWNERS.BOTH).toLowerCase().trim();
    if (zo === AST_ZONE_OWNERS.BOTH || zo === AST_ZONE_OWNERS.EITHER) return true;
    if (zo === AST_ZONE_OWNERS.CONTROLLER) return playerId === entry.controllerId;
    if (zo === AST_ZONE_OWNERS.OPPONENT) return playerId !== entry.controllerId;
    return true;
  }

  /** @private */
  static _matchesCard(room, entry, card) {
    if (Array.isArray(entry.explicitTargetCardIds) && entry.explicitTargetCardIds.length > 0) {
      return entry.explicitTargetCardIds.includes(card.id);
    }

    const targetDef = entry.targetDef || {};
    const scopes = Array.isArray(targetDef.scope) ? targetDef.scope : (targetDef.scope ? [targetDef.scope] : []);
    if (scopes.length > 0 && !scopes.some((s) => s === "any" || s === "all")) {
      const z = String(card.zone || "").toLowerCase();
      const scopeMatch = scopes.some((s) => {
        const norm = String(s || "").toLowerCase().trim();
        if (norm === "in_play") return IN_PLAY_ZONES.has(z);
        if (norm === "battle" || norm === "battlefield") return z === ZONES.BATTLEFIELD;
        if (norm === "set_aside") return Boolean(card.isSetAside);
        return norm === z;
      });
      if (!scopeMatch) return false;
    }

    const { TargetSelectionService } = require("../ast/TargetSelectionService");
    const sourceCard = entry.sourceCardId ? this._findCard(room, room.state, entry.sourceCardId) : null;
    const controller = room?.state?.players?.get?.(entry.controllerId) || null;

    // Strip meta fields (`ability_target_actions` describes the prevented action, not printed card text)
    const sanitizedTarget = {
      ...targetDef,
      targets_abilities: false,
      ability_target_actions: [],
      exclude_ability_actions: [],
      ability_text_contains: [],
      count: undefined,
    };

    return TargetSelectionService.matchesFilter(card, sanitizedTarget, {
      room,
      sourceCard,
      actingPlayer: controller,
      skipProtection: true,
      actionType: AST_ACTIONS.PREVENT,
      candidateZone: card.zone,
      candidateOwnerId: card.controllerId || card.ownerId,
      previousSnapshot: entry.referenceSnapshot,
    });
  }
}

module.exports = { PreventService, ABILITY_MODIFIER_TYPES };

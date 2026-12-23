// server/src/services/RestrictService.js
const { ZONES } = require("../../../shared/zones");
const {
  AST_ACTIONS,
  AST_SELECTION_MODES,
  AST_ZONE_OWNERS,
} = require("../../../shared/astConstants");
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

const ZONE_TO_SCOPES = {
  [ZONES.HAND]: ["hand"],
  [ZONES.DECK]: ["deck"],
  [ZONES.DISCARD]: ["discard_pile"],
  [ZONES.RESERVE]: ["reserve_pile"],
  [ZONES.BANISH]: ["banish_pile"],
  [ZONES.TERRITORY]: ["in_play", "territory"],
  [ZONES.ARTIFACT]: ["in_play", "artifact_pile"],
  [ZONES.BATTLEFIELD]: ["in_play", "battle"],
  [ZONES.LAND_OF_BONDAGE]: ["in_play"],
  [ZONES.LAND_OF_REDEMPTION]: ["land_of_redemption"],
};

/**
 * Non-schema registry and generic evaluator for active `restrict` effects
 * (REG v11.1.0 Restrict p. 73).
 * Restrict targets players/actions/cards and does NOT grant or respect Protect/Harm immunity.
 */
class RestrictService {
  /**
   * Ensures the non-schema restriction store exists on room state.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @returns {{ seq: number, entries: Array<object>, usageCounts: object }|null} Restriction store.
   */
  static ensureStore(roomOrState) {
    const state = roomOrState?.state || roomOrState;
    if (!state) return null;
    if (roomOrState?.state && !state._roomRef) {
      state._roomRef = roomOrState;
    }
    if (!state._restrictions) {
      state._restrictions = { seq: 0, entries: [], usageCounts: {} };
    }
    return state._restrictions;
  }

  /**
   * Resolves a room-like context from either a GameRoom or RoomState.
   *
   * @private
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} [options={}] Optional overrides (`cardLookup`).
   * @returns {object} Room-like context.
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
   * Normalizes an AST restrict duration per REG v11.1.0 p. 73
   * ("Unless otherwise specified, restrict effects last until the end of the phase").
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
   * Derives canonical restricted action verbs from an AST `restrict` effect.
   *
   * @param {object} effect AST effect node.
   * @returns {Array<string>} Normalized restricted action verbs.
   */
  static resolveRestrictedActions(effect = {}) {
    const actions = new Set();
    const targetDef = effect?.target || {};

    if (Array.isArray(targetDef.ability_target_actions)) {
      for (const act of targetDef.ability_target_actions) {
        const norm = String(act || "").toLowerCase().trim();
        if (norm) actions.add(norm);
      }
    }
    if (effect?.battle_restriction) {
      actions.add(String(effect.battle_restriction).toLowerCase().trim());
    }
    if (Array.isArray(effect?.protection_filter?.actions)) {
      for (const act of effect.protection_filter.actions) {
        const norm = String(act || "").toLowerCase().trim();
        if (norm) actions.add(norm);
      }
    }

    if (actions.size === 0 && !effect?.target_phase) {
      const stateFilters = Array.isArray(targetDef.state_filters) ? targetDef.state_filters : [];
      const scopes = Array.isArray(targetDef.scope) ? targetDef.scope : [];
      if (stateFilters.includes("rescuing")) {
        actions.add(AST_ACTIONS.RESCUE);
      } else if (targetDef.target_type) {
        actions.add(AST_ACTIONS.PLAY);
      } else if (scopes.includes("battle")) {
        actions.add("attack");
        actions.add("block");
      }
    }

    return Array.from(actions);
  }

  /**
   * Resolves numeric count limit from `target.count` if present.
   *
   * @param {object} targetDef AST target definition.
   * @returns {number|null} Maximum allowed count or null if unlimited (0 allowed).
   */
  static resolveMaxCount(targetDef = {}) {
    const cnt = targetDef?.count;
    if (!cnt || typeof cnt !== "object") return null;
    if (typeof cnt.fixed_value === "number") return cnt.fixed_value;
    if (typeof cnt.max_value === "number") return cnt.max_value;
    return null;
  }

  /**
   * Registers a new active restriction entry in room state.
   *
   * @param {object} room Active GameRoom.
   * @param {object} params Registration parameters.
   * @returns {object|null} Registered entry.
   */
  static registerRestriction(room, params = {}) {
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

    const requiresSourceInPlay = Boolean(
      (duration === "permanent" || duration === "while_condition") &&
      _isSourceActiveInPlay(resolvedSourceCard)
    );

    const whileConditions =
      effect.while_condition ||
      effect.conditions ||
      (Array.isArray(ability?.conditions) && ability.conditions.length > 0 ? ability.conditions : null);

    const entry = {
      id: `rst_${++store.seq}`,
      sourceCardId: resolvedSourceId,
      abilityId: String(abilityId || ability?.id || ""),
      controllerId: String(player?.sessionId || resolvedSourceCard?.controllerId || ""),
      duration,
      requiresSourceInPlay,
      whileConditions: whileConditions ? JSON.parse(JSON.stringify(whileConditions)) : null,
      targetDef: JSON.parse(JSON.stringify(targetDef)),
      restrictedActions: this.resolveRestrictedActions(effect),
      targetPhase: effect.target_phase ? String(effect.target_phase).toLowerCase().trim() : null,
      maxCount: this.resolveMaxCount(targetDef),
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
      `[RestrictService] Registered ${entry.id} (${entry.restrictedActions.join(",") || entry.targetPhase || "any"}) duration=${entry.duration} source=${entry.sourceCardId}`
    );
    return entry;
  }

  /**
   * Removes a restriction entry by ID (used by Chronicle Undo and Negate).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} entryId Restriction entry ID.
   * @returns {boolean} True if removed.
   */
  static removeById(roomOrState, entryId) {
    const store = this.ensureStore(roomOrState);
    if (!store || !entryId) return false;
    const idx = store.entries.findIndex((e) => e.id === entryId);
    if (idx === -1) return false;
    const [removed] = store.entries.splice(idx, 1);
    for (const key of Object.keys(store.usageCounts)) {
      if (key.startsWith(`${entryId}:`)) {
        delete store.usageCounts[key];
      }
    }
    return Boolean(removed);
  }

  /**
   * Restores a previously removed restriction entry (e.g. Undo of a Negate).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} entry Restriction entry snapshot.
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
   * Cleans up restrictions that expire at phase end.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   */
  static onPhaseEnd(roomOrState) {
    this._removeByDurations(roomOrState, new Set(["until_end_of_phase"]));
  }

  /**
   * Cleans up restrictions that expire at battle end.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   */
  static onBattleEnd(roomOrState) {
    this._removeByDurations(roomOrState, new Set(["until_end_of_battle"]));
  }

  /**
   * Cleans up restrictions that expire at turn end and resets per-turn usage counts.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   */
  static onTurnEnd(roomOrState) {
    const store = this.ensureStore(roomOrState);
    if (!store) return;
    store.usageCounts = {};
    this._removeByDurations(roomOrState, new Set(["this_turn", "until_end_of_phase"]));
  }

  /**
   * Cleans up `one_round` restrictions once the game advances past their creation round.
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
   * Re-evaluates board-bound restrictions when cards change zones.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} [options={}] Optional `cardLookup`.
   */
  static reevaluateRestrictions(roomOrState, options = {}) {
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
   * Checks whether a specific phase is skipped/restricted for a player.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} phase Target phase identifier.
   * @param {string} [playerId] Player session ID.
   * @returns {boolean} True if phase is restricted.
   */
  static isPhaseSkipped(roomOrState, phase, playerId = "") {
    const store = this.ensureStore(roomOrState);
    if (!store || store.entries.length === 0) return false;
    const normPhase = String(phase || "").toLowerCase().trim();
    const room = this._resolveRoomContext(roomOrState);

    return store.entries.some((entry) => {
      if (!entry.targetPhase || entry.targetPhase !== normPhase) return false;
      if (!this._isEntryCurrentlyActive(room, entry)) return false;
      return !playerId || this._matchesZoneOwner(entry, playerId);
    });
  }

  /**
   * Checks whether an action is currently restricted for a player/card/zone.
   * Does NOT honor Protect/Immunity (REG: Restrict targets players, not Harm).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} query Action query `{ action, playerId, card, fromZone, toZone, scope, skipCountCheck }`.
   * @returns {{ restricted: boolean, reason?: string, entry?: object }} Restriction verdict.
   */
  static checkRestriction(roomOrState, query = {}) {
    const store = this.ensureStore(roomOrState);
    if (!store || store.entries.length === 0) {
      return { restricted: false };
    }
    const room = this._resolveRoomContext(roomOrState);
    const queryAction = String(query.action || "").toLowerCase().trim();
    if (!queryAction) return { restricted: false };

    for (const entry of store.entries) {
      if (!this._isEntryCurrentlyActive(room, entry)) continue;
      if (!this._matchesAction(entry, queryAction, room.state, query.playerId)) continue;
      if (query.playerId && !this._matchesZoneOwner(entry, query.playerId)) continue;
      if (!this._matchesScope(entry, query)) continue;
      if (!this._matchesCard(room, entry, query)) continue;

      if (entry.maxCount !== null && !query.skipCountCheck) {
        const exceeded = this._isCountLimitReached(room, store, entry, query);
        if (!exceeded) continue;
      }

      const sourceCard = entry.sourceCardId ? this._findCard(room, room.state, entry.sourceCardId) : null;
      const sourceLabel = sourceCard?.Name || "an active restriction";
      return {
        restricted: true,
        entry,
        reason: `Restricted by ${sourceLabel} (${queryAction} is not allowed).`,
      };
    }

    return { restricted: false };
  }

  /**
   * Records usage of a count-limited action after it succeeds.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} query Action query `{ action, playerId, card, fromZone, toZone, scope }`.
   */
  static recordActionUsage(roomOrState, query = {}) {
    const store = this.ensureStore(roomOrState);
    if (!store || store.entries.length === 0 || !query.playerId) return;
    const room = this._resolveRoomContext(roomOrState);
    const queryAction = String(query.action || "").toLowerCase().trim();
    if (!queryAction) return;

    for (const entry of store.entries) {
      if (entry.maxCount === null) continue;
      if (!this._isEntryCurrentlyActive(room, entry)) continue;
      if (!this._matchesAction(entry, queryAction, room.state, query.playerId)) continue;
      if (!this._matchesZoneOwner(entry, query.playerId)) continue;
      if (!this._matchesScope(entry, query)) continue;
      if (!this._matchesCard(room, entry, query)) continue;

      const key = `${entry.id}:${query.playerId}`;
      store.usageCounts[key] = (store.usageCounts[key] || 0) + 1;
    }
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
      const ok = ConditionEvaluator.evaluateAll(entry.whileConditions, {
        room,
        player: controller,
        sourceCard: src,
      });
      if (!ok) return false;
    }
    return true;
  }

  /** @private */
  static _matchesAction(entry, queryAction, state, playerId) {
    const list = entry.restrictedActions;
    if (!list || list.length === 0) return false;
    if (list.includes(queryAction)) return true;

    if (queryAction === AST_ACTIONS.ADD_TO_BATTLE) {
      const isAttacker = state?.activePlayer && playerId === state.activePlayer;
      if (isAttacker && list.includes("attack")) return true;
      if (!isAttacker && list.includes("block")) return true;
    }
    if ((queryAction === "attack" || queryAction === "block") && list.includes(AST_ACTIONS.ADD_TO_BATTLE)) {
      return true;
    }
    if (queryAction === AST_ACTIONS.ACTIVATE_ARTIFACT && list.includes("activate")) {
      return true;
    }
    return false;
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
  static _matchesScope(entry, query) {
    const scopes = Array.isArray(entry.targetDef?.scope) ? entry.targetDef.scope : [];
    if (scopes.length === 0) return true;
    // `scope: ["in_play"]` on player/action restrictions (draw, search, rescue, play, band)
    // denotes the active play-state scope rather than a pile restriction.
    if (scopes.every((s) => s === "in_play")) return true;

    const candidateZones = [];
    if (query.fromZone) candidateZones.push(...(ZONE_TO_SCOPES[query.fromZone] || [query.fromZone]));
    if (query.scope) candidateZones.push(...(Array.isArray(query.scope) ? query.scope : [query.scope]));
    if (query.card?.zone) candidateZones.push(...(ZONE_TO_SCOPES[query.card.zone] || [query.card.zone]));
    if (query.action === AST_ACTIONS.PLAY && query.toZone) {
      candidateZones.push(...(ZONE_TO_SCOPES[query.toZone] || [query.toZone]));
    }

    if (candidateZones.length === 0) return true;
    return candidateZones.some((z) => scopes.includes(z));
  }

  /** @private */
  static _matchesCard(room, entry, query) {
    const card = query.card;
    const targetDef = entry.targetDef || {};

    if (Array.isArray(entry.explicitTargetCardIds) && entry.explicitTargetCardIds.length > 0) {
      return Boolean(card && entry.explicitTargetCardIds.includes(card.id));
    }

    if (!card) {
      // Player-level actions (draw, search, rescue) without a specific card
      return !targetDef.target_type || targetDef.target_type === "card";
    }

    // Lazy require avoids circular load with TargetSelectionService
    const { TargetSelectionService } = require("../ast/TargetSelectionService");
    const sourceCard = entry.sourceCardId ? this._findCard(room, room.state, entry.sourceCardId) : null;
    const controller = room?.state?.players?.get?.(entry.controllerId) || null;

    // Strip action-meta & count fields (`ability_target_actions` describes the restricted action,
    // not abilities printed on the target card itself) and transient in-action state filters.
    const sanitizedTarget = {
      ...targetDef,
      targets_abilities: false,
      ability_target_actions: [],
      exclude_ability_actions: [],
      ability_text_contains: [],
      count: undefined,
    };
    if (query.action === AST_ACTIONS.PLAY || query.action === "attack" || query.action === AST_ACTIONS.RESCUE) {
      sanitizedTarget.state_filters = (targetDef.state_filters || []).filter(
        (f) => f !== "attacking" && f !== "rescuing"
      );
    }

    return TargetSelectionService.matchesFilter(card, sanitizedTarget, {
      room,
      sourceCard,
      actingPlayer: controller,
      skipProtection: true,
      actionType: "restrict",
      previousSnapshot: entry.referenceSnapshot,
    });
  }

  /** @private */
  static _isCountLimitReached(room, store, entry, query) {
    const targetDef = entry.targetDef || {};
    const hasExplicitAction =
      Array.isArray(targetDef.ability_target_actions) && targetDef.ability_target_actions.length > 0;
    const scopes = Array.isArray(targetDef.scope) ? targetDef.scope : [];

    // Zone-occupancy limit (e.g. "limit 2 heroes in battle", "limit 1 artifact in play")
    if (!hasExplicitAction && (scopes.includes("battle") || scopes.includes("in_play"))) {
      const state = room?.state;
      if (!state) return false;
      const targetPlayer = state.players?.get?.(query.playerId);
      const pool = scopes.includes("battle")
        ? Array.from(state.battlefield || []).filter((c) => (c.controllerId || c.ownerId) === query.playerId)
        : [
            ...(targetPlayer?.[ZONES.TERRITORY] || []),
            ...Array.from(state.battlefield || []).filter((c) => (c.controllerId || c.ownerId) === query.playerId),
          ];
      const matchingInZone = pool.filter((c) => this._matchesCard(room, entry, { ...query, card: c }));
      return matchingInZone.length >= entry.maxCount;
    }

    // Action-frequency limit (e.g. "may only play 1 Enhancement per battle/turn")
    const key = `${entry.id}:${query.playerId}`;
    const used = store.usageCounts[key] || 0;
    return used >= entry.maxCount;
  }
}

module.exports = { RestrictService };

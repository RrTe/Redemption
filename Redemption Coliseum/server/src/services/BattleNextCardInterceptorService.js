// server/src/services/BattleNextCardInterceptorService.js
const {
  AST_ACTIONS,
  AST_EFFECT_TYPES,
  AST_SCOPES,
  AST_SELECTION_MODES,
} = require("../../../shared/astConstants");
const { ZONES } = require("../../../shared/zones");
const { formatCardLink } = require("../utils/gameLogFormatter");
const logger = require("../utils/logger");

const DEDICATED_ONGOING_ACTIONS = new Set([
  AST_ACTIONS.PREVENT,
  AST_ACTIONS.RESTRICT,
  AST_ACTIONS.NEGATE,
]);

const BATTLE_ONGOING_DURATIONS = new Set([
  "until_end_of_battle",
  "until_end_of_phase",
]);

/**
 * Manages battle-scoped delayed interceptor effects targeting the "next" matching
 * card played in the current battle (e.g., Jairus' Daughter (GoC):
 * "You may topdeck this Hero to toss the next evil Enhancement played this battle.").
 */
class BattleNextCardInterceptorService {
  /**
   * Ensures the battle interceptor store exists on room state.
   *
   * @param {object} roomOrState Active GameRoom or RoomState.
   * @returns {{ nextSeq: number, entries: Array<object> } | null}
   */
  static _ensureStore(roomOrState) {
    const state = roomOrState?.state || roomOrState;
    if (!state) return null;
    if (!state._battleNextCardInterceptors) {
      state._battleNextCardInterceptors = { nextSeq: 0, entries: [] };
    }
    return state._battleNextCardInterceptors;
  }

  /**
   * Determines whether an AST effect node is a battle-scoped "next card played this battle"
   * delayed interceptor that should register and wait for a future battle entry.
   *
   * @param {object|null} effect AST effect node.
   * @returns {boolean} True when the effect should register as a battle interceptor.
   */
  static isBattleNextCardInterceptor(effect) {
    if (!effect || !effect.action || !effect.target) return false;
    if (DEDICATED_ONGOING_ACTIONS.has(effect.action)) return false;
    if (effect.target.selection_mode !== AST_SELECTION_MODES.AUTOMATIC_NEXT) return false;

    const scopes = Array.isArray(effect.target.scope)
      ? effect.target.scope.map((s) => String(s || "").toLowerCase().trim())
      : (effect.target.scope ? [String(effect.target.scope).toLowerCase().trim()] : []);
    if (!scopes.includes(AST_SCOPES.BATTLE) && !scopes.includes(ZONES.BATTLEFIELD)) {
      return false;
    }

    const dur = String(effect.duration || "").toLowerCase().trim();
    const isOngoing =
      effect.effect_type === AST_EFFECT_TYPES.ONGOING ||
      BATTLE_ONGOING_DURATIONS.has(dur);
    return isOngoing;
  }

  /**
   * Registers a battle-scoped delayed interceptor until end of battle.
   *
   * @param {object} room Active GameRoom.
   * @param {{
   *   sourceCard?: object|null,
   *   controllerId: string,
   *   ability?: object|null,
   *   effect: object
   * }} params Registration descriptor.
   * @returns {{ entry: object, snapshot: object, logEntry: string }}
   */
  static register(room, { sourceCard = null, controllerId, ability = null, effect }) {
    const store = this._ensureStore(room);
    const id = `bni_${++store.nextSeq}`;
    const fixedCount = Number(effect?.target?.count?.fixed_value ?? 1);
    const remainingCount = Number.isFinite(fixedCount) && fixedCount > 0 ? fixedCount : 1;

    const entry = {
      id,
      sourceCardId: sourceCard?.id || "",
      sourceCardName: sourceCard?.Name || "ability",
      controllerId: controllerId || "",
      abilityId: ability?.ability_id || "",
      ability: ability || null,
      effect,
      remainingCount,
      active: true,
      createdAt: Date.now(),
    };
    store.entries.push(entry);

    const srcLabel = sourceCard ? formatCardLink(sourceCard) : entry.sourceCardName;
    const targetDesc = this._formatTargetDescription(effect);
    const logEntry = `${srcLabel} will ${effect.action} the next ${targetDesc} played this battle.`;

    logger.debug(
      `[BattleNextCardInterceptorService] Registered interceptor ${id} (${effect.action} next ${targetDesc}) by ${controllerId}.`
    );

    const snapshot = {
      action: effect.action,
      timestamp: Date.now(),
      playerId: controllerId || "",
      cardId: sourceCard?.id || "",
      registeredBattleInterceptorId: id,
    };

    return { entry, snapshot, logEntry };
  }

  /**
   * Removes an active interceptor by ID (used by Chronicle Undo / Negate rollback).
   *
   * @param {object} roomOrState Active GameRoom or RoomState.
   * @param {string} interceptorId Interceptor ID to remove.
   * @returns {boolean} True if an entry was removed.
   */
  static remove(roomOrState, interceptorId) {
    if (!interceptorId) return false;
    const store = this._ensureStore(roomOrState);
    if (!store || !Array.isArray(store.entries)) return false;
    const idx = store.entries.findIndex((e) => e && e.id === interceptorId);
    if (idx === -1) return false;
    store.entries.splice(idx, 1);
    return true;
  }

  /**
   * Clears all battle-scoped interceptors when battle ends or phase leaves battle.
   *
   * @param {object} roomOrState Active GameRoom or RoomState.
   */
  static clearAll(roomOrState) {
    const state = roomOrState?.state || roomOrState;
    if (!state?._battleNextCardInterceptors) return;
    state._battleNextCardInterceptors.entries = [];
  }

  /**
   * Returns all currently active interceptors on room state.
   *
   * @param {object} roomOrState Active GameRoom or RoomState.
   * @returns {Array<object>}
   */
  static getActiveInterceptors(roomOrState) {
    const state = roomOrState?.state || roomOrState;
    const entries = state?._battleNextCardInterceptors?.entries;
    if (!Array.isArray(entries)) return [];
    return entries.filter((e) => e && e.active && e.remainingCount > 0);
  }

  /**
   * Evaluates newly played battlefield cards against active battle-scoped interceptors
   * and executes matching delayed effects automatically.
   *
   * @param {object} room Active GameRoom.
   * @param {object} actingPlayer Player who played the card(s) into battle.
   * @param {Array<object>} movedCards Cards that just entered `ZONES.BATTLEFIELD`.
   * @returns {{ triggeredCount: number, removedCardIds: Set<string>, logEntries: string[] }}
   */
  static processBattleCardEntry(room, actingPlayer, movedCards) {
    const result = {
      triggeredCount: 0,
      removedCardIds: new Set(),
      logEntries: [],
    };
    if (!room || !Array.isArray(movedCards) || movedCards.length === 0) return result;

    const activeEntries = this.getActiveInterceptors(room);
    if (activeEntries.length === 0) return result;

    const { TargetSelectionService } = require("../ast/TargetSelectionService");
    const { AstEffectRunner } = require("../ast/AstEffectRunner");
    const { BattleService } = require("./BattleService");

    for (const card of movedCards) {
      if (!card || card.zone !== ZONES.BATTLEFIELD) continue;

      for (const entry of activeEntries) {
        if (!entry.active || entry.remainingCount <= 0) continue;
        if (card.zone !== ZONES.BATTLEFIELD) break;

        const controller =
          room.state?.players?.get?.(entry.controllerId) || actingPlayer;
        const sourceCard = entry.sourceCardId
          ? room.cardLookup?.get?.(entry.sourceCardId) || null
          : null;

        const matches = TargetSelectionService.matchesFilter(card, entry.effect.target, {
          room,
          actingPlayer: controller,
          sourceCard,
          ability: entry.ability,
          actionType: entry.effect.action,
          effect: entry.effect,
          candidateZone: ZONES.BATTLEFIELD,
          candidateOwnerId: card.controllerId || card.originalOwnerId || "",
        });
        if (!matches) continue;

        entry.remainingCount -= 1;
        if (entry.remainingCount <= 0) {
          entry.active = false;
        }

        const execRes = AstEffectRunner.runSingleEffect(entry.effect, {
          room,
          player: controller,
          card: sourceCard,
          ability: entry.ability,
          item: {
            cardId: entry.sourceCardId,
            abilityId: entry.abilityId,
            controllerId: entry.controllerId,
            title: entry.sourceCardName,
          },
          options: {
            targetCardIds: [card.id],
            _isBattleInterceptorTrigger: true,
          },
        });

        result.triggeredCount += 1;
        if (execRes?.error || execRes?.handled === false) {
          logger.warn(
            `[BattleNextCardInterceptorService] Interceptor ${entry.id} execution issue: handled=${execRes?.handled}, reason=${execRes?.reason}, error=${execRes?.error}`
          );
        }
        if (execRes?.logEntry) {
          result.logEntries.push(execRes.logEntry);
          if (typeof room.broadcastGameLog === "function") {
            room.broadcastGameLog(execRes.logEntry);
          }
        }
        const latestCard = room.cardLookup?.get?.(card.id) || card;
        if (latestCard.zone !== ZONES.BATTLEFIELD) {
          result.removedCardIds.add(card.id);
        }
      }
    }

    if (result.triggeredCount > 0) {
      BattleService.recalculate(room);
    }

    return result;
  }

  /** @private */
  static _formatTargetDescription(effect) {
    const t = effect?.target || {};
    const parts = [];
    if (t.alignment) parts.push(String(t.alignment).toLowerCase());
    if (t.target_type) parts.push(String(t.target_type).replace(/_/g, " "));
    return parts.length > 0 ? parts.join(" ") : "card";
  }
}

module.exports = { BattleNextCardInterceptorService };

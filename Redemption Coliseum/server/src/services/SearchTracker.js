// server/src/services/SearchTracker.js
const { AST_SCOPES, AST_SELECTION_MODES, AST_ZONE_OWNERS } = require("../../../shared/astConstants");

const SEARCHABLE_PILE_SCOPES = new Set([
  AST_SCOPES.DECK,
  AST_SCOPES.RESERVE_PILE,
  "reserve",
  AST_SCOPES.DISCARD_PILE,
  "discard",
  AST_SCOPES.BANISH_PILE,
  "banish",
  AST_SCOPES.ARTIFACT_PILE,
  "artifact",
]);

const NON_SEARCH_POSITIONAL_SCOPES = new Set([
  "top_of_deck",
  "bottom_of_deck",
]);

const OPPONENT_ACCESS_OWNERS = new Set([
  AST_ZONE_OWNERS.OPPONENT,
  AST_ZONE_OWNERS.BOTH,
  AST_ZONE_OWNERS.EITHER,
]);

/**
 * Tracks per-player search events across both the current phase/battle and the current turn
 * per REG v11.1.0 Search rules (pp. 76), including Chronicle Undo rollback support.
 */
class SearchTracker {
  /**
   * Determines whether an AST target definition constitutes a search under REG Search Clarifications:
   * targeting cards in non-positional pile zones (deck, reserve, discard, banish, artifact) or
   * an opponent's hand, excluding random/chained selections and top/bottom-of-deck lookups.
   *
   * @param {object} targetDef AST target definition.
   * @param {object} [effect={}] Optional parent effect node.
   * @returns {boolean} True if resolving this target counts as a search.
   */
  static isImplicitSearchTarget(targetDef, effect = {}) {
    if (!targetDef || typeof targetDef !== "object") return false;

    const selMode = String(targetDef.selection_mode || "").toLowerCase().trim();
    if (
      selMode === AST_SELECTION_MODES.RANDOM ||
      selMode === AST_SELECTION_MODES.CHAINED_TARGET ||
      selMode === "context_scope"
    ) {
      return false;
    }

    const rawScopes = Array.isArray(targetDef.scope)
      ? targetDef.scope
      : (targetDef.scope ? [targetDef.scope] : []);
    const scopes = rawScopes.map((s) => String(s || "").toLowerCase().trim()).filter(Boolean);
    if (scopes.length === 0) return false;

    if (scopes.every((s) => NON_SEARCH_POSITIONAL_SCOPES.has(s))) {
      return false;
    }

    if (scopes.some((s) => SEARCHABLE_PILE_SCOPES.has(s))) {
      return true;
    }

    const zoneOwner = String(targetDef.zone_owner || "").toLowerCase().trim();
    if (scopes.includes(AST_SCOPES.HAND) && OPPONENT_ACCESS_OWNERS.has(zoneOwner)) {
      return true;
    }

    return Boolean(effect?.is_search);
  }

  /**
   * Records a search event for `playerId` in both phase and turn logs.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {string} playerId Acting player session ID.
   * @param {object} [meta={}] Optional metadata (`sourceCardId`, `action`, `searchedZones`).
   * @returns {number} Monotonic sequence ID for Undo rollback.
   */
  static recordSearch(room, playerId, meta = {}) {
    if (!room || !playerId) return 0;
    if (!Array.isArray(room._phaseSearchEvents)) room._phaseSearchEvents = [];
    if (!Array.isArray(room._turnSearchEvents)) room._turnSearchEvents = [];

    room._searchEventSeq = (room._searchEventSeq || 0) + 1;
    const seq = room._searchEventSeq;
    const entry = {
      sequence: seq,
      playerId,
      sourceCardId: meta.sourceCardId || "",
      action: meta.action || "",
      searchedZones: Array.isArray(meta.searchedZones) ? [...meta.searchedZones] : [],
    };
    room._phaseSearchEvents.push(entry);
    room._turnSearchEvents.push(entry);
    return seq;
  }

  /**
   * Removes a recorded search event by sequence number (Chronicle Undo rollback).
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {number} sequence Sequence ID returned by `recordSearch`.
   */
  static removeBySequence(room, sequence) {
    if (!room || !sequence) return;
    if (Array.isArray(room._phaseSearchEvents)) {
      room._phaseSearchEvents = room._phaseSearchEvents.filter((e) => e.sequence !== sequence);
    }
    if (Array.isArray(room._turnSearchEvents)) {
      room._turnSearchEvents = room._turnSearchEvents.filter((e) => e.sequence !== sequence);
    }
  }

  /**
   * Clears phase-scoped search events on phase transition.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   */
  static resetPhase(room) {
    if (!room) return;
    room._phaseSearchEvents = [];
  }

  /**
   * Clears both turn-scoped and phase-scoped search events on turn transition.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   */
  static resetTurn(room) {
    if (!room) return;
    room._turnSearchEvents = [];
    room._phaseSearchEvents = [];
  }

  /**
   * Returns how many searches `playerId` performed during the current phase/battle.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {string} playerId Player session ID.
   * @returns {number} Search count in current phase.
   */
  static getPhaseSearchCount(room, playerId) {
    if (!room || !playerId || !Array.isArray(room._phaseSearchEvents)) return 0;
    return room._phaseSearchEvents.filter((e) => e.playerId === playerId).length;
  }

  /**
   * Returns true if `playerId` performed at least one search in the current phase/battle.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {string} playerId Player session ID.
   * @returns {boolean}
   */
  static hasSearchedThisPhase(room, playerId) {
    return this.getPhaseSearchCount(room, playerId) > 0;
  }

  /**
   * Returns how many searches `playerId` performed during the current turn.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {string} playerId Player session ID.
   * @returns {number} Search count in current turn.
   */
  static getTurnSearchCount(room, playerId) {
    if (!room || !playerId || !Array.isArray(room._turnSearchEvents)) return 0;
    return room._turnSearchEvents.filter((e) => e.playerId === playerId).length;
  }

  /**
   * Returns true if `playerId` performed at least one search in the current turn.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {string} playerId Player session ID.
   * @returns {boolean}
   */
  static hasSearchedThisTurn(room, playerId) {
    return this.getTurnSearchCount(room, playerId) > 0;
  }
}

module.exports = { SearchTracker };

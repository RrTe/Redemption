// server/src/services/PhasePlayTracker.js
const { ZONES } = require("../../../shared/zones");
const { BattleCharacterClassifier } = require("./BattleCharacterClassifier");

/**
 * Tracks cards played during the active phase per REG v11.1.0 lines 486-493
 * & 4351-4361 to support phase-scoped, location-independent `last_played`
 * and `next_played` targeting.
 */
class PhasePlayTracker {
  /**
   * Determines whether moving `card` from `fromZone` to `toZone` constitutes
   * playing a card per REG v11.1.0 Play criteria.
   *
   * @param {object} card Moved card instance.
   * @param {string} fromZone Source zone name.
   * @param {string} toZone Destination zone name.
   * @returns {boolean} True if this movement counts as playing the card.
   */
  static isPlayMove(card, fromZone, toZone) {
    if (!card || !toZone) return false;
    if (
      [ZONES.BATTLEFIELD, ZONES.TERRITORY].includes(toZone) &&
      ![ZONES.BATTLEFIELD, ZONES.TERRITORY].includes(fromZone)
    ) {
      return true;
    }
    if (fromZone === ZONES.TERRITORY && toZone === ZONES.BATTLEFIELD) {
      return true;
    }
    if (fromZone === ZONES.HAND && BattleCharacterClassifier.isDominant(card)) {
      return true;
    }
    return false;
  }

  /**
   * Records a card play event in chronological phase order.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {object} card Played card instance.
   * @param {string} playerId Acting player session ID.
   * @param {object} [meta={}] Optional `{ fromZone, toZone }` metadata.
   * @returns {number} Monotonic sequence ID for Undo rollback.
   */
  static recordCardPlayed(room, card, playerId, meta = {}) {
    if (!room || !card?.id) return 0;
    if (!Array.isArray(room._phasePlayedCards)) {
      room._phasePlayedCards = [];
    }
    const resolvedPlayerId = playerId || card.controllerId || card.ownerId || "";
    room._phasePlaySeq = (room._phasePlaySeq || 0) + 1;
    const seq = room._phasePlaySeq;
    const entry = {
      cardId: card.id,
      playerId: resolvedPlayerId,
      sequence: seq,
      fromZone: meta.fromZone || "",
      toZone: meta.toZone || card.zone || "",
      cardType: card.inGameType || card.Type || "",
    };
    room._phasePlayedCards.push(entry);

    if (room.state) {
      if (!Array.isArray(room.state._turnPlayedCards)) {
        room.state._turnPlayedCards = [];
      }
      room.state._turnPlayedCards.push(entry);
    }
    return seq;
  }

  /**
   * Removes a recorded play entry by its sequence number (used during Undo rollback).
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {number} sequence Sequence ID returned by `recordCardPlayed`.
   */
  static removeBySequence(room, sequence) {
    if (!room || !sequence) return;
    if (Array.isArray(room._phasePlayedCards)) {
      room._phasePlayedCards = room._phasePlayedCards.filter((entry) => entry.sequence !== sequence);
    }
    if (Array.isArray(room.state?._turnPlayedCards)) {
      room.state._turnPlayedCards = room.state._turnPlayedCards.filter((entry) => entry.sequence !== sequence);
    }
  }

  /**
   * Clears the current phase's play log on phase or turn transition.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   */
  static resetPhase(room) {
    if (!room) return;
    room._phasePlayedCards = [];
  }

  /**
   * Clears the current turn's play log on turn transition.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   */
  static resetTurn(roomOrState) {
    const state = roomOrState?.state || roomOrState;
    if (state) {
      state._turnPlayedCards = [];
    }
  }

  /**
   * Returns card IDs played in the current phase prior to `sourceCardId`,
   * ordered most-recent-first (for REG `last_played` resolution).
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {string} [sourceCardId=""] Reference card ID whose activation defines "before".
   * @returns {string[]} Ordered candidate card IDs (most recent first).
   */
  static getLastPlayedIds(room, sourceCardId = "") {
    const entries = Array.isArray(room?._phasePlayedCards) ? room._phasePlayedCards : [];
    if (entries.length === 0) return [];

    let cutoffIdx = entries.length;
    if (sourceCardId) {
      const idx = entries.findIndex((e) => e.cardId === sourceCardId);
      if (idx !== -1) cutoffIdx = idx;
    }

    const seen = new Set();
    const result = [];
    for (let i = cutoffIdx - 1; i >= 0; i--) {
      const cid = entries[i]?.cardId;
      if (cid && cid !== sourceCardId && !seen.has(cid)) {
        seen.add(cid);
        result.push(cid);
      }
    }
    return result;
  }

  /**
   * Returns card IDs played in the current phase after `sourceCardId`,
   * ordered earliest-first (for REG `next_played` resolution).
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {string} [sourceCardId=""] Reference card ID whose activation defines "after".
   * @returns {string[]} Ordered candidate card IDs (earliest first).
   */
  static getNextPlayedIds(room, sourceCardId = "") {
    const entries = Array.isArray(room?._phasePlayedCards) ? room._phasePlayedCards : [];
    if (entries.length === 0 || !sourceCardId) return [];

    const startIdx = entries.findIndex((e) => e.cardId === sourceCardId);
    if (startIdx === -1) return [];

    const seen = new Set();
    const result = [];
    for (let i = startIdx + 1; i < entries.length; i++) {
      const cid = entries[i]?.cardId;
      if (cid && cid !== sourceCardId && !seen.has(cid)) {
        seen.add(cid);
        result.push(cid);
      }
    }
    return result;
  }
}

module.exports = { PhasePlayTracker };

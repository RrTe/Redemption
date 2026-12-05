// server/src/services/VictoryService.js
const { STANDARD_WIN_SOULS } = require("../../../shared/card-constants");
const { ZONES } = require("../../../shared/zones");
const { AdvantageEvaluator } = require("../ast/AdvantageEvaluator");
const MatchService = require("./MatchService");
const logger = require("../utils/logger");

/**
 * Central authority for evaluating Redeemed Soul win conditions (5 Redeemed Souls in Standard Mode)
 * and keeping numeric redeemedSouls synchronized with Land of Redemption cards.
 */
class VictoryService {
  /**
   * Returns the authoritative Redeemed Soul count for a player across numeric tracking and LoR.
   *
   * @param {object} player PlayerState instance.
   * @returns {number} Current Redeemed Soul count.
   */
  static getRedeemedSoulCount(player) {
    return AdvantageEvaluator.countRedeemedSouls(player);
  }

  /**
   * Synchronizes `player.redeemedSouls` with `land_of_redemption` and optional delta.
   *
   * @param {object} player PlayerState instance.
   * @param {object} [options={}] Sync options.
   * @param {number} [options.delta=0] Explicit soul increment/decrement from a rescue or undo.
   * @returns {number} Updated `player.redeemedSouls` value.
   */
  static syncRedeemedSouls(player, { delta = 0 } = {}) {
    if (!player) return 0;
    const prev = Number(player.redeemedSouls || 0);
    const zoneCount = player[ZONES.LAND_OF_REDEMPTION]?.length || 0;
    const nextCount = delta !== 0
      ? Math.max(zoneCount, Math.max(0, prev + delta))
      : Math.max(prev, zoneCount);
    player.redeemedSouls = nextCount;
    return nextCount;
  }

  /**
   * Evaluates whether any player has reached the 5-Redeemed-Soul victory threshold
   * and immediately ends the game via MatchService.endGame if reached.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active GameRoom instance.
   * @param {object} [options={}] Evaluation options.
   * @param {string} [options.preferredWinnerId=""] Player checked first when resolving ties.
   * @param {string} [options.reason="souls"] Game over reason recorded on state.
   * @param {boolean} [options.allowInArena=false] Allow manual soul counter win in Arena mode.
   * @returns {{ ended: boolean, winnerId: string, loserId?: string, souls?: number }}
   */
  static checkVictory(room, { preferredWinnerId = "", reason = "souls", allowInArena = false } = {}) {
    const state = room?.state;
    if (!state || !state.players || state.winnerId) {
      return { ended: false, winnerId: state?.winnerId || "" };
    }

    const isArena = Boolean(state.isArenaMode ?? state.isSandboxMode);
    if (isArena && !allowInArena) {
      return { ended: false, winnerId: "" };
    }

    const orderedIds = [];
    const pushId = (id) => {
      if (id && state.players.has(id) && !orderedIds.includes(id)) {
        orderedIds.push(id);
      }
    };
    pushId(preferredWinnerId);
    pushId(state.activePlayer);
    for (const id of state.players.keys()) {
      pushId(id);
    }

    for (const pid of orderedIds) {
      const player = state.players.get(pid);
      if (!player) continue;
      const souls = this.getRedeemedSoulCount(player);
      if (souls >= STANDARD_WIN_SOULS) {
        const loserId = Array.from(state.players.keys()).find((id) => id !== pid) || "";
        logger.info(
          `[VictoryService] Victory threshold reached by '${pid}' (${souls}/${STANDARD_WIN_SOULS} souls).`
        );
        MatchService.endGame(room, pid, loserId, reason);
        return { ended: true, winnerId: pid, loserId, souls };
      }
    }

    return { ended: false, winnerId: "" };
  }
}

module.exports = { VictoryService };

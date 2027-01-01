// server/src/services/NegateStatusService.js
const { ZONES } = require("../../../shared/zones");

const IN_PLAY_ZONES = new Set([ZONES.BATTLEFIELD, ZONES.TERRITORY, ZONES.ARTIFACT, ZONES.LAND_OF_BONDAGE]);

/**
 * Synchronizes the replicated `card.isNegated` schema flag for all cards in play
 * from `AbilityExecutionLedger` (current-phase negated records) and active
 * non-paused ongoing suppressions in `NegateSuppressionService`.
 */
class NegateStatusService {
  /**
   * Computes and applies `card.isNegated` on every card in `battlefield`,
   * `territory`, and `land_of_bondage` (clearing it on cards out of play).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @returns {string[]} IDs of cards whose `isNegated` flag changed.
   */
  static sync(roomOrState) {
    const state = roomOrState?.state || roomOrState;
    if (!state) return [];

    const room = roomOrState?.state
      ? roomOrState
      : (state._roomRef?.state ? state._roomRef : { state, cardLookup: null });

    const negatedCardIds = new Set();

    // 1. Current-phase negated records in AbilityExecutionLedger
    const ledger = state._abilityExecutionLedger;
    if (ledger && Array.isArray(ledger.entries)) {
      const currentEpoch = ledger.phaseEpoch;
      const activeByCardAndAbility = new Set();
      for (const rec of ledger.entries) {
        if (!rec || !rec.cardId || rec.phaseEpoch !== currentEpoch) continue;
        if (rec.status === "active" || rec.status === "completed") {
          activeByCardAndAbility.add(`${rec.cardId}::${rec.abilityId || ""}`);
        }
      }
      for (const rec of ledger.entries) {
        if (!rec || !rec.cardId || rec.phaseEpoch !== currentEpoch) continue;
        if (rec.status !== "negated") continue;
        const key = `${rec.cardId}::${rec.abilityId || ""}`;
        if (!activeByCardAndAbility.has(key)) {
          negatedCardIds.add(rec.cardId);
        }
      }
    }

    // 2. Active, unpaused ongoing suppressions from NegateSuppressionService
    const supStore = state._negateSuppressions;
    const isSourceActiveInPlay = (srcCard) => {
      if (!srcCard) return false;
      if (srcCard.zone === ZONES.ARTIFACT) {
        return !srcCard.isFaceDown && srcCard.isFaceUp !== false;
      }
      return srcCard.zone === ZONES.BATTLEFIELD || srcCard.zone === ZONES.TERRITORY;
    };
    const activeSuppressions =
      supStore && Array.isArray(supStore.entries)
        ? supStore.entries.filter((s) => {
            if (!s || !s.active || s.pausedByInterrupt || s.conditionMet === false) return false;
            if (s.requiresSourceInPlay && s.sourceCardId && room.cardLookup?.get) {
              const src = room.cardLookup.get(s.sourceCardId);
              if (!isSourceActiveInPlay(src)) return false;
            }
            return true;
          })
        : [];

    // Collect all tracked cards across players and battlefield
    const seen = new Set();
    const allCards = [];
    const collect = (list) => {
      if (!list) return;
      for (const c of list) {
        if (c && c.id && !seen.has(c.id)) {
          seen.add(c.id);
          allCards.push(c);
        }
      }
    };

    collect(state.battlefield);
    if (state.players && typeof state.players.forEach === "function") {
      state.players.forEach((p) => {
        if (!p) return;
        collect(p.territory);
        collect(p.artifact);
        collect(p.set_aside);
        collect(p.land_of_bondage);
        collect(p.hand);
        collect(p.discard);
        collect(p.deck);
        collect(p.reserve);
        collect(p.banish);
        collect(p.land_of_redemption);
      });
    }

    if (activeSuppressions.length > 0) {
      let supService = null;
      let controlHelper = null;
      try {
        ({ NegateSuppressionService: supService } = require("./NegateSuppressionService"));
      } catch (_e) {}
      try {
        ({ AbilityControlHelper: controlHelper } = require("../ast/handlers/AbilityControlHelper"));
      } catch (_e) {}

      for (const card of allCards) {
        if (!IN_PLAY_ZONES.has(card.zone) || negatedCardIds.has(card.id)) continue;
        if (controlHelper?.isCardCannotBeNegated?.(room, card)) continue;
        for (const sup of activeSuppressions) {
          if (sup.sourceCardId && sup.sourceCardId === card.id) continue;
          if (sup.explicitTargetCardIds?.length > 0) {
            if (sup.explicitTargetCardIds.includes(card.id)) {
              negatedCardIds.add(card.id);
              break;
            }
            continue;
          }
          if (supService && typeof supService._matchesSuppression === "function") {
            try {
              if (supService._matchesSuppression(room, sup, card, null, { playedAtSeq: (sup.createdAtSeq || 0) + 1 })) {
                negatedCardIds.add(card.id);
                break;
              }
            } catch (_e) {}
          }
        }
      }
    }

    const changedIds = [];
    for (const card of allCards) {
      const nextVal = IN_PLAY_ZONES.has(card.zone) && negatedCardIds.has(card.id);
      if (Boolean(card.isNegated) !== nextVal) {
        card.isNegated = nextVal;
        changedIds.push(card.id);
      }
    }

    try {
      const { ProtectionStatusService } = require("./ProtectionStatusService");
      ProtectionStatusService.sync(roomOrState);
    } catch (_e) {}

    return changedIds;
  }

  /**
   * Immediately clears `isNegated` on a single card (e.g. when leaving play).
   *
   * @param {object} card Card schema object.
   */
  static clearCard(card) {
    if (card && Object.prototype.hasOwnProperty.call(card, "isNegated") && card.isNegated) {
      card.isNegated = false;
    }
  }
}

module.exports = { NegateStatusService };

// server/src/services/ProtectionStatusService.js
const { ZONES } = require("../../../shared/zones");
const { AST_ACTIONS } = require("../../../shared/astConstants");

const IN_PLAY_ZONES = new Set([ZONES.BATTLEFIELD, ZONES.TERRITORY, ZONES.LAND_OF_BONDAGE]);

/**
 * Synchronizes the replicated `card.isProtected` schema flag for all cards in play
 * from direct active `card._protection` state and active dynamic protection auras
 * stored in `AbilityExecutionLedger` (REG Immune & Protect).
 */
class ProtectionStatusService {
  /**
   * Computes and applies `card.isProtected` on every card in play (`battlefield`,
   * `territory`, `land_of_bondage`), clearing it when protection ends, expires, or is negated.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @returns {string[]} IDs of cards whose `isProtected` flag changed.
   */
  static sync(roomOrState) {
    const state = roomOrState?.state || roomOrState;
    if (!state) return [];

    const room = roomOrState?.state
      ? roomOrState
      : (state._roomRef?.state ? state._roomRef : { state, cardLookup: null });

    // Collect active dynamic protection auras from AbilityExecutionLedger
    const activeAuras = [];
    const entries = state._abilityExecutionLedger?.entries;
    if (Array.isArray(entries)) {
      for (const rec of entries) {
        if (!rec || !rec.isOngoing || rec.status !== "active") continue;
        const srcCard = rec.cardId ? room.cardLookup?.get?.(rec.cardId) : null;
        if (
          srcCard &&
          srcCard.zone !== ZONES.BATTLEFIELD &&
          srcCard.zone !== ZONES.TERRITORY &&
          srcCard.zone !== ZONES.ARTIFACT
        ) {
          continue;
        }
        if (srcCard && srcCard.zone === ZONES.ARTIFACT && (srcCard.isFaceDown || srcCard.isFaceUp === false)) {
          continue;
        }
        for (const step of rec.steps || []) {
          if (!step || step.reverted) continue;
          const snap = step.snapshot;
          if (!snap || snap.action !== AST_ACTIONS.SET_IMMUNITY || !snap.isDynamicAura || !snap.protectionDef) {
            continue;
          }
          const prot = snap.protectionDef;
          if (typeof prot.isConditionMet === "function" && !prot.isConditionMet(room)) continue;
          activeAuras.push(prot);
        }
      }
    }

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
        collect(p.land_of_bondage);
        collect(p.hand);
        collect(p.discard);
        collect(p.deck);
        collect(p.reserve);
        collect(p.banish);
        collect(p.land_of_redemption);
      });
    }

    const changedIds = [];
    for (const card of allCards) {
      let nextVal = false;
      if (IN_PLAY_ZONES.has(card.zone)) {
        const directProt = card._protection;
        const hasDirect = Boolean(
          (card.isImmune || directProt) &&
          (!directProt || typeof directProt.isConditionMet !== "function" || directProt.isConditionMet(room))
        );
        const hasAura =
          !hasDirect &&
          activeAuras.some(
            (prot) => typeof prot.matchesTarget === "function" && prot.matchesTarget(room, card)
          );
        const hasCannotBeIgnored =
          !hasDirect &&
          !hasAura &&
          Array.isArray(card._grantedModifiers) &&
          card._grantedModifiers.some(
            (gm) =>
              gm &&
              gm.modifierType === "cannot_be_ignored" &&
              (typeof gm.isConditionMet !== "function" || gm.isConditionMet(room))
          );
        nextVal = hasDirect || hasAura || hasCannotBeIgnored;
      }

      if (Boolean(card.isProtected) !== nextVal) {
        card.isProtected = nextVal;
        if (!nextVal && !card.isImmune && !card._protection) {
          card.protectionReason = "";
        }
        changedIds.push(card.id);
      }
    }

    return changedIds;
  }

  /**
   * Immediately clears `isProtected` on a single card (e.g. when leaving play).
   *
   * @param {object} card Card schema object.
   */
  static clearCard(card) {
    if (card && Object.prototype.hasOwnProperty.call(card, "isProtected") && card.isProtected) {
      card.isProtected = false;
    }
  }
}

module.exports = { ProtectionStatusService };

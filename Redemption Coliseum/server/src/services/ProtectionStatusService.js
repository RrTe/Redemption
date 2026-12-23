// server/src/services/ProtectionStatusService.js
const { ZONES } = require("../../../shared/zones");
const { PHASES } = require("../../../shared/phases");
const { AST_ACTIONS } = require("../../../shared/astConstants");
const { ProtectionService } = require("../../../shared/rules/ProtectionService");

const IN_PLAY_ZONES = new Set([ZONES.BATTLEFIELD, ZONES.TERRITORY, ZONES.ARTIFACT, ZONES.LAND_OF_BONDAGE]);
const BATTLE_ONLY_STATE_FILTERS = new Set([
  "lone",
  "in_battle",
  "attacking",
  "rescuing",
  "blocking",
  "opposed",
  "blocked",
  "unblocked",
]);
const BATTLE_SCOPES = new Set(["battle", "battlefield", ZONES.BATTLEFIELD]);

/**
 * Synchronizes the replicated `card.isProtected` schema flag for all cards in play
 * from direct active `card._protection` state and active dynamic protection auras
 * stored in `AbilityExecutionLedger` (REG Immune & Protect).
 */
class ProtectionStatusService {
  /**
   * Returns true when a protection definition's context requirement (such as
   * battle-only `card_sources` state filters like `"lone"` or battle-scoped durations)
   * is currently satisfied by the live room state.
   *
   * @param {object} room Active GameRoom or room-like wrapper.
   * @param {object} card Protected candidate card.
   * @param {object|null|undefined} prot Protection definition object.
   * @returns {boolean} True when the protection can actively apply right now.
   */
  static _hasActiveProtectionContext(room, card, prot) {
    if (!prot) return true;
    const state = room?.state;
    const battlefield = state?.battlefield ? Array.from(state.battlefield).filter(Boolean) : [];
    const inBattlePhase = !state?.currentPhase || state.currentPhase === PHASES.BATTLE;

    if (typeof prot.isConditionMet === "function" && !prot.isConditionMet(room, card)) {
      return false;
    }

    const duration = String(prot.duration || "").toLowerCase().trim();
    if (duration === "until_end_of_battle" && (!inBattlePhase || battlefield.length === 0)) {
      return false;
    }

    const rawScopes = Array.isArray(prot.scope)
      ? prot.scope
      : (prot.scope ? [prot.scope] : []);
    if (rawScopes.length > 0 && rawScopes.every((s) => BATTLE_SCOPES.has(String(s || "").toLowerCase().trim()))) {
      if (card?.zone !== ZONES.BATTLEFIELD) return false;
    }

    if (Array.isArray(prot.card_sources) && prot.card_sources.length > 0) {
      const exceptionSources = prot.card_sources.filter((cs) => ProtectionService._isExceptionCardSource(cs));
      const blockingSources = prot.card_sources.filter((cs) => !ProtectionService._isExceptionCardSource(cs));

      if (blockingSources.length > 0) {
        const allBlockingRequireBattle = blockingSources.every((cs) => {
          const filters = Array.isArray(cs?.state_filters)
            ? cs.state_filters.map((f) => String(f || "").toLowerCase().trim())
            : [];
          if (filters.length === 0) return false;
          return filters.some((f) => {
            if (!BATTLE_ONLY_STATE_FILTERS.has(f)) return false;
            if (f === "lone") {
              const csScopes = Array.isArray(cs?.scope)
                ? cs.scope.map((s) => String(s || "").toLowerCase().trim())
                : [];
              const nonBattleOnly =
                csScopes.length > 0 &&
                !csScopes.includes("in_play") &&
                !csScopes.includes("battle") &&
                !csScopes.includes("battlefield");
              return !nonBattleOnly;
            }
            return true;
          });
        });

        if (allBlockingRequireBattle) {
          if (!inBattlePhase || battlefield.length === 0) return false;
          const directCtx = { room, _skipEnhancementInheritance: true };
          const hasMatchingBattleSource = battlefield.some((cand) => {
            if (
              exceptionSources.length > 0 &&
              exceptionSources.some((cs) =>
                ProtectionService._matchesExceptionCardSource(cand, cs, card, directCtx)
              )
            ) {
              return false;
            }
            return blockingSources.some((cs) =>
              ProtectionService._matchesSourceDirect(cand, cs, card, directCtx)
            );
          });
          if (!hasMatchingBattleSource) return false;
        }
      }
    }

    return true;
  }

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

    const changedIds = [];
    for (const card of allCards) {
      let nextVal = false;
      if (IN_PLAY_ZONES.has(card.zone)) {
        const directProt = card._protection;
        const hasDirect = Boolean(
          (card.isImmune || directProt) &&
          this._hasActiveProtectionContext(room, card, directProt)
        );
        const hasAura =
          !hasDirect &&
          activeAuras.some(
            (prot) =>
              typeof prot.matchesTarget === "function" &&
              prot.matchesTarget(room, card) &&
              this._hasActiveProtectionContext(room, card, prot)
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

/**
 * @module shared/rules/MovementRules
 * Pure, deterministic zone and card movement validation rules for Redemption Coliseum.
 */

import { ZONES, PILE_ZONES } from "../zones.js";
import { PHASES } from "../phases.js";
import { CARD_TYPES, MAX_HAND_SIZE } from "../card-constants.js";
import { CombatClassifier } from "./CombatClassifier.js";

const BACKWARD_SOURCE_ZONES = new Set([
  ZONES.TERRITORY,
  ZONES.BATTLEFIELD,
  ZONES.ARTIFACT,
  ZONES.LAND_OF_BONDAGE,
  ZONES.SET_ASIDE,
  ZONES.LAND_OF_REDEMPTION,
  ZONES.DISCARD,
  ZONES.BANISH,
]);
const BACKWARD_DEST_ZONES = new Set([ZONES.HAND, ZONES.DECK]);
const PLAY_TO_TERRITORY_PHASES = new Set([PHASES.PREP, PHASES.DISCARD]);

function _hasClassToken(card, token) {
  if (!card) return false;
  const target = String(token || "").toLowerCase();
  const raw = card.Class || card.Classes || "";
  if (Array.isArray(raw)) {
    return raw.some((c) => String(c || "").toLowerCase().includes(target));
  }
  return String(raw).toLowerCase().includes(target);
}

function _isCovenantOrCurse(card) {
  const typeText = String(card?.inGameType || card?.Type || "").toLowerCase();
  return typeText.includes("covenant") || typeText.includes("curse");
}

function _isSiteCard(card) {
  const typeText = String(card?.inGameType || card?.Type || "").toLowerCase();
  return typeText.includes("site");
}

function _isFortressCard(card) {
  const typeText = String(card?.inGameType || card?.Type || "").toLowerCase();
  return typeText.includes("fortress");
}

function _getPlayerFromState(state, playerId) {
  if (!state?.players || !playerId) return null;
  if (typeof state.players.get === "function") return state.players.get(playerId) || null;
  return state.players[playerId] || null;
}

function _findMatchingTerritoryCharacter(enhCard, player) {
  const territory = player?.[ZONES.TERRITORY];
  if (!territory) return null;
  const isGoodEnh = CombatClassifier.isGoodEnhancement(enhCard);
  const isEvilEnh = CombatClassifier.isEvilEnhancement(enhCard);
  return Array.from(territory).find((c) => {
    if (!c) return false;
    const aligns =
      (isGoodEnh && CombatClassifier.isHero(c)) ||
      (isEvilEnh && CombatClassifier.isEvilCharacter(c));
    return aligns && CombatClassifier.canEnhancementMatchCharacter(enhCard, c);
  }) || null;
}

export class MovementRules {
  /**
   * Determines if a card is a Lost Soul.
   * @param {object} card
   * @returns {boolean}
   */
  static isLostSoul(card) {
    if (!card) return false;
    return card.Type === CARD_TYPES.LOST_SOUL || (Boolean(card.Type) && String(card.Type).includes("Lost Soul"));
  }

  /**
   * Enforces valid destinations for Lost Souls.
   * @param {object} ctx
   * @returns {{ valid: boolean, error?: string }}
   */
  static lostSoulMovementRule(ctx) {
    const card = ctx.card;
    if (!card || !MovementRules.isLostSoul(card)) return { valid: true };

    const toZone = ctx.toZone;
    const fromZone = ctx.fromZone;
    const targetPlayerId = ctx.targetPlayerId;
    const cardControllerId = ctx.cardControllerId ?? card.controllerId;

    const canMoveToAnyBondage = toZone === ZONES.LAND_OF_BONDAGE;
    const canMoveToOwnDeck = toZone === ZONES.DECK && targetPlayerId === card.originalOwnerId;
    const canMoveToOwnDiscard = toZone === ZONES.DISCARD && targetPlayerId === card.originalOwnerId;
    // Allow rescuing from another player's Land of Bondage regardless of originalOwnerId
    // (covers own Lost Souls placed into an opponent's LoB, e.g. Hopper).
    const canMoveToOtherRedemption =
      toZone === ZONES.LAND_OF_REDEMPTION &&
      fromZone === ZONES.LAND_OF_BONDAGE &&
      Boolean(targetPlayerId) &&
      Boolean(cardControllerId) &&
      targetPlayerId !== cardControllerId;

    // REG 500: Ability-directed deck removal to a location in play (or explicit banish/set-aside)
    // skips manual Land of Bondage diversion restrictions.
    if (
      ctx.options?.isAbilityAction &&
      [
        ZONES.TERRITORY,
        ZONES.BATTLEFIELD,
        ZONES.ARTIFACT,
        ZONES.BANISH,
        ZONES.SET_ASIDE,
        ZONES.RESERVE,
        ZONES.LAND_OF_REDEMPTION,
      ].includes(toZone)
    ) {
      return { valid: true };
    }

    if (canMoveToAnyBondage || canMoveToOwnDeck || canMoveToOwnDiscard || canMoveToOtherRedemption) {
      return { valid: true };
    }

    return { valid: false, error: "Invalid move for Lost Soul!" };
  }

  /**
   * Blocks cards from being placed into another player's private pile zones.
   * @param {object} ctx
   * @returns {{ valid: boolean, error?: string }}
   */
  static foreignPileRule(ctx) {
    const card = ctx.card;
    if (!card) return { valid: true };
    if (PILE_ZONES.includes(ctx.toZone) && card.originalOwnerId !== ctx.targetPlayerId) {
      return { valid: false, error: "Cannot move cards to opponent's pile!" };
    }
    return { valid: true };
  }

  /**
   * Prevents removing cards from Reserve in Round 1.
   * @param {object} ctx
   * @returns {{ valid: boolean, error?: string }}
   */
  static reserveFirstRoundRule(ctx) {
    if (ctx.fromZone === ZONES.RESERVE && ctx.toZone !== ZONES.RESERVE) {
      const state = ctx.state;
      const isFirstRound =
        state?.round !== undefined && state?.round !== null
          ? state.round <= 1
          : Array.from(state?.players?.values ? state.players.values() : Object.values(state?.players || {})).every(
              (p) => (p.turn !== undefined ? p.turn <= 1 : true)
            );
      if (isFirstRound) {
        return { valid: false, error: "Cannot take cards from Reserve in Round 1!" };
      }
    }
    return { valid: true };
  }

  /**
   * Enforces hand capacity limits.
   * @param {object} ctx
   * @returns {{ valid: boolean, error?: string }}
   */
  static handLimitRule(ctx) {
    if (ctx.toZone === ZONES.HAND) {
      const alreadyInTargetHand =
        ctx.fromZone === ZONES.HAND &&
        ctx.cardControllerId &&
        ctx.targetPlayerId &&
        ctx.cardControllerId === ctx.targetPlayerId;
      if (alreadyInTargetHand) return { valid: true };

      const targetPlayer = ctx.state?.players?.get ? ctx.state.players.get(ctx.targetPlayerId) : ctx.state?.players?.[ctx.targetPlayerId];
      const currentLen = targetPlayer?.[ZONES.HAND]?.length ?? 0;
      if (targetPlayer && currentLen >= MAX_HAND_SIZE) {
        return { valid: false, error: `Hand limit reached (${currentLen}/${MAX_HAND_SIZE})!` };
      }
    }
    return { valid: true };
  }

  /**
   * Standard-Mode manual Land of Bondage & Territory ownership guard:
   * - No manual move to opponent's Land of Bondage or Territory.
   * - Own Land of Bondage accepts only Lost Souls or Sites manually.
   * Effect-driven moves (`options.isAbilityAction`) and Arena Mode are exempt.
   *
   * @param {object} ctx
   * @returns {{ valid: boolean, error?: string }}
   */
  static manualBoardOwnershipRule(ctx) {
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    if (isArena || ctx.options?.isAbilityAction || ctx.options?.isUndo) return { valid: true };
    const card = ctx.effectiveCard || ctx.card;
    const actingPlayerId = ctx.options?.actingPlayerId || ctx.cardControllerId || "";
    const targetPlayerId = ctx.targetPlayerId || "";

    if (
      (ctx.toZone === ZONES.LAND_OF_BONDAGE || ctx.toZone === ZONES.TERRITORY) &&
      actingPlayerId &&
      targetPlayerId &&
      targetPlayerId !== actingPlayerId
    ) {
      return {
        valid: false,
        error: ctx.toZone === ZONES.LAND_OF_BONDAGE
          ? "Cannot manually move cards to opponent's Land of Bondage!"
          : "Cannot manually move cards to opponent's Territory!",
      };
    }

    if (ctx.toZone === ZONES.LAND_OF_BONDAGE && card) {
      if (!this.isLostSoul(card) && !_isSiteCard(card)) {
        return { valid: false, error: "Only Lost Souls or Sites can be placed in Land of Bondage!" };
      }
    }
    return { valid: true };
  }

  /**
   * Standard-Mode manual transition guard (REG p. 88–90):
   * Cards may only be moved by a regular game action or an active card effect.
   * Effect-driven moves (`options.isAbilityAction`), Undo, and Arena Mode are exempt.
   *
   * @param {object} ctx
   * @returns {{ valid: boolean, error?: string }}
   */
  static manualAllowedTransitionRule(ctx) {
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    if (isArena || ctx.options?.isAbilityAction || ctx.options?.isUndo) return { valid: true };
    if (ctx.fromZone === ctx.toZone) return { valid: true };

    const card = ctx.effectiveCard || ctx.card;
    const state = ctx.state;
    const actingPlayerId = ctx.options?.actingPlayerId || ctx.cardControllerId || ctx.targetPlayerId || "";
    const isOwnTurn = !state?.activePlayer || !actingPlayerId || state.activePlayer === actingPlayerId;

    if (ctx.fromZone === ZONES.HAND) {
      if (
        ctx.toZone === ZONES.TERRITORY ||
        ctx.toZone === ZONES.ARTIFACT ||
        ctx.toZone === ZONES.BATTLEFIELD ||
        ctx.toZone === ZONES.LAND_OF_BONDAGE
      ) {
        return { valid: true };
      }
      if (ctx.toZone === ZONES.DISCARD) {
        if (this.isLostSoul(card)) return { valid: true };
        if (state?.currentPhase && (!isOwnTurn || state.currentPhase !== PHASES.DISCARD)) {
          return {
            valid: false,
            error: "Cards can only be discarded manually during your Discard Phase!",
          };
        }
        return { valid: true };
      }
      return {
        valid: false,
        error: "Cards can only be moved by a valid game action or active card effect!",
      };
    }

    if (ctx.fromZone === ZONES.TERRITORY && ctx.toZone === ZONES.BATTLEFIELD) {
      return { valid: true };
    }

    if (ctx.fromZone === ZONES.DECK && ctx.toZone === ZONES.HAND) {
      if (state?.currentPhase) {
        const isDrawPhase = state.currentPhase === PHASES.DRAW;
        const roundOk = state.round === undefined || state.round === null || state.round >= 2;
        if (!isOwnTurn || !isDrawPhase || !roundOk) {
          return {
            valid: false,
            error: "Cards can only be drawn during your Draw Phase starting Turn 2!",
          };
        }
      }
      return { valid: true };
    }

    return {
      valid: false,
      error: "Cards can only be moved by a valid game action or active card effect!",
    };
  }

  /**
   * Prevents manual backward moves from in-play/discard/banish back into hand or deck
   * in Standard Mode (effects and Undo remain allowed).
   *
   * @param {object} ctx
   * @returns {{ valid: boolean, error?: string }}
   */
  static noBackwardMoveRule(ctx) {
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    if (isArena || ctx.options?.isAbilityAction || ctx.options?.isUndo) return { valid: true };
    if (BACKWARD_SOURCE_ZONES.has(ctx.fromZone) && BACKWARD_DEST_ZONES.has(ctx.toZone)) {
      return { valid: false, error: "Cannot manually return cards to hand or deck!" };
    }
    return { valid: true };
  }

  /**
   * Enforces Standard-Mode phase restrictions for manual plays from hand to Territory/Artifact
   * and Territory-Class Enhancement prerequisites (matching own character + 1 per turn).
   *
   * @param {object} ctx
   * @returns {{ valid: boolean, error?: string }}
   */
  static manualPhaseAndTerritoryEnhRule(ctx) {
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    if (isArena || ctx.options?.isAbilityAction || ctx.options?.isUndo) return { valid: true };
    if (ctx.fromZone !== ZONES.HAND) return { valid: true };

    const card = ctx.effectiveCard || ctx.card;
    if (!card || CombatClassifier.isDominant(card)) return { valid: true };

    const state = ctx.state;
    const actingPlayerId = ctx.options?.actingPlayerId || ctx.cardControllerId || ctx.targetPlayerId || "";
    const isCharacter = CombatClassifier.isHero(card) || CombatClassifier.isEvilCharacter(card);
    const isFortress = _isFortressCard(card);
    const isSite = _isSiteCard(card);
    const isCovenantOrCurse = _isCovenantOrCurse(card);
    const isArtifact =
      String(card.inGameType || card.Type || "").toLowerCase().includes("artifact") ||
      isCovenantOrCurse;
    const isEnh =
      CombatClassifier.isGoodEnhancement(card) || CombatClassifier.isEvilEnhancement(card);
    const isTerritoryClass = _hasClassToken(card, "territory");
    const isWeaponClass = _hasClassToken(card, "weapon");

    if (ctx.toZone === ZONES.TERRITORY && isCovenantOrCurse) {
      return {
        valid: false,
        error: "Covenants and Curses can only be played as Artifacts outside of battle!",
      };
    }

    const needsPrepOrDiscard =
      (ctx.toZone === ZONES.TERRITORY && (isCharacter || isFortress || isSite || (isEnh && isTerritoryClass))) ||
      (ctx.toZone === ZONES.ARTIFACT && isArtifact);

    if (needsPrepOrDiscard && state?.currentPhase) {
      const isOwnTurn = !state.activePlayer || !actingPlayerId || state.activePlayer === actingPlayerId;
      if (!isOwnTurn || !PLAY_TO_TERRITORY_PHASES.has(state.currentPhase)) {
        return {
          valid: false,
          error: "Only allowed during your Preparation or Discard Phase!",
        };
      }
    }

    if (ctx.toZone === ZONES.TERRITORY && isEnh && isTerritoryClass && !isWeaponClass) {
      const actingPlayer = _getPlayerFromState(state, actingPlayerId);
      if (actingPlayer && !_findMatchingTerritoryCharacter(card, actingPlayer)) {
        return {
          valid: false,
          error: "Territory-Class Enhancement requires a matching character in Territory!",
        };
      }
      const usedCount = state?._turnPlayedTerritoryEnhancements?.[actingPlayerId] || 0;
      if (usedCount >= 1) {
        return {
          valid: false,
          error: "Only one Territory-Class Enhancement can be played per turn!",
        };
      }
    }

    return { valid: true };
  }

  /**
   * Validates non-combat movement rules.
   * @param {object} ctx
   * @returns {{ valid: boolean, error?: string }}
   */
  static validate(ctx) {
    const ownershipRes = this.manualBoardOwnershipRule(ctx);
    if (!ownershipRes.valid) return ownershipRes;

    const backwardRes = this.noBackwardMoveRule(ctx);
    if (!backwardRes.valid) return backwardRes;

    const transitionRes = this.manualAllowedTransitionRule(ctx);
    if (!transitionRes.valid) return transitionRes;

    const phaseEnhRes = this.manualPhaseAndTerritoryEnhRule(ctx);
    if (!phaseEnhRes.valid) return phaseEnhRes;

    if (this.isLostSoul(ctx.card)) {
      return this.lostSoulMovementRule(ctx);
    }
    const foreignRes = this.foreignPileRule(ctx);
    if (!foreignRes.valid) return foreignRes;

    const reserveRes = this.reserveFirstRoundRule(ctx);
    if (!reserveRes.valid) return reserveRes;

    const handRes = this.handLimitRule(ctx);
    if (!handRes.valid) return handRes;

    return { valid: true };
  }
}

export const LostSoulMovementRule = MovementRules.lostSoulMovementRule.bind(MovementRules);
export const ForeignPileRule = MovementRules.foreignPileRule.bind(MovementRules);
export const ReserveFirstRoundRule = MovementRules.reserveFirstRoundRule.bind(MovementRules);
export const HandLimitRule = MovementRules.handLimitRule.bind(MovementRules);

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    MovementRules,
    LostSoulMovementRule,
    ForeignPileRule,
    ReserveFirstRoundRule,
    HandLimitRule,
  };
}

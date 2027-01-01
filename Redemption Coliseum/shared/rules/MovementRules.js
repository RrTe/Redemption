/**
 * @module shared/rules/MovementRules
 * Pure, deterministic zone and card movement validation rules for Redemption Coliseum.
 */

import { ZONES, PILE_ZONES } from "../zones.js";
import { PHASES } from "../phases.js";
import { CARD_TYPES, MAX_HAND_SIZE } from "../card-constants.js";
import { resolveActiveSideIndex } from "../sideResolution.js";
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
const LOCKED_DRAW_UPKEEP_PHASES = new Set([PHASES.DRAW, PHASES.UPKEEP]);

/**
 * Centralized error/toast strings for Standard-Mode play legality rules.
 * Reused by server MovementRules, CombatRules, PlayLegalityHelper, and client UI_STRINGS.
 */
export const PLAY_RULE_ERRORS = Object.freeze({
  DRAW_UPKEEP_RESTRICTED: "Cards cannot be played from hand during the Draw or Upkeep Phase (only Dominants and Lost Souls)!",
  PREP_DISCARD_ONLY: "Only allowed during your Preparation or Discard Phase!",
  ONLY_IN_BATTLE: "Only allowed during Battle!",
  ENHANCEMENT_BATTLE_ONLY: "Enhancements can only be played in Battle (except Territory-Class or Weapon-Class Enhancements)!",
  BATTLE_PERMANENT_BLOCKED: "Artifacts, Fortresses, and Sites cannot be played from hand during the Battle Phase!",
  ARTIFACT_ONLY_IN_ARTIFACT_PILE: "Artifacts can only be played in your Artifact pile!",
  ONLY_ARTIFACTS_IN_ARTIFACT_PILE: "Only Artifacts, Covenants, or Curses can be placed in your Artifact pile!",
  SITE_TERRITORY_ONLY: "Sites can only be played from hand into your Territory!",
  COVENANT_CURSE_OUTSIDE_BATTLE: "Covenants and Curses can only be played as Artifacts outside of battle!",
  TERRITORY_ENH_REQUIRES_MATCH: "Territory-Class Enhancement requires a matching character in Territory!",
  TERRITORY_ENH_LIMIT: "Only one Territory-Class Enhancement can be played per turn!",
  WEAPON_ENH_REQUIRES_WARRIOR: "Weapon-Class Enhancement requires a matching Warrior in Territory!",
  ILLEGAL_ATTACH: "Only Weapon Enhancements (on a matching Warrior) or cards with a matching 'Place on' ability may be attached!",
  WAITING_OPPONENT_SI: "Waiting for opponent's Special Initiative!",
  MANUAL_DRAW_ARENA_ONLY: "Manual drawing is only available in Arena Mode.",
  AWAITING_FIRST_PLAYER: "Choose the starting player before playing cards!",
});

function _getRawClassField(card) {
  if (!card) return "";
  if (card.Class || card.Classes) return card.Class || card.Classes;
  if (Array.isArray(card.sides) && card.sides.length > 0) {
    const activeSide = card.sides[resolveActiveSideIndex(card, card.sides)];
    if (activeSide && (activeSide.Class || activeSide.Classes)) {
      return activeSide.Class || activeSide.Classes;
    }
  }
  return "";
}

function _hasClassToken(card, token) {
  if (!card) return false;
  const target = String(token || "").toLowerCase();
  const raw = _getRawClassField(card);
  if (Array.isArray(raw)) {
    return raw.some((c) => String(c || "").toLowerCase().includes(target));
  }
  return String(raw).toLowerCase().includes(target);
}

function _getEffectiveTypeText(card) {
  if (!card) return "";
  return String(card.inGameType || card.Type || "").toLowerCase();
}

function _isCovenantOrCurse(card) {
  const typeText = _getEffectiveTypeText(card);
  return typeText.includes("covenant") || typeText.includes("curse");
}

function _isSiteCard(card) {
  return _getEffectiveTypeText(card).includes("site");
}

function _isFortressCard(card) {
  return _getEffectiveTypeText(card).includes("fortress");
}

function _isPureArtifactCard(card) {
  return _getEffectiveTypeText(card).includes("artifact") && !_isCovenantOrCurse(card);
}

function _isArtifactPileEligible(card) {
  return _isPureArtifactCard(card) || _isCovenantOrCurse(card);
}

function _getPlayerFromState(state, playerId) {
  if (!state?.players || !playerId) return null;
  if (typeof state.players.get === "function") return state.players.get(playerId) || null;
  return state.players[playerId] || null;
}

function _findMatchingTerritoryCharacter(enhCard, player, options = {}) {
  const territory = player?.[ZONES.TERRITORY];
  if (!territory) return null;
  const requireWarrior = Boolean(options.requireWarrior);
  const isGoodEnh = CombatClassifier.isGoodEnhancement(enhCard);
  const isEvilEnh = CombatClassifier.isEvilEnhancement(enhCard);
  return Array.from(territory).find((c) => {
    if (!c) return false;
    const aligns =
      (isGoodEnh && CombatClassifier.isHero(c)) ||
      (isEvilEnh && CombatClassifier.isEvilCharacter(c));
    if (!aligns) return false;
    if (requireWarrior && !_hasClassToken(c, "warrior")) return false;
    return CombatClassifier.canEnhancementMatchCharacter(enhCard, c);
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

  static isCovenantOrCurse(card) { return _isCovenantOrCurse(card); }
  static isSiteCard(card) { return _isSiteCard(card); }
  static isFortressCard(card) { return _isFortressCard(card); }
  static isPureArtifactCard(card) { return _isPureArtifactCard(card); }
  static isArtifactPileEligible(card) { return _isArtifactPileEligible(card); }
  static isTerritoryClass(card) { return _hasClassToken(card, "territory"); }
  static isWeaponClass(card) { return _hasClassToken(card, "weapon"); }
  static isWarriorClass(card) { return _hasClassToken(card, "warrior"); }
  static findMatchingTerritoryCharacter(enhCard, player, options = {}) {
    return _findMatchingTerritoryCharacter(enhCard, player, options);
  }

  /**
   * Checks whether a card carries an explicit "Place on ..." ability clause in its text.
   *
   * @param {object} card Card instance or template.
   * @returns {boolean} True when the card text specifies placing onto another card.
   */
  static hasExplicitPlaceOnText(card) {
    const text = String(card?.SpecialAbility || "");
    if (!text) return false;
    return /\bplace\s+(?:this\s+card\s+|it\s+|(?:a|an|this)\s+[^.;:]*?\s+)?on\b/i.test(text);
  }

  /**
   * Validates whether `card` may legally be attached/placed onto `targetCard` in play.
   * Per Redemption rules, attaching is ONLY legal when:
   *  1. `card` is a Weapon-Class Enhancement and `targetCard` is a matching-alignment/brigade Warrior character, OR
   *  2. `card` explicitly has a `place on` ability matching `targetCard`.
   *
   * @param {object} card Card being attached.
   * @param {object} targetCard Host card in play.
   * @param {{ matchesPlaceOnEffect?: (card: object, targetCard: object) => boolean }} [options={}]
   * @returns {{ valid: boolean, error?: string }}
   */
  static canAttachCardToTarget(card, targetCard, options = {}) {
    if (!card || !targetCard || (card.id && targetCard.id && card.id === targetCard.id)) {
      return { valid: false, error: PLAY_RULE_ERRORS.ILLEGAL_ATTACH };
    }

    // 1. Weapon Enhancement -> matching Warrior character
    const isGoodEnh = CombatClassifier.isGoodEnhancement(card);
    const isEvilEnh = CombatClassifier.isEvilEnhancement(card);
    if (_hasClassToken(card, "weapon") && (isGoodEnh || isEvilEnh)) {
      const targetIsMatchingChar =
        (isGoodEnh && CombatClassifier.isHero(targetCard)) ||
        (isEvilEnh && CombatClassifier.isEvilCharacter(targetCard));
      if (
        targetIsMatchingChar &&
        _hasClassToken(targetCard, "warrior") &&
        CombatClassifier.canEnhancementMatchCharacter(card, targetCard)
      ) {
        return { valid: true };
      }
    }

    // 2. Explicit "Place on ..." effect matching the target
    if (typeof options.matchesPlaceOnEffect === "function") {
      if (options.matchesPlaceOnEffect(card, targetCard)) {
        return { valid: true };
      }
      return { valid: false, error: PLAY_RULE_ERRORS.ILLEGAL_ATTACH };
    }

    if (this.hasExplicitPlaceOnText(card)) {
      return { valid: true };
    }

    return { valid: false, error: PLAY_RULE_ERRORS.ILLEGAL_ATTACH };
  }

  /**
   * Redirects manual hand-to-own-territory drops for Artifact-pile-eligible cards
   * (Artifacts, Covenants, Curses) to `ZONES.ARTIFACT` because no separate visual
   * Artifact dropzone exists on the board.
   *
   * @param {object} card
   * @param {string} fromZone
   * @param {string} toZone
   * @param {object} [options={}]
   * @returns {string}
   */
  static resolveArtifactDropZone(card, fromZone, toZone, options = {}) {
    if (
      fromZone !== ZONES.HAND ||
      toZone !== ZONES.TERRITORY ||
      options?.isUndo ||
      options?.isAbilityAction ||
      !card ||
      !_isArtifactPileEligible(card)
    ) {
      return toZone;
    }
    const actingPlayerId = options?.actingPlayerId || "";
    const targetPlayerId = options?.targetPlayerId || "";
    if (actingPlayerId && targetPlayerId && actingPlayerId !== targetPlayerId) {
      return toZone;
    }
    return ZONES.ARTIFACT;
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
    if (!ctx.fromZone || ctx.fromZone === ctx.toZone) return { valid: true };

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
   * Enforces the centralized Standard-Mode phase and card-type matrix for manual plays
   * from hand (REG v11.1.0 & 5th Edition Rulebook):
   * - Draw & Upkeep: only Dominants and Lost Souls (to own Land of Bondage) allowed.
   * - Preparation & Discard (own turn): Characters/Fortresses/Sites/TC Enh -> Territory,
   *   Artifacts/Covenants/Curses -> Artifact (face-down), Weapon-Class Enh -> Territory (matching Warrior).
   *   Normal Enhancements are locked outside Battle.
   * - Battle: Artifacts/Fortresses/Sites are locked from hand; Characters, Enhancements
   *   (incl. Covenants/Curses, Territory-Class, Weapon-Class) go to Battlefield (subject to CombatRules).
   * - Dominants: playable anytime in either turn (not into Artifact/LoB; Chronicle/SI checked in CombatRules).
   *
   * @param {object} ctx
   * @returns {{ valid: boolean, error?: string }}
   */
  static manualPhaseAndTerritoryEnhRule(ctx) {
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    if (isArena || ctx.options?.isAbilityAction || ctx.options?.isUndo) return { valid: true };
    if (ctx.fromZone !== ZONES.HAND) return { valid: true };
    if (ctx.toZone === ZONES.DISCARD || ctx.toZone === ZONES.HAND) return { valid: true };

    const card = ctx.effectiveCard || ctx.card;
    if (!card) return { valid: true };

    // Lost Souls are validated by lostSoulMovementRule (own LoB allowed in all 5 phases)
    if (this.isLostSoul(card)) return { valid: true };

    // Dominants may be played in any phase on either player's turn (Chronicle & SI enforced in CombatRules)
    if (CombatClassifier.isDominant(card)) {
      if (ctx.toZone === ZONES.ARTIFACT) {
        return { valid: false, error: PLAY_RULE_ERRORS.ONLY_ARTIFACTS_IN_ARTIFACT_PILE };
      }
      return { valid: true };
    }

    const state = ctx.state;
    const phase = String(state?.currentPhase || "").toLowerCase().trim();
    const actingPlayerId = ctx.options?.actingPlayerId || ctx.cardControllerId || ctx.targetPlayerId || "";
    const isOwnTurn = !state?.activePlayer || !actingPlayerId || state.activePlayer === actingPlayerId;

    // 1. Draw & Upkeep Phase: strictly lock all non-Dominant, non-Lost-Soul hand plays
    if (phase && LOCKED_DRAW_UPKEEP_PHASES.has(phase)) {
      return { valid: false, error: PLAY_RULE_ERRORS.DRAW_UPKEEP_RESTRICTED };
    }

    const isCharacter = CombatClassifier.isHero(card) || CombatClassifier.isEvilCharacter(card);
    const isFortress = _isFortressCard(card);
    const isSite = _isSiteCard(card);
    const isCovenantOrCurse = _isCovenantOrCurse(card);
    const isPureArtifact = _isPureArtifactCard(card);
    const isArtifactPileEligible = _isArtifactPileEligible(card);
    const isEnh =
      CombatClassifier.isGoodEnhancement(card) || CombatClassifier.isEvilEnhancement(card);
    const isTerritoryClass = _hasClassToken(card, "territory");
    const isWeaponClass = _hasClassToken(card, "weapon");
    const isBoardPermanent = isPureArtifact || isFortress || isSite;

    // 2. Artifact pile destination: only Artifacts/Covenants/Curses during own Prep/Discard
    if (ctx.toZone === ZONES.ARTIFACT) {
      if (!isArtifactPileEligible) {
        return { valid: false, error: PLAY_RULE_ERRORS.ONLY_ARTIFACTS_IN_ARTIFACT_PILE };
      }
      if (phase === PHASES.BATTLE && isPureArtifact) {
        return { valid: false, error: PLAY_RULE_ERRORS.BATTLE_PERMANENT_BLOCKED };
      }
      if (phase && (!isOwnTurn || !PLAY_TO_TERRITORY_PHASES.has(phase))) {
        return { valid: false, error: PLAY_RULE_ERRORS.PREP_DISCARD_ONLY };
      }
      return { valid: true };
    }

    // 3. Land of Bondage destination: Sites cannot be played manually from hand into LoB
    if (ctx.toZone === ZONES.LAND_OF_BONDAGE) {
      if (isSite) {
        return { valid: false, error: PLAY_RULE_ERRORS.SITE_TERRITORY_ONLY };
      }
      return { valid: true };
    }

    // 4. Territory destination
    if (ctx.toZone === ZONES.TERRITORY) {
      if (isCovenantOrCurse) {
        if (phase && (!isOwnTurn || !PLAY_TO_TERRITORY_PHASES.has(phase))) {
          return { valid: false, error: PLAY_RULE_ERRORS.PREP_DISCARD_ONLY };
        }
        return { valid: true };
      }
      if (isPureArtifact) {
        if (phase === PHASES.BATTLE) {
          return { valid: false, error: PLAY_RULE_ERRORS.BATTLE_PERMANENT_BLOCKED };
        }
        if (phase && (!isOwnTurn || !PLAY_TO_TERRITORY_PHASES.has(phase))) {
          return { valid: false, error: PLAY_RULE_ERRORS.PREP_DISCARD_ONLY };
        }
        return { valid: true };
      }
      if (isFortress || isSite) {
        if (phase === PHASES.BATTLE) {
          return { valid: false, error: PLAY_RULE_ERRORS.BATTLE_PERMANENT_BLOCKED };
        }
        if (phase && (!isOwnTurn || !PLAY_TO_TERRITORY_PHASES.has(phase))) {
          return { valid: false, error: PLAY_RULE_ERRORS.PREP_DISCARD_ONLY };
        }
        return { valid: true };
      }
      if (isCharacter) {
        if (phase && (!isOwnTurn || !PLAY_TO_TERRITORY_PHASES.has(phase))) {
          return { valid: false, error: PLAY_RULE_ERRORS.PREP_DISCARD_ONLY };
        }
        return { valid: true };
      }
      if (isEnh) {
        // Normal Enhancements (without Territory-Class or Weapon-Class) are strictly Battle-only
        if (!isTerritoryClass && !isWeaponClass) {
          return { valid: false, error: PLAY_RULE_ERRORS.ENHANCEMENT_BATTLE_ONLY };
        }
        if (phase && (!isOwnTurn || !PLAY_TO_TERRITORY_PHASES.has(phase))) {
          return { valid: false, error: PLAY_RULE_ERRORS.PREP_DISCARD_ONLY };
        }
        const actingPlayer = _getPlayerFromState(state, actingPlayerId);
        // Pure Weapon-Class Enhancement: equip onto matching Warrior in Territory (no activation on entry)
        if (isWeaponClass && !isTerritoryClass) {
          if (actingPlayer && !_findMatchingTerritoryCharacter(card, actingPlayer, { requireWarrior: true })) {
            return { valid: false, error: PLAY_RULE_ERRORS.WEAPON_ENH_REQUIRES_WARRIOR };
          }
          return { valid: true };
        }
        // Dual Weapon+Territory Enhancement: allowed on matching Warrior (no TC limit) or matching char within TC limit
        if (isWeaponClass && isTerritoryClass) {
          if (actingPlayer && _findMatchingTerritoryCharacter(card, actingPlayer, { requireWarrior: true })) {
            return { valid: true };
          }
        }
        // Territory-Class Enhancement: requires matching character in own Territory and 1/turn limit
        if (actingPlayer && !_findMatchingTerritoryCharacter(card, actingPlayer)) {
          return { valid: false, error: PLAY_RULE_ERRORS.TERRITORY_ENH_REQUIRES_MATCH };
        }
        const usedCount = state?._turnPlayedTerritoryEnhancements?.[actingPlayerId] || 0;
        if (usedCount >= 1) {
          return { valid: false, error: PLAY_RULE_ERRORS.TERRITORY_ENH_LIMIT };
        }
        return { valid: true };
      }
      if (phase && (!isOwnTurn || !PLAY_TO_TERRITORY_PHASES.has(phase))) {
        return { valid: false, error: PLAY_RULE_ERRORS.PREP_DISCARD_ONLY };
      }
      return { valid: true };
    }

    // 5. Battlefield destination: permanents are locked from hand in Battle
    if (ctx.toZone === ZONES.BATTLEFIELD && isBoardPermanent) {
      return {
        valid: false,
        error: phase === PHASES.BATTLE ? PLAY_RULE_ERRORS.BATTLE_PERMANENT_BLOCKED : PLAY_RULE_ERRORS.PREP_DISCARD_ONLY,
      };
    }

    return { valid: true };
  }

  /**
   * Validates non-combat movement rules.
   * @param {object} ctx
   * @returns {{ valid: boolean, error?: string }}
   */
  static validate(ctx) {
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    if (
      !isArena &&
      !ctx.options?.isAbilityAction &&
      !ctx.options?.isUndo &&
      Boolean(ctx.state?.awaitingFirstPlayerChoice)
    ) {
      return { valid: false, error: PLAY_RULE_ERRORS.AWAITING_FIRST_PLAYER };
    }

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
    PLAY_RULE_ERRORS,
    LostSoulMovementRule,
    ForeignPileRule,
    ReserveFirstRoundRule,
    HandLimitRule,
  };
}

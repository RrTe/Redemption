/**
 * @module shared/rules/CombatRules
 * Pure, deterministic combat and battlefield rules engine for Redemption Coliseum.
 */

import { ZONES } from "../zones.js";
import { PHASES } from "../phases.js";
import { BATTLE_ENTRY_EFFECTS } from "../battleConstants.js";
import { CombatClassifier } from "./CombatClassifier.js";
import { BattleEntryTracker } from "./BattleEntryTracker.js";
import { MovementRules, PLAY_RULE_ERRORS } from "./MovementRules.js";

const VALID_BATTLE_ENTRY_EFFECTS = new Set(Object.values(BATTLE_ENTRY_EFFECTS));
const MANUAL_CHARACTER_ENTRY_ZONES = new Set([ZONES.HAND, ZONES.TERRITORY, ZONES.BATTLEFIELD]);

/**
 * Retrieves counter value safely from card schema or plain object.
 * @param {object} card
 * @param {string} key
 * @returns {number}
 */
function _getCounter(card, key) {
  if (!card || !card.counters) return 0;
  if (typeof card.counters.get === "function") return card.counters.get(key) || 0;
  return card.counters[key] || 0;
}

/**
 * Checks whether a Site currently holds an attached card (e.g. a Lost Soul).
 * Pure helper safe for browser bundle without importing server modules.
 * @param {object} card
 * @param {object} state
 * @returns {boolean}
 */
function _isSiteOccupied(card, state) {
  if (!card) return false;
  if (card.isOccupied) return true;
  if (Array.isArray(card.ORDIR) && card.ORDIR.some((o) => String(o || "").trim().toLowerCase() === "occupied")) {
    return true;
  }
  if (!card.id || !state) return false;
  const hasAttached = (list) => {
    if (!list) return false;
    for (const c of list) {
      if (c && c.attachedTo === card.id) return true;
    }
    return false;
  };
  if (hasAttached(state.battlefield)) return true;
  const players = state.players;
  if (players) {
    const iter = typeof players.values === "function" ? players.values() : Object.values(players);
    for (const p of iter) {
      if (hasAttached(p?.[ZONES.TERRITORY]) || hasAttached(p?.[ZONES.LAND_OF_BONDAGE])) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns true if the attacking player may move an unoccupied Site from their Territory
 * into the Field of Battle (REG v11.1.0 Sites: "The attacking player may add an unoccupied
 * Site to battle from their territory any time they control a Hero in battle.").
 * @param {object} ctx
 * @returns {boolean}
 */
function _canAttackerEnterUnoccupiedSite(ctx) {
  const card = ctx.effectiveCard || ctx.card;
  if (!card || ctx.fromZone !== ZONES.TERRITORY || ctx.toZone !== ZONES.BATTLEFIELD) return false;
  if (!MovementRules.isSiteCard(card)) return false;
  const isAttacker = ctx.targetPlayerId === ctx.state?.activePlayer;
  if (!isAttacker) return false;
  const hasHeroInBattle = (ctx.state?.battlefield || []).some(
    (c) => c && c.controllerId === ctx.state?.activePlayer && CombatClassifier.isHero(c)
  );
  if (!hasHeroInBattle) return false;
  return !_isSiteOccupied(card, ctx.state);
}

export class CombatRules {
  static isDominant(card) { return CombatClassifier.isDominant(card); }
  static isGoodEnhancement(card) { return CombatClassifier.isGoodEnhancement(card); }
  static isEvilEnhancement(card) { return CombatClassifier.isEvilEnhancement(card); }
  static isHero(card) { return CombatClassifier.isHero(card); }
  static isEvilCharacter(card) { return CombatClassifier.isEvilCharacter(card); }
  static getBrigades(card) { return CombatClassifier.getBrigades(card); }
  static canEnhancementMatchCharacter(enh, char) { return CombatClassifier.canEnhancementMatchCharacter(enh, char); }

  static specialInitiativeRule(ctx) {
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    const siPlayerId = ctx.state?.battle?.specialInitiativePlayerId || "";
    if (siPlayerId && !isArena) {
      if (ctx.options?.isAbilityAction) return { valid: true };
      const actingPlayerId = ctx.cardControllerId || ctx.targetPlayerId || "";
      if (actingPlayerId && actingPlayerId !== siPlayerId) {
        return { valid: false, error: "Waiting for opponent's Special Initiative!" };
      }
      const card = ctx.effectiveCard || ctx.card;
      const isEnhancement = CombatClassifier.isGoodEnhancement(card) || CombatClassifier.isEvilEnhancement(card);
      const isDom = CombatClassifier.isDominant(card);
      if (isDom || !isEnhancement || ctx.toZone !== ZONES.BATTLEFIELD) {
        return { valid: false, error: "Only Enhancements in Special Initiative!" };
      }
    }
    return { valid: true };
  }

  static chronicleLockRule(ctx) {
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    const card = ctx.effectiveCard || ctx.card;
    // Lost Souls placed into Land of Bondage are diverted by rule, not ability plays.
    const isLostSoulToLob =
      ctx.toZone === ZONES.LAND_OF_BONDAGE && MovementRules.isLostSoul(card);
    const isPlayingCard =
      !isLostSoulToLob &&
      (ctx.toZone === ZONES.BATTLEFIELD || (ctx.fromZone === ZONES.HAND && ctx.toZone !== ZONES.DISCARD));
    const isSpecialInitiativeActive = Boolean(
      ctx.state?.battle?.specialInitiativePlayerId && ctx.state.battle.specialInitiativePlayerId === ctx.targetPlayerId
    );
    if (isPlayingCard && !isArena && !ctx.options?.isAbilityAction && !isSpecialInitiativeActive) {
      const chronicleItems = ctx.state?.effectChronicle?.items || [];
      const isResolving = Boolean(ctx.state?.effectChronicle?.isResolving);
      if (chronicleItems.length > 0 || isResolving) {
        return { valid: false, error: "Abilities must resolve first!" };
      }
    }
    return { valid: true };
  }

  static phaseLockRule(ctx) {
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    if (ctx.toZone === ZONES.BATTLEFIELD && !isArena) {
      const phase = String(ctx.state?.currentPhase || "").toLowerCase().trim();
      if (phase !== PHASES.BATTLE) {
        const card = ctx.effectiveCard || ctx.card;
        if (
          ctx.fromZone === ZONES.HAND &&
          (phase === PHASES.DRAW || phase === PHASES.UPKEEP) &&
          !ctx.options?.isAbilityAction &&
          !CombatClassifier.isDominant(card) &&
          !MovementRules.isLostSoul(card)
        ) {
          return { valid: false, error: PLAY_RULE_ERRORS.DRAW_UPKEEP_RESTRICTED };
        }
        return { valid: false, error: PLAY_RULE_ERRORS.ONLY_IN_BATTLE };
      }
    }
    return { valid: true };
  }

  static conditionGuardRule(ctx) {
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    if (ctx.toZone === ZONES.BATTLEFIELD && !isArena) {
      const card = ctx.card;
      if (!card) return { valid: true };
      if (Boolean(card.isParalyzed || _getCounter(card, "paralyze") > 0)) {
        return { valid: false, error: "Paralyzed cards cannot enter the Field of Battle!" };
      }
      if (Boolean(card.isSetAside || _getCounter(card, "setaside") > 0)) {
        return { valid: false, error: "Cards in Set Aside cannot enter the Field of Battle!" };
      }
    }
    return { valid: true };
  }

  static alignmentRoleRule(ctx) {
    if (ctx.options?.isAttachedFollow) return { valid: true };
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    if (ctx.toZone === ZONES.BATTLEFIELD && !isArena) {
      const card = ctx.effectiveCard || ctx.card;
      const isHero = CombatClassifier.isHero(card);
      const isEvilChar = CombatClassifier.isEvilCharacter(card);
      const isGoodEnh = CombatClassifier.isGoodEnhancement(card);
      const isEvilEnh = CombatClassifier.isEvilEnhancement(card);
      const isAttacker = ctx.targetPlayerId === ctx.state?.activePlayer;

      const isBoardPermanent =
        MovementRules.isPureArtifactCard(card) ||
        MovementRules.isFortressCard(card) ||
        MovementRules.isSiteCard(card);

      if (isAttacker) {
        if (!isHero && !isGoodEnh) {
          if (_canAttackerEnterUnoccupiedSite(ctx)) {
            return { valid: true };
          }
          if (isBoardPermanent && ctx.fromZone === ZONES.HAND && !ctx.options?.isAbilityAction) {
            return { valid: false, error: PLAY_RULE_ERRORS.BATTLE_PERMANENT_BLOCKED };
          }
          if (MovementRules.isSiteCard(card) && ctx.fromZone === ZONES.TERRITORY && !ctx.options?.isAbilityAction) {
            const hasHero = (ctx.state?.battlefield || []).some(
              (c) => c && c.controllerId === ctx.state?.activePlayer && CombatClassifier.isHero(c)
            );
            if (!hasHero) {
              return { valid: false, error: "You must control a Hero in battle to add a Site!" };
            }
            if (_isSiteOccupied(card, ctx.state)) {
              return { valid: false, error: "Only an unoccupied Site can enter battle from Territory!" };
            }
          }
          if (isEvilEnh || isEvilChar) return { valid: false, error: "Evil cards cannot attack!" };
          return { valid: false, error: "Invalid card for battle!" };
        }
      } else {
        if (!isEvilChar && !isEvilEnh) {
          if (isBoardPermanent && ctx.fromZone === ZONES.HAND && !ctx.options?.isAbilityAction) {
            return { valid: false, error: PLAY_RULE_ERRORS.BATTLE_PERMANENT_BLOCKED };
          }
          if (isGoodEnh || isHero) return { valid: false, error: "Good cards cannot block!" };
          return { valid: false, error: "Invalid card for battle!" };
        }
      }
    }
    return { valid: true };
  }

  static blockerGateRule(ctx) {
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    if (
      ctx.toZone === ZONES.BATTLEFIELD &&
      !isArena &&
      ctx.fromZone !== ZONES.BATTLEFIELD &&
      !ctx.options?.isMovingBetweenBattles
    ) {
      const isAttacker = ctx.targetPlayerId === ctx.state?.activePlayer;
      const card = ctx.effectiveCard || ctx.card;
      const isHero = CombatClassifier.isHero(card);
      const isEvilChar = CombatClassifier.isEvilCharacter(card);
      const isChar = isHero || isEvilChar;

      const isAddToBattle = ctx.options?.battleEntryEffect === BATTLE_ENTRY_EFFECTS.ADD_TO_BATTLE;
      const battleInProgress = Boolean(
        ctx.state?.battle?.rescueAttemptOccurred ||
        ctx.state?.battle?.blockOccurred ||
        (ctx.state?.battlefield || []).length > 0 ||
        (ctx.state?.effectChronicle?.items || []).length > 0 ||
        ctx.state?.effectChronicle?.isResolving
      );
      const allowEmptySideAddToBattle =
        isAddToBattle && ctx.state?.currentPhase === PHASES.BATTLE && battleInProgress;

      if (!isAttacker && isEvilChar && !allowEmptySideAddToBattle) {
        const heroesInBattle = (ctx.state?.battlefield || []).filter(
          (c) => c.controllerId === ctx.state?.activePlayer && CombatClassifier.isHero(c)
        );
        if (heroesInBattle.length === 0) {
          return { valid: false, error: "No Hero in battle to block!" };
        }
      }

      if (isChar) {
        const allCharsInBattle = (ctx.state?.battlefield || []).filter(
          (c) => CombatClassifier.isHero(c) || CombatClassifier.isEvilCharacter(c)
        );
        const entryControllerId = ctx.targetPlayerId || ctx.cardControllerId || card?.controllerId;
        if (
          !allowEmptySideAddToBattle &&
          allCharsInBattle.length === 0 &&
          ctx.state?.activePlayer &&
          entryControllerId !== ctx.state.activePlayer
        ) {
          return {
            valid: false,
            error: "Only a character controlled by the active player can enter an empty Field of Battle!",
          };
        }

        const isEffectMove = Boolean(
          ctx.options?.isAbilityAction || ctx.options?.isBanded || ctx.options?.battleEntryEffect
        );
        if (!isEffectMove && ctx.fromZone && !MANUAL_CHARACTER_ENTRY_ZONES.has(ctx.fromZone)) {
          return {
            valid: false,
            error: "Characters can only enter battle manually from hand or territory!",
          };
        }
      }
    }
    return { valid: true };
  }

  static brigadeMatchRule(ctx) {
    if (ctx.options?.isAttachedFollow) return { valid: true };
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    if (ctx.toZone === ZONES.BATTLEFIELD && !isArena) {
      const isAttacker = ctx.targetPlayerId === ctx.state?.activePlayer;
      const card = ctx.effectiveCard || ctx.card;
      if (isAttacker && CombatClassifier.isGoodEnhancement(card) && ctx.fromZone !== ZONES.BATTLEFIELD) {
        const heroes = (ctx.state?.battlefield || []).filter((c) => c.controllerId === ctx.state?.activePlayer && CombatClassifier.isHero(c));
        if (heroes.length === 0) return { valid: false, error: "No Hero in battle!" };
        if (!heroes.some((h) => CombatClassifier.canEnhancementMatchCharacter(card, h))) {
          return { valid: false, error: "Brigade mismatch!" };
        }
      }
      if (!isAttacker && CombatClassifier.isEvilEnhancement(card) && ctx.fromZone !== ZONES.BATTLEFIELD) {
        const ecs = (ctx.state?.battlefield || []).filter((c) => c.controllerId !== ctx.state?.activePlayer && CombatClassifier.isEvilCharacter(c));
        if (ecs.length === 0) return { valid: false, error: "No Evil Character in battle!" };
        if (!ecs.some((ec) => CombatClassifier.canEnhancementMatchCharacter(card, ec))) {
          return { valid: false, error: "Brigade mismatch!" };
        }
      }
    }
    return { valid: true };
  }

  static initiativeRule(ctx) {
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    if (ctx.toZone === ZONES.BATTLEFIELD && !isArena) {
      const card = ctx.effectiveCard || ctx.card;
      if (CombatClassifier.isDominant(card) || ctx.fromZone === ZONES.BATTLEFIELD) return { valid: true };

      const isAttacker = ctx.targetPlayerId === ctx.state?.activePlayer;
      const isSpecialInit = Boolean(ctx.state?.battle?.specialInitiativePlayerId === ctx.targetPlayerId);
      const hasValidBattleEntryEffect = Boolean(
        ctx.options?.battleEntryEffect && VALID_BATTLE_ENTRY_EFFECTS.has(ctx.options.battleEntryEffect)
      );
      const hasActiveEffect = Boolean(
        ctx.options?.isAbilityAction ||
        ctx.options?.isBanded ||
        hasValidBattleEntryEffect ||
        (ctx.state?.effectChronicle?.isResolving && ctx.state.effectChronicle.priorityPlayerId === ctx.targetPlayerId)
      );
      const hasRegInit = ctx.state?.battle?.initiativePlayerId === ctx.targetPlayerId;

      if (isAttacker) {
        if (_canAttackerEnterUnoccupiedSite(ctx)) return { valid: true };
        const heroes = (ctx.state?.battlefield || []).filter((c) => c.controllerId === ctx.state?.activePlayer && CombatClassifier.isHero(c));
        const rescueAttemptOccurred = Boolean(ctx.state?.battle?.rescueAttemptOccurred);
        const isInitialHero = CombatClassifier.isHero(card) && heroes.length === 0 && !rescueAttemptOccurred;
        if (!isInitialHero && !hasRegInit && !isSpecialInit && !hasActiveEffect) {
          return { valid: false, error: "You do not have initiative!" };
        }
      } else {
        const ecs = (ctx.state?.battlefield || []).filter((c) => c.controllerId !== ctx.state?.activePlayer && CombatClassifier.isEvilCharacter(c));
        const blockOccurred = Boolean(ctx.state?.battle?.blockOccurred);
        const canRepresent = BattleEntryTracker.canDefenderRepresentAfterNegatedChooseOpponent(
          ctx.state,
          ctx.targetPlayerId
        );
        const isInitialBlocker = CombatClassifier.isEvilCharacter(card) && ecs.length === 0 && (!blockOccurred || canRepresent);
        if (!isInitialBlocker && !hasRegInit && !isSpecialInit && !hasActiveEffect) {
          return { valid: false, error: "You do not have initiative!" };
        }
      }
    }
    return { valid: true };
  }

  static bandingRule(ctx) {
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    if (
      ctx.toZone === ZONES.BATTLEFIELD &&
      !isArena &&
      ctx.fromZone !== ZONES.BATTLEFIELD &&
      !ctx.options?.isMovingBetweenBattles
    ) {
      const card = ctx.effectiveCard || ctx.card;
      const isChar = CombatClassifier.isHero(card) || CombatClassifier.isEvilCharacter(card);

      if (isChar) {
        const isAttacker = ctx.targetPlayerId === ctx.state?.activePlayer;
        const currentBattleChars = (ctx.state?.battlefield || []).filter((c) =>
          isAttacker
            ? c.controllerId === ctx.state?.activePlayer && CombatClassifier.isHero(c)
            : c.controllerId !== ctx.state?.activePlayer && CombatClassifier.isEvilCharacter(c)
        );
        if (
          !isAttacker &&
          currentBattleChars.length === 0 &&
          BattleEntryTracker.canDefenderRepresentAfterNegatedChooseOpponent(ctx.state, ctx.targetPlayerId)
        ) {
          return { valid: true };
        }

        const alreadyEnteredThisBattle = isAttacker
          ? Boolean(ctx.state?.battle?.rescueAttemptOccurred)
          : Boolean(ctx.state?.battle?.blockOccurred);

        if (currentBattleChars.length > 0 || alreadyEnteredThisBattle) {
          const hasExplicitEntryEffect = Boolean(ctx.options?.battleEntryEffect);
          const isValidBattleEntryEffect = hasExplicitEntryEffect
            ? VALID_BATTLE_ENTRY_EFFECTS.has(ctx.options.battleEntryEffect)
            : false;
          const isBandedMove = hasExplicitEntryEffect
            ? isValidBattleEntryEffect
            : Boolean(ctx.options?.isBanded || ctx.options?.isAbilityAction);
          if (!isBandedMove) {
            return { valid: false, error: "Additional characters in battle must be banded!" };
          }
        }
      }
    }
    return { valid: true };
  }

  static uniqueBattleEntryRule(ctx) {
    const isArena = Boolean(ctx.isArena ?? (ctx.state?.isArenaMode ?? ctx.state?.isSandboxMode));
    if (
      ctx.toZone === ZONES.BATTLEFIELD &&
      !isArena &&
      ctx.fromZone !== ZONES.BATTLEFIELD &&
      !ctx.options?.isMovingBetweenBattles
    ) {
      const card = ctx.effectiveCard || ctx.card;
      if (CombatClassifier.isHero(card) || CombatClassifier.isEvilCharacter(card)) {
        return BattleEntryTracker.canUniqueCharacterEnterBattle(ctx.state, card, {
          fromZone: ctx.fromZone,
          isMovingBetweenBattles: ctx.options?.isMovingBetweenBattles,
        });
      }
    }
    return { valid: true };
  }

  static validate(ctx) {
    const rules = [
      this.specialInitiativeRule,
      this.chronicleLockRule,
      this.phaseLockRule,
      this.conditionGuardRule,
      this.alignmentRoleRule,
      this.blockerGateRule,
      this.brigadeMatchRule,
      this.initiativeRule,
      this.bandingRule,
      this.uniqueBattleEntryRule,
    ];
    for (const rule of rules) {
      const res = rule.call(this, ctx);
      if (!res.valid) return res;
    }
    return { valid: true };
  }
}

export const BandingRule = CombatRules.bandingRule.bind(CombatRules);
export const UniqueBattleEntryRule = CombatRules.uniqueBattleEntryRule.bind(CombatRules);

export const PhaseLockRule = CombatRules.phaseLockRule.bind(CombatRules);
export const SpecialInitiativeRule = CombatRules.specialInitiativeRule.bind(CombatRules);
export const ChronicleLockRule = CombatRules.chronicleLockRule.bind(CombatRules);
export const ConditionGuardRule = CombatRules.conditionGuardRule.bind(CombatRules);
export const AlignmentRoleRule = CombatRules.alignmentRoleRule.bind(CombatRules);
export const BlockerGateRule = CombatRules.blockerGateRule.bind(CombatRules);
export const BrigadeMatchRule = CombatRules.brigadeMatchRule.bind(CombatRules);
export const InitiativeRule = CombatRules.initiativeRule.bind(CombatRules);

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    CombatRules,
    BandingRule,
    UniqueBattleEntryRule,
    PhaseLockRule,
    SpecialInitiativeRule,
    ChronicleLockRule,
    ConditionGuardRule,
    AlignmentRoleRule,
    BlockerGateRule,
    BrigadeMatchRule,
    InitiativeRule,
  };
}

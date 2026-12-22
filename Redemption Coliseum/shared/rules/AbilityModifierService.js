/**
 * @module shared/rules/AbilityModifierService
 * Evaluates Redemption REG v11.1.0 ability-protection modifiers
 * (`cannot_be_interrupted`, `cannot_be_negated`, Dominant inherent CBN),
 * self-negate guards, and targetable-vs-affectable separation.
 */
const { AST_ACTIONS } = require("../astConstants");
const { matchesTargetType } = require("../cardHierarchy");
const { ProtectionService } = require("./ProtectionService");

const ABILITY_MODIFIER_TYPES = Object.freeze({
  CANNOT_BE_INTERRUPTED: "cannot_be_interrupted",
  CANNOT_BE_NEGATED: "cannot_be_negated",
  CANNOT_BE_PREVENTED: "cannot_be_prevented",
  CANNOT_BE_IGNORED: "cannot_be_ignored",
});

const MODIFIER_BLOCK_REASONS = Object.freeze({
  NONE: "",
  SELF_NEGATE: "SELF_NEGATE",
  DOMINANT_CBN: "DOMINANT_CBN",
  CANNOT_BE_NEGATED: "CANNOT_BE_NEGATED",
  CANNOT_BE_INTERRUPTED: "CANNOT_BE_INTERRUPTED",
  CANNOT_BE_PREVENTED: "CANNOT_BE_PREVENTED",
  CANNOT_BE_IGNORED: "CANNOT_BE_IGNORED",
  CARD_OR_ABILITY_PROTECTED: "CARD_OR_ABILITY_PROTECTED",
});

const PROTECTION_FLAG_BY_MODIFIER = Object.freeze({
  [ABILITY_MODIFIER_TYPES.CANNOT_BE_NEGATED]: "is_negatable",
  [ABILITY_MODIFIER_TYPES.CANNOT_BE_INTERRUPTED]: "is_interruptible",
  [ABILITY_MODIFIER_TYPES.CANNOT_BE_PREVENTED]: "is_preventable",
  [ABILITY_MODIFIER_TYPES.CANNOT_BE_IGNORED]: "is_ignorable",
});

const CARD_WIDE_APPLIES_TO = new Set(["", "this_side", "this_card", "all_abilities"]);
const ABILITY_OR_CARD_APPLIES_TO = new Set(["", "this_ability", "this_side", "this_card", "all_abilities"]);

/**
 * Pure rule evaluator for Interrupt/Negate modifier immunity and targeting semantics.
 */
class AbilityModifierService {
  /**
   * Determines whether a card is a Dominant (inherently Cannot be Negated per REG
   * Modifier Listing -> Cannot be Negated -> Special Conditions).
   *
   * @param {object|null} card Card instance or template-like object.
   * @returns {boolean} True if card is a Dominant.
   */
  static isDominant(card) {
    if (!card) return false;
    if (card.IsDominant === true || card.isDominant === true) return true;
    const activeType = card.inGameType || card.Type || "";
    if (/dominant/i.test(String(activeType))) return true;
    return matchesTargetType(card, "dominant", activeType);
  }

  /**
   * Checks whether a target ability/card carries a specific protection modifier
   * (`cannot_be_interrupted`, `cannot_be_negated`, or `cannot_be_prevented`).
   * Supports ability-level flags, side/card modifiers, preceding-ability scoping
   * (REG Clarifications), and an optional server-side conditional resolver.
   *
   * @param {object|null} targetCard Target card instance.
   * @param {object|null} targetAbility Target AST ability object.
   * @param {string} modifierType Modifier key from ABILITY_MODIFIER_TYPES.
   * @param {object} [options={}] Evaluation options (`sideModifiers`, `allTargetAbilities`, `sideProtectedResolver`, `context`).
   * @returns {boolean} True when the modifier applies to `targetAbility`.
   */
  static hasModifier(targetCard, targetAbility, modifierType, options = {}) {
    if (!modifierType) return false;

    const flagKey = PROTECTION_FLAG_BY_MODIFIER[modifierType];
    if (flagKey && targetAbility && targetAbility[flagKey] === false) {
      return true;
    }

    const matchesAbilityMod = (mod) => {
      if (!mod || mod.modifier_type !== modifierType) return false;
      const applies = String(mod.applies_to || "").toLowerCase().trim();
      return ABILITY_OR_CARD_APPLIES_TO.has(applies);
    };

    const matchesCardWideMod = (mod) => {
      if (!mod || mod.modifier_type !== modifierType) return false;
      const applies = String(mod.applies_to || "").toLowerCase().trim();
      return CARD_WIDE_APPLIES_TO.has(applies);
    };

    if (Array.isArray(targetAbility?.modifiers) && targetAbility.modifiers.some(matchesAbilityMod)) {
      return true;
    }

    if (Array.isArray(options.sideModifiers) && options.sideModifiers.some(matchesCardWideMod)) {
      return true;
    }

    if (Array.isArray(targetCard?.modifiers) && targetCard.modifiers.some(matchesCardWideMod)) {
      return true;
    }

    // Dynamic modifiers granted at runtime by GainHandler (REG gain/grant modifiers)
    if (Array.isArray(targetCard?._grantedModifiers) && targetCard._grantedModifiers.length > 0) {
      const hasGranted = targetCard._grantedModifiers.some((gm) => {
        if (!gm || gm.modifierType !== modifierType) return false;
        if (typeof gm.isConditionMet === "function" && !gm.isConditionMet(options.context?.room)) {
          return false;
        }
        const applies = String(gm.appliesTo || "").toLowerCase().trim();
        return ABILITY_OR_CARD_APPLIES_TO.has(applies) || applies === "target_cards";
      });
      if (hasGranted) return true;
    }

    // REG Clarifications (Cannot be Interrupted / Cannot be Negated):
    // An unspecified modifier sentence modifies all abilities appearing before it on the card.
    if (Array.isArray(options.allTargetAbilities) && options.allTargetAbilities.length > 1 && targetAbility) {
      const targetIdx = options.allTargetAbilities.findIndex(
        (ab) => ab === targetAbility || (ab?.ability_id && ab.ability_id === targetAbility.ability_id)
      );
      if (targetIdx >= 0) {
        for (let i = targetIdx + 1; i < options.allTargetAbilities.length; i++) {
          const laterAb = options.allTargetAbilities[i];
          if (Array.isArray(laterAb?.modifiers) && laterAb.modifiers.some(matchesCardWideMod)) {
            return true;
          }
        }
      }
    }

    if (typeof options.sideProtectedResolver === "function" && targetCard) {
      if (options.sideProtectedResolver(targetCard, modifierType, { ...options.context, card: targetCard, ability: targetAbility })) {
        return true;
      }
    }

    return false;
  }

  /**
   * Checks whether a negate action attempts to negate itself (REG Negate -> Special Conditions).
   *
   * @param {object} params Source and target descriptors.
   * @returns {boolean} True if this is an illegal self-negate.
   */
  static isSelfNegate({ sourceCard, sourceAbility, targetCard, targetAbility, actionType } = {}) {
    if (actionType !== AST_ACTIONS.NEGATE) return false;
    if (!sourceCard?.id || !targetCard?.id || sourceCard.id !== targetCard.id) return false;
    if (!sourceAbility?.ability_id || !targetAbility?.ability_id) return true;
    return sourceAbility.ability_id === targetAbility.ability_id;
  }

  /**
   * Evaluates whether an interrupt or negate effect may target the card and/or its ability.
   * Per REG v11.1.0, CBI/CBN abilities remain targetable even though they cannot be affected,
   * and card targeting is evaluated separately from ability targeting.
   *
   * @param {object} params Targeting descriptors.
   * @returns {{ canTargetCard: boolean, canTargetAbility: boolean, canTarget: boolean, reason: string }}
   */
  static canTargetAbility({
    sourceCard,
    sourceAbility = null,
    targetCard,
    targetAbility = null,
    actionType = AST_ACTIONS.NEGATE,
    hasAbility = true,
    context = {},
  } = {}) {
    if (!targetCard) {
      return { canTargetCard: false, canTargetAbility: false, canTarget: false, reason: "" };
    }

    if (this.isSelfNegate({ sourceCard, sourceAbility, targetCard, targetAbility, actionType })) {
      return {
        canTargetCard: false,
        canTargetAbility: false,
        canTarget: false,
        reason: MODIFIER_BLOCK_REASONS.SELF_NEGATE,
      };
    }

    const explProt = ProtectionService.explainProtection(targetCard, sourceCard, actionType, context);
    const isGenerallyProtected = explProt.protected;
    const prot = targetCard._protection || null;

    // REG v11.1.0 Immune and Protect -> Clarifications (L1839-1840) & Interrupt/Negate -> How to Play (L1954-1956, L2023-2024):
    // Immune/protect effects only protect the card, not the ability on the card, unless the protection
    // explicitly covers all abilities or explicitly names the incoming actionType (interrupt/negate).
    const explicitlyProtectsAbility = Boolean(
      explProt.explicitlyProtectsAbility ||
      (prot && (
        prot.all_abilities === true ||
        (Array.isArray(prot.actions) && (
          prot.actions.includes(actionType) ||
          (actionType === AST_ACTIONS.INTERRUPT && prot.actions.includes(AST_ACTIONS.NEGATE))
        ))
      ))
    );
    const isCardOnlyProtection = Boolean(isGenerallyProtected && !explicitlyProtectsAbility);

    const canTargetCard = !isGenerallyProtected;
    const canTargetAbility = Boolean(hasAbility) && (!isGenerallyProtected || isCardOnlyProtection);

    return {
      canTargetCard,
      canTargetAbility,
      canTarget: canTargetCard || canTargetAbility,
      reason: canTargetCard || canTargetAbility ? MODIFIER_BLOCK_REASONS.NONE : MODIFIER_BLOCK_REASONS.CARD_OR_ABILITY_PROTECTED,
    };
  }

  /**
   * Evaluates whether an interrupt or negate effect can actually affect a targeted ability.
   * Enforces:
   * - Self-negate prohibition (REG Negate -> Special Conditions)
   * - Dominant inherent CBN (REG Cannot be Negated -> Special Conditions)
   * - CBN immunity to interrupt, prevent, and negate regardless of timing
   * - CBI immunity to interrupt and negate activated AFTER the target card was played
   * - Card/ability protection via ProtectionService
   *
   * @param {object} params Evaluation parameters.
   * @returns {{ affected: boolean, targetable: boolean, reason: string }}
   */
  static canAffectAbility({
    sourceCard,
    sourceAbility = null,
    targetCard,
    targetAbility = null,
    actionType = AST_ACTIONS.NEGATE,
    sourcePlayedAtSeq = null,
    targetPlayedAtSeq = null,
    sideModifiers = [],
    allTargetAbilities = [],
    sideProtectedResolver = null,
    context = {},
  } = {}) {
    if (!targetCard) {
      return { affected: false, targetable: false, reason: "" };
    }

    if (this.isSelfNegate({ sourceCard, sourceAbility, targetCard, targetAbility, actionType })) {
      return {
        affected: false,
        targetable: false,
        reason: MODIFIER_BLOCK_REASONS.SELF_NEGATE,
      };
    }

    // 1. Dominant inherent Cannot be Negated (blocks interrupt, prevent, and negate)
    if (this.isDominant(targetCard)) {
      return {
        affected: false,
        targetable: true,
        reason: MODIFIER_BLOCK_REASONS.DOMINANT_CBN,
      };
    }

    const modOpts = { sideModifiers, allTargetAbilities, sideProtectedResolver, context };

    // 2. Explicit Cannot be Negated (blocks interrupt, prevent, and negate regardless of timing)
    if (this.hasModifier(targetCard, targetAbility, ABILITY_MODIFIER_TYPES.CANNOT_BE_NEGATED, modOpts)) {
      return {
        affected: false,
        targetable: true,
        reason: MODIFIER_BLOCK_REASONS.CANNOT_BE_NEGATED,
      };
    }

    // 3. Explicit Cannot be Interrupted (blocks interrupt & negate activated AFTER the card was played)
    const isInterruptOrNegate =
      actionType === AST_ACTIONS.INTERRUPT || actionType === AST_ACTIONS.NEGATE;
    if (
      isInterruptOrNegate &&
      this.hasModifier(targetCard, targetAbility, ABILITY_MODIFIER_TYPES.CANNOT_BE_INTERRUPTED, modOpts)
    ) {
      const hasTiming =
        typeof sourcePlayedAtSeq === "number" &&
        typeof targetPlayedAtSeq === "number" &&
        Number.isFinite(sourcePlayedAtSeq) &&
        Number.isFinite(targetPlayedAtSeq);
      const activatedBeforeTarget = hasTiming && sourcePlayedAtSeq < targetPlayedAtSeq;
      if (!activatedBeforeTarget) {
        return {
          affected: false,
          targetable: true,
          reason: MODIFIER_BLOCK_REASONS.CANNOT_BE_INTERRUPTED,
        };
      }
    }

    // 4. Explicit Cannot be Prevented (blocks prevent & negate activated BEFORE the card was played, REG L714-716)
    const isPreventOrNegate =
      actionType === AST_ACTIONS.NEGATE || actionType === AST_ACTIONS.PREVENT;
    if (
      isPreventOrNegate &&
      this.hasModifier(targetCard, targetAbility, ABILITY_MODIFIER_TYPES.CANNOT_BE_PREVENTED, modOpts)
    ) {
      if (actionType === AST_ACTIONS.PREVENT) {
        return {
          affected: false,
          targetable: true,
          reason: MODIFIER_BLOCK_REASONS.CANNOT_BE_PREVENTED,
        };
      }
      const hasTiming =
        typeof sourcePlayedAtSeq === "number" &&
        typeof targetPlayedAtSeq === "number" &&
        Number.isFinite(sourcePlayedAtSeq) &&
        Number.isFinite(targetPlayedAtSeq);
      const activatedBeforeTarget = hasTiming && sourcePlayedAtSeq < targetPlayedAtSeq;
      if (activatedBeforeTarget) {
        return {
          affected: false,
          targetable: true,
          reason: MODIFIER_BLOCK_REASONS.CANNOT_BE_PREVENTED,
        };
      }
    }

    // 4. Card / ability protection via ProtectionService (respecting card-only vs ability separation)
    const targetCheck = this.canTargetAbility({
      sourceCard,
      sourceAbility,
      targetCard,
      targetAbility,
      actionType,
      hasAbility: true,
      context,
    });
    if (!targetCheck.canTargetAbility) {
      return {
        affected: false,
        targetable: targetCheck.canTarget,
        reason: MODIFIER_BLOCK_REASONS.CARD_OR_ABILITY_PROTECTED,
      };
    }

    return {
      affected: true,
      targetable: true,
      reason: MODIFIER_BLOCK_REASONS.NONE,
    };
  }
}

module.exports = {
  AbilityModifierService,
  ABILITY_MODIFIER_TYPES,
  MODIFIER_BLOCK_REASONS,
};

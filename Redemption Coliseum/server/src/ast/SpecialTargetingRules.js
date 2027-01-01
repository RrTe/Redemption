// server/src/ast/SpecialTargetingRules.js
const { ZONES } = require("../../../shared/zones");
const { AST_ACTIONS, AST_EFFECT_TYPES, AST_SELECTION_MODES, AST_SCOPES } = require("../../../shared/astConstants");
const { matchesTargetType, matchesEnhancementAlignmentViaHierarchy } = require("../../../shared/cardHierarchy");
const { SideAttributeEvaluator } = require("../../../shared/rules/SideAttributeEvaluator");
const { BattleCharacterClassifier } = require("../services/BattleCharacterClassifier");

const PLAYING_SURFACE_ZONES = new Set([
  ZONES.TERRITORY,
  ZONES.BATTLEFIELD,
  ZONES.LAND_OF_BONDAGE,
  ZONES.SET_ASIDE,
  ZONES.ARTIFACT,
]);

/**
 * REG v11.1.0 lines 451 & 476-480: actions whose default target scope is
 * "in play or a set-aside area" ("All Other Effects*" + ability-targeting effects).
 */
const IN_PLAY_OR_SET_ASIDE_ACTIONS = new Set([
  AST_ACTIONS.BANISH,
  AST_ACTIONS.BOUNCE,
  AST_ACTIONS.CAPTURE,
  AST_ACTIONS.DISCARD,
  AST_ACTIONS.EXCHANGE,
  AST_ACTIONS.IMMUNE,
  AST_ACTIONS.PROTECT,
  AST_ACTIONS.SET_IMMUNITY,
  AST_ACTIONS.MODIFY_STATS,
  AST_ACTIONS.PLACE,
  AST_ACTIONS.RELEASE,
  AST_ACTIONS.HEAL,
  AST_ACTIONS.DISEASE,
  AST_ACTIONS.PARALYZE,
  AST_ACTIONS.FIRST_STRIKE,
  AST_ACTIONS.RESERVE,
  AST_ACTIONS.SHUFFLE,
  AST_ACTIONS.TAKE,
  AST_ACTIONS.TOPDECK,
  AST_ACTIONS.UNDERDECK,
  AST_ACTIONS.NEGATE,
  AST_ACTIONS.INTERRUPT,
]);

/**
 * Evaluates REG v11.1.0 special targeting rules:
 * - Set-aside status resolution
 * - Instant-effect targeting guards for Lost Souls, Captured Characters, and Face-Down Cards (lines 505-513)
 * - Self-targeting "this card" vs. "this [card type]" validation (lines 423-427)
 */
class SpecialTargetingRules {
  /**
   * Returns true if a card is logically set aside (via zone, flag, or active `setaside` counter).
   *
   * @param {object} card Card instance.
   * @returns {boolean} True when card is currently set aside.
   */
  static isCardSetAside(card) {
    if (!card) return false;
    if (card.zone === ZONES.SET_ASIDE) return true;
    const rawCounter =
      typeof card.counters?.get === "function"
        ? card.counters.get("setaside")
        : card.counters?.setaside;
    return Boolean(card.isSetAside || Number(rawCounter || 0) > 0);
  }

  /**
   * Resolves the canonical active type string for a card instance.
   *
   * @param {object} card Card instance.
   * @returns {string} Active card type string.
   */
  static resolveActiveType(card) {
    if (!card) return "";
    const onSurface = PLAYING_SURFACE_ZONES.has(card.zone) || card.zone === ZONES.LAND_OF_REDEMPTION;
    let activeType = onSurface && card.inGameType ? card.inGameType : (card.Type || "");

    if (!activeType && card.templateId) {
      try {
        const { CardRepository } = require("../../../shared/CardRepository");
        activeType = CardRepository.getById(card.templateId)?.Type || "";
      } catch (_e) {
        // Ignore repository lookup failure in isolated unit tests
      }
    }

    if (!activeType) {
      if (BattleCharacterClassifier.isHero(card)) activeType = "Hero";
      else if (BattleCharacterClassifier.isEvilCharacter(card)) activeType = "Evil Character";
      else if (
        card.IsEnhancement ||
        BattleCharacterClassifier.isGoodEnhancement(card) ||
        BattleCharacterClassifier.isEvilEnhancement(card)
      ) {
        activeType = "Enhancement";
      } else if (card.IsArtifact) activeType = "Artifact";
      else if (card.isLostSoul || (card.Name && card.Name.startsWith("Lost Soul"))) {
        activeType = "Lost Soul";
      }
    }
    return activeType;
  }

  /**
   * Returns true if a card is natively a Lost Soul (printed Lost Soul card).
   *
   * @param {object} card Card instance.
   * @returns {boolean} True if printed Lost Soul.
   */
  static isPrintedLostSoul(card) {
    if (!card) return false;
    const activeType = this.resolveActiveType(card);
    return Boolean(
      card.isLostSoul ||
      matchesTargetType(card, "lost_soul", activeType) ||
      /lost\s*soul/i.test(String(activeType))
    );
  }

  /**
   * Returns true if a card is a captured character (in Land of Bondage or flagged `isCaptured`, not a printed Lost Soul).
   *
   * @param {object} card Card instance.
   * @returns {boolean} True if captured character.
   */
  static isCapturedCharacter(card) {
    if (!card || this.isPrintedLostSoul(card)) return false;
    return Boolean(card.isCaptured || card.zone === ZONES.LAND_OF_BONDAGE);
  }

  /**
   * Returns true if a captured character is human (and thus also counts as a Lost Soul per REG 508-509 / 3504).
   *
   * @param {object} card Card instance.
   * @param {object} [targetDef={}] AST target definition.
   * @returns {boolean} True if captured human character.
   */
  static isCapturedHumanLostSoul(card, targetDef = {}) {
    if (!this.isCapturedCharacter(card)) return false;
    return SideAttributeEvaluator.resolveIsHuman(card, { targetDef }) !== false;
  }

  /**
   * Returns true if a card on the playing surface is currently face down (or inactive in Artifact pile).
   *
   * @param {object} card Card instance.
   * @returns {boolean} True if face down on the playing surface.
   */
  static isFaceDownBoardCard(card) {
    if (!card || !PLAYING_SURFACE_ZONES.has(card.zone)) return false;
    if (card.isFaceDown) return true;
    return card.zone === ZONES.ARTIFACT && card.isFaceUp !== true && card.isActivated !== true;
  }

  /**
   * Returns true if targetDef explicitly targets Lost Souls (by type, title, or any_of branch).
   *
   * @param {object} [targetDef={}] AST target definition.
   * @returns {boolean} True if Lost Souls are explicitly targeted.
   */
  static explicitlyTargetsLostSouls(targetDef = {}) {
    const rawType = String(targetDef.target_type || "").toLowerCase().replace(/[\s_-]+/g, "_").trim();
    if (rawType === "lost_soul" || rawType === "lost_souls") return true;
    if (
      Array.isArray(targetDef.card_titles) &&
      targetDef.card_titles.some((t) => /lost\s*soul/i.test(String(t || "")))
    ) {
      return true;
    }
    if (Array.isArray(targetDef.any_of)) {
      return targetDef.any_of.some((branch) => this.explicitlyTargetsLostSouls(branch));
    }
    return false;
  }

  /**
   * Returns true if targetDef (or action) explicitly targets captured characters.
   *
   * @param {object} [targetDef={}] AST target definition.
   * @param {string} [action=""] AST action verb.
   * @returns {boolean} True if captured characters are explicitly targeted.
   */
  static explicitlyTargetsCaptured(targetDef = {}, action = "") {
    if (action === AST_ACTIONS.RELEASE || action === "rescue") return true;
    const sf = Array.isArray(targetDef.state_filters)
      ? targetDef.state_filters.map((s) => String(s || "").toLowerCase().trim())
      : [];
    if (sf.includes("captured")) return true;
    if (
      Array.isArray(targetDef.identifiers) &&
      targetDef.identifiers.some((id) => /\bcaptured\b/i.test(String(id || "")))
    ) {
      return true;
    }
    const scopes = Array.isArray(targetDef.scope)
      ? targetDef.scope.map((s) => String(s || "").toLowerCase().trim())
      : (typeof targetDef.scope === "string" ? [targetDef.scope.toLowerCase().trim()] : []);
    const rawType = String(targetDef.target_type || "").toLowerCase().replace(/[\s_-]+/g, "_").trim();
    if (
      scopes.includes(AST_SCOPES.LAND_OF_BONDAGE) &&
      ["character", "hero", "evil_character", "good_character"].includes(rawType)
    ) {
      return true;
    }
    if (Array.isArray(targetDef.any_of)) {
      return targetDef.any_of.some((branch) => this.explicitlyTargetsCaptured(branch, action));
    }
    return false;
  }

  /**
   * Returns true if targetDef explicitly targets face-down cards or inactive Artifacts.
   *
   * @param {object} [targetDef={}] AST target definition.
   * @returns {boolean} True if face-down / inactive Artifacts are explicitly targeted.
   */
  static explicitlyTargetsFaceDownOrInactive(targetDef = {}) {
    const sf = Array.isArray(targetDef.state_filters)
      ? targetDef.state_filters.map((s) => String(s || "").toLowerCase().trim())
      : [];
    if (sf.includes("face_down") || sf.includes("inactive")) return true;
    if (
      Array.isArray(targetDef.identifiers) &&
      targetDef.identifiers.some((id) => /\b(face[\s-]?down|inactive)\b/i.test(String(id || "")))
    ) {
      return true;
    }
    const scopes = Array.isArray(targetDef.scope)
      ? targetDef.scope.map((s) => String(s || "").toLowerCase().trim())
      : (typeof targetDef.scope === "string" ? [targetDef.scope.toLowerCase().trim()] : []);
    if (scopes.includes(AST_SCOPES.ARTIFACT_PILE) || scopes.includes("artifact")) {
      return true;
    }
    if (Array.isArray(targetDef.any_of)) {
      return targetDef.any_of.some((branch) => this.explicitlyTargetsFaceDownOrInactive(branch));
    }
    return false;
  }

  /**
   * Implements REG v11.1.0 lines 512-513: special-scenario cards remain valid targets
   * when an ability targets ALL cards in a location or ALL cards of their card type.
   *
   * @param {object} [targetDef={}] AST target definition.
   * @param {object} card Candidate card instance.
   * @returns {boolean} True if all-cards-in-location or all-cards-of-type exception applies.
   */
  static isAllCardsInLocationOrOfType(targetDef = {}, card) {
    const isAllMode =
      targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_ALL ||
      targetDef.count?.fixed_value === "all";
    if (!isAllMode) return false;

    const rawType = String(targetDef.target_type || "").toLowerCase().trim();
    if (!rawType || rawType === "card" || rawType === "cards") {
      return true;
    }

    const activeType = this.resolveActiveType(card);
    return matchesTargetType(card, rawType, activeType);
  }

  /**
   * Enforces REG v11.1.0 lines 505-513 instant-effect targeting restrictions for
   * Lost Souls, Captured Characters, and Face-Down Cards.
   *
   * @param {object} card Candidate card instance.
   * @param {object} [targetDef={}] AST target definition.
   * @param {object} [context={}] Filter context (`actionType`, `skipSpecialTargetGuards`).
   * @returns {boolean} True if candidate passes special targeting guards.
   */
  static passesSpecialInstantTargetGuards(card, targetDef = {}, context = {}) {
    if (!card) return false;
    const action = context.actionType || targetDef.action || "";
    if (action === "condition_check" || context.skipSpecialTargetGuards === true) {
      return true;
    }

    // Card is its own explicit self target (handled in activation location)
    if (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF && context.sourceCard?.id === card.id) {
      return true;
    }

    // 1. Face-Down Cards (REG 510-511) & REG 924-925 (Artifact activation requires inactive Artifact in pile)
    if (this.isFaceDownBoardCard(card)) {
      if (action === AST_ACTIONS.ACTIVATE_ARTIFACT && card.zone === ZONES.ARTIFACT) {
        return true;
      }
      if (
        !this.explicitlyTargetsFaceDownOrInactive(targetDef) &&
        !this.isAllCardsInLocationOrOfType(targetDef, card)
      ) {
        return false;
      }
    }
    if (action === AST_ACTIONS.ACTIVATE_ARTIFACT && card.zone === ZONES.ARTIFACT) {
      return false;
    }

    // 2. Printed Lost Souls (REG 506 / p. 13 & p. 58)
    // Special Lost Soul targeting restriction applies to INSTANT effects only (not ongoing effects),
    // and negate's dual targeting nature allows targeting a Lost Soul's ability when the LS has one.
    // REG 499-503: Positional top/bottom deck moves (automatic_next / automatic_last targeting generic
    // cards in deck) must still pick Lost Souls at the top/bottom so moveCard diverts them to LoB.
    if (this.isPrintedLostSoul(card)) {
      const effectType = String(context.effect?.effect_type || context.effectType || "").toLowerCase().trim();
      const isOngoingEffect = effectType === AST_EFFECT_TYPES.ONGOING;
      const isNegateTargetingAbility = action === AST_ACTIONS.NEGATE && context.cardHasAbility === true;
      const rawTargetType = String(targetDef.target_type || "").toLowerCase().trim();
      const isPositionalDeckMove =
        (card.zone === ZONES.DECK || context.candidateZone === ZONES.DECK) &&
        (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_NEXT ||
          targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_LAST) &&
        (!rawTargetType || rawTargetType === "card" || rawTargetType === "cards") &&
        action !== AST_ACTIONS.PLAY;
      if (
        !isOngoingEffect &&
        !isNegateTargetingAbility &&
        !isPositionalDeckMove &&
        !this.explicitlyTargetsLostSouls(targetDef) &&
        !this.isAllCardsInLocationOrOfType(targetDef, card)
      ) {
        return false;
      }
    }

    // 3. Captured Characters (REG 507-509)
    if (this.isCapturedCharacter(card)) {
      const allowedAsCaptured = this.explicitlyTargetsCaptured(targetDef, action);
      const allowedAsHumanLostSoul =
        this.explicitlyTargetsLostSouls(targetDef) && this.isCapturedHumanLostSoul(card, targetDef);
      const allowedByAllException = this.isAllCardsInLocationOrOfType(targetDef, card);
      if (!allowedAsCaptured && !allowedAsHumanLostSoul && !allowedByAllException) {
        return false;
      }
    }

    return true;
  }

  /**
   * Evaluates REG v11.1.0 lines 423-427 self-targeting rules ("this card" vs. "this [card type]").
   * Checks whether `sourceCard` still satisfies the required card type/alignment/identifiers.
   *
   * @param {object} sourceCard Card activating the self-targeted effect.
   * @param {object} [targetDef={}] AST target definition.
   * @returns {boolean} True if `sourceCard` is a valid self target.
   */
  static matchesSelfTarget(sourceCard, targetDef = {}, context = {}) {
    if (!sourceCard) return false;
    // Self-place abilities (e.g. Dominant "Place in territory as an Evil Curse") target
    // the source card itself while declaring its placed role in `target_type`.
    if (context?.actionType === AST_ACTIONS.PLACE) {
      return true;
    }
    const rawType = String(targetDef.target_type || "").toLowerCase().trim();
    if (!rawType || rawType === "self" || rawType === "this card" || rawType === "card") {
      return true;
    }

    const activeType = this.resolveActiveType(sourceCard);
    if (!matchesTargetType(sourceCard, rawType, activeType)) {
      return false;
    }

    if (targetDef.alignment) {
      let cardAlign = sourceCard.inGameAlignment || sourceCard.Alignment || "";
      if (Array.isArray(cardAlign)) cardAlign = cardAlign.join("/");
      const impliedByHierarchy = matchesEnhancementAlignmentViaHierarchy(activeType, rawType, targetDef.alignment);
      if (!String(cardAlign).toLowerCase().includes(String(targetDef.alignment).toLowerCase()) && !impliedByHierarchy) {
        return false;
      }
    }

    return true;
  }
}

SpecialTargetingRules.IN_PLAY_OR_SET_ASIDE_ACTIONS = IN_PLAY_OR_SET_ASIDE_ACTIONS;
SpecialTargetingRules.PLAYING_SURFACE_ZONES = PLAYING_SURFACE_ZONES;

module.exports = {
  SpecialTargetingRules,
  IN_PLAY_OR_SET_ASIDE_ACTIONS,
  PLAYING_SURFACE_ZONES,
};

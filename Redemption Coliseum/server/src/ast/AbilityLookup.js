// server/src/ast/AbilityLookup.js
const path = require("path");
const fs = require("fs");
const { ActionType } = require("../../../shared/actions");
const { AST_CARD_SIDES, AST_SELECTION_MODES } = require("../../../shared/astConstants");
const { resolveActiveSideIndex } = require("../../../shared/cardHierarchy");
const { GenderEvaluator } = require("../../../shared/rules/GenderEvaluator");
const { SideAttributeEvaluator } = require("../../../shared/rules/SideAttributeEvaluator");
const logger = require("../utils/logger");

const PROTECTION_FLAG_BY_MODIFIER = {
  cannot_be_negated: "is_negatable",
  cannot_be_interrupted: "is_interruptible",
  cannot_be_prevented: "is_preventable",
  cannot_be_ignored: "is_ignorable",
};

/**
 * Singleton service for loading, caching, and querying card AST logic.
 * Provides O(1) in-memory retrieval of card ability data by templateId.
 */
class AbilityLookup {
  /** @type {Record<string, object> | null} */
  static _cardsLogic = null;

  /**
   * Initializes or retrieves the in-memory cards logic cache.
   *
   * @returns {Record<string, object>} The indexed cards logic dictionary.
   */
  static _loadData() {
    if (!this._cardsLogic) {
      try {
        const filePath = path.join(__dirname, "../../../shared/cards_logic.json");
        const raw = fs.readFileSync(filePath, "utf-8");
        this._cardsLogic = JSON.parse(raw);
        logger.info("[AbilityLookup] cards_logic.json loaded successfully.");
      } catch (err) {
        logger.error("[AbilityLookup] Failed to load cards_logic.json:", err);
        this._cardsLogic = {};
      }
    }
    return this._cardsLogic;
  }

  /**
   * Checks whether AST logic exists for a given template ID.
   *
   * @param {string} templateId Authoritative catalog template ID.
   * @returns {boolean} True if card logic exists in cache.
   */
  static hasLogic(templateId) {
    if (!templateId) return false;
    const data = this._loadData();
    return Boolean(data[templateId]);
  }

  /**
   * Retrieves raw AST card logic by authoritative template ID.
   *
   * @param {string} templateId Authoritative catalog template ID.
   * @returns {object | null} Card AST object or null if not found.
   */
  static getCardLogic(templateId) {
    if (!templateId) return null;
    const data = this._loadData();
    return data[templateId] || null;
  }

  /**
   * Resolves abilities for a card based on action type and active card side.
   *
   * @param {string} templateId Authoritative catalog template ID.
   * @param {object} [options] Context options for side and action discrimination.
   * @param {string} [options.actionType] Colyseus action type (e.g. ACTIVATE_STAR_ABILITY).
   * @param {string} [options.activeSide] Preferred side ('top', 'bottom', or 'shared').
   * @param {string} [options.inGameType] Current card in-game type.
   * @param {string} [options.inGameAlignment] Current card in-game alignment.
   * @returns {Array<object>} List of matching AST ability objects.
   */
  static resolveAbilities(templateId, options = {}) {
    const cardData = this.getCardLogic(templateId);
    if (!cardData || !cardData.sides) {
      return [];
    }

    const { sides } = cardData;
    const actionType = options.actionType || "";
    const isStarCard = Boolean(
      options.isStarCard ||
      (options.card && options.card.IsStarCard) ||
      this.isStarCardTemplate(templateId)
    );
    const isDual = Boolean(sides.top && sides.bottom);

    const filterExec = (list) =>
      options.includePassiveModifiers ? list : list.filter((a) => !this.isPassiveModifierAbility(a));

    // Dedicated Star Phase resolution: strictly execute only star abilities
    if (actionType === ActionType.ACTIVATE_STAR_ABILITY) {
      const starAbilities = [];
      if (sides.shared && Array.isArray(sides.shared.abilities)) {
        starAbilities.push(
          ...sides.shared.abilities.filter((a) =>
            this.isStarAbility(a, { isStarCard })
          )
        );
      }
      const targetSide = isDual ? this._determineActiveSide(sides, { ...options, templateId }) : AST_CARD_SIDES.TOP;
      if (sides[targetSide] && Array.isArray(sides[targetSide].abilities)) {
        starAbilities.push(
          ...sides[targetSide].abilities.filter((a) =>
            this.isStarAbility(a, { isStarCard })
          )
        );
      }
      if (starAbilities.length > 0) {
        return this._expandMultiPileAbilities(filterExec(starAbilities));
      }
      // Fallback for legacy un-migrated shared-only cards (never leak non-star abilities)
      const fallbackStars = (!isDual && sides.top?.abilities)
        ? sides.top.abilities.filter((a) => this.isStarAbility(a, { isStarCard }))
        : (sides.shared?.abilities || []).filter((a) => this.isStarAbility(a, { isStarCard }));
      return this._expandMultiPileAbilities(filterExec(fallbackStars));
    }

    const abilities = [];

    // Add universally shared abilities for dual cards (excluding star abilities)
    if (isDual && sides.shared && Array.isArray(sides.shared.abilities)) {
      abilities.push(
        ...sides.shared.abilities.filter(
          (a) => !this.isStarAbility(a, { isStarCard })
        )
      );
    }

    // Determine active side: single-sided cards strictly use sides.top
    const enrichedOptions = { ...options, templateId };
    const targetSide = isDual ? this._determineActiveSide(sides, enrichedOptions) : AST_CARD_SIDES.TOP;
    if (sides[targetSide] && Array.isArray(sides[targetSide].abilities)) {
      abilities.push(
        ...sides[targetSide].abilities.filter(
          (a) => !this.isStarAbility(a, { isStarCard })
        )
      );
    } else if (!isDual && !sides.top && sides.shared && Array.isArray(sides.shared.abilities)) {
      // Graceful fallback for unmigrated single-sided cards possessing only sides.shared
      abilities.push(
        ...sides.shared.abilities.filter(
          (a) => !this.isStarAbility(a, { isStarCard })
        )
      );
    }

    return this._expandMultiPileAbilities(filterExec(abilities));
  }

  /**
   * Returns true if the card has any AST abilities modeled on the active/shared side,
   * even when none of them match the current trigger context (e.g. reactive on_search abilities).
   *
   * @param {string} templateId Authoritative catalog template ID.
   * @param {object} [options] Context options for side discrimination.
   * @returns {boolean} True when at least one AST ability exists for this card side.
   */
  static hasModeledAbilities(templateId, options = {}) {
    const cardData = this.getCardLogic(templateId);
    if (!cardData || !cardData.sides) return false;
    const { sides } = cardData;
    const isDual = Boolean(sides.top && sides.bottom);
    if (isDual) {
      if (Array.isArray(sides.shared?.abilities) && sides.shared.abilities.length > 0) {
        return true;
      }
      const targetSide = this._determineActiveSide(sides, { ...options, templateId });
      return Boolean(Array.isArray(sides[targetSide]?.abilities) && sides[targetSide].abilities.length > 0);
    }
    if (Array.isArray(sides.top?.abilities) && sides.top.abilities.length > 0) {
      return true;
    }
    return Boolean(!sides.top && Array.isArray(sides.shared?.abilities) && sides.shared.abilities.length > 0);
  }

  /**
   * Returns an ordered list of cost steps (tagged with `_isCostStep: true`) followed by
   * effect steps sorted by `step`, ensuring costs always execute before dependent effects.
   *
   * @param {object | null} ability AST ability object.
   * @returns {Array<object>} Ordered cost and effect step nodes.
   */
  static getOrderedAbilitySteps(ability) {
    if (!ability) return [];
    const { AstEffectRunner } = require("./AstEffectRunner");
    const sortedCosts = Array.isArray(ability.costs)
      ? [...ability.costs]
          .filter((c) => AstEffectRunner.isActionSupported(c?.action))
          .sort((a, b) => (a.step || 1) - (b.step || 1))
          .map((c) => ({ ...c, _isCostStep: true }))
      : [];
    const sortedEffects = Array.isArray(ability.effects)
      ? [...ability.effects].sort((a, b) => (a.step || 1) - (b.step || 1))
      : [];
    return [...sortedCosts, ...sortedEffects];
  }

  /**
   * Returns true if an AST ability is a static modifier-only node (no executable effects,
   * e.g. conditional "cannot be negated/interrupted/prevented" protection clauses).
   *
   * @param {object} ability AST ability object.
   * @returns {boolean} True for passive modifier-only static abilities.
   */
  static isPassiveModifierAbility(ability) {
    return Boolean(
      ability &&
      String(ability.activation_mode || "").toLowerCase() === "static" &&
      (!Array.isArray(ability.effects) || ability.effects.length === 0) &&
      Array.isArray(ability.modifiers) &&
      ability.modifiers.length > 0
    );
  }

  /**
   * Expands any ability whose single interactive target step spans multiple pile zones
   * (e.g. ["discard_pile", "reserve_pile"] or ["deck", "reserve_pile"])
   * into distinct per-pile choice abilities sharing a choice_group, so that multi-pile
   * abilities (such as Samuel, the Anointer or The Israelite Foremen) present clean
   * per-pile choice buttons with individual viability pre-validation.
   *
   * Multi-step abilities are expanded only when exactly one effect step targets multiple
   * piles via a manual selection mode (never expanding automatic_all / protect abilities
   * that intentionally apply to all listed piles simultaneously).
   *
   * @param {Array<object>} abilities Raw resolved AST abilities.
   * @returns {Array<object>} Expanded AST abilities.
   * @private
   */
  static _expandMultiPileAbilities(abilities) {
    if (!Array.isArray(abilities) || abilities.length === 0) return [];
    const PILE_SCOPES = new Set([
      "deck",
      "discard_pile",
      "discard",
      "reserve_pile",
      "reserve",
      "banish_pile",
      "banish",
      "artifact_pile",
      "artifact",
    ]);

    const isMultiPileScope = (scopes) =>
      Array.isArray(scopes) &&
      scopes.length > 1 &&
      scopes.every((s) => PILE_SCOPES.has(String(s).toLowerCase()));

    const expanded = [];
    for (const ability of abilities) {
      const effects = ability?.effects;
      if (!Array.isArray(effects) || effects.length === 0) {
        expanded.push(ability);
        continue;
      }

      let mpIdx = -1;
      if (effects.length === 1) {
        const firstEffect = effects[0];
        if (
          isMultiPileScope(firstEffect?.target?.scope) &&
          firstEffect?.target?.selection_mode !== AST_SELECTION_MODES.AUTOMATIC_ALL
        ) {
          mpIdx = 0;
        }
      } else {
        const manualMpIndices = [];
        for (let i = 0; i < effects.length; i++) {
          const eff = effects[i];
          const selMode = eff?.target?.selection_mode;
          if (
            isMultiPileScope(eff?.target?.scope) &&
            (selMode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
              selMode === AST_SELECTION_MODES.MANUAL_OPPONENT)
          ) {
            manualMpIndices.push(i);
          }
        }
        if (manualMpIndices.length === 1) {
          mpIdx = manualMpIndices[0];
        }
      }

      if (mpIdx >= 0) {
        const targetEffect = effects[mpIdx];
        const scopes = targetEffect.target.scope;
        const choiceGroupId = ability.choice_group || `${ability.ability_id}_pile_choice`;
        for (const singleScope of scopes) {
          const clonedEffects = effects.map((eff, idx) =>
            idx === mpIdx
              ? {
                  ...eff,
                  target: {
                    ...eff.target,
                    scope: [singleScope],
                  },
                }
              : eff
          );
          expanded.push({
            ...ability,
            ability_id: `${ability.ability_id}__scope_${singleScope}`,
            parent_ability_id: ability.ability_id,
            choice_group: choiceGroupId,
            _expandedPileStepIndex: mpIdx,
            effects: clonedEffects,
          });
        }
      } else {
        expanded.push(ability);
      }
    }
    return expanded;
  }

  /**
   * Identifies whether an ability is a Star ability.
   * Star abilities are designated to trigger exclusively during the Star Phase (or starting draw).
   *
   * @param {object} ability AST ability node.
   * @param {object} [context] Context options (e.g. isStarCard).
   * @returns {boolean} True if the ability is a Star ability.
   */
  static isStarAbility(ability, _context = {}) {
    if (!ability) return false;
    if (typeof ability.is_star === "boolean") return ability.is_star;
    if (typeof ability.isStar === "boolean") return ability.isStar;
    const events = Array.isArray(ability.trigger_event)
      ? ability.trigger_event
      : (ability.trigger_event ? [ability.trigger_event] : []);
    if (events.some((e) => String(e || "").toLowerCase() === "star_phase")) return true;
    const id = (ability.ability_id || "").toLowerCase();
    if (/^star(?:_|$)/.test(id)) return true;
    return false;
  }

  /**
   * Checks whether a template ID belongs to a Star card in the catalog.
   *
   * @param {string} templateId Card catalog ID.
   * @returns {boolean} True if card is a Star card.
   */
  static isStarCardTemplate(templateId) {
    if (!templateId) return false;
    try {
      const { CardRepository } = require("../../../shared/CardRepository");
      if (CardRepository) {
        if (!CardRepository.isInitialized) {
          const { cardDatabase } = require("../data/cardDatabase");
          CardRepository.initialize(cardDatabase);
        }
        const def = CardRepository.getById(templateId);
        if (def && (def.IsStarCard || (def.Class && def.Class.includes("Star")))) {
          return true;
        }
      }
    } catch (_e) {
      // Graceful fallback if CardRepository or database is unavailable
    }
    return false;
  }

  static _resolveAstSideContext(templateId, options = {}) {
    const cardData = this.getCardLogic(templateId);
    const sides = cardData?.sides;
    if (!sides) return null;
    const isDual = Boolean(sides.top && sides.bottom);
    const sideKey = isDual
      ? this._determineActiveSide(sides, { ...options, templateId })
      : (sides.top ? AST_CARD_SIDES.TOP : AST_CARD_SIDES.SHARED);
    return {
      sides,
      isDual,
      sideNode: sides[sideKey] || null,
      sharedNode: sides.shared || null,
      cardInput: options.card
        ? { ...options.card, templateId: options.card.templateId || templateId }
        : { templateId, inGameType: options.inGameType, inGameAlignment: options.inGameAlignment },
    };
  }

  /**
   * Resolves the effective character Gender for the active side of a template card,
   * checking AST sides first and falling back to CardSides / CardRepository when
   * mixed-type dual cards omit side-level gender in cards_logic.json.
   *
   * @param {string} templateId Card catalog ID.
   * @param {object} [options={}] Resolution options (activeSide, inGameType, inGameAlignment, card).
   * @returns {string|null} Resolved gender or null for non-character sides.
   */
  static getSideGender(templateId, options = {}) {
    const ctx = this._resolveAstSideContext(templateId, options);
    const astGender = ctx?.sideNode?.gender ?? ctx?.sharedNode?.gender;
    if (astGender) {
      return String(astGender).toLowerCase();
    }
    const fallbackCard = ctx?.cardInput || { templateId, inGameType: options.inGameType, inGameAlignment: options.inGameAlignment };
    return GenderEvaluator.resolveCardGender(fallbackCard, { side: options.activeSide });
  }

  /** Resolves character `IsGeneric` (`boolean | null`) for the active card side. */
  static getSideIsGeneric(templateId, options = {}) {
    const ctx = this._resolveAstSideContext(templateId, options);
    const astVal = ctx?.sideNode?.is_generic ?? ctx?.sharedNode?.is_generic;
    if (typeof astVal === "boolean") return astVal;
    const fallbackCard = ctx?.cardInput || { templateId, inGameType: options.inGameType, inGameAlignment: options.inGameAlignment };
    return SideAttributeEvaluator.resolveIsGeneric(fallbackCard, { side: options.activeSide });
  }

  /** Resolves character `IsHuman` (`boolean | null`) for the active card side. */
  static getSideIsHuman(templateId, options = {}) {
    const ctx = this._resolveAstSideContext(templateId, options);
    const astVal = ctx?.sideNode?.is_human ?? ctx?.sharedNode?.is_human;
    if (typeof astVal === "boolean") return astVal;
    const fallbackCard = ctx?.cardInput || { templateId, inGameType: options.inGameType, inGameAlignment: options.inGameAlignment };
    return SideAttributeEvaluator.resolveIsHuman(fallbackCard, { side: options.activeSide });
  }

  /** Resolves `IsCloud` (`boolean | null`) for the active card side. */
  static getSideIsCloud(templateId, options = {}) {
    const ctx = this._resolveAstSideContext(templateId, options);
    const astVal = ctx?.sideNode?.is_cloud ?? ctx?.sharedNode?.is_cloud;
    if (typeof astVal === "boolean") return astVal;
    const fallbackCard = ctx?.cardInput || { templateId, inGameType: options.inGameType, inGameAlignment: options.inGameAlignment };
    return SideAttributeEvaluator.resolveIsCloud(fallbackCard, { side: options.activeSide });
  }

  /** Resolves `IsMeek` (`boolean | null`) for the active card side. */
  static getSideIsMeek(templateId, options = {}) {
    const ctx = this._resolveAstSideContext(templateId, options);
    const astVal = ctx?.sideNode?.is_meek ?? ctx?.sharedNode?.is_meek;
    if (typeof astVal === "boolean") return astVal;
    const fallbackCard = ctx?.cardInput || { templateId, inGameType: options.inGameType, inGameAlignment: options.inGameAlignment };
    return SideAttributeEvaluator.resolveIsMeek(fallbackCard, { side: options.activeSide });
  }

  /** Resolves `IsStarCard` (`boolean | null`) for the active card side. */
  static getSideIsStar(templateId, options = {}) {
    const ctx = this._resolveAstSideContext(templateId, options);
    const astVal = ctx?.sideNode?.is_star ?? ctx?.sharedNode?.is_star;
    if (typeof astVal === "boolean") return astVal;
    const fallbackCard = ctx?.cardInput || { templateId, inGameType: options.inGameType, inGameAlignment: options.inGameAlignment };
    return SideAttributeEvaluator.resolveIsStar(fallbackCard, { side: options.activeSide });
  }

  /** Resolves `IsGospel` (`boolean | null`) for the active card side. */
  static getSideIsGospel(templateId, options = {}) {
    const ctx = this._resolveAstSideContext(templateId, options);
    const astVal = ctx?.sideNode?.is_gospel ?? ctx?.sharedNode?.is_gospel;
    if (typeof astVal === "boolean") return astVal;
    const fallbackCard = ctx?.cardInput || { templateId, inGameType: options.inGameType, inGameAlignment: options.inGameAlignment };
    return SideAttributeEvaluator.resolveIsGospel(fallbackCard, { side: options.activeSide });
  }

  /** Resolves canonical `classes` array (`["Warrior"|"Weapon"|"Territory"]`) for the active card side. */
  static getSideClasses(templateId, options = {}) {
    const ctx = this._resolveAstSideContext(templateId, options);
    const astClasses = ctx?.sideNode?.classes ?? ctx?.sharedNode?.classes;
    if (Array.isArray(astClasses) && astClasses.length > 0) {
      return SideAttributeEvaluator.normalizeClassList(astClasses);
    }
    const fallbackCard = ctx?.cardInput || { templateId, inGameType: options.inGameType, inGameAlignment: options.inGameAlignment };
    return SideAttributeEvaluator.resolveClasses(fallbackCard, { side: options.activeSide });
  }

  /**
   * Extracts side- and shared-level `limit` modifiers for the active side of a template card.
   *
   * @param {string} templateId Card catalog ID.
   * @param {object} [options={}] Resolution options (`activeSide`, `inGameType`, `inGameAlignment`, `card`).
   * @returns {Array<object>} Matching `limit` modifier nodes.
   */
  static getSideLimitModifiers(templateId, options = {}) {
    if (!templateId) return [];
    const ctx = this._resolveAstSideContext(templateId, options);
    if (!ctx) return [];
    const mods = [];
    for (const list of [ctx.sharedNode?.modifiers, ctx.sideNode?.modifiers]) {
      if (!Array.isArray(list)) continue;
      for (const m of list) {
        if (m && m.modifier_type === "limit") {
          mods.push(m);
        }
      }
    }
    return mods;
  }

  /**
   * Evaluates whether a card side is protected from negation, interruption, or prevention
   * via either unconditional side/ability modifiers or conditional static protection abilities.
   *
   * @param {string} templateId Card catalog ID.
   * @param {"cannot_be_negated"|"cannot_be_interrupted"|"cannot_be_prevented"} modifierType Protection modifier type.
   * @param {object} [context={}] Runtime evaluation context (`room`, `player`, `card`, `sourceCard`, `actorCard`, `ability`, `abilityId`).
   * @returns {boolean} True when unconditional or active conditional protection applies.
   */
  static isSideProtectedFrom(templateId, modifierType, context = {}) {
    if (!templateId || !modifierType) return false;
    const ctx = this._resolveAstSideContext(templateId, {
      activeSide: context.activeSide,
      inGameType: context.inGameType || context.card?.inGameType,
      inGameAlignment: context.inGameAlignment || context.card?.inGameAlignment,
      card: context.card,
    });
    if (!ctx) return false;

    const matchesScope = (m) =>
      m && m.modifier_type === modifierType &&
      (!m.applies_to || m.applies_to === "this_side" || m.applies_to === "all_abilities");

    const modifierLists = [ctx.sideNode?.modifiers, ctx.sharedNode?.modifiers];
    if (modifierLists.some((list) => Array.isArray(list) && list.some(matchesScope))) {
      return true;
    }

    const flagKey = PROTECTION_FLAG_BY_MODIFIER[modifierType];
    const sideAbilities = [
      ...(Array.isArray(ctx.sharedNode?.abilities) ? ctx.sharedNode.abilities : []),
      ...(Array.isArray(ctx.sideNode?.abilities) ? ctx.sideNode.abilities : []),
    ];

    if (flagKey) {
      const targetAbility =
        context.ability ||
        (context.abilityId ? sideAbilities.find((a) => a.ability_id === context.abilityId) : null);
      if (targetAbility && targetAbility[flagKey] === false) {
        return true;
      }
      if (targetAbility && Array.isArray(targetAbility.modifiers) && targetAbility.modifiers.some((m) => m?.modifier_type === modifierType && m?.applies_to === "this_ability")) {
        return true;
      }
    }

    // Evaluate conditional static protection abilities ("cannot be negated if/unless/by ...")
    const { ConditionEvaluator } = require("./ConditionEvaluator");
    for (const ab of sideAbilities) {
      if (!this.isPassiveModifierAbility(ab)) continue;
      if (!ab.modifiers.some(matchesScope)) continue;
      const evalResult = ConditionEvaluator.evaluate(ab.conditions, context);
      if (evalResult.valid) {
        return true;
      }
    }
    return false;
  }

  /**
   * Determines active card side based on options and available sides.
   *
   * @param {object} sides Available sides in card logic.
   * @param {object} options Context options.
   * @returns {string} The active side name ('top' or 'bottom').
   * @private
   */
  static _determineActiveSide(sides, options = {}) {
    if (options.activeSide && sides[options.activeSide]) {
      return options.activeSide;
    }
    if (options.inGameType && sides.bottom) {
      let sideArray = Array.isArray(options.card?.sides) ? options.card.sides : null;
      if (!sideArray && (options.templateId || options.card?.templateId)) {
        try {
          const { CardRepository } = require("../../../shared/CardRepository");
          const dbCard = CardRepository.isInitialized
            ? CardRepository.getById(options.templateId || options.card.templateId)
            : null;
          if (dbCard && Array.isArray(dbCard.sides)) {
            sideArray = dbCard.sides;
          }
        } catch (_e) { }
      }
      if (sideArray && sideArray.length > 1) {
        const idx = resolveActiveSideIndex(
          {
            inGameType: options.inGameType,
            inGameAlignment: options.inGameAlignment,
            isFlipped: options.card?.isFlipped,
          },
          sideArray
        );
        return idx === 1 ? AST_CARD_SIDES.BOTTOM : AST_CARD_SIDES.TOP;
      }
    }
    if (options.inGameAlignment && sides.bottom) {
      // Dual-alignment cards: inspect alignment match if bottom exists
      const bottomAlignment = sides.bottom.alignment || "";
      if (bottomAlignment.toLowerCase() === options.inGameAlignment.toLowerCase()) {
        return AST_CARD_SIDES.BOTTOM;
      }
    }
    return AST_CARD_SIDES.TOP;
  }
}

module.exports = { AbilityLookup };

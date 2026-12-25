/**
 * @module shared/rules/ProtectionService
 * Evaluator for immune and protect rules in accordance with official
 * Redemption REG v11.1.0 guidelines (lines 1723ff and Harm line 3889ff).
 */
const { matchesTargetType, matchesEnhancementAlignmentViaHierarchy } = require("../cardHierarchy");
const { AST_ACTIONS, AST_DIRECTIONAL_FILTER_ACTIONS } = require("../astConstants");
const { ZONES } = require("../zones");
const { CombatClassifier } = require("./CombatClassifier");
const { GenderEvaluator } = require("./GenderEvaluator");
const { SideAttributeEvaluator, CANONICAL_CLASSES } = require("./SideAttributeEvaluator");
const { SelectorComposer } = require("./SelectorComposer");
const { StateFilterEvaluator } = require("./StateFilterEvaluator");
const { RelativeFilterEvaluator } = require("./RelativeFilterEvaluator");

class ProtectionService {
  /**
   * Determines if a targeting action from sourceCard against targetCard constitutes Harm.
   * REG line 3889ff: A card is harmed when targeted by an ability on a card of opposite alignment
   * (good vs. evil) or by a neutral card an opponent controls.
   *
   * @param {object} targetCard The card being targeted.
   * @param {object} sourceCard The card performing the ability or effect.
   * @returns {boolean} True if the action is harmful under REG definitions.
   */
  static isHarmful(targetCard, sourceCard) {
    if (!targetCard || !sourceCard) return false;

    const targetAlign = (targetCard.inGameAlignment || targetCard.Alignment || "").toString().toLowerCase();
    const sourceAlign = (sourceCard.inGameAlignment || sourceCard.Alignment || "").toString().toLowerCase();

    // Opposite alignment: Good vs. Evil
    const isGoodEvil =
      (targetAlign.includes("good") && sourceAlign.includes("evil")) ||
      (targetAlign.includes("evil") && sourceAlign.includes("good"));
    if (isGoodEvil) {
      return true;
    }

    // Neutral card controlled by opponent
    const targetController = targetCard.controllerId || targetCard.ownerId;
    const sourceController = sourceCard.controllerId || sourceCard.ownerId;
    if (sourceAlign.includes("neutral") && targetController && sourceController && targetController !== sourceController) {
      return true;
    }

    return false;
  }

  /**
   * Determines whether a card is an Enhancement.
   *
   * @private
   * @param {object} card Card instance.
   * @returns {boolean} True if the card is an Enhancement.
   */
  static _isEnhancementCard(card) {
    if (!card) return false;
    if (CombatClassifier.isGoodEnhancement(card) || CombatClassifier.isEvilEnhancement(card)) {
      return true;
    }
    const srcType = card.inGameType || card.Type || "";
    return matchesTargetType(card, "enhancement", srcType);
  }

  /**
   * Determines whether a card is a Character (excluding Enhancements).
   *
   * @private
   * @param {object} card Card instance.
   * @returns {boolean} True if the card is a Character.
   */
  static _isCharacterCard(card) {
    if (!card || this._isEnhancementCard(card)) return false;
    if (CombatClassifier.isHero(card) || CombatClassifier.isEvilCharacter(card)) {
      return true;
    }
    const srcType = card.inGameType || card.Type || "";
    return matchesTargetType(card, "character", srcType);
  }

  /**
   * Checks whether an Enhancement shares at least one brigade with a Character
   * (or involves a colorless/"multi" wildcard).
   *
   * @private
   * @param {object} enhancementCard Enhancement card instance.
   * @param {object} characterCard Character card instance.
   * @returns {boolean} True if brigades strictly overlap or wildcard applies.
   */
  static _hasStrictBrigadeMatch(enhancementCard, characterCard) {
    if (!enhancementCard || !characterCard) return false;
    const enhBrigades = CombatClassifier.getBrigades(enhancementCard);
    const charBrigades = CombatClassifier.getBrigades(characterCard);
    if (enhBrigades.length === 0 || charBrigades.length === 0) return true;
    if (enhBrigades.includes("multi") || charBrigades.includes("multi")) return true;
    return enhBrigades.some((b) => charBrigades.includes(b));
  }

  /**
   * Resolves the character(s) using an Enhancement per REG v11.1.0 lines 1799–1801.
   * Priority: explicit `attachedTo` -> explicit `context.actorCard` -> matching same-side characters in battle.
   *
   * @private
   * @param {object} sourceCard Source card being evaluated.
   * @param {object} [context={}] Runtime context (`room`, `actorCard`).
   * @returns {Array<object>} Character cards using the Enhancement.
   */
  static _resolveUsingCharacters(sourceCard, context = {}) {
    if (!this._isEnhancementCard(sourceCard)) return [];

    const rawBattlefield = context?.room?.state?.battlefield;
    const bfCards = rawBattlefield && typeof rawBattlefield[Symbol.iterator] === "function"
      ? Array.from(rawBattlefield).filter(Boolean)
      : [];

    const isInBattle =
      sourceCard.zone === ZONES.BATTLEFIELD ||
      sourceCard.zone === "battle" ||
      bfCards.some((c) => c.id === sourceCard.id);

    // 1. Explicit attachedTo bearer takes precedence when still in the same play context
    if (sourceCard.attachedTo) {
      const attachedHolder =
        context?.room?.cardLookup?.get?.(sourceCard.attachedTo) ||
        bfCards.find((c) => c.id === sourceCard.attachedTo) ||
        (context?.actorCard?.id === sourceCard.attachedTo ? context.actorCard : null);
      if (this._isCharacterCard(attachedHolder)) {
        const holderInBattle =
          attachedHolder.zone === ZONES.BATTLEFIELD ||
          attachedHolder.zone === "battle" ||
          bfCards.some((c) => c.id === attachedHolder.id);
        if (!isInBattle || holderInBattle) {
          return [attachedHolder];
        }
      } else if (!isInBattle) {
        return [];
      }
    }

    // 2. Explicit actorCard character
    if (context?.actorCard && this._isCharacterCard(context.actorCard)) {
      return [context.actorCard];
    }

    // 3. Unattached Enhancement in battle: resolve same-side characters of matching alignment & brigade
    if (!isInBattle || bfCards.length === 0) {
      return [];
    }

    const sourceController = sourceCard.controllerId || sourceCard.ownerId || "";
    const isGoodEnh = CombatClassifier.isGoodEnhancement(sourceCard);
    const isEvilEnh = CombatClassifier.isEvilEnhancement(sourceCard);

    const sameSideChars = bfCards.filter((candidate) => {
      if (!candidate || candidate.id === sourceCard.id || !this._isCharacterCard(candidate)) {
        return false;
      }
      const candidateController = candidate.controllerId || candidate.ownerId || "";
      if (sourceController && candidateController && candidateController !== sourceController) {
        return false;
      }
      if (isGoodEnh && !isEvilEnh) {
        return CombatClassifier.isHero(candidate);
      }
      if (isEvilEnh && !isGoodEnh) {
        return CombatClassifier.isEvilCharacter(candidate);
      }
      return true;
    });

    if (sameSideChars.length === 0) {
      return [];
    }

    const strictMatches = sameSideChars.filter((ch) => this._hasStrictBrigadeMatch(sourceCard, ch));
    if (strictMatches.length > 0) {
      return strictMatches;
    }

    return sameSideChars.filter((ch) => CombatClassifier.canEnhancementMatchCharacter(sourceCard, ch));
  }

  /**
   * Evaluates whether a sourceCard matches a TargetSelector filter specified in card_sources,
   * including REG v11.1.0 protection inheritance onto Enhancements used by protected characters.
   *
   * @param {object} sourceCard Source card attempting the action.
   * @param {object} [sourceDef={}] TargetSelector definition from card_sources.
   * @param {object|null} [targetCard=null] Card being protected (for controller/relative comparison).
   * @param {object} [context={}] Runtime context (`room`, `actorCard`, `strengthDelta`, etc.).
   * @returns {boolean} True if sourceCard qualifies as a matching source.
   */
  static matchesSource(sourceCard, sourceDef = {}, targetCard = null, context = {}) {
    if (!sourceCard || !sourceDef) return false;

    if (this._matchesSourceDirect(sourceCard, sourceDef, targetCard, context)) {
      return true;
    }

    if (!context._skipEnhancementInheritance && this._isEnhancementCard(sourceCard)) {
      const usingChars = this._resolveUsingCharacters(sourceCard, context);
      if (usingChars.length > 0) {
        const directCtx = { ...context, _skipEnhancementInheritance: true };
        return usingChars.every((ch) =>
          this._matchesSourceDirect(ch, sourceDef, targetCard, directCtx)
        );
      }
    }

    return false;
  }

  /**
   * Evaluates whether a card directly matches a TargetSelector filter without Enhancement inheritance.
   *
   * @private
   */
  static _matchesSourceDirect(sourceCard, sourceDef = {}, targetCard = null, context = {}) {
    if (!sourceCard || !sourceDef) return false;

    if (sourceDef.exclude_self === true && targetCard && sourceCard.id === targetCard.id) {
      return false;
    }

    if (sourceDef.exclude && typeof sourceDef.exclude === "object") {
      if (this._matchesSourceDirect(sourceCard, sourceDef.exclude, targetCard, context)) {
        return false;
      }
    }

    if (Array.isArray(sourceDef.any_of) && sourceDef.any_of.length > 0) {
      return sourceDef.any_of.some((branch) => {
        const mergedBranch = SelectorComposer.mergeBranch(sourceDef, branch);
        return this._matchesSourceDirect(sourceCard, mergedBranch, targetCard, context);
      });
    }

    return this._matchesSingleSource(sourceCard, sourceDef, targetCard, context);
  }

  /** @private */
  static _matchesSingleSource(sourceCard, sourceDef = {}, targetCard = null, context = {}) {
    // Fast-Path: target_card_ids check
    if (Array.isArray(sourceDef.target_card_ids) && sourceDef.target_card_ids.length > 0) {
      if (!this._matchesTargetCardIds(sourceCard, sourceDef.target_card_ids)) {
        return false;
      }
    }

    if (!this._matchesCoreSourceAttributes(sourceCard, sourceDef, targetCard, context)) {
      return false;
    }

    // Card titles check (Bucket 6)
    if (Array.isArray(sourceDef.card_titles) && sourceDef.card_titles.length > 0) {
      if (!this._matchesCardTitles(sourceCard, sourceDef.card_titles)) {
        return false;
      }
    }

    // Identifiers & ORDIR descriptors check (Bucket 2: 100% strict ORDIR matching)
    if (Array.isArray(sourceDef.identifiers) && sourceDef.identifiers.length > 0) {
      const warriorClass = CANONICAL_CLASSES.find((c) => /^warrior$/i.test(c)) || "Warrior";
      const weaponClass = CANONICAL_CLASSES.find((c) => /^weapon$/i.test(c)) || "Weapon";
      const hasMatch = sourceDef.identifiers.some((id) => {
        const needle = String(id).trim().toLowerCase();
        if (!needle) return false;
        if (/^non-warrior(?:\s+class)?$/i.test(needle)) {
          return !SideAttributeEvaluator.matchesClasses(sourceCard, [warriorClass], { targetDef: sourceDef });
        }
        if (/^non-weapon(?:\s+class)?$/i.test(needle)) {
          return !SideAttributeEvaluator.matchesClasses(sourceCard, [weaponClass], { targetDef: sourceDef });
        }
        return SideAttributeEvaluator.matchesOrdirIdentifier(sourceCard, id, { targetDef: sourceDef });
      });
      if (!hasMatch) return false;
    }

    return true;
  }

  /**
   * Checks whether sourceCard matches structured ID criteria.
   *
   * @private
   */
  static _matchesTargetCardIds(sourceCard, targetCardIds) {
    const srcId = String(sourceCard.templateId || sourceCard.id || "");
    return targetCardIds.some((id) => String(id) === srcId);
  }

  /**
   * Checks whether sourceCard matches card title criteria.
   *
   * @private
   */
  static _matchesCardTitles(sourceCard, cardTitles) {
    const cardName = String(sourceCard.Name || sourceCard.card_name || "").toLowerCase();
    return cardTitles.some((t) => {
      const titleLower = String(t).toLowerCase().trim();
      return Boolean(cardName) && (cardName.includes(titleLower) || titleLower.includes(cardName));
    });
  }

  /**
   * Checks shared structural source attributes (controller, alignment, testament,
   * references, target_type, brigades, gender, stat_filters).
   *
   * @private
   */
  static _matchesCoreSourceAttributes(sourceCard, sourceDef, targetCard = null, context = {}) {
    // 1. Controller check: opponent or controller
    const targetController = targetCard?.controllerId || targetCard?.ownerId;
    const sourceController = sourceCard?.controllerId || sourceCard?.ownerId;
    if (sourceDef.zone_owner === "opponent") {
      if (!targetController || !sourceController || targetController === sourceController) {
        return false;
      }
    } else if (sourceDef.zone_owner === "controller") {
      if (!targetController || !sourceController || targetController !== sourceController) {
        return false;
      }
    }

    // 1b. used_by filter check
    if (sourceDef.used_by !== undefined && sourceDef.used_by !== null) {
      if (!this._matchesUsedBy(sourceCard, sourceDef.used_by, targetCard, context)) {
        return false;
      }
    }

    // 2. Alignment check (including cardHierarchy.type_is_a: Covenant IS-A GE, Curse IS-A EE)
    if (sourceDef.alignment) {
      const srcAlign = (sourceCard.inGameAlignment || sourceCard.Alignment || "").toString().toLowerCase();
      const srcType = sourceCard.inGameType || sourceCard.Type || SideAttributeEvaluator.lookupDbCard(sourceCard)?.Type || "";
      const impliedByHierarchy = matchesEnhancementAlignmentViaHierarchy(srcType, sourceDef.target_type, sourceDef.alignment);
      if (!srcAlign.includes(sourceDef.alignment.toLowerCase()) && !impliedByHierarchy) {
        return false;
      }
    }

    // 3. Testament check (Bucket 3)
    if (sourceDef.testament) {
      const reqTest = String(sourceDef.testament).trim().toUpperCase();
      const srcTest = String(sourceCard.Testament || "").toUpperCase();
      const srcOrdir = Array.isArray(sourceCard.ORDIR) ? sourceCard.ORDIR.join(" ").toUpperCase() : "";
      const matchesDirect = srcTest !== "UNKNOWN" && srcTest.includes(reqTest);
      const matchesOrdir = srcOrdir.includes(`${reqTest} CARD`) || srcOrdir.includes(`${reqTest} CHARACTER`) || srcOrdir.includes(reqTest);
      if (!matchesDirect && !matchesOrdir) {
        return false;
      }
    }

    // 4. References check (Bucket 4)
    if (Array.isArray(sourceDef.references) && sourceDef.references.length > 0) {
      const srcRef = String(sourceCard.Reference || "").toLowerCase();
      const srcOrdir = Array.isArray(sourceCard.ORDIR) ? sourceCard.ORDIR.join(" ").toLowerCase() : "";
      const hasRefMatch = sourceDef.references.some((ref) => {
        const needle = String(ref || "").trim().toLowerCase();
        if (!needle) return false;
        if (srcOrdir.includes(needle)) return true;
        const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const regex = new RegExp(`(^|[^a-zA-Z0-9])${esc}([^a-zA-Z0-9]|$)`, "i");
        return regex.test(srcRef) || srcRef.startsWith(needle);
      });
      if (!hasRefMatch) {
        return false;
      }
    }

    // 5. Target type check (Bucket 1: canonical base card types)
    if (sourceDef.target_type) {
      const srcType = sourceCard.inGameType || sourceCard.Type || "";
      if (!matchesTargetType(sourceCard, sourceDef.target_type, srcType)) {
        return false;
      }
    }

    // 6. Brigades check (Bucket 5)
    if (Array.isArray(sourceDef.brigades) && sourceDef.brigades.length > 0) {
      const srcBrigades = CombatClassifier.getBrigades(sourceCard);
      if (!sourceDef.brigades.some((b) => srcBrigades.includes(String(b).toLowerCase()))) {
        return false;
      }
    }

    // 7. Gender check (ORDIR 7.0.0)
    if (sourceDef.gender) {
      if (!GenderEvaluator.matchesGender(sourceCard, sourceDef.gender, { targetDef: sourceDef })) {
        return false;
      }
    }

    // 7b. Generic / Unique character check
    if (typeof sourceDef.is_generic === "boolean") {
      if (!SideAttributeEvaluator.matchesIsGeneric(sourceCard, sourceDef.is_generic, { targetDef: sourceDef })) {
        return false;
      }
    }

    // 7c. Human / Non-human character check (ORDIR 7.0.0)
    if (typeof sourceDef.is_human === "boolean") {
      if (!SideAttributeEvaluator.matchesIsHuman(sourceCard, sourceDef.is_human, { targetDef: sourceDef })) {
        return false;
      }
    }

    // 7d. Canonical card classes check (Warrior, Weapon, Territory)
    if (Array.isArray(sourceDef.classes) && sourceDef.classes.length > 0) {
      if (!SideAttributeEvaluator.matchesClasses(sourceCard, sourceDef.classes, { targetDef: sourceDef })) {
        return false;
      }
    }

    // 7e. Group booleans (IsCloud, IsMeek, IsStarCard, IsGospel)
    if (typeof sourceDef.is_cloud === "boolean" && !SideAttributeEvaluator.matchesIsCloud(sourceCard, sourceDef.is_cloud, { targetDef: sourceDef })) {
      return false;
    }
    if (typeof sourceDef.is_meek === "boolean" && !SideAttributeEvaluator.matchesIsMeek(sourceCard, sourceDef.is_meek, { targetDef: sourceDef })) {
      return false;
    }
    if (typeof sourceDef.is_star === "boolean" && !SideAttributeEvaluator.matchesIsStar(sourceCard, sourceDef.is_star, { targetDef: sourceDef })) {
      return false;
    }
    if (typeof sourceDef.is_gospel === "boolean" && !SideAttributeEvaluator.matchesIsGospel(sourceCard, sourceDef.is_gospel, { targetDef: sourceDef })) {
      return false;
    }
    if (typeof sourceDef.is_dual_icon === "boolean" && !SideAttributeEvaluator.matchesIsDualIcon(sourceCard, sourceDef.is_dual_icon)) {
      return false;
    }
    if (Array.isArray(sourceDef.ability_text_contains) && sourceDef.ability_text_contains.length > 0) {
      if (!SideAttributeEvaluator.matchesAbilityTextContains(sourceCard, sourceDef.ability_text_contains, { ...context, targetDef: sourceDef })) {
        return false;
      }
    }

    // 8. Stat filters check on source card
    if (Array.isArray(sourceDef.stat_filters) && sourceDef.stat_filters.length > 0) {
      const { StatFilterEvaluator } = require("./StatFilterEvaluator");
      if (!StatFilterEvaluator.matchesStatFilters(sourceCard, sourceDef.stat_filters, { ...context, targetCard })) {
        return false;
      }
    }

    // 9. State filters check (e.g. "lone", "blocking", "captured")
    if (Array.isArray(sourceDef.state_filters) && sourceDef.state_filters.length > 0) {
      if (!StateFilterEvaluator.matchesStateFilters(sourceCard, sourceDef.state_filters, { ...context, targetCard, sourceCard: targetCard })) {
        return false;
      }
    }

    // 10. Relative filters check
    if (Array.isArray(sourceDef.relative_filters) && sourceDef.relative_filters.length > 0) {
      if (!RelativeFilterEvaluator.matchesRelativeFilters(sourceCard, sourceDef.relative_filters, { ...context, sourceCard: targetCard, targetCard })) {
        return false;
      }
    }

    return true;
  }

  /** @private */
  static _matchesUsedBy(sourceCard, usedBy, targetCard, context) {
    if (!usedBy) return true;
    const targetController = targetCard?.controllerId || targetCard?.ownerId;
    const sourceController = sourceCard?.controllerId || sourceCard?.ownerId;
    if (usedBy === "self") {
      if (!targetCard) return false;
      if (sourceCard.attachedTo && sourceCard.attachedTo === targetCard.id) return true;
      const usingChars = this._resolveUsingCharacters(sourceCard, context);
      return usingChars.some((ch) => ch?.id === targetCard.id);
    }
    if (usedBy === "controller") {
      return Boolean(targetController && sourceController && targetController === sourceController);
    }
    if (usedBy === "opponent") {
      return Boolean(targetController && sourceController && targetController !== sourceController);
    }
    if (typeof usedBy === "object") {
      const holder =
        (sourceCard.attachedTo && context?.room?.cardLookup?.get?.(sourceCard.attachedTo)) ||
        context?.actorCard ||
        null;
      return Boolean(holder && this.matchesSource(holder, usedBy, targetCard, context));
    }
    return true;
  }

  /**
   * Returns true when a card_sources selector encodes an "except ..." protection bypass.
   *
   * @private
   */
  static _isExceptionCardSource(cs) {
    return Array.isArray(cs?.identifiers) && cs.identifiers.some((id) => /^except\b/i.test(String(id || "").trim()));
  }

  /**
   * Evaluates whether sourceCard qualifies as an explicit exception to a protection_filter
   * whose card_sources selector combines "except ..." identifiers with structured filters
   * (e.g. Lost Soul Jeremiah 7:18 with gender: "female" and except Son of God).
   *
   * @private
   */
  static _matchesExceptionCardSource(sourceCard, cs, targetCard = null, context = {}) {
    if (!sourceCard || !cs) return false;

    const targetController = targetCard?.controllerId || targetCard?.ownerId;
    const sourceController = sourceCard?.controllerId || sourceCard?.ownerId;
    if (cs.zone_owner === "opponent" && targetController && sourceController && targetController === sourceController) {
      // Opponent-only protection does not block controller's own cards
      return true;
    }

    const exceptClauses = (cs.identifiers || []).filter((id) => /^except\b/i.test(String(id || "").trim()));
    return exceptClauses.some((clause) => this._matchesSingleExceptionClause(sourceCard, clause, cs, targetCard, context));
  }

  /**
   * Evaluates a single "except ..." clause together with its sibling structured fields.
   *
   * @private
   */
  static _matchesSingleExceptionClause(sourceCard, clause, cs, targetCard, context = {}) {
    const body = String(clause || "")
      .replace(/^except\s+(?:by\s+)?(?:the\s+|an\s+|a\s+)?/i, "")
      .trim()
      .toLowerCase();
    if (!body) return false;

    // 1. Named card title / explicit ID exception (e.g. "except the Son of God")
    const hasTitleMatch =
      (Array.isArray(cs.card_titles) &&
        cs.card_titles.some((t) => body.includes(String(t || "").toLowerCase().trim())) &&
        this._matchesCardTitles(sourceCard, cs.card_titles)) ||
      (Array.isArray(cs.target_card_ids) &&
        cs.target_card_ids.length > 0 &&
        cs.card_titles?.some((t) => body.includes(String(t || "").toLowerCase().trim())) &&
        this._matchesTargetCardIds(sourceCard, cs.target_card_ids));
    if (hasTitleMatch) {
      return true;
    }

    // If this specific clause solely names a card title that does not match sourceCard, skip attribute fallback
    const clauseIsOnlyCardTitle =
      Array.isArray(cs.card_titles) &&
      cs.card_titles.some((t) => body.includes(String(t || "").toLowerCase().trim()));
    if (clauseIsOnlyCardTitle) {
      return false;
    }

    // 2. Structured attributes (alignment, target_type, gender, etc.) must hold
    if (!this._matchesCoreSourceAttributes(sourceCard, cs, targetCard, context)) {
      return false;
    }

    // 3. Additional qualifier guards inside exception text not yet separated on AST node
    const dbSrc = (!sourceCard.Testament || !Array.isArray(sourceCard.ORDIR) || sourceCard.ORDIR.length === 0)
      ? SideAttributeEvaluator.lookupDbCard(sourceCard)
      : null;
    if (/\bn\.?t\.?\b/i.test(body) && !cs.testament) {
      const srcTest = String(sourceCard.Testament || dbSrc?.Testament || "").toUpperCase();
      const ordirArr = Array.isArray(sourceCard.ORDIR) && sourceCard.ORDIR.length > 0 ? sourceCard.ORDIR : (dbSrc?.ORDIR || []);
      const srcOrdir = Array.isArray(ordirArr) ? ordirArr.join(" ").toUpperCase() : "";
      if (!srcTest.includes("NT") && !srcOrdir.includes("NT")) return false;
    }
    if (/\bo\.?t\.?\b/i.test(body) && !cs.testament) {
      const srcTest = String(sourceCard.Testament || dbSrc?.Testament || "").toUpperCase();
      const ordirArr = Array.isArray(sourceCard.ORDIR) && sourceCard.ORDIR.length > 0 ? sourceCard.ORDIR : (dbSrc?.ORDIR || []);
      const srcOrdir = Array.isArray(ordirArr) ? ordirArr.join(" ").toUpperCase() : "";
      if (!srcTest.includes("OT") && !srcOrdir.includes("OT")) return false;
    }
    if (/\bhumans?\b/i.test(body) && !/\bnon-human\b/i.test(body) && typeof cs.is_human !== "boolean") {
      if (SideAttributeEvaluator.resolveIsHuman(sourceCard, { targetDef: cs }) !== true) return false;
    }
    if (/\bnon-human\b/i.test(body) && typeof cs.is_human !== "boolean") {
      if (SideAttributeEvaluator.resolveIsHuman(sourceCard, { targetDef: cs }) !== false) return false;
    }
    const warriorClass = CANONICAL_CLASSES.find((c) => /^warrior$/i.test(c)) || "Warrior";
    const weaponClass = CANONICAL_CLASSES.find((c) => /^weapon$/i.test(c)) || "Weapon";
    if (/\bwarriors?\b/i.test(body) && (!Array.isArray(cs.classes) || cs.classes.length === 0)) {
      if (!SideAttributeEvaluator.matchesClasses(sourceCard, [warriorClass], { targetDef: cs })) return false;
    }
    if (/\bweapons?\b/i.test(body) && (!Array.isArray(cs.classes) || cs.classes.length === 0)) {
      if (!SideAttributeEvaluator.matchesClasses(sourceCard, [weaponClass], { targetDef: cs })) return false;
    }
    if ((!cs.target_type || cs.target_type === "card") && /\bcharacters?\b/i.test(body)) {
      const srcType = sourceCard.inGameType || sourceCard.Type || "";
      if (!matchesTargetType(sourceCard, "character", srcType)) return false;
    }
    if (!cs.target_type && /\bor\b/i.test(body)) {
      const srcType = sourceCard.inGameType || sourceCard.Type || "";
      const options = body.split(/\s+or\s+/i).map((s) => s.trim()).filter(Boolean);
      return options.some((opt) => matchesTargetType(sourceCard, opt, srcType));
    }

    return true;
  }

  /**
   * Evaluates whether an action list covers an incoming actionType, accounting
   * for directional stat modification predicates ("increase" / "decrease").
   *
   * @private
   */
  static _matchesActionList(actionList, actionType, harm, context = {}) {
    if (!Array.isArray(actionList) || actionList.length === 0 || !actionType) return false;
    if (actionList.includes(actionType)) return true;
    if (
      (actionType === AST_ACTIONS.IGNORE && actionList.includes(AST_ACTIONS.WITHDRAW)) ||
      (actionType === AST_ACTIONS.WITHDRAW && actionList.includes(AST_ACTIONS.IGNORE))
    ) {
      return true;
    }
    if (actionList.includes("harm") && harm) return true;
    // REG v11.1.0 p. 58: "A negate effect interrupts all specified abilities..."
    // Protection from "negate" also blocks an opponent's "interrupt" targeting the ability.
    if (
      actionType === AST_ACTIONS.INTERRUPT &&
      actionList.includes(AST_ACTIONS.NEGATE) &&
      context.isOpponent !== false
    ) {
      return true;
    }
    if (actionType === AST_ACTIONS.MODIFY_STATS) {
      const sDelta = typeof context.strengthDelta === "number" ? context.strengthDelta : 0;
      const tDelta = typeof context.toughnessDelta === "number" ? context.toughnessDelta : 0;
      const dir = context.statDirection ? String(context.statDirection).toLowerCase() : "";
      const isDecrease = dir === AST_DIRECTIONAL_FILTER_ACTIONS.DECREASE || sDelta < 0 || tDelta < 0;
      const isIncrease = dir === AST_DIRECTIONAL_FILTER_ACTIONS.INCREASE || sDelta > 0 || tDelta > 0;
      if (isDecrease && actionList.includes(AST_DIRECTIONAL_FILTER_ACTIONS.DECREASE)) return true;
      if (isIncrease && actionList.includes(AST_DIRECTIONAL_FILTER_ACTIONS.INCREASE)) return true;
    }
    return false;
  }

  /**
   * Evaluates a structured protection definition against a sourceCard and actionType
   * and returns the matching protection reason key (or `""` if not protected).
   * Shared by card-level `isProtected`/`explainProtection` and zone-level `isZoneProtected`/`explainZoneProtection`.
   *
   * @private
   * @param {object} prot Protection rule definition (`_protection` or `_zoneProtection`).
   * @param {object} targetRef Card or owner reference carrying `controllerId` / `ownerId`.
   * @param {object} sourceCard Source card attempting the action.
   * @param {string} [actionType=""] Action type being executed.
   * @param {object} [context={}] Runtime context.
   * @returns {string} Protection reason token, or `""` when not protected.
   */
  static _getProtectionMatchReason(prot = {}, targetRef, sourceCard, actionType = "", context = {}) {
    if (!prot || !targetRef || !sourceCard) return "";

    const harm = this.isHarmful(targetRef, sourceCard);

    const targetController = targetRef.controllerId || targetRef.ownerId;
    const sourceController = sourceCard.controllerId || sourceCard.ownerId;
    const isOpponent = Boolean(targetController && sourceController && targetController !== sourceController);
    const actionCtx = { ...context, isOpponent };

    // 1. Exception actions override protection (e.g. "except discard")
    if (this._matchesActionList(prot.except_actions, actionType, harm, actionCtx)) {
      return "";
    }

    const hasSpecificActions = Array.isArray(prot.actions) && prot.actions.length > 0;
    if (hasSpecificActions && actionType && !this._matchesActionList(prot.actions, actionType, harm, actionCtx)) {
      return "";
    }

    // 2. Complete card immunity (all_cards: true)
    if (prot.all_cards === true && (isOpponent || harm)) {
      return "all_cards";
    }

    // 3. Complete ability immunity (all_abilities: true)
    if (prot.all_abilities === true && (isOpponent || harm)) {
      return "all_abilities";
    }

    // 4. Card sources matching (structured TargetSelector[] filter)
    if (Array.isArray(prot.card_sources) && prot.card_sources.length > 0) {

      const exceptionSources = prot.card_sources.filter((cs) => this._isExceptionCardSource(cs));
      const blockingSources = prot.card_sources.filter((cs) => !this._isExceptionCardSource(cs));
      const directCtx = { ...context, _skipEnhancementInheritance: true };

      if (exceptionSources.length > 0) {
        const isExcepted = exceptionSources.some((cs) =>
          this._matchesExceptionCardSource(sourceCard, cs, targetRef, directCtx)
        );
        if (isExcepted) {
          return "";
        }
        if (blockingSources.length === 0) {
          return "card_sources";
        }
      }

      const matchesDirectSource = blockingSources.some((cs) =>
        this._matchesSourceDirect(sourceCard, cs, targetRef, directCtx)
      );
      if (matchesDirectSource) {
        return "card_sources";
      }

      // REG v11.1.0 lines 1799–1801: Enhancement inherits protection from its using character(s)
      if (!context._skipEnhancementInheritance && this._isEnhancementCard(sourceCard)) {
        const usingChars = this._resolveUsingCharacters(sourceCard, context);
        if (usingChars.length > 0) {
          const allCharsBlocked = usingChars.every((ch) => {
            if (
              exceptionSources.length > 0 &&
              exceptionSources.some((cs) => this._matchesExceptionCardSource(ch, cs, targetRef, directCtx))
            ) {
              return false;
            }
            if (blockingSources.length === 0) {
              return true;
            }
            return blockingSources.some((cs) =>
              this._matchesSourceDirect(ch, cs, targetRef, directCtx)
            );
          });
          if (allCharsBlocked) {
            return "card_sources";
          }
        }
      }

      return "";
    }

    // 5–10. Non-card_sources protection rules (exact conjunction of actions + source qualifiers)
    const directReason = this._getNonCardSourceProtectionReason(
      prot,
      targetRef,
      sourceCard,
      actionType,
      harm,
      isOpponent,
      context
    );
    if (directReason) {
      return directReason;
    }

    // 11. REG v11.1.0 lines 1799–1801: Inherit character protection for non-card_sources rules
    if (!context._skipEnhancementInheritance && this._isEnhancementCard(sourceCard)) {
      const usingChars = this._resolveUsingCharacters(sourceCard, context);
      if (usingChars.length > 0) {
        const inheritedCtx = { ...context, _skipEnhancementInheritance: true };
        for (const ch of usingChars) {
          if (!this._getProtectionMatchReason(prot, targetRef, ch, actionType, inheritedCtx)) {
            return "";
          }
        }
        return this._getProtectionMatchReason(prot, targetRef, usingChars[0], actionType, inheritedCtx) || "inherited";
      }
    }

    return "";
  }

  /**
   * Evaluates non-`card_sources` protection rules as an exact conjunction of action filters
   * and source qualifiers (alignments, brigades, opponent, harm), so alignment-restricted
   * protections never block non-matching alignments while unrestricted action bans block all.
   *
   * @private
   */
  static _getNonCardSourceProtectionReason(prot, targetRef, sourceCard, actionType, harm, isOpponent, context = {}) {
    const hasSpecificActions = Array.isArray(prot.actions) && prot.actions.length > 0;
    const hasAlignments = Array.isArray(prot.alignments) && prot.alignments.length > 0;
    const hasBrigades = Array.isArray(prot.brigades) && prot.brigades.length > 0;
    const wantsOpponent = prot.opponent === true;
    const wantsHarm =
      prot.from_harm === true ||
      prot.harm === true ||
      prot.negative_effect === true ||
      (targetRef.protectionReason || "").toLowerCase().includes("harm");
    const hasSourceQualifier = hasAlignments || hasBrigades || wantsOpponent || wantsHarm;

    if (hasSourceQualifier) {
      if (hasAlignments) {
        const srcAlign = (sourceCard.inGameAlignment || sourceCard.Alignment || "").toString().toLowerCase();
        if (!prot.alignments.some((a) => srcAlign.includes(String(a).toLowerCase()))) {
          return "";
        }
      }
      if (hasBrigades) {
        const srcBrigades = CombatClassifier.getBrigades(sourceCard);
        if (!prot.brigades.some((b) => srcBrigades.includes(String(b).toLowerCase()))) {
          return "";
        }
      }
      if (wantsOpponent && !isOpponent) {
        return "";
      }
      if (wantsHarm && !harm) {
        return "";
      }

      if (hasSpecificActions) {
        return "actions";
      }
      if (wantsHarm) return "harm";
      if (hasAlignments) return "alignments";
      if (hasBrigades) return "brigades";
      return "opponent";
    }

    // Symmetric / unrestricted action-specific protection (e.g. "Heroes may not band")
    if (hasSpecificActions) {
      return this._matchesActionList(prot.actions, actionType, harm, { ...context, isOpponent }) ? "actions" : "";
    }

    // Generic immunity / protection defaults to protecting against opponent's harm (or rescue on neutral Lost Souls)
    if ((context.isImmune || context.isProtected) && (harm || (actionType === AST_ACTIONS.RESCUE && isOpponent))) {
      return "generic";
    }

    return "";
  }

  /**
   * Evaluates a structured protection definition against a sourceCard and actionType.
   * Shared by both card-level `isProtected` and zone-level `isZoneProtected`.
   *
   * @private
   * @param {object} prot Protection rule definition (`_protection` or `_zoneProtection`).
   * @param {object} targetRef Card or owner reference carrying `controllerId` / `ownerId`.
   * @param {object} sourceCard Source card attempting the action.
   * @param {string} [actionType=""] Action type being executed.
   * @param {object} [context={}] Runtime context.
   * @returns {boolean} True if the protection rule blocks sourceCard.
   */
  static _matchesProtectionDef(prot = {}, targetRef, sourceCard, actionType = "", context = {}) {
    return Boolean(this._getProtectionMatchReason(prot, targetRef, sourceCard, actionType, context));
  }

  static _protExplicitlyProtectsAbility(prot, actionType) {
    if (!prot) return false;
    if (prot.all_abilities === true) return true;
    if (!Array.isArray(prot.actions) || !actionType) return false;
    if (prot.actions.includes(actionType)) return true;
    return actionType === AST_ACTIONS.INTERRUPT && prot.actions.includes(AST_ACTIONS.NEGATE);
  }

  /**
   * Checks whether a card's current logical zone is allowed by a protection definition's `scope`.
   * Enforces strict zone boundaries (e.g. `territory` does NOT match `battlefield`), while
   * honoring `in_play` inclusion of `land_of_bondage` (Lost Souls / captured / generic card)
   * and `artifact` (Artifacts / generic card).
   *
   * @param {object} prot Protection definition object.
   * @param {object} targetCard Candidate card.
   * @returns {boolean} True if `targetCard` is currently within `prot.scope`.
   */
  static _matchesProtectionScope(prot, targetCard) {
    if (!prot || !targetCard) return true;
    const rawScopes = Array.isArray(prot.scope)
      ? prot.scope
      : (prot.scope ? [prot.scope] : []);
    if (rawScopes.length === 0) return true;

    const saCounter =
      typeof targetCard.counters?.get === "function"
        ? targetCard.counters.get("setaside")
        : targetCard.counters?.setaside;
    const isSetAside = Boolean(
      targetCard.zone === ZONES.SET_ASIDE ||
      targetCard.isSetAside ||
      Number(saCounter || 0) > 0
    );
    const logicalZone = isSetAside ? ZONES.SET_ASIDE : String(targetCard.zone || "").toLowerCase();
    if (!logicalZone) return true;

    const normTargetType = String(prot.target_type || "").toLowerCase().trim();
    const isLostSoulCard = Boolean(
      targetCard.isLostSoul ||
      targetCard.isCaptured ||
      /lost\s*soul/i.test(String(targetCard.inGameType || targetCard.Type || targetCard.Name || ""))
    );
    const isArtifactCard = Boolean(
      targetCard.IsArtifact ||
      /artifact|covenant|curse/i.test(String(targetCard.inGameType || targetCard.Type || ""))
    );

    for (const raw of rawScopes) {
      const s = String(raw || "").toLowerCase().trim();
      if (!s) continue;
      if (s === "any" || s === "all") return true;
      if (s === "playing_surface") {
        if ([ZONES.TERRITORY, ZONES.BATTLEFIELD, ZONES.LAND_OF_BONDAGE, ZONES.ARTIFACT, ZONES.SET_ASIDE, ZONES.LAND_OF_REDEMPTION].includes(logicalZone)) {
          return true;
        }
        continue;
      }
      if (s === "in_play") {
        if (logicalZone === ZONES.TERRITORY || logicalZone === ZONES.BATTLEFIELD) return true;
        if (
          logicalZone === ZONES.LAND_OF_BONDAGE &&
          (isLostSoulCard || !normTargetType || normTargetType === "card" || normTargetType === "cards" || normTargetType === "lost_soul")
        ) {
          return true;
        }
        if (
          logicalZone === ZONES.ARTIFACT &&
          (isArtifactCard || !normTargetType || normTargetType === "card" || normTargetType === "cards" || normTargetType === "artifact")
        ) {
          return true;
        }
        continue;
      }
      if ((s === "battle" || s === "battlefield") && logicalZone === ZONES.BATTLEFIELD) return true;
      if (s === "territory") {
        if (logicalZone === ZONES.TERRITORY) return true;
        if (
          logicalZone === ZONES.LAND_OF_BONDAGE &&
          (normTargetType === "lost_soul" || targetCard.isCaptured)
        ) {
          return true;
        }
        continue;
      }
      if (s === "set_aside" && logicalZone === ZONES.SET_ASIDE) return true;
      if (s === "hand" && logicalZone === ZONES.HAND) return true;
      if ((s === "artifact_pile" || s === "artifact") && logicalZone === ZONES.ARTIFACT) return true;
      if (s === "land_of_bondage" && logicalZone === ZONES.LAND_OF_BONDAGE) return true;
      if ((s === "land_of_redemption" || s === "land_of_promise") && logicalZone === ZONES.LAND_OF_REDEMPTION) return true;
      if ((s === "deck" || s === "discard_pile" || s === "discard" || s === "reserve_pile" || s === "reserve" || s === "banish_pile" || s === "banish") && s.replace(/_pile$/, "") === logicalZone) {
        return true;
      }
    }

    return false;
  }

  /**
   * Validates whether a protection definition (`_protection` or dynamic aura `protectionDef`)
   * currently applies to `targetCard` considering `exclude_self`, `zone_owner`, `scope`,
   * `matchesTarget`, `isConditionMet`, and active-in-play source requirements.
   *
   * @param {object|null|undefined} prot Protection definition object.
   * @param {object} targetCard Candidate card.
   * @param {object|null} [room=null] Active GameRoom or room-like wrapper.
   * @returns {boolean} True when the protection rule actively applies to `targetCard`.
   */
  static isProtectionContextValid(prot, targetCard, room = null) {
    if (!prot || !targetCard) return true;

    if (prot.exclude_self === true && prot.sourceCardId && targetCard.id === prot.sourceCardId) {
      return false;
    }

    const zoneOwner = String(prot.zone_owner || "").toLowerCase().trim();
    if (zoneOwner && prot.controllerId) {
      const cardOwnerId = targetCard.controllerId || targetCard.ownerId || "";
      if (zoneOwner === "controller" && cardOwnerId && cardOwnerId !== prot.controllerId) {
        return false;
      }
      if (zoneOwner === "opponent" && cardOwnerId && cardOwnerId === prot.controllerId) {
        return false;
      }
    }

    const duration = String(prot.duration || "").toLowerCase().trim();
    const requiresActiveSource =
      prot.requiresSourceInPlay === true ||
      ((duration === "permanent" || duration === "while_condition") && Boolean(prot.sourceCardId));
    if (requiresActiveSource && prot.sourceCardId && room?.cardLookup?.get) {
      const srcCard = room.cardLookup.get(prot.sourceCardId);
      if (srcCard) {
        const srcActive =
          srcCard.zone === ZONES.BATTLEFIELD ||
          srcCard.zone === ZONES.TERRITORY ||
          (srcCard.zone === ZONES.ARTIFACT && !srcCard.isFaceDown && srcCard.isFaceUp !== false);
        if (!srcActive) return false;
      }
    }

    if (typeof prot.isConditionMet === "function" && !prot.isConditionMet(room, targetCard)) {
      return false;
    }

    if (typeof prot.matchesTarget === "function") {
      if (!prot.matchesTarget(room, targetCard)) return false;
    } else if (!this._matchesProtectionScope(prot, targetCard)) {
      return false;
    }

    return true;
  }

  /**
   * Evaluates active dynamic protection auras stored in the room's AbilityExecutionLedger
   * so newly entered cards dynamically inherit ongoing `automatic_all` protect/immune effects.
   *
   * @private
   */
  static _explainDynamicAuraProtection(targetCard, sourceCard, actionType = "", context = {}) {
    const empty = { protected: false, reason: "", protectorCardId: "", explicitlyProtectsAbility: false };
    const room = context?.room;
    const entries = room?.state?._abilityExecutionLedger?.entries;
    if (!Array.isArray(entries) || entries.length === 0 || context._inDynamicProtectionCheck) {
      return empty;
    }

    for (const rec of entries) {
      if (!rec || !rec.isOngoing || rec.status !== "active") continue;
      const isStaticAbility = String(rec.ability?.activation_mode || "").toLowerCase().trim() === "static";
      const srcCard = rec.cardId ? room.cardLookup?.get?.(rec.cardId) : null;
      const srcActive =
        !srcCard ||
        srcCard.zone === ZONES.BATTLEFIELD ||
        srcCard.zone === ZONES.TERRITORY ||
        (srcCard.zone === ZONES.ARTIFACT && !srcCard.isFaceDown && srcCard.isFaceUp !== false);

      for (const step of rec.steps || []) {
        if (!step || step.reverted) continue;
        const snap = step.snapshot;
        if (!snap || snap.action !== AST_ACTIONS.SET_IMMUNITY || !snap.isDynamicAura || !snap.protectionDef) {
          continue;
        }
        const prot = snap.protectionDef;
        const dur = String(prot.duration || "").toLowerCase().trim();
        const needsSourceInPlay = isStaticAbility || !dur || dur === "permanent" || dur === "while_condition";
        if (needsSourceInPlay && !srcActive) continue;
        if (!this.isProtectionContextValid(prot, targetCard, room)) continue;

        if (actionType === AST_ACTIONS.LOOK || actionType === AST_ACTIONS.REVEAL) {
          const explicitActions = Array.isArray(prot.actions) ? prot.actions : [];
          if (!explicitActions.includes(actionType)) continue;
        }

        const explicitlyProtectsAbility = this._protExplicitlyProtectsAbility(prot, actionType);
        if (!sourceCard) {
          return {
            protected: true,
            reason: "dynamic_aura",
            protectorCardId: String(rec.cardId || ""),
            explicitlyProtectsAbility,
          };
        }

        const reason = this._getProtectionMatchReason(prot, targetCard, sourceCard, actionType, {
          ...context,
          isImmune: true,
          isProtected: true,
          _inDynamicProtectionCheck: true,
        });
        if (reason) {
          return {
            protected: true,
            reason,
            protectorCardId: String(rec.cardId || ""),
            explicitlyProtectsAbility,
          };
        }
      }
    }

    return empty;
  }

  /**
   * Explains whether targetCard is immune to or protected from sourceCard and/or an action type.
   *
   * @param {object} targetCard Card being targeted or affected.
   * @param {object} [sourceCard] Source card executing the ability or attack.
   * @param {string} [actionType=""] Action type being executed.
   * @param {object} [context={}] Optional runtime context.
   * @returns {{ protected: boolean, reason: string, protectorCardId: string, explicitlyProtectsAbility?: boolean }} Diagnostic protection result.
   */
  static explainProtection(targetCard, sourceCard, actionType = "", context = {}) {
    if (!targetCard) return { protected: false, reason: "", protectorCardId: "" };

    // REG p. 32: "Cannot be ignored" means "protect character from withdraw effects" (ignore merged with withdraw).
    if (actionType === AST_ACTIONS.WITHDRAW || actionType === AST_ACTIONS.IGNORE) {
      const hasStaticMod =
        Array.isArray(targetCard.modifiers) &&
        targetCard.modifiers.some((m) => m && m.modifier_type === "cannot_be_ignored");
      const hasGrantedMod =
        Array.isArray(targetCard._grantedModifiers) &&
        targetCard._grantedModifiers.some((gm) => {
          if (!gm || gm.modifierType !== "cannot_be_ignored") return false;
          return typeof gm.isConditionMet !== "function" || gm.isConditionMet(context?.room);
        });
      const hasSideMod =
        typeof context?.sideProtectedResolver === "function" &&
        context.sideProtectedResolver(targetCard, "cannot_be_ignored", { ...context, card: targetCard });
      if (hasStaticMod || hasGrantedMod || hasSideMod) {
        return {
          protected: true,
          reason: "cannot_be_ignored",
          protectorCardId: String(targetCard.id || ""),
          explicitlyProtectsAbility: false,
        };
      }
    }

    const isImmune = Boolean(targetCard.isImmune);
    const isProtected = Boolean(targetCard.isProtected);

    if (isImmune || isProtected || targetCard._protection) {
      const prot = targetCard._protection || {};
      const protectorCardId = String(prot.sourceCardId || targetCard.id || "");
      const contextValid = !targetCard._protection || this.isProtectionContextValid(prot, targetCard, context?.room);
      const explicitActions = Array.isArray(prot.actions) ? prot.actions : [];
      const blockedByInfoGuard =
        (actionType === AST_ACTIONS.LOOK || actionType === AST_ACTIONS.REVEAL) &&
        !explicitActions.includes(actionType);

      if (contextValid && !blockedByInfoGuard) {
        const explicitlyProtectsAbility = this._protExplicitlyProtectsAbility(prot, actionType);
        if (!sourceCard) {
          return {
            protected: true,
            reason: isImmune ? "generic_immune" : "generic_protected",
            protectorCardId,
            explicitlyProtectsAbility,
          };
        }

        const reason = this._getProtectionMatchReason(prot, targetCard, sourceCard, actionType, {
          ...context,
          isImmune,
          isProtected,
        });
        if (reason) {
          return {
            protected: true,
            reason,
            protectorCardId,
            explicitlyProtectsAbility,
          };
        }
      }
    }

    const dynamicProt = this._explainDynamicAuraProtection(targetCard, sourceCard, actionType, context);
    if (dynamicProt.protected) {
      return dynamicProt;
    }

    return { protected: false, reason: "", protectorCardId: "" };
  }

  /**
   * Checks whether targetCard is immune to or protected from sourceCard and/or an action type.
   *
   * @param {object} targetCard Card being targeted or affected.
   * @param {object} [sourceCard] Source card executing the ability or attack.
   * @param {string} [actionType=""] Action type being executed (e.g. "discard", "band", "modify_stats").
   * @param {object} [context={}] Optional runtime context (`room`, `strengthDelta`, `toughnessDelta`, `statDirection`).
   * @returns {boolean} True if targetCard is protected or immune.
   */
  static isProtected(targetCard, sourceCard, actionType = "", context = {}) {
    return this.explainProtection(targetCard, sourceCard, actionType, context).protected;
  }

  /**
   * Explains whether a whole player zone or pile is protected from actions executed by sourceCard.
   * Evaluates strictly `_zoneProtection` on active in-play cards (never individual `_protection`).
   *
   * @param {object} room Active room instance.
   * @param {object} targetPlayer Player owning the zone.
   * @param {string} zone Zone name (e.g. "deck", "hand", "reserve", "discard").
   * @param {object} [sourceCard] Card attempting the action.
   * @param {string} [actionType=""] Action being performed.
   * @param {object} [context={}] Optional runtime context (`actorCard`, etc.).
   * @returns {{ protected: boolean, reason: string, protectorCardId: string, protectorName: string, zone: string }}
   */
  static explainZoneProtection(room, targetPlayer, zone, sourceCard, actionType = "", context = {}) {
    const empty = { protected: false, reason: "", protectorCardId: "", protectorName: "", zone: String(zone || "") };
    if (!targetPlayer || !zone || !sourceCard) return empty;

    // Opponent check
    const isOpponent = (sourceCard.controllerId || sourceCard.ownerId) !== targetPlayer.sessionId;
    if (!isOpponent) return empty;

    const normalizedZone = zone.toLowerCase().replace(/_pile$/, "");
    const activeTerritoryCards = (targetPlayer.territory || []).filter((c) => {
      if (!c) return false;
      const saCounter =
        typeof c.counters?.get === "function"
          ? c.counters.get("setaside")
          : c.counters?.setaside;
      return !(c.isSetAside || Number(saCounter || 0) > 0);
    });
    const activeArtifacts = (targetPlayer[ZONES.ARTIFACT] || []).filter(
      (c) => c && c.isFaceUp === true && !c.isFaceDown
    );
    const inPlayCards = [
      ...activeTerritoryCards,
      ...activeArtifacts,
      ...((room?.state?.battlefield || []).filter((c) => (c.controllerId || c.ownerId) === targetPlayer.sessionId)),
    ];

    for (const card of inPlayCards) {
      const prot = card._zoneProtection;
      if (!prot) continue;
      if (typeof prot.isConditionMet === "function" && !prot.isConditionMet(room)) continue;

      const scopes = Array.isArray(prot.scope) ? prot.scope : (prot.scope ? [prot.scope] : []);
      const matchesZone = scopes.some((s) => {
        const norm = String(s).toLowerCase().replace(/_pile$/, "");
        return norm === normalizedZone || (norm === "in_play" && (normalizedZone === "territory" || normalizedZone === "battlefield"));
      });

      if (matchesZone) {
        const reason = this._getProtectionMatchReason(prot, card, sourceCard, actionType, {
          ...context,
          room,
          isImmune: Boolean(card.isImmune),
          isProtected: Boolean(card.isProtected),
        });
        if (reason) {
          return {
            protected: true,
            reason,
            protectorCardId: String(prot.sourceCardId || card.id || ""),
            protectorName: String(card.Name || card.card_name || ""),
            zone: String(zone),
          };
        }
      }
    }

    return empty;
  }

  /**
   * Checks whether a whole player zone or pile is protected from actions executed by sourceCard.
   *
   * @param {object} room Active room instance.
   * @param {object} targetPlayer Player owning the zone.
   * @param {string} zone Zone name (e.g. "deck", "hand", "reserve", "discard").
   * @param {object} [sourceCard] Card attempting the action.
   * @param {string} [actionType=""] Action being performed.
   * @param {object} [context={}] Optional runtime context (`actorCard`, etc.).
   * @returns {boolean} True if the zone/pile is protected.
   */
  static isZoneProtected(room, targetPlayer, zone, sourceCard, actionType = "", context = {}) {
    return this.explainZoneProtection(room, targetPlayer, zone, sourceCard, actionType, context).protected;
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { ProtectionService };
}

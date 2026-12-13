// server/src/services/BotDeckAuditService.js
const fs = require("fs");
const path = require("path");
const { cardDatabase } = require("../data/cardDatabase");
const { AstEffectRunner } = require("../ast/AstEffectRunner");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { CardRepository } = require("../../../shared/CardRepository");
const { DeckValidator } = require("../../../shared/DeckValidator");

const CONDITION_EVALUATOR_PATH = path.join(__dirname, "../ast/ConditionEvaluator.js");

let cachedImplementedConditions = null;

/**
 * Extracts implemented `condition_type` identifiers from `ConditionEvaluator.js` once.
 *
 * @returns {Set<string>} Set of implemented condition type strings.
 */
function getImplementedConditions() {
  if (cachedImplementedConditions) return cachedImplementedConditions;
  const source = fs.readFileSync(CONDITION_EVALUATOR_PATH, "utf8");
  const switchStart = source.indexOf("switch (condition_type)");
  const slice = switchStart >= 0 ? source.slice(switchStart) : source;
  const implemented = new Set();
  for (const match of slice.matchAll(/case\s+["']([^"']+)["']\s*:/g)) {
    implemented.add(match[1]);
  }
  cachedImplementedConditions = implemented;
  return implemented;
}

/**
 * Audits whether a single card has zero tabletop fallbacks (either truly vanilla
 * or 100% covered by currently registered server AST handlers and conditions).
 *
 * @param {object} card Normalized card definition.
 * @param {Record<string, object>} cardsLogic Parsed `cards_logic.json` map.
 * @param {{
 *   isActionSupported: (action: string) => boolean,
 *   isPassiveModifierAbility?: (ability: object) => boolean,
 *   implementedConditions?: Set<string>,
 *   checkConditions?: boolean
 * }} options AST support checkers.
 * @returns {{
 *   compatible: boolean,
 *   mode: "vanilla" | "ast" | "incompatible",
 *   unsupportedActions: string[],
 *   unsupportedConditions: string[],
 *   isTabletopFallback?: boolean,
 *   reason?: string
 * }} Single-card audit result.
 */
function auditCardAstCompatibility(card, cardsLogic, options) {
  if (!card) {
    return {
      compatible: false,
      mode: "incompatible",
      unsupportedActions: [],
      unsupportedConditions: [],
      reason: "Missing card",
    };
  }

  const abilities = [];
  for (const side of Object.values(cardsLogic[card.id]?.sides || {})) {
    if (Array.isArray(side?.abilities)) abilities.push(...side.abilities);
  }

  if (abilities.length === 0) {
    const specialAbility = String(card.SpecialAbility || "").trim();
    const starAbility = String(card.StarAbility || "").trim();
    if (specialAbility === "" && starAbility === "") {
      return {
        compatible: true,
        mode: "vanilla",
        unsupportedActions: [],
        unsupportedConditions: [],
      };
    }
    return {
      compatible: false,
      mode: "incompatible",
      unsupportedActions: [],
      unsupportedConditions: [],
      isTabletopFallback: true,
      reason: "Special/Star ability is not modeled in AST (tabletop fallback)",
    };
  }

  const isPassive = options.isPassiveModifierAbility || (() => false);
  const unsupportedActions = [];
  const unsupportedConditions = [];
  const checkConditions = Boolean(options.checkConditions && options.implementedConditions);

  for (const ability of abilities) {
    const effects = Array.isArray(ability.effects) ? ability.effects : [];
    const costs = Array.isArray(ability.costs) ? ability.costs : [];

    if (effects.length === 0 && !isPassive(ability)) {
      return {
        compatible: false,
        mode: "incompatible",
        unsupportedActions,
        unsupportedConditions,
        isTabletopFallback: true,
        reason: `Ability '${ability.ability_id || "unknown"}' has empty effects and is not a passive modifier`,
      };
    }

    for (const effect of effects) {
      if (!options.isActionSupported(effect?.action)) {
        unsupportedActions.push(effect?.action || "(missing)");
      }
      if (checkConditions) {
        for (const cond of effect?.conditions || []) {
          if (cond?.condition_type && !options.implementedConditions.has(cond.condition_type)) {
            unsupportedConditions.push(cond.condition_type);
          }
        }
      }
    }

    for (const cost of costs) {
      if (!options.isActionSupported(cost?.action)) {
        unsupportedActions.push(cost?.action || "(missing)");
      }
    }

    if (checkConditions) {
      for (const cond of ability.conditions || []) {
        if (cond?.condition_type && !options.implementedConditions.has(cond.condition_type)) {
          unsupportedConditions.push(cond.condition_type);
        }
      }
    }
  }

  const uniqueActions = Array.from(new Set(unsupportedActions));
  const uniqueConds = Array.from(new Set(unsupportedConditions));
  if (uniqueActions.length > 0 || uniqueConds.length > 0) {
    const parts = [];
    if (uniqueActions.length > 0) parts.push(`Unsupported AST actions: ${uniqueActions.join(", ")}`);
    if (uniqueConds.length > 0) parts.push(`Unsupported conditions: ${uniqueConds.join(", ")}`);
    return {
      compatible: false,
      mode: "incompatible",
      unsupportedActions: uniqueActions,
      unsupportedConditions: uniqueConds,
      reason: parts.join("; "),
    };
  }

  return {
    compatible: true,
    mode: "ast",
    unsupportedActions: [],
    unsupportedConditions: [],
  };
}

/**
 * Audits a list of card IDs for 100% AST compatibility and collects concise effect summaries.
 *
 * @param {string[]} deckIds Card template IDs.
 * @param {object} context Audit context with `cardsLogic` and support checkers.
 * @returns {object} Deck-level AST audit summary.
 */
function auditDeckAstCompatibility(deckIds, context) {
  let vanillaCount = 0;
  let astCount = 0;
  const incompatibleCards = [];
  const missingCardIds = [];
  const missingActionsSet = new Set();
  const unsupportedConditionsSet = new Set();
  const tabletopFallbackCards = [];

  for (const rawId of deckIds) {
    const id = String(rawId);
    const card = CardRepository.getById(id) || CardRepository.get(id);
    if (!card) {
      missingCardIds.push(id);
      continue;
    }
    const audit = auditCardAstCompatibility(card, context.cardsLogic, context);
    if (!audit.compatible) {
      for (const a of audit.unsupportedActions) missingActionsSet.add(a);
      for (const c of audit.unsupportedConditions) unsupportedConditionsSet.add(c);
      if (audit.isTabletopFallback) tabletopFallbackCards.push(card.Name || id);
      incompatibleCards.push({
        id,
        name: card.Name || id,
        reason: audit.reason || "Incompatible",
        unsupportedActions: audit.unsupportedActions,
        unsupportedConditions: audit.unsupportedConditions,
      });
    } else if (audit.mode === "vanilla") {
      vanillaCount += 1;
    } else {
      astCount += 1;
    }
  }

  return {
    allCompatible: missingCardIds.length === 0 && incompatibleCards.length === 0,
    totalCards: deckIds.length,
    vanillaCount,
    astCount,
    incompatibleCards,
    missingCardIds,
    missingActions: Array.from(missingActionsSet).sort(),
    unsupportedConditions: Array.from(unsupportedConditionsSet).sort(),
    tabletopFallbackCards: Array.from(new Set(tabletopFallbackCards)).sort(),
  };
}

/**
 * Authoritative server service auditing custom bot decks for Type I rules and 100% AST support.
 */
class BotDeckAuditService {
  /**
   * Ensures `CardRepository` is initialized with the server's card catalog.
   */
  static ensureCatalogInitialized() {
    if (!CardRepository.isInitialized) {
      CardRepository.initialize(cardDatabase);
    }
  }

  /**
   * Builds the live server AST audit context.
   *
   * @returns {object} Context compatible with `auditDeckAstCompatibility`.
   */
  static createLiveContext() {
    this.ensureCatalogInitialized();
    return {
      cards: cardDatabase,
      cardsLogic: AbilityLookup._loadData(),
      isActionSupported: (action) => AstEffectRunner.isActionSupported(action),
      isPassiveModifierAbility: (ability) => AbilityLookup.isPassiveModifierAbility(ability),
      implementedConditions: getImplementedConditions(),
      checkConditions: true,
    };
  }

  /**
   * Authoritatively audits a custom bot deck payload (`{ main, reserve, name }`)
   * for Type I deck-building rules and 100% AST compatibility.
   *
   * @param {{ main?: string[], reserve?: string[], name?: string }} deckPayload Raw deck payload.
   * @param {object} [contextOverride] Optional injected context for unit tests.
   * @returns {object} Structured validation result.
   */
  static auditCustomBotDeck(deckPayload, contextOverride = null) {
    if (!deckPayload || !Array.isArray(deckPayload.main)) {
      return {
        valid: false,
        deckName: "",
        sanitizedDeck: null,
        type1Violations: ["Deck payload must include a 'main' card array."],
        missingActions: [],
        unsupportedConditions: [],
        tabletopFallbackCards: [],
        missingCardIds: [],
        incompatibleCount: 0,
        incompatibleCards: [],
      };
    }

    const context = contextOverride || this.createLiveContext();
    const rawMain = deckPayload.main;
    const rawReserve = Array.isArray(deckPayload.reserve) ? deckPayload.reserve : [];

    const resolvedMainIds = [];
    const resolvedReserveIds = [];
    const unresolvedIds = [];

    for (const entry of rawMain) {
      const card = CardRepository.get(entry);
      if (card?.id) {
        resolvedMainIds.push(String(card.id));
      } else {
        unresolvedIds.push(String(entry));
      }
    }
    for (const entry of rawReserve) {
      const card = CardRepository.get(entry);
      if (card?.id) {
        resolvedReserveIds.push(String(card.id));
      } else {
        unresolvedIds.push(String(entry));
      }
    }

    const validation = DeckValidator.validate(resolvedMainIds, resolvedReserveIds, "type_1");
    const type1Violations = DeckValidator.getRuleViolationMessages(validation);
    const astAudit = auditDeckAstCompatibility(
      [...resolvedMainIds, ...resolvedReserveIds],
      context,
    );

    const valid =
      unresolvedIds.length === 0 &&
      type1Violations.length === 0 &&
      astAudit.allCompatible;

    return {
      valid,
      deckName: String(deckPayload.name || "Custom Bot Deck").slice(0, 64),
      sanitizedDeck: valid
        ? { main: resolvedMainIds, reserve: resolvedReserveIds }
        : null,
      type1Violations,
      missingActions: astAudit.missingActions,
      unsupportedConditions: astAudit.unsupportedConditions,
      tabletopFallbackCards: astAudit.tabletopFallbackCards,
      missingCardIds: Array.from(new Set([...unresolvedIds, ...astAudit.missingCardIds])),
      incompatibleCount: astAudit.incompatibleCards.length + unresolvedIds.length,
      incompatibleCards: astAudit.incompatibleCards.slice(0, 10),
    };
  }
}

module.exports = {
  BotDeckAuditService,
  auditCardAstCompatibility,
  auditDeckAstCompatibility,
  getImplementedConditions,
};

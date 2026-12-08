/**
 * @module shared/DeckValidator
 * Provides shared canonical deck validation logic for client (Deck Editor),
 * server (BotDeckAuditService), and bot scripts.
 */

import { DECK_VALIDATION_RULES } from "./deck-validation-rules.js";
import { CardRepository } from "./CardRepository.js";
import {
  evaluateCopyLimits,
  hasCardType,
  isBannedCard,
  isHopperLostSoul,
} from "./rules/Type1DeckRules.js";

/**
 * Normalizes deck input lists (either raw card definitions or DeckEntry structures)
 * into a uniform array of `{ card, quantity }`.
 *
 * @param {Array} input Raw card IDs, card objects, or `{ card, quantity }` entries.
 * @returns {Array<{ card: object | string, quantity: number }>} Normalized deck entries.
 */
function normalizeDeckInput(input) {
  if (!Array.isArray(input)) return [];
  return input.map((item) => {
    const rawCard = item && item.card ? item.card : item;
    const quantity = item && item.card ? (item.quantity || 1) : 1;
    let resolvedCard = rawCard;
    if (typeof rawCard === "string" || typeof rawCard === "number") {
      resolvedCard = CardRepository.get(rawCard) || rawCard;
    }
    return { card: resolvedCard, quantity };
  });
}

/**
 * Calculates the required Lost Souls based on deck size and format formula.
 *
 * @param {number} deckSize Total cards in Main Deck.
 * @param {object} formula Lost Soul formula configuration.
 * @returns {number} Required number of Lost Souls.
 */
function getRequiredLostSouls(deckSize, formula) {
  if (!formula) return 0;
  const extraCards = Math.max(deckSize - formula.baseDeckSize, 0);
  const steps = Math.floor(extraCards / formula.cardsPerAdditionalSoul);
  return formula.baseLostSouls + steps * formula.additionalSoulsPerStep;
}

export class DeckValidator {
  /**
   * Retrieves the rules for a given format ID.
   *
   * @param {string} [formatId] Format identifier (defaults to `type_1`).
   * @returns {object | null} Format rules configuration.
   */
  static getRules(formatId) {
    const format = formatId || DECK_VALIDATION_RULES.defaultFormat;
    const formatConfig = DECK_VALIDATION_RULES.formats[format];
    return formatConfig ? formatConfig.rules : null;
  }

  /**
   * Validates a deck and reserve list against the specified format rules.
   *
   * @param {Array} deckInput Main deck card list.
   * @param {Array} reserveInput Reserve card list.
   * @param {string | null} [formatId=null] Format identifier.
   * @returns {object} Detailed validation results.
   */
  static validate(deckInput, reserveInput, formatId = null) {
    const rules = this.getRules(formatId);
    if (!rules) {
      throw new Error(`Format rules not found for format ID: ${formatId}`);
    }

    const normalizedDeck = normalizeDeckInput(deckInput);
    const normalizedReserve = normalizeDeckInput(reserveInput);
    const combinedEntries = [...normalizedDeck, ...normalizedReserve];
    const siteCityTypes = rules.cardTypeLimits.sitesAndCities?.types || ["Site", "City"];

    let numDeck = 0;
    let numDoms = 0;
    let numCountingSouls = 0;
    let numSitesAndCities = 0;

    for (const entry of normalizedDeck) {
      numDeck += entry.quantity;
      if (hasCardType(entry.card, "Dominant")) numDoms += entry.quantity;
      if (hasCardType(entry.card, "Lost Soul") && !isHopperLostSoul(entry.card)) {
        numCountingSouls += entry.quantity;
      }
      if (siteCityTypes.some((t) => hasCardType(entry.card, t))) {
        numSitesAndCities += entry.quantity;
      }
    }

    let numReserve = 0;
    const disallowedTypes = rules.reserve.disallowedTypes || [];
    let hasDisallowedInReserve = false;

    for (const entry of normalizedReserve) {
      numReserve += entry.quantity;
      if (disallowedTypes.some((type) => hasCardType(entry.card, type))) {
        hasDisallowedInReserve = true;
      }
      if (siteCityTypes.some((t) => hasCardType(entry.card, t))) {
        numSitesAndCities += entry.quantity;
      }
    }

    const bannedCardNames = [];
    for (const entry of combinedEntries) {
      if (isBannedCard(entry.card)) {
        bannedCardNames.push(entry.card.Name || String(entry.card.id || "Unknown"));
      }
    }

    // 1. Deck size validation
    const deckMin = rules.deck.minCards;
    const deckMax = rules.deck.maxCards;
    const isDeckSizeValid = numDeck >= deckMin && (deckMax === null || numDeck <= deckMax);

    // 2. Reserve size & type validation
    const reserveMin = rules.reserve.minCards;
    const reserveMax = rules.reserve.maxCards;
    const isReserveSizeValid =
      numReserve >= reserveMin && (reserveMax === null || numReserve <= reserveMax);
    const isReserveTypesValid = !hasDisallowedInReserve;

    // 3. Lost Souls formula validation (exact match in Type I)
    const lsConfig = rules.cardTypeLimits.lostSoul;
    const requiredSouls = getRequiredLostSouls(numDeck, lsConfig.formula);
    const exactMatch = Boolean(lsConfig.exactMatch);
    const areLostSoulsValid = exactMatch
      ? numCountingSouls === requiredSouls
      : numCountingSouls >= requiredSouls;

    // 4. Dominants limit validation (combined Good + Evil <= counting Lost Souls)
    const maxDomRatio = rules.cardTypeLimits.dominant.maxRatioToLostSouls;
    const maxDomsAllowed = Math.floor(numCountingSouls * maxDomRatio);
    const areDominantsValid = numDoms <= maxDomsAllowed;

    // 5. Sites & Cities limit validation (Main + Reserve <= counting Lost Souls)
    const siteCityRatio = rules.cardTypeLimits.sitesAndCities?.maxRatioToLostSouls ?? 1.0;
    const maxSitesAndCitiesAllowed = Math.floor(numCountingSouls * siteCityRatio);
    const areSitesAndCitiesValid = numSitesAndCities <= maxSitesAndCitiesAllowed;

    // 6. Copy limits across Main + Reserve
    const copyLimits = evaluateCopyLimits(combinedEntries, numDeck, rules.copyLimits);

    // 7. Banned cards check
    const areNoBannedCards = bannedCardNames.length === 0;

    const isValid =
      isDeckSizeValid &&
      isReserveSizeValid &&
      isReserveTypesValid &&
      areDominantsValid &&
      areLostSoulsValid &&
      areSitesAndCitiesValid &&
      copyLimits.isValid &&
      areNoBannedCards;

    return {
      isValid,
      deckSize: {
        current: numDeck,
        min: deckMin,
        max: deckMax,
        isValid: isDeckSizeValid,
      },
      reserveSize: {
        current: numReserve,
        min: reserveMin,
        max: reserveMax,
        isValid: isReserveSizeValid && isReserveTypesValid,
        hasDisallowedTypes: hasDisallowedInReserve,
      },
      dominants: {
        current: numDoms,
        maxAllowed: maxDomsAllowed,
        isValid: areDominantsValid,
      },
      lostSouls: {
        current: numCountingSouls,
        minRequired: requiredSouls,
        required: requiredSouls,
        exactMatch,
        isValid: areLostSoulsValid,
      },
      sitesAndCities: {
        current: numSitesAndCities,
        maxAllowed: maxSitesAndCitiesAllowed,
        isValid: areSitesAndCitiesValid,
      },
      copyLimits,
      bannedCards: {
        cards: bannedCardNames,
        isValid: areNoBannedCards,
      },
    };
  }

  /**
   * Generates human-readable rule violation messages from a validation result object.
   *
   * @param {object} result Validation result returned by `DeckValidator.validate`.
   * @returns {string[]} List of violation message strings.
   */
  static getRuleViolationMessages(result) {
    if (!result || result.isValid) return [];
    const messages = [];

    if (result.deckSize && !result.deckSize.isValid) {
      const { current, min, max } = result.deckSize;
      if (current < min) {
        messages.push(`Deck size: ${current} cards (minimum ${min} required)`);
      } else if (max !== null && current > max) {
        messages.push(`Deck size: ${current} cards (maximum ${max} allowed)`);
      }
    }

    if (result.reserveSize && !result.reserveSize.isValid) {
      const { current, min, max, hasDisallowedTypes } = result.reserveSize;
      if (current < min) {
        messages.push(`Reserve size: ${current} cards (minimum ${min} required)`);
      } else if (max !== null && current > max) {
        messages.push(`Reserve size: ${current} cards (maximum ${max} allowed)`);
      }
      if (hasDisallowedTypes) {
        messages.push("Reserve contains disallowed card types (Dominant or Lost Soul)");
      }
    }

    if (result.lostSouls && !result.lostSouls.isValid) {
      const target = result.lostSouls.required ?? result.lostSouls.minRequired;
      const qualifier = result.lostSouls.exactMatch ? "exactly" : "minimum";
      messages.push(`Lost Souls: ${result.lostSouls.current} (${qualifier} ${target} required)`);
    }

    if (result.dominants && !result.dominants.isValid) {
      messages.push(
        `Dominants: ${result.dominants.current} (maximum ${result.dominants.maxAllowed} allowed)`,
      );
    }

    if (result.sitesAndCities && !result.sitesAndCities.isValid) {
      messages.push(
        `Sites & Cities: ${result.sitesAndCities.current} (maximum ${result.sitesAndCities.maxAllowed} allowed)`,
      );
    }

    if (result.copyLimits && !result.copyLimits.isValid) {
      for (const v of result.copyLimits.violations || []) {
        messages.push(`Copy limit exceeded for '${v.name}': ${v.count} (maximum ${v.maxAllowed} allowed)`);
      }
    }

    if (result.bannedCards && !result.bannedCards.isValid) {
      messages.push(`Banned cards not allowed: ${(result.bannedCards.cards || []).join(", ")}`);
    }

    return messages;
  }
}

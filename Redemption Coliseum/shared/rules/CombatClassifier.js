/**
 * @module shared/rules/CombatClassifier
 * Card classification and brigade matching utility for game rules.
 */

import { CARD_TYPES, ALIGNMENTS } from "../card-constants.js";
import { ZONES } from "../zones.js";
import { resolveActiveSideIndex } from "../sideResolution.js";

const GOOD_ENHANCEMENT_TOKENS = new Set([CARD_TYPES.GE.toLowerCase(), "good enhancement", "covenant"]);
const EVIL_ENHANCEMENT_TOKENS = new Set([CARD_TYPES.EE.toLowerCase(), "evil enhancement", "curse"]);
const HERO_TOKENS = new Set([CARD_TYPES.HERO.toLowerCase(), "hero token", "good character"]);
const EVIL_CHAR_TOKENS = new Set([CARD_TYPES.EC.toLowerCase(), "ec", "evil character token"]);

const GOOD_BRIGADE_NAMES = Object.freeze([
  "blue",
  "clay",
  "gold",
  "green",
  "purple",
  "red",
  "silver",
  "teal",
  "white",
]);

const EVIL_BRIGADE_NAMES = Object.freeze([
  "black",
  "brown",
  "crimson",
  "gold",
  "gray",
  "orange",
  "pale green",
]);

/**
 * Normalizes type or alignment values to lowercase string.
 * @param {string|string[]} val
 * @returns {string}
 */
function _normalize(val) {
  if (Array.isArray(val)) return val.join(" ").toLowerCase();
  return typeof val === "string" ? val.toLowerCase() : "";
}

/**
 * Splits slash-delimited or array-valued type/alignment fields into normalized tokens.
 * @param {string|string[]} val
 * @returns {string[]}
 */
function _tokenize(val) {
  const list = Array.isArray(val) ? val : (typeof val === "string" ? [val] : []);
  return list
    .flatMap((entry) => String(entry || "").split("/"))
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
}

function _resolveEffectiveSideFields(card) {
  if (!card) return { type: "", alignment: "" };
  const hasExplicitSide = Boolean(
    card.inGameType ||
    card.inGameAlignment ||
    card.isFlipped ||
    card.currentSide !== undefined
  );
  if (hasExplicitSide && Array.isArray(card.sides) && card.sides.length > 1) {
    const activeSide = card.sides[resolveActiveSideIndex(card, card.sides)];
    if (activeSide) {
      return {
        type: card.inGameType || activeSide.Type || card.Type || "",
        alignment: card.inGameAlignment || activeSide.Alignment || card.Alignment || "",
      };
    }
  }
  return {
    type: card.inGameType || card.Type || "",
    alignment: card.inGameAlignment || card.Alignment || "",
  };
}

/**
 * Evaluates whether a card has an explicit enhancement type or generic alignment-based enhancement match.
 * @param {object} card
 * @param {Set<string>} targetTokens
 * @param {Set<string>} otherSideTokens
 * @param {string} targetAlignment
 * @returns {boolean}
 */
function _matchesEnhancement(card, targetTokens, otherSideTokens, targetAlignment) {
  if (!card) return false;
  const { type, alignment } = _resolveEffectiveSideFields(card);
  const typeTokens = _tokenize(type);
  if (typeTokens.some((t) => targetTokens.has(t))) return true;
  if (
    typeTokens.some(
      (t) => otherSideTokens.has(t) || HERO_TOKENS.has(t) || EVIL_CHAR_TOKENS.has(t)
    )
  ) {
    return false;
  }
  const alignTokens = _tokenize(alignment);
  return (
    alignTokens.includes(targetAlignment) &&
    Boolean(card.IsEnhancement || typeTokens.some((t) => t.includes("enhancement")))
  );
}

export class CombatClassifier {
  static isDominant(card) {
    if (!card) return false;
    const inGameType = _normalize(card.inGameType || card.Type);
    const identifier = _normalize(card.Identifier);
    const cardClass = _normalize(card.Class);
    return inGameType.includes("dominant") || identifier.includes("dominant") || cardClass.includes("dominant");
  }

  /**
   * Checks whether a card (typically an Enhancement) has an `interrupt` or `negate` ability,
   * ignoring protective modifiers like "Cannot be interrupted" or "Cannot be negated".
   *
   * @param {object} card Card state or data object.
   * @returns {boolean} True if the card has an interrupt or negate effect.
   */
  static hasInterruptOrNegateAbility(card) {
    if (!card) return false;
    const astAbilities = Array.isArray(card._testAbilities)
      ? card._testAbilities
      : (Array.isArray(card.abilities) ? card.abilities : null);
    if (astAbilities) {
      for (const ab of astAbilities) {
        const steps = [
          ...(Array.isArray(ab?.costs) ? ab.costs : []),
          ...(Array.isArray(ab?.effects) ? ab.effects : []),
        ];
        if (steps.some((s) => s?.action === "interrupt" || s?.action === "negate")) {
          return true;
        }
      }
      return false;
    }

    const rawText = String(card.SpecialAbility || card.specialAbility || "").trim();
    if (!rawText) return false;
    // Strip self-protection clauses ("cannot be interrupted/negated/prevented", "may not be ...")
    // so cards that are merely CBI/CBN without an interrupt/negate effect are not misclassified.
    const cleaned = rawText.replace(
      /\b(?:cannot|can\s*not|may\s+not)\s+be\s+(?:prevented|interrupted|negated)(?:\s*(?:,|or|and)\s*(?:prevented|interrupted|negated))*/gi,
      ""
    );
    return /\b(?:interrupt|interrupts|negate|negates)\b/i.test(cleaned);
  }

  static isGoodEnhancement(card) {
    return _matchesEnhancement(card, GOOD_ENHANCEMENT_TOKENS, EVIL_ENHANCEMENT_TOKENS, ALIGNMENTS.GOOD.toLowerCase());
  }

  static isEvilEnhancement(card) {
    return _matchesEnhancement(card, EVIL_ENHANCEMENT_TOKENS, GOOD_ENHANCEMENT_TOKENS, ALIGNMENTS.EVIL.toLowerCase());
  }

  static isHero(card) {
    if (!card) return false;
    const { type, alignment } = _resolveEffectiveSideFields(card);
    const typeTokens = _tokenize(type);
    if (typeTokens.some((t) => HERO_TOKENS.has(t))) return true;
    if (this.isGoodEnhancement(card) || this.isEvilEnhancement(card)) return false;
    const alignTokens = _tokenize(alignment);
    return alignTokens.includes(ALIGNMENTS.GOOD.toLowerCase()) && Boolean(card.IsCharacter || typeTokens.some((t) => t.includes("character")));
  }

  static isEvilCharacter(card) {
    if (!card) return false;
    const { type, alignment } = _resolveEffectiveSideFields(card);
    const typeTokens = _tokenize(type);
    if (typeTokens.some((t) => EVIL_CHAR_TOKENS.has(t))) return true;
    if (this.isGoodEnhancement(card) || this.isEvilEnhancement(card)) return false;
    const alignTokens = _tokenize(alignment);
    return alignTokens.includes(ALIGNMENTS.EVIL.toLowerCase()) && Boolean(card.IsCharacter || typeTokens.some((t) => t.includes("character")));
  }

  static getBrigades(card) {
    if (!card) return [];
    const hasExplicitSide = Boolean(
      card.inGameAlignment ||
      card.inGameType ||
      card.isFlipped ||
      card.currentSide !== undefined ||
      card.zone === ZONES.BATTLEFIELD ||
      card.zone === ZONES.TERRITORY
    );
    if (Array.isArray(card.sides) && card.sides.length > 0 && hasExplicitSide) {
      const activeSide = card.sides[resolveActiveSideIndex(card, card.sides)];
      if (activeSide && (activeSide.Brigade || activeSide.Brigades)) {
        const sideRaw = activeSide.Brigade || activeSide.Brigades;
        return (Array.isArray(sideRaw) ? sideRaw : [sideRaw])
          .flatMap((b) => (typeof b === "string" ? b.split("/") : []))
          .map((b) => b.trim().toLowerCase()).filter(Boolean);
      }
    }
    const raw = card.Brigade || card.Brigades || [];
    const list = Array.isArray(raw) ? raw : (typeof raw === "string" ? raw.split("/") : []);
    return list.flatMap((b) => (typeof b === "string" ? b.split("/") : [])).map((b) => b.trim().toLowerCase()).filter(Boolean);
  }

  /**
   * Returns effective brigades for `card`, expanding `"multi"` (or `"multi good"` / `"multi evil"`)
   * to all brigades of the card's alignment (Good or Evil) per Redemption rules.
   *
   * @param {object} card Card object.
   * @returns {string[]} Effective lowercase brigade names.
   */
  static getEffectiveBrigades(card) {
    const raw = this.getBrigades(card);
    if (raw.length === 0) return [];
    const hasMulti = raw.some((b) => b === "multi" || b === "multi good" || b === "multi evil");
    if (!hasMulti) return raw;

    const expanded = new Set(raw);
    const { alignment } = _resolveEffectiveSideFields(card);
    const alignTokens = _tokenize(alignment);
    const isGood =
      raw.includes("multi good") ||
      alignTokens.includes(ALIGNMENTS.GOOD.toLowerCase()) ||
      this.isHero(card) ||
      this.isGoodEnhancement(card);
    const isEvil =
      raw.includes("multi evil") ||
      alignTokens.includes(ALIGNMENTS.EVIL.toLowerCase()) ||
      this.isEvilCharacter(card) ||
      this.isEvilEnhancement(card);

    if (isGood) {
      for (const b of GOOD_BRIGADE_NAMES) expanded.add(b);
    }
    if (isEvil) {
      for (const b of EVIL_BRIGADE_NAMES) expanded.add(b);
    }
    return Array.from(expanded);
  }

  /**
   * Checks whether `card` matches any of the requested brigade names,
   * accounting for `"Multi"` representing all brigades of the card's alignment.
   *
   * @param {object} card Card object.
   * @param {string|string[]} expectedBrigades Expected brigade name(s).
   * @returns {boolean} True if at least one brigade matches.
   */
  static matchesBrigades(card, expectedBrigades) {
    const targets = (Array.isArray(expectedBrigades) ? expectedBrigades : [expectedBrigades])
      .map((b) => String(b || "").trim().toLowerCase())
      .filter(Boolean);
    if (targets.length === 0) return true;

    const effective = this.getEffectiveBrigades(card);
    if (effective.length === 0) return false;
    if (targets.some((b) => effective.includes(b))) return true;

    // Fallback for minimal alignment-less mock cards carrying bare "multi"
    const onlyUnalignedMulti =
      effective.includes("multi") &&
      !GOOD_BRIGADE_NAMES.some((b) => effective.includes(b)) &&
      !EVIL_BRIGADE_NAMES.some((b) => effective.includes(b));
    return onlyUnalignedMulti;
  }

  static canEnhancementMatchCharacter(enhancementCard, characterCard) {
    if (!enhancementCard || !characterCard) return false;
    // REG v11.1.0 Use Other Enhancements: allows non-matching brigades of the SAME alignment
    if (this._matchesUseOtherEnhancements(characterCard, enhancementCard)) return true;
    const rawEnhBrigades = this.getBrigades(enhancementCard);
    const rawCharBrigades = this.getBrigades(characterCard);
    if (rawEnhBrigades.length === 0 || rawCharBrigades.length === 0) return true;

    const enhIsGood = this.isGoodEnhancement(enhancementCard);
    const enhIsEvil = this.isEvilEnhancement(enhancementCard);
    const charIsGood = this.isHero(characterCard);
    const charIsEvil = this.isEvilCharacter(characterCard);
    if ((enhIsGood && charIsEvil && !charIsGood) || (enhIsEvil && charIsGood && !charIsEvil)) {
      return false;
    }

    if (rawEnhBrigades.length > 1) return true;

    const enhBrigades = this.getEffectiveBrigades(enhancementCard);
    const charBrigades = this.getEffectiveBrigades(characterCard);
    if (enhBrigades.some((b) => charBrigades.includes(b))) return true;

    // Fallback for minimal alignment-less mock cards carrying bare "multi"
    const enhUnalignedMulti =
      enhBrigades.includes("multi") &&
      !GOOD_BRIGADE_NAMES.some((b) => enhBrigades.includes(b)) &&
      !EVIL_BRIGADE_NAMES.some((b) => enhBrigades.includes(b));
    const charUnalignedMulti =
      charBrigades.includes("multi") &&
      !GOOD_BRIGADE_NAMES.some((b) => charBrigades.includes(b)) &&
      !EVIL_BRIGADE_NAMES.some((b) => charBrigades.includes(b));
    return enhUnalignedMulti || charUnalignedMulti;
  }

  /**
   * Checks whether `characterCard` has an active `use other enhancements` grant permitting
   * `enhancementCard` (REG forbids crossing alignment via Use Other Enhancements).
   *
   * @param {object} characterCard Target character card.
   * @param {object} enhancementCard Enhancement being played or checked.
   * @returns {boolean} True if permitted by an active grant.
   */
  static _matchesUseOtherEnhancements(characterCard, enhancementCard) {
    const grants = characterCard?._useOtherEnhancements;
    if (!Array.isArray(grants) || grants.length === 0) return false;
    const enhIsGood = this.isGoodEnhancement(enhancementCard);
    const enhIsEvil = this.isEvilEnhancement(enhancementCard);
    const charIsGood = this.isHero(characterCard);
    const charIsEvil = this.isEvilCharacter(characterCard);
    if ((enhIsGood && charIsEvil && !charIsGood) || (enhIsEvil && charIsGood && !charIsEvil)) {
      return false;
    }

    const enhBrigades = this.getBrigades(enhancementCard);
    const enhText = `${enhancementCard.Name || ""} ${enhancementCard.Class || ""} ${enhancementCard.Reference || ""} ${enhancementCard.Identifier || ""}`.toLowerCase();

    return grants.some((grant) => {
      if (!grant) return false;
      if (grant.any === true) return true;
      if (Array.isArray(grant.brigades) && grant.brigades.length > 0) {
        const lower = grant.brigades.map((b) => String(b).toLowerCase());
        if (lower.includes("any") || enhBrigades.some((b) => lower.includes(b))) return true;
      }
      if (Array.isArray(grant.classes) && grant.classes.length > 0) {
        if (grant.classes.some((cl) => enhText.includes(String(cl).toLowerCase()))) return true;
      }
      if (Array.isArray(grant.references) && grant.references.length > 0) {
        if (grant.references.some((ref) => enhText.includes(String(ref).toLowerCase()))) return true;
      }
      if (Array.isArray(grant.identifiers) && grant.identifiers.length > 0) {
        if (grant.identifiers.some((id) => enhText.includes(String(id).toLowerCase()))) return true;
      }
      return false;
    });
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { CombatClassifier };
}

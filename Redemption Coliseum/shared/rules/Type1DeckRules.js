/**
 * @module shared/rules/Type1DeckRules
 * Pure helper functions enforcing official Redemption Type I Deck Building Rules
 * (exact Lost Soul table, Hopper exclusion, copy limits, Sites/Cities, and Banned check).
 */

const VANILLA_MAX_COPY_TYPES = new Set([
  "Hero",
  "Evil Character",
  "Good Enhancement",
  "Evil Enhancement",
  "Enhancement",
]);

/**
 * Checks whether a card matches a given Type label.
 *
 * @param {object} card Normalized card object.
 * @param {string} type Expected type string.
 * @returns {boolean} True if card has the specified type.
 */
export function hasCardType(card, type) {
  if (!card || !card.Type) return false;
  if (Array.isArray(card.Type)) {
    return card.Type.includes(type);
  }
  return typeof card.Type === "string" && card.Type.includes(type);
}

/**
 * Determines whether a card has a non-empty Special Ability or Star Ability.
 *
 * @param {object} card Card definition.
 * @returns {boolean} True when the card has an ability text.
 */
export function hasSpecialAbilityText(card) {
  if (!card || typeof card !== "object") return false;
  const special = String(card.SpecialAbility || "").trim();
  const star = String(card.StarAbility || "").trim();
  const isEmpty = (val) => val === "" || val === "-" || val.toLowerCase() === "none";
  return !isEmpty(special) || !isEmpty(star);
}

/**
 * Checks whether a Lost Soul is the "Hopper" Lost Soul, which does not count
 * towards Type I Lost Soul deck-building requirements.
 *
 * @param {object} card Card definition.
 * @returns {boolean} True if this card is a Hopper Lost Soul.
 */
export function isHopperLostSoul(card) {
  if (!hasCardType(card, "Lost Soul")) return false;
  const name = String(card.Name || "");
  const sa = String(card.SpecialAbility || "");
  return /\bhopper\b/i.test(name) || /does not count toward/i.test(sa);
}

/**
 * Checks whether a card has more than one brigade at face value.
 *
 * @param {object} card Card definition.
 * @returns {boolean} True if the card is multi-brigade.
 */
export function isMultiBrigadeCard(card) {
  if (!card || !card.Brigade) return false;
  const rawList = Array.isArray(card.Brigade)
    ? card.Brigade
    : String(card.Brigade).split(/[\/,]/);
  const brigades = rawList
    .map((b) => String(b || "").trim())
    .filter((b) => b !== "" && b.toLowerCase() !== "none" && b !== "-");
  if (brigades.length > 1) return true;
  return brigades.some((b) => b.toLowerCase() === "multi");
}

/**
 * Checks whether a card is marked Banned in catalog legality metadata.
 *
 * @param {object} card Card definition.
 * @returns {boolean} True if banned.
 */
export function isBannedCard(card) {
  if (!card || typeof card !== "object") return false;
  return String(card.Legality || "").trim().toLowerCase() === "banned";
}

/**
 * Normalizes a card name for copy-limit grouping across multiple set versions.
 *
 * @param {string} name Raw card name.
 * @returns {string} Normalized base name.
 */
export function normalizeBaseCardName(name) {
  return String(name || "")
    .replace(/\s*(\([^)]*\)|\[[^\]]*\])/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function isGenericCharacterWithArt(card) {
  const isChar = hasCardType(card, "Hero") || hasCardType(card, "Evil Character");
  if (!isChar) return false;
  const identifiers = `${card.Identifiers || ""} ${card.Class || ""}`;
  return /\bgeneric\b/i.test(identifiers) && Boolean(card.ImageFile);
}

function getCopyLimitGroupKey(card) {
  if (hasCardType(card, "Lost Soul") && hasSpecialAbilityText(card)) {
    const normAbility = String(card.SpecialAbility || "").replace(/\s+/g, " ").trim().toLowerCase();
    return `ls:${normAbility || String(card.Name || "").toLowerCase()}`;
  }
  const baseName = normalizeBaseCardName(card.Name || card.id || "");
  if (hasSpecialAbilityText(card) && isGenericCharacterWithArt(card)) {
    return `${baseName}::art:${String(card.ImageFile).trim().toLowerCase()}`;
  }
  return baseName;
}

function resolveMaxCopiesAllowed(card, mainDeckSize, copyLimits) {
  if (hasCardType(card, "Lost Soul")) {
    return hasSpecialAbilityText(card) ? copyLimits.maxSpecialLostSoul : Infinity;
  }
  if (hasCardType(card, "Dominant")) {
    return copyLimits.maxDominant;
  }
  if (isMultiBrigadeCard(card)) {
    return copyLimits.maxMultiBrigade;
  }
  if (hasSpecialAbilityText(card)) {
    return Math.max(1, Math.floor(mainDeckSize / copyLimits.specialAbilityPerCards));
  }
  const types = Array.isArray(card.Type) ? card.Type : [card.Type];
  if (types.some((t) => VANILLA_MAX_COPY_TYPES.has(t))) {
    return copyLimits.maxVanillaSingleBrigade;
  }
  return Math.max(1, Math.floor(mainDeckSize / copyLimits.specialAbilityPerCards));
}

/**
 * Evaluates Type I copy limits across combined deck entries (Main + Reserve).
 *
 * @param {Array<{ card: object, quantity: number }>} combinedEntries Normalized entries.
 * @param {number} mainDeckSize Total cards in the Main Deck (used for per-50 calculation).
 * @param {object} copyLimits Copy-limit config from `DECK_VALIDATION_RULES`.
 * @returns {{ isValid: boolean, violations: Array<{ name: string, count: number, maxAllowed: number }> }}
 */
export function evaluateCopyLimits(combinedEntries, mainDeckSize, copyLimits) {
  if (!copyLimits) {
    return { isValid: true, violations: [] };
  }

  const groups = new Map();
  for (const entry of combinedEntries) {
    const card = entry?.card;
    if (!card || typeof card !== "object") continue;

    const maxAllowed = resolveMaxCopiesAllowed(card, mainDeckSize, copyLimits);
    if (!Number.isFinite(maxAllowed)) continue;

    const key = getCopyLimitGroupKey(card);
    if (!key) continue;

    const existing = groups.get(key);
    if (existing) {
      existing.count += entry.quantity;
      existing.maxAllowed = Math.min(existing.maxAllowed, maxAllowed);
    } else {
      groups.set(key, {
        name: card.Name || String(card.id || key),
        count: entry.quantity,
        maxAllowed,
      });
    }
  }

  const violations = [];
  for (const group of groups.values()) {
    if (group.count > group.maxAllowed) {
      violations.push(group);
    }
  }

  return {
    isValid: violations.length === 0,
    violations,
  };
}

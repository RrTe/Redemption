// shared/cardHierarchy.js
const { normalizeTypeName, resolveActiveSideIndex: _resolveActiveSideIndexBase } = require("./sideResolution");

let hierarchyData;
try {
  hierarchyData = require("./cardHierarchy.json");
} catch (_e) {
  // ESM or web fallback
  hierarchyData = { card_types: [], type_groups: {}, type_is_a: {}, genders: [] };
}

/**
 * Expands a target group name into its constituent base types.
 *
 * @param {string} groupName Target group name (e.g. "character", "enhancement", "city").
 * @returns {string[]} List of base card types belonging to the group, or empty array.
 */
function expandTypeGroup(groupName) {
  const norm = normalizeTypeName(groupName);
  for (const [key, members] of Object.entries(hierarchyData.type_groups || {})) {
    if (normalizeTypeName(key) === norm) {
      return members;
    }
  }
  return [];
}

/**
 * Evaluates whether a card type matches a target type according to REG taxonomy.
 *
 * @param {string|string[]} cardTypes Single card type or list of card types.
 * @param {string} targetType Canonical AST target type string.
 * @returns {boolean} True if the card type satisfies the target requirement.
 */
function matchesCardType(cardTypes, targetType) {
  if (!targetType) return true;
  const targetNorm = normalizeTypeName(targetType);
  if (targetNorm === "card" || targetNorm === "any" || targetNorm === "all") {
    return true;
  }

  const types = Array.isArray(cardTypes)
    ? cardTypes
    : String(cardTypes || "").split("/").map((t) => t.trim()).filter(Boolean);

  const groupMembers = expandTypeGroup(targetType).map(normalizeTypeName);

  for (const rawType of types) {
    const cardNorm = normalizeTypeName(rawType);
    if (!cardNorm) continue;

    // 1. Direct match
    if (cardNorm === targetNorm) {
      return true;
    }

    // 2. Target is a group term (e.g. target is "character" and card is "Hero")
    if (groupMembers.includes(cardNorm)) {
      return true;
    }

    // 3. Card type inherits secondary types via type_is_a (e.g. Covenant is an Artifact and GE)
    for (const [subType, parents] of Object.entries(hierarchyData.type_is_a || {})) {
      if (normalizeTypeName(subType) === cardNorm) {
        for (const parent of parents) {
          const parentNorm = normalizeTypeName(parent);
          if (parentNorm === targetNorm || groupMembers.includes(parentNorm)) {
            return true;
          }
        }
      }
    }
  }

  return false;
}

/**
 * Checks whether a target type string represents a known base card type or group.
 *
 * @param {string} targetType Canonical AST target type string.
 * @returns {boolean} True if targetType is a recognized base card type in the taxonomy.
 */
function isBaseCardType(targetType) {
  if (!targetType) return false;
  const targetNorm = normalizeTypeName(targetType);
  if (targetNorm === "card" || targetNorm === "any" || targetNorm === "all") return true;
  if ((hierarchyData.card_types || []).some((t) => normalizeTypeName(t) === targetNorm)) return true;
  if (Object.keys(hierarchyData.type_groups || {}).some((k) => normalizeTypeName(k) === targetNorm)) return true;
  if (Object.keys(hierarchyData.type_is_a || {}).some((k) => normalizeTypeName(k) === targetNorm)) return true;
  return false;
}

/**
 * Evaluates whether a card satisfies a subtype, descriptor, classification, or identifier filter.
 *
 * @param {object} card Card instance or card data object.
 * @param {string} subtype Subtype / descriptor to test (e.g. "animal", "priest", "giant").
 * @returns {boolean} True if the card possesses the subtype or identifier.
 */
function matchesCardSubtype(card, subtype) {
  if (!card || !subtype) return false;
  const needle = String(subtype).toLowerCase().trim();
  if (!needle) return false;

  let ordirList = card.ORDIR;

  if (card.templateId) {
    try {
      const { CardRepository } = require("./CardRepository");
      const dbCard = CardRepository.getById(card.templateId) || CardRepository.get(card.templateId);
      if (dbCard) {
        if (!ordirList || ordirList.length === 0) ordirList = dbCard.ORDIR;
      }
    } catch (_e) {}
  }

  // Dual card in play: use active side ORDIR if available
  const isInPlay =
    card.zone === "battle" ||
    card.zone === "territory" ||
    card.zone === "battlefield" ||
    card.zone === "artifact" ||
    card.zone === "set_aside" ||
    card.zone === "land_of_bondage";
  if (isInPlay && Array.isArray(card.sides) && card.sides.length > 1) {
    const activeSideIndex = resolveActiveSideIndex(card, card.sides);
    const side = card.sides[activeSideIndex];
    if (side && Array.isArray(side.ORDIR) && side.ORDIR.length > 0) {
      ordirList = side.ORDIR;
    }
  }

  // 1. Strict ORDIR array matching (case-insensitive exact entry match; no card-name fallback)
  if (Array.isArray(ordirList)) {
    for (const item of ordirList) {
      if (String(item || "").trim().toLowerCase() === needle) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Evaluates whether a card satisfies an alignment-qualified enhancement target via `cardHierarchy.type_is_a`
 * (e.g., Covenant IS-A GE -> matches `target_type: "enhancement", alignment: "good"`;
 * Curse IS-A EE -> matches `target_type: "enhancement", alignment: "evil"`).
 *
 * @param {string|string[]} cardTypes Card type(s) to evaluate.
 * @param {string} targetType AST target_type string.
 * @param {string} requiredAlignment AST alignment string ("good" | "evil").
 * @returns {boolean} True when type hierarchy implies the requested enhancement alignment.
 */
function matchesEnhancementAlignmentViaHierarchy(cardTypes, targetType, requiredAlignment) {
  if (!cardTypes || !targetType || !requiredAlignment) return false;
  if (normalizeTypeName(targetType) !== "enhancement") return false;
  const alignNorm = String(requiredAlignment).trim().toLowerCase();
  if (alignNorm === "good") {
    return matchesCardType(cardTypes, "GE");
  }
  if (alignNorm === "evil") {
    return matchesCardType(cardTypes, "EE");
  }
  return false;
}

/**
 * Checks whether a card satisfies a target_type requirement.
 * Handles canonical base card types (Hero, Evil Character, etc.) via matchesCardType,
 * and character subtypes / descriptors (animal, priest, warrior, etc.) via matchesCardSubtype.
 *
 * @param {object} card Card instance or card definition.
 * @param {string} targetType Target type from AST (e.g. "animal", "hero", "priest").
 * @param {string|string[]} [activeType] Active card type(s) if known.
 * @returns {boolean} True if card satisfies the target type.
 */
function matchesTargetType(card, targetType, activeType) {
  if (!targetType) return true;
  const rawType = String(targetType).toLowerCase().trim();
  if (!rawType) return true;

  const currentType = activeType !== undefined && activeType !== null
    ? activeType
    : (card.inGameType || card.Type || "");

  // 1. Direct or hierarchical base type match
  if (matchesCardType(currentType, rawType)) {
    return true;
  }

  // 2. If targetType is a known base card type or group, do not fall back to descriptor/name matching
  if (isBaseCardType(rawType)) {
    return false;
  }

  // 3. Match as a subtype, descriptor, classification, or identifier
  return matchesCardSubtype(card, rawType);
}

/**
 * Checks whether a single side type represents a Character card type eligible to carry Gender.
 * Covers Hero, Evil Character, Character, Hero Token, Evil Character Token, and DAC.
 *
 * @param {string|string[]} sideType Side or card type string.
 * @returns {boolean} True if the type belongs to the Character hierarchy (including DAC).
 */
function isCharacterSideType(sideType) {
  if (!sideType || (Array.isArray(sideType) && sideType.length === 0)) return false;
  if (matchesCardType(sideType, "character")) return true;
  const types = Array.isArray(sideType)
    ? sideType
    : String(sideType).split("/").map((t) => t.trim()).filter(Boolean);
  return types.some((t) => normalizeTypeName(t) === "dac");
}

/**
 * Returns the canonical character-side gender values defined in cardHierarchy.json.
 *
 * @returns {string[]} Valid lowercase gender identifiers.
 */
function getValidCardGenders() {
  return Array.isArray(hierarchyData.genders) ? hierarchyData.genders : [];
}

/**
 * Resolves the active side index (0 = top, 1 = bottom) for a single- or dual-sided card
 * using inGameType, inGameAlignment, and isFlipped state.
 *
 * @param {object} card Card instance or normalized card data.
 * @param {Array<object>} [sidesInput] Optional explicit array of normalized sides.
 * @returns {number} Active side index (defaults to 0).
 */
function resolveActiveSideIndex(card, sidesInput) {
  return _resolveActiveSideIndexBase(card, sidesInput, matchesCardType);
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    cardHierarchy: hierarchyData,
    expandTypeGroup,
    matchesCardType,
    isBaseCardType,
    matchesCardSubtype,
    matchesEnhancementAlignmentViaHierarchy,
    matchesTargetType,
    isCharacterSideType,
    getValidCardGenders,
    resolveActiveSideIndex,
  };
}


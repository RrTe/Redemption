// server/src/utils/targetVerificationHelper.js
const { ZONES } = require("../../../shared/zones");

const HIDDEN_SOURCE_ZONES = new Set([ZONES.HAND, ZONES.DECK, ZONES.RESERVE]);

const SPECIFIC_ARRAY_FIELDS = [
  "brigades",
  "classes",
  "identifiers",
  "references",
  "card_titles",
  "target_card_ids",
  "stat_filters",
  "state_filters",
  "relative_filters",
  "ability_target_actions",
  "exclude_ability_actions",
  "ability_text_contains",
  "any_of",
];

const SPECIFIC_SCALAR_FIELDS = [
  "alignment",
  "testament",
  "gender",
  "is_star",
  "is_meek",
  "is_generic",
  "is_human",
  "is_gospel",
  "is_cloud",
];

/**
 * Returns true if an AST target selector specifies any concrete filtering criteria
 * beyond an unfiltered card selection (triggering REG verification/reveal rules).
 *
 * @param {object|null|undefined} targetDef AST target selector object.
 * @returns {boolean} True when specific target filters are present.
 */
function hasSpecificTargetFilter(targetDef) {
  if (!targetDef || typeof targetDef !== "object") return false;

  const targetType = String(targetDef.target_type || "").toLowerCase().trim();
  if (targetType && targetType !== "card" && targetType !== "any") {
    return true;
  }

  for (const field of SPECIFIC_ARRAY_FIELDS) {
    if (Array.isArray(targetDef[field]) && targetDef[field].length > 0) {
      return true;
    }
  }

  for (const field of SPECIFIC_SCALAR_FIELDS) {
    const val = targetDef[field];
    if (typeof val === "boolean") return true;
    if (typeof val === "string" && val.trim() !== "") return true;
  }

  return false;
}

/**
 * Returns true if the card is publicly revealed or known to both players through
 * an active visibility session (e.g., an opponent `look` on hand or `reveal`).
 *
 * @param {object|null} room Active GameRoom.
 * @param {object|null} card Target card instance.
 * @returns {boolean} True when both players know the card's identity.
 */
function isCardPubliclyOrMutuallyKnown(room, card) {
  if (!card) return false;
  if (card.isRevealed === true) return true;
  if (room?.state?.revealedCards?.some?.((c) => c.id === card.id)) return true;

  const rawSessions = room?._visibilitySessions;
  if (!rawSessions) return false;
  const sessions =
    rawSessions instanceof Map
      ? Array.from(rawSessions.values())
      : (Array.isArray(rawSessions) ? rawSessions : Object.values(rawSessions));

  const cardOwnerId = card.controllerId || card.ownerId || "";
  for (const session of sessions) {
    if (!session || !Array.isArray(session.cardIds) || !session.cardIds.includes(card.id)) continue;
    if (session.mode === "reveal") return true;
    if (session.mode === "look" && session.viewerId && cardOwnerId && session.viewerId !== cardOwnerId) {
      return true;
    }
  }

  return false;
}

/**
 * Determines whether moving `card` out of `fromZone` must verify and log the real
 * card name in the Chronicle instead of anonymizing it.
 *
 * @param {object|null} room Active GameRoom.
 * @param {object|null} card Card being moved.
 * @param {string} fromZone Source zone.
 * @param {object|null} targetDef AST target selector.
 * @returns {boolean} True if the card must be revealed/verified in the Chronicle log.
 */
function shouldRevealCardInLog(room, card, fromZone, targetDef) {
  if (!HIDDEN_SOURCE_ZONES.has(fromZone)) return false;
  return hasSpecificTargetFilter(targetDef) || isCardPubliclyOrMutuallyKnown(room, card);
}

module.exports = {
  HIDDEN_SOURCE_ZONES,
  hasSpecificTargetFilter,
  isCardPubliclyOrMutuallyKnown,
  shouldRevealCardInLog,
};

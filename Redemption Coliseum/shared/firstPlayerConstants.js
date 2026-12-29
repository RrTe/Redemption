// shared/firstPlayerConstants.js

/**
 * Supported starting-player determination methods in Standard Mode.
 */
export const FIRST_PLAYER_METHODS = /** @type {const} */ ({
  DICE: "dice",
  COIN: "coin",
  RPS: "rps",
  RARITY_DRAW: "rarity_draw",
  AUTO: "auto",
});

/**
 * Ordered list of supported starting-player determination methods.
 */
export const FIRST_PLAYER_METHOD_LIST = /** @type {const} */ ([
  FIRST_PLAYER_METHODS.DICE,
  FIRST_PLAYER_METHODS.COIN,
  FIRST_PLAYER_METHODS.RPS,
  FIRST_PLAYER_METHODS.RARITY_DRAW,
  FIRST_PLAYER_METHODS.AUTO,
]);

/**
 * Default determination method (Dice Roll).
 */
export const DEFAULT_FIRST_PLAYER_METHOD = FIRST_PLAYER_METHODS.DICE;

/**
 * Winner turn-order choices ("Go First" vs "Go Second").
 */
export const FIRST_PLAYER_CHOICES = /** @type {const} */ ({
  FIRST: "first",
  SECOND: "second",
});

/**
 * Coin flip faces.
 */
export const COIN_FACES = /** @type {const} */ ({
  HEADS: "heads",
  TAILS: "tails",
});

/**
 * Rock-Paper-Scissors throws.
 */
export const RPS_THROWS = /** @type {const} */ ({
  ROCK: "rock",
  PAPER: "paper",
  SCISSORS: "scissors",
});

/**
 * Canonical 4-tier Rarity Draw hierarchy (Common < Uncommon < Rare < Ultra Rare).
 */
export const RARITY_DRAW_TIERS = Object.freeze({
  COMMON: Object.freeze({ key: "common", rank: 1 }),
  UNCOMMON: Object.freeze({ key: "uncommon", rank: 2 }),
  RARE: Object.freeze({ key: "rare", rank: 3 }),
  ULTRA_RARE: Object.freeze({ key: "ultra_rare", rank: 4 }),
});

/**
 *Ordered list of Rarity Draw tier descriptors from lowest to highest rank.
 */
export const RARITY_DRAW_TIER_LIST = Object.freeze([
  RARITY_DRAW_TIERS.COMMON,
  RARITY_DRAW_TIERS.UNCOMMON,
  RARITY_DRAW_TIERS.RARE,
  RARITY_DRAW_TIERS.ULTRA_RARE,
]);

/**
 * Validates and normalizes a raw determination method identifier.
 *
 * @param {string | undefined | null} rawMethod Candidate method key.
 * @returns {"dice" | "coin" | "rps" | "rarity_draw" | "auto"} Validated method key.
 */
export function normalizeFirstPlayerMethod(rawMethod) {
  const norm = String(rawMethod || "").trim().toLowerCase();
  if (FIRST_PLAYER_METHOD_LIST.includes(/** @type {any} */ (norm))) {
    return /** @type {"dice" | "coin" | "rps" | "rarity_draw" | "auto"} */ (norm);
  }
  return DEFAULT_FIRST_PLAYER_METHOD;
}

/**
 * Strict 4-rarity whitelist classifier for the 4-card Rarity Draw mini-pile.
 * Admits ONLY cards with a valid `ImageFile`, `!IsToken`, and an exact normalized
 * rarity in { Common, Uncommon, Rare, Ultra Rare / Ultra-Rare / UltraRare }.
 * Every other rarity value (Promo, Legacy Rare, Fixed, Deck, Starter, National,
 * Seasonal, Regional, State, District, Local, Winner, Token, R, empty, etc.) is rejected.
 *
 * @param {object | null | undefined} card Normalized card entry from `cardData`.
 * @returns {{ key: "common" | "uncommon" | "rare" | "ultra_rare", rank: number } | null}
 */
export function classifyRarityDrawTier(card) {
  if (!card || card.IsToken) return null;
  const imageFile = String(card.ImageFile || "").trim();
  if (!imageFile) return null;

  const rawRarity = String(card.Rarity || "").trim().toLowerCase();
  switch (rawRarity) {
    case "common":
      return RARITY_DRAW_TIERS.COMMON;
    case "uncommon":
      return RARITY_DRAW_TIERS.UNCOMMON;
    case "rare":
      return RARITY_DRAW_TIERS.RARE;
    case "ultra rare":
    case "ultra-rare":
    case "ultrarare":
      return RARITY_DRAW_TIERS.ULTRA_RARE;
    default:
      return null;
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    FIRST_PLAYER_METHODS,
    FIRST_PLAYER_METHOD_LIST,
    DEFAULT_FIRST_PLAYER_METHOD,
    FIRST_PLAYER_CHOICES,
    COIN_FACES,
    RPS_THROWS,
    RARITY_DRAW_TIERS,
    RARITY_DRAW_TIER_LIST,
    normalizeFirstPlayerMethod,
    classifyRarityDrawTier,
  };
}

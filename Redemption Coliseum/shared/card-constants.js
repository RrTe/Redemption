/**
 * @module shared/card-constants
 * Definiert Konstanten für Karteneigenschaften, die von Client und Server geteilt werden.
 */

/**
 * Definiert die Kartentypen als Konstanten.
 * @readonly
 */
export const CARD_TYPES = /** @type {const} */ ({
  HERO: "Hero",
  EC: "Evil Character",
  FORTRESS: "Fortress",
  SITE: "Site",
  ARTIFACT: "Artifact",
  LOST_SOUL: "Lost Soul",
  DOMINANT: "Dominant",
  GE: "GE",
  EE: "EE",
  // Weitere Typen hier hinzufügen, wenn sie bekannt werden
});

/**
 * Definiert die Gesinnungen als Konstanten.
 * @readonly
 */
export const ALIGNMENTS = /** @type {const} */ ({
  GOOD: "Good",
  EVIL: "Evil",
});

/**
 * The 9 official Good brigades (REG v11.1.0).
 * @readonly
 */
export const GOOD_BRIGADES = Object.freeze([
  "Blue",
  "Clay",
  "Gold",
  "Green",
  "Purple",
  "Red",
  "Silver",
  "Teal",
  "White",
]);

/**
 * The 7 official Evil brigades (REG v11.1.0).
 * @readonly
 */
export const EVIL_BRIGADES = Object.freeze([
  "Black",
  "Brown",
  "Crimson",
  "Gold",
  "Gray",
  "Orange",
  "Pale Green",
]);

/**
 * Definiert die Kartentypen, die im Territorium automatisch sortiert und angeordnet werden.
 * Alle anderen Typen werden als "frei platzierbar" behandelt.
 */
export const MANAGED_TERRITORY_TYPES = [
  CARD_TYPES.HERO,
  CARD_TYPES.FORTRESS,
  CARD_TYPES.SITE,
  CARD_TYPES.EC,
  CARD_TYPES.ARTIFACT,
];

/**
 * Maximal erlaubte Anzahl an Handkarten.
 * @readonly
 */
export const MAX_HAND_SIZE = 16;

/**
 * Standard end-of-turn maximum hand size before Change Hand Size modifiers (REG p. 46).
 * @readonly
 */
export const DEFAULT_END_TURN_HAND_SIZE = 8;

/**
 * Number of Redeemed Souls required to win a Standard (Type I) game.
 * @readonly
 */
export const STANDARD_WIN_SOULS = 5;


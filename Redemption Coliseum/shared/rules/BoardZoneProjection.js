// shared/rules/BoardZoneProjection.js
/**
 * Shared pure projection helper mapping a player's synced board zones
 * (`territory`, `artifact`, `set_aside`) into visible Territory layout buckets.
 * Used directly by client `FieldRenderer` and verified in end-to-end tests so
 * Artifacts and Set-Aside cards can never disappear from the rendered board.
 */
import { CARD_TYPES, MANAGED_TERRITORY_TYPES } from "../card-constants.js";
import { ZONES, CONCEALED_ZONES } from "../zones.js";

/**
 * Safely reads a numeric counter from a Colyseus MapSchema or plain object.
 *
 * @param {object} card Card state object.
 * @param {string} key Counter key.
 * @returns {number} Numeric counter value (0 if absent).
 */
function readCounter(card, key) {
  const counters = card?.counters;
  if (!counters) return 0;
  const val = typeof counters.get === "function" ? counters.get(key) : counters[key];
  const num = Number(val);
  return Number.isFinite(num) ? num : 0;
}

/**
 * Determines whether a card should be rendered with Set-Aside visuals (`SA` label & liquid shader).
 *
 * @param {object} card Card state object.
 * @returns {boolean} True when card is logically or physically Set Aside.
 */
export function isCardVisuallySetAside(card) {
  if (!card) return false;
  return (
    readCounter(card, "setaside") > 0 ||
    card.zone === ZONES.SET_ASIDE ||
    Boolean(card.isSetAside)
  );
}

/**
 * Computes whether a card sprite should render face-down for a given viewer session.
 *
 * @param {object} card Card state object.
 * @param {string} viewerSessionId Local player's session ID.
 * @param {boolean} [isRevealed=false] True if temporarily revealed (Star/Chronicle/Telegraph).
 * @returns {boolean} True if rendered face-down.
 */
export function isCardRenderedFaceDown(card, viewerSessionId, isRevealed = false) {
  if (!card) return false;
  if (CONCEALED_ZONES.includes(card.zone)) return true;
  if (card.zone === ZONES.HAND) {
    if (card.controllerId === viewerSessionId) {
      return Boolean(card.isFaceDown);
    }
    return !isRevealed;
  }
  return Boolean(card.isFaceDown);
}

/**
 * Partitions a player's `territory`, `artifact`, and `set_aside` root cards into
 * visible board rendering buckets (`heroes`, `fortresses`, `evilCharacters`,
 * `artifacts`, `unmanagedCards`), ensuring zero cards in `artifact` or `set_aside`
 * are ever dropped from the board.
 *
 * @param {object} playerState Synced PlayerState object.
 * @returns {{
 *   heroes: Array<object>,
 *   fortresses: Array<object>,
 *   evilCharacters: Array<object>,
 *   artifacts: Array<object>,
 *   unmanagedCards: Array<object>,
 *   allRootCardIds: string[],
 *   totalCount: number
 * }} Partitioned visible board rows and counts.
 */
/**
 * Checks whether a board card belongs to the Fortress / Site / City row.
 *
 * @param {object} card Card state object.
 * @returns {boolean} True when the card is a Fortress, Site, or unset City.
 */
function isFortressOrSiteBoardCard(card) {
  const effectiveType = card?.inGameType || card?.Type;
  if (effectiveType === CARD_TYPES.FORTRESS || effectiveType === CARD_TYPES.SITE) {
    return true;
  }
  if (Array.isArray(effectiveType)) {
    return effectiveType.some((t) => {
      const norm = String(t || "").trim().toLowerCase();
      return norm === "fortress" || norm === "site" || norm === "city";
    });
  }
  const tokens = String(effectiveType || "")
    .split("/")
    .map((t) => t.trim().toLowerCase());
  return tokens.some((t) => t === "fortress" || t === "site" || t === "city");
}

export function partitionTerritoryBoardCards(playerState) {
  const territoryCards = Array.from(playerState?.territory || []);
  const artifactZoneCards = Array.from(playerState?.artifact || []);
  const setAsideZoneCards = Array.from(playerState?.set_aside || []);

  // Merge Territory and physical Set-Aside cards (deduped by ID)
  const boardCards = [];
  const seenBoardIds = new Set();
  for (const card of [...territoryCards, ...setAsideZoneCards]) {
    if (!card || seenBoardIds.has(card.id)) continue;
    seenBoardIds.add(card.id);
    boardCards.push(card);
  }
  const rootCards = boardCards.filter((c) => !c.attachedTo);

  const heroes = rootCards.filter((card) => (card.inGameType || card.Type) === CARD_TYPES.HERO);
  const fortresses = rootCards.filter((card) => isFortressOrSiteBoardCard(card));
  const evilCharacters = rootCards.filter(
    (card) => (card.inGameType || card.Type) === CARD_TYPES.EC,
  );

  // ALL root cards in playerState.artifact (Artifacts, Covenants, Curses, Dual cards, face-up & face-down)
  // render in the dedicated Artifact area alongside any Artifact-typed cards in Territory / Set-Aside.
  const artifacts = [];
  const seenArtifactIds = new Set();
  for (const card of [
    ...rootCards.filter((c) => (c.inGameType || c.Type) === CARD_TYPES.ARTIFACT),
    ...artifactZoneCards.filter((c) => c && !c.attachedTo),
  ]) {
    if (!card || seenArtifactIds.has(card.id)) continue;
    seenArtifactIds.add(card.id);
    artifacts.push(card);
  }

  const unmanagedCards = rootCards.filter(
    (card) =>
      !isFortressOrSiteBoardCard(card) &&
      !MANAGED_TERRITORY_TYPES.includes(card.inGameType || card.Type),
  );

  const allRootCardIds = [
    ...heroes,
    ...fortresses,
    ...evilCharacters,
    ...artifacts,
    ...unmanagedCards,
  ].map((c) => c.id);

  return {
    heroes,
    fortresses,
    evilCharacters,
    artifacts,
    unmanagedCards,
    allRootCardIds,
    totalCount: territoryCards.length + artifactZoneCards.length + setAsideZoneCards.length,
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    isCardVisuallySetAside,
    isCardRenderedFaceDown,
    partitionTerritoryBoardCards,
  };
}

import { ZONES } from "../../../shared/zones.js";
import { CARD_TYPES } from "../../../shared/card-constants.js";
import { MoveValidator } from "../../../shared/rules/MoveValidator.js";
import { CombatClassifier } from "../../../shared/rules/CombatClassifier.js";
import { MovementRules } from "../../../shared/rules/MovementRules.js";
import { BattleCalculator } from "../../../shared/BattleCalculator.js";
import {
  AST_ACTIONS,
  AST_SCORER_WEIGHTS,
  AST_ZONE_OWNERS,
  BOT_MESSAGES,
  DESTRUCTIVE_AST_ACTIONS,
  POLICY_WEIGHTS,
  PROTECTIVE_AST_ACTIONS,
  TERRITORY_LAYOUT,
} from "../config.js";
import { getDefaultAstMetadataLookup } from "./AstMetadataLookup.js";

const SUPPORT_TERRITORY_TYPES = new Set([
  CARD_TYPES.FORTRESS.toLowerCase(),
  CARD_TYPES.SITE.toLowerCase(),
  CARD_TYPES.ARTIFACT.toLowerCase(),
]);
const SUPPORT_VALUE_ACTIONS = new Set([
  AST_ACTIONS.DRAW,
  AST_ACTIONS.SEARCH,
  AST_ACTIONS.TAKE,
  AST_ACTIONS.PLAY,
]);
const EVIL_DOMINANT_ACTIONS = new Set([
  ...DESTRUCTIVE_AST_ACTIONS,
  AST_ACTIONS.PARALYZE,
]);
const BATTLE_REINFORCE_DOMINANT_ACTIONS = new Set([
  AST_ACTIONS.ADD_TO_BATTLE,
  AST_ACTIONS.BAND,
  AST_ACTIONS.PLAY,
]);

/**
 * Builds the deduplication key used for anti-loop blocking of failed card moves.
 *
 * @param {string} fromZone Source zone identifier.
 * @param {string} toZone Destination zone identifier.
 * @param {string} cardId Card instance ID.
 * @returns {string} Canonical block key.
 */
export function createMoveBlockKey(fromZone, toZone, cardId) {
  return `${fromZone || ""}:${toZone || ""}:${cardId || ""}`;
}

/**
 * Retrieves a PlayerState from Colyseus MapSchema or plain object maps.
 *
 * @param {object} state RoomState snapshot.
 * @param {string} sessionId Player session ID.
 * @returns {object | null} PlayerState or null.
 */
export function getPlayer(state, sessionId) {
  if (!state?.players || !sessionId) return null;
  if (typeof state.players.get === "function") {
    return state.players.get(sessionId) || null;
  }
  return state.players[sessionId] || null;
}

/**
 * Finds the first opponent PlayerState in RoomState.
 *
 * @param {object} state RoomState snapshot.
 * @param {string} mySessionId Bot session ID.
 * @returns {object | null} Opponent PlayerState or null.
 */
export function getOpponent(state, mySessionId) {
  if (!state?.players) return null;
  const entries =
    typeof state.players.entries === "function"
      ? Array.from(state.players.entries())
      : Object.entries(state.players);
  for (const [id, player] of entries) {
    if (id !== mySessionId && player) return player;
  }
  return null;
}

/**
 * Normalizes Colyseus ArraySchema or plain arrays into a plain card array.
 *
 * @param {Iterable<object> | null | undefined} collection Zone card collection.
 * @returns {Array<object>} Plain array of cards.
 */
export function toCardArray(collection) {
  return collection ? Array.from(collection).filter(Boolean) : [];
}

/**
 * Checks whether a card is still present in the given zone of a state snapshot.
 *
 * @param {object} state RoomState snapshot.
 * @param {string} sessionId Bot player session ID.
 * @param {string} zoneName Zone identifier.
 * @param {string} cardId Card instance ID.
 * @returns {boolean} True when the card is present in `zoneName`.
 */
export function isCardInZone(state, sessionId, zoneName, cardId) {
  if (!state || !zoneName || !cardId) return false;
  if (zoneName === ZONES.BATTLEFIELD) {
    return toCardArray(state.battlefield).some((c) => c.id === cardId);
  }
  const player = getPlayer(state, sessionId);
  return toCardArray(player?.[zoneName]).some((c) => c.id === cardId);
}

/**
 * Checks whether a specific move is blocked for the current phase/round.
 *
 * @param {Set<string> | undefined} blockedMoveKeys Blocked move key set.
 * @param {string} fromZone Source zone.
 * @param {string} toZone Destination zone.
 * @param {string} cardId Card instance ID.
 * @returns {boolean} True if blocked.
 */
export function isMoveBlocked(blockedMoveKeys, fromZone, toZone, cardId) {
  return Boolean(
    blockedMoveKeys &&
      blockedMoveKeys.size > 0 &&
      blockedMoveKeys.has(createMoveBlockKey(fromZone, toZone, cardId)),
  );
}

/**
 * Validates a card move locally using shared MoveValidator rules.
 *
 * @param {object} card Card snapshot.
 * @param {object} state RoomState snapshot.
 * @param {string} mySessionId Bot session ID.
 * @param {string} fromZone Source zone.
 * @param {string} toZone Destination zone.
 * @param {string} [targetPlayerId=mySessionId] Destination player session ID.
 * @returns {boolean} True when legal according to MoveValidator.
 */
export function isMoveLegal(card, state, mySessionId, fromZone, toZone, targetPlayerId = mySessionId) {
  if (!card?.id) return false;
  const result = MoveValidator.validate({
    card,
    state,
    cardControllerId: card.controllerId || mySessionId,
    targetPlayerId,
    fromZone,
    toZone,
  });
  return Boolean(result?.valid);
}

/**
 * Determines whether a card is a supported non-character Territory support card
 * (Fortress, Site, or Artifact).
 *
 * @param {object} card Card snapshot.
 * @returns {boolean} True when eligible to place in Territory during Prep.
 */
export function isSupportedTerritorySupportCard(card) {
  if (!card) return false;
  const typeValue = card.inGameType || card.Type || "";
  const typeText = Array.isArray(typeValue)
    ? typeValue.join(" ").toLowerCase()
    : String(typeValue).toLowerCase();
  const isCovenantOrCurse = typeText.includes("covenant") || typeText.includes("curse");
  if (
    isCovenantOrCurse ||
    MovementRules.isLostSoul(card) ||
    CombatClassifier.isDominant(card) ||
    CombatClassifier.isGoodEnhancement(card) ||
    CombatClassifier.isEvilEnhancement(card) ||
    CombatClassifier.isHero(card) ||
    CombatClassifier.isEvilCharacter(card)
  ) {
    return false;
  }
  return Array.from(SUPPORT_TERRITORY_TYPES).some((t) => typeText.includes(t));
}

/**
 * Checks whether a card is a non-character Artifact card (including Covenants and Curses,
 * which are only playable as Artifacts outside of battle per REG p. 36–37).
 *
 * @param {object} card Card snapshot.
 * @returns {boolean} True when card is an Artifact, Covenant, or Curse.
 */
export function isArtifactCard(card) {
  if (!card) return false;
  if (
    MovementRules.isLostSoul(card) ||
    CombatClassifier.isDominant(card) ||
    CombatClassifier.isHero(card) ||
    CombatClassifier.isEvilCharacter(card)
  ) {
    return false;
  }
  const typeValue = card.inGameType || card.Type || "";
  const typeText = Array.isArray(typeValue)
    ? typeValue.join(" ").toLowerCase()
    : String(typeValue).toLowerCase();
  return (
    typeText.includes(CARD_TYPES.ARTIFACT.toLowerCase()) ||
    typeText.includes("covenant") ||
    typeText.includes("curse")
  );
}

/**
 * Checks whether an Enhancement carries the `Territory` class and can be played in Prep.
 *
 * @param {object} card Card snapshot.
 * @param {import('./AstMetadataLookup.js').AstMetadataLookup | null} [astLookup=null] AST lookup.
 * @returns {boolean} True for Territory-class Enhancements.
 */
export function isTerritoryEnhancement(card, astLookup = null) {
  if (!card) return false;
  const typeText = String(card.inGameType || card.Type || "").toLowerCase();
  if (typeText.includes("covenant") || typeText.includes("curse")) return false;
  if (!CombatClassifier.isGoodEnhancement(card) && !CombatClassifier.isEvilEnhancement(card)) {
    return false;
  }
  if (astLookup?.hasTerritoryClass?.(card)) return true;
  return String(card.Classes || card.Class || "").toLowerCase().includes("territory");
}

/**
 * Checks whether a card is a Good-aligned Dominant.
 *
 * @param {object} card Card snapshot.
 * @returns {boolean} True for Good Dominants.
 */
export function isGoodDominant(card) {
  if (!CombatClassifier.isDominant(card)) return false;
  const align = String(card.inGameAlignment || card.Alignment || "").toLowerCase();
  return align.includes("good");
}

/**
 * Checks whether a card is an Evil-aligned Dominant.
 *
 * @param {object} card Card snapshot.
 * @returns {boolean} True for Evil Dominants.
 */
export function isEvilDominant(card) {
  if (!CombatClassifier.isDominant(card)) return false;
  const align = String(card.inGameAlignment || card.Alignment || "").toLowerCase();
  return align.includes("evil");
}

/**
 * Checks whether a Good Dominant has a Rescue effect via AST or text fallback.
 *
 * @param {object} card Dominant card snapshot.
 * @param {import('./AstMetadataLookup.js').AstMetadataLookup | null} [astLookup=null] AST lookup.
 * @returns {boolean} True when the Good Dominant rescues a Lost Soul.
 */
export function isGoodRescueDominant(card, astLookup = null) {
  if (!isGoodDominant(card)) return false;
  const abilities = astLookup?.getAbilitiesForCard?.(card, { includeStatic: true, starOnly: false }) || [];
  if (abilities.length > 0) {
    return abilities.some((ab) => ab.effects.some((e) => e.action === AST_ACTIONS.RESCUE));
  }
  return String(card.SpecialAbility || "").toLowerCase().includes("rescue");
}

/**
 * Checks whether an Evil Dominant has a battle-disrupting removal/control effect via AST or text fallback.
 *
 * @param {object} card Dominant card snapshot.
 * @param {import('./AstMetadataLookup.js').AstMetadataLookup | null} [astLookup=null] AST lookup.
 * @returns {boolean} True when the Evil Dominant disrupts an attacker.
 */
export function isEvilDefenseDominant(card, astLookup = null) {
  if (!isEvilDominant(card)) return false;
  const abilities = astLookup?.getAbilitiesForCard?.(card, { includeStatic: true, starOnly: false }) || [];
  if (abilities.length > 0) {
    return abilities.some((ab) => {
      const steps = [...(ab.costs || []), ...(ab.effects || [])];
      return steps.some(
        (e) =>
          (EVIL_DOMINANT_ACTIONS.has(e.action) && e.zoneOwner !== AST_ZONE_OWNERS.CONTROLLER) ||
          BATTLE_REINFORCE_DOMINANT_ACTIONS.has(e.action),
      );
    });
  }
  return /discard|banish|capture|withdraw|negate|remove|defeat|bury|add to battle|band/i.test(
    String(card.SpecialAbility || ""),
  );
}

/**
 * Checks whether a card is a playable Dominant capable of swinging a losing or empty-side battle
 * (either by rescuing/disrupting or by adding/banding a character into battle).
 *
 * @param {object} card Card snapshot.
 * @param {boolean} isAttacker Whether the bot is the active attacking player.
 * @param {import('./AstMetadataLookup.js').AstMetadataLookup | null} [astLookup=null] AST lookup.
 * @returns {boolean} True when the Dominant can swing battle.
 */
export function isBattleSwingDominant(card, isAttacker, astLookup = null) {
  if (!CombatClassifier.isDominant(card)) return false;
  if (isAttacker) {
    if (isGoodRescueDominant(card, astLookup)) return true;
    if (!isGoodDominant(card)) return false;
    const abilities = astLookup?.getAbilitiesForCard?.(card, { includeStatic: true, starOnly: false }) || [];
    return abilities.some((ab) =>
      [...(ab.costs || []), ...(ab.effects || [])].some(
        (e) =>
          BATTLE_REINFORCE_DOMINANT_ACTIONS.has(e.action) ||
          (EVIL_DOMINANT_ACTIONS.has(e.action) && e.zoneOwner !== AST_ZONE_OWNERS.CONTROLLER),
      ),
    );
  }
  return isEvilDefenseDominant(card, astLookup);
}

/**
 * Checks whether `player` controls a matching-alignment and matching-brigade character in Territory
 * eligible to use the given Territory-Class Enhancement.
 *
 * @param {object} enhCard Enhancement card snapshot.
 * @param {object} player PlayerState snapshot.
 * @returns {boolean} True when a matching character is in Territory.
 */
export function hasMatchingTerritoryCharacter(enhCard, player) {
  if (!enhCard || !player) return false;
  const isGoodEnh = CombatClassifier.isGoodEnhancement(enhCard);
  const isEvilEnh = CombatClassifier.isEvilEnhancement(enhCard);
  return toCardArray(player[ZONES.TERRITORY]).some((ch) => {
    const aligns =
      (isGoodEnh && CombatClassifier.isHero(ch)) ||
      (isEvilEnh && CombatClassifier.isEvilCharacter(ch));
    return aligns && CombatClassifier.canEnhancementMatchCharacter(enhCard, ch);
  });
}

/**
 * Checks whether the opponent currently has at least one Lost Soul in their Land of Bondage.
 *
 * @param {object} state RoomState snapshot.
 * @param {string} mySessionId Bot session ID.
 * @returns {boolean} True when a Lost Soul is available to rescue.
 */
export function hasOpponentLostSoul(state, mySessionId) {
  const opponent = getOpponent(state, mySessionId);
  if (!opponent) return false;
  return toCardArray(opponent[ZONES.LAND_OF_BONDAGE]).some((c) => MovementRules.isLostSoul(c));
}

/**
 * Checks whether the opponent has at least one accessible (non-protected, non-immune, face-up)
 * Lost Soul in their Land of Bondage suitable for a regular Rescue Attempt.
 *
 * @param {object} state RoomState snapshot.
 * @param {string} mySessionId Bot session ID.
 * @returns {boolean} True when at least one unprotected opponent Lost Soul exists.
 */
export function hasUnprotectedOpponentLostSoul(state, mySessionId) {
  const opponent = getOpponent(state, mySessionId);
  if (!opponent) return false;
  return toCardArray(opponent[ZONES.LAND_OF_BONDAGE]).some(
    (c) =>
      MovementRules.isLostSoul(c) &&
      !c.isProtected &&
      !c.isImmune &&
      !c.isFaceDown,
  );
}

/**
 * Counts Redeemed Souls in a player's Land of Redemption.
 *
 * @param {object | null | undefined} player PlayerState snapshot.
 * @returns {number} Count of redeemed souls.
 */
export function getRedeemedSoulCount(player) {
  return toCardArray(player?.[ZONES.LAND_OF_REDEMPTION]).length;
}

/**
 * Scores a support card's AST utility (draw, search, protection, stat buffs, rescue, opponent control).
 * Returns `0` for vanilla support cards without executable/static AST value.
 *
 * @param {object} card Card snapshot.
 * @param {import('./AstMetadataLookup.js').AstMetadataLookup | null} [astLookup=null] AST lookup.
 * @returns {number} Non-negative support utility score.
 */
export function scoreSupportCardUtility(card, astLookup = null) {
  if (!card || !astLookup) return 0;
  const abilities = astLookup.getAbilitiesForCard(card, { includeStatic: true, starOnly: false });
  if (!abilities || abilities.length === 0) return 0;

  let utility = 0;
  for (const ab of abilities) {
    for (const eff of ab.effects) {
      if (SUPPORT_VALUE_ACTIONS.has(eff.action) && eff.zoneOwner !== AST_ZONE_OWNERS.OPPONENT) {
        utility += POLICY_WEIGHTS.SUPPORT_UTILITY_DRAW_SEARCH;
      } else if (PROTECTIVE_AST_ACTIONS.has(eff.action) && eff.zoneOwner !== AST_ZONE_OWNERS.OPPONENT) {
        utility += POLICY_WEIGHTS.SUPPORT_UTILITY_PROTECT;
      } else if (
        eff.action === AST_ACTIONS.MODIFY_STATS &&
        (eff.strengthDir + eff.toughnessDir) > 0 &&
        eff.zoneOwner !== AST_ZONE_OWNERS.OPPONENT
      ) {
        utility += POLICY_WEIGHTS.SUPPORT_UTILITY_BUFF;
      } else if (eff.action === AST_ACTIONS.RESCUE) {
        utility += POLICY_WEIGHTS.SUPPORT_UTILITY_RESCUE;
      } else if (
        DESTRUCTIVE_AST_ACTIONS.has(eff.action) &&
        (eff.zoneOwner === AST_ZONE_OWNERS.OPPONENT || eff.zoneOwner === AST_ZONE_OWNERS.EITHER)
      ) {
        utility += POLICY_WEIGHTS.SUPPORT_UTILITY_CONTROL;
      }
    }
  }
  return utility;
}

function getTerritoryLane(card) {
  if (CombatClassifier.isHero(card)) return "hero";
  if (CombatClassifier.isEvilCharacter(card)) return "ec";
  return "support";
}

/**
 * Computes staggered Territory placement coordinates per card lane.
 *
 * @param {object} myPlayer Bot PlayerState.
 * @param {object} card Card being moved into Territory.
 * @param {string} mySessionId Bot session ID.
 * @returns {{ x: number, y: number, targetPlayerId: string }} Move coordinates payload.
 */
export function computeTerritoryCoords(myPlayer, card, mySessionId) {
  const lane = getTerritoryLane(card);
  const index = toCardArray(myPlayer?.[ZONES.TERRITORY]).filter(
    (c) => getTerritoryLane(c) === lane,
  ).length;
  const col = index % TERRITORY_LAYOUT.COLUMNS;
  const overflowRow = Math.floor(index / TERRITORY_LAYOUT.COLUMNS);

  let baseY = TERRITORY_LAYOUT.SUPPORT_ROW_Y;
  if (lane === "hero") baseY = TERRITORY_LAYOUT.HERO_ROW_Y;
  else if (lane === "ec") baseY = TERRITORY_LAYOUT.EC_ROW_Y;

  return {
    x: TERRITORY_LAYOUT.START_X + col * TERRITORY_LAYOUT.STEP_X,
    y: baseY + overflowRow * TERRITORY_LAYOUT.ROW_OVERFLOW_OFFSET_Y,
    targetPlayerId: mySessionId,
  };
}

/**
 * Counts how many Enhancements in a list match the given character's brigade.
 *
 * @param {object} characterCard Hero or Evil Character card.
 * @param {Array<object>} enhancements Enhancement cards to inspect.
 * @returns {number} Count of matching Enhancements.
 */
export function countMatchingEnhancements(characterCard, enhancements) {
  let count = 0;
  for (const enh of enhancements) {
    if (CombatClassifier.canEnhancementMatchCharacter(enh, characterCard)) count += 1;
  }
  return count;
}

/**
 * Computes Strength, Toughness, and their sum for a card.
 *
 * @param {object} card Card snapshot.
 * @returns {{ strength: number, toughness: number, total: number }} Stat summary.
 */
export function getStatSummary(card) {
  const stats = BattleCalculator.getCardStats(card);
  return { strength: stats.strength, toughness: stats.toughness, total: stats.strength + stats.toughness };
}

/**
 * Collects legal battlefield candidates (preferring Territory over Hand) for Rescue or Block.
 *
 * @param {{
 *   myPlayer: object,
 *   state: object,
 *   mySessionId: string,
 *   context: object,
 *   predicate: (card: object) => boolean,
 *   enhancements: Array<object>,
 *   brigadeBonusWeight: number
 * }} params Candidate collection parameters.
 * @returns {Array<{ card: object, fromZone: string, score: number, strength: number, synergy: number }>} Ranked candidates.
 */
export function collectBattleEntryCandidates({
  myPlayer,
  state,
  mySessionId,
  context,
  predicate,
  enhancements,
  brigadeBonusWeight,
}) {
  const collectFrom = (cards, fromZone) =>
    cards
      .filter(
        (card) =>
          predicate(card) &&
          !isMoveBlocked(context.blockedMoveKeys, fromZone, ZONES.BATTLEFIELD, card.id) &&
          isMoveLegal(card, state, mySessionId, fromZone, ZONES.BATTLEFIELD),
      )
      .map((card) => {
        const stats = getStatSummary(card);
        const synergy = countMatchingEnhancements(card, enhancements);
        return {
          card,
          fromZone,
          score: stats.total + synergy * brigadeBonusWeight,
          strength: stats.strength,
          synergy,
        };
      });

  const territoryCandidates = collectFrom(toCardArray(myPlayer[ZONES.TERRITORY]), ZONES.TERRITORY);
  return territoryCandidates.length > 0
    ? territoryCandidates
    : collectFrom(toCardArray(myPlayer[ZONES.HAND]), ZONES.HAND);
}

/**
 * Evaluates a hand card's retention value during Discard Phase (lower value = discard first).
 *
 * @param {object} card Candidate hand card (never a Lost Soul).
 * @param {{
 *   ownedCharacters: Array<object>,
 *   handGoodEnhancements: Array<object>,
 *   handEvilEnhancements: Array<object>
 * }} ctx Synergy context across hand and territory.
 * @returns {number} Retention score.
 */
export function evaluateCardDiscardValue(card, ctx) {
  const stats = getStatSummary(card);
  if (CombatClassifier.isDominant(card)) return POLICY_WEIGHTS.DISCARD_DOMINANT_BASE;

  if (CombatClassifier.isHero(card)) {
    const matches = countMatchingEnhancements(card, ctx.handGoodEnhancements);
    return (
      POLICY_WEIGHTS.DISCARD_CHARACTER_BASE +
      stats.total * POLICY_WEIGHTS.DISCARD_CHARACTER_STAT_MULT +
      matches * POLICY_WEIGHTS.DISCARD_CHARACTER_SYNERGY_BONUS
    );
  }
  if (CombatClassifier.isEvilCharacter(card)) {
    const matches = countMatchingEnhancements(card, ctx.handEvilEnhancements);
    return (
      POLICY_WEIGHTS.DISCARD_CHARACTER_BASE +
      stats.total * POLICY_WEIGHTS.DISCARD_CHARACTER_STAT_MULT +
      matches * POLICY_WEIGHTS.DISCARD_CHARACTER_SYNERGY_BONUS
    );
  }
  if (CombatClassifier.isGoodEnhancement(card) || CombatClassifier.isEvilEnhancement(card)) {
    const isGood = CombatClassifier.isGoodEnhancement(card);
    const matchesAnyChar = ctx.ownedCharacters.some((ch) => {
      if (isGood && !CombatClassifier.isHero(ch)) return false;
      if (!isGood && !CombatClassifier.isEvilCharacter(ch)) return false;
      return CombatClassifier.canEnhancementMatchCharacter(card, ch);
    });
    return (
      POLICY_WEIGHTS.DISCARD_ENHANCEMENT_BASE +
      stats.total +
      (matchesAnyChar ? POLICY_WEIGHTS.DISCARD_ENHANCEMENT_SYNERGY_BONUS : 0)
    );
  }
  return POLICY_WEIGHTS.DISCARD_SUPPORT_BASE + stats.total;
}

const PLAY_FIELD_ZONES = new Set([ZONES.TERRITORY, ZONES.BATTLEFIELD, ZONES.ARTIFACT]);
const BATTLE_ONLY_SCOPES = new Set(["battle", "battlefield"]);

function getPlayersList(state) {
  const players = state?.players;
  if (!players) return [];
  return typeof players.values === "function"
    ? Array.from(players.values())
    : Object.values(players);
}

function collectOpponentRelativeTargets(state, ownerId, sourceCardId, primaryEffect, astLookup) {
  const scopes = Array.isArray(primaryEffect?.scopes) ? primaryEffect.scopes : [];
  const battleOnly = scopes.length > 0 && scopes.every((s) => BATTLE_ONLY_SCOPES.has(s));
  const includeSetAside = scopes.length === 0 || scopes.includes("set_aside");
  const isNegate = primaryEffect?.action === AST_ACTIONS.NEGATE;

  const seen = new Set();
  const candidates = [];
  const addCandidate = (card, zone) => {
    if (!card?.id || seen.has(card.id) || card.id === sourceCardId) return;
    seen.add(card.id);
    const ctrl = card.controllerId || card.originalOwnerId || "";
    if (ownerId && ctrl === ownerId) return;
    if (card.isFaceDown) return;
    const align = String(card.inGameAlignment || card.Alignment || "").trim().toLowerCase();
    if (!align) return;
    if (isNegate && (card.isNegated || astLookup.isCardCannotBeNegated(card))) return;
    candidates.push({ card, zone, align });
  };

  for (const c of toCardArray(state?.battlefield)) {
    addCandidate(c, ZONES.BATTLEFIELD);
  }
  if (!battleOnly) {
    for (const p of getPlayersList(state)) {
      if (!p || (ownerId && p.sessionId === ownerId)) continue;
      for (const c of toCardArray(p[ZONES.TERRITORY])) addCandidate(c, ZONES.TERRITORY);
      for (const c of toCardArray(p[ZONES.ARTIFACT])) addCandidate(c, ZONES.ARTIFACT);
      if (includeSetAside) {
        for (const c of toCardArray(p[ZONES.SET_ASIDE])) addCandidate(c, ZONES.SET_ASIDE);
      }
    }
  }
  return candidates;
}

function collectBattleChronicleThreatIds(state, ownerId) {
  const activeIds = new Set();
  for (const item of toCardArray(state?.effectChronicle?.items)) {
    if (item?.cardId && item.controllerId && item.controllerId !== ownerId) {
      activeIds.add(item.cardId);
    }
  }
  if (activeIds.size === 0) {
    const history = toCardArray(state?.effectChronicle?.history);
    for (let i = history.length - 1; i >= 0; i--) {
      const h = history[i];
      if (h?.cardId && h.controllerId && h.controllerId !== ownerId) {
        activeIds.add(h.cardId);
        break;
      }
    }
  }
  return activeIds;
}

function scoreDifferentAlignmentTarget(entry, isBattleActive, chronicleThreatIds, astLookup) {
  const { card, zone } = entry;
  const W = AST_SCORER_WEIGHTS;
  let score =
    zone === ZONES.BATTLEFIELD
      ? W.ZONE_BATTLEFIELD
      : zone === ZONES.TERRITORY
        ? W.ZONE_TERRITORY
        : W.ZONE_OTHER;

  if (isBattleActive && zone === ZONES.BATTLEFIELD) {
    score += POLICY_WEIGHTS.DUAL_ALIGN_BATTLE_TARGET_BONUS;
    if (CombatClassifier.isGoodEnhancement(card) || CombatClassifier.isEvilEnhancement(card)) {
      score += POLICY_WEIGHTS.DUAL_ALIGN_BATTLE_ENHANCEMENT_BONUS;
    }
  }

  score += getStatSummary(card).total * W.STAT_MULT;
  if (BattleCalculator.isCharacter(card)) score += W.CHARACTER_BONUS;

  const text = String(card.SpecialAbility || "").trim().toLowerCase();
  const hasAbility =
    (card.templateId && astLookup.getAbilitiesForCard(card, { includeStatic: true }).length > 0) ||
    Boolean(text && text !== "none" && text !== "-");
  if (hasAbility) score += W.ABILITY_BONUS;

  if (isBattleActive && chronicleThreatIds.has(card.id)) {
    score += W.ACTIVE_CHRONICLE_THREAT_BONUS;
  }
  return score;
}

function resolveDifferentAlignmentChoice(state, card, ownerId, diffAlignEffects, astLookup) {
  const primaryEffect =
    diffAlignEffects.find((e) => e.action === AST_ACTIONS.NEGATE) || diffAlignEffects[0];
  const candidates = collectOpponentRelativeTargets(
    state,
    ownerId,
    card.id,
    primaryEffect,
    astLookup,
  );
  if (candidates.length === 0) return null;

  const isBattleActive =
    state?.currentPhase === BOT_MESSAGES.PHASES.BATTLE &&
    toCardArray(state?.battlefield).length > 0;
  const chronicleThreatIds = isBattleActive
    ? collectBattleChronicleThreatIds(state, ownerId)
    : new Set();

  const evaluateChoice = (chosenAlign) => {
    const chosenLower = chosenAlign.toLowerCase();
    let bestScore = 0;
    let totalScore = 0;
    for (const entry of candidates) {
      if (entry.align === chosenLower) continue;
      const s = scoreDifferentAlignmentTarget(entry, isBattleActive, chronicleThreatIds, astLookup);
      if (s > bestScore) bestScore = s;
      totalScore += s;
    }
    return { bestScore, totalScore };
  };

  const goodEval = evaluateChoice("Good");
  const evilEval = evaluateChoice("Evil");
  if (evilEval.bestScore !== goodEval.bestScore) {
    return evilEval.bestScore > goodEval.bestScore ? "Evil" : "Good";
  }
  if (evilEval.totalScore !== goodEval.totalScore) {
    return evilEval.totalScore > goodEval.totalScore ? "Evil" : "Good";
  }
  return null;
}

/**
 * Resolves explicit `inGameType` and `inGameAlignment` for dual-alignment cards
 * (e.g. `Three Woes` with `Alignment: "Good/Evil"`) when played from hand to field.
 *
 * @param {object} state Room state snapshot.
 * @param {object} card Card being played.
 * @param {string} fromZone Source zone.
 * @param {string} toZone Destination zone.
 * @param {string} [inGameType=""] Optional caller-provided type override.
 * @param {string} [inGameAlignment=""] Optional caller-provided alignment override.
 * @param {import('./AstMetadataLookup.js').AstMetadataLookup | null} [astLookup=null] Optional AST metadata lookup.
 * @param {string} [fallbackOwnerId=""] Optional fallback controller session ID.
 * @returns {{ inGameType?: string, inGameAlignment?: string }} Resolved overrides.
 */
export function resolveDualPlayOverrides(
  state,
  card,
  fromZone,
  toZone,
  inGameType = "",
  inGameAlignment = "",
  astLookup = null,
  fallbackOwnerId = "",
) {
  const out = {};
  if (inGameType) out.inGameType = inGameType;
  if (inGameAlignment) out.inGameAlignment = inGameAlignment;
  if (!card || fromZone !== ZONES.HAND || !PLAY_FIELD_ZONES.has(toZone)) return out;

  const rawAlign = Array.isArray(card.Alignment)
    ? card.Alignment.join("/")
    : String(card.Alignment || "");
  if (!out.inGameAlignment && rawAlign.includes("/")) {
    const tokens = rawAlign.split("/").map((t) => t.trim()).filter(Boolean);
    const hasGood = tokens.some((t) => t.toLowerCase() === "good");
    const hasEvil = tokens.some((t) => t.toLowerCase() === "evil");
    if (hasGood && hasEvil) {
      const ownerId = card.controllerId || card.originalOwnerId || fallbackOwnerId || "";
      const lookup = astLookup || getDefaultAstMetadataLookup();
      const diffAlignEffects = lookup.getDifferentAlignmentEffects(card);
      const targetedChoice =
        diffAlignEffects.length > 0
          ? resolveDifferentAlignmentChoice(state, card, ownerId, diffAlignEffects, lookup)
          : null;

      if (targetedChoice) {
        out.inGameAlignment = targetedChoice;
      } else {
        // Fallback: prefer opposite of opponent's most common alignment in play.
        let oppGood = 0;
        let oppEvil = 0;
        const countCard = (c) => {
          const a = String(c?.inGameAlignment || c?.Alignment || "").toLowerCase();
          if (a.includes("good") && !a.includes("evil")) oppGood += 1;
          else if (a.includes("evil") && !a.includes("good")) oppEvil += 1;
        };
        for (const c of toCardArray(state?.battlefield)) {
          if ((c?.controllerId || c?.originalOwnerId) !== ownerId) countCard(c);
        }
        for (const p of getPlayersList(state)) {
          if (!p || p.sessionId === ownerId) continue;
          for (const c of [...toCardArray(p[ZONES.TERRITORY]), ...toCardArray(p[ZONES.ARTIFACT])]) {
            countCard(c);
          }
        }
        out.inGameAlignment = oppGood >= oppEvil ? "Evil" : "Good";
      }
    } else if (tokens.length > 0) {
      out.inGameAlignment = tokens[0];
    }
    if (!out.inGameType && card.Type && !String(card.Type).includes("/")) {
      out.inGameType = String(card.Type);
    }
  }
  return out;
}

/**
 * Builds a standardized `moveCard` action descriptor for `PhaseFsm` and `PromptRouter`.
 *
 * @param {{ state: object, fromZone: string, toZone: string, card: object, coords: object, reason: string, inGameType?: string, inGameAlignment?: string, astLookup?: import('./AstMetadataLookup.js').AstMetadataLookup | null }} params Action fields.
 * @returns {{ key: string, blockKey: string, messageType: string, payload: object, reason: string }} Formatted action.
 */
export function buildMoveAction({
  state,
  fromZone,
  toZone,
  card,
  coords,
  reason,
  inGameType = "",
  inGameAlignment = "",
  astLookup = null,
}) {
  const blockKey = createMoveBlockKey(fromZone, toZone, card.id);
  const overrides = resolveDualPlayOverrides(
    state,
    card,
    fromZone,
    toZone,
    inGameType,
    inGameAlignment,
    astLookup,
    coords?.targetPlayerId || "",
  );
  return {
    key: `move:${state.round || 0}:${state.currentPhase || ""}:${blockKey}`,
    blockKey,
    messageType: BOT_MESSAGES.MOVE_CARD,
    payload: {
      from: fromZone,
      to: toZone,
      cardId: card.id,
      coords,
      ...(overrides.inGameType ? { inGameType: overrides.inGameType } : {}),
      ...(overrides.inGameAlignment ? { inGameAlignment: overrides.inGameAlignment } : {}),
    },
    reason,
  };
}

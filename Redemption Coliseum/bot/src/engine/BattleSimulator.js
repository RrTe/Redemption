import { ZONES } from "../../../shared/zones.js";
import { AST_SELECTION_MODES } from "../../../shared/astConstants.js";
import { BattleCalculator } from "../../../shared/BattleCalculator.js";
import { CombatClassifier } from "../../../shared/rules/CombatClassifier.js";
import {
  AST_ZONE_OWNERS,
  BATTLE_TACTICS_WEIGHTS,
  BOT_MESSAGES,
} from "../config.js";
import { getOpponent, getStatSummary, toCardArray } from "./TurnPolicyHelpers.js";

const { PHASES } = BOT_MESSAGES;

/**
 * Clones a Colyseus MapSchema or plain counter dictionary into a plain object.
 *
 * @param {object | null | undefined} counters Card counter map.
 * @returns {Record<string, number>} Plain counter object.
 */
export function cloneCounters(counters) {
  const copy = {};
  if (!counters) return copy;
  if (typeof counters.forEach === "function") {
    counters.forEach((value, key) => {
      copy[key] = value;
    });
    return copy;
  }
  return { ...counters };
}

/**
 * Creates a shallow card clone safe for battle simulation mutations.
 *
 * @param {object} card Source card snapshot.
 * @param {object} [overrides={}] Optional property overrides.
 * @returns {object | null} Cloned card object.
 */
export function cloneCardForSim(card, overrides = {}) {
  if (!card) return null;
  return {
    ...card,
    ...overrides,
    counters: cloneCounters(card.counters),
  };
}

function resolveDefenderId(state, battlefield, activePlayerId) {
  for (const card of battlefield) {
    const ownerId = card?.controllerId || card?.originalOwnerId;
    if (ownerId && ownerId !== activePlayerId) return ownerId;
  }
  const opp = getOpponent(state, activePlayerId);
  return opp?.sessionId || "__opponent__";
}

function matchesStaticTargetType(card, targetType) {
  if (!targetType || targetType === "character" || targetType === "any") {
    return BattleCalculator.isCharacter(card);
  }
  if (targetType === "hero") return CombatClassifier.isHero(card);
  if (targetType === "evil_character") return CombatClassifier.isEvilCharacter(card);
  return BattleCalculator.isCharacter(card);
}

function applyStatModToCard(card, strengthDelta, toughnessDelta) {
  if (!card) return;
  card.counters = card.counters || {};
  card.counters.strength_mod = (card.counters.strength_mod || 0) + (strengthDelta || 0);
  card.counters.toughness_mod = (card.counters.toughness_mod || 0) + (toughnessDelta || 0);
}

function computeSideStatSum(sideStats) {
  return (sideStats?.strength || 0) + (sideStats?.toughness || 0);
}

/**
 * Evaluates a battlefield array for the bot using shared `BattleCalculator`.
 *
 * @param {Array<object>} battlefield Battlefield cards.
 * @param {object} state RoomState snapshot.
 * @param {string} mySessionId Bot session ID.
 * @param {{ lastBattleCardPlayerId?: string, blockOccurred?: boolean }} [overrides={}]
 * @returns {{ rank: number, isWinningCleanly: boolean, evaluation: object, resolution: object, isAttacker: boolean }}
 */
export function evaluateBattlePosition(battlefield, state, mySessionId, overrides = {}) {
  const bf = toCardArray(battlefield);
  const activePlayerId = state?.activePlayer || mySessionId;
  const isAttacker = activePlayerId === mySessionId;
  const defenderPlayerId = isAttacker
    ? resolveDefenderId(state, bf, activePlayerId)
    : mySessionId;
  const lastBattleCardPlayerId =
    overrides.lastBattleCardPlayerId ?? state?.battle?.lastCardPlayedPlayerId ?? "";
  const blockOccurred =
    overrides.blockOccurred ?? Boolean(state?.battle?.blockOccurred);

  const evaluation = BattleCalculator.evaluateBattle({
    battlefield: bf,
    activePlayerId,
    defenderPlayerId,
    lastBattleCardPlayerId,
    currentPhase: PHASES.BATTLE,
    blockOccurred,
  });
  const resolution = BattleCalculator.resolveOutcome({
    battlefield: bf,
    activePlayerId,
    defenderPlayerId,
    lastBattleCardPlayerId,
    blockOccurred,
    rescueAttemptOccurred: true,
    rescueAlreadySucceeded: Boolean(state?.battle?.rescueAlreadySucceeded),
  });

  const rankTable = isAttacker
    ? BATTLE_TACTICS_WEIGHTS.ATTACKER_OUTCOME_RANKS
    : BATTLE_TACTICS_WEIGHTS.DEFENDER_OUTCOME_RANKS;
  const rank = rankTable[resolution.outcome] ?? 0;

  return {
    rank,
    isWinningCleanly: rank >= BATTLE_TACTICS_WEIGHTS.OUTCOME_RANK_WIN,
    evaluation,
    resolution,
    isAttacker,
  };
}

/**
 * Performs a 1-ply forward simulation of playing an Enhancement into battle,
 * applying static `modify_stats` deltas from `AstMetadataLookup`.
 *
 * @param {object} enhCard Enhancement card from hand.
 * @param {object} state RoomState snapshot.
 * @param {string} mySessionId Bot session ID.
 * @param {import('./AstMetadataLookup.js').AstMetadataLookup} astLookup AST lookup service.
 * @param {object | null} [basePos=null] Precomputed baseline position.
 * @returns {{ simPos: object, statGain: number, simBattlefield: Array<object> }}
 */
export function simulateEnhancementPlay(enhCard, state, mySessionId, astLookup, basePos = null) {
  const baseline = basePos || evaluateBattlePosition(state?.battlefield, state, mySessionId);
  const simBattlefield = toCardArray(state?.battlefield).map((c) => cloneCardForSim(c));
  const simEnh = cloneCardForSim(enhCard, {
    controllerId: mySessionId,
    zone: ZONES.BATTLEFIELD,
  });
  simBattlefield.push(simEnh);

  for (const mod of astLookup.getStaticStatModifiers(enhCard)) {
    const sMod = mod.strengthMod || 0;
    const tMod = mod.toughnessMod || 0;
    const netMod = sMod + tMod;

    if (mod.selectionMode === AST_SELECTION_MODES.AUTOMATIC_SELF) {
      applyStatModToCard(simEnh, sMod, tMod);
      continue;
    }

    const targets = simBattlefield.filter((c) => {
      if (!matchesStaticTargetType(c, mod.targetType)) return false;
      const isOwn = (c.controllerId || c.originalOwnerId) === mySessionId;
      if (mod.zoneOwner === AST_ZONE_OWNERS.CONTROLLER) return isOwn;
      if (mod.zoneOwner === AST_ZONE_OWNERS.OPPONENT) return !isOwn;
      if (mod.selectionMode === AST_SELECTION_MODES.AUTOMATIC_ALL) return true;
      return netMod < 0 ? !isOwn : isOwn;
    });

    if (targets.length === 0) continue;
    if (mod.selectionMode === AST_SELECTION_MODES.AUTOMATIC_ALL) {
      for (const target of targets) {
        applyStatModToCard(target, sMod, tMod);
      }
    } else {
      targets.sort((a, b) => getStatSummary(b).total - getStatSummary(a).total);
      applyStatModToCard(targets[0], sMod, tMod);
    }
  }

  const simPos = evaluateBattlePosition(simBattlefield, state, mySessionId, {
    lastBattleCardPlayerId: mySessionId,
    blockOccurred: true,
  });

  const myBaseSide = baseline.isAttacker ? baseline.evaluation.rescuer : baseline.evaluation.blocker;
  const oppBaseSide = baseline.isAttacker ? baseline.evaluation.blocker : baseline.evaluation.rescuer;
  const mySimSide = simPos.isAttacker ? simPos.evaluation.rescuer : simPos.evaluation.blocker;
  const oppSimSide = simPos.isAttacker ? simPos.evaluation.blocker : simPos.evaluation.rescuer;
  const statGain =
    (computeSideStatSum(mySimSide) - computeSideStatSum(myBaseSide)) -
    (computeSideStatSum(oppSimSide) - computeSideStatSum(oppBaseSide));

  return { simPos, statGain, simBattlefield };
}

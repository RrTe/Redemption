import { ZONES } from "../../../shared/zones.js";
import { PHASES } from "../../../shared/phases.js";
import { AST_SCOPES, AST_SELECTION_MODES } from "../../../shared/astConstants.js";
import { matchesTargetType } from "../../../shared/cardHierarchy.js";
import { BattleCalculator } from "../../../shared/BattleCalculator.js";
import { CombatClassifier } from "../../../shared/rules/CombatClassifier.js";
import { SideAttributeEvaluator } from "../../../shared/rules/SideAttributeEvaluator.js";
import {
  AST_ACTIONS,
  AST_SCORER_WEIGHTS,
  AST_ZONE_OWNERS,
  BATTLE_RESCUE_SELECTION_ID,
  DESTRUCTIVE_AST_ACTIONS,
  EFFECT_POLARITY,
  INFO_AST_ACTIONS,
  PROTECTIVE_AST_ACTIONS,
  REINFORCEMENT_AST_ACTIONS,
  SPECIAL_INITIATIVE_CONTROL_ACTIONS,
  SPECIAL_INITIATIVE_KEY,
} from "../config.js";
import { AstMetadataLookup, getDefaultAstMetadataLookup } from "./AstMetadataLookup.js";
import { cloneCardForSim, evaluateBattlePosition } from "./BattleSimulator.js";
import { BattleTacticsPolicy } from "./BattleTacticsPolicy.js";
import { resolveDifficultyProfile, sampleDifficultyNoise } from "./DifficultyProfile.js";
import {
  countMatchingEnhancements,
  getPlayer,
  getStatSummary,
  toCardArray,
} from "./TurnPolicyHelpers.js";

const INDEX_ZONES = [
  ZONES.HAND,
  ZONES.TERRITORY,
  ZONES.DISCARD,
  ZONES.BANISH,
  ZONES.RESERVE,
  ZONES.SET_ASIDE,
  ZONES.ARTIFACT,
  ZONES.LAND_OF_BONDAGE,
  ZONES.LAND_OF_REDEMPTION,
];
const PILE_ZONES_SET = new Set([ZONES.DECK, ZONES.DISCARD, ZONES.BANISH, ZONES.RESERVE]);
const ACQUISITION_ACTIONS = new Set([AST_ACTIONS.TAKE, AST_ACTIONS.SEARCH]);
const UTILITY_ACTIONS = new Set([AST_ACTIONS.TAKE, AST_ACTIONS.SEARCH, AST_ACTIONS.PLAY, AST_ACTIONS.RELEASE]);
const MANUAL_TARGET_SELECTION_MODES = new Set([
  AST_SELECTION_MODES.MANUAL_CONTROLLER,
  AST_SELECTION_MODES.MANUAL_OPPONENT,
  "target",
]);
const WILDCARD_TARGET_TYPES = new Set(["", "card", "any", "all"]);
const IN_PLAY_PLAYER_ZONES = [ZONES.TERRITORY, ZONES.LAND_OF_BONDAGE, ZONES.ARTIFACT];
const SCOPE_TO_PLAYER_ZONE = Object.freeze({
  [AST_SCOPES.TERRITORY]: ZONES.TERRITORY,
  [AST_SCOPES.HAND]: ZONES.HAND,
  [AST_SCOPES.DECK]: ZONES.DECK,
  [AST_SCOPES.DISCARD_PILE]: ZONES.DISCARD,
  discard: ZONES.DISCARD,
  [AST_SCOPES.BANISH_PILE]: ZONES.BANISH,
  banish: ZONES.BANISH,
  banish_zone: ZONES.BANISH,
  [AST_SCOPES.RESERVE_PILE]: ZONES.RESERVE,
  reserve: ZONES.RESERVE,
  [AST_SCOPES.SET_ASIDE]: ZONES.SET_ASIDE,
  [AST_SCOPES.LAND_OF_BONDAGE]: ZONES.LAND_OF_BONDAGE,
  [AST_SCOPES.LAND_OF_REDEMPTION]: ZONES.LAND_OF_REDEMPTION,
  [AST_SCOPES.ARTIFACT_PILE]: ZONES.ARTIFACT,
  artifact: ZONES.ARTIFACT,
});

function isOwnerAllowed(ownerId, zoneOwner, sessionId) {
  if (!sessionId || !ownerId) return true;
  if (zoneOwner === AST_ZONE_OWNERS.CONTROLLER) return ownerId === sessionId;
  if (zoneOwner === AST_ZONE_OWNERS.OPPONENT) return ownerId !== sessionId;
  return true;
}

function matchesStepCardFilters(card, eff, sourceCardId) {
  if (!card) return false;
  if (eff.excludeSelf && sourceCardId && card.id === sourceCardId) return false;
  // Masked / fog-of-war cards (e.g. opponent hand or deck stubs) remain potentially valid.
  const isMasked = !card.Type && !card.inGameType;
  if (isMasked) return true;

  const targetType = String(eff.targetType || "").toLowerCase();
  if (!WILDCARD_TARGET_TYPES.has(targetType)) {
    const activeType = card.inGameType || card.Type || "";
    if (!matchesTargetType(card, targetType, activeType)) return false;
  }

  const targetAlignment = String(eff.targetAlignment || "").toLowerCase();
  if (targetAlignment) {
    const cardAlign = String(card.inGameAlignment || card.Alignment || "").toLowerCase();
    if (cardAlign && !cardAlign.includes(targetAlignment)) return false;
  }
  return true;
}

/**
 * Collects visible candidate cards matching an AST step's scopes, owner, and filters.
 * Returns `null` when scopes are dynamic/indeterminate so callers do not falsely decline.
 *
 * @param {object} eff Normalized AST step node.
 * @param {object} msg Optional-ability prompt payload.
 * @param {object} state RoomState snapshot.
 * @param {string} sessionId Bot session ID.
 * @returns {Array<{ card: object, isOwn: boolean }> | null} Matching candidates or null.
 */
function collectManualStepCandidates(eff, msg, state, sessionId) {
  const scopes = Array.isArray(eff?.scopes) ? eff.scopes : [];
  if (scopes.length === 0 || scopes.includes(AST_SCOPES.CONTEXT_SCOPE)) {
    return null;
  }

  const zoneOwner = eff.zoneOwner || inferOwnerFromText(msg?.promptText);
  const sourceCardId = msg?.cardId || msg?.sourceCardId || "";
  const seen = new Set();
  const candidates = [];

  const pushCard = (card, fallbackOwner) => {
    if (!card) return;
    const ownerId = card.controllerId || card.originalOwnerId || fallbackOwner || "";
    if (!isOwnerAllowed(ownerId, zoneOwner, sessionId)) return;
    if (!matchesStepCardFilters(card, eff, sourceCardId)) return;
    const dedupKey = card.id || `${fallbackOwner}:${candidates.length}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    candidates.push({ card, isOwn: Boolean(sessionId && ownerId === sessionId) });
  };

  let resolvedAnyScope = false;
  const players = getPlayerEntries(state);

  for (const rawScope of scopes) {
    const scope = String(rawScope || "").toLowerCase();
    if (scope === AST_SCOPES.BATTLE || scope === AST_SCOPES.IN_PLAY || scope === AST_SCOPES.ANY) {
      resolvedAnyScope = true;
      for (const card of toCardArray(state?.battlefield)) {
        pushCard(card, card?.controllerId || card?.originalOwnerId || "");
      }
    }

    if (scope === AST_SCOPES.IN_PLAY) {
      resolvedAnyScope = true;
      for (const [ownerId, player] of players) {
        if (!player || !isOwnerAllowed(ownerId, zoneOwner, sessionId)) continue;
        for (const zoneKey of IN_PLAY_PLAYER_ZONES) {
          for (const card of toCardArray(player[zoneKey])) pushCard(card, ownerId);
        }
      }
    } else if (scope === AST_SCOPES.ANY) {
      resolvedAnyScope = true;
      for (const [ownerId, player] of players) {
        if (!player || !isOwnerAllowed(ownerId, zoneOwner, sessionId)) continue;
        for (const zoneKey of [...INDEX_ZONES, ZONES.DECK]) {
          for (const card of toCardArray(player[zoneKey])) pushCard(card, ownerId);
        }
      }
    } else if (SCOPE_TO_PLAYER_ZONE[scope]) {
      resolvedAnyScope = true;
      const zoneKey = SCOPE_TO_PLAYER_ZONE[scope];
      for (const [ownerId, player] of players) {
        if (!player || !isOwnerAllowed(ownerId, zoneOwner, sessionId)) continue;
        for (const card of toCardArray(player[zoneKey])) pushCard(card, ownerId);
      }
    }
  }

  return resolvedAnyScope ? candidates : null;
}

/**
 * Pre-checks whether a manual-target AST step has at least one valid, non-self-harmful
 * target in the visible game state before accepting an optional ability prompt.
 *
 * @param {object} eff Normalized AST step node.
 * @param {string} labelText Prompt or choice label text.
 * @param {object} msg Optional-ability prompt payload.
 * @param {object | null | undefined} state RoomState snapshot.
 * @param {string | undefined} sessionId Bot session ID.
 * @returns {boolean} True when a viable target exists (or cannot be determined from state).
 */
function hasViableManualTarget(eff, labelText, msg, state, sessionId) {
  if (!state || !sessionId || !eff) return true;
  if (!MANUAL_TARGET_SELECTION_MODES.has(eff.selectionMode)) return true;

  const candidates = collectManualStepCandidates(eff, msg, state, sessionId);
  if (candidates === null) return true;
  if (candidates.length === 0) return false;

  if (eff.isCost) {
    return candidates.length > 0;
  }

  const action = eff.action;
  if (DESTRUCTIVE_AST_ACTIONS.has(action)) {
    return candidates.some((c) => !c.isOwn);
  }
  if (action === AST_ACTIONS.RESCUE) {
    return candidates.some((c) => !c.isOwn);
  }
  if (action === AST_ACTIONS.MODIFY_STATS) {
    const net = (eff.strengthDir || 0) + (eff.toughnessDir || 0);
    if (net < 0) return candidates.some((c) => !c.isOwn);
    if (net > 0) return candidates.some((c) => c.isOwn);
    return candidates.length > 0;
  }
  if (REINFORCEMENT_AST_ACTIONS.has(action) || PROTECTIVE_AST_ACTIONS.has(action)) {
    return candidates.some((c) => c.isOwn);
  }
  if (action === AST_ACTIONS.PLAY) {
    const zoneOwner = eff.zoneOwner || inferOwnerFromText(labelText);
    return zoneOwner === AST_ZONE_OWNERS.OPPONENT ? false : candidates.length > 0;
  }
  if (INFO_AST_ACTIONS.has(action)) {
    return candidates.length > 0;
  }
  return candidates.length > 0;
}

function getPlayerEntries(state) {
  if (!state?.players) return [];
  return typeof state.players.entries === "function"
    ? Array.from(state.players.entries())
    : Object.entries(state.players);
}

function resolveZoneWeight(zoneName) {
  if (zoneName === ZONES.BATTLEFIELD) return AST_SCORER_WEIGHTS.ZONE_BATTLEFIELD;
  if (zoneName === ZONES.TERRITORY) return AST_SCORER_WEIGHTS.ZONE_TERRITORY;
  if (zoneName === ZONES.HAND) return AST_SCORER_WEIGHTS.ZONE_HAND;
  if (zoneName === ZONES.LAND_OF_BONDAGE) return AST_SCORER_WEIGHTS.ZONE_LOB;
  if (PILE_ZONES_SET.has(zoneName)) return AST_SCORER_WEIGHTS.ZONE_PILE;
  return AST_SCORER_WEIGHTS.ZONE_OTHER;
}

function hasSpecialAbility(card, astLookup) {
  if (!card) return false;
  if (card.templateId && astLookup.getAbilitiesForCard(card, { includeStatic: true }).length > 0) {
    return true;
  }
  if (SideAttributeEvaluator.hasNoExecutableSpecialAbility(card)) {
    return false;
  }
  const text = String(card.SpecialAbility || "").trim().toLowerCase();
  return Boolean(text && text !== "none" && text !== "-");
}

function inferOwnerFromText(text) {
  const lower = String(text || "").toLowerCase();
  if (/\bopponent'?s?\b|\benemy\b/.test(lower)) return AST_ZONE_OWNERS.OPPONENT;
  if (/\byour\b|\byou\b/.test(lower)) return AST_ZONE_OWNERS.CONTROLLER;
  return "";
}

function isBotLosingBattle(state, sessionId) {
  if (!state || !sessionId || !state.battlefield || state.battlefield.length === 0) return false;
  return !evaluateBattlePosition(state.battlefield, state, sessionId).isWinningCleanly;
}

function checkPileNonEmpty(state, scopeName, zoneOwner, sessionId) {
  if (!state || !scopeName) return false;
  const zoneKey = scopeName.replace(/_pile$/, "");
  for (const [ownerId, player] of getPlayerEntries(state)) {
    if (!player) continue;
    if (zoneOwner === AST_ZONE_OWNERS.CONTROLLER && sessionId && ownerId !== sessionId) continue;
    if (zoneOwner === AST_ZONE_OWNERS.OPPONENT && sessionId && ownerId === sessionId) continue;
    if (Array.from(player[zoneKey] || []).length > 0) return true;
  }
  return false;
}

/**
 * Indexes visible cards from `pileCards` and `RoomState` zones by card ID.
 *
 * @param {object | null | undefined} state RoomState snapshot.
 * @param {Array<object>} [pileCards=[]] Optional `pileCards` array from `requestTargetSelection`.
 * @returns {Map<string, object>} Map of card ID to enriched card snapshot.
 */
export function buildCardIndex(state, pileCards = []) {
  const index = new Map();
  const upsert = (card, fallbackZone = "", fallbackOwner = "") => {
    if (!card?.id || index.has(card.id)) return;
    index.set(card.id, {
      ...card,
      zone: card.zone || fallbackZone,
      controllerId: card.controllerId || card.originalOwnerId || fallbackOwner,
    });
  };

  for (const card of toCardArray(pileCards)) upsert(card);
  for (const card of toCardArray(state?.battlefield)) upsert(card, ZONES.BATTLEFIELD);
  for (const card of toCardArray(state?.revealedCards)) upsert(card);
  for (const [ownerId, player] of getPlayerEntries(state)) {
    if (!player) continue;
    for (const zone of INDEX_ZONES) {
      for (const card of toCardArray(player[zone])) upsert(card, zone, ownerId);
    }
  }
  return index;
}

function scoreSingleEffect(eff, labelText, state, sessionId, difficultyProfile) {
  const W = AST_SCORER_WEIGHTS;
  const action = eff.action;
  const zoneOwner = eff.zoneOwner || inferOwnerFromText(labelText);

  if (action === AST_ACTIONS.RESCUE) return W.OPT_RESCUE * difficultyProfile.rescueWeightMultiplier;
  if (action === AST_ACTIONS.DRAW) {
    if (zoneOwner === AST_ZONE_OWNERS.OPPONENT) return -W.OPT_SELF_HARM;
    return zoneOwner === AST_ZONE_OWNERS.BOTH ? Math.round(W.OPT_DRAW * 0.3) : W.OPT_DRAW;
  }
  if (SPECIAL_INITIATIVE_CONTROL_ACTIONS.has(action)) {
    if (zoneOwner === AST_ZONE_OWNERS.CONTROLLER) return -W.OPT_SELF_HARM;
    const base = action === AST_ACTIONS.NEGATE ? W.OPT_NEGATE : W.OPT_INTERRUPT;
    return (
      base * difficultyProfile.controlWeightMultiplier +
      (isBotLosingBattle(state, sessionId) ? W.OPT_LOSING_BATTLE_BONUS : 0)
    );
  }
  if (REINFORCEMENT_AST_ACTIONS.has(action)) {
    if (zoneOwner === AST_ZONE_OWNERS.OPPONENT) return -W.OPT_SELF_HARM;
    const isBattleActive = state?.currentPhase === PHASES.BATTLE && toCardArray(state?.battlefield).length > 0;
    if (!isBattleActive) return -W.OPT_SELF_HARM;
    if (state && sessionId) {
      const me = getPlayer(state, sessionId);
      const hasChars = [...toCardArray(me?.[ZONES.TERRITORY]), ...toCardArray(me?.[ZONES.HAND])].some(
        (c) => BattleCalculator.isCharacter(c),
      );
      if (!hasChars) return 0;
    }
    return W.OPT_BAND + (isBotLosingBattle(state, sessionId) ? W.OPT_LOSING_BATTLE_BONUS : 0);
  }
  if (PROTECTIVE_AST_ACTIONS.has(action)) {
    return zoneOwner === AST_ZONE_OWNERS.OPPONENT ? -W.OPT_SELF_HARM : W.OPT_PROTECT;
  }
  if (action === AST_ACTIONS.MODIFY_STATS) {
    const net = (eff.strengthDir || 0) + (eff.toughnessDir || 0);
    if (net > 0) {
      return zoneOwner === AST_ZONE_OWNERS.OPPONENT ? -W.OPT_SELF_HARM : W.OPT_BUFF_BASE + net * W.OPT_STAT_MULT;
    }
    if (net < 0) {
      return zoneOwner === AST_ZONE_OWNERS.CONTROLLER ? -W.OPT_SELF_HARM : W.OPT_DEBUFF_BASE + Math.abs(net) * W.OPT_STAT_MULT;
    }
    return W.OPT_BUFF_BASE;
  }
  if (DESTRUCTIVE_AST_ACTIONS.has(action)) {
    if (zoneOwner === AST_ZONE_OWNERS.CONTROLLER) return -W.OPT_SELF_HARM;
    if (zoneOwner === AST_ZONE_OWNERS.BOTH && eff.scopes?.includes("battle")) {
      return isBotLosingBattle(state, sessionId)
        ? W.OPT_REMOVAL * difficultyProfile.removalWeightMultiplier
        : -W.OPT_SELF_HARM;
    }
    const inBattle = eff.scopes?.includes("battle");
    return (
      W.OPT_REMOVAL * difficultyProfile.removalWeightMultiplier +
      (inBattle && isBotLosingBattle(state, sessionId) ? W.OPT_LOSING_BATTLE_BONUS : 0)
    );
  }
  if (action === AST_ACTIONS.PLAY) {
    return zoneOwner === AST_ZONE_OWNERS.OPPONENT ? -W.OPT_SELF_HARM : W.OPT_PLAY;
  }
  if (action === AST_ACTIONS.LOOK) return W.OPT_INFO;
  if (action === AST_ACTIONS.REVEAL) {
    return zoneOwner === AST_ZONE_OWNERS.CONTROLLER ? Math.round(W.OPT_INFO * 0.25) : W.OPT_INFO;
  }
  if (UTILITY_ACTIONS.has(action)) return W.OPT_UTILITY;
  if (action === AST_ACTIONS.EXCHANGE) return W.OPT_EXCHANGE;
  if (action === AST_ACTIONS.SHUFFLE) return W.OPT_SHUFFLE;
  return 0;
}

function scoreAbilityOption({ abilityId, action, label, msg, context }) {
  const { state, sessionId, astLookup, difficultyProfile } = context;
  const templateId = msg.templateId || "";
  const abilityMeta = astLookup.getAbilityMeta(templateId, abilityId);
  const { expandedScope } = AstMetadataLookup.stripScopeSuffix(abilityId);
  const steps = abilityMeta
    ? [...abilityMeta.costs, ...abilityMeta.effects]
    : [{ action: String(action || "").toLowerCase(), isCost: false, zoneOwner: "", scopes: [], strengthDir: 0, toughnessDir: 0 }];

  const resolvedLabel = label || msg.promptText;
  let score = 0;
  let hadUnviableManualEffect = false;
  let hadViablePositiveEffect = false;

  for (const step of steps) {
    const stepForCheck =
      expandedScope && (!step.scopes || step.scopes.length === 0)
        ? { ...step, scopes: [expandedScope] }
        : step;
    const viable = hasViableManualTarget(stepForCheck, resolvedLabel, msg, state, sessionId);

    if (step.isCost) {
      if (!viable) {
        return -AST_SCORER_WEIGHTS.OPT_SELF_HARM * 2;
      }
      score -= AST_SCORER_WEIGHTS.OPT_COST_PENALTY;
    } else {
      if (!viable) {
        hadUnviableManualEffect = true;
        continue;
      }
      const effectScore = scoreSingleEffect(step, resolvedLabel, state, sessionId, difficultyProfile);
      if (effectScore > 0) {
        hadViablePositiveEffect = true;
      }
      score += effectScore;
    }
  }

  if (hadUnviableManualEffect && !hadViablePositiveEffect) {
    return -AST_SCORER_WEIGHTS.OPT_SELF_HARM;
  }

  if (expandedScope) {
    const primaryOwner = abilityMeta?.effects?.[0]?.zoneOwner || "";
    if (checkPileNonEmpty(state, expandedScope, primaryOwner, sessionId)) {
      score += AST_SCORER_WEIGHTS.OPT_PILE_NONEMPTY_BONUS;
    }
  }
  const touchesReserve =
    expandedScope === AST_SCOPES.RESERVE_PILE ||
    abilityMeta?.effects?.some((e) => e.scopes?.includes(AST_SCOPES.RESERVE_PILE));
  if (touchesReserve && state && sessionId) {
    score += computeReserveOptionSynergyBonus(state, sessionId);
  }
  return score;
}

function computeReserveOptionSynergyBonus(state, sessionId) {
  const me = getPlayer(state, sessionId);
  if (!me) return 0;
  const reserveCards = toCardArray(me[ZONES.RESERVE]);
  if (reserveCards.length === 0) return 0;

  const boardAndHand = [...toCardArray(me[ZONES.TERRITORY]), ...toCardArray(me[ZONES.HAND])];
  const hasBlocker = boardAndHand.some(
    (c) => CombatClassifier.isEvilCharacter(c) && !c.isParalyzed && !c.isSetAside,
  );
  const hasAttacker = boardAndHand.some(
    (c) => CombatClassifier.isHero(c) && !c.isParalyzed && !c.isSetAside,
  );
  const friendlyChars = [...toCardArray(state.battlefield), ...boardAndHand].filter(
    (c) =>
      (c.controllerId || c.originalOwnerId || sessionId) === sessionId &&
      BattleCalculator.isCharacter(c),
  );

  for (const rc of reserveCards) {
    if (!hasBlocker && CombatClassifier.isEvilCharacter(rc)) {
      return AST_SCORER_WEIGHTS.RESERVE_OPT_SYNERGY_BONUS;
    }
    if (!hasAttacker && CombatClassifier.isHero(rc)) {
      return AST_SCORER_WEIGHTS.RESERVE_OPT_SYNERGY_BONUS;
    }
    const isEnh = CombatClassifier.isGoodEnhancement(rc) || CombatClassifier.isEvilEnhancement(rc);
    if (isEnh && friendlyChars.some((ch) => CombatClassifier.canEnhancementMatchCharacter(rc, ch))) {
      return AST_SCORER_WEIGHTS.RESERVE_OPT_SYNERGY_BONUS;
    }
  }
  return 0;
}

function computeReserveTutorBonus(card, msg, promptCtx, state, sessionId) {
  if (!card || !state || !sessionId) return 0;
  const fromReserve =
    card.zone === ZONES.RESERVE ||
    msg.targetZone === ZONES.RESERVE ||
    promptCtx.expandedScope === AST_SCOPES.RESERVE_PILE;
  if (!fromReserve) return 0;

  const me = getPlayer(state, sessionId);
  if (!me) return 0;

  const W = AST_SCORER_WEIGHTS;
  const boardAndHand = [...toCardArray(me[ZONES.TERRITORY]), ...toCardArray(me[ZONES.HAND])];
  const hasBlocker = boardAndHand.some(
    (c) => CombatClassifier.isEvilCharacter(c) && !c.isParalyzed && !c.isSetAside,
  );
  const hasAttacker = boardAndHand.some(
    (c) => CombatClassifier.isHero(c) && !c.isParalyzed && !c.isSetAside,
  );

  if (!hasBlocker && CombatClassifier.isEvilCharacter(card)) {
    return W.RESERVE_NEEDED_BLOCKER_BONUS;
  }
  if (!hasAttacker && CombatClassifier.isHero(card)) {
    return W.RESERVE_NEEDED_ATTACKER_BONUS;
  }

  const isGoodEnh = CombatClassifier.isGoodEnhancement(card);
  const isEvilEnh = CombatClassifier.isEvilEnhancement(card);
  if (isGoodEnh || isEvilEnh) {
    const matchesRole = (ch) =>
      isGoodEnh ? CombatClassifier.isHero(ch) : CombatClassifier.isEvilCharacter(ch);
    const myBattleChars = toCardArray(state.battlefield).filter(
      (c) =>
        (c.controllerId || c.originalOwnerId) === sessionId &&
        matchesRole(c) &&
        CombatClassifier.canEnhancementMatchCharacter(card, c),
    );
    if (myBattleChars.length > 0) return W.RESERVE_BATTLE_BRIGADE_ENH_BONUS;

    const myBoardChars = boardAndHand.filter(
      (c) => matchesRole(c) && CombatClassifier.canEnhancementMatchCharacter(card, c),
    );
    if (myBoardChars.length > 0) return W.RESERVE_BOARD_BRIGADE_ENH_BONUS;
  }
  return 0;
}

/**
 * Scores `requestOptionalAbility` prompts (optional triggers, Special Initiative, and choice groups).
 *
 * @param {object} [msg={}] Server prompt payload.
 * @param {{ state?: object | null, sessionId?: string, astLookup?: AstMetadataLookup, battleTactics?: BattleTacticsPolicy }} [context={}]
 * @returns {{ itemId: string, accepted: boolean, chosenAbilityId?: string }} Response payload.
 */
export function scoreOptionalAbilityResponse(msg = {}, context = {}) {
  const itemId = msg.itemId || "";
  const astLookup = context.astLookup || getDefaultAstMetadataLookup();
  const difficultyProfile = resolveDifficultyProfile(
    context.difficultyProfile || context.difficulty,
    context.rng,
  );
  const enrichedCtx = { ...context, astLookup, difficultyProfile };
  const acceptThreshold = difficultyProfile.optionalAcceptThreshold || 0;

  if (msg.action === SPECIAL_INITIATIVE_KEY || msg.abilityId === SPECIAL_INITIATIVE_KEY) {
    if (!difficultyProfile.enableSpecialInitiative) {
      return { itemId, accepted: false };
    }
    const directProt = astLookup.getAbilityControlProtection(msg, msg.sourceAbilityId || "", context.state);
    if (directProt.cannotBeInterrupted && directProt.cannotBeNegated) {
      return { itemId, accepted: false };
    }
    if (context.state && context.sessionId) {
      const tactics =
        context.battleTactics ||
        new BattleTacticsPolicy({ astLookup, difficultyProfile });
      const simState = {
        ...context.state,
        battle: { ...(context.state.battle || {}), specialInitiativePlayerId: context.sessionId },
      };
      const counter = tactics.decideSpecialInitiativeAction(simState, context.sessionId, {
        siTriggerCardId: msg.cardId || context.siTriggerCardId || "",
        siTriggerItemId: msg.itemId || context.siTriggerItemId || "",
      });
      return { itemId, accepted: Boolean(counter) };
    }
    return { itemId, accepted: false };
  }

  if (Array.isArray(msg.choices) && msg.choices.length > 0) {
    const enabled = msg.choices
      .map((choice, idx) => ({ choice, idx }))
      .filter(({ choice }) => choice && !choice.disabled && choice.abilityId)
      .map(({ choice, idx }) => ({
        abilityId: choice.abilityId,
        idx,
        score: scoreAbilityOption({
          abilityId: choice.abilityId,
          action: choice.action || msg.action,
          label: choice.label || msg.promptText,
          msg,
          context: enrichedCtx,
        }),
      }));

    if (enabled.length === 0) return { itemId, accepted: false };
    enabled.sort((a, b) => b.score - a.score || a.idx - b.idx);
    const best = enabled[0];
    if (msg.allowDecline === false || best.score > acceptThreshold) {
      return { itemId, accepted: true, chosenAbilityId: best.abilityId };
    }
    return { itemId, accepted: false };
  }

  const singleScore = scoreAbilityOption({
    abilityId: msg.abilityId || "",
    action: msg.action || "",
    label: msg.promptText || "",
    msg,
    context: enrichedCtx,
  });
  return { itemId, accepted: msg.allowDecline === false || singleScore > acceptThreshold };
}

function scorePileTarget(msg, context, promptCtx, base) {
  const { state, sessionId } = context;
  const eligiblePiles = Array.isArray(msg.eligiblePiles) ? msg.eligiblePiles : [];
  if (eligiblePiles.length === 0) {
    return msg.canCancel ? { ...base, cancelled: true } : null;
  }

  const W = AST_SCORER_WEIGHTS;
  const isDestructive = promptCtx.polarity === EFFECT_POLARITY.DESTRUCTIVE;
  const isSupport = promptCtx.polarity === EFFECT_POLARITY.SUPPORT;
  const isInfo = INFO_AST_ACTIONS.has(promptCtx.action);
  const scored = eligiblePiles.map((pile, idx) => {
    let score = 0;
    if (sessionId) {
      const isOwn = pile.ownerId === sessionId;
      if (isDestructive) {
        score = isOwn ? -W.PILE_OPPONENT_BONUS : W.PILE_OPPONENT_BONUS;
      } else if (isInfo) {
        // Looking at one's own hand gives no new information; strongly prefer opponent's hand.
        score = isOwn
          ? (pile.zone === ZONES.HAND ? -W.PILE_OPPONENT_BONUS : Math.round(W.PILE_SELF_BONUS * 0.5))
          : W.PILE_OPPONENT_BONUS;
      } else if (isSupport) {
        score = isOwn ? W.PILE_SELF_BONUS : Math.round(W.PILE_SELF_BONUS * 0.5);
      }
    }

    const owner = getPlayer(state, pile.ownerId);
    const pileLen = owner && pile.zone ? toCardArray(owner[pile.zone]).length : 0;
    if (pileLen > 0) score += W.PILE_NONEMPTY_BONUS + Math.min(pileLen, 20) * W.PILE_SIZE_WEIGHT;
    return { pile, idx, score };
  });

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  if (msg.canCancel && scored[0].score < 0) return { ...base, cancelled: true };
  return { ...base, selectedPileId: scored[0].pile.id };
}

function computeCardValue(card, state, sessionId, oppBattleCharCount, astLookup, difficultyProfile) {
  const W = AST_SCORER_WEIGHTS;
  const stats = getStatSummary(card);
  const isOwn = Boolean(sessionId && (card.controllerId || card.originalOwnerId) === sessionId);
  let value = resolveZoneWeight(card.zone) + stats.total * W.STAT_MULT;

  if (BattleCalculator.isCharacter(card)) value += W.CHARACTER_BONUS;
  if (CombatClassifier.isDominant(card)) value += W.DOMINANT_BONUS;
  if (hasSpecialAbility(card, astLookup)) value += W.ABILITY_BONUS;
  if (!isOwn && card.zone === ZONES.BATTLEFIELD && BattleCalculator.isCharacter(card) && oppBattleCharCount === 1) {
    value += W.LAST_COMBATANT_BONUS * difficultyProfile.lastCombatantMultiplier;
  }
  return value;
}

function resolveSiThreatContext(state, sessionId, context = {}) {
  const siTriggerIds = new Set();
  const activeChronicleThreatIds = new Set();
  let latestOpponentChronicleCardId = "";

  if (context?.siTriggerCardId) {
    siTriggerIds.add(context.siTriggerCardId);
  }

  const isBotInSi = Boolean(sessionId && state?.battle?.specialInitiativePlayerId === sessionId);
  const chronicleItems = toCardArray(state?.effectChronicle?.items);
  for (const item of chronicleItems) {
    if (!item?.cardId || !item.controllerId || item.controllerId === sessionId) continue;
    if (isBotInSi) {
      siTriggerIds.add(item.cardId);
    }
    if (state?.currentPhase === PHASES.BATTLE) {
      activeChronicleThreatIds.add(item.cardId);
    }
  }

  if (siTriggerIds.size === 0 && sessionId && state?.currentPhase === PHASES.BATTLE) {
    const historyItems = toCardArray(state?.effectChronicle?.history);
    for (let i = historyItems.length - 1; i >= 0; i--) {
      const h = historyItems[i];
      if (h?.cardId && h.controllerId && h.controllerId !== sessionId) {
        latestOpponentChronicleCardId = h.cardId;
        break;
      }
    }
  }

  return { siTriggerIds, activeChronicleThreatIds, latestOpponentChronicleCardId };
}

function scoreCardCandidate(card, msg, context, promptCtx, oppBattleCharCount, baseBattlePos, siThreatCtx = null) {
  if (!card) return 0;
  const { state, sessionId, astLookup, difficultyProfile } = context;
  const W = AST_SCORER_WEIGHTS;
  const isOwn = Boolean(sessionId && (card.controllerId || card.originalOwnerId) === sessionId);

  if (msg.abilityId === BATTLE_RESCUE_SELECTION_ID) {
    const special = hasSpecialAbility(card, astLookup);
    return isOwn
      ? (special ? W.SURRENDER_SPECIAL_SOUL_SCORE : W.SURRENDER_VANILLA_SOUL_SCORE)
      : (special ? W.RESCUE_SPECIAL_SOUL_SCORE : W.RESCUE_VANILLA_SOUL_SCORE);
  }

  const cardValue = computeCardValue(card, state, sessionId, oppBattleCharCount, astLookup, difficultyProfile);
  if (promptCtx.polarity === EFFECT_POLARITY.DESTRUCTIVE) {
    if (isOwn) return -cardValue;
    let score = cardValue;
    if (siThreatCtx?.siTriggerIds?.has(card.id)) {
      score += W.SI_TRIGGER_TARGET_BONUS;
    } else if (SPECIAL_INITIATIVE_CONTROL_ACTIONS.has(promptCtx.action)) {
      if (siThreatCtx?.activeChronicleThreatIds?.has(card.id)) {
        score += W.ACTIVE_CHRONICLE_THREAT_BONUS;
      } else if (
        siThreatCtx?.latestOpponentChronicleCardId === card.id &&
        state?.currentPhase === PHASES.BATTLE
      ) {
        score += W.ACTIVE_CHRONICLE_THREAT_BONUS;
      }
    }
    return score;
  }

  if (promptCtx.polarity === EFFECT_POLARITY.SUPPORT) {
    if (REINFORCEMENT_AST_ACTIONS.has(promptCtx.action)) {
      const isBattleActive = state?.currentPhase === PHASES.BATTLE && toCardArray(state?.battlefield).length > 0;
      if (!isOwn || !isBattleActive || card.zone === ZONES.BATTLEFIELD) return -cardValue;
      if (state && baseBattlePos && BattleCalculator.isCharacter(card)) {
        const simBf = [
          ...toCardArray(state.battlefield).map((c) => cloneCardForSim(c)),
          cloneCardForSim(card, { controllerId: sessionId, zone: ZONES.BATTLEFIELD }),
        ];
        const simPos = evaluateBattlePosition(simBf, state, sessionId);
        const myHandEnh = toCardArray(getPlayer(state, sessionId)?.[ZONES.HAND]).filter((e) =>
          CombatClassifier.isHero(card) ? CombatClassifier.isGoodEnhancement(e) : CombatClassifier.isEvilEnhancement(e),
        );
        const synergy = countMatchingEnhancements(card, myHandEnh);
        const stats = getStatSummary(card);
        return (
          (simPos.rank - baseBattlePos.rank) * W.BAND_OUTCOME_MULT +
          stats.total * W.STAT_MULT +
          synergy * W.BAND_SYNERGY_BONUS +
          W.CHARACTER_BONUS
        );
      }
      return cardValue;
    }
    if (ACQUISITION_ACTIONS.has(promptCtx.action) || promptCtx.action === AST_ACTIONS.PLAY) {
      return cardValue + computeReserveTutorBonus(card, msg, promptCtx, state, sessionId);
    }
    if (promptCtx.action === AST_ACTIONS.RESCUE) {
      if (isOwn) return -cardValue;
      const special = hasSpecialAbility(card, astLookup);
      return (special ? W.RESCUE_SPECIAL_SOUL_SCORE : W.RESCUE_VANILLA_SOUL_SCORE) + getStatSummary(card).total;
    }
    return isOwn ? cardValue : -cardValue;
  }

  if (INFO_AST_ACTIONS.has(promptCtx.action)) return cardValue;
  if (msg.targetZone === ZONES.HAND) return -cardValue;
  if (msg.isPileTarget) return cardValue;
  return 0;
}

/**
 * Checks whether a candidate card has active `cannot_be_negated` protection
 * (Dominant inherent CBN, side-level CBN, all abilities CBN, or text fallback).
 *
 * @param {object|null} card Candidate card snapshot.
 * @param {AstMetadataLookup} astLookup AST metadata lookup instance.
 * @returns {boolean} True when the card cannot be negated.
 */
function isCardCannotBeNegated(card, astLookup) {
  if (!card) return false;
  if (CombatClassifier.isDominant(card)) return true;

  if (card.templateId && astLookup) {
    const cardMeta = astLookup.getCardMeta(card.templateId);
    if (cardMeta) {
      const activeSide = astLookup._resolveActiveSideKey?.(cardMeta, card) || "top";
      if (
        cardMeta.sideProtections?.[activeSide]?.cannotBeNegated ||
        cardMeta.sideProtections?.shared?.cannotBeNegated
      ) {
        return true;
      }
      const abilities = astLookup.getAbilitiesForCard(card, { includeStatic: true, starOnly: false });
      if (Array.isArray(abilities) && abilities.length > 0) {
        return abilities.every((ab) => ab.cannotBeNegated || ab.sideCannotBeNegated);
      }
      return false;
    }
  }

  return /\bcannot\s+be\s+negated\b/i.test(String(card.SpecialAbility || ""));
}

/**
 * Scores `requestTargetSelection` prompts by AST action polarity, battle simulation,
 * Lost Soul special ability priority, and `minTargets`/`maxTargets`/`canCancel` rules.
 *
 * @param {object} [msg={}] Server prompt payload.
 * @param {{ state?: object | null, sessionId?: string, astLookup?: AstMetadataLookup }} [context={}]
 * @returns {object | null} Response payload for `selectTarget`, or null.
 */
export function scoreTargetSelectionResponse(msg = {}, context = {}) {
  const astLookup = context.astLookup || getDefaultAstMetadataLookup();
  const difficultyProfile = resolveDifficultyProfile(
    context.difficultyProfile || context.difficulty,
    context.rng,
  );
  const enrichedCtx = { ...context, astLookup, difficultyProfile };
  const base = { abilityId: msg.abilityId || "", itemId: msg.itemId };
  const promptCtx = astLookup.resolvePromptContext({
    msg,
    state: context.state,
    sessionId: context.sessionId,
  });

  if (msg.targetType === "pile") {
    return scorePileTarget(msg, enrichedCtx, promptCtx, base);
  }

  const cardIndex = buildCardIndex(context.state, msg.pileCards);
  const rawEligibleIds = Array.isArray(msg.eligibleCardIds) ? msg.eligibleCardIds : [];
  const eligibleIds =
    promptCtx.action === AST_ACTIONS.NEGATE
      ? rawEligibleIds.filter((id) => !isCardCannotBeNegated(cardIndex.get(id), astLookup))
      : rawEligibleIds;
  const minTargets = Math.max(0, Number(msg.minTargets ?? 0));
  const rawMax = msg.maxTargets !== undefined ? Number(msg.maxTargets) : eligibleIds.length;
  const maxTargets = Number.isFinite(rawMax) ? Math.max(0, rawMax) : eligibleIds.length;

  if (eligibleIds.length < minTargets) {
    return msg.canCancel
      ? { ...base, cancelled: true }
      : { ...base, selectedCardIds: eligibleIds.slice(0, Math.min(eligibleIds.length, maxTargets)) };
  }
  if (eligibleIds.length === 0 && minTargets === 0 && maxTargets === 0 && msg.canCancel) {
    return { ...base, cancelled: true };
  }
  if (eligibleIds.length === 0 && promptCtx.action === AST_ACTIONS.NEGATE && msg.canCancel) {
    return { ...base, cancelled: true };
  }

  const oppBattleCharCount = toCardArray(context.state?.battlefield).filter(
    (c) =>
      context.sessionId &&
      (c.controllerId || c.originalOwnerId) !== context.sessionId &&
      BattleCalculator.isCharacter(c),
  ).length;
  const baseBattlePos =
    context.state?.battlefield?.length > 0 && context.sessionId
      ? evaluateBattlePosition(context.state.battlefield, context.state, context.sessionId)
      : null;
  const siThreatCtx = resolveSiThreatContext(context.state, context.sessionId, enrichedCtx);

  const scored = eligibleIds.map((id, idx) => {
    const card = cardIndex.get(id) || null;
    const baseScore = scoreCardCandidate(
      card,
      msg,
      enrichedCtx,
      promptCtx,
      oppBattleCharCount,
      baseBattlePos,
      siThreatCtx,
    );
    const noise = sampleDifficultyNoise(
      difficultyProfile,
      difficultyProfile.targetNoiseAmplitude,
      `target:${msg.itemId || ""}:${msg.abilityId || ""}:${id}`,
    );
    return {
      id,
      card,
      idx,
      score: baseScore + noise,
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (msg.abilityId === BATTLE_RESCUE_SELECTION_ID && a.card && b.card) {
      const byName = String(a.card.Name || "").localeCompare(String(b.card.Name || ""));
      if (byName !== 0) return byName;
      return String(a.id).localeCompare(String(b.id));
    }
    return a.idx - b.idx;
  });

  if (msg.canCancel && scored.length > 0 && scored.every((s) => s.score < 0)) {
    return { ...base, cancelled: true };
  }

  const mandatoryCount = Math.min(minTargets, maxTargets, scored.length);
  const selected = scored.slice(0, mandatoryCount).map((s) => s.id);
  const limit = Math.min(maxTargets, scored.length);
  for (let i = mandatoryCount; i < limit; i++) {
    if (scored[i].score <= 0) break;
    selected.push(scored[i].id);
  }

  return { ...base, selectedCardIds: selected };
}

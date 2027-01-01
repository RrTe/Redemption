import { ZONES } from "../../../shared/zones.js";
import { STANDARD_WIN_SOULS } from "../../../shared/card-constants.js";
import { BATTLE_STATE_REASON, BATTLE_TYPES } from "../../../shared/battleConstants.js";
import { BattleCalculator } from "../../../shared/BattleCalculator.js";
import { CombatClassifier } from "../../../shared/rules/CombatClassifier.js";
import {
  AST_ACTIONS,
  AST_ZONE_OWNERS,
  ActionType,
  BATTLE_RESOLUTION_OUTCOME,
  BATTLE_TACTICS_WEIGHTS,
  BOT_MESSAGES,
  DRAW_SEQUENCE_WEIGHTS,
  EXTRA_VALUE_AST_ACTIONS,
  INFO_AST_ACTIONS,
  PROTECTIVE_AST_ACTIONS,
  REINFORCEMENT_AST_ACTIONS,
  REMOVAL_AST_ACTIONS,
  SPECIAL_INITIATIVE_CONTROL_ACTIONS,
} from "../config.js";
import { getDefaultAstMetadataLookup } from "./AstMetadataLookup.js";
import { canEnhancementCounterSiSource } from "./SiLegalityPrecheck.js";
import {
  cloneCardForSim,
  evaluateBattlePosition,
  simulateEnhancementPlay,
} from "./BattleSimulator.js";
import { resolveDifficultyProfile, sampleDifficultyNoise } from "./DifficultyProfile.js";
import {
  buildMoveAction,
  computeTerritoryCoords,
  getOpponent,
  getPlayer,
  getRedeemedSoulCount,
  getStatSummary,
  hasOpponentLostSoul,
  isBattleSwingDominant,
  isEvilDefenseDominant,
  isGoodRescueDominant,
  isMoveBlocked,
  isMoveLegal,
  toCardArray,
} from "./TurnPolicyHelpers.js";

const { PHASES, DRAW_STEPS } = BOT_MESSAGES;
const RESOURCE_DRAW_ACTIONS = new Set([
  AST_ACTIONS.DRAW,
  AST_ACTIONS.SEARCH,
  AST_ACTIONS.TAKE,
  AST_ACTIONS.PLAY,
]);
const NON_COMBAT_REMOVAL_SCOPES = new Set(["hand", "territory", "deck", "reserve_pile", "reserve"]);

function isAbilitySelfHarmfulOnly(ability) {
  if (!ability || !Array.isArray(ability.effects) || ability.effects.length === 0) return false;
  const hasPositive = ability.effects.some(
    (eff) =>
      RESOURCE_DRAW_ACTIONS.has(eff.action) ||
      PROTECTIVE_AST_ACTIONS.has(eff.action) ||
      REINFORCEMENT_AST_ACTIONS.has(eff.action) ||
      eff.action === AST_ACTIONS.RESCUE ||
      (eff.action === AST_ACTIONS.MODIFY_STATS && (eff.strengthDir + eff.toughnessDir) > 0 && eff.zoneOwner !== AST_ZONE_OWNERS.OPPONENT) ||
      (REMOVAL_AST_ACTIONS.has(eff.action) && eff.zoneOwner !== AST_ZONE_OWNERS.CONTROLLER),
  );
  if (hasPositive) return false;
  return ability.effects.some(
    (eff) =>
      (REMOVAL_AST_ACTIONS.has(eff.action) && eff.zoneOwner === AST_ZONE_OWNERS.CONTROLLER) ||
      (eff.action === AST_ACTIONS.MODIFY_STATS && (eff.strengthDir + eff.toughnessDir) < 0 && eff.zoneOwner === AST_ZONE_OWNERS.CONTROLLER),
  );
}

/**
 * Tactical battle lookahead policy for regular/special initiative Enhancements,
 * battle outcome-aware blocking/attacking, and Draw Phase sequencing.
 */
export class BattleTacticsPolicy {
  /**
   * @param {{
   *   astLookup?: import('./AstMetadataLookup.js').AstMetadataLookup,
   *   difficulty?: string,
   *   difficultyProfile?: object,
   *   rng?: () => number
   * }} [options={}]
   */
  constructor(options = {}) {
    this.astLookup = options.astLookup || getDefaultAstMetadataLookup();
    this.difficultyProfile = resolveDifficultyProfile(
      options.difficultyProfile || options.difficulty,
      options.rng,
    );
  }

  /**
   * Collects all legal playable Enhancements in hand matching a friendly battle character.
   *
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @param {{ blockedMoveKeys?: Set<string> }} [context={}]
   * @returns {Array<object>} Legal playable Enhancements.
   */
  collectLegalBattleEnhancements(state, mySessionId, context = {}) {
    const myPlayer = getPlayer(state, mySessionId);
    if (!myPlayer) return [];

    const isAttacker = state.activePlayer === mySessionId;
    const battlefield = toCardArray(state.battlefield);
    const myBattleChars = battlefield.filter(
      (c) =>
        (c.controllerId || c.originalOwnerId) === mySessionId &&
        (isAttacker ? CombatClassifier.isHero(c) : CombatClassifier.isEvilCharacter(c)),
    );
    if (myBattleChars.length === 0) return [];

    return toCardArray(myPlayer[ZONES.HAND]).filter((card) => {
      const aligned = isAttacker
        ? CombatClassifier.isGoodEnhancement(card)
        : CombatClassifier.isEvilEnhancement(card);
      if (!aligned) return false;
      if (!myBattleChars.some((ch) => CombatClassifier.canEnhancementMatchCharacter(card, ch))) {
        return false;
      }
      if (isMoveBlocked(context.blockedMoveKeys, ZONES.HAND, ZONES.BATTLEFIELD, card.id)) {
        return false;
      }
      return isMoveLegal(card, state, mySessionId, ZONES.HAND, ZONES.BATTLEFIELD);
    });
  }

  /**
   * Chooses an Enhancement to play during regular battle initiative, or returns null to pass.
   *
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @param {{ blockedMoveKeys?: Set<string> }} [context={}]
   * @returns {object | null} `moveCard` action or null to pass initiative.
   */
  decideInitiativeAction(state, mySessionId, context = {}) {
    if (!this.difficultyProfile.enableEnhancementTactics) {
      return null;
    }
    if (
      !state ||
      state.currentPhase !== PHASES.BATTLE ||
      state.battle?.initiativePlayerId !== mySessionId
    ) {
      return null;
    }

    const legalEnhancements = this.collectLegalBattleEnhancements(state, mySessionId, context);
    const currentPos = evaluateBattlePosition(state.battlefield, state, mySessionId);
    const oppHasBattlePresence = toCardArray(state.battlefield).some(
      (c) => (c.controllerId || c.originalOwnerId) !== mySessionId,
    );
    const scored = [];
    const dominantCandidate = this._evaluateBattleDominantCandidate(
      state,
      mySessionId,
      currentPos,
      context,
    );

    if (legalEnhancements.length === 0 && !dominantCandidate) return null;

    for (const card of legalEnhancements) {
      const { simPos, statGain } = simulateEnhancementPlay(
        card,
        state,
        mySessionId,
        this.astLookup,
        currentPos,
      );
      const outcomeDelta = simPos.rank - currentPos.rank;
      const profile = this.astLookup.getCardBattleProfile(card);
      const { strongEffectScore, extraNonCombatScore } = this._scoreEnhancementAstEffects(
        profile,
        currentPos.isWinningCleanly,
        oppHasBattlePresence,
      );

      if (currentPos.isWinningCleanly) {
        if (
          simPos.rank < currentPos.rank ||
          extraNonCombatScore < BATTLE_TACTICS_WEIGHTS.MIN_WINNING_EXTRA_VALUE
        ) {
          continue;
        }
      } else if (outcomeDelta <= 0 && !(strongEffectScore > 0 && simPos.rank >= currentPos.rank)) {
        continue;
      }

      const effectScore = currentPos.isWinningCleanly ? extraNonCombatScore : strongEffectScore;
      const totalScore =
        outcomeDelta *
          BATTLE_TACTICS_WEIGHTS.OUTCOME_IMPROVEMENT_MULT *
          this.difficultyProfile.outcomeWeightMultiplier +
        effectScore +
        statGain * BATTLE_TACTICS_WEIGHTS.STAT_DELTA_WEIGHT;
      const resourceCost = this._computeEnhancementResourceCost(
        profile,
        strongEffectScore,
        extraNonCombatScore,
        statGain,
      );

      const effectTags = Array.from(profile.actions);
      const effectTag = effectTags.length > 0 ? effectTags.join("+") : "stats";
      scored.push({
        card,
        totalScore,
        outcomeDelta,
        simPosRank: simPos.rank,
        strongEffectScore,
        statGain,
        resourceCost,
        effectTag,
      });
    }

    if (scored.length === 0 && !dominantCandidate) return null;

    let best = null;
    const winningScored =
      this.difficultyProfile.enableEnhancementConservation && !currentPos.isWinningCleanly
        ? scored.filter((entry) => entry.simPosRank >= BATTLE_TACTICS_WEIGHTS.OUTCOME_RANK_WIN)
        : [];

    if (winningScored.length > 1) {
      winningScored.sort(
        (a, b) =>
          b.simPosRank - a.simPosRank ||
          a.resourceCost - b.resourceCost ||
          a.strongEffectScore - b.strongEffectScore ||
          a.statGain - b.statGain ||
          String(a.card.id).localeCompare(String(b.card.id)),
      );
      best = winningScored[0];
    } else if (scored.length > 0) {
      scored.sort(
        (a, b) =>
          b.totalScore - a.totalScore ||
          b.outcomeDelta - a.outcomeDelta ||
          b.strongEffectScore - a.strongEffectScore ||
          String(a.card.id).localeCompare(String(b.card.id)),
      );
      best = scored[0];
    }

    if (dominantCandidate && (!best || dominantCandidate.totalScore > best.totalScore)) {
      const myPlayer = getPlayer(state, mySessionId);
      return buildMoveAction({
        state,
        fromZone: ZONES.HAND,
        toZone: ZONES.TERRITORY,
        card: dominantCandidate.card,
        coords: computeTerritoryCoords(myPlayer, dominantCandidate.card, mySessionId),
        reason: dominantCandidate.reason,
        astLookup: this.astLookup,
      });
    }

    const deltaSign = best.outcomeDelta >= 0 ? `+${best.outcomeDelta}` : `${best.outcomeDelta}`;
    const conservedTag = winningScored.length > 1 ? `, conservedCost=${Math.round(best.resourceCost)}` : "";
    return buildMoveAction({
      state,
      fromZone: ZONES.HAND,
      toZone: ZONES.BATTLEFIELD,
      card: best.card,
      coords: { targetPlayerId: mySessionId },
      reason: `Play Enhancement '${best.card.Name || best.card.id}' in Battle Initiative [delta=${deltaSign}, score=${Math.round(best.totalScore)}${conservedTag}, effect=${best.effectTag}]`,
      astLookup: this.astLookup,
    });
  }

  /**
   * Chooses a legal REG-compliant `interrupt` or `negate` Enhancement to counter
   * Special Initiative, or returns null to pass.
   *
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @param {{ blockedMoveKeys?: Set<string> }} [context={}]
   * @returns {object | null} `moveCard` action or null to pass Special Initiative.
   */
  decideSpecialInitiativeAction(state, mySessionId, context = {}) {
    if (!this.difficultyProfile.enableSpecialInitiative) {
      return null;
    }
    if (
      !state ||
      state.currentPhase !== PHASES.BATTLE ||
      state.battle?.specialInitiativePlayerId !== mySessionId
    ) {
      return null;
    }

    const siItem = this._findActiveSpecialInitiativeItem(state, mySessionId, context);
    const siProtection = siItem
      ? this.astLookup.getAbilityControlProtection(siItem, "", state)
      : { cannotBeInterrupted: false, cannotBeNegated: false };
    if (siProtection.cannotBeInterrupted && siProtection.cannotBeNegated) {
      return null;
    }

    const legalEnhancements = this.collectLegalBattleEnhancements(state, mySessionId, context);
    if (legalEnhancements.length === 0) return null;

    const scored = [];
    for (const card of legalEnhancements) {
      const precheck = canEnhancementCounterSiSource({
        enhCard: card,
        siItem,
        siProtection,
        state,
        mySessionId,
        astLookup: this.astLookup,
      });
      if (!precheck.legal) continue;
      const evaluated = this._scoreSpecialInitiativeCard(
        card,
        siProtection,
        precheck.allowedActions,
      );
      if (evaluated.score >= BATTLE_TACTICS_WEIGHTS.SI_MIN_PLAY_SCORE) {
        scored.push({ card, score: evaluated.score, siReason: evaluated.reason });
      }
    }

    if (scored.length === 0) return null;
    scored.sort(
      (a, b) => b.score - a.score || String(a.card.id).localeCompare(String(b.card.id)),
    );

    const best = scored[0];
    return buildMoveAction({
      state,
      fromZone: ZONES.HAND,
      toZone: ZONES.BATTLEFIELD,
      card: best.card,
      coords: { targetPlayerId: mySessionId },
      reason: `Counter Special Initiative with '${best.card.Name || best.card.id}' [score=${Math.round(best.score)}, reason=${best.siReason}]`,
      astLookup: this.astLookup,
    });
  }

  /**
   * Scores a candidate Evil Character block using `BattleCalculator` outcome simulation.
   * On `hard` difficulty, runs a targeted 2-ply check rewarding a smaller blocker that
   * intentionally induces `LOSING_NUMBERS` initiative when backed by a winning Evil Enhancement.
   *
   * @param {{ card: object, synergy: number }} candidate Block candidate.
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @returns {{ score: number, outcomeRank: number }} Tactical block score.
   */
  scoreBlockCandidate(candidate, state, mySessionId) {
    const simBf = [
      ...toCardArray(state?.battlefield).map((c) => cloneCardForSim(c)),
      cloneCardForSim(candidate.card, { controllerId: mySessionId, zone: ZONES.BATTLEFIELD }),
    ];
    const pos = evaluateBattlePosition(simBf, state, mySessionId, {
      lastBattleCardPlayerId: mySessionId,
      blockOccurred: true,
    });
    const stats = getStatSummary(candidate.card);
    const noise = sampleDifficultyNoise(
      this.difficultyProfile,
      this.difficultyProfile.decisionNoiseAmplitude,
      `block:${state?.round || 0}:${state?.activePlayer || ""}:${toCardArray(state?.battlefield).length}:${candidate.card?.id || ""}`,
    );
    let score =
      pos.rank *
        BATTLE_TACTICS_WEIGHTS.BLOCK_OUTCOME_MULT *
        this.difficultyProfile.outcomeWeightMultiplier +
      (candidate.synergy || 0) * BATTLE_TACTICS_WEIGHTS.BLOCK_BRIGADE_BONUS +
      stats.total +
      noise;

    if (this.difficultyProfile.enableTwoPlyBlockCheck) {
      score += this._computeTwoPlyBlockBonus(candidate.card, simBf, pos, state, mySessionId);
    }

    const hasSavingSupport = this._hasSavingBlockSupport(
      candidate.card,
      simBf,
      pos,
      state,
      mySessionId,
    );

    return {
      outcomeRank: pos.rank,
      score,
      hasSavingSupport,
    };
  }

  /**
   * Determines whether the bot should accept and block a `Battle Challenge` (REG p. 94).
   * Declines by default since no Lost Soul can be lost, unless:
   *  (a) the blocker clearly defeats the attacker (or survives with a strong block/battle ability), or
   *  (b) the bot has a matching playable Evil Enhancement generating meaningful value without
   *      losing the blocker pointlessly.
   *
   * @param {{ card: object, synergy?: number }} candidate Block candidate.
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @returns {{ shouldBlock: boolean, reason: string }} Decision and reason tag.
   */
  shouldBlockBattleChallenge(candidate, state, mySessionId) {
    if (!candidate?.card || !state || !mySessionId) {
      return { shouldBlock: false, reason: "invalid_candidate" };
    }

    const simBf = [
      ...toCardArray(state.battlefield).map((c) => cloneCardForSim(c)),
      cloneCardForSim(candidate.card, { controllerId: mySessionId, zone: ZONES.BATTLEFIELD }),
    ];
    const basePos = evaluateBattlePosition(simBf, state, mySessionId, {
      lastBattleCardPlayerId: mySessionId,
      blockOccurred: true,
    });

    const winRank =
      BATTLE_TACTICS_WEIGHTS.DEFENDER_OUTCOME_RANKS[BATTLE_RESOLUTION_OUTCOME.EVIL_WINS] ?? 5;
    const stalemateRank =
      BATTLE_TACTICS_WEIGHTS.DEFENDER_OUTCOME_RANKS[BATTLE_RESOLUTION_OUTCOME.STALEMATE] ?? 3;

    // (a) Clear win by numbers
    if (basePos.rank >= winRank) {
      return { shouldBlock: true, reason: "clear_win" };
    }

    // (a) Strong on-block / battle ability without losing the character
    if (basePos.rank >= stalemateRank && this._hasStrongBlockAbility(candidate.card)) {
      return { shouldBlock: true, reason: "strong_block_ability" };
    }

    // (b) Playable matching Evil Enhancement with meaningful value & non-losing survival
    const myPlayer = getPlayer(state, mySessionId);
    const matchingEnhs = toCardArray(myPlayer?.[ZONES.HAND]).filter(
      (enh) =>
        CombatClassifier.isEvilEnhancement(enh) &&
        CombatClassifier.canEnhancementMatchCharacter(enh, candidate.card),
    );
    if (matchingEnhs.length === 0) {
      return { shouldBlock: false, reason: "decline_battle_challenge" };
    }

    const simState = {
      ...state,
      currentPhase: PHASES.BATTLE,
      battlefield: simBf,
      battle: {
        ...(state.battle || {}),
        blockOccurred: true,
        lastCardPlayedPlayerId: mySessionId,
        initiativePlayerId: mySessionId,
      },
    };
    const minValueScore = BATTLE_TACTICS_WEIGHTS.VALUE_EFFECT_BONUS;

    for (const enh of matchingEnhs) {
      const { simPos } = simulateEnhancementPlay(
        enh,
        simState,
        mySessionId,
        this.astLookup,
        basePos,
      );
      if (simPos.rank < stalemateRank) continue;

      const profile = this.astLookup.getCardBattleProfile(enh);
      const { strongEffectScore, extraNonCombatScore } = this._scoreEnhancementAstEffects(
        profile,
        false,
        true,
      );
      const hasMeaningfulValue =
        strongEffectScore >= minValueScore ||
        extraNonCombatScore >= minValueScore ||
        simPos.rank >= winRank;
      if (hasMeaningfulValue) {
        return { shouldBlock: true, reason: "value_enhancement" };
      }
    }

    return { shouldBlock: false, reason: "decline_battle_challenge" };
  }

  /** @private */
  _hasStrongBlockAbility(ecCard) {
    if (!ecCard || !this.astLookup) return false;
    const abilities = this.astLookup.getAbilitiesForCard(ecCard, {
      includeStatic: false,
      starOnly: false,
    });
    if (!Array.isArray(abilities) || abilities.length === 0) return false;
    for (const ab of abilities) {
      for (const eff of ab.effects || []) {
        if (
          (REMOVAL_AST_ACTIONS.has(eff.action) && eff.zoneOwner !== AST_ZONE_OWNERS.CONTROLLER) ||
          (EXTRA_VALUE_AST_ACTIONS.has(eff.action) && eff.zoneOwner !== AST_ZONE_OWNERS.OPPONENT) ||
          (REINFORCEMENT_AST_ACTIONS.has(eff.action) && eff.zoneOwner !== AST_ZONE_OWNERS.OPPONENT) ||
          (SPECIAL_INITIATIVE_CONTROL_ACTIONS.has(eff.action) && eff.zoneOwner !== AST_ZONE_OWNERS.CONTROLLER)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Scores a candidate Hero rescue attacker against opponent's Territory Evil Characters.
   * On `hard` difficulty, runs a targeted 2-ply check rewarding a smaller Hero that
   * intentionally induces `LOSING_NUMBERS` initiative when backed by a winning hand Enhancement.
   *
   * @param {{ card: object, synergy: number }} candidate Hero candidate.
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @returns {number} Tactical rescue score.
   */
  scoreRescueCandidate(candidate, state, mySessionId) {
    const stats = getStatSummary(candidate.card);
    const noise = sampleDifficultyNoise(
      this.difficultyProfile,
      this.difficultyProfile.decisionNoiseAmplitude,
      `rescue:${state?.round || 0}:${state?.activePlayer || ""}:${candidate.card?.id || ""}`,
    );
    const abilityBonus = this._scoreHeroRescueAbility(candidate.card);
    const matchBonus =
      (candidate.synergy || 0) > 0 ? BATTLE_TACTICS_WEIGHTS.RESCUE_HAS_ENHANCEMENT_BONUS : 0;
    const baseScore =
      stats.total +
      (candidate.synergy || 0) * BATTLE_TACTICS_WEIGHTS.RESCUE_BRIGADE_BONUS +
      matchBonus +
      abilityBonus +
      noise;
    const opponent = getOpponent(state, mySessionId);
    if (!opponent) return baseScore;

    const oppEcs = toCardArray(opponent[ZONES.TERRITORY]).filter(
      (c) => CombatClassifier.isEvilCharacter(c) && !c.isParalyzed && !c.isSetAside,
    );
    if (oppEcs.length === 0) return baseScore;

    oppEcs.sort((a, b) => getStatSummary(b).total - getStatSummary(a).total);
    const strongestEc = cloneCardForSim(oppEcs[0], {
      controllerId: opponent.sessionId,
      zone: ZONES.BATTLEFIELD,
    });
    const heroSim = cloneCardForSim(candidate.card, {
      controllerId: mySessionId,
      zone: ZONES.BATTLEFIELD,
    });
    const resolution = BattleCalculator.resolveOutcome({
      battlefield: [heroSim, strongestEc],
      activePlayerId: mySessionId,
      defenderPlayerId: opponent.sessionId,
      blockOccurred: true,
      rescueAttemptOccurred: true,
    });
    const attackerRank = BATTLE_TACTICS_WEIGHTS.ATTACKER_OUTCOME_RANKS[resolution.outcome] ?? 0;
    let totalScore =
      baseScore +
      attackerRank *
        BATTLE_TACTICS_WEIGHTS.RESCUE_OUTCOME_BONUS *
        this.difficultyProfile.outcomeWeightMultiplier;

    if (this.difficultyProfile.enableTwoPlyRescueCheck) {
      totalScore += this._computeTwoPlyRescueBonus(
        candidate.card,
        heroSim,
        strongestEc,
        state,
        mySessionId,
        opponent.sessionId,
      );
    }

    return totalScore;
  }

  /**
   * Builds an ordered `submitDrawSequence` action from activatable Star or Lost Soul cards.
   *
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @returns {object} FSM action descriptor for `submitDrawSequence`.
   */
  decideDrawSequenceAction(state, mySessionId) {
    const step = state?.drawStep || "";
    const isStarStep = step === DRAW_STEPS.ACTIVE_STARS || step === DRAW_STEPS.OPPONENT_STARS;
    const myPlayer = getPlayer(state, mySessionId);
    const zoneCards = myPlayer
      ? toCardArray(myPlayer[isStarStep ? ZONES.HAND : ZONES.LAND_OF_BONDAGE])
      : [];

    const scored = [];
    for (const card of zoneCards) {
      const actions = toCardArray(card.availableActions);
      if (actions.length === 0) continue;

      const matchingActions = actions.filter((a) =>
        isStarStep
          ? a.type === ActionType.ACTIVATE_STAR_ABILITY ||
            (a.type === ActionType.ACTIVATE_ABILITY &&
              (card.IsStarCard || String(card.Class || "").toLowerCase().includes("star")))
          : a.type === ActionType.ACTIVATE_ABILITY,
      );
      if (matchingActions.length === 0) continue;

      const isMandatory = matchingActions.some((a) => Boolean(a.isMandatory));
      if (!this.difficultyProfile.enableDrawSequencing && !isMandatory) {
        continue;
      }
      const executableAbilities = this.astLookup
        .getAbilitiesForCard(card, { starOnly: isStarStep })
        .filter((ab) => ab.orderedSteps.length > 0);
      if (executableAbilities.length === 0) continue;

      const hasResource = executableAbilities.some((ab) =>
        ab.effects.some(
          (e) => RESOURCE_DRAW_ACTIONS.has(e.action) && e.zoneOwner !== AST_ZONE_OWNERS.OPPONENT,
        ),
      );
      const allSelfHarm = executableAbilities.every((ab) => isAbilitySelfHarmfulOnly(ab));
      let priority;
      if (hasResource) {
        priority = DRAW_SEQUENCE_WEIGHTS.RESOURCE_PRIORITY;
      } else if (allSelfHarm && !isMandatory) {
        continue;
      } else {
        priority = DRAW_SEQUENCE_WEIGHTS.BOARD_PRIORITY;
      }

      if (isMandatory) priority += DRAW_SEQUENCE_WEIGHTS.MANDATORY_BONUS;
      scored.push({ cardId: card.id, priority });
    }

    scored.sort(
      (a, b) => b.priority - a.priority || String(a.cardId).localeCompare(String(b.cardId)),
    );
    const orderedCardIds = scored.map((item) => item.cardId);

    return {
      key: `draw:${state?.round || 0}:${state?.activePlayer || ""}:${step}:${orderedCardIds.join(",")}`,
      messageType: BOT_MESSAGES.SUBMIT_DRAW_SEQUENCE,
      payload: { step, orderedCardIds },
      reason: orderedCardIds.length > 0
        ? `Activate ${orderedCardIds.length} card(s) in draw step '${step}'`
        : `Pass draw step '${step}'`,
    };
  }

  /**
   * Determines whether a Rescue Attempt with `candidate` is viable against the opponent's
   * open Evil Characters (including the bot's matching Good Enhancements in hand).
   * Returns `false` only when the Hero loses cleanly with no battle ability and no
   * saving Enhancement/trade (except during a risk-free `Battle Challenge`).
   *
   * @param {{ card: object }} candidate Hero rescue candidate.
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @returns {boolean} True when the rescue attempt should be declared.
   */
  shouldAttemptRescue(candidate, state, mySessionId) {
    if (!candidate?.card || !state || !mySessionId) return false;
    if (state.battle?.battleType === BATTLE_TYPES.BATTLE_CHALLENGE) return true;

    const opponent = getOpponent(state, mySessionId);
    if (!opponent) return true;

    const oppEcs = toCardArray(opponent[ZONES.TERRITORY]).filter(
      (c) => CombatClassifier.isEvilCharacter(c) && !c.isParalyzed && !c.isSetAside,
    );
    if (oppEcs.length === 0) return true;

    // If the Hero itself has a meaningful battle ability, attacking is worthwhile.
    if (this._hasStrongBlockAbility(candidate.card)) return true;

    oppEcs.sort((a, b) => getStatSummary(b).total - getStatSummary(a).total);
    const strongestEc = cloneCardForSim(oppEcs[0], {
      controllerId: opponent.sessionId,
      zone: ZONES.BATTLEFIELD,
    });
    const heroSim = cloneCardForSim(candidate.card, {
      controllerId: mySessionId,
      zone: ZONES.BATTLEFIELD,
    });
    const bf1v1 = [heroSim, strongestEc];
    const resolution = BattleCalculator.resolveOutcome({
      battlefield: bf1v1,
      activePlayerId: mySessionId,
      defenderPlayerId: opponent.sessionId,
      blockOccurred: true,
      rescueAttemptOccurred: true,
    });

    if (
      resolution.outcome === BATTLE_RESOLUTION_OUTCOME.HERO_WINS ||
      resolution.outcome === BATTLE_RESOLUTION_OUTCOME.MUTUAL_DESTRUCTION ||
      resolution.outcome === BATTLE_RESOLUTION_OUTCOME.STALEMATE
    ) {
      return true;
    }

    // Check matching Good Enhancements in hand for a swing, trade, or strong battle effect.
    const myPlayer = getPlayer(state, mySessionId);
    const matchingHandEnhs = toCardArray(myPlayer?.[ZONES.HAND]).filter(
      (enh) =>
        CombatClassifier.isGoodEnhancement(enh) &&
        CombatClassifier.canEnhancementMatchCharacter(enh, candidate.card),
    );
    if (matchingHandEnhs.length === 0) return false;

    const simState1v1 = {
      ...state,
      activePlayer: mySessionId,
      currentPhase: PHASES.BATTLE,
      battlefield: bf1v1,
      battle: {
        ...(state.battle || {}),
        blockOccurred: true,
        lastCardPlayedPlayerId: opponent.sessionId,
        initiativePlayerId: mySessionId,
      },
    };
    const basePos1v1 = evaluateBattlePosition(bf1v1, simState1v1, mySessionId, {
      lastBattleCardPlayerId: opponent.sessionId,
      blockOccurred: true,
    });
    const minValueScore = BATTLE_TACTICS_WEIGHTS.VALUE_EFFECT_BONUS;
    const attackerStalemateRank =
      BATTLE_TACTICS_WEIGHTS.ATTACKER_OUTCOME_RANKS[BATTLE_RESOLUTION_OUTCOME.STALEMATE] ?? 2;

    for (const enh of matchingHandEnhs) {
      const { simPos } = simulateEnhancementPlay(
        enh,
        simState1v1,
        mySessionId,
        this.astLookup,
        basePos1v1,
      );
      if (simPos.rank >= attackerStalemateRank) {
        return true;
      }
      const enhProfile = this.astLookup.getCardBattleProfile(enh);
      const { strongEffectScore } = this._scoreEnhancementAstEffects(enhProfile, false, true);
      if (strongEffectScore >= minValueScore) {
        return true;
      }
    }

    return false;
  }

  /** @private */
  _computeTwoPlyRescueBonus(heroCard, heroSim, strongestEc, state, mySessionId, defenderId) {
    const bf1v1 = [heroSim, strongestEc];
    const eval1v1 = BattleCalculator.evaluateBattle({
      battlefield: bf1v1,
      activePlayerId: mySessionId,
      defenderPlayerId: defenderId,
      lastBattleCardPlayerId: defenderId,
      currentPhase: PHASES.BATTLE,
      blockOccurred: true,
    });

    if (
      eval1v1.stateReason !== BATTLE_STATE_REASON.LOSING_NUMBERS ||
      eval1v1.initiativePlayerId !== mySessionId
    ) {
      return 0;
    }

    const myPlayer = getPlayer(state, mySessionId);
    const matchingHandEnhs = toCardArray(myPlayer?.[ZONES.HAND]).filter(
      (enh) =>
        CombatClassifier.isGoodEnhancement(enh) &&
        CombatClassifier.canEnhancementMatchCharacter(enh, heroCard),
    );
    if (matchingHandEnhs.length === 0) return 0;

    const simState1v1 = {
      ...state,
      activePlayer: mySessionId,
      currentPhase: PHASES.BATTLE,
      battlefield: bf1v1,
      battle: {
        ...(state.battle || {}),
        blockOccurred: true,
        lastCardPlayedPlayerId: defenderId,
      },
    };
    const basePos1v1 = evaluateBattlePosition(bf1v1, simState1v1, mySessionId, {
      lastBattleCardPlayerId: defenderId,
      blockOccurred: true,
    });

    let bestBonus = 0;
    for (const enh of matchingHandEnhs) {
      const { simPos, statGain } = simulateEnhancementPlay(
        enh,
        simState1v1,
        mySessionId,
        this.astLookup,
        basePos1v1,
      );
      const enhProfile = this.astLookup.getCardBattleProfile(enh);
      const { strongEffectScore } = this._scoreEnhancementAstEffects(enhProfile, false, true);
      const flipsToWin = simPos.rank >= BATTLE_TACTICS_WEIGHTS.OUTCOME_RANK_WIN;
      const strongNonDegradingEffect =
        strongEffectScore >= BATTLE_TACTICS_WEIGHTS.HARD_TWO_PLY_STRONG_EFFECT_MIN &&
        simPos.rank >= basePos1v1.rank;

      if (flipsToWin || strongNonDegradingEffect) {
        const effectPart =
          Math.min(strongEffectScore, BATTLE_TACTICS_WEIGHTS.HARD_TWO_PLY_EFFECT_CAP) *
          BATTLE_TACTICS_WEIGHTS.HARD_TWO_PLY_EFFECT_SCALE;
        const candidateBonus =
          BATTLE_TACTICS_WEIGHTS.HARD_TWO_PLY_INITIATIVE_BONUS +
          effectPart +
          Math.max(0, statGain);
        if (candidateBonus > bestBonus) bestBonus = candidateBonus;
      }
    }

    return bestBonus;
  }

  /** @private */
  _computeTwoPlyBlockBonus(ecCard, simBf, basePos, state, mySessionId) {
    const activePlayerId = state?.activePlayer || "";
    const evalBlock = BattleCalculator.evaluateBattle({
      battlefield: simBf,
      activePlayerId,
      defenderPlayerId: mySessionId,
      lastBattleCardPlayerId: mySessionId,
      currentPhase: PHASES.BATTLE,
      blockOccurred: true,
    });

    if (
      evalBlock.stateReason !== BATTLE_STATE_REASON.LOSING_NUMBERS ||
      evalBlock.initiativePlayerId !== mySessionId
    ) {
      return 0;
    }

    const myPlayer = getPlayer(state, mySessionId);
    const matchingHandEnhs = toCardArray(myPlayer?.[ZONES.HAND]).filter(
      (enh) =>
        CombatClassifier.isEvilEnhancement(enh) &&
        CombatClassifier.canEnhancementMatchCharacter(enh, ecCard),
    );
    if (matchingHandEnhs.length === 0) return 0;

    const simState = {
      ...state,
      currentPhase: PHASES.BATTLE,
      battlefield: simBf,
      battle: {
        ...(state?.battle || {}),
        blockOccurred: true,
        lastCardPlayedPlayerId: mySessionId,
        initiativePlayerId: mySessionId,
      },
    };
    const stalemateRank =
      BATTLE_TACTICS_WEIGHTS.DEFENDER_OUTCOME_RANKS[BATTLE_RESOLUTION_OUTCOME.STALEMATE];

    let bestBonus = 0;
    for (const enh of matchingHandEnhs) {
      const { simPos, statGain } = simulateEnhancementPlay(
        enh,
        simState,
        mySessionId,
        this.astLookup,
        basePos,
      );
      const enhProfile = this.astLookup.getCardBattleProfile(enh);
      const { strongEffectScore } = this._scoreEnhancementAstEffects(enhProfile, false, true);
      const flipsToBlockWinOrStalemate = simPos.rank >= stalemateRank;
      const strongNonDegradingEffect =
        strongEffectScore >= BATTLE_TACTICS_WEIGHTS.HARD_TWO_PLY_STRONG_EFFECT_MIN &&
        simPos.rank >= basePos.rank;

      if (flipsToBlockWinOrStalemate || strongNonDegradingEffect) {
        const effectiveRank = Math.max(
          simPos.rank,
          strongNonDegradingEffect
            ? BATTLE_TACTICS_WEIGHTS.HARD_TWO_PLY_BLOCK_STRONG_EFFECT_RANK
            : simPos.rank,
        );
        const rankGain = Math.max(0, effectiveRank - basePos.rank);
        const outcomeBonus =
          rankGain *
          BATTLE_TACTICS_WEIGHTS.BLOCK_OUTCOME_MULT *
          this.difficultyProfile.outcomeWeightMultiplier *
          BATTLE_TACTICS_WEIGHTS.HARD_TWO_PLY_BLOCK_OUTCOME_DISCOUNT;
        const effectPart =
          Math.min(strongEffectScore, BATTLE_TACTICS_WEIGHTS.HARD_TWO_PLY_EFFECT_CAP) *
          BATTLE_TACTICS_WEIGHTS.HARD_TWO_PLY_EFFECT_SCALE;
        const candidateBonus =
          outcomeBonus +
          BATTLE_TACTICS_WEIGHTS.HARD_TWO_PLY_BLOCK_INITIATIVE_BONUS +
          effectPart +
          Math.max(0, statGain);
        if (candidateBonus > bestBonus) bestBonus = candidateBonus;
      }
    }

    return bestBonus;
  }

  /** @private */
  _computeEnhancementResourceCost(profile, strongEffectScore, extraNonCombatScore, statGain) {
    const W = BATTLE_TACTICS_WEIGHTS;
    const siCounterCost = profile.hasSpecialInitiativeCounter ? W.CONSERVATION_SI_COUNTER_COST : 0;
    return (
      strongEffectScore * W.CONSERVATION_EFFECT_COST_MULT +
      extraNonCombatScore * W.CONSERVATION_EXTRA_VALUE_COST_MULT +
      siCounterCost +
      Math.max(0, statGain) * W.CONSERVATION_STAT_COST_WEIGHT
    );
  }

  /** @private */
  _findActiveSpecialInitiativeItem(state, mySessionId = "", context = {}) {
    if (context?.siSourceItem) {
      return context.siSourceItem;
    }
    const items = Array.from(state?.effectChronicle?.items || []);
    if (items.length === 0) {
      return state?.battle?.specialInitiativeAbility || null;
    }
    const pending = items.find((item) => Boolean(item?.pendingSpecialInitiative));
    if (pending) return pending;
    if (context?.siTriggerItemId) {
      const byId = items.find((item) => item?.id === context.siTriggerItemId);
      if (byId) return byId;
    }
    if (context?.siTriggerCardId) {
      const byCard = items.find((item) => item?.cardId === context.siTriggerCardId);
      if (byCard) return byCard;
    }
    if (mySessionId) {
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i]?.controllerId && items[i].controllerId !== mySessionId) {
          return items[i];
        }
      }
    }
    return items[0] || null;
  }

  /** @private */
  _scoreEnhancementAstEffects(profile, isWinningCleanly, oppHasBattlePresence = true) {
    let strongEffectScore = 0;
    let extraNonCombatScore = 0;
    const W = BATTLE_TACTICS_WEIGHTS;
    const dp = this.difficultyProfile;

    for (const eff of profile.effects) {
      if (SPECIAL_INITIATIVE_CONTROL_ACTIONS.has(eff.action)) {
        if (eff.zoneOwner === AST_ZONE_OWNERS.CONTROLLER) continue;
        if (oppHasBattlePresence && !isWinningCleanly) {
          const baseControl =
            eff.action === AST_ACTIONS.NEGATE
              ? W.CONTROL_NEGATE_BONUS
              : W.CONTROL_INTERRUPT_BONUS;
          strongEffectScore += baseControl * dp.controlWeightMultiplier;
        }
      } else if (REMOVAL_AST_ACTIONS.has(eff.action)) {
        if (eff.zoneOwner === AST_ZONE_OWNERS.CONTROLLER) continue;
        const isSymmetricBattle =
          eff.zoneOwner === AST_ZONE_OWNERS.BOTH &&
          eff.scopes.length > 0 &&
          eff.scopes.every((s) => s === "battle");
        if (!isSymmetricBattle || !isWinningCleanly) {
          strongEffectScore += W.REMOVAL_EFFECT_BONUS * dp.removalWeightMultiplier;
        }
        if (
          (eff.zoneOwner === AST_ZONE_OWNERS.OPPONENT || eff.zoneOwner === AST_ZONE_OWNERS.EITHER) &&
          eff.scopes.some((s) => NON_COMBAT_REMOVAL_SCOPES.has(s))
        ) {
          extraNonCombatScore += W.VALUE_EFFECT_BONUS;
        }
      } else if (PROTECTIVE_AST_ACTIONS.has(eff.action)) {
        if (eff.zoneOwner !== AST_ZONE_OWNERS.OPPONENT) {
          strongEffectScore += W.DEFENSIVE_EFFECT_BONUS;
        }
      } else if (REINFORCEMENT_AST_ACTIONS.has(eff.action)) {
        if (eff.zoneOwner !== AST_ZONE_OWNERS.OPPONENT) {
          strongEffectScore += W.REINFORCEMENT_EFFECT_BONUS;
        }
      } else if (eff.action === AST_ACTIONS.RESCUE) {
        const rescueVal = W.RESCUE_EFFECT_BONUS * dp.rescueWeightMultiplier;
        strongEffectScore += rescueVal;
        extraNonCombatScore += rescueVal;
      } else if (EXTRA_VALUE_AST_ACTIONS.has(eff.action)) {
        if (eff.zoneOwner !== AST_ZONE_OWNERS.OPPONENT) {
          strongEffectScore += W.VALUE_EFFECT_BONUS;
          extraNonCombatScore += W.VALUE_EFFECT_BONUS;
        }
      } else if (INFO_AST_ACTIONS.has(eff.action)) {
        if (eff.action === AST_ACTIONS.LOOK || eff.zoneOwner !== AST_ZONE_OWNERS.CONTROLLER) {
          strongEffectScore += W.INFO_EFFECT_BONUS;
          extraNonCombatScore += W.INFO_EFFECT_BONUS;
        }
      }
    }

    return { strongEffectScore, extraNonCombatScore };
  }

  /** @private */
  _scoreSpecialInitiativeCard(card, siProtection = {}, allowedActions = null) {
    const profile = this.astLookup.getCardBattleProfile(card);
    if (!profile.hasSpecialInitiativeCounter) {
      return { score: 0, reason: "none" };
    }

    let baseScore = 0;
    let reason = "none";
    let hasPairedBonus = false;
    const ctrlMult = this.difficultyProfile.controlWeightMultiplier;

    for (const eff of profile.effects) {
      if (eff.action === AST_ACTIONS.NEGATE) {
        if (siProtection.cannotBeNegated) continue;
        if (allowedActions && !allowedActions.has(AST_ACTIONS.NEGATE)) continue;
        const val = BATTLE_TACTICS_WEIGHTS.SI_NEGATE_SCORE * ctrlMult;
        if (val > baseScore) {
          baseScore = val;
          reason = AST_ACTIONS.NEGATE;
        }
      } else if (eff.action === AST_ACTIONS.INTERRUPT) {
        if (siProtection.cannotBeInterrupted) continue;
        if (allowedActions && !allowedActions.has(AST_ACTIONS.INTERRUPT)) continue;
        const val = BATTLE_TACTICS_WEIGHTS.SI_INTERRUPT_SCORE * ctrlMult;
        if (val > baseScore) {
          baseScore = val;
          reason = AST_ACTIONS.INTERRUPT;
        }
      } else if (
        !SPECIAL_INITIATIVE_CONTROL_ACTIONS.has(eff.action) &&
        (
          (REMOVAL_AST_ACTIONS.has(eff.action) && eff.zoneOwner !== AST_ZONE_OWNERS.CONTROLLER) ||
          (REINFORCEMENT_AST_ACTIONS.has(eff.action) && eff.zoneOwner !== AST_ZONE_OWNERS.OPPONENT) ||
          (EXTRA_VALUE_AST_ACTIONS.has(eff.action) && eff.zoneOwner !== AST_ZONE_OWNERS.OPPONENT)
        )
      ) {
        hasPairedBonus = true;
      }
    }

    if (baseScore <= 0) {
      return { score: 0, reason: "none" };
    }
    const totalScore = baseScore + (hasPairedBonus ? BATTLE_TACTICS_WEIGHTS.SI_PAIRED_EFFECT_BONUS : 0);
    return { score: totalScore, reason };
  }

  /** @private */
  _scoreHeroRescueAbility(heroCard) {
    if (!heroCard || !this.astLookup) return 0;
    const abilities = this.astLookup.getAbilitiesForCard(heroCard, {
      includeStatic: false,
      starOnly: false,
    });
    if (abilities.length === 0) return 0;

    let bonus = 0;
    for (const ab of abilities) {
      for (const eff of ab.effects) {
        if (
          eff.action === AST_ACTIONS.BAND ||
          eff.action === AST_ACTIONS.ADD_TO_BATTLE ||
          eff.action === AST_ACTIONS.SEARCH ||
          eff.action === AST_ACTIONS.RESCUE
        ) {
          bonus = Math.max(bonus, BATTLE_TACTICS_WEIGHTS.RESCUE_STRONG_ABILITY_BONUS);
        } else if (
          eff.action === AST_ACTIONS.DRAW ||
          eff.action === AST_ACTIONS.TAKE ||
          eff.action === AST_ACTIONS.PLAY ||
          (REMOVAL_AST_ACTIONS.has(eff.action) && eff.zoneOwner !== AST_ZONE_OWNERS.CONTROLLER)
        ) {
          bonus = Math.max(bonus, BATTLE_TACTICS_WEIGHTS.RESCUE_VALUE_ABILITY_BONUS);
        }
      }
    }
    return bonus;
  }

  /** @private */
  _hasSavingBlockSupport(ecCard, simBf, basePos, state, mySessionId) {
    const stalemateRank =
      BATTLE_TACTICS_WEIGHTS.DEFENDER_OUTCOME_RANKS[BATTLE_RESOLUTION_OUTCOME.STALEMATE] ?? 3;
    if (basePos.rank >= stalemateRank) return true;

    const myPlayer = getPlayer(state, mySessionId);
    if (!myPlayer) return false;
    const hand = toCardArray(myPlayer[ZONES.HAND]);
    if (
      !state?.battle?.specialInitiativePlayerId &&
      hand.some((card) => isEvilDefenseDominant(card, this.astLookup))
    ) {
      return true;
    }

    const matchingEnhs = hand.filter(
      (enh) =>
        CombatClassifier.isEvilEnhancement(enh) &&
        CombatClassifier.canEnhancementMatchCharacter(enh, ecCard),
    );
    if (matchingEnhs.length === 0) return false;

    const simState = {
      ...state,
      currentPhase: PHASES.BATTLE,
      battlefield: simBf,
      battle: {
        ...(state?.battle || {}),
        blockOccurred: true,
        lastCardPlayedPlayerId: mySessionId,
        initiativePlayerId: mySessionId,
      },
    };

    for (const enh of matchingEnhs) {
      const { simPos } = simulateEnhancementPlay(
        enh,
        simState,
        mySessionId,
        this.astLookup,
        basePos,
      );
      if (simPos.rank >= stalemateRank) return true;
      const profile = this.astLookup.getCardBattleProfile(enh);
      const { strongEffectScore } = this._scoreEnhancementAstEffects(profile, false, true);
      if (
        strongEffectScore >= BATTLE_TACTICS_WEIGHTS.HARD_TWO_PLY_STRONG_EFFECT_MIN &&
        simPos.rank >= basePos.rank
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Checks for a playable Dominant when the bot has no characters left in battle or is losing
   * by numbers, intended to run before exiting or passing Battle Phase.
   *
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @param {{ blockedMoveKeys?: Set<string> }} [context={}] Anti-loop context.
   * @returns {object | null} `moveCard` action or null.
   */
  decideBattleSwingDominantAction(state, mySessionId, context = {}) {
    if (!state || state.currentPhase !== PHASES.BATTLE || state.battle?.specialInitiativePlayerId) {
      return null;
    }
    const battlefield = toCardArray(state.battlefield);
    if (battlefield.length === 0) return null;
    const currentPos = evaluateBattlePosition(battlefield, state, mySessionId);
    const isAttacker = state.activePlayer === mySessionId;
    const myBattleChars = battlefield.filter(
      (c) =>
        (c.controllerId || c.originalOwnerId) === mySessionId &&
        (isAttacker ? CombatClassifier.isHero(c) : CombatClassifier.isEvilCharacter(c)),
    );
    const needsSave = myBattleChars.length === 0 || !currentPos.isWinningCleanly;
    if (!needsSave) return null;

    const cand = this._evaluateBattleDominantCandidate(state, mySessionId, currentPos, context);
    if (!cand) return null;
    const myPlayer = getPlayer(state, mySessionId);
    return buildMoveAction({
      state,
      fromZone: ZONES.HAND,
      toZone: ZONES.TERRITORY,
      card: cand.card,
      coords: computeTerritoryCoords(myPlayer, cand.card, mySessionId),
      reason: cand.reason,
      astLookup: this.astLookup,
    });
  }

  /** @private */
  _evaluateBattleDominantCandidate(state, mySessionId, currentPos, context) {
    if (state?.battle?.specialInitiativePlayerId) return null;
    const myPlayer = getPlayer(state, mySessionId);
    if (!myPlayer) return null;
    const isAttacker = state.activePlayer === mySessionId;
    const hand = toCardArray(myPlayer[ZONES.HAND]);
    const myBattleChars = toCardArray(state.battlefield).filter(
      (c) =>
        (c.controllerId || c.originalOwnerId) === mySessionId &&
        (isAttacker ? CombatClassifier.isHero(c) : CombatClassifier.isEvilCharacter(c)),
    );
    const isLosingOrEmpty = myBattleChars.length === 0 || !currentPos.isWinningCleanly;

    if (isAttacker && hasOpponentLostSoul(state, mySessionId)) {
      const mySouls = getRedeemedSoulCount(myPlayer);
      const matchpointBonus =
        mySouls >= STANDARD_WIN_SOULS - 1 ? BATTLE_TACTICS_WEIGHTS.DOMINANT_MATCHPOINT_BONUS : 0;
      for (const card of hand) {
        const isRescue = isGoodRescueDominant(card, this.astLookup);
        const isSwing = isLosingOrEmpty && isBattleSwingDominant(card, true, this.astLookup);
        if (!isRescue && !isSwing) continue;
        if (isMoveBlocked(context.blockedMoveKeys, ZONES.HAND, ZONES.TERRITORY, card.id)) continue;
        if (!isMoveLegal(card, state, mySessionId, ZONES.HAND, ZONES.TERRITORY)) continue;
        return {
          card,
          totalScore: BATTLE_TACTICS_WEIGHTS.DOMINANT_RESCUE_SCORE + matchpointBonus,
          reason: `Play Good Dominant '${card.Name || card.id}' in Battle`,
        };
      }
    }

    if (!isAttacker && isLosingOrEmpty) {
      const oppSouls = getRedeemedSoulCount(getOpponent(state, mySessionId));
      const matchpointBonus =
        oppSouls >= STANDARD_WIN_SOULS - 1 ? BATTLE_TACTICS_WEIGHTS.DOMINANT_MATCHPOINT_BONUS : 0;
      for (const card of hand) {
        if (!isBattleSwingDominant(card, false, this.astLookup)) continue;
        if (isMoveBlocked(context.blockedMoveKeys, ZONES.HAND, ZONES.TERRITORY, card.id)) continue;
        if (!isMoveLegal(card, state, mySessionId, ZONES.HAND, ZONES.TERRITORY)) continue;
        return {
          card,
          totalScore: BATTLE_TACTICS_WEIGHTS.DOMINANT_DEFENSE_SCORE + matchpointBonus,
          reason: `Play Evil Dominant '${card.Name || card.id}' in Battle`,
        };
      }
    }

    return null;
  }
}

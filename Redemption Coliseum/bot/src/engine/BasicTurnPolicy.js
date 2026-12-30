import { ZONES } from "../../../shared/zones.js";
import { MAX_HAND_SIZE, STANDARD_WIN_SOULS } from "../../../shared/card-constants.js";
import { BATTLE_STATE_REASON, BATTLE_TYPES } from "../../../shared/battleConstants.js";
import { CombatClassifier } from "../../../shared/rules/CombatClassifier.js";
import { MovementRules } from "../../../shared/rules/MovementRules.js";
import { BATTLE_RESOLUTION_OUTCOME, BATTLE_TACTICS_WEIGHTS, BOT_MESSAGES, POLICY_WEIGHTS } from "../config.js";
import { getEffectiveEndTurnHandLimit } from "../../../shared/rules/HandSizeEvaluator.js";
import { getDefaultAstMetadataLookup } from "./AstMetadataLookup.js";
import { BattleTacticsPolicy } from "./BattleTacticsPolicy.js";
import { resolveDifficultyProfile, sampleDifficultyNoise } from "./DifficultyProfile.js";
import {
  buildMoveAction,
  collectBattleEntryCandidates,
  computeTerritoryCoords,
  countMatchingEnhancements,
  createMoveBlockKey,
  evaluateCardDiscardValue,
  getOpponent,
  getPlayer,
  getRedeemedSoulCount,
  getStatSummary,
  hasMatchingTerritoryCharacter,
  hasOpponentLostSoul,
  hasUnprotectedOpponentLostSoul,
  isArtifactCard,
  isEvilDefenseDominant,
  isGoodRescueDominant,
  isMoveBlocked,
  isMoveLegal,
  isSupportedTerritorySupportCard,
  isTerritoryEnhancement,
  scoreSupportCardUtility,
  toCardArray,
} from "./TurnPolicyHelpers.js";

const { PHASES } = BOT_MESSAGES;

export { createMoveBlockKey };

/**
 * Turn policy handling Prep plays, Rescue Attempts, tactical Blocking,
 * Battle/Special Initiative Enhancements, Draw Sequencing, and Hand-Limit Discards.
 */
export class BasicTurnPolicy {
  /**
   * @param {{
   *   astLookup?: import('./AstMetadataLookup.js').AstMetadataLookup,
   *   battleTactics?: BattleTacticsPolicy,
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
    this.battleTactics =
      options.battleTactics ||
      new BattleTacticsPolicy({
        astLookup: this.astLookup,
        difficultyProfile: this.difficultyProfile,
      });
  }
  /**
   * Chooses the next legal character or Territory support card to play from hand during Prep.
   *
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @param {{ blockedMoveKeys?: Set<string> }} [context={}] Anti-loop context.
   * @returns {object | null} `moveCard` action or null if nothing should be played.
   */
  decidePrepAction(state, mySessionId, context = {}) {
    if (!state || state.activePlayer !== mySessionId || state.currentPhase !== PHASES.PREP) {
      return null;
    }
    const myPlayer = getPlayer(state, mySessionId);
    if (!myPlayer) return null;

    const hand = toCardArray(myPlayer[ZONES.HAND]);
    const handGoodEnh = hand.filter((c) => CombatClassifier.isGoodEnhancement(c));
    const handEvilEnh = hand.filter((c) => CombatClassifier.isEvilEnhancement(c));
    const candidates = [];
    const canRescueNow =
      !state.battle?.specialInitiativePlayerId && hasOpponentLostSoul(state, mySessionId);
    const mySouls = getRedeemedSoulCount(myPlayer);

    for (const card of hand) {
      const noise = sampleDifficultyNoise(
        this.difficultyProfile,
        this.difficultyProfile.decisionNoiseAmplitude,
        `prep:${state.round || 0}:${state.activePlayer || ""}:${card.id}`,
      );

      if (
        canRescueNow &&
        isGoodRescueDominant(card, this.astLookup) &&
        !this._canDeferRescueDominantToBattle(state, myPlayer, mySessionId, context) &&
        !isMoveBlocked(context.blockedMoveKeys, ZONES.HAND, ZONES.TERRITORY, card.id) &&
        isMoveLegal(card, state, mySessionId, ZONES.HAND, ZONES.TERRITORY)
      ) {
        const matchpointBonus =
          mySouls >= STANDARD_WIN_SOULS - 1 ? POLICY_WEIGHTS.PREP_DOMINANT_MATCHPOINT_BONUS : 0;
        candidates.push({
          card,
          fromZone: ZONES.HAND,
          toZone: ZONES.TERRITORY,
          coords: computeTerritoryCoords(myPlayer, card, mySessionId),
          score: POLICY_WEIGHTS.PREP_DOMINANT_BASE + matchpointBonus + noise,
          totalStats: 0,
          reason: `Play Good Dominant '${card.Name || card.id}' for Lost Soul rescue`,
        });
        continue;
      }

      const isHero = CombatClassifier.isHero(card);
      const isEc = CombatClassifier.isEvilCharacter(card);
      if (isHero || isEc) {
        if (isMoveBlocked(context.blockedMoveKeys, ZONES.HAND, ZONES.TERRITORY, card.id)) continue;
        if (!isMoveLegal(card, state, mySessionId, ZONES.HAND, ZONES.TERRITORY)) continue;
        const stats = getStatSummary(card);
        const synergy = countMatchingEnhancements(card, isHero ? handGoodEnh : handEvilEnh);
        candidates.push({
          card,
          fromZone: ZONES.HAND,
          toZone: ZONES.TERRITORY,
          coords: computeTerritoryCoords(myPlayer, card, mySessionId),
          score:
            POLICY_WEIGHTS.PREP_CHARACTER_BASE +
            synergy * POLICY_WEIGHTS.PREP_BRIGADE_SYNERGY +
            stats.total +
            noise,
          totalStats: stats.total,
          reason: `Play '${card.Name || card.id}' to Territory`,
        });
        continue;
      }

      if (isArtifactCard(card)) continue;

      const isTerrEnh = isTerritoryEnhancement(card, this.astLookup);
      if (!isSupportedTerritorySupportCard(card) && !isTerrEnh) continue;
      if (isTerrEnh && !hasMatchingTerritoryCharacter(card, myPlayer)) continue;
      if (isTerrEnh && (state._turnPlayedTerritoryEnhancements?.[mySessionId] || 0) >= 1) continue;
      if (isMoveBlocked(context.blockedMoveKeys, ZONES.HAND, ZONES.TERRITORY, card.id)) continue;
      if (!isMoveLegal(card, state, mySessionId, ZONES.HAND, ZONES.TERRITORY)) continue;

      const stats = getStatSummary(card);
      const utility = scoreSupportCardUtility(card, this.astLookup);
      if (isTerrEnh && utility <= 0) continue;

      const score =
        utility > 0
          ? POLICY_WEIGHTS.PREP_USEFUL_SUPPORT_BASE + utility + noise
          : POLICY_WEIGHTS.PREP_SUPPORT_BASE + stats.total + noise;
      candidates.push({
        card,
        fromZone: ZONES.HAND,
        toZone: ZONES.TERRITORY,
        coords: computeTerritoryCoords(myPlayer, card, mySessionId),
        score,
        totalStats: stats.total,
        reason: `Play '${card.Name || card.id}' to Territory`,
      });
    }

    const artifactCandidate = this._findBestArtifactActivation(state, myPlayer, mySessionId, context);
    if (artifactCandidate) {
      candidates.push(artifactCandidate);
    }

    if (candidates.length === 0) {
      return this.decideManualAbilityAction(state, mySessionId, context);
    }
    candidates.sort(
      (a, b) =>
        b.score - a.score ||
        b.totalStats - a.totalStats ||
        String(a.card.id).localeCompare(String(b.card.id)),
    );

    const chosen = candidates[0];
    return buildMoveAction({
      state,
      fromZone: chosen.fromZone,
      toZone: chosen.toZone,
      card: chosen.card,
      coords: chosen.coords,
      reason: chosen.reason,
    });
  }

  /**
   * Selects an unused manual or once-per-game ability on an own face-up card in play
   * during the bot's own turn (Standard Mode, Action Priority Level 3).
   *
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @param {{ blockedMoveKeys?: Set<string> }} [context={}] Anti-loop context.
   * @returns {object | null} `activateAbility` action or null if none eligible.
   */
  decideManualAbilityAction(state, mySessionId, context = {}) {
    if (!state || state.activePlayer !== mySessionId || state.isArenaMode) return null;
    if (state.battle?.specialInitiativePlayerId) return null;
    const myPlayer = getPlayer(state, mySessionId);
    if (!myPlayer) return null;

    const boardCards = [
      ...toCardArray(myPlayer[ZONES.TERRITORY]).map((c) => ({ card: c, zone: ZONES.TERRITORY })),
      ...toCardArray(myPlayer[ZONES.ARTIFACT]).map((c) => ({ card: c, zone: ZONES.ARTIFACT })),
      ...toCardArray(myPlayer[ZONES.SET_ASIDE]).map((c) => ({ card: c, zone: ZONES.SET_ASIDE })),
      ...toCardArray(myPlayer[ZONES.LAND_OF_BONDAGE]).map((c) => ({ card: c, zone: ZONES.LAND_OF_BONDAGE })),
      ...toCardArray(state.battlefield).map((c) => ({ card: c, zone: ZONES.BATTLEFIELD })),
    ];

    for (const { card, zone } of boardCards) {
      if (!card?.id || card.isFaceDown || !card.hasManualAbility) continue;
      if (card.controllerId && card.controllerId !== mySessionId) continue;
      if (
        context.activatedManualAbilityKeys?.has(card.id) ||
        context.activatedManualAbilityKeys?.has(`${card.id}:*`)
      ) {
        continue;
      }
      if (isMoveBlocked(context.blockedMoveKeys, zone, BOT_MESSAGES.ACTIVATE_ABILITY, card.id)) {
        continue;
      }
      const blockKey = createMoveBlockKey(zone, BOT_MESSAGES.ACTIVATE_ABILITY, card.id);
      return {
        key: `activateAbility:${state.round || 0}:${state.currentPhase || ""}:${card.id}`,
        blockKey,
        messageType: BOT_MESSAGES.ACTIVATE_ABILITY,
        payload: { cardId: card.id },
        reason: `Activate manual ability on '${card.Name || card.id}'`,
      };
    }

    return null;
  }

  /**
   * Initiates a Rescue Attempt during the bot's Battle Phase when the opponent
   * has at least one Lost Soul in their Land of Bondage.
   *
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @param {{ blockedMoveKeys?: Set<string> }} [context={}] Anti-loop context.
   * @returns {object | null} `moveCard` action or null if no attack should be declared.
   */
  decideRescueAttemptAction(state, mySessionId, context = {}) {
    if (
      !state ||
      state.activePlayer !== mySessionId ||
      state.currentPhase !== PHASES.BATTLE ||
      state.battle?.rescueAttemptOccurred
    ) {
      return null;
    }
    const myPlayer = getPlayer(state, mySessionId);
    const opponent = getOpponent(state, mySessionId);
    if (!myPlayer || !opponent) return null;

    const hasRescueTarget = hasOpponentLostSoul(state, mySessionId);
    if (!hasRescueTarget) return null;

    const handGoodEnh = toCardArray(myPlayer[ZONES.HAND]).filter((c) =>
      CombatClassifier.isGoodEnhancement(c),
    );
    const candidates = collectBattleEntryCandidates({
      myPlayer,
      state,
      mySessionId,
      context,
      predicate: (card) => CombatClassifier.isHero(card),
      enhancements: handGoodEnh,
      brigadeBonusWeight: POLICY_WEIGHTS.RESCUE_BRIGADE_BONUS,
    });
    const viableCandidates = candidates.filter((candidate) =>
      this.battleTactics.shouldAttemptRescue(candidate, state, mySessionId),
    );
    const soulAccessible = hasUnprotectedOpponentLostSoul(state, mySessionId);

    // Prefer a regular Hero Rescue Attempt when viable and a Lost Soul is unprotected;
    // reserve Rescue Dominants for blocked/protected souls or unwinnable boards.
    if ((!soulAccessible || viableCandidates.length === 0) && !state.battle?.specialInitiativePlayerId) {
      const rescueDom = this._findLegalDominantPlay(
        state,
        myPlayer,
        mySessionId,
        context,
        (card) => isGoodRescueDominant(card, this.astLookup),
      );
      if (rescueDom) {
        return buildMoveAction({
          state,
          fromZone: ZONES.HAND,
          toZone: ZONES.TERRITORY,
          card: rescueDom,
          coords: computeTerritoryCoords(myPlayer, rescueDom, mySessionId),
          reason: `Play Good Dominant '${rescueDom.Name || rescueDom.id}' for Lost Soul rescue`,
        });
      }
    }

    if (viableCandidates.length === 0) return null;

    for (const candidate of viableCandidates) {
      candidate.score = this.battleTactics.scoreRescueCandidate(candidate, state, mySessionId);
    }

    viableCandidates.sort(
      (a, b) =>
        b.score - a.score ||
        b.strength - a.strength ||
        b.synergy - a.synergy ||
        String(a.card.id).localeCompare(String(b.card.id)),
    );

    const best = viableCandidates[0];
    return buildMoveAction({
      state,
      fromZone: best.fromZone,
      toZone: ZONES.BATTLEFIELD,
      card: best.card,
      coords: { targetPlayerId: mySessionId },
      reason: `Attack with Hero '${best.card.Name || best.card.id}' from ${best.fromZone}`,
    });
  }

  /**
   * Selects the strongest legal Evil Character to block an unblocked opponent attack.
   *
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @param {{ blockedMoveKeys?: Set<string> }} [context={}] Anti-loop context.
   * @returns {object | null} `moveCard` action or null when no block is needed or possible.
   */
  decideBlockAction(state, mySessionId, context = {}) {
    if (
      !state ||
      state.activePlayer === mySessionId ||
      state.currentPhase !== PHASES.BATTLE ||
      state.battle?.stateReason !== BATTLE_STATE_REASON.UNBLOCKED ||
      state.battle?.blockOccurred ||
      state.battle?.blockDeclined
    ) {
      return null;
    }
    const myPlayer = getPlayer(state, mySessionId);
    if (!myPlayer) return null;

    const handEvilEnh = toCardArray(myPlayer[ZONES.HAND]).filter((c) =>
      CombatClassifier.isEvilEnhancement(c),
    );
    const candidates = collectBattleEntryCandidates({
      myPlayer,
      state,
      mySessionId,
      context,
      predicate: (card) => CombatClassifier.isEvilCharacter(card),
      enhancements: handEvilEnh,
      brigadeBonusWeight: 0,
    });
    if (candidates.length === 0) return null;

    const isBattleChallenge = state.battle?.battleType === BATTLE_TYPES.BATTLE_CHALLENGE;
    let pool = candidates;
    if (isBattleChallenge) {
      pool = candidates.filter((candidate) => {
        const decision = this.battleTactics.shouldBlockBattleChallenge(
          candidate,
          state,
          mySessionId,
        );
        candidate.challengeBlockReason = decision.reason;
        return decision.shouldBlock;
      });
      if (pool.length === 0) {
        return null;
      }
    }

    for (const candidate of pool) {
      const tactical = this.battleTactics.scoreBlockCandidate(candidate, state, mySessionId);
      candidate.score = tactical.score;
      candidate.outcomeRank = tactical.outcomeRank;
      candidate.hasSavingSupport = tactical.hasSavingSupport;
    }

    pool.sort(
      (a, b) =>
        Number(Boolean(b.card?.isTaunted)) - Number(Boolean(a.card?.isTaunted)) ||
        b.score - a.score ||
        b.outcomeRank - a.outcomeRank ||
        b.strength - a.strength ||
        b.synergy - a.synergy ||
        String(a.card.id).localeCompare(String(b.card.id)),
    );

    const best = pool[0];
    const losingRankMax =
      BATTLE_TACTICS_WEIGHTS.DEFENDER_OUTCOME_RANKS[BATTLE_RESOLUTION_OUTCOME.HERO_WINS] ?? 1;
    if (best.outcomeRank <= losingRankMax && !best.hasSavingSupport) {
      if (!state.battle?.specialInitiativePlayerId) {
        const defenseDom = this._findLegalDominantPlay(
          state,
          myPlayer,
          mySessionId,
          context,
          (card) => isEvilDefenseDominant(card, this.astLookup),
        );
        if (defenseDom) {
          return buildMoveAction({
            state,
            fromZone: ZONES.HAND,
            toZone: ZONES.TERRITORY,
            card: defenseDom,
            coords: computeTerritoryCoords(myPlayer, defenseDom, mySessionId),
            reason: `Play Evil Dominant '${defenseDom.Name || defenseDom.id}' to stop rescue`,
          });
        }
      }
      const oppSouls = getRedeemedSoulCount(getOpponent(state, mySessionId));
      const isOpponentMatchpoint = oppSouls >= STANDARD_WIN_SOULS - 1;
      if (
        !isOpponentMatchpoint &&
        this.difficultyProfile.enableEnhancementTactics &&
        this._isImportantEvilCharacter(best.card, myPlayer)
      ) {
        return null;
      }
    }

    return buildMoveAction({
      state,
      fromZone: best.fromZone,
      toZone: ZONES.BATTLEFIELD,
      card: best.card,
      coords: { targetPlayerId: mySessionId },
      reason: `Block with Evil Character '${best.card.Name || best.card.id}' from ${best.fromZone}`,
    });
  }

  /**
   * Discards one lowest-value non-Lost-Soul card from hand when exceeding `MAX_HAND_SIZE`.
   *
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @param {{ blockedMoveKeys?: Set<string> }} [context={}] Anti-loop context.
   * @returns {object | null} `moveCard` action or null if hand size is within limit.
   */
  decideDiscardAction(state, mySessionId, context = {}) {
    if (!state || state.activePlayer !== mySessionId || state.currentPhase !== PHASES.DISCARD) {
      return null;
    }
    const myPlayer = getPlayer(state, mySessionId);
    if (!myPlayer) return null;

    const hand = toCardArray(myPlayer[ZONES.HAND]);
    const astLookup = getDefaultAstMetadataLookup();
    const endTurnLimit = getEffectiveEndTurnHandLimit(state, mySessionId, {
      resolveAbilities: (tplId) => {
        const raw = astLookup?.getCard?.(tplId) || astLookup?.cardsLogic?.[tplId];
        if (!raw) return [];
        const out = [];
        for (const side of Object.values(raw.sides || {})) {
          if (Array.isArray(side?.abilities)) out.push(...side.abilities);
        }
        return out;
      },
    });
    if (hand.length <= endTurnLimit) return null;

    const ownedCharacters = [...toCardArray(myPlayer[ZONES.TERRITORY]), ...hand].filter(
      (c) => CombatClassifier.isHero(c) || CombatClassifier.isEvilCharacter(c),
    );
    const discardCtx = {
      ownedCharacters,
      handGoodEnhancements: hand.filter((c) => CombatClassifier.isGoodEnhancement(c)),
      handEvilEnhancements: hand.filter((c) => CombatClassifier.isEvilEnhancement(c)),
    };

    const candidates = [];
    for (const card of hand) {
      if (MovementRules.isLostSoul(card)) continue;
      if (isMoveBlocked(context.blockedMoveKeys, ZONES.HAND, ZONES.DISCARD, card.id)) continue;

      const targetPlayerId = card.originalOwnerId || mySessionId;
      if (!isMoveLegal(card, state, mySessionId, ZONES.HAND, ZONES.DISCARD, targetPlayerId)) {
        continue;
      }
      candidates.push({
        card,
        targetPlayerId,
        keepValue: evaluateCardDiscardValue(card, discardCtx),
        totalStats: getStatSummary(card).total,
      });
    }

    if (candidates.length === 0) return null;
    candidates.sort(
      (a, b) =>
        a.keepValue - b.keepValue ||
        a.totalStats - b.totalStats ||
        String(a.card.id).localeCompare(String(b.card.id)),
    );

    const chosen = candidates[0];
    return buildMoveAction({
      state,
      fromZone: ZONES.HAND,
      toZone: ZONES.DISCARD,
      card: chosen.card,
      coords: { targetPlayerId: chosen.targetPlayerId },
      reason: `Discard '${chosen.card.Name || chosen.card.id}' to meet end-of-turn hand limit (${hand.length}/${endTurnLimit})`,
    });
  }

  /**
   * Delegates regular Battle Initiative Enhancement evaluation to `BattleTacticsPolicy`.
   *
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @param {object} [context={}] Anti-loop context.
   * @returns {object | null} `moveCard` action or null.
   */
  decideInitiativeAction(state, mySessionId, context = {}) {
    return this.battleTactics.decideInitiativeAction(state, mySessionId, context);
  }

  /**
   * Delegates Special Initiative counter evaluation to `BattleTacticsPolicy`.
   *
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @param {object} [context={}] Anti-loop context.
   * @returns {object | null} `moveCard` action or null.
   */
  decideSpecialInitiativeAction(state, mySessionId, context = {}) {
    return this.battleTactics.decideSpecialInitiativeAction(state, mySessionId, context);
  }

  /**
   * Checks for a playable Dominant before ending a losing or empty-side Battle Phase.
   *
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @param {object} [context={}] Anti-loop context.
   * @returns {object | null} `moveCard` action or null.
   */
  decideBattleSwingDominantAction(state, mySessionId, context = {}) {
    return this.battleTactics.decideBattleSwingDominantAction(state, mySessionId, context);
  }

  /**
   * Delegates Draw Phase Star/Lost Soul ordering to `BattleTacticsPolicy`.
   *
   * @param {object} state RoomState snapshot.
   * @param {string} mySessionId Bot session ID.
   * @returns {object} `submitDrawSequence` action.
   */
  decideDrawSequenceAction(state, mySessionId) {
    return this.battleTactics.decideDrawSequenceAction(state, mySessionId);
  }

  /** @private */
  _findBestArtifactActivation(state, myPlayer, mySessionId, context) {
    const pileArtifacts = toCardArray(myPlayer[ZONES.ARTIFACT]);
    const topArtifact = pileArtifacts.length > 0 ? pileArtifacts[pileArtifacts.length - 1] : null;
    const activeArtifact =
      topArtifact && !topArtifact.isFaceDown && topArtifact.isFaceUp !== false ? topArtifact : null;
    const activeUtility = activeArtifact
      ? scoreSupportCardUtility(activeArtifact, this.astLookup)
      : -1;

    // Only move Artifacts from hand; moving artifact -> artifact is a no-op in cardService.
    const pool = toCardArray(myPlayer[ZONES.HAND])
      .filter((card) => isArtifactCard(card))
      .map((card) => ({ card, fromZone: ZONES.HAND }));

    let best = null;
    for (const entry of pool) {
      const { card, fromZone } = entry;
      if (isMoveBlocked(context.blockedMoveKeys, fromZone, ZONES.ARTIFACT, card.id)) continue;
      if (!isMoveLegal(card, state, mySessionId, fromZone, ZONES.ARTIFACT)) continue;
      const utility = scoreSupportCardUtility(card, this.astLookup);
      if (activeArtifact && utility <= activeUtility + POLICY_WEIGHTS.ARTIFACT_REPLACE_MARGIN) {
        continue;
      }
      const noise = sampleDifficultyNoise(
        this.difficultyProfile,
        this.difficultyProfile.decisionNoiseAmplitude,
        `artifact:${state.round || 0}:${fromZone}:${card.id}`,
      );
      const score = POLICY_WEIGHTS.PREP_ARTIFACT_BASE + utility + noise;
      if (!best || score > best.score) {
        best = {
          card,
          fromZone,
          toZone: ZONES.ARTIFACT,
          coords: { targetPlayerId: mySessionId },
          score,
          totalStats: getStatSummary(card).total,
          reason: `Activate Artifact '${card.Name || card.id}' from ${fromZone}`,
        };
      }
    }
    return best;
  }

  /** @private */
  _canDeferRescueDominantToBattle(state, myPlayer, mySessionId, context) {
    if (!hasUnprotectedOpponentLostSoul(state, mySessionId)) return false;

    const simBattleState =
      state.currentPhase === PHASES.BATTLE
        ? state
        : {
            ...state,
            currentPhase: PHASES.BATTLE,
            battle: {
              ...(state.battle || {}),
              rescueAttemptOccurred: false,
              blockOccurred: false,
              blockDeclined: false,
              specialInitiativePlayerId: "",
            },
          };

    const handGoodEnh = toCardArray(myPlayer[ZONES.HAND]).filter((c) =>
      CombatClassifier.isGoodEnhancement(c),
    );
    const candidates = collectBattleEntryCandidates({
      myPlayer,
      state: simBattleState,
      mySessionId,
      context,
      predicate: (card) => CombatClassifier.isHero(card),
      enhancements: handGoodEnh,
      brigadeBonusWeight: POLICY_WEIGHTS.RESCUE_BRIGADE_BONUS,
    });
    return candidates.some((candidate) =>
      this.battleTactics.shouldAttemptRescue(candidate, simBattleState, mySessionId),
    );
  }

  /** @private */
  _findLegalDominantPlay(state, myPlayer, mySessionId, context, predicate) {
    for (const card of toCardArray(myPlayer[ZONES.HAND])) {
      if (!predicate(card)) continue;
      if (isMoveBlocked(context.blockedMoveKeys, ZONES.HAND, ZONES.TERRITORY, card.id)) continue;
      if (!isMoveLegal(card, state, mySessionId, ZONES.HAND, ZONES.TERRITORY)) continue;
      return card;
    }
    return null;
  }

  /** @private */
  _isImportantEvilCharacter(card, myPlayer) {
    if (!card) return false;
    const stats = getStatSummary(card);
    if (stats.total >= POLICY_WEIGHTS.IMPORTANT_EC_STAT_THRESHOLD) return true;
    const hasAstAbility =
      this.astLookup.getAbilitiesForCard(card, { includeStatic: false, starOnly: false }).length > 0;
    if (hasAstAbility) return true;
    const territoryEcs = toCardArray(myPlayer?.[ZONES.TERRITORY]).filter(
      (c) => CombatClassifier.isEvilCharacter(c) && !c.isParalyzed && !c.isSetAside,
    );
    return territoryEcs.length <= 1;
  }
}

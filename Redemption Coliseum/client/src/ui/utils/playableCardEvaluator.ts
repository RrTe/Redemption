/**
 * @module client/src/ui/utils/playableCardEvaluator
 * Pure, event-driven evaluator computing which cards in a player's own hand
 * (`playerHand`) currently have at least one legal action in Standard Mode.
 *
 * Strictly scoped to `ZONES.HAND`: board zones (`territory`, `artifact`,
 * `battlefield`, `land_of_bondage`, `set_aside`, opponent zones) are never
 * highlighted or dimmed by this evaluator so existing board trigger/Star/Soul
 * highlights remain untouched.
 */

import { ZONES, type Zone } from "../../../../shared/zones.js";
import { PHASES, DRAW_STEPS } from "../../../../shared/phases.js";
import { MAX_HAND_SIZE } from "../../../../shared/card-constants.js";
import { MovementRules } from "../../../../shared/rules/MovementRules.js";
import { CombatClassifier } from "../../../../shared/rules/CombatClassifier.js";

export interface PlayableEvaluationOptions {
  /** Whether interactive target selection is currently active. */
  isTargetingActive?: boolean;
}

/**
 * Safely reads a numeric counter from either a Colyseus MapSchema or plain object.
 *
 * @param card Card state object.
 * @param key Counter key name.
 * @returns Current counter value (0 if absent).
 */
function getCounter(card: any, key: string): number {
  if (!card?.counters) return 0;
  if (typeof card.counters.get === "function") return card.counters.get(key) || 0;
  return card.counters[key] || 0;
}

/**
 * Normalizes a Colyseus ArraySchema, Set, or Array into a plain array.
 *
 * @param collection Source collection.
 * @returns Plain array of items.
 */
function toArray<T = any>(collection: any): T[] {
  if (!collection) return [];
  if (Array.isArray(collection)) return collection;
  if (typeof collection[Symbol.iterator] === "function") return Array.from(collection);
  return [];
}

/**
 * Retrieves a player state entry from a Colyseus MapSchema or plain record.
 *
 * @param state Room state.
 * @param playerId Player session ID.
 * @returns Player state or null.
 */
function getPlayer(state: any, playerId: string): any {
  if (!state?.players || !playerId) return null;
  if (typeof state.players.get === "function") return state.players.get(playerId) || null;
  return state.players[playerId] || null;
}

/**
 * Returns candidate side projections for a card in hand (handles Dual Cards).
 *
 * @param card Card state.
 * @returns List of effective card projections to test.
 */
function getHandCardCandidates(card: any): any[] {
  if (!card) return [];
  if (Array.isArray(card.sides) && card.sides.length > 1) {
    return card.sides.map((side: any) =>
      Object.assign(Object.create(card), {
        inGameType: side?.Type || card.inGameType || "",
        inGameAlignment: side?.Alignment || card.inGameAlignment || "",
      }),
    );
  }
  return [card];
}

/**
 * Determines whether Standard-Mode playable hand highlights should be active at all.
 * Strictly requires Standard Mode (non-Arena) and the In-Game Support setting enabled.
 *
 * @param state Current Colyseus room state.
 * @param isInGameSupportEnabled Value of `SettingsManager.isInGameSupportEnabled()`.
 * @param options Optional UI interaction context.
 * @returns True when playable hand highlights should be computed and shown.
 */
export function shouldShowPlayableHighlights(
  state: any,
  isInGameSupportEnabled: boolean,
  options: PlayableEvaluationOptions = {},
): boolean {
  if (!state) return false;
  const isArena = Boolean(state.isArenaMode ?? state.isSandboxMode);
  if (isArena) return false;
  if (!isInGameSupportEnabled) return false;
  if (state.winnerId) return false;
  if (state.awaitingFirstPlayerChoice || !state.currentPhase) return false;
  if (options.isTargetingActive) return false;
  return true;
}

/**
 * Checks whether a hand card entering the Field of Battle in Battle Phase satisfies
 * role, initiative, brigade-match, and single-entry rules.
 *
 * @param effectiveCard Card (or active side projection).
 * @param baseCard Original card state.
 * @param state Current room state.
 * @param sessionId Local player session ID.
 * @param isSpecialInitiativeOnly Whether only Special Initiative Enhancements are allowed.
 * @returns True if playing the hand card into Battle is currently allowed.
 */
function canHandCardEnterBattlefield(
  effectiveCard: any,
  baseCard: any,
  state: any,
  sessionId: string,
  isSpecialInitiativeOnly: boolean,
): boolean {
  if (Boolean(baseCard.isParalyzed || getCounter(baseCard, "paralyze") > 0)) return false;
  if (Boolean(baseCard.isSetAside || getCounter(baseCard, "setaside") > 0)) return false;

  const isAttacker = state.activePlayer === sessionId;
  const battlefield = toArray(state.battlefield);
  const attackerHeroes = battlefield.filter(
    (c) => c && c.controllerId === state.activePlayer && CombatClassifier.isHero(c),
  );
  const defenderEcs = battlefield.filter(
    (c) => c && c.controllerId !== state.activePlayer && CombatClassifier.isEvilCharacter(c),
  );

  // Special Initiative: strictly interrupt/negate Enhancements matching a battle character (plus Dominants)
  if (isSpecialInitiativeOnly) {
    if (CombatClassifier.isDominant(effectiveCard)) return true;
    const hasControl =
      CombatClassifier.hasInterruptOrNegateAbility(effectiveCard) ||
      CombatClassifier.hasInterruptOrNegateAbility(baseCard);
    if (!hasControl) return false;
    if (isAttacker) {
      return (
        CombatClassifier.isGoodEnhancement(effectiveCard) &&
        attackerHeroes.some((h) => CombatClassifier.canEnhancementMatchCharacter(effectiveCard, h))
      );
    }
    return (
      CombatClassifier.isEvilEnhancement(effectiveCard) &&
      defenderEcs.some((ec) => CombatClassifier.canEnhancementMatchCharacter(effectiveCard, ec))
    );
  }

  // Board permanents cannot be played from hand during Battle
  const isBoardPermanent =
    MovementRules.isPureArtifactCard(effectiveCard) ||
    MovementRules.isFortressCard(effectiveCard) ||
    MovementRules.isSiteCard(effectiveCard);
  if (isBoardPermanent) return false;

  const hasRegInit = state.battle?.initiativePlayerId === sessionId;

  if (isAttacker) {
    if (CombatClassifier.isHero(effectiveCard)) {
      const rescueOccurred = Boolean(state.battle?.rescueAttemptOccurred);
      if (attackerHeroes.length > 0 || rescueOccurred) return false;
      return !Boolean(baseCard.enteredBattleThisTurn);
    }
    if (CombatClassifier.isGoodEnhancement(effectiveCard)) {
      if (!hasRegInit || attackerHeroes.length === 0) return false;
      return attackerHeroes.some((h) =>
        CombatClassifier.canEnhancementMatchCharacter(effectiveCard, h),
      );
    }
    return false;
  }

  // Defender
  if (CombatClassifier.isEvilCharacter(effectiveCard)) {
    const blockOccurred = Boolean(state.battle?.blockOccurred);
    if (attackerHeroes.length === 0) return false;
    if (defenderEcs.length > 0 || blockOccurred) return false;
    return !Boolean(baseCard.enteredBattleThisTurn);
  }
  if (CombatClassifier.isEvilEnhancement(effectiveCard)) {
    if (!hasRegInit || defenderEcs.length === 0) return false;
    return defenderEcs.some((ec) =>
      CombatClassifier.canEnhancementMatchCharacter(effectiveCard, ec),
    );
  }
  return false;
}

/**
 * Evaluates whether a single card in `playerHand` (`ZONES.HAND`) owned/controlled
 * by `sessionId` currently has at least one legal play in Standard Mode.
 * Always returns `false` for non-hand zones.
 *
 * @param card Card state.
 * @param currentZone Current zone of the card.
 * @param state Current room state.
 * @param sessionId Local player session ID.
 * @returns True if the hand card currently has an allowed play.
 */
export function isCardPlayableInStandardMode(
  card: any,
  currentZone: Zone,
  state: any,
  sessionId: string,
): boolean {
  if (!card || !state || !sessionId) return false;
  if (currentZone !== ZONES.HAND) return false;
  if (card.controllerId !== sessionId) return false;

  const phase = String(state.currentPhase || "").toLowerCase().trim();
  if (!phase || state.awaitingFirstPlayerChoice) return false;
  const isOwnTurn = Boolean(state.activePlayer && state.activePlayer === sessionId);
  const chronicleItems = toArray(state.effectChronicle?.items);
  const isChronicleActive =
    chronicleItems.length > 0 || Boolean(state.effectChronicle?.isResolving);
  const siPlayerId = state.battle?.specialInitiativePlayerId || "";
  const isSpecialInitiativeActive = Boolean(siPlayerId);
  const isOwnSpecialInitiative = Boolean(siPlayerId && siPlayerId === sessionId);

  // --- 1. Special Initiative Window ---
  if (isSpecialInitiativeActive) {
    if (!isOwnSpecialInitiative) return false;
    if (phase !== PHASES.BATTLE) return false;
    return getHandCardCandidates(card).some((candidate) =>
      canHandCardEnterBattlefield(candidate, card, state, sessionId, true),
    );
  }

  // --- 2. Standard Hand Play Rules ---
  // Lost Souls can always be placed into own Land of Bondage (even while Chronicle resolves)
  if (MovementRules.isLostSoul(card)) return true;

  // Discard Phase hand-size overflow: any hand card may be discarded down to MAX_HAND_SIZE
  const player = getPlayer(state, sessionId);
  const handLength = toArray(player?.[ZONES.HAND]).length;
  if (isOwnTurn && phase === PHASES.DISCARD && handLength > MAX_HAND_SIZE) {
    return true;
  }

  if (isChronicleActive) return false;

  const candidates = getHandCardCandidates(card);
  for (const candidate of candidates) {
    // Dominants are playable in any phase on either player's turn
    if (CombatClassifier.isDominant(candidate)) return true;

    // Preparation & Discard Phases (own turn): validate play to Territory / Artifact
    if (isOwnTurn && (phase === PHASES.PREP || phase === PHASES.DISCARD)) {
      const resolvedToZone = MovementRules.resolveArtifactDropZone(
        candidate,
        ZONES.HAND,
        ZONES.TERRITORY,
        { actingPlayerId: sessionId, targetPlayerId: sessionId },
      );
      const res = MovementRules.validate({
        card,
        effectiveCard: candidate,
        state,
        cardControllerId: sessionId,
        targetPlayerId: sessionId,
        fromZone: ZONES.HAND,
        toZone: resolvedToZone,
        isArena: false,
        options: { actingPlayerId: sessionId },
      });
      if (res.valid) return true;
    }

    // Battle Phase: validate play to Battlefield
    if (phase === PHASES.BATTLE) {
      if (canHandCardEnterBattlefield(candidate, card, state, sessionId, false)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Computes the set of card IDs in `playerHand` (`ZONES.HAND`) — plus own face-up
 * board cards with currently activatable manual / once-per-game abilities during
 * the player's own turn — that should receive the blue playable highlight border.
 *
 * @param state Current Colyseus room state.
 * @param sessionId Local player session ID.
 * @param isInGameSupportEnabled Value of `SettingsManager.isInGameSupportEnabled()`.
 * @param options Optional UI interaction context.
 * @returns Set of playable card IDs (empty when disabled or in Arena Mode).
 */
export function computePlayableCardIds(
  state: any,
  sessionId: string,
  isInGameSupportEnabled: boolean,
  options: PlayableEvaluationOptions = {},
): Set<string> {
  const playableIds = new Set<string>();
  if (!sessionId || !shouldShowPlayableHighlights(state, isInGameSupportEnabled, options)) {
    return playableIds;
  }

  const player = getPlayer(state, sessionId);
  if (!player) return playableIds;

  for (const card of toArray(player[ZONES.HAND])) {
    if (!card?.id) continue;
    if (isCardPlayableInStandardMode(card, ZONES.HAND, state, sessionId)) {
      playableIds.add(card.id);
    }
  }

  // Own face-up board cards with unused manual / once-per-game abilities (Action Priority Level 3)
  const isOwnTurn = Boolean(state.activePlayer && state.activePlayer === sessionId);
  const isChronicleActive =
    toArray(state.effectChronicle?.items).length > 0 || Boolean(state.effectChronicle?.isResolving);
  const isDrawStepActive = Boolean(
    state.drawStep &&
      state.drawStep !== DRAW_STEPS.NONE &&
      state.drawStep !== DRAW_STEPS.COMPLETED,
  );
  if (
    isOwnTurn &&
    !isChronicleActive &&
    !state.battle?.specialInitiativePlayerId &&
    !state.pendingBattleResolution &&
    !isDrawStepActive
  ) {
    const boardZones = [
      ...toArray(player[ZONES.TERRITORY]),
      ...toArray(player[ZONES.ARTIFACT]),
      ...toArray(player[ZONES.LAND_OF_BONDAGE]),
      ...toArray(player[ZONES.SET_ASIDE]),
      ...toArray(state.battlefield),
    ];
    for (const card of boardZones) {
      if (!card?.id || card.controllerId !== sessionId) continue;
      if (card.isFaceDown || !card.hasManualAbility) continue;
      playableIds.add(card.id);
    }
  }

  return playableIds;
}

/**
 * Computes the set of card IDs in `playerHand` (`ZONES.HAND`) that currently have
 * NO legal play in Standard Mode and should receive the subtle gray dim tint.
 * Never includes board cards (`territory`, `artifact`, `battlefield`, etc.) or
 * opponent cards.
 *
 * @param state Current Colyseus room state.
 * @param sessionId Local player session ID.
 * @param isInGameSupportEnabled Value of `SettingsManager.isInGameSupportEnabled()`.
 * @param playableIds Precomputed set of playable hand card IDs for the same state.
 * @param options Optional UI interaction context.
 * @returns Set of own hand card IDs that should be subtly dimmed via gray tint.
 */
export function computeUnplayableOwnCardIds(
  state: any,
  sessionId: string,
  isInGameSupportEnabled: boolean,
  playableIds: Set<string>,
  options: PlayableEvaluationOptions = {},
): Set<string> {
  const dimmedIds = new Set<string>();
  if (!sessionId || !shouldShowPlayableHighlights(state, isInGameSupportEnabled, options)) {
    return dimmedIds;
  }

  const player = getPlayer(state, sessionId);
  if (!player) return dimmedIds;

  for (const card of toArray(player[ZONES.HAND])) {
    if (!card?.id || card.controllerId !== sessionId) continue;
    if (!playableIds.has(card.id)) {
      dimmedIds.add(card.id);
    }
  }

  return dimmedIds;
}

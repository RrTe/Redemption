/**
 * @module client/src/ui/utils/playableCardEvaluator
 * Pure, event-driven evaluator computing which cards in a player's hand and
 * own board zones currently have at least one legal action in Standard Mode.
 */

import { ZONES, type Zone } from "../../../../shared/zones.js";
import { PHASES, DRAW_STEPS } from "../../../../shared/phases.js";
import { MAX_HAND_SIZE } from "../../../../shared/card-constants.js";
import { MovementRules } from "../../../../shared/rules/MovementRules.js";
import { CombatClassifier } from "../../../../shared/rules/CombatClassifier.js";

const ARTIFACT_TOGGLE_PHASES = new Set<string>([PHASES.PREP, PHASES.DISCARD]);

const MANUAL_IN_PLAY_ZONES = new Set<string>([
  ZONES.ARTIFACT,
  ZONES.TERRITORY,
  ZONES.BATTLEFIELD,
  ZONES.LAND_OF_BONDAGE,
  ZONES.SET_ASIDE,
]);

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
 * Checks whether a Site card currently holds an attached card (e.g. a Lost Soul).
 *
 * @param card Site card state.
 * @param state Room state.
 * @returns True if the Site is occupied.
 */
function isSiteOccupied(card: any, state: any): boolean {
  if (!card) return false;
  if (card.isOccupied) return true;
  if (
    Array.isArray(card.ORDIR) &&
    card.ORDIR.some((o: any) => String(o || "").trim().toLowerCase() === "occupied")
  ) {
    return true;
  }
  if (!card.id || !state) return false;

  const hasAttached = (list: any): boolean =>
    toArray(list).some((c) => c && c.attachedTo === card.id);

  if (hasAttached(state.battlefield)) return true;
  const players = state.players;
  if (players) {
    const iter =
      typeof players.values === "function" ? players.values() : Object.values(players);
    for (const p of iter as any[]) {
      if (hasAttached(p?.[ZONES.TERRITORY]) || hasAttached(p?.[ZONES.LAND_OF_BONDAGE])) {
        return true;
      }
    }
  }
  return false;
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
 * Determines whether Standard-Mode playable card highlights should be active at all.
 * Strictly requires Standard Mode (non-Arena) and the In-Game Support setting enabled.
 *
 * @param state Current Colyseus room state.
 * @param isInGameSupportEnabled Value of `SettingsManager.isInGameSupportEnabled()`.
 * @param options Optional UI interaction context.
 * @returns True when playable highlights should be computed and shown.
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
  if (options.isTargetingActive) return false;
  return true;
}

/**
 * Checks whether a card entering the Field of Battle in Battle Phase satisfies
 * role, initiative, brigade-match, and single-entry rules.
 *
 * @param effectiveCard Card (or active side projection).
 * @param baseCard Original card state.
 * @param fromZone Source zone (`ZONES.HAND` or `ZONES.TERRITORY`).
 * @param state Current room state.
 * @param sessionId Local player session ID.
 * @param isSpecialInitiativeOnly Whether only Special Initiative Enhancements are allowed.
 * @returns True if entering the Field of Battle is currently allowed.
 */
function canEnterBattlefield(
  effectiveCard: any,
  baseCard: any,
  fromZone: Zone,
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

  // Special Initiative: strictly matching Enhancements from hand only
  if (isSpecialInitiativeOnly) {
    if (fromZone !== ZONES.HAND) return false;
    if (CombatClassifier.isDominant(effectiveCard)) return false;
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
  if (fromZone === ZONES.HAND && isBoardPermanent) return false;

  const hasRegInit = state.battle?.initiativePlayerId === sessionId;

  if (isAttacker) {
    // Attacker may add an unoccupied Site from Territory while controlling a Hero in battle
    if (fromZone === ZONES.TERRITORY && MovementRules.isSiteCard(effectiveCard)) {
      return attackerHeroes.length > 0 && !isSiteOccupied(baseCard, state);
    }
    if (CombatClassifier.isHero(effectiveCard)) {
      const rescueOccurred = Boolean(state.battle?.rescueAttemptOccurred);
      if (attackerHeroes.length > 0 || rescueOccurred) return false;
      return !Boolean(baseCard.enteredBattleThisTurn);
    }
    if (CombatClassifier.isGoodEnhancement(effectiveCard) && fromZone === ZONES.HAND) {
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
  if (CombatClassifier.isEvilEnhancement(effectiveCard) && fromZone === ZONES.HAND) {
    if (!hasRegInit || defenderEcs.length === 0) return false;
    return defenderEcs.some((ec) =>
      CombatClassifier.canEnhancementMatchCharacter(effectiveCard, ec),
    );
  }
  return false;
}

/**
 * Evaluates whether a single card owned/controlled by `sessionId` currently has
 * at least one legal action in Standard Mode.
 *
 * @param card Card state.
 * @param currentZone Current zone of the card.
 * @param state Current room state.
 * @param sessionId Local player session ID.
 * @returns True if the card currently has an allowed action.
 */
export function isCardPlayableInStandardMode(
  card: any,
  currentZone: Zone,
  state: any,
  sessionId: string,
): boolean {
  if (!card || !state || !sessionId) return false;
  if (card.controllerId !== sessionId) return false;

  const phase = String(state.currentPhase || "").toLowerCase().trim();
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
    if (currentZone !== ZONES.HAND) return false;
    if (phase !== PHASES.BATTLE) return false;
    return getHandCardCandidates(card).some((candidate) =>
      canEnterBattlefield(candidate, card, ZONES.HAND, state, sessionId, true),
    );
  }

  // --- 2. Hand Cards ---
  if (currentZone === ZONES.HAND) {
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
        if (canEnterBattlefield(candidate, card, ZONES.HAND, state, sessionId, false)) {
          return true;
        }
      }
    }
    return false;
  }

  // --- 3. Own Board Zones (Territory, Artifact, Battlefield, LoB, Set Aside) ---
  if (!MANUAL_IN_PLAY_ZONES.has(currentZone)) return false;

  // During active Draw Steps, DrawSequenceManager manages Star/Lost Soul highlights
  const drawStep = state.drawStep || DRAW_STEPS.NONE;
  const isDrawStepActive =
    drawStep !== DRAW_STEPS.NONE && drawStep !== DRAW_STEPS.COMPLETED;
  if (isDrawStepActive) return false;

  if (isChronicleActive) return false;

  // Manual ability activation on face-up in-play cards
  if (!card.isFaceDown && card.hasManualAbility) {
    return true;
  }

  // Active face-up Artifact in Upkeep Phase (matches MenuFactory.canShowManualAbilityAction)
  if (
    currentZone === ZONES.ARTIFACT &&
    !card.isFaceDown &&
    isOwnTurn &&
    phase === PHASES.UPKEEP
  ) {
    return true;
  }

  // Artifact turn/flip toggle in own Prep or Discard Phase
  if (
    currentZone === ZONES.ARTIFACT &&
    isOwnTurn &&
    ARTIFACT_TOGGLE_PHASES.has(phase)
  ) {
    return true;
  }

  // Territory -> Battlefield entry during Battle Phase (Hero attack, EC block, unoccupied Site)
  if (currentZone === ZONES.TERRITORY && phase === PHASES.BATTLE) {
    return canEnterBattlefield(card, card, ZONES.TERRITORY, state, sessionId, false);
  }

  return false;
}

/**
 * Computes the complete set of card IDs that should receive the blue playable
 * highlight border in the current game state.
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

  const zoneLists: Array<{ zone: Zone; cards: any[] }> = [
    { zone: ZONES.HAND, cards: toArray(player[ZONES.HAND]) },
    { zone: ZONES.TERRITORY, cards: toArray(player[ZONES.TERRITORY]) },
    { zone: ZONES.ARTIFACT, cards: toArray(player[ZONES.ARTIFACT]) },
    { zone: ZONES.LAND_OF_BONDAGE, cards: toArray(player[ZONES.LAND_OF_BONDAGE]) },
    { zone: ZONES.SET_ASIDE, cards: toArray(player[ZONES.SET_ASIDE]) },
    { zone: ZONES.BATTLEFIELD, cards: toArray(state.battlefield) },
  ];

  for (const { zone, cards } of zoneLists) {
    for (const card of cards) {
      if (!card?.id) continue;
      if (isCardPlayableInStandardMode(card, zone, state, sessionId)) {
        playableIds.add(card.id);
      }
    }
  }

  return playableIds;
}

/**
 * Computes the set of own card IDs (in hand and own board zones) that currently have
 * NO legal action in Standard Mode and should receive the subtle non-playable gray tint.
 * Returns an empty set in Arena Mode, when In-Game Support is disabled, during active
 * targeting, after game over, or when every own card is currently playable.
 *
 * @param state Current Colyseus room state.
 * @param sessionId Local player session ID.
 * @param isInGameSupportEnabled Value of `SettingsManager.isInGameSupportEnabled()`.
 * @param playableIds Precomputed set of playable card IDs for the same state.
 * @param options Optional UI interaction context.
 * @returns Set of own card IDs that should be subtly dimmed via gray tint.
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

  const ownZones: any[][] = [
    toArray(player[ZONES.HAND]),
    toArray(player[ZONES.TERRITORY]),
    toArray(player[ZONES.ARTIFACT]),
    toArray(player[ZONES.LAND_OF_BONDAGE]),
    toArray(player[ZONES.SET_ASIDE]),
    toArray(state.battlefield),
  ];

  for (const cards of ownZones) {
    for (const card of cards) {
      if (!card?.id || card.controllerId !== sessionId) continue;
      if (!playableIds.has(card.id)) {
        dimmedIds.add(card.id);
      }
    }
  }

  return dimmedIds;
}

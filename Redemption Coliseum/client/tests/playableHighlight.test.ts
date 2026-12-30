import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  shouldShowPlayableHighlights,
  computePlayableCardIds,
  computeUnplayableOwnCardIds,
} from "../src/ui/utils/playableCardEvaluator.ts";
import { getArtifactToggleActionKeys } from "../src/ui/utils/standardRadialActions.ts";
import { PlayableHighlightManager } from "../src/ui/managers/PlayableHighlightManager.ts";
import { GameEvents } from "../src/constants/EventNames.ts";
import { ZONES } from "../../shared/zones.js";
import { PHASES, DRAW_STEPS } from "../../shared/phases.js";
import { MAX_HAND_SIZE } from "../../shared/card-constants.js";

function makeCard(overrides: Record<string, any> = {}) {
  return {
    id: overrides.id || "card-1",
    Name: overrides.Name || "Test Card",
    Type: overrides.Type || "Hero",
    Alignment: overrides.Alignment || "Good",
    Brigade: overrides.Brigade || "Blue",
    Class: overrides.Class || "",
    controllerId: overrides.controllerId || "p1",
    originalOwnerId: overrides.originalOwnerId || "p1",
    zone: overrides.zone || ZONES.HAND,
    isFaceDown: false,
    isParalyzed: false,
    isSetAside: false,
    hasManualAbility: false,
    enteredBattleThisTurn: false,
    counters: new Map<string, number>(),
    ...overrides,
  };
}

function makeState(overrides: Record<string, any> = {}) {
  const p1 = {
    sessionId: "p1",
    hand: [],
    territory: [],
    artifact: [],
    land_of_bondage: [],
    set_aside: [],
    ...(overrides.p1 || {}),
  };
  const p2 = {
    sessionId: "p2",
    hand: [],
    territory: [],
    artifact: [],
    land_of_bondage: [],
    set_aside: [],
    ...(overrides.p2 || {}),
  };
  const players = new Map<string, any>([
    ["p1", p1],
    ["p2", p2],
  ]);

  return {
    isArenaMode: false,
    activePlayer: "p1",
    currentPhase: PHASES.PREP,
    drawStep: DRAW_STEPS.COMPLETED,
    winnerId: "",
    players,
    battlefield: [],
    battle: {
      initiativePlayerId: "",
      specialInitiativePlayerId: "",
      rescueAttemptOccurred: false,
      blockOccurred: false,
    },
    effectChronicle: {
      items: [],
      isResolving: false,
    },
    ...overrides,
    // Ensure players map is preserved when overrides supplies p1/p2
    ...(overrides.players ? { players: overrides.players } : { players }),
  };
}

describe("Standard-Mode Playable Card Highlights", () => {
  it("is active only in Standard Mode with In-Game Support enabled, and inactive in Arena Mode or when disabled", () => {
    const hero = makeCard({ id: "hero-1", Type: "Hero", Brigade: "Blue" });
    const standardState = makeState({ p1: { hand: [hero] } });
    const arenaState = makeState({ isArenaMode: true, p1: { hand: [hero] } });

    assert.equal(shouldShowPlayableHighlights(standardState, true), true);
    assert.equal(shouldShowPlayableHighlights(standardState, false), false);
    assert.equal(shouldShowPlayableHighlights(arenaState, true), false);
    assert.equal(shouldShowPlayableHighlights(arenaState, false), false);

    assert.deepEqual(
      Array.from(computePlayableCardIds(standardState, "p1", true)),
      ["hero-1"],
    );
    assert.equal(computePlayableCardIds(standardState, "p1", false).size, 0);
    assert.equal(computePlayableCardIds(arenaState, "p1", true).size, 0);
  });

  it("highlights legal Preparation Phase plays strictly on playerHand and never highlights or dims board cards", () => {
    const heroHand = makeCard({ id: "hero-hand", Type: "Hero", Brigade: "Blue" });
    const normalEnh = makeCard({ id: "ge-battle", Type: "GE", Brigade: "Blue" });
    const tcEnh = makeCard({
      id: "ge-tc",
      Type: "GE",
      Brigade: "Blue",
      Class: "Territory",
    });
    const artifactHand = makeCard({ id: "art-hand", Type: "Artifact" });
    const dominantHand = makeCard({ id: "dom-hand", Type: "Dominant" });
    const heroInTerritory = makeCard({
      id: "hero-terr",
      Type: "Hero",
      Brigade: "Blue",
      zone: ZONES.TERRITORY,
      hasManualAbility: false,
    });
    const manualInTerritory = makeCard({
      id: "accum-terr",
      Name: "The Accumulator (GoC)",
      Type: "Evil Character",
      Alignment: "Evil",
      Brigade: "Orange",
      zone: ZONES.TERRITORY,
      hasManualAbility: true,
    });
    const ownArtifactInPlay = makeCard({
      id: "art-play",
      Type: "Artifact",
      zone: ZONES.ARTIFACT,
      isFaceDown: true,
    });

    const state = makeState({
      currentPhase: PHASES.PREP,
      activePlayer: "p1",
      p1: {
        hand: [heroHand, normalEnh, tcEnh, artifactHand, dominantHand],
        territory: [heroInTerritory, manualInTerritory],
        artifact: [ownArtifactInPlay],
      },
    });

    const playable = computePlayableCardIds(state, "p1", true);
    const dimmed = computeUnplayableOwnCardIds(state, "p1", true, playable);
    assert.equal(playable.has("hero-hand"), true);
    assert.equal(playable.has("ge-battle"), false, "Normal Enhancement cannot be played in Prep");
    assert.equal(playable.has("ge-tc"), true, "Territory-Class Enhancement matches Blue Hero in Territory");
    assert.equal(playable.has("art-hand"), true);
    assert.equal(playable.has("dom-hand"), true);

    // Regular board cards are neither highlighted nor dimmed; own manual/once-per-game board cards ARE highlighted
    assert.equal(playable.has("hero-terr"), false, "Regular Territory cards must not receive hand playability highlight");
    assert.equal(playable.has("accum-terr"), true, "Own face-up board cards with unused manual/once-per-game ability are highlighted");
    assert.equal(playable.has("art-play"), false, "Face-down Artifact zone cards must not receive highlight");
    assert.equal(dimmed.has("hero-terr"), false, "Territory cards must never be dimmed");
    assert.equal(dimmed.has("accum-terr"), false, "Manual-ability Territory cards must never be dimmed");
    assert.equal(dimmed.has("art-play"), false, "Artifact zone cards must never be dimmed");
    assert.deepEqual(Array.from(dimmed), ["ge-battle"]);
  });

  it("evaluates Battle Phase with and without initiative, blocking, and Special Initiative windows", () => {
    const attackerHero = makeCard({
      id: "hero-bf",
      Type: "Hero",
      Brigade: "Blue",
      zone: ZONES.BATTLEFIELD,
      controllerId: "p1",
    });
    const blueGe = makeCard({ id: "ge-blue", Type: "GE", Brigade: "Blue", controllerId: "p1" });
    const redGe = makeCard({ id: "ge-red", Type: "GE", Brigade: "Red", controllerId: "p1" });
    const dominant = makeCard({ id: "dom-1", Type: "Dominant", controllerId: "p1" });
    const secondHero = makeCard({
      id: "hero-terr",
      Type: "Hero",
      Brigade: "Blue",
      zone: ZONES.TERRITORY,
      controllerId: "p1",
    });

    // Attacker WITHOUT initiative: only Dominant is playable (no Enhancement, no second Hero)
    const noInitState = makeState({
      currentPhase: PHASES.BATTLE,
      activePlayer: "p1",
      battlefield: [attackerHero],
      battle: {
        initiativePlayerId: "p2",
        specialInitiativePlayerId: "",
        rescueAttemptOccurred: true,
        blockOccurred: false,
      },
      p1: { hand: [blueGe, redGe, dominant], territory: [secondHero] },
    });
    const noInitIds = computePlayableCardIds(noInitState, "p1", true);
    assert.equal(noInitIds.has("ge-blue"), false);
    assert.equal(noInitIds.has("ge-red"), false);
    assert.equal(noInitIds.has("hero-terr"), false);
    assert.equal(noInitIds.has("dom-1"), true);

    // Attacker WITH initiative: matching Blue GE + Dominant are playable, mismatched Red GE is not
    const withInitState = makeState({
      currentPhase: PHASES.BATTLE,
      activePlayer: "p1",
      battlefield: [attackerHero],
      battle: {
        initiativePlayerId: "p1",
        specialInitiativePlayerId: "",
        rescueAttemptOccurred: true,
        blockOccurred: false,
      },
      p1: { hand: [blueGe, redGe, dominant], territory: [secondHero] },
    });
    const withInitIds = computePlayableCardIds(withInitState, "p1", true);
    assert.equal(withInitIds.has("ge-blue"), true);
    assert.equal(withInitIds.has("ge-red"), false);
    assert.equal(withInitIds.has("dom-1"), true);

    // Special Initiative for p1: ONLY matching Enhancement (not Dominant!) is playable
    const siState = makeState({
      currentPhase: PHASES.BATTLE,
      activePlayer: "p1",
      battlefield: [attackerHero],
      battle: {
        initiativePlayerId: "p2",
        specialInitiativePlayerId: "p1",
        rescueAttemptOccurred: true,
        blockOccurred: true,
      },
      effectChronicle: { items: [{ id: "item-1" }], isResolving: true },
      p1: { hand: [blueGe, redGe, dominant] },
    });
    const siIds = computePlayableCardIds(siState, "p1", true);
    assert.deepEqual(Array.from(siIds), ["ge-blue"]);

    // Special Initiative for opponent (p2): p1 has zero playable cards
    const oppSiState = makeState({
      currentPhase: PHASES.BATTLE,
      activePlayer: "p1",
      battlefield: [attackerHero],
      battle: {
        initiativePlayerId: "p2",
        specialInitiativePlayerId: "p2",
        rescueAttemptOccurred: true,
        blockOccurred: true,
      },
      p1: { hand: [blueGe, dominant] },
    });
    assert.equal(computePlayableCardIds(oppSiState, "p1", true).size, 0);
  });

  it("handles Discard Phase hand-limit overflow, Chronicle lock, and active Targeting windows", () => {
    const overflowHand = Array.from({ length: MAX_HAND_SIZE + 1 }, (_, i) =>
      makeCard({ id: `enh-${i}`, Type: "GE", Brigade: "Blue" }),
    );
    const discardOverflowState = makeState({
      currentPhase: PHASES.DISCARD,
      activePlayer: "p1",
      p1: { hand: overflowHand },
    });
    const overflowIds = computePlayableCardIds(discardOverflowState, "p1", true);
    assert.equal(overflowIds.size, MAX_HAND_SIZE + 1, "All hand cards are discardable when over MAX_HAND_SIZE");

    // Chronicle active blocks normal plays except Lost Soul
    const hero = makeCard({ id: "hero-1", Type: "Hero" });
    const lostSoul = makeCard({ id: "ls-1", Type: "Lost Soul" });
    const chronicleState = makeState({
      currentPhase: PHASES.PREP,
      activePlayer: "p1",
      effectChronicle: { items: [{ id: "c1" }], isResolving: true },
      p1: { hand: [hero, lostSoul] },
    });
    assert.deepEqual(
      Array.from(computePlayableCardIds(chronicleState, "p1", true)),
      ["ls-1"],
    );

    // Active targeting suppresses playable highlights so target borders remain clear
    const normalPrepState = makeState({
      currentPhase: PHASES.PREP,
      activePlayer: "p1",
      p1: { hand: [hero] },
    });
    assert.equal(
      computePlayableCardIds(normalPrepState, "p1", true, { isTargetingActive: true }).size,
      0,
    );
  });

  it("PlayableHighlightManager reacts immediately to state, targeting, and settings-changed events", () => {
    const emitter = new EventEmitter();
    let supportEnabled = true;
    let targetingActive = false;

    const hero = makeCard({ id: "hero-1", Type: "Hero", Brigade: "Blue" });
    const battleEnh = makeCard({ id: "ge-1", Type: "GE", Brigade: "Blue" });
    let currentState = makeState({
      currentPhase: PHASES.PREP,
      activePlayer: "p1",
      p1: { hand: [hero, battleEnh] },
    });

    let stateChangeCb: (() => void) | null = null;
    const room: any = {
      sessionId: "p1",
      get state() {
        return currentState;
      },
      onStateChange(cb: () => void) {
        stateChangeCb = cb;
        return () => {
          stateChangeCb = null;
        };
      },
    };

    const highlightStates = new Map<string, boolean>();
    const dimStates = new Map<string, boolean>();
    const makeMockCardUI = (id: string) => ({
      visuals: {
        updatePlayableHighlight(active: boolean) {
          highlightStates.set(id, active);
        },
        updatePlayableDim(dimmed: boolean) {
          dimStates.set(id, dimmed);
        },
      },
    });
    const cardUIs = new Map<string, any>([
      ["hero-1", makeMockCardUI("hero-1")],
      ["ge-1", makeMockCardUI("ge-1")],
    ]);
    const cardRenderer: any = { getAllCardUIs: () => cardUIs };
    const settingsManager: any = { isInGameSupportEnabled: () => supportEnabled };
    const targetingManager: any = { isTargetingActive: () => targetingActive };
    const scene: any = {
      events: emitter,
      registry: { get: () => undefined },
    };

    const manager = new PlayableHighlightManager(
      scene,
      room,
      cardRenderer,
      settingsManager,
      targetingManager,
    );

    // 1. Initial cardsRendered in Prep Phase: Hero highlighted (not dimmed), Battle Enh dimmed
    emitter.emit(GameEvents.UI_CARDS_RENDERED);
    assert.equal(highlightStates.get("hero-1"), true);
    assert.equal(highlightStates.get("ge-1"), false);
    assert.equal(dimStates.get("hero-1"), false);
    assert.equal(dimStates.get("ge-1"), true);

    // 2. Toggle In-Game Support OFF -> immediately removes blue border AND gray dim tint
    supportEnabled = false;
    emitter.emit(GameEvents.SYSTEM_SETTINGS_CHANGED);
    assert.equal(highlightStates.get("hero-1"), false);
    assert.equal(highlightStates.get("ge-1"), false);
    assert.equal(dimStates.get("hero-1"), false);
    assert.equal(dimStates.get("ge-1"), false);

    // 3. Toggle In-Game Support ON -> immediately restores blue border and dim tint
    supportEnabled = true;
    emitter.emit(GameEvents.SYSTEM_SETTINGS_CHANGED);
    assert.equal(highlightStates.get("hero-1"), true);
    assert.equal(dimStates.get("ge-1"), true);

    // 4. Targeting opens -> immediately suppresses playable highlight and dim tint
    targetingActive = true;
    emitter.emit(GameEvents.UI_TARGETING_STATE_CHANGED);
    assert.equal(highlightStates.get("hero-1"), false);
    assert.equal(dimStates.get("ge-1"), false);

    // 5. Targeting closes + Phase changes to Upkeep -> neither playable, both own cards dimmed
    targetingActive = false;
    currentState = makeState({
      currentPhase: PHASES.UPKEEP,
      activePlayer: "p1",
      p1: { hand: [hero, battleEnh] },
    });
    stateChangeCb?.();
    assert.equal(highlightStates.get("hero-1"), false);
    assert.equal(dimStates.get("hero-1"), true);
    assert.equal(dimStates.get("ge-1"), true);

    // 6. Arena Mode -> clears all highlights and dim tints immediately
    currentState = makeState({
      isArenaMode: true,
      currentPhase: PHASES.UPKEEP,
      activePlayer: "p1",
      p1: { hand: [hero, battleEnh] },
    });
    stateChangeCb?.();
    assert.equal(dimStates.get("hero-1"), false);
    assert.equal(dimStates.get("ge-1"), false);

    manager.destroy();
  });

  it("dims only unplayable playerHand cards (never board cards, opponent cards, Arena Mode, or when all hand cards are playable)", () => {
    const hero = makeCard({ id: "hero-1", Type: "Hero", Brigade: "Blue", controllerId: "p1" });
    const battleEnh = makeCard({ id: "ge-1", Type: "GE", Brigade: "Blue", controllerId: "p1" });
    const ownTerritoryCard = makeCard({
      id: "terr-1",
      Type: "Hero",
      Brigade: "Blue",
      zone: ZONES.TERRITORY,
      controllerId: "p1",
    });
    const ownArtifactCard = makeCard({
      id: "art-1",
      Type: "Artifact",
      zone: ZONES.ARTIFACT,
      controllerId: "p1",
    });
    const ownBattleCard = makeCard({
      id: "bf-1",
      Type: "Hero",
      Brigade: "Blue",
      zone: ZONES.BATTLEFIELD,
      controllerId: "p1",
    });
    const oppCard = makeCard({
      id: "opp-1",
      Type: "EC",
      Alignment: "Evil",
      zone: ZONES.TERRITORY,
      controllerId: "p2",
    });

    // Mixed playability in Standard Prep: only unplayable playerHand card is dimmed; board & opponent cards never dimmed
    const mixedState = makeState({
      currentPhase: PHASES.PREP,
      activePlayer: "p1",
      battlefield: [ownBattleCard],
      p1: {
        hand: [hero, battleEnh],
        territory: [ownTerritoryCard],
        artifact: [ownArtifactCard],
      },
      p2: { territory: [oppCard] },
    });
    const mixedPlayable = computePlayableCardIds(mixedState, "p1", true);
    const mixedDimmed = computeUnplayableOwnCardIds(mixedState, "p1", true, mixedPlayable);
    assert.deepEqual(Array.from(mixedDimmed), ["ge-1"]);
    assert.equal(mixedDimmed.has("terr-1"), false);
    assert.equal(mixedDimmed.has("art-1"), false);
    assert.equal(mixedDimmed.has("bf-1"), false);
    assert.equal(mixedDimmed.has("opp-1"), false);

    // When all hand cards are playable: zero cards dimmed
    const allPlayableState = makeState({
      currentPhase: PHASES.PREP,
      activePlayer: "p1",
      p1: { hand: [hero], territory: [ownTerritoryCard] },
    });
    const allPlayable = computePlayableCardIds(allPlayableState, "p1", true);
    assert.equal(computeUnplayableOwnCardIds(allPlayableState, "p1", true, allPlayable).size, 0);

    // Disabled support toggle or Arena Mode: zero cards dimmed
    assert.equal(computeUnplayableOwnCardIds(mixedState, "p1", false, new Set()).size, 0);
    const arenaState = makeState({ isArenaMode: true, p1: { hand: [battleEnh] } });
    assert.equal(computeUnplayableOwnCardIds(arenaState, "p1", true, new Set()).size, 0);
  });

  it("omits Flip action from Standard-Mode artifact radial menu while preserving Face-Down/Face-Up and Arena Mode", () => {
    const ownArtifact = makeCard({
      id: "art-1",
      Type: "Artifact",
      zone: ZONES.ARTIFACT,
      controllerId: "p1",
    });
    const prepState = makeState({ currentPhase: PHASES.PREP, activePlayer: "p1" });
    const discardState = makeState({ currentPhase: PHASES.DISCARD, activePlayer: "p1" });
    const battleState = makeState({ currentPhase: PHASES.BATTLE, activePlayer: "p1" });

    // Standard Mode Prep & Discard: ONLY "turn" (Face-Down / Face-Up), NO "flip"
    assert.deepEqual(
      getArtifactToggleActionKeys(ownArtifact, ZONES.ARTIFACT, prepState, "p1", false),
      ["turn"],
    );
    assert.deepEqual(
      getArtifactToggleActionKeys(ownArtifact, ZONES.ARTIFACT, discardState, "p1", false),
      ["turn"],
    );

    // Standard Mode Battle or opponent's turn: neither action shown
    assert.deepEqual(
      getArtifactToggleActionKeys(ownArtifact, ZONES.ARTIFACT, battleState, "p1", false),
      [],
    );
    assert.deepEqual(
      getArtifactToggleActionKeys(ownArtifact, ZONES.ARTIFACT, prepState, "p2", false),
      [],
    );

    // Arena Mode: full menu preserved including both "turn" and "flip"
    assert.deepEqual(
      getArtifactToggleActionKeys(ownArtifact, ZONES.ARTIFACT, battleState, "p1", true),
      ["turn", "flip"],
    );
  });

  it("highlights Once-per-game manual ability cards in Territory only on own turn while unused and never dims them", () => {
    const accumulatorUnused = makeCard({
      id: "accum-1",
      Name: "The Accumulator (GoC)",
      Type: "Evil Character",
      Alignment: "Evil",
      Brigade: "Orange",
      zone: ZONES.TERRITORY,
      hasManualAbility: true,
    });
    const ownTurnState = makeState({
      currentPhase: PHASES.PREP,
      activePlayer: "p1",
      p1: { territory: [accumulatorUnused] },
    });
    assert.equal(computePlayableCardIds(ownTurnState, "p1", true).has("accum-1"), true);

    // Opponent's turn -> not highlighted
    const oppTurnState = makeState({
      currentPhase: PHASES.PREP,
      activePlayer: "p2",
      p1: { territory: [accumulatorUnused] },
    });
    assert.equal(computePlayableCardIds(oppTurnState, "p1", true).has("accum-1"), false);

    // Once-per-game consumed (hasManualAbility: false) -> not highlighted and never dimmed
    const accumulatorUsed = makeCard({ ...accumulatorUnused, hasManualAbility: false });
    const usedState = makeState({
      currentPhase: PHASES.PREP,
      activePlayer: "p1",
      p1: { territory: [accumulatorUsed] },
    });
    const usedPlayable = computePlayableCardIds(usedState, "p1", true);
    assert.equal(usedPlayable.has("accum-1"), false);
    assert.equal(computeUnplayableOwnCardIds(usedState, "p1", true, usedPlayable).has("accum-1"), false);
  });
});

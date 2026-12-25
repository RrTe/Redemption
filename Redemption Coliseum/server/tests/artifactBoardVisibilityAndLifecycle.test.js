// server/tests/artifactBoardVisibilityAndLifecycle.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { MoveCardCommand } = require("../src/commands/MoveCardCommand");
const { UpdateCardStateCommand } = require("../src/commands/UpdateCardStateCommand");
const { ActivateAbilityCommand } = require("../src/commands/ActivateAbilityCommand");
const { AbilityResolver } = require("../src/ast/AbilityResolver");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { DeactivateHandler } = require("../src/ast/handlers/DeactivateHandler");
const { BoardTransferHandler } = require("../src/ast/handlers/BoardTransferHandler");
const { DrawHandler } = require("../src/ast/handlers/DrawHandler");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const { ManualAbilityService } = require("../src/services/ManualAbilityService");
const { ProtectionStatusService } = require("../src/services/ProtectionStatusService");
const { moveCard } = require("../src/services/cardService");
const {
  partitionTerritoryBoardCards,
  isCardVisuallySetAside,
  isCardRenderedFaceDown,
} = require("../../shared/rules/BoardZoneProjection");
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");
const { CARD_TYPES, ALIGNMENTS } = require("../../shared/card-constants");
const {
  AST_ACTIONS,
  AST_ACTIVATION_MODES,
  AST_SELECTION_MODES,
} = require("../../shared/astConstants");

function createLiveRoom({ phase = PHASES.PREP, activePlayer = "p1", isArenaMode = false } = {}) {
  const state = new RoomState();
  state.currentPhase = phase;
  state.activePlayer = activePlayer;
  state.isArenaMode = isArenaMode;
  state.round = 2;

  const p1 = Object.assign(new PlayerState(), { sessionId: "p1", name: "Alice" });
  const p2 = Object.assign(new PlayerState(), { sessionId: "p2", name: "Bob" });
  state.players.set("p1", p1);
  state.players.set("p2", p2);

  const cardLookup = new Map();
  const sent = [];
  const makeClient = (sessionId) => ({
    sessionId,
    send: jest.fn((type, payload) => sent.push({ to: sessionId, type, payload })),
  });
  const c1 = makeClient("p1");
  const c2 = makeClient("p2");

  const room = {
    state,
    cardLookup,
    clients: [c1, c2],
    logs: [],
    sent,
    broadcastGameLog: jest.fn((msg) => room.logs.push(msg)),
    broadcast: jest.fn(),
  };
  state._roomRef = room;
  room.abilityResolver = new AbilityResolver(room);

  function addCard(owner, zone, props) {
    const card = Object.assign(new Card(), {
      controllerId: owner.sessionId,
      originalOwnerId: owner.sessionId,
      zone,
      isFaceUp: zone === ZONES.HAND || zone === ZONES.TERRITORY || zone === ZONES.LAND_OF_BONDAGE,
      isFaceDown: false,
      ...props,
    });
    ManualAbilityService.syncCardManualAbilityFlag(card);
    cardLookup.set(card.id, card);
    if (zone === ZONES.BATTLEFIELD) {
      state.battlefield.push(card);
    } else {
      owner[zone].push(card);
    }
    return card;
  }

  return { room, state, p1, p2, c1, c2, cardLookup, addCard };
}

describe("End-to-End Artifact & Set-Aside Board Visibility, Flip, Activation & Undo", () => {
  const registeredTempTemplates = [];

  afterEach(() => {
    const data = AbilityLookup._loadData();
    for (const tid of registeredTempTemplates.splice(0)) {
      delete data[tid];
    }
    jest.restoreAllMocks();
  });

  function registerTempTemplate(templateId, spec) {
    const data = AbilityLookup._loadData();
    data[templateId] = spec;
    registeredTempTemplates.push(templateId);
  }

  test("playing David's Harp [K] (548614030) face-up from hand renders visibly in Artifact area, watches opponent draws, and rolls back cleanly on Undo", () => {
    const { room, state, p1, p2, c1, addCard } = createLiveRoom({ phase: PHASES.PREP, activePlayer: "p1" });

    // Seed decks for real DrawHandler -> David's Harp [K] on_draw watcher verification
    addCard(p1, ZONES.DECK, { id: "p1_deck_1", Name: "Deck Hero", Type: CARD_TYPES.HERO, Alignment: ALIGNMENTS.GOOD });
    addCard(p2, ZONES.DECK, { id: "p2_deck_1", Name: "Opp Drawn", Type: CARD_TYPES.EC, Alignment: ALIGNMENTS.EVIL });

    const harp = addCard(p1, ZONES.HAND, {
      id: "art_harp",
      templateId: "548614030",
      Name: "David's Harp [K]",
      Type: CARD_TYPES.ARTIFACT,
      Alignment: ALIGNMENTS.GOOD,
      isFaceDown: false,
      isFaceUp: true,
    });

    // 1. Player drags David's Harp [K] from Hand onto own Territory
    const playCmd = new MoveCardCommand(room, c1);
    playCmd.execute({
      from: ZONES.HAND,
      to: ZONES.TERRITORY,
      cardId: harp.id,
      coords: { targetPlayerId: "p1" },
    });

    expect(playCmd.canUndo).toBe(true);
    const liveHarp = room.cardLookup.get(harp.id);
    expect(liveHarp.zone).toBe(ZONES.ARTIFACT);
    expect(liveHarp.isFaceDown).toBe(false);
    expect(liveHarp.isFaceUp).toBe(true);
    expect(Array.from(p1[ZONES.ARTIFACT]).map((c) => c.id)).toContain(harp.id);

    // 2. Client board projection (FieldRenderer single source of truth) MUST render David's Harp [K] visibly!
    const boardView = partitionTerritoryBoardCards(p1);
    expect(boardView.artifacts.map((c) => c.id)).toEqual([harp.id]);
    expect(boardView.allRootCardIds).toContain(harp.id);
    expect(boardView.totalCount).toBe(1);
    expect(isCardRenderedFaceDown(liveHarp, "p1")).toBe(false);
    expect(isCardRenderedFaceDown(liveHarp, "p2")).toBe(false);

    // 3. Active David's Harp [K] watches opponent's ability draw via DrawHandler and triggers optional draw
    const drawSource = addCard(p2, ZONES.TERRITORY, {
      id: "opp_src_draw",
      Name: "Opp Drawer",
      Type: CARD_TYPES.EC,
      Alignment: ALIGNMENTS.EVIL,
    });
    const oppDrawAbility = {
      ability_id: "opp_draw_ab",
      effects: [{ step: 1, action: AST_ACTIONS.DRAW, target: { count: { fixed_value: 1 } } }],
    };
    const drawRes = DrawHandler.execute({
      room,
      player: p2,
      item: { id: "it_opp_draw", cardId: drawSource.id },
      ability: oppDrawAbility,
      effect: oppDrawAbility.effects[0],
    });
    expect(drawRes.success).toBe(true);
    expect(state.effectChronicle.items.some((i) => i.cardId === harp.id)).toBe(true);

    // Clear chronicle before testing play Undo
    state.effectChronicle.items.clear();
    state.effectChronicle.isResolving = false;

    // 4. Undo returns David's Harp [K] cleanly to Hand and removes it from Artifact board projection
    playCmd.undo();
    const undoneHarp = room.cardLookup.get(harp.id);
    expect(undoneHarp.zone).toBe(ZONES.HAND);
    expect(Array.from(p1[ZONES.HAND]).map((c) => c.id)).toContain(harp.id);
    expect(Array.from(p1[ZONES.ARTIFACT])).toHaveLength(0);
    expect(partitionTerritoryBoardCards(p1).artifacts).toHaveLength(0);
  });

  test("playing an Artifact face-down stays visible in client board projection, flips face-up to activate static aura & enforce 1-active limit, deactivates cleanly, and supports full Undo", () => {
    const staticArtTpl = "tpl_e2e_static_protect_art";
    registerTempTemplate(staticArtTpl, {
      card_id: staticArtTpl,
      card_name: "Shield Artifact",
      sides: {
        top: {
          abilities: [
            {
              ability_id: "art_static_protect_heroes",
              activation_mode: AST_ACTIVATION_MODES.STATIC,
              is_optional: false,
              conditions: [],
              effects: [
                {
                  step: 1,
                  action: AST_ACTIONS.PROTECT,
                  effect_type: "ongoing",
                  duration: "permanent",
                  target: {
                    selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
                    zone_owner: "controller",
                    scope: ["territory"],
                    target_type: "hero",
                  },
                },
              ],
            },
          ],
        },
      },
    });

    const { room, p1, c1, addCard } = createLiveRoom({ phase: PHASES.PREP, activePlayer: "p1" });
    const hero = addCard(p1, ZONES.TERRITORY, {
      id: "hero_ally",
      Name: "David",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
      IsCharacter: true,
    });
    const firstArt = addCard(p1, ZONES.ARTIFACT, {
      id: "art_first",
      Name: "First Active Artifact",
      Type: CARD_TYPES.ARTIFACT,
      Alignment: ALIGNMENTS.GOOD,
      isFaceDown: false,
      isFaceUp: true,
    });
    const shieldArt = addCard(p1, ZONES.HAND, {
      id: "art_shield",
      templateId: staticArtTpl,
      Name: "Shield Artifact",
      Type: CARD_TYPES.ARTIFACT,
      Alignment: ALIGNMENTS.GOOD,
      isFaceDown: true,
      isFaceUp: false,
    });

    // 1. Play Shield Artifact face-down from hand onto Territory -> redirects to ZONES.ARTIFACT face-down
    const playFaceDown = new MoveCardCommand(room, c1);
    playFaceDown.execute({
      from: ZONES.HAND,
      to: ZONES.TERRITORY,
      cardId: shieldArt.id,
      coords: { targetPlayerId: "p1" },
    });
    const liveShield = room.cardLookup.get(shieldArt.id);
    expect(liveShield.zone).toBe(ZONES.ARTIFACT);
    expect(liveShield.isFaceDown).toBe(true);
    expect(liveShield.isFaceUp).toBe(false);
    // First active Artifact remains active because second was played face-down
    expect(firstArt.isFaceDown).toBe(false);
    expect(hero.isProtected).toBe(false);

    // Client projection renders BOTH Artifacts (active + face-down) in playerArtifactArea!
    const viewAfterFaceDown = partitionTerritoryBoardCards(p1);
    expect(viewAfterFaceDown.artifacts.map((c) => c.id)).toEqual([firstArt.id, shieldArt.id]);
    expect(isCardRenderedFaceDown(liveShield, "p1")).toBe(true);

    // 2. Flip Shield Artifact face-up -> turns firstArt face-down (1-active limit) & activates static protect aura!
    const flipUpCmd = new UpdateCardStateCommand(room, c1);
    flipUpCmd.execute({ cardId: liveShield.id, updates: { isFaceDown: false } });
    expect(flipUpCmd.canUndo).toBe(true);
    expect(liveShield.isFaceDown).toBe(false);
    expect(liveShield.isFaceUp).toBe(true);
    expect(firstArt.isFaceDown).toBe(true);
    expect(firstArt.isFaceUp).toBe(false);
    ProtectionStatusService.sync(room);
    expect(hero.isProtected).toBe(true);
    expect(isCardRenderedFaceDown(liveShield, "p1")).toBe(false);

    // 3. DeactivateHandler turns Shield Artifact back face-down & clears static protection aura
    const deactRes = DeactivateHandler.execute({
      room,
      player: p1,
      effect: {
        action: AST_ACTIONS.DEACTIVATE,
        target: {
          selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
          zone_owner: "controller",
          scope: ["artifact_pile"],
          target_type: "artifact",
        },
      },
      options: { targetCardIds: [liveShield.id] },
    });
    expect(deactRes.success).toBe(true);
    expect(liveShield.isFaceDown).toBe(true);
    expect(liveShield.isFaceUp).toBe(false);
    ProtectionStatusService.sync(room);
    expect(hero.isProtected).toBe(false);
    // Still visibly rendered in Artifact area while deactivated!
    expect(partitionTerritoryBoardCards(p1).artifacts.map((c) => c.id)).toContain(liveShield.id);

    // Revert DeactivateHandler snapshot -> restores active face-up state
    EffectMutationReverser.revertSnapshot(room, deactRes.snapshot, p1);
    expect(liveShield.isFaceDown).toBe(false);
    expect(liveShield.isFaceUp).toBe(true);

    // 4. Undo flip-up command -> reverts Shield Artifact to face-down, restores firstArt face-up, & removes protection aura!
    flipUpCmd.undo();
    expect(liveShield.isFaceDown).toBe(true);
    expect(liveShield.isFaceUp).toBe(false);
    expect(firstArt.isFaceDown).toBe(false);
    expect(firstArt.isFaceUp).toBe(true);
    ProtectionStatusService.sync(room);
    expect(hero.isProtected).toBe(false);
  });

  test("Artifact with manually_triggered ability syncs hasManualAbility, activates via ActivateAbilityCommand (M), and rolls back on Undo", () => {
    const manualArtTpl = "tpl_e2e_manual_art";
    registerTempTemplate(manualArtTpl, {
      card_id: manualArtTpl,
      card_name: "Lampstand of Gold",
      sides: {
        top: {
          abilities: [
            {
              ability_id: "lampstand_manual_draw",
              activation_mode: AST_ACTIVATION_MODES.MANUALLY_TRIGGERED,
              is_optional: false,
              conditions: [],
              effects: [
                {
                  step: 1,
                  action: AST_ACTIONS.DRAW,
                  destination: "hand",
                  target: { count: { fixed_value: 1 } },
                },
              ],
            },
          ],
        },
      },
    });

    const { room, p1, c1, addCard } = createLiveRoom({ phase: PHASES.PREP, activePlayer: "p1" });
    addCard(p1, ZONES.DECK, { id: "deck_draw_1", Name: "Drawn Card", Type: CARD_TYPES.HERO, Alignment: ALIGNMENTS.GOOD });
    const covArt = addCard(p1, ZONES.HAND, {
      id: "cov_lamp",
      templateId: manualArtTpl,
      Name: "Lampstand of Gold",
      Type: "Covenant",
      Alignment: ALIGNMENTS.GOOD,
      isFaceDown: false,
      isFaceUp: true,
    });

    // Play Covenant as Artifact -> lands in ZONES.ARTIFACT & renders in Artifact area!
    const playCmd = new MoveCardCommand(room, c1);
    playCmd.execute({
      from: ZONES.HAND,
      to: ZONES.TERRITORY,
      cardId: covArt.id,
      inGameType: CARD_TYPES.ARTIFACT,
      coords: { targetPlayerId: "p1" },
    });
    const liveArt = room.cardLookup.get(covArt.id);
    expect(liveArt.zone).toBe(ZONES.ARTIFACT);
    expect(liveArt.hasManualAbility).toBe(true);
    expect(partitionTerritoryBoardCards(p1).artifacts.map((c) => c.id)).toEqual([covArt.id]);

    // Manual (M) ability descriptors are available when face-up, hidden when face-down
    expect(ManualAbilityService.getClientDescriptors(room, p1, liveArt)).toHaveLength(1);

    const actCmd = new ActivateAbilityCommand(room, c1);
    actCmd.execute({ cardId: liveArt.id, abilityId: "lampstand_manual_draw" });
    expect(actCmd.canUndo).toBe(true);
    expect(p1[ZONES.HAND].map((c) => c.id)).toEqual(["deck_draw_1"]);

    // Undo rolls back manual ability draw cleanly
    actCmd.undo();
    expect(p1[ZONES.HAND]).toHaveLength(0);
    expect(p1[ZONES.DECK].map((c) => c.id)).toEqual(["deck_draw_1"]);
  });

  test("Set-Aside cards (both logical territory counter and physical ZONES.SET_ASIDE) always remain visible with SA visual flag", () => {
    const { room, p1, addCard } = createLiveRoom({ phase: PHASES.PREP, activePlayer: "p1" });
    const heroLogical = addCard(p1, ZONES.TERRITORY, {
      id: "hero_sa_logical",
      Name: "Elijah",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
      IsCharacter: true,
    });
    const heroPhysical = addCard(p1, ZONES.TERRITORY, {
      id: "hero_sa_physical",
      Name: "Enoch",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
      IsCharacter: true,
    });

    // 1. Logical Set-Aside via BoardTransferHandler (stays in territory with setaside counter)
    const saRes = BoardTransferHandler.execute({
      room,
      player: p1,
      effect: {
        action: AST_ACTIONS.SET_ASIDE,
        turns: 2,
        target: {
          selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
          zone_owner: "controller",
          scope: ["territory"],
          target_type: "hero",
        },
      },
      options: { targetCardIds: [heroLogical.id] },
    });
    expect(saRes.success).toBe(true);
    expect(heroLogical.zone).toBe(ZONES.TERRITORY);
    expect(heroLogical.counters.get("setaside")).toBe(2);
    expect(isCardVisuallySetAside(heroLogical)).toBe(true);

    // 2. Physical move into ZONES.SET_ASIDE (e.g. via AST place/play to set_aside)
    const moveRes = moveCard(
      p1,
      room.state,
      room.cardLookup,
      ZONES.TERRITORY,
      ZONES.SET_ASIDE,
      heroPhysical.id,
      1,
      { targetPlayerId: "p1" },
      "",
      "",
      { isAbilityAction: true },
    );
    expect(moveRes.movedCards).toHaveLength(1);
    const livePhysical = room.cardLookup.get(heroPhysical.id);
    expect(livePhysical.zone).toBe(ZONES.SET_ASIDE);
    expect(isCardVisuallySetAside(livePhysical)).toBe(true);

    // 3. Client board projection includes BOTH Set-Aside cards visibly in Heroes row!
    const boardView = partitionTerritoryBoardCards(p1);
    expect(boardView.heroes.map((c) => c.id)).toEqual([heroLogical.id, heroPhysical.id]);
    expect(boardView.allRootCardIds).toEqual(expect.arrayContaining([heroLogical.id, heroPhysical.id]));
    expect(boardView.totalCount).toBe(2);
  });

  test("Active Artifact with static+ongoing negate continuously negates opponent Heroes (existing & entering) and clears immediately on deactivate/flip/discard with Undo (Confusion of Mind -629032128)", () => {
    const { NegateSuppressionService } = require("../src/services/NegateSuppressionService");
    const { room, state, p1, p2, c1, addCard } = createLiveRoom({ phase: PHASES.PREP, activePlayer: "p1" });

    const confusion = addCard(p1, ZONES.ARTIFACT, {
      id: "art_confusion",
      templateId: "-629032128",
      Name: "Confusion of Mind (Pri)",
      Type: CARD_TYPES.CURSE,
      inGameType: CARD_TYPES.CURSE,
      Alignment: ALIGNMENTS.EVIL,
      inGameAlignment: ALIGNMENTS.EVIL,
      isFaceDown: true,
      isFaceUp: false,
    });
    const oppHero1 = addCard(p2, ZONES.TERRITORY, {
      id: "opp_hero_1",
      Name: "Opponent Hero 1",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
      IsCharacter: true,
    });
    const oppHero2 = addCard(p2, ZONES.HAND, {
      id: "opp_hero_2",
      Name: "Opponent Hero 2",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
      IsCharacter: true,
    });
    const ownHero = addCard(p1, ZONES.TERRITORY, {
      id: "own_hero_1",
      Name: "Own Hero",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
      IsCharacter: true,
    });

    // 1. Face-down Artifact does not negate anything
    expect(oppHero1.isNegated).toBe(false);
    expect(ownHero.isNegated).toBe(false);

    // 2. Flip face-up in Prep Phase -> ongoing negate activates on existing opponent Hero (not own Hero)
    const flipUp = new UpdateCardStateCommand(room, c1);
    flipUp.execute({ cardId: confusion.id, updates: { isFaceDown: false } });
    expect(confusion.isFaceDown).toBe(false);
    expect(oppHero1.isNegated).toBe(true);
    expect(ownHero.isNegated).toBe(false);
    expect(NegateSuppressionService.isAbilitySuppressed(room, oppHero1, { ability_id: "h1_ab" })).toBe(true);
    expect(NegateSuppressionService.isAbilitySuppressed(room, ownHero, { ability_id: "own_ab" })).toBe(false);

    // 3. New opponent Hero entering Territory is immediately negated while Confusion of Mind stays active
    moveCard(p2, state, room.cardLookup, ZONES.HAND, ZONES.TERRITORY, oppHero2.id, 1, { targetPlayerId: "p2" }, "", "", {
      isAbilityAction: true,
    });
    const liveOppHero2 = room.cardLookup.get(oppHero2.id);
    expect(liveOppHero2.isNegated).toBe(true);
    expect(NegateSuppressionService.isAbilitySuppressed(room, liveOppHero2, { ability_id: "h2_ab" })).toBe(true);

    // 4. Flip face-down manually -> negate clears immediately from all opponent Heroes
    const flipDown = new UpdateCardStateCommand(room, c1);
    flipDown.execute({ cardId: confusion.id, updates: { isFaceDown: true } });
    expect(oppHero1.isNegated).toBe(false);
    expect(liveOppHero2.isNegated).toBe(false);
    expect(NegateSuppressionService.isAbilitySuppressed(room, oppHero1, { ability_id: "h1_ab" })).toBe(false);

    // 5. Re-activate, then deactivate via DeactivateHandler -> clears negate; Undo of Deactivate restores negate
    new UpdateCardStateCommand(room, c1).execute({ cardId: confusion.id, updates: { isFaceDown: false } });
    expect(oppHero1.isNegated).toBe(true);
    expect(liveOppHero2.isNegated).toBe(true);

    const deactRes = DeactivateHandler.execute({
      room,
      player: p2,
      effect: {
        action: AST_ACTIONS.DEACTIVATE,
        target: {
          selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
          zone_owner: "opponent",
          scope: ["artifact_pile"],
          target_type: "artifact",
        },
      },
      options: { targetCardIds: [confusion.id] },
    });
    expect(deactRes.success).toBe(true);
    expect(confusion.isFaceDown).toBe(true);
    expect(oppHero1.isNegated).toBe(false);
    expect(liveOppHero2.isNegated).toBe(false);

    EffectMutationReverser.revertSnapshot(room, deactRes.snapshot, p2, { isUndo: true });
    expect(confusion.isFaceDown).toBe(false);
    expect(oppHero1.isNegated).toBe(true);
    expect(liveOppHero2.isNegated).toBe(true);

    // 6. Removing Artifact from play (discard) immediately clears negate
    moveCard(p1, state, room.cardLookup, ZONES.ARTIFACT, ZONES.DISCARD, confusion.id, 1, { targetPlayerId: "p1" }, "", "", {
      isAbilityAction: true,
    });
    expect(oppHero1.isNegated).toBe(false);
    expect(liveOppHero2.isNegated).toBe(false);
  });

  test("Active Artifact with immediate ability triggers in own Upkeep Phase (auto + manual), respects turn limit & Undo, and stays silent on opponent turn (Joshua's Covenant 785672833)", () => {
    const { PhaseTransitionService } = require("../src/services/PhaseTransitionService");
    const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
    const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
    const { AST_MESSAGES } = require("../../shared/astConstants");

    const { room, state, p1, p2, c1, addCard } = createLiveRoom({ phase: PHASES.DRAW, activePlayer: "p1" });
    room.phaseService = {
      advancePhase: (st) => {
        st.currentPhase = PHASES.UPKEEP;
        return { movedCards: [], logEntry: "Phase advanced to Upkeep." };
      },
    };
    room.undoManager = { clear: jest.fn() };

    const covenant = addCard(p1, ZONES.ARTIFACT, {
      id: "art_josh_cov",
      templateId: "785672833",
      Name: "Joshua's Covenant",
      Type: CARD_TYPES.COVENANT,
      inGameType: CARD_TYPES.COVENANT,
      Alignment: ALIGNMENTS.NEUTRAL,
      inGameAlignment: ALIGNMENTS.NEUTRAL,
      isFaceDown: false,
      isFaceUp: true,
    });
    const handCard = addCard(p1, ZONES.HAND, {
      id: "p1_hand_swap",
      Name: "Filler Hand Card",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
    });
    const joshuaDeck = addCard(p1, ZONES.DECK, {
      id: "p1_deck_joshua",
      templateId: "-546615752",
      Name: "Joshua, the Commander",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
      Reference: "Joshua 1:1",
    });
    addCard(p1, ZONES.DECK, {
      id: "p1_deck_other",
      Name: "Other Deck Card",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
    });

    // 1. Entering own Upkeep Phase automatically enqueues Joshua's Covenant immediate optional ability
    PhaseTransitionService.completePhaseAdvance(room, state, p1);
    expect(state.currentPhase).toBe(PHASES.UPKEEP);
    expect(state.effectChronicle.items).toHaveLength(1);
    expect(state.effectChronicle.items[0].cardId).toBe(covenant.id);
    expect(state.effectChronicle.items[0].abilityId).toBe("joshuas_covenant_exchange");
    expect(c1.send).toHaveBeenCalledWith(
      AST_MESSAGES.REQUEST_OPTIONAL_ABILITY,
      expect.objectContaining({ abilityId: "joshuas_covenant_exchange" })
    );

    // 2. Accept -> select hand card -> select Joshua from deck -> atomic exchange completes
    const itemId = state.effectChronicle.items[0].id;
    const acceptCmd = new RespondOptionalAbilityCommand(room, c1);
    acceptCmd.execute({ itemId, accepted: true });

    const pickHandCmd = new SelectTargetCommand(room, c1);
    pickHandCmd.execute({ itemId, abilityId: "joshuas_covenant_exchange", selectedCardIds: [handCard.id] });

    const pickDeckCmd = new SelectTargetCommand(room, c1);
    pickDeckCmd.execute({ itemId, abilityId: "joshuas_covenant_exchange", selectedCardIds: [joshuaDeck.id] });

    expect(p1[ZONES.HAND].map((c) => c.id)).toEqual([joshuaDeck.id]);
    expect(p1[ZONES.DECK].some((c) => c.id === handCard.id)).toBe(true);
    expect(state.effectChronicle.items).toHaveLength(0);

    // Once-per-turn upkeep cap prevents a second activation in the same Upkeep Phase
    expect(ManualAbilityService.getEligibleEntries(room, p1, covenant)).toHaveLength(0);

    // 3. Undo reverses the exchange, restores exact deck order, and refunds the upkeep usage
    pickDeckCmd.undo();
    expect(p1[ZONES.HAND].map((c) => c.id)).toEqual([handCard.id]);
    expect(p1[ZONES.DECK].map((c) => c.id)).toEqual([joshuaDeck.id, "p1_deck_other"]);
    pickHandCmd.undo();
    acceptCmd.undo();
    // Decline initial auto prompt to clear chronicle, then test manual activation in Upkeep
    new RespondOptionalAbilityCommand(room, c1).execute({ itemId, accepted: false });
    expect(state.effectChronicle.items).toHaveLength(0);

    // 4. Manual activation during own Upkeep Phase is allowed (and blocked in Prep / Opponent Upkeep / face-down)
    expect(ManualAbilityService.getEligibleEntries(room, p1, covenant).map((e) => e.abilityId)).toEqual([
      "joshuas_covenant_exchange",
    ]);
    const manualCmd = new ActivateAbilityCommand(room, c1);
    manualCmd.execute({ cardId: covenant.id, abilityId: "joshuas_covenant_exchange" });
    expect(state.effectChronicle.items.length).toBeGreaterThan(0);
    manualCmd.undo();
    expect(state.effectChronicle.items).toHaveLength(0);

    // Blocked on opponent's Upkeep Phase, in Prep Phase, or when face-down
    state.activePlayer = p2.sessionId;
    expect(ManualAbilityService.getEligibleEntries(room, p1, covenant)).toHaveLength(0);
    state.activePlayer = p1.sessionId;
    state.currentPhase = PHASES.PREP;
    expect(ManualAbilityService.getEligibleEntries(room, p1, covenant)).toHaveLength(0);
    state.currentPhase = PHASES.UPKEEP;
    covenant.isFaceDown = true;
    covenant.isFaceUp = false;
    expect(ManualAbilityService.getEligibleEntries(room, p1, covenant)).toHaveLength(0);
  });
});

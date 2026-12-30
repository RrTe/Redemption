// server/tests/drawPhaseSequence.test.js
const { DrawPhaseStepService } = require("../src/services/DrawPhaseStepService");
const { SubmitDrawSequenceCommand } = require("../src/commands/SubmitDrawSequenceCommand");
const { ResolveChronicleCommand } = require("../src/commands/ResolveChronicleCommand");
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { CardAction } = require("../../shared/actionSchema");
const { ActionType } = require("../../shared/actions");
const { DRAW_STEPS } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");
const { CHRONICLE_ACTIONS } = require("../../shared/effectChronicleConstants");

describe("Draw Phase Sequence & Priority State Machine", () => {
  let room;
  let state;
  let player1;
  let player2;
  let client1;
  let client2;

  beforeEach(() => {
    state = new RoomState();

    player1 = new PlayerState();
    player1.sessionId = "p1";
    player1.name = "Player 1";

    player2 = new PlayerState();
    player2.sessionId = "p2";
    player2.name = "Player 2";

    state.players.set("p1", player1);
    state.players.set("p2", player2);
    state.activePlayer = "p1";

    client1 = { sessionId: "p1" };
    client2 = { sessionId: "p2" };

    room = {
      state,
      clients: [client1, client2],
      cardLookup: new Map(),
      chatHistory: [],
      broadcastGameLog: jest.fn(),
      broadcast: jest.fn(),
    };
  });

  function createStarCard(id, controllerId) {
    const card = new Card();
    card.id = id;
    card.Name = `Star Card ${id}`;
    card.Class = "Warrior, Star";
    card.controllerId = controllerId;
    card.zone = ZONES.HAND;

    const action = new CardAction();
    action.id = `action_${id}`;
    action.type = ActionType.ACTIVATE_STAR_ABILITY;
    action.description = "Activate Star Ability";
    card.availableActions.push(action);

    room.cardLookup.set(id, card);
    return card;
  }

  function createLostSoul(id, controllerId) {
    const card = new Card();
    card.id = id;
    card.Name = `Lost Soul ${id}`;
    card.Class = "Lost Soul";
    card.controllerId = controllerId;
    card.zone = ZONES.LAND_OF_BONDAGE;

    const action = new CardAction();
    action.id = `action_${id}`;
    action.type = ActionType.ACTIVATE_ABILITY;
    action.description = "Activate Ability";
    card.availableActions.push(action);

    room.cardLookup.set(id, card);
    return card;
  }

  describe("Initial Game Setup (4-step sequence)", () => {
    test("runs through all 4 steps when both players have eligible cards", () => {
      player1.hand.push(createStarCard("s1", "p1"));
      player2.hand.push(createStarCard("s2", "p2"));
      player1[ZONES.LAND_OF_BONDAGE].push(createLostSoul("ls1", "p1"));
      player2[ZONES.LAND_OF_BONDAGE].push(createLostSoul("ls2", "p2"));

      DrawPhaseStepService.startInitialSequence(room);

      // Step 1: Active Stars
      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_STARS);
      expect(state.priorityPlayerId).toBe("p1");

      // P1 submits star order into Effect Chronicle
      const cmd1 = new SubmitDrawSequenceCommand(room, client1);
      cmd1.execute({ step: DRAW_STEPS.ACTIVE_STARS, orderedCardIds: ["s1"] });
      expect(state.effectChronicle.items.length).toBe(1);

      // P1 executes chronicle item
      const resolveCmd1 = new ResolveChronicleCommand(room, client1);
      resolveCmd1.execute({ action: CHRONICLE_ACTIONS.EXECUTE });

      expect(room.broadcastGameLog).toHaveBeenCalledWith(
        expect.stringContaining("executes {{s1|Star Card s1}}")
      );

      // Step 2: Opponent Stars
      expect(state.drawStep).toBe(DRAW_STEPS.OPPONENT_STARS);
      expect(state.priorityPlayerId).toBe("p2");

      // P2 passes on stars
      const cmd2 = new SubmitDrawSequenceCommand(room, client2);
      cmd2.execute({ step: DRAW_STEPS.OPPONENT_STARS, orderedCardIds: [] });
      expect(room.broadcastGameLog).toHaveBeenCalledWith(
        expect.stringContaining("passes on Star cards")
      );

      // Step 3: Active Souls
      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_SOULS);
      expect(state.priorityPlayerId).toBe("p1");

      // P1 submits souls
      cmd1.execute({ step: DRAW_STEPS.ACTIVE_SOULS, orderedCardIds: ["ls1"] });
      expect(state.effectChronicle.items.length).toBe(1);
      resolveCmd1.execute({ action: CHRONICLE_ACTIONS.EXECUTE });

      expect(room.broadcastGameLog).toHaveBeenCalledWith(
        expect.stringContaining("executes {{ls1|Lost Soul ls1}}")
      );

      // Step 4: Opponent Souls
      expect(state.drawStep).toBe(DRAW_STEPS.OPPONENT_SOULS);
      expect(state.priorityPlayerId).toBe("p2");

      // P2 submits souls
      cmd2.execute({ step: DRAW_STEPS.OPPONENT_SOULS, orderedCardIds: ["ls2"] });
      expect(state.effectChronicle.items.length).toBe(1);
      const resolveCmd2 = new ResolveChronicleCommand(room, client2);
      resolveCmd2.execute({ action: CHRONICLE_ACTIONS.EXECUTE });

      // Step 5: Completed (state resets to none, game remains in DRAW phase)
      expect(state.drawStep).toBe(DRAW_STEPS.NONE);
      expect(state.priorityPlayerId).toBe("");
    });

    test("auto-skips steps where player has 0 eligible cards", () => {
      // Only player 2 has a star card; no lost souls exist
      player2.hand.push(createStarCard("s2", "p2"));

      DrawPhaseStepService.startInitialSequence(room);

      // Step 1 (P1 Stars) auto-skips, jumps straight to Step 2 (P2 Stars)
      expect(state.drawStep).toBe(DRAW_STEPS.OPPONENT_STARS);
      expect(state.priorityPlayerId).toBe("p2");

      // P2 submits
      const cmd2 = new SubmitDrawSequenceCommand(room, client2);
      cmd2.execute({ step: DRAW_STEPS.OPPONENT_STARS, orderedCardIds: ["s2"] });
      const resolveCmd2 = new ResolveChronicleCommand(room, client2);
      resolveCmd2.execute({ action: CHRONICLE_ACTIONS.EXECUTE });

      // Steps 3 & 4 have 0 souls, so they auto-skip to completion!
      expect(state.drawStep).toBe(DRAW_STEPS.NONE);
      expect(state.priorityPlayerId).toBe("");
    });
  });

  describe("Turn Draw Sequence (2-step sequence)", () => {
    test("runs active stars then active souls and finishes", () => {
      player1.hand.push(createStarCard("s1", "p1"));
      player1[ZONES.LAND_OF_BONDAGE].push(createLostSoul("ls1", "p1"));

      DrawPhaseStepService.startTurnDrawSequence(room);

      // Step 1: Active Stars
      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_STARS);
      expect(state.priorityPlayerId).toBe("p1");

      const cmd = new SubmitDrawSequenceCommand(room, client1);
      cmd.execute({ step: DRAW_STEPS.ACTIVE_STARS, orderedCardIds: ["s1"] });
      const resolveCmd = new ResolveChronicleCommand(room, client1);
      resolveCmd.execute({ action: CHRONICLE_ACTIONS.EXECUTE });

      // Step 2: Active Souls
      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_SOULS);
      expect(state.priorityPlayerId).toBe("p1");

      cmd.execute({ step: DRAW_STEPS.ACTIVE_SOULS, orderedCardIds: ["ls1"] });
      resolveCmd.execute({ action: CHRONICLE_ACTIONS.EXECUTE });

      // Done
      expect(state.drawStep).toBe(DRAW_STEPS.NONE);
      expect(state.priorityPlayerId).toBe("");
    });


    test("auto-skips old Lost Souls without active actions", () => {
      const oldSoul = new Card();
      oldSoul.id = "ls_old";
      oldSoul.Type = "Lost Soul";
      oldSoul.controllerId = "p1";
      oldSoul.zone = ZONES.LAND_OF_BONDAGE;
      player1[ZONES.LAND_OF_BONDAGE].push(oldSoul);

      DrawPhaseStepService.startTurnDrawSequence(room);
      expect(state.drawStep).toBe(DRAW_STEPS.NONE);
    });

    test("only targets newly drawn soul and clears action on pass", () => {
      const oldSoul = new Card();
      oldSoul.id = "ls_old";
      oldSoul.Type = "Lost Soul";
      oldSoul.controllerId = "p1";
      oldSoul.zone = ZONES.LAND_OF_BONDAGE;
      player1[ZONES.LAND_OF_BONDAGE].push(oldSoul);

      const newSoul = createLostSoul("ls_new", "p1");
      player1[ZONES.LAND_OF_BONDAGE].push(newSoul);

      const eligible = DrawPhaseStepService.getEligibleCards(room, DRAW_STEPS.ACTIVE_SOULS, player1);
      expect(eligible.map(c => c.id)).toEqual(["ls_new"]);

      DrawPhaseStepService.startTurnDrawSequence(room);
      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_SOULS);

      const cmd = new SubmitDrawSequenceCommand(room, client1);
      cmd.execute({ step: DRAW_STEPS.ACTIVE_SOULS, orderedCardIds: [] });
      expect(newSoul.availableActions.length).toBe(0);
      expect(state.drawStep).toBe(DRAW_STEPS.NONE);
    });
  });

  describe("Security & Validation", () => {
    test("rejects command when client does not hold priority", () => {
      player1.hand.push(createStarCard("s1", "p1"));
      DrawPhaseStepService.startTurnDrawSequence(room);

      expect(state.priorityPlayerId).toBe("p1");

      // Client 2 tries to act when Priority is P1
      const cmd2 = new SubmitDrawSequenceCommand(room, client2);
      cmd2.execute({ step: DRAW_STEPS.ACTIVE_STARS, orderedCardIds: ["s1"] });

      // State did not change
      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_STARS);
      expect(state.priorityPlayerId).toBe("p1");
    });

    test("rejects NextPhaseCommand when a draw sequence step is active", () => {
      const { NextPhaseCommand } = require("../src/commands/NextPhaseCommand");
      player1.hand.push(createStarCard("s1", "p1"));
      DrawPhaseStepService.startTurnDrawSequence(room);

      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_STARS);

      const nextPhaseCmd = new NextPhaseCommand(room, client1);
      nextPhaseCmd.execute();

      // State did not change: drawStep is still ACTIVE_STARS, phase did not advance
      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_STARS);
    });
  });

  describe("Star-Cards Reveal & StateView Synchronization", () => {
    test("reveals confirmed Star-cards face-up and registers them in all clients' StateViews", () => {
      const starCard = createStarCard("s_reveal", "p1");
      starCard.isFaceDown = true;
      starCard.isFaceUp = false;
      player1.hand.push(starCard);

      const mockViewP1 = { add: jest.fn() };
      const mockViewP2 = { add: jest.fn() };
      state._clientViews = new Map([
        ["p1", mockViewP1],
        ["p2", mockViewP2],
      ]);

      DrawPhaseStepService.startTurnDrawSequence(room);
      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_STARS);

      const cmd = new SubmitDrawSequenceCommand(room, client1);
      cmd.execute({ step: DRAW_STEPS.ACTIVE_STARS, orderedCardIds: ["s_reveal"] });

      // 1. Verified face up
      expect(starCard.isFaceUp).toBe(true);
      expect(starCard.isFaceDown).toBe(false);

      // 2. Verified registered in both StateViews
      expect(mockViewP1.add).toHaveBeenCalledWith(starCard);
      expect(mockViewP2.add).toHaveBeenCalledWith(starCard);

      // 3. Verified enqueued item marked as declared & confirmed
      expect(state.effectChronicle.items.length).toBe(1);
      const item = state.effectChronicle.items[0];
      expect(item.isConfirmed).toBe(true);
      expect(item.isDeclared).toBe(true);
    });

    test("bypasses optional ability prompt for declared Star cards even if isOptional is true", () => {
      const starCard = createStarCard("s_opt", "p1");
      starCard.isOptional = true;
      player1.hand.push(starCard);

      const { AbilityResolver } = require("../src/ast/AbilityResolver");
      const resolver = new AbilityResolver(room);
      room.abilityResolver = resolver;

      client1.send = jest.fn();

      DrawPhaseStepService.startTurnDrawSequence(room);
      const cmd = new SubmitDrawSequenceCommand(room, client1);
      cmd.execute({ step: DRAW_STEPS.ACTIVE_STARS, orderedCardIds: ["s_opt"] });

      // Resolve item through AbilityResolver
      const item = state.effectChronicle.items[0];
      const result = resolver.resolve(item, { isDeclared: true });

      // Must not await confirmation via REQUEST_OPTIONAL_ABILITY
      expect(result.awaitingConfirmation).toBeFalsy();
      expect(client1.send).not.toHaveBeenCalledWith("REQUEST_OPTIONAL_ABILITY", expect.anything());
    });
  });

  describe("Lost Soul Single-Activation & Draw-Step Batch Tracking", () => {
    test("Lost Soul drawn via DrawHandler during Battle does not re-activate in next Draw Phase", () => {
      const { DrawHandler } = require("../src/ast/handlers/DrawHandler");
      const { PhaseTransitionService } = require("../src/services/PhaseTransitionService");
      const { PHASES } = require("../../shared/phases");

      state.currentPhase = PHASES.BATTLE;

      const lsCard = new Card();
      lsCard.id = "ls_battle_draw";
      lsCard.Name = "Lost Soul (Battle Drawn)";
      lsCard.Type = "Lost Soul";
      lsCard.SpecialAbility = "Draw 1";
      lsCard.controllerId = "p1";
      lsCard.originalOwnerId = "p1";
      lsCard.zone = ZONES.DECK;
      player1[ZONES.DECK].push(lsCard);
      room.cardLookup.set(lsCard.id, lsCard);

      const filler = new Card();
      filler.id = "hero_filler";
      filler.Name = "Hero Filler";
      filler.Type = "Hero";
      filler.controllerId = "p1";
      filler.originalOwnerId = "p1";
      filler.zone = ZONES.DECK;
      player1[ZONES.DECK].push(filler);
      room.cardLookup.set(filler.id, filler);

      const drawRes = DrawHandler.execute({
        room,
        player: player1,
        effect: { action: "draw", count: 1 },
        item: { cardId: "src_1" },
      });

      expect(drawRes.success).toBe(true);
      expect(drawRes.snapshot.divertedCardIds).toContain("ls_battle_draw");
      const diverted = room.cardLookup.get("ls_battle_draw");
      expect(diverted.zone).toBe(ZONES.LAND_OF_BONDAGE);
      expect(diverted._lostSoulActivated).toBe(true);
      expect(diverted.availableActions.length).toBe(0);

      // Next turn Draw Phase: must auto-skip ACTIVE_SOULS because Lost Soul was already activated
      state.currentPhase = PHASES.DRAW;
      DrawPhaseStepService.startTurnDrawSequence(room, { drawnLostSoulIds: [] });
      expect(state.drawStep).toBe(DRAW_STEPS.NONE);
      expect(DrawPhaseStepService.getEligibleCards(room, DRAW_STEPS.ACTIVE_SOULS, player1)).toHaveLength(0);

      // Even if a stale action existed on land_of_bondage, PhaseTransitionService clears it properly
      const staleAction = new CardAction();
      staleAction.id = "stale_ls_action";
      staleAction.type = ActionType.ACTIVATE_ABILITY;
      diverted.availableActions.push(staleAction);
      room.phaseService = { advancePhase: jest.fn(() => ({ movedCards: [], divertedCards: [] })) };
      PhaseTransitionService.completePhaseAdvance(room, state, player1);
      expect(diverted.availableActions.length).toBe(0);
    });

    test("DrawPhaseStepService only activates Lost Souls drawn in the current Draw-Step batch", () => {
      const priorSoul = createLostSoul("ls_prior", "p1");
      const batchSoul = createLostSoul("ls_batch", "p1");
      player1[ZONES.LAND_OF_BONDAGE].push(priorSoul, batchSoul);

      DrawPhaseStepService.startTurnDrawSequence(room, { drawnLostSoulIds: ["ls_batch"] });
      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_SOULS);

      const eligible = DrawPhaseStepService.getEligibleCards(room, DRAW_STEPS.ACTIVE_SOULS, player1);
      expect(eligible.map((c) => c.id)).toEqual(["ls_batch"]);
    });

    test("Mid-turn single Lost Soul draw enqueues activation immediately and resets _lostSoulActivated when returned to deck or hand", () => {
      const { DrawHandler } = require("../src/ast/handlers/DrawHandler");
      const { moveCard } = require("../src/services/cardService");
      const { PHASES } = require("../../shared/phases");
      const { AbilityResolver } = require("../src/ast/AbilityResolver");

      state.currentPhase = PHASES.BATTLE;
      room.abilityResolver = new AbilityResolver(room);

      const lsCard = new Card();
      lsCard.id = "ls_mid_single";
      lsCard.Name = "Lost Soul \"Dull\" [Test]";
      lsCard.Type = "Lost Soul";
      lsCard.SpecialAbility = "Draw 1";
      lsCard.controllerId = "p1";
      lsCard.originalOwnerId = "p1";
      lsCard.zone = ZONES.DECK;
      player1[ZONES.DECK].push(lsCard);
      room.cardLookup.set(lsCard.id, lsCard);

      const filler = new Card();
      filler.id = "hero_filler_mid";
      filler.Name = "Hero Filler";
      filler.Type = "Hero";
      filler.controllerId = "p1";
      filler.originalOwnerId = "p1";
      filler.zone = ZONES.DECK;
      player1[ZONES.DECK].push(filler);
      room.cardLookup.set(filler.id, filler);

      const drawRes = DrawHandler.execute({
        room,
        player: player1,
        effect: { action: "draw", count: 1 },
        item: { cardId: "src_mid" },
      });

      expect(drawRes.success).toBe(true);
      expect(drawRes.snapshot.activatedLostSoulIds).toContain("ls_mid_single");
      const diverted = room.cardLookup.get("ls_mid_single");
      expect(diverted._lostSoulActivated).toBe(true);
      expect(state.effectChronicle.items.some((i) => i.cardId === "ls_mid_single")).toBe(true);

      // Returning Lost Soul to deck resets _lostSoulActivated so re-drawing activates again
      moveCard(player1, state, room.cardLookup, ZONES.LAND_OF_BONDAGE, ZONES.DECK, "ls_mid_single", 1, null, "", "", { isAbilityAction: true });
      const returnedToDeck = room.cardLookup.get("ls_mid_single");
      expect(returnedToDeck.zone).toBe(ZONES.DECK);
      expect(returnedToDeck._lostSoulActivated).toBe(false);

      // Re-drawing from deck activates it again
      const filler2 = new Card();
      filler2.id = "hero_filler_mid_2";
      filler2.Name = "Hero Filler 2";
      filler2.Type = "Hero";
      filler2.controllerId = "p1";
      filler2.originalOwnerId = "p1";
      filler2.zone = ZONES.DECK;
      player1[ZONES.DECK].push(filler2);
      room.cardLookup.set(filler2.id, filler2);

      const redrawRes = DrawHandler.execute({
        room,
        player: player1,
        effect: { action: "draw", count: 1 },
        item: { cardId: "src_mid_2" },
      });
      expect(redrawRes.snapshot.activatedLostSoulIds).toContain("ls_mid_single");
      expect(room.cardLookup.get("ls_mid_single")._lostSoulActivated).toBe(true);

      // Returning Lost Soul to hand (e.g. via Undo/restore) resets _lostSoulActivated as well
      moveCard(player1, state, room.cardLookup, ZONES.LAND_OF_BONDAGE, ZONES.HAND, "ls_mid_single", 1, {}, "", "", { isUndo: true });
      const inHand = room.cardLookup.get("ls_mid_single");
      expect(inHand.zone).toBe(ZONES.HAND);
      expect(inHand._lostSoulActivated).toBe(false);
    });

    test("Mid-turn 2+ Lost Souls drawn simultaneously start player-ordered sequence without emitting AFTER_DRAW_PHASE", () => {
      const { DrawHandler } = require("../src/ast/handlers/DrawHandler");
      const { PHASES } = require("../../shared/phases");
      const { TriggeredEffectService } = require("../src/services/TriggeredEffectService");

      const emitSpy = jest.spyOn(TriggeredEffectService, "emitEvent");
      state.currentPhase = PHASES.BATTLE;

      const ls1 = new Card();
      ls1.id = "ls_multi_1";
      ls1.Name = "Lost Soul 1";
      ls1.Type = "Lost Soul";
      ls1.SpecialAbility = "Draw 1";
      ls1.controllerId = "p1";
      ls1.originalOwnerId = "p1";
      ls1.zone = ZONES.DECK;

      const ls2 = new Card();
      ls2.id = "ls_multi_2";
      ls2.Name = "Lost Soul 2";
      ls2.Type = "Lost Soul";
      ls2.SpecialAbility = "Draw 1";
      ls2.controllerId = "p1";
      ls2.originalOwnerId = "p1";
      ls2.zone = ZONES.DECK;

      const filler = new Card();
      filler.id = "hero_filler_multi";
      filler.Name = "Hero Filler";
      filler.Type = "Hero";
      filler.controllerId = "p1";
      filler.originalOwnerId = "p1";
      filler.zone = ZONES.DECK;

      player1[ZONES.DECK].push(ls1, ls2, filler);
      room.cardLookup.set(ls1.id, ls1);
      room.cardLookup.set(ls2.id, ls2);
      room.cardLookup.set(filler.id, filler);

      const drawRes = DrawHandler.execute({
        room,
        player: player1,
        effect: { action: "draw", count: 1 },
        item: { cardId: "src_multi" },
      });

      expect(drawRes.success).toBe(true);
      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_SOULS);
      expect(state.priorityPlayerId).toBe("p1");
      expect(DrawPhaseStepService.getEligibleCards(room, DRAW_STEPS.ACTIVE_SOULS, player1).map((c) => c.id)).toEqual([
        "ls_multi_1",
        "ls_multi_2",
      ]);

      // Player submits chosen order: ls_multi_2 first, then ls_multi_1
      const cmd = new SubmitDrawSequenceCommand(room, client1);
      cmd.execute({ step: DRAW_STEPS.ACTIVE_SOULS, orderedCardIds: ["ls_multi_2", "ls_multi_1"] });
      expect(state.effectChronicle.items.map((i) => i.cardId)).toEqual(["ls_multi_2", "ls_multi_1"]);

      const resolveCmd = new ResolveChronicleCommand(room, client1);
      resolveCmd.execute({ action: CHRONICLE_ACTIONS.EXECUTE });
      resolveCmd.execute({ action: CHRONICLE_ACTIONS.EXECUTE });

      expect(state.drawStep).toBe(DRAW_STEPS.NONE);
      expect(room.cardLookup.get("ls_multi_1")._lostSoulActivated).toBe(true);
      expect(room.cardLookup.get("ls_multi_2")._lostSoulActivated).toBe(true);
      expect(emitSpy).not.toHaveBeenCalledWith(room, "after_draw_phase", expect.anything());
      emitSpy.mockRestore();
    });

    test("Chained Lost Souls drawn during ACTIVE_SOULS are offered in a follow-up ordering round before Draw Phase ends", () => {
      const { DrawHandler } = require("../src/ast/handlers/DrawHandler");
      const { PHASES } = require("../../shared/phases");
      const { TriggeredEffectService } = require("../src/services/TriggeredEffectService");

      const emitSpy = jest.spyOn(TriggeredEffectService, "emitEvent");
      state.currentPhase = PHASES.DRAW;

      const initialLs = createLostSoul("ls_initial", "p1");
      player1[ZONES.LAND_OF_BONDAGE].push(initialLs);

      const chainedLs1 = new Card();
      chainedLs1.id = "ls_chained_1";
      chainedLs1.Name = "Chained Lost Soul 1";
      chainedLs1.Type = "Lost Soul";
      chainedLs1.SpecialAbility = "Draw 1";
      chainedLs1.controllerId = "p1";
      chainedLs1.originalOwnerId = "p1";
      chainedLs1.zone = ZONES.DECK;

      const chainedLs2 = new Card();
      chainedLs2.id = "ls_chained_2";
      chainedLs2.Name = "Chained Lost Soul 2";
      chainedLs2.Type = "Lost Soul";
      chainedLs2.SpecialAbility = "Draw 1";
      chainedLs2.controllerId = "p1";
      chainedLs2.originalOwnerId = "p1";
      chainedLs2.zone = ZONES.DECK;

      const filler = new Card();
      filler.id = "hero_filler_chain";
      filler.Name = "Hero Filler";
      filler.Type = "Hero";
      filler.controllerId = "p1";
      filler.originalOwnerId = "p1";
      filler.zone = ZONES.DECK;

      player1[ZONES.DECK].push(chainedLs1, chainedLs2, filler);
      room.cardLookup.set(chainedLs1.id, chainedLs1);
      room.cardLookup.set(chainedLs2.id, chainedLs2);
      room.cardLookup.set(filler.id, filler);

      DrawPhaseStepService.startTurnDrawSequence(room, { drawnLostSoulIds: ["ls_initial"] });
      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_SOULS);

      // Submit initial Lost Soul
      const cmd1 = new SubmitDrawSequenceCommand(room, client1);
      cmd1.execute({ step: DRAW_STEPS.ACTIVE_SOULS, orderedCardIds: ["ls_initial"] });

      // Simulate ls_initial drawing cards while resolving (before its Chronicle item settles)
      const drawRes = DrawHandler.execute({
        room,
        player: player1,
        effect: { action: "draw", count: 1 },
        item: { cardId: "ls_initial" },
      });
      expect(drawRes.success).toBe(true);
      expect(drawRes.snapshot.divertedCardIds).toEqual(expect.arrayContaining(["ls_chained_1", "ls_chained_2"]));

      // Chained Lost Souls must remain unactivated and wait for their own ordering round
      expect(room.cardLookup.get("ls_chained_1")._lostSoulActivated).toBe(false);
      expect(room.cardLookup.get("ls_chained_2")._lostSoulActivated).toBe(false);

      // Resolve ls_initial
      const resolveCmd = new ResolveChronicleCommand(room, client1);
      resolveCmd.execute({ action: CHRONICLE_ACTIONS.EXECUTE });

      // Must NOT complete Draw Phase yet; must offer chained Lost Souls in ACTIVE_SOULS
      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_SOULS);
      expect(state.priorityPlayerId).toBe("p1");
      expect(emitSpy).not.toHaveBeenCalledWith(room, "after_draw_phase", expect.anything());
      expect(DrawPhaseStepService.getEligibleCards(room, DRAW_STEPS.ACTIVE_SOULS, player1).map((c) => c.id)).toEqual([
        "ls_chained_1",
        "ls_chained_2",
      ]);

      // Player orders and resolves chained Lost Souls
      const cmd2 = new SubmitDrawSequenceCommand(room, client1);
      cmd2.execute({ step: DRAW_STEPS.ACTIVE_SOULS, orderedCardIds: ["ls_chained_2", "ls_chained_1"] });
      resolveCmd.execute({ action: CHRONICLE_ACTIONS.EXECUTE });
      resolveCmd.execute({ action: CHRONICLE_ACTIONS.EXECUTE });

      expect(state.drawStep).toBe(DRAW_STEPS.NONE);
      expect(room.cardLookup.get("ls_chained_1")._lostSoulActivated).toBe(true);
      expect(room.cardLookup.get("ls_chained_2")._lostSoulActivated).toBe(true);
      expect(emitSpy).toHaveBeenCalledWith(room, "after_draw_phase", { controllerFilter: "p1" });
      emitSpy.mockRestore();
    });

    test("Chained Lost Soul drawn during mid-turn Lost Soul sequence is queued for another selection round", () => {
      const { DrawHandler } = require("../src/ast/handlers/DrawHandler");
      const { PHASES } = require("../../shared/phases");
      state.currentPhase = PHASES.BATTLE;

      const ls1 = createLostSoul("ls_mt_1", "p1");
      const ls2 = createLostSoul("ls_mt_2", "p1");
      player1[ZONES.LAND_OF_BONDAGE].push(ls1, ls2);

      const lsChain = new Card();
      lsChain.id = "ls_mt_chain";
      lsChain.Name = "Chained Mid-Turn Soul";
      lsChain.Type = "Lost Soul";
      lsChain.SpecialAbility = "Draw 1";
      lsChain.controllerId = "p1";
      lsChain.originalOwnerId = "p1";
      lsChain.zone = ZONES.DECK;

      const filler = new Card();
      filler.id = "hero_mt_filler";
      filler.Name = "Filler";
      filler.Type = "Hero";
      filler.controllerId = "p1";
      filler.originalOwnerId = "p1";
      filler.zone = ZONES.DECK;

      player1[ZONES.DECK].push(lsChain, filler);
      room.cardLookup.set(lsChain.id, lsChain);
      room.cardLookup.set(filler.id, filler);

      DrawPhaseStepService.startMidTurnLostSoulSequence(room, "p1", ["ls_mt_1", "ls_mt_2"]);
      const cmd1 = new SubmitDrawSequenceCommand(room, client1);
      cmd1.execute({ step: DRAW_STEPS.ACTIVE_SOULS, orderedCardIds: ["ls_mt_1", "ls_mt_2"] });

      // While ls_mt_1 resolves, it draws lsChain
      DrawHandler.execute({
        room,
        player: player1,
        effect: { action: "draw", count: 1 },
        item: { cardId: "ls_mt_1" },
      });
      expect(room.cardLookup.get("ls_mt_chain")._lostSoulActivated).toBe(false);

      const resolveCmd = new ResolveChronicleCommand(room, client1);
      resolveCmd.execute({ action: CHRONICLE_ACTIONS.EXECUTE });
      resolveCmd.execute({ action: CHRONICLE_ACTIONS.EXECUTE });

      // Now ls_mt_chain must be presented for selection
      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_SOULS);
      expect(DrawPhaseStepService.getEligibleCards(room, DRAW_STEPS.ACTIVE_SOULS, player1).map((c) => c.id)).toEqual([
        "ls_mt_chain",
      ]);

      const cmd2 = new SubmitDrawSequenceCommand(room, client1);
      cmd2.execute({ step: DRAW_STEPS.ACTIVE_SOULS, orderedCardIds: ["ls_mt_chain"] });
      resolveCmd.execute({ action: CHRONICLE_ACTIONS.EXECUTE });

      expect(state.drawStep).toBe(DRAW_STEPS.NONE);
      expect(room.cardLookup.get("ls_mt_chain")._lostSoulActivated).toBe(true);
    });

    test("autoExecuteSupported fast-track clears CONDITIONS_UNMET items and triggers onComplete instead of leaving zombie items", () => {
      const { EffectChronicleService } = require("../src/services/EffectChronicleService");
      const star = new Card();
      star.id = "s_unmet";
      star.Name = "Unmet Star Card";
      star.Type = "Hero";
      star.IsStarCard = true;
      star.controllerId = "p1";
      star.originalOwnerId = "p1";
      star.zone = ZONES.HAND;
      player1[ZONES.HAND].push(star);
      room.cardLookup.set(star.id, star);

      room.abilityResolver = {
        resolve: jest.fn(() => ({ handled: false, reason: "CONDITIONS_UNMET" })),
      };

      const onComplete = jest.fn();
      EffectChronicleService.enqueueCards(room, [star], "p1", ActionType.ACTIVATE_STAR_ABILITY, {
        autoExecuteSupported: true,
        isDeclared: true,
        isConfirmed: true,
        accepted: true,
        onComplete,
      });

      expect(state.effectChronicle.items.length).toBe(0);
      expect(state.effectChronicle.isResolving).toBe(false);
      expect(onComplete).toHaveBeenCalledTimes(1);
    });

    test("ACTIVATE_STAR_ABILITY on shared-only card Delivered (168335151) executes strictly star_ab_1_discard without prompting non-star choice_group", () => {
      const { AbilityLookup } = require("../src/ast/AbilityLookup");
      const { AbilityResolver } = require("../src/ast/AbilityResolver");
      const { EffectChronicleService } = require("../src/services/EffectChronicleService");
      const { AST_MESSAGES } = require("../../shared/astConstants");

      const starAbilities = AbilityLookup.resolveAbilities("168335151", {
        actionType: ActionType.ACTIVATE_STAR_ABILITY,
        isStarCard: true,
      });
      expect(starAbilities.map((a) => a.ability_id)).toEqual(["star_ab_1_discard"]);

      const delivered = new Card();
      delivered.id = "delivered_star_1";
      delivered.templateId = "168335151";
      delivered.Name = "Delivered";
      delivered.Type = "GE/EE";
      delivered.Alignment = "Good/Evil";
      delivered.Class = "Territory, Star";
      delivered.IsStarCard = true;
      delivered.controllerId = "p1";
      delivered.originalOwnerId = "p1";
      delivered.zone = ZONES.HAND;
      player1[ZONES.HAND].push(delivered);
      room.cardLookup.set(delivered.id, delivered);

      const oppTop = new Card();
      oppTop.id = "opp_deck_top_1";
      oppTop.Name = "Opponent Deck Card";
      oppTop.Type = "Hero";
      oppTop.controllerId = "p2";
      oppTop.originalOwnerId = "p2";
      oppTop.zone = ZONES.DECK;
      player2[ZONES.DECK].push(oppTop);
      room.cardLookup.set(oppTop.id, oppTop);

      room.abilityResolver = new AbilityResolver(room);
      const p1Client = { sessionId: "p1", send: jest.fn() };
      const p2Client = { sessionId: "p2", send: jest.fn() };
      room.clients = [p1Client, p2Client];

      EffectChronicleService.enqueueCards(room, [delivered], "p1", ActionType.ACTIVATE_STAR_ABILITY, {
        autoExecuteSupported: true,
        isDeclared: true,
        isConfirmed: true,
        accepted: true,
      });

      const optionalPrompts = p1Client.send.mock.calls.filter(([msg]) => msg === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
      expect(optionalPrompts).toHaveLength(0);
      expect(player2[ZONES.DECK].map((c) => c.id)).toEqual([]);
      expect(player2[ZONES.DISCARD].map((c) => c.id)).toEqual(["opp_deck_top_1"]);
    });

    test("E2E Draw Phase: Delivered (168335151) via SubmitDrawSequenceCommand discards top card of opponent deck without opening deck search or triggering delivered_zone", () => {
      const { AbilityResolver } = require("../src/ast/AbilityResolver");
      const { AST_MESSAGES } = require("../../shared/astConstants");

      const delivered = new Card();
      delivered.id = "delivered_e2e_1";
      delivered.templateId = "168335151";
      delivered.Name = "Delivered";
      delivered.Type = "GE/EE";
      delivered.Alignment = "Good/Evil";
      delivered.Class = "Territory, Star";
      delivered.IsStarCard = true;
      delivered.controllerId = "p1";
      delivered.originalOwnerId = "p1";
      delivered.zone = ZONES.HAND;
      const starAct = new CardAction();
      starAct.id = "act_star_delivered_e2e";
      starAct.type = ActionType.ACTIVATE_STAR_ABILITY;
      delivered.availableActions.push(starAct);
      player1[ZONES.HAND].push(delivered);
      room.cardLookup.set(delivered.id, delivered);

      // Put an Artifact in p1's deck so delivered_zone would be viable if leaked
      const ownArt = new Card();
      ownArt.id = "p1_deck_art";
      ownArt.Name = "Samaritan Water Jar (GoC)";
      ownArt.Type = "Artifact";
      ownArt.controllerId = "p1";
      ownArt.originalOwnerId = "p1";
      ownArt.zone = ZONES.DECK;
      player1[ZONES.DECK].push(ownArt);
      room.cardLookup.set(ownArt.id, ownArt);

      // Opponent deck: top card is a normal Hero, second card stays untouched
      const oppTop = new Card();
      oppTop.id = "opp_top_e2e";
      oppTop.Name = "Opponent Top Card";
      oppTop.Type = "Hero";
      oppTop.controllerId = "p2";
      oppTop.originalOwnerId = "p2";
      oppTop.zone = ZONES.DECK;
      const oppSecond = new Card();
      oppSecond.id = "opp_second_e2e";
      oppSecond.Name = "Opponent Second Card";
      oppSecond.Type = "Hero";
      oppSecond.controllerId = "p2";
      oppSecond.originalOwnerId = "p2";
      oppSecond.zone = ZONES.DECK;
      player2[ZONES.DECK].push(oppTop, oppSecond);
      room.cardLookup.set(oppTop.id, oppTop);
      room.cardLookup.set(oppSecond.id, oppSecond);

      room.abilityResolver = new AbilityResolver(room);
      client1.send = jest.fn();
      client2.send = jest.fn();

      DrawPhaseStepService.startTurnDrawSequence(room);
      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_STARS);

      new SubmitDrawSequenceCommand(room, client1).execute({
        step: DRAW_STEPS.ACTIVE_STARS,
        orderedCardIds: [delivered.id],
      });

      const targetPrompts = client1.send.mock.calls.filter(([msg]) => msg === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      const optionalPrompts = client1.send.mock.calls.filter(([msg]) => msg === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
      expect(targetPrompts).toHaveLength(0);
      expect(optionalPrompts).toHaveLength(0);
      expect(player2[ZONES.DISCARD].map((c) => c.id)).toEqual(["opp_top_e2e"]);
      expect(player2[ZONES.DECK].map((c) => c.id)).toEqual(["opp_second_e2e"]);
      expect(state.effectChronicle.items).toHaveLength(0);
      expect(state.drawStep).toBe(DRAW_STEPS.NONE);
    });

    test("E2E Draw Phase: Teaching in Parables (GoC) (-482711692) Star ability opens My Deck vs. Opponent's Deck choice and reserves top card of chosen deck", () => {
      const { AbilityResolver } = require("../src/ast/AbilityResolver");
      const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
      const { AST_MESSAGES } = require("../../shared/astConstants");

      const parables = new Card();
      parables.id = "parables_star_1";
      parables.templateId = "-482711692";
      parables.Name = "Teaching in Parables (GoC)";
      parables.Type = "GE";
      parables.Alignment = "Good";
      parables.Class = "Territory, Star";
      parables.IsStarCard = true;
      parables.controllerId = "p1";
      parables.originalOwnerId = "p1";
      parables.zone = ZONES.HAND;
      const starAct = new CardAction();
      starAct.id = "act_star_parables";
      starAct.type = ActionType.ACTIVATE_STAR_ABILITY;
      parables.availableActions.push(starAct);
      player1[ZONES.HAND].push(parables);
      room.cardLookup.set(parables.id, parables);

      const p1Top = new Card();
      p1Top.id = "p1_deck_top";
      p1Top.Name = "P1 Top Card";
      p1Top.Type = "Hero";
      p1Top.controllerId = "p1";
      p1Top.originalOwnerId = "p1";
      p1Top.zone = ZONES.DECK;
      player1[ZONES.DECK].push(p1Top);
      room.cardLookup.set(p1Top.id, p1Top);

      const p2Top = new Card();
      p2Top.id = "p2_deck_top";
      p2Top.Name = "P2 Top Card";
      p2Top.Type = "Evil Character";
      p2Top.controllerId = "p2";
      p2Top.originalOwnerId = "p2";
      p2Top.zone = ZONES.DECK;
      const p2Second = new Card();
      p2Second.id = "p2_deck_second";
      p2Second.Name = "P2 Second Card";
      p2Second.Type = "Hero";
      p2Second.controllerId = "p2";
      p2Second.originalOwnerId = "p2";
      p2Second.zone = ZONES.DECK;
      player2[ZONES.DECK].push(p2Top, p2Second);
      room.cardLookup.set(p2Top.id, p2Top);
      room.cardLookup.set(p2Second.id, p2Second);

      room.abilityResolver = new AbilityResolver(room);
      client1.send = jest.fn();
      client2.send = jest.fn();

      DrawPhaseStepService.startTurnDrawSequence(room);
      expect(state.drawStep).toBe(DRAW_STEPS.ACTIVE_STARS);

      new SubmitDrawSequenceCommand(room, client1).execute({
        step: DRAW_STEPS.ACTIVE_STARS,
        orderedCardIds: [parables.id],
      });

      // Must NOT auto-reserve p1's deck; must open My Deck vs. Opponent's Deck prompt
      expect(player1[ZONES.RESERVE]).toHaveLength(0);
      expect(player2[ZONES.RESERVE]).toHaveLength(0);
      const targetCalls = client1.send.mock.calls.filter(([msg]) => msg === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      expect(targetCalls).toHaveLength(1);
      const promptPayload = targetCalls[0][1];
      expect(promptPayload.targetType).toBe("pile");
      expect(promptPayload.eligiblePiles.map((p) => p.id)).toEqual(["p1:deck", "p2:deck"]);
      expect(promptPayload.eligiblePiles.map((p) => p.label)).toEqual(["My Deck", "Player 2's Deck"]);

      // Player selects Opponent's Deck -> reserves top card of Player 2's Deck
      new SelectTargetCommand(room, client1).execute({
        itemId: promptPayload.itemId,
        abilityId: promptPayload.abilityId,
        selectedPileId: "p2:deck",
      });

      expect(player2[ZONES.RESERVE].map((c) => c.id)).toEqual(["p2_deck_top"]);
      expect(player2[ZONES.DECK].map((c) => c.id)).toEqual(["p2_deck_second"]);
      expect(player1[ZONES.DECK].map((c) => c.id)).toEqual(["p1_deck_top"]);
      expect(state.effectChronicle.items).toHaveLength(0);
      expect(state.drawStep).toBe(DRAW_STEPS.NONE);
    });
  });
});

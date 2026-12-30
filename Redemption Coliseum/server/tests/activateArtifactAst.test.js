// server/tests/activateArtifactAst.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { AstEffectRunner } = require("../src/ast/AstEffectRunner");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const { TargetSelectionService } = require("../src/ast/TargetSelectionService");
const { CardRepository } = require("../../shared/CardRepository");
const { cardDatabase } = require("../src/data/cardDatabase");
const { AST_ACTIONS } = require("../../shared/astConstants");
const { PHASES } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");

describe("AST Activate Artifact Handler (REG v11.1.0 lines 914-940)", () => {
  let room;
  let state;
  let p1;
  let p2;

  beforeAll(() => {
    if (!CardRepository.isInitialized) {
      CardRepository.initialize(cardDatabase);
    }
  });

  const createCard = (props) => {
    const card = new Card();
    Object.assign(card, props);
    room.cardLookup.set(card.id, card);
    const owner = state.players.get(card.controllerId || card.ownerId);
    if (card.zone === ZONES.BATTLEFIELD) {
      state.battlefield.push(card);
    } else if (owner && owner[card.zone]) {
      owner[card.zone].push(card);
    }
    return card;
  };

  beforeEach(() => {
    state = new RoomState();
    p1 = Object.assign(new PlayerState(), { sessionId: "p1", name: "Player 1" });
    p2 = Object.assign(new PlayerState(), { sessionId: "p2", name: "Player 2" });
    state.players.set("p1", p1);
    state.players.set("p2", p2);
    state.activePlayer = "p1";
    state.currentPhase = PHASES.BATTLE;
    state.round = 2;

    room = {
      state,
      clients: [
        { sessionId: "p1", send: jest.fn() },
        { sessionId: "p2", send: jest.fn() },
      ],
      cardLookup: new Map(),
      broadcast: jest.fn(),
      broadcastGameLog: jest.fn(),
      chatHistory: [],
    };
  });

  test("Forces Arise (-613531979) offers OT Idols from deck/reserve, activates selected Idol face-up, shuffles deck, and deactivates prior active Artifact", () => {
    const forcesArise = createCard({
      id: "fa_1",
      templateId: "-613531979",
      Name: "Forces Arise",
      Type: "EE",
      Alignment: "Evil",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });

    const activeOldArt = createCard({
      id: "art_old",
      Name: "Golden Altar",
      Type: "Artifact",
      Alignment: "Neutral",
      Testament: "OT",
      isFaceUp: true,
      isFaceDown: false,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.ARTIFACT,
    });

    const idolInDeck = createCard({
      id: "idol_deck",
      Name: "Idol of Peor",
      Type: "Artifact",
      Alignment: "Evil",
      Identifier: "Idol",
      Testament: "OT",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.DECK,
    });
    const fillerDeck1 = createCard({
      id: "deck_fill_1",
      Name: "Filler 1",
      Type: "Hero",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.DECK,
    });
    const idolInReserve = createCard({
      id: "idol_res",
      Name: "Golden Calf",
      Type: "Artifact",
      Alignment: "Evil",
      Identifier: "Idol",
      Testament: "OT",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.RESERVE,
    });
    createCard({
      id: "non_idol_deck",
      Name: "Ark of the Covenant",
      Type: "Artifact",
      Alignment: "Good",
      Identifier: "Tabernacle Artifact",
      Testament: "OT",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.DECK,
    });

    const ability = AbilityLookup.getCardLogic("-613531979").sides.top.abilities[0];
    expect(AstEffectRunner.isActionSupported(AST_ACTIONS.ACTIVATE_ARTIFACT)).toBe(true);

    // 1. Prompt step 1: two-step pile selection offers Deck and Reserve
    const pilePromptRes = AstEffectRunner.runAbility(ability, {
      room,
      player: p1,
      card: forcesArise,
      item: { id: "item_1", cardId: forcesArise.id, controllerId: "p1" },
    });
    expect(pilePromptRes.handled).toBe(true);
    expect(pilePromptRes.awaitingTargetSelection).toBe(true);
    expect(pilePromptRes.eligible.targetType).toBe("pile");
    expect(pilePromptRes.eligible.eligiblePiles.map((p) => p.id)).toEqual(
      expect.arrayContaining(["p1:deck", "p1:reserve"])
    );

    // 1b. Prompt step 2: after selecting deck, offers OT Idols in deck
    const cardPromptRes = AstEffectRunner.runAbility(ability, {
      room,
      player: p1,
      card: forcesArise,
      item: { id: "item_1", cardId: forcesArise.id, controllerId: "p1" },
      options: { selectedPileId: "p1:deck" },
    });
    expect(cardPromptRes.handled).toBe(true);
    expect(cardPromptRes.awaitingTargetSelection).toBe(true);
    expect(cardPromptRes.eligible.eligibleCardIds).toEqual([idolInDeck.id]);
    expect(cardPromptRes.eligible.eligibleCardIds).not.toContain("non_idol_deck");
    expect(cardPromptRes.eligible.eligibleCardIds).not.toContain(activeOldArt.id);

    // 2. Execution step: choose idolInDeck
    const preDeckOrder = Array.from(p1.deck).map((c) => c.id);
    const execRes = AstEffectRunner.runAbility(ability, {
      room,
      player: p1,
      card: forcesArise,
      item: { id: "item_1", cardId: forcesArise.id, controllerId: "p1" },
      options: { targetCardIds: [idolInDeck.id] },
    });
    expect(execRes.handled).toBe(true);
    expect(execRes.snapshots).toHaveLength(1);

    const movedIdol = room.cardLookup.get(idolInDeck.id);
    expect(movedIdol.zone).toBe(ZONES.ARTIFACT);
    expect(movedIdol.isFaceUp).toBe(true);
    expect(movedIdol.isFaceDown).toBe(false);
    expect(Array.from(p1.artifact).map((c) => c.id)).toContain(idolInDeck.id);
    expect(Array.from(p1.deck).map((c) => c.id)).not.toContain(idolInDeck.id);

    // Previous active Artifact was deactivated (REG 927-929)
    expect(activeOldArt.isFaceUp).toBe(false);
    expect(activeOldArt.isFaceDown).toBe(true);

    // 3. Chronicle Undo restores idol back to deck order and re-activates previous Artifact
    EffectMutationReverser.revertSnapshot(room, execRes.snapshots[0], p1);
    expect(Array.from(p1.deck).map((c) => c.id)).toEqual(preDeckOrder);
    expect(room.cardLookup.get(idolInDeck.id).zone).toBe(ZONES.DECK);
    expect(activeOldArt.isFaceUp).toBe(true);
    expect(activeOldArt.isFaceDown).toBe(false);
    expect(fillerDeck1.zone).toBe(ZONES.DECK);
  });

  test("Activates inactive Artifact in Artifact Pile, excludes already-active Artifacts, and handles 0 eligible targets gracefully", () => {
    const inactiveArt = createCard({
      id: "art_inactive",
      Name: "Brass Serpent",
      Type: "Artifact",
      Alignment: "Good",
      Testament: "OT",
      isFaceUp: false,
      isFaceDown: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.ARTIFACT,
    });
    const activeArt = createCard({
      id: "art_active",
      Name: "Golden Censer",
      Type: "Artifact",
      Alignment: "Good",
      Testament: "OT",
      isFaceUp: true,
      isFaceDown: false,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.ARTIFACT,
    });

    const eligible = TargetSelectionService.resolveEligibleTargets(
      room,
      p1,
      { selection_mode: "manual_controller", zone_owner: "controller", target_type: "artifact", count: { fixed_value: 1 } },
      { room, actionType: AST_ACTIONS.ACTIVATE_ARTIFACT }
    );
    expect(eligible.eligibleCardIds).toEqual([inactiveArt.id]);
    expect(eligible.eligibleCardIds).not.toContain(activeArt.id);

    const execRes = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.ACTIVATE_ARTIFACT,
        target: { selection_mode: "manual_controller", zone_owner: "controller", target_type: "artifact", count: { fixed_value: 1 } },
      },
      {
        room,
        player: p1,
        item: { id: "item_2", cardId: "src_any", controllerId: "p1" },
        options: { targetCardIds: [inactiveArt.id] },
      }
    );
    expect(execRes.handled).toBe(true);
    expect(inactiveArt.zone).toBe(ZONES.ARTIFACT);
    expect(inactiveArt.isFaceUp).toBe(true);
    expect(inactiveArt.isFaceDown).toBe(false);
    expect(activeArt.isFaceUp).toBe(false);
    expect(activeArt.isFaceDown).toBe(true);

    // 0 eligible targets graceful no-op
    const noTargetRes = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.ACTIVATE_ARTIFACT,
        target: {
          selection_mode: "manual_controller",
          zone_owner: "controller",
          scope: ["deck"],
          target_type: "artifact",
          identifiers: ["Idol"],
          count: { fixed_value: 1 },
        },
      },
      {
        room,
        player: p1,
        item: { id: "item_3", cardId: "src_any", controllerId: "p1" },
      }
    );
    expect(noTargetRes.handled).toBe(true);
    expect(noTargetRes.snapshot.movedCards).toEqual([]);
  });

  test("Antiochus' Army (-343063810) pattern (scope: ['deck'], without destination) activates Idol via the same ActivateArtifactHandler", () => {
    const antiochus = createCard({
      id: "ant_1",
      templateId: "-343063810",
      Name: "Antiochus' Army",
      Type: "Evil Character",
      Alignment: "Evil",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const idolInDeck = createCard({
      id: "idol_ant",
      Name: "Idol of Peor",
      Type: "Artifact",
      Alignment: "Evil",
      Identifier: "Idol",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.DECK,
    });

    const ability = AbilityLookup.getCardLogic("-343063810").sides.top.abilities[0];
    const promptRes = AstEffectRunner.runAbility(ability, {
      room,
      player: p1,
      card: antiochus,
      item: { id: "item_ant", cardId: antiochus.id, controllerId: "p1" },
    });
    expect(promptRes.handled).toBe(true);
    expect(promptRes.awaitingTargetSelection).toBe(true);
    expect(promptRes.eligible.eligibleCardIds).toEqual([idolInDeck.id]);

    const execRes = AstEffectRunner.runAbility(ability, {
      room,
      player: p1,
      card: antiochus,
      item: { id: "item_ant", cardId: antiochus.id, controllerId: "p1" },
      options: { targetCardIds: [idolInDeck.id] },
    });
    expect(execRes.handled).toBe(true);
    const activated = room.cardLookup.get(idolInDeck.id);
    expect(activated.zone).toBe(ZONES.ARTIFACT);
    expect(activated.isFaceUp).toBe(true);
    expect(activated.isFaceDown).toBe(false);
  });

  test("Activating an Artifact with an immediate ability (Abomination of Desolation [T2C] 1680405084) enqueues its immediate ability unless negated", () => {
    const { ChronicleItem } = require("../src/state/EffectChronicleState");
    const { NegateSuppressionService } = require("../src/services/NegateSuppressionService");

    const antiochus = createCard({
      id: "ant_2",
      templateId: "1022474380",
      Name: "Antiochus' Army [T2C AB]",
      Type: "Evil Character",
      Alignment: "Evil",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const abomination = createCard({
      id: "abom_1",
      templateId: "1680405084",
      Name: "Abomination of Desolation [T2C]",
      Type: "Artifact",
      Alignment: "Evil",
      Identifier: "Idol",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.DECK,
    });

    // Simulate active Chronicle resolution (e.g., Antiochus' Army resolving its activate effect)
    state.effectChronicle.items.push(
      new ChronicleItem({
        id: "chr_ant",
        cardId: antiochus.id,
        templateId: antiochus.templateId,
        controllerId: "p1",
        title: antiochus.Name,
      })
    );
    state.effectChronicle.isResolving = true;
    state.effectChronicle.priorityPlayerId = "p1";

    const ability = AbilityLookup.getCardLogic("1022474380").sides.top.abilities[0];
    const execRes = AstEffectRunner.runAbility(ability, {
      room,
      player: p1,
      card: antiochus,
      item: { id: "chr_ant", cardId: antiochus.id, controllerId: "p1" },
      options: { targetCardIds: [abomination.id] },
    });

    expect(execRes.handled).toBe(true);
    const activatedAbom = room.cardLookup.get(abomination.id);
    expect(activatedAbom.zone).toBe(ZONES.ARTIFACT);
    expect(activatedAbom.isFaceUp).toBe(true);
    expect(activatedAbom.isFaceDown).toBe(false);

    const enqueuedAbom = Array.from(state.effectChronicle.items).filter((i) => i.cardId === abomination.id);
    expect(enqueuedAbom.map((i) => i.abilityId)).toContain("abomination_reserve_to_discard_hero");

    // Verify negated Artifact does NOT enqueue its immediate ability
    state.effectChronicle.items.splice(1);
    const abomNegated = createCard({
      id: "abom_neg",
      templateId: "1680405084",
      Name: "Abomination of Desolation [T2C]",
      Type: "Artifact",
      Alignment: "Evil",
      Identifier: "Idol",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.DECK,
    });

    const store = NegateSuppressionService.ensureStore(room);
    store.entries.push({
      id: "sup_abom",
      active: true,
      pausedByInterrupt: false,
      explicitTargetCardIds: [abomNegated.id],
      duration: "this_turn",
    });

    const execNegatedRes = AstEffectRunner.runAbility(ability, {
      room,
      player: p1,
      card: antiochus,
      item: { id: "chr_ant", cardId: antiochus.id, controllerId: "p1" },
      options: { targetCardIds: [abomNegated.id] },
    });

    expect(execNegatedRes.handled).toBe(true);
    const movedNegated = room.cardLookup.get(abomNegated.id);
    expect(movedNegated.zone).toBe(ZONES.ARTIFACT);
    const enqueuedWhenNegated = Array.from(state.effectChronicle.items).filter((i) => i.cardId === abomNegated.id);
    expect(enqueuedWhenNegated).toHaveLength(0);
  });

  test("ManualAbilityService and ActivateAbilityCommand expose and execute manually_triggered abilities on open Artifacts with Undo", () => {
    const { ManualAbilityService } = require("../src/services/ManualAbilityService");
    const { ActivateAbilityCommand } = require("../src/commands/ActivateAbilityCommand");
    const denarius = createCard({
      id: "art_denarius",
      templateId: "-1907416027",
      Name: "Denarius (I/J+)",
      Type: "Artifact",
      Alignment: "Evil",
      isFaceUp: true,
      isFaceDown: false,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.ARTIFACT,
    });
    const ecInDeck = createCard({
      id: "ec_deck",
      Name: "Roman Soldier",
      Type: "Evil Character",
      Alignment: "Evil",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.DECK,
    });
    p1.deck.push(ecInDeck);

    // Eligible when open in Artifact pile and no Chronicle resolution active
    const options = ManualAbilityService.getClientDescriptors(room, p1, denarius);
    expect(options.length).toBeGreaterThan(0);
    expect(options.some((o) => o.choiceGroup === "choice_1")).toBe(true);

    // Blocked in Arena mode
    state.isArenaMode = true;
    expect(ManualAbilityService.getClientDescriptors(room, p1, denarius)).toHaveLength(0);
    state.isArenaMode = false;

    // Blocked while Chronicle is busy
    state.effectChronicle.isResolving = true;
    expect(ManualAbilityService.getClientDescriptors(room, p1, denarius)).toHaveLength(0);
    state.effectChronicle.isResolving = false;

    // Face-down artifact has no manual options
    denarius.isFaceDown = true;
    denarius.isFaceUp = false;
    expect(ManualAbilityService.getClientDescriptors(room, p1, denarius)).toHaveLength(0);
    denarius.isFaceDown = false;
    denarius.isFaceUp = true;

    // Execute via ActivateAbilityCommand and verify Undo cleans up cleanly
    const { AbilityResolver } = require("../src/ast/AbilityResolver");
    room.abilityResolver = new AbilityResolver(room);
    const mockClient = { sessionId: "p1", send: jest.fn() };
    room.clients = [mockClient, { sessionId: "p2", send: jest.fn() }];
    const cmd = new ActivateAbilityCommand(room, mockClient);
    cmd.execute({ cardId: denarius.id, choiceGroup: "choice_1" });
    expect(cmd.canUndo).toBe(true);
    expect(state.effectChronicle.items.length).toBeGreaterThan(0);

    cmd.undo();
    expect(state.effectChronicle.items.length).toBe(0);
  });

  test("Standard mode plays Artifacts face-down in Prep/Discard and restricts manual toggle to own Prep/Discard phase", () => {
    const { UpdateCardStateCommand } = require("../src/commands/UpdateCardStateCommand");
    const { moveCard } = require("../src/services/cardService");

    state.isArenaMode = false;
    state.isSandboxMode = false;
    state.activePlayer = "p1";

    const mockClient = { sessionId: "p1", send: jest.fn() };
    room.clients = [mockClient, { sessionId: "p2", send: jest.fn() }];
    room.broadcastGameLog = jest.fn();

    const prepArt = createCard({
      id: "art_prep",
      Name: "Prep Artifact",
      Type: "Artifact",
      Alignment: "Good",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.HAND,
      isFaceDown: true,
      isFaceUp: false,
    });

    // 1. Play face-down in PREP
    state.currentPhase = PHASES.PREP;
    const prepMove = moveCard(p1, state, room.cardLookup, ZONES.HAND, ZONES.ARTIFACT, prepArt.id, 1, null, "", "", { actingPlayerId: "p1" });
    expect(prepMove.error).toBeUndefined();
    const placedPrep = room.cardLookup.get(prepArt.id);
    expect(placedPrep.zone).toBe(ZONES.ARTIFACT);
    expect(placedPrep.isFaceDown).toBe(true);
    expect(placedPrep.isFaceUp).toBe(false);

    // 2. Toggle face-up in PREP & Undo
    const togglePrep = new UpdateCardStateCommand(room, mockClient);
    togglePrep.execute({ cardId: placedPrep.id, updates: { isFaceDown: false } });
    expect(togglePrep.canUndo).toBe(true);
    expect(placedPrep.isFaceDown).toBe(false);
    expect(placedPrep.isFaceUp).toBe(true);
    togglePrep.undo();
    expect(placedPrep.isFaceDown).toBe(true);
    expect(placedPrep.isFaceUp).toBe(false);

    // 3. Play face-down & toggle in DISCARD
    const discArt = createCard({
      id: "art_disc",
      Name: "Discard Artifact",
      Type: "Artifact",
      Alignment: "Good",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.HAND,
      isFaceDown: true,
      isFaceUp: false,
    });
    state.currentPhase = PHASES.DISCARD;
    const discMove = moveCard(p1, state, room.cardLookup, ZONES.HAND, ZONES.ARTIFACT, discArt.id, 1, null, "", "", { actingPlayerId: "p1" });
    expect(discMove.error).toBeUndefined();
    const placedDisc = room.cardLookup.get(discArt.id);
    expect(placedDisc.isFaceDown).toBe(true);
    expect(placedDisc.isFaceUp).toBe(false);

    const toggleDisc = new UpdateCardStateCommand(room, mockClient);
    toggleDisc.execute({ cardId: placedDisc.id, updates: { isFaceDown: false } });
    expect(toggleDisc.canUndo).toBe(true);
    expect(placedDisc.isFaceDown).toBe(false);
    expect(placedDisc.isFaceUp).toBe(true);

    // 4. Own Artifact face-down flip in Artifact pile works across phases with Undo
    state.currentPhase = PHASES.BATTLE;
    const battleToggle = new UpdateCardStateCommand(room, mockClient);
    battleToggle.execute({ cardId: placedDisc.id, updates: { isFaceDown: true } });
    expect(battleToggle.canUndo).toBe(true);
    expect(placedDisc.isFaceDown).toBe(true);
    expect(placedDisc.isFaceUp).toBe(false);
    battleToggle.undo();
    expect(placedDisc.isFaceDown).toBe(false);
    expect(placedDisc.isFaceUp).toBe(true);

    // 5. Reject flipping opponent's Artifact or non-flip zones (e.g. Battlefield)
    mockClient.send.mockClear();
    const oppClient = { sessionId: "p2", send: jest.fn() };
    const oppTurnCmd = new UpdateCardStateCommand(room, oppClient);
    oppTurnCmd.execute({ cardId: placedDisc.id, updates: { isFaceDown: true } });
    expect(oppTurnCmd.canUndo).toBe(false);
    expect(placedDisc.isFaceDown).toBe(false);
    expect(oppClient.send).toHaveBeenCalledWith(
      "gameToast",
      expect.objectContaining({
        message: "You can only flip your own cards in hand, territory, or artifact pile!",
      }),
    );
  });

  test("ManualAbilityService and ActivateAbilityCommand allow manual activation of Once-per-game abilities in play (The Accumulator) and lock after use", () => {
    const { ManualAbilityService } = require("../src/services/ManualAbilityService");
    const { ActivateAbilityCommand } = require("../src/commands/ActivateAbilityCommand");
    const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
    const { AbilityResolver } = require("../src/ast/AbilityResolver");
    const { cardDatabase } = require("../src/data/cardDatabase");
    const { CardFactory } = require("../src/factories/CardFactory");

    room.abilityResolver = new AbilityResolver(room);

    const accumDef = cardDatabase.find((c) => String(c.id) === "-1117292569");
    expect(accumDef).toBeDefined();

    const accumulator = CardFactory.createCard(accumDef, "p1", "ec_accum", ZONES.TERRITORY, "p1");
    accumulator.isFaceUp = true;
    accumulator.isFaceDown = false;
    p1.territory.push(accumulator);
    room.cardLookup.set(accumulator.id, accumulator);

    state.activePlayer = "p1";
    state.currentPhase = PHASES.PREP;

    // 1. Synced flag & eligible manual entries available during controller's own turn
    expect(accumulator.hasManualAbility).toBe(true);
    const ownTurnEntries = ManualAbilityService.getEligibleEntries(room, p1, accumulator);
    expect(ownTurnEntries.map((e) => e.abilityId)).toContain("accumulator_create_tokens");

    // 2. Not manually activatable during opponent's turn
    state.activePlayer = "p2";
    expect(ManualAbilityService.getEligibleEntries(room, p1, accumulator)).toHaveLength(0);
    state.activePlayer = "p1";

    // 3. Manually activate Once-per-game ability via ActivateAbilityCommand -> confirms optional -> spawns 7 tokens
    const mockClient = { sessionId: "p1", send: jest.fn() };
    room.clients = [mockClient, { sessionId: "p2", send: jest.fn() }];
    const activateCmd = new ActivateAbilityCommand(room, mockClient);
    activateCmd.execute({ cardId: accumulator.id, abilityId: "accumulator_create_tokens" });
    expect(activateCmd.canUndo).toBe(true);

    // Optional ability prompt was sent; accept it via RespondOptionalAbilityCommand
    const chrItem = state.effectChronicle.items[0];
    if (chrItem) {
      const respondCmd = new RespondOptionalAbilityCommand(room, mockClient);
      respondCmd.execute({ itemId: chrItem.id, accepted: true });
    }

    const spawnedTokens = p1.territory.filter((c) => c.isToken);
    expect(spawnedTokens).toHaveLength(7);
    expect(spawnedTokens[0].ImageFile).toBe("Wicked-Spirit-Token");

    // 4. Once-per-game limit is now exhausted: hasManualAbility flips to false & re-activation is rejected
    expect(accumulator.hasManualAbility).toBe(false);
    expect(ManualAbilityService.getEligibleEntries(room, p1, accumulator)).toHaveLength(0);

    mockClient.send.mockClear();
    const secondCmd = new ActivateAbilityCommand(room, mockClient);
    secondCmd.execute({ cardId: accumulator.id, abilityId: "accumulator_create_tokens" });
    expect(secondCmd.canUndo).toBe(false);
    expect(mockClient.send).toHaveBeenCalledWith(
      "gameToast",
      expect.objectContaining({
        type: "warning",
      }),
    );
  });
});

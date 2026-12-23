// server/tests/interruptFrame.test.js
const { AST_ACTIONS, AST_SELECTION_MODES, AST_SCOPES, AST_EFFECT_TYPES, AST_ACTIVATION_MODES, AST_MESSAGES } = require("../../shared/astConstants");
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");
const { AstEffectRunner } = require("../src/ast/AstEffectRunner");
const { AbilityExecutionLedger, EXECUTION_STATUS } = require("../src/services/AbilityExecutionLedger");
const { InterruptFrameService } = require("../src/services/InterruptFrameService");
const { EffectChronicleService } = require("../src/services/EffectChronicleService");
const { ChronicleRollbackService } = require("../src/services/ChronicleRollbackService");
const { moveCard } = require("../src/services/cardService");

function makeCard(overrides = {}) {
  const card = {
    id: overrides.id || `c_${Math.random().toString(36).slice(2, 7)}`,
    templateId: overrides.templateId || "",
    Name: overrides.Name || "Test Card",
    Type: overrides.Type || "Hero",
    Alignment: overrides.Alignment || "Good",
    Brigade: overrides.Brigade || "White",
    IsCharacter: overrides.IsCharacter !== undefined
      ? overrides.IsCharacter
      : /hero|evil character/i.test(String(overrides.Type || "Hero")),
    Strength: overrides.Strength ?? 5,
    Toughness: overrides.Toughness ?? 5,
    SpecialAbility: overrides.SpecialAbility || "",
    zone: overrides.zone || ZONES.TERRITORY,
    ownerId: overrides.ownerId || "p1",
    controllerId: overrides.controllerId || overrides.ownerId || "p1",
    originalOwnerId: overrides.originalOwnerId || overrides.ownerId || "p1",
    counters: new Map(),
    availableActions: [],
    isFaceDown: false,
    ...overrides,
  };
  card.clone = () => makeCard({ ...card, counters: new Map(card.counters) });
  return card;
}

function createMockRoom() {
  const createPlayer = (sessionId, name) => ({
    sessionId,
    name,
    [ZONES.HAND]: [],
    [ZONES.DECK]: [],
    [ZONES.TERRITORY]: [],
    [ZONES.DISCARD]: [],
    [ZONES.BANISH]: [],
    [ZONES.RESERVE]: [],
    [ZONES.SET_ASIDE]: [],
    [ZONES.LAND_OF_BONDAGE]: [],
    [ZONES.LAND_OF_REDEMPTION]: [],
    [ZONES.ARTIFACT]: [],
    redeemedSouls: 0,
  });

  const p1 = createPlayer("p1", "Alice");
  const p2 = createPlayer("p2", "Bob");
  const players = new Map([
    ["p1", p1],
    ["p2", p2],
  ]);

  const cardLookup = new Map();
  const sentMessages = [];
  const telegraphs = [];
  const state = {
    players,
    activePlayer: "p1",
    currentPhase: PHASES.BATTLE,
    battlefield: [],
    battle: {
      isActive: true,
      rescueAttemptOccurred: true,
      blockOccurred: true,
      specialInitiativePlayerId: "",
      rescueAlreadySucceeded: false,
    },
    effectChronicle: { items: [], history: [], isResolving: false, priorityPlayerId: "" },
    round: 2,
  };

  const room = {
    state,
    cardLookup,
    clients: [
      { sessionId: "p1", send: (msg, payload) => sentMessages.push({ to: "p1", msg, payload }) },
      { sessionId: "p2", send: (msg, payload) => sentMessages.push({ to: "p2", msg, payload }) },
    ],
    broadcast: (msg, payload) => {
      if (msg === AST_MESSAGES.ACTION_TELEGRAPH) telegraphs.push(payload);
    },
    broadcastGameLog: () => {},
  };

  const addCard = (player, zone, overrides = {}) => {
    const card = makeCard({
      zone,
      ownerId: player.sessionId,
      controllerId: player.sessionId,
      originalOwnerId: player.sessionId,
      ...overrides,
    });
    if (zone === ZONES.BATTLEFIELD) {
      state.battlefield.push(card);
    } else {
      player[zone].push(card);
    }
    cardLookup.set(card.id, card);
    return card;
  };

  return { room, p1, p2, addCard, sentMessages, telegraphs };
}

describe("InterruptFrame exact restoration, Interrupt-the-battle scope, and target logging", () => {
  test("Interrupt the battle does NOT undo own completed Band, Exchange, or Draw effects (REG L390, L1964-1968)", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const leader = addCard(p1, ZONES.BATTLEFIELD, { id: "chen", Name: "Chenaniah", Type: "Hero", Alignment: "Good", Brigade: "White" });
    const bandedHero = addCard(p1, ZONES.TERRITORY, { id: "jeiel", Name: "Jeiel", Type: "Hero", Alignment: "Good", Brigade: "White" });
    const deckHero = addCard(p1, ZONES.TERRITORY, { id: "heman", Name: "Heman", Type: "Hero", Alignment: "Good", Brigade: "White" });
    const drawnCard = addCard(p1, ZONES.DECK, { id: "draw1", Name: "Psalm", Type: "Good Enhancement", Alignment: "Good" });
    const ec = addCard(p2, ZONES.BATTLEFIELD, { id: "goliath", Name: "Goliath", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const parade = addCard(p1, ZONES.BATTLEFIELD, { id: "parade", Name: "Royal Parade", Type: "Good Enhancement", Alignment: "Good", Brigade: "White" });

    // 1. Completed instant Band: Chenaniah bands Jeiel from Territory to Battlefield
    const bandEff = {
      action: AST_ACTIONS.BAND,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.TERRITORY], target_type: "hero", zone_owner: "controller" },
    };
    const bandRun = AstEffectRunner.runAbility({ ability_id: "ab-band", effects: [bandEff] }, {
      room, player: p1, card: leader, item: { id: "i-band", cardId: leader.id }, options: { targetCardIds: [bandedHero.id] },
    });
    const bandRec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-band", cardId: leader.id, controllerId: p1.sessionId, ability: { ability_id: "ab-band", effects: [bandEff] }, snapshots: bandRun.snapshots,
    });

    // 2. Completed instant Exchange: Jeiel swaps from Battlefield with Heman in Territory
    const exchEff = {
      action: AST_ACTIONS.EXCHANGE,
      effect_type: "instant",
      destination: "in_play",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.TERRITORY], target_type: "hero", zone_owner: "controller", count: { fixed_value: 1 } },
    };
    const exchRun = AstEffectRunner.runAbility({ ability_id: "ab-exch", effects: [exchEff] }, {
      room, player: p1, card: room.cardLookup.get(bandedHero.id), item: { id: "i-exch", cardId: bandedHero.id }, options: { targetCardIds: [deckHero.id] },
    });
    const exchRec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-exch", cardId: bandedHero.id, controllerId: p1.sessionId, ability: { ability_id: "ab-exch", effects: [exchEff] }, snapshots: exchRun.snapshots,
    });

    // 3. Completed instant Draw: Heman draws 1 card
    const drawEff = {
      action: AST_ACTIONS.DRAW,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_NEXT, scope: [AST_SCOPES.DECK], zone_owner: "controller", count: { fixed_value: 1 } },
    };
    const drawRun = AstEffectRunner.runAbility({ ability_id: "ab-draw", effects: [drawEff] }, {
      room, player: p1, card: room.cardLookup.get(deckHero.id), item: { id: "i-draw", cardId: deckHero.id },
    });
    const drawRec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-draw", cardId: deckHero.id, controllerId: p1.sessionId, ability: { ability_id: "ab-draw", effects: [drawEff] }, snapshots: drawRun.snapshots,
    });

    // 4. Ongoing ACTIVE protection on Goliath (protects from Heroes, not from Interrupt Enhancements)
    const protEff = {
      action: AST_ACTIONS.PROTECT,
      effect_type: AST_EFFECT_TYPES.ONGOING,
      duration: "permanent",
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF },
      protection_filter: { actions: ["discard"] },
    };
    const protRun = AstEffectRunner.runAbility({ ability_id: "ab-prot", effects: [protEff] }, {
      room, player: p2, card: ec, item: { id: "i-prot", cardId: ec.id },
    });
    const protRec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-prot", cardId: ec.id, controllerId: p2.sessionId, ability: { ability_id: "ab-prot", effects: [protEff] }, snapshots: protRun.snapshots,
    });

    expect(room.cardLookup.get(deckHero.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(room.cardLookup.get(bandedHero.id).zone).toBe(ZONES.TERRITORY);
    expect(p1[ZONES.HAND].map((c) => c.id)).toContain(drawnCard.id);
    expect(protRec.status).toBe(EXECUTION_STATUS.ACTIVE);

    // Alice plays Royal Parade ("Interrupt the battle")
    const intEff = {
      action: AST_ACTIONS.INTERRUPT,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: [AST_SCOPES.BATTLE], target_type: "card" },
    };
    const intRun = AstEffectRunner.runSingleEffect(intEff, {
      room, player: p1, card: parade, item: { id: "i-parade", cardId: parade.id },
    });

    expect(intRun.handled).toBe(true);
    // Goliath's ACTIVE protection IS interrupted; Alice's COMPLETED instant Band/Exchange/Draw are untouched!
    expect(protRec.status).toBe(EXECUTION_STATUS.SUSPENDED);
    expect(ec.isProtected).toBe(false);
    expect(bandRec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(exchRec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(drawRec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(room.cardLookup.get(deckHero.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(room.cardLookup.get(bandedHero.id).zone).toBe(ZONES.TERRITORY);
    expect(p1[ZONES.HAND].map((c) => c.id)).toContain(drawnCard.id);
  });

  test("Interrupt-on-Interrupt and frame close restore banded Hero 1:1 with zero prompts, zero new Chronicle items, and zero telegraphs", () => {
    const { room, p1, p2, addCard, sentMessages, telegraphs } = createMockRoom();
    const leader = addCard(p1, ZONES.BATTLEFIELD, { id: "chen", Name: "Chenaniah", Type: "Hero", Alignment: "Good", Brigade: "White" });
    const ally = addCard(p1, ZONES.TERRITORY, {
      id: "heman",
      Name: "Heman",
      Type: "Hero",
      Alignment: "Good",
      Brigade: "White",
      SpecialAbility: "You may draw 1.",
    });
    const decoy = addCard(p1, ZONES.TERRITORY, { id: "asaph", Name: "Asaph", Type: "Hero", Alignment: "Good", Brigade: "White" });
    addCard(p2, ZONES.BATTLEFIELD, { id: "ec-blk", Name: "Goliath", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const eeInt = addCard(p2, ZONES.BATTLEFIELD, { id: "ee1", Name: "Disrupt Band", Type: "Evil Enhancement", Alignment: "Evil", Brigade: "Black" });
    const geCounter = addCard(p1, ZONES.BATTLEFIELD, { id: "ge1", Name: "Counter Interrupt", Type: "Good Enhancement", Alignment: "Good", Brigade: "White" });

    // Chenaniah bands Heman (manual target selection)
    const bandEff = {
      action: AST_ACTIONS.BAND,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.TERRITORY], target_type: "hero", zone_owner: "controller" },
    };
    const bandRun = AstEffectRunner.runAbility({ ability_id: "ab-band", effects: [bandEff] }, {
      room, player: p1, card: leader, item: { id: "i-band", cardId: leader.id }, options: { targetCardIds: [ally.id] },
    });
    const bandRec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-band", cardId: leader.id, controllerId: p1.sessionId, ability: { ability_id: "ab-band", effects: [bandEff] }, snapshots: bandRun.snapshots,
    });

    // Clear initial chronicle items, messages, and telegraphs from initial play
    room.state.effectChronicle.items.length = 0;
    sentMessages.length = 0;
    telegraphs.length = 0;

    // Bob interrupts Chenaniah specifically -> Heman temporarily returns to Territory
    const int1 = {
      action: AST_ACTIONS.INTERRUPT,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], zone_owner: "opponent" },
    };
    const int1Run = AstEffectRunner.runSingleEffect(int1, {
      room, player: p2, card: eeInt, item: { id: "i-int1", cardId: eeInt.id }, options: { targetCardIds: [leader.id] },
    });
    const int1Rec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-int1", cardId: eeInt.id, controllerId: p2.sessionId, ability: { ability_id: "ab-int1", effects: [int1] }, snapshots: [int1Run.snapshot],
    });
    expect(room.cardLookup.get(ally.id).zone).toBe(ZONES.TERRITORY);

    // Clear messages & telegraphs before counter-interrupt triggers reactivation
    sentMessages.length = 0;
    telegraphs.length = 0;

    // Alice counter-interrupts Bob's Interrupt -> Bob's frame aborts and Chenaniah's Band reactivates 1:1!
    const int2 = {
      action: AST_ACTIONS.INTERRUPT,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], zone_owner: "opponent" },
    };
    AstEffectRunner.runSingleEffect(int2, {
      room, player: p1, card: geCounter, item: { id: "i-int2", cardId: geCounter.id }, options: { targetCardIds: [eeInt.id] },
    });

    const restoredAlly = room.cardLookup.get(ally.id);
    expect(bandRec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(int1Rec.status).toBe(EXECUTION_STATUS.SUSPENDED);
    expect(restoredAlly.zone).toBe(ZONES.BATTLEFIELD);
    expect(restoredAlly.isBanded).toBe(true);
    expect(restoredAlly.bandedTo).toBe(leader.id);
    expect(room.cardLookup.get(decoy.id).zone).toBe(ZONES.TERRITORY);
    // Exact restore: zero target prompts, zero new Chronicle items from Heman re-entering, zero reactivation telegraphs
    expect(sentMessages.filter((m) => m.msg === AST_MESSAGES.REQUEST_TARGET_SELECTION)).toHaveLength(0);
    expect(room.state.effectChronicle.items).toHaveLength(0);
    // Only int2's own interrupt telegraph should have been emitted (never a band telegraph)
    expect(telegraphs.filter((t) => t.action === AST_ACTIONS.BAND)).toHaveLength(0);

    // Closing Alice's counter-interrupt frame re-applies Bob's Interrupt with preserved target [leader] (REG L1969)
    telegraphs.length = 0;
    InterruptFrameService.closeTopFrame(room);
    expect(room.cardLookup.get(ally.id).zone).toBe(ZONES.TERRITORY);
    expect(bandRec.status).toBe(EXECUTION_STATUS.SUSPENDED);
    expect(telegraphs).toHaveLength(0);

    // Closing Bob's reactivated frame restores Heman once more, still with zero prompts/chronicle/telegraphs
    InterruptFrameService.closeTopFrame(room);
    expect(room.cardLookup.get(ally.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(room.cardLookup.get(ally.id).isBanded).toBe(true);
    expect(sentMessages.filter((m) => m.msg === AST_MESSAGES.REQUEST_TARGET_SELECTION)).toHaveLength(0);
    expect(room.state.effectChronicle.items).toHaveLength(0);
    expect(telegraphs).toHaveLength(0);
  });

  test("Negate-on-Negate restores a banded Hero via reapplySnapshot with zero prompts, zero Chronicle items, and clean Undo", () => {
    const { room, p1, p2, addCard, sentMessages, telegraphs } = createMockRoom();
    const leader = addCard(p1, ZONES.BATTLEFIELD, { id: "chen", Name: "Chenaniah", Type: "Hero", Alignment: "Good", Brigade: "White" });
    const ally = addCard(p1, ZONES.TERRITORY, {
      id: "heman",
      Name: "Heman",
      Type: "Hero",
      Alignment: "Good",
      Brigade: "White",
      SpecialAbility: "You may draw 1.",
    });
    addCard(p2, ZONES.BATTLEFIELD, { id: "ec-blk2", Name: "Goliath", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const eeNeg = addCard(p2, ZONES.BATTLEFIELD, { id: "ee-neg", Name: "Plot", Type: "Evil Enhancement", Alignment: "Evil", Brigade: "Black" });
    const geNeg = addCard(p1, ZONES.BATTLEFIELD, { id: "ge-neg", Name: "Counter Plot", Type: "Good Enhancement", Alignment: "Good", Brigade: "White" });

    const bandEff = {
      action: AST_ACTIONS.BAND,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.TERRITORY], target_type: "hero", zone_owner: "controller" },
    };
    const bandRun = AstEffectRunner.runAbility({ ability_id: "ab-band", effects: [bandEff] }, {
      room, player: p1, card: leader, item: { id: "i-band", cardId: leader.id }, options: { targetCardIds: [ally.id] },
    });
    const bandRec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-band", cardId: leader.id, controllerId: p1.sessionId, ability: { ability_id: "ab-band", effects: [bandEff] }, snapshots: bandRun.snapshots,
    });
    room.state.effectChronicle.items.length = 0;

    // N1: Bob negates Chenaniah's Band -> Heman returns to Territory
    const n1Eff = {
      action: AST_ACTIONS.NEGATE,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], zone_owner: "opponent" },
    };
    const n1Run = AstEffectRunner.runSingleEffect(n1Eff, {
      room, player: p2, card: eeNeg, item: { id: "i-n1", cardId: eeNeg.id }, options: { targetCardIds: [leader.id] },
    });
    const n1Rec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-n1", cardId: eeNeg.id, controllerId: p2.sessionId, ability: { ability_id: "ab-n1", effects: [n1Eff] }, snapshots: [n1Run.snapshot],
    });
    expect(room.cardLookup.get(ally.id).zone).toBe(ZONES.TERRITORY);
    expect(bandRec.status).toBe(EXECUTION_STATUS.NEGATED);

    sentMessages.length = 0;
    telegraphs.length = 0;

    // N2: Alice negates N1 inside an undoable Chronicle transaction -> Heman returns to Battlefield 1:1
    const tx = ChronicleRollbackService.beginTransaction(room, { command: "NegateOnNegateUndo" });
    const n2Eff = {
      action: AST_ACTIONS.NEGATE,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], zone_owner: "opponent" },
    };
    const n2Run = AstEffectRunner.runSingleEffect(n2Eff, {
      room, player: p1, card: geNeg, item: { id: "i-n2", cardId: geNeg.id }, options: { targetCardIds: [eeNeg.id] },
    });
    ChronicleRollbackService.recordResolution(room, {
      itemData: { id: "i-n2", cardId: geNeg.id, controllerId: p1.sessionId, actionType: AST_ACTIONS.NEGATE },
      historyItemId: "i-n2",
      snapshots: [n2Run.snapshot],
      action: AST_ACTIONS.NEGATE,
      targetCardIds: [eeNeg.id],
    });
    ChronicleRollbackService.endTransaction(room, tx);

    expect(n1Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(bandRec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(room.cardLookup.get(ally.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(room.cardLookup.get(ally.id).isBanded).toBe(true);
    expect(room.cardLookup.get(ally.id).bandedTo).toBe(leader.id);
    expect(sentMessages.filter((m) => m.msg === AST_MESSAGES.REQUEST_TARGET_SELECTION)).toHaveLength(0);
    expect(room.state.effectChronicle.items).toHaveLength(0);
    expect(telegraphs.filter((t) => t.action === AST_ACTIONS.BAND)).toHaveLength(0);

    // Undo of N2 cleanly reverts the reapplied Band back to Territory
    ChronicleRollbackService.rollbackTransaction(room, tx, p1, { reprompt: false });
    expect(room.cardLookup.get(ally.id).zone).toBe(ZONES.TERRITORY);
    expect(n1Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(bandRec.status).toBe(EXECUTION_STATUS.NEGATED);
  });

  test("NegateHandler and InterruptHandler logs always name targeted card(s) even when no active ability is affected", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const targetCard = addCard(p1, ZONES.HAND, { id: "lamp-1", Name: "Lamplight", Type: "Good Enhancement", Alignment: "Good" });
    const plot = addCard(p2, ZONES.BATTLEFIELD, { id: "plot-1", Name: "High Priest's Plot (GoC)", Type: "Evil Enhancement", Alignment: "Evil" });
    const intCard = addCard(p2, ZONES.BATTLEFIELD, { id: "int-1", Name: "Interrupt Card", Type: "Evil Enhancement", Alignment: "Evil" });

    const negateEff = {
      action: AST_ACTIONS.NEGATE,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.HAND], alignment: "good", zone_owner: "opponent" },
    };
    const negRes = AstEffectRunner.runSingleEffect(negateEff, {
      room, player: p2, card: plot, item: { id: "i-neg", cardId: plot.id }, options: { targetCardIds: [targetCard.id] },
    });

    expect(negRes.handled).toBe(true);
    expect(negRes.logEntry).toContain("Lamplight");
    expect(negRes.logEntry).toMatch(/targets .*Lamplight.*no active ability to negate/i);

    const summary = EffectChronicleService.buildResultSummary(
      { logEntries: [negRes.logEntry] },
      "completed",
      { effectLabel: "Negate good card" }
    );
    expect(summary).toContain("Lamplight");

    const interruptEff = {
      action: AST_ACTIONS.INTERRUPT,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.HAND], alignment: "good", zone_owner: "opponent" },
    };
    const intRes = AstEffectRunner.runSingleEffect(interruptEff, {
      room, player: p2, card: intCard, item: { id: "i-int", cardId: intCard.id }, options: { targetCardIds: [targetCard.id] },
    });

    expect(intRes.handled).toBe(true);
    expect(intRes.logEntry).toContain("Lamplight");
    expect(intRes.logEntry).toMatch(/targets .*Lamplight.*no active ability to interrupt/i);
  });

  test("recurring triggered ability stays ACTIVE after firing and is captured by Interrupt the battle Item 1 (REG L164-166)", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const hero = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Musician Hero", Type: "Hero", Alignment: "Good", Brigade: "White" });
    const ally = addCard(p1, ZONES.TERRITORY, { id: "h2", Name: "Banded Ally", Type: "Hero", Alignment: "Good", Brigade: "White" });
    const trigChar = addCard(p1, ZONES.BATTLEFIELD, { id: "trig1", Name: "Watchman", Type: "Hero", Alignment: "Good", Brigade: "White" });
    const ec = addCard(p2, ZONES.BATTLEFIELD, { id: "ec1", Name: "Raider", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const parade = addCard(p1, ZONES.BATTLEFIELD, { id: "parade1", Name: "Royal Parade", Type: "Good Enhancement", Alignment: "Good", Brigade: "White" });

    // 1. One-shot immediate instant Band (COMPLETED -> must NOT be interrupted by own Interrupt the battle)
    const bandEff = {
      action: AST_ACTIONS.BAND,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.TERRITORY], target_type: "hero", zone_owner: "controller" },
    };
    const bandAb = { ability_id: "ab-band", activation_mode: AST_ACTIVATION_MODES.IMMEDIATE, effects: [bandEff] };
    const bandRun = AstEffectRunner.runAbility(bandAb, {
      room, player: p1, card: hero, item: { id: "i-band", cardId: hero.id }, options: { targetCardIds: [ally.id] },
    });
    const bandRec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-band", cardId: hero.id, controllerId: p1.sessionId, ability: bandAb, snapshots: bandRun.snapshots,
    });

    // 2. Recurring triggered ability ("Whenever/Each time...") firing an instant stat buff -> MUST stay ACTIVE
    const trigEff = {
      action: AST_ACTIONS.MODIFY_STATS,
      effect_type: "instant",
      strength_mod: 2,
      toughness_mod: 2,
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF },
    };
    const trigAb = {
      ability_id: "ab-whenever-buff",
      activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
      trigger_event: "on_play",
      effects: [trigEff],
    };
    const trigRun = AstEffectRunner.runAbility(trigAb, {
      room, player: p1, card: trigChar, item: { id: "i-trig", cardId: trigChar.id },
    });
    const trigRec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-trig", cardId: trigChar.id, controllerId: p1.sessionId, ability: trigAb, snapshots: trigRun.snapshots,
    });

    expect(bandRec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(trigRec.status).toBe(EXECUTION_STATUS.ACTIVE);
    expect(trigChar.counters.get("strength_mod")).toBe(2);

    // Interrupt the battle -> captures ACTIVE recurring trigger, ignores COMPLETED immediate instant Band
    const intEff = {
      action: AST_ACTIONS.INTERRUPT,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: [AST_SCOPES.BATTLE], target_type: "card" },
    };
    const intRun = AstEffectRunner.runSingleEffect(intEff, {
      room, player: p1, card: parade, item: { id: "i-parade", cardId: parade.id },
    });

    expect(intRun.handled).toBe(true);
    expect(trigRec.status).toBe(EXECUTION_STATUS.SUSPENDED);
    expect(trigChar.counters.has("strength_mod")).toBe(false);
    expect(bandRec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(room.cardLookup.get(ally.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(ec.zone).toBe(ZONES.BATTLEFIELD);

    // Closing the frame restores the recurring trigger back to ACTIVE
    InterruptFrameService.closeTopFrame(room);
    expect(trigRec.status).toBe(EXECUTION_STATUS.ACTIVE);
    expect(trigChar.counters.get("strength_mod")).toBe(2);
  });

  test("Negate-on-Negate restores as much as possible without yanking a moved card back to its old zone", () => {
    const { room, p1, p2, addCard, sentMessages, telegraphs } = createMockRoom();
    const leader = addCard(p1, ZONES.BATTLEFIELD, { id: "chen", Name: "Chenaniah", Type: "Hero", Alignment: "Good", Brigade: "White" });
    const ally = addCard(p1, ZONES.TERRITORY, { id: "heman", Name: "Heman", Type: "Hero", Alignment: "Good", Brigade: "White" });
    addCard(p2, ZONES.BATTLEFIELD, { id: "ec-blk", Name: "Goliath", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const eeNeg = addCard(p2, ZONES.BATTLEFIELD, { id: "ee-neg", Name: "Plot", Type: "Evil Enhancement", Alignment: "Evil", Brigade: "Black" });
    const geNeg = addCard(p1, ZONES.BATTLEFIELD, { id: "ge-neg", Name: "Counter Plot", Type: "Good Enhancement", Alignment: "Good", Brigade: "White" });

    // Multi-step ability E1: Step 1 bands Heman to Battlefield; Step 2 buffs Chenaniah +3/+3
    const bandEff = {
      action: AST_ACTIONS.BAND,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.TERRITORY], target_type: "hero", zone_owner: "controller" },
    };
    const buffEff = {
      action: AST_ACTIONS.MODIFY_STATS,
      effect_type: "instant",
      strength_mod: 3,
      toughness_mod: 3,
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF },
    };
    const comboAb = { ability_id: "ab-combo", effects: [bandEff, buffEff] };
    const e1Run = AstEffectRunner.runAbility(comboAb, {
      room, player: p1, card: leader, item: { id: "i-combo", cardId: leader.id }, options: { targetCardIds: [ally.id] },
    });
    const e1Rec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-combo", cardId: leader.id, controllerId: p1.sessionId, ability: comboAb, snapshots: e1Run.snapshots,
    });
    expect(room.cardLookup.get(ally.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(leader.counters.get("strength_mod")).toBe(3);

    // N1: Bob negates E1 -> Heman returns to Territory and Chenaniah loses +3/+3
    const n1Eff = {
      action: AST_ACTIONS.NEGATE,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], zone_owner: "opponent" },
    };
    const n1Run = AstEffectRunner.runSingleEffect(n1Eff, {
      room, player: p2, card: eeNeg, item: { id: "i-n1", cardId: eeNeg.id }, options: { targetCardIds: [leader.id] },
    });
    const n1Rec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-n1", cardId: eeNeg.id, controllerId: p2.sessionId, ability: { ability_id: "ab-n1", effects: [n1Eff] }, snapshots: [n1Run.snapshot],
    });
    expect(room.cardLookup.get(ally.id).zone).toBe(ZONES.TERRITORY);
    expect(leader.counters.has("strength_mod")).toBe(false);

    // In between N1 and N2, Heman is moved to Banish by another effect
    moveCard(p1, room.state, room.cardLookup, ZONES.TERRITORY, ZONES.BANISH, ally.id, 1, null, "", "", { isAbilityAction: true });
    expect(room.cardLookup.get(ally.id).zone).toBe(ZONES.BANISH);

    room.state.effectChronicle.items.length = 0;
    sentMessages.length = 0;
    telegraphs.length = 0;

    // N2: Alice negates N1 -> "restore as much as you can":
    // Heman MUST stay in Banish (not yanked back to Battlefield), while Chenaniah's +3/+3 IS restored!
    const n2Eff = {
      action: AST_ACTIONS.NEGATE,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], zone_owner: "opponent" },
    };
    const n2Run = AstEffectRunner.runSingleEffect(n2Eff, {
      room, player: p1, card: geNeg, item: { id: "i-n2", cardId: geNeg.id }, options: { targetCardIds: [eeNeg.id] },
    });

    expect(n2Run.handled).toBe(true);
    expect(n1Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(e1Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(room.cardLookup.get(ally.id).zone).toBe(ZONES.BANISH);
    expect(leader.counters.get("strength_mod")).toBe(3);
    expect(leader.counters.get("toughness_mod")).toBe(3);
    expect(sentMessages.filter((m) => m.msg === AST_MESSAGES.REQUEST_TARGET_SELECTION)).toHaveLength(0);
    expect(room.state.effectChronicle.items).toHaveLength(0);
    expect(telegraphs.filter((t) => t.action === AST_ACTIONS.BAND || t.action === AST_ACTIONS.MODIFY_STATS)).toHaveLength(0);
  });

  test("Interrupt the battle suspends Hero card_sources protection so chained Evil Enhancement discards all Heroes, and Withdraw/Negate still find valid targets", () => {
    const { TargetSelectionService } = require("../src/ast/TargetSelectionService");
    const { room, p1, p2, addCard } = createMockRoom();

    // Attacker (p1): Abram-like Hero with ongoing protection from Evil O.T. Humans + 2 other Heroes + Good Fortress in Territory
    const abramHero = addCard(p1, ZONES.BATTLEFIELD, {
      id: "abram-hero",
      Name: "Abram, the Blameless (Roots)",
      Type: "Hero",
      Alignment: "Good",
      Brigade: "Blue",
      SpecialAbility: "Negate Lost Souls. Protect this card from evil O.T. humans. Cannot be prevented.",
    });
    const otherHero1 = addCard(p1, ZONES.BATTLEFIELD, { id: "hero-2", Name: "Moses", Type: "Hero", Alignment: "Good", Brigade: "White" });
    const otherHero2 = addCard(p1, ZONES.BATTLEFIELD, { id: "hero-3", Name: "Aaron", Type: "Hero", Alignment: "Good", Brigade: "White" });
    const goodFortress = addCard(p1, ZONES.TERRITORY, {
      id: "fort-1",
      Name: "Storehouse",
      Type: "Fortress",
      Alignment: "Good",
      IsCharacter: false,
      SpecialAbility: "Protect your hand.",
    });

    // Defender (p2): Evil O.T. Human in battle + Mask-like Interrupt Enhancement + Trampled-like Discard Enhancement + Adjourn-like Negate/Withdraw Enhancement
    const evilOtHuman = addCard(p2, ZONES.BATTLEFIELD, {
      id: "ec-ot-human",
      Name: "Philistine Soldier",
      Type: "Evil Character",
      Alignment: "Evil",
      Brigade: "Black",
      Testament: "OT",
      ORDIR: ["Human", "OT Character", "Greek"],
    });
    const maskEnh = addCard(p2, ZONES.BATTLEFIELD, {
      id: "mask-enh",
      Name: "Mask of Self-glorification (Roots)",
      Type: "Evil Enhancement",
      Alignment: "Evil",
      Brigade: "Black",
    });
    const trampledEnh = addCard(p2, ZONES.BATTLEFIELD, {
      id: "trampled-enh",
      Name: "Allowed to Be Trampled",
      Type: "Evil Enhancement",
      Alignment: "Evil",
      Brigade: "Black",
    });
    const adjournEnh = addCard(p2, ZONES.BATTLEFIELD, {
      id: "adjourn-enh",
      Name: "Adjourn (Roots)",
      Type: "Evil Enhancement",
      Alignment: "Evil",
      Brigade: "Black",
    });

    // 1. Activate Abram's ongoing protection (scope: ["in_play", "set_aside"], card_sources: Evil O.T. Humans)
    const protEff = {
      action: AST_ACTIONS.PROTECT,
      effect_type: AST_EFFECT_TYPES.ONGOING,
      duration: "until_end_of_phase",
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF, zone_owner: "controller", scope: ["in_play", "set_aside"], target_type: "hero", alignment: "good" },
      protection_filter: {
        card_sources: [
          { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "both", scope: ["in_play", "set_aside"], target_type: "character", alignment: "evil", is_human: true, testament: "OT" },
        ],
      },
    };
    const protAb = { ability_id: "protect_from_evil_ot_humans", effects: [protEff] };
    const protRun = AstEffectRunner.runAbility(protAb, {
      room, player: p1, card: abramHero, item: { id: "i-abram-prot", cardId: abramHero.id },
    });
    const protRec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-abram-prot", cardId: abramHero.id, controllerId: p1.sessionId, ability: protAb, snapshots: protRun.snapshots,
    });
    expect(abramHero.isProtected).toBe(true);
    expect(protRec.status).toBe(EXECUTION_STATUS.ACTIVE);

    // 2. While protection is active (pre-interrupt), Bug B checks:
    //    - Withdraw all good Heroes still targets otherHero1 & otherHero2 (not blocked by Abram's _protection)
    //    - Negate a good card (scope in_play + set_aside) still targets goodFortress in Territory AND abramHero in Battle (ability targetable per REG L1839-1840)
    const withdrawTargetDef = { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "both", scope: ["battle"], target_type: "hero", alignment: "good" };
    const withdrawEligible = TargetSelectionService.resolveEligibleTargets(room, p2, withdrawTargetDef, {
      room, sourceCard: adjournEnh, actionType: AST_ACTIONS.WITHDRAW,
    });
    expect(withdrawEligible.eligibleCardIds).toEqual(expect.arrayContaining([otherHero1.id, otherHero2.id]));
    expect(withdrawEligible.eligibleCardIds).not.toContain(abramHero.id);

    const negateTargetDef = { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, zone_owner: "both", scope: ["in_play", "set_aside"], alignment: "good" };
    const negateEligible = TargetSelectionService.resolveEligibleTargets(room, p2, negateTargetDef, {
      room, sourceCard: adjournEnh, actionType: AST_ACTIONS.NEGATE,
    });
    expect(negateEligible.eligibleCardIds).toEqual(expect.arrayContaining([goodFortress.id, abramHero.id, otherHero1.id, otherHero2.id]));

    // 3. Mask of Self-glorification executes "Interrupt the battle" -> MUST suspend Abram's ongoing protection!
    const intEff = {
      action: AST_ACTIONS.INTERRUPT,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "both", scope: ["battle"] },
    };
    const intRun = AstEffectRunner.runSingleEffect(intEff, {
      room, player: p2, card: maskEnh, item: { id: "i-mask-int", cardId: maskEnh.id },
    });
    expect(intRun.handled).toBe(true);
    expect(protRec.status).toBe(EXECUTION_STATUS.SUSPENDED);
    expect(abramHero.isProtected).toBe(false);
    expect(abramHero.isImmune).toBe(false);

    // 4. While InterruptFrame is open, Allowed to Be Trampled discards opposing Fortress & ALL opposing Heroes (including Abram!)
    const discardFortressEff = {
      action: AST_ACTIONS.DISCARD,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, zone_owner: "opponent", scope: ["in_play", "set_aside"], target_type: "fortress", alignment: "good" },
    };
    const fortEligible = TargetSelectionService.resolveEligibleTargets(room, p2, discardFortressEff.target, {
      room, sourceCard: trampledEnh, actionType: AST_ACTIONS.DISCARD,
    });
    expect(fortEligible.eligibleCardIds).toEqual([goodFortress.id]);

    const discardHeroesEff = {
      action: AST_ACTIONS.DISCARD,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "opponent", scope: ["battle"], target_type: "hero", alignment: "good" },
    };
    const discardHeroesRun = AstEffectRunner.runSingleEffect(discardHeroesEff, {
      room,
      player: p2,
      card: trampledEnh,
      item: { id: "i-trampled-heroes", cardId: trampledEnh.id },
      options: { specialInitiativeDeclined: true },
    });
    expect(discardHeroesRun.handled).toBe(true);
    expect(abramHero.zone).toBe(ZONES.DISCARD);
    expect(otherHero1.zone).toBe(ZONES.DISCARD);
    expect(otherHero2.zone).toBe(ZONES.DISCARD);
  });
});

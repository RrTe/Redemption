// server/tests/negateAst.test.js
const { AST_ACTIONS, AST_SELECTION_MODES, AST_SCOPES } = require("../../shared/astConstants");
const { ZONES } = require("../../shared/zones");
const { AbilityActivationTracker } = require("../../shared/rules/AbilityActivationTracker");
const { AstEffectRunner } = require("../src/ast/AstEffectRunner");
const { EffectLabelFormatter } = require("../src/ast/EffectLabelFormatter");
const { AbilityExecutionLedger, EXECUTION_STATUS } = require("../src/services/AbilityExecutionLedger");
const { ChronicleRollbackService } = require("../src/services/ChronicleRollbackService");
const { moveCard } = require("../src/services/cardService");

function makeCard(overrides = {}) {
  const card = {
    id: overrides.id || `c_${Math.random().toString(36).slice(2, 7)}`,
    templateId: overrides.templateId || "",
    Name: overrides.Name || "Test Card",
    Type: overrides.Type || "Hero",
    Alignment: overrides.Alignment || "Good",
    Brigade: overrides.Brigade || "Blue",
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
  const telegraphs = [];
  const state = {
    players,
    battlefield: [],
    battle: { isActive: true, specialInitiativePlayerId: "", rescueAlreadySucceeded: false },
    effectChronicle: { items: [], history: [], isResolving: false, priorityPlayerId: "" },
    round: 2,
  };

  const room = {
    state,
    cardLookup,
    clients: [],
    broadcast: (msg, payload) => {
      if (msg === "actionTelegraph") telegraphs.push(payload);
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

  return { room, p1, p2, addCard, telegraphs };
}

describe("NegateHandler (Instant Negate & Chained Negate-on-Negate)", () => {
  test("instant negate reverses opponent discard, refunds activation, sets ledger NEGATED, and emits telegraph", () => {
    const { room, p1, p2, addCard, telegraphs } = createMockRoom();
    const hero = addCard(p1, ZONES.BATTLEFIELD, { id: "hero-1", Name: "David", Type: "Hero", Alignment: "Good" });
    const evilEnh = addCard(p2, ZONES.BATTLEFIELD, {
      id: "ee-1",
      Name: "Foul Spirit",
      Type: "Evil Enhancement",
      Alignment: "Evil",
      SpecialAbility: "Discard a Hero in battle.",
    });
    const goodEnh = addCard(p1, ZONES.BATTLEFIELD, {
      id: "ge-1",
      Name: "A New Beginning",
      Type: "Good Enhancement",
      Alignment: "Good",
    });

    const discardEffect = {
      action: AST_ACTIONS.DISCARD,
      effect_type: "instant",
      target: {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        scope: [AST_SCOPES.BATTLE],
        target_type: "hero",
        zone_owner: "opponent",
      },
    };
    const discardAb = { ability_id: "ab-discard", effects: [discardEffect] };
    const discardRun = AstEffectRunner.runAbility(discardAb, {
      room,
      player: p2,
      card: evilEnh,
      item: { id: "item-1", cardId: evilEnh.id },
      options: { targetCardIds: [hero.id], specialInitiativeDeclined: true },
    });
    expect(discardRun.handled).toBe(true);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.DISCARD);

    const execRec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "item-1",
      cardId: evilEnh.id,
      controllerId: p2.sessionId,
      ability: discardAb,
      snapshots: discardRun.snapshots,
    });
    expect(AbilityActivationTracker.getInstantActivationCount(room, p2.sessionId, evilEnh.id)).toBe(1);

    const negateEffect = {
      action: AST_ACTIONS.NEGATE,
      effect_type: "instant",
      target: {
        selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
        scope: [AST_SCOPES.BATTLE],
        target_type: "evil_enhancement",
        zone_owner: "opponent",
      },
    };
    const negateRes = AstEffectRunner.runSingleEffect(negateEffect, {
      room,
      player: p1,
      card: goodEnh,
      item: { id: "item-2", cardId: goodEnh.id },
      ability: { ability_id: "ab-negate", effects: [negateEffect] },
    });

    expect(negateRes.handled).toBe(true);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(execRec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(AbilityActivationTracker.getInstantActivationCount(room, p2.sessionId, evilEnh.id)).toBe(0);
    expect(negateRes.snapshot.negateRecord.affectedExecs).toHaveLength(1);
    expect(telegraphs.some((t) => t.action === AST_ACTIONS.NEGATE && t.targetCardIds.includes(evilEnh.id))).toBe(true);
  });

  test("handles 0 active target abilities cleanly", () => {
    const { room, p1, addCard } = createMockRoom();
    const goodEnh = addCard(p1, ZONES.BATTLEFIELD, { id: "ge-1", Name: "Calm" });
    const negateEffect = {
      action: AST_ACTIONS.NEGATE,
      effect_type: "instant",
      target: {
        selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
        scope: [AST_SCOPES.BATTLE],
        target_type: "evil_enhancement",
        zone_owner: "opponent",
      },
    };
    const res = AstEffectRunner.runSingleEffect(negateEffect, {
      room,
      player: p1,
      card: goodEnh,
      item: { id: "item-0", cardId: goodEnh.id },
    });
    expect(res.handled).toBe(true);
    expect(res.snapshot.negateRecord.affectedExecs).toEqual([]);
    expect(res.logEntry).toMatch(/finds no active abilities to negate/i);
  });

  test("manual_controller returns awaitingTargetSelection without explicit targetCardIds and executes when chosen", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const hero = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Peter" });
    const ee1 = addCard(p2, ZONES.BATTLEFIELD, { id: "ee1", Name: "Trap A", Type: "Evil Enhancement", Alignment: "Evil" });
    const ee2 = addCard(p2, ZONES.BATTLEFIELD, { id: "ee2", Name: "Trap B", Type: "Evil Enhancement", Alignment: "Evil" });
    const ge = addCard(p1, ZONES.BATTLEFIELD, { id: "ge1", Name: "Shield" });

    moveCard(p1, room.state, room.cardLookup, ZONES.BATTLEFIELD, ZONES.DISCARD, hero.id);
    const rec1 = AbilityExecutionLedger.recordExecution(room, {
      cardId: ee1.id,
      controllerId: p2.sessionId,
      snapshots: [
        {
          action: AST_ACTIONS.DISCARD,
          movedCards: [{ cardId: hero.id, fromZone: ZONES.BATTLEFIELD, toZone: ZONES.DISCARD, ownerId: p1.sessionId }],
        },
      ],
    });

    const manualNegate = {
      action: AST_ACTIONS.NEGATE,
      effect_type: "instant",
      target: {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        scope: [AST_SCOPES.BATTLE],
        target_type: "evil_enhancement",
        zone_owner: "opponent",
      },
    };

    const promptRes = AstEffectRunner.runSingleEffect(manualNegate, {
      room,
      player: p1,
      card: ge,
      item: { id: "item-p", cardId: ge.id },
    });
    expect(promptRes.awaitingTargetSelection).toBe(true);
    expect(promptRes.eligible.eligibleCardIds).toEqual(expect.arrayContaining([ee1.id, ee2.id]));

    const execRes = AstEffectRunner.runSingleEffect(manualNegate, {
      room,
      player: p1,
      card: ge,
      item: { id: "item-p", cardId: ge.id },
      options: { targetCardIds: [ee1.id] },
    });
    expect(execRes.handled).toBe(true);
    expect(rec1.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.BATTLEFIELD);
  });

  test("automatic_last targets only the most recently resolved matching ability", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const h1 = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Hero One" });
    const h2 = addCard(p1, ZONES.BATTLEFIELD, { id: "h2", Name: "Hero Two" });
    const ee1 = addCard(p2, ZONES.BATTLEFIELD, { id: "ee1", Name: "First Enh", Type: "Evil Enhancement", Alignment: "Evil" });
    const ee2 = addCard(p2, ZONES.BATTLEFIELD, { id: "ee2", Name: "Last Enh", Type: "Evil Enhancement", Alignment: "Evil" });
    const ge = addCard(p1, ZONES.BATTLEFIELD, { id: "ge1", Name: "Counter" });

    moveCard(p1, room.state, room.cardLookup, ZONES.BATTLEFIELD, ZONES.DISCARD, h1.id, 1, null, "", "", { isAbilityAction: true });
    const rec1 = AbilityExecutionLedger.recordExecution(room, {
      cardId: ee1.id,
      controllerId: p2.sessionId,
      snapshots: [{ action: AST_ACTIONS.DISCARD, movedCards: [{ cardId: h1.id, fromZone: ZONES.BATTLEFIELD, toZone: ZONES.DISCARD, ownerId: p1.sessionId }] }],
    });
    moveCard(p1, room.state, room.cardLookup, ZONES.BATTLEFIELD, ZONES.DISCARD, h2.id, 1, null, "", "", { isAbilityAction: true });
    const rec2 = AbilityExecutionLedger.recordExecution(room, {
      cardId: ee2.id,
      controllerId: p2.sessionId,
      snapshots: [{ action: AST_ACTIONS.DISCARD, movedCards: [{ cardId: h2.id, fromZone: ZONES.BATTLEFIELD, toZone: ZONES.DISCARD, ownerId: p1.sessionId }] }],
    });

    const lastNegate = {
      action: AST_ACTIONS.NEGATE,
      effect_type: "instant",
      target: {
        selection_mode: AST_SELECTION_MODES.AUTOMATIC_LAST,
        scope: [AST_SCOPES.BATTLE],
        target_type: "evil_enhancement",
        zone_owner: "opponent",
      },
    };
    const res = AstEffectRunner.runSingleEffect(lastNegate, {
      room,
      player: p1,
      card: ge,
      item: { id: "item-last", cardId: ge.id },
    });

    expect(res.handled).toBe(true);
    expect(rec2.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(rec1.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(room.cardLookup.get(h2.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(room.cardLookup.get(h1.id).zone).toBe(ZONES.DISCARD);
  });

  test("ability_target_actions selectively negates only matching actions and includes star abilities by default", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const ec = addCard(p2, ZONES.BATTLEFIELD, { id: "ec1", Name: "Goliath", Type: "Evil Character", Alignment: "Evil" });
    const hero = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "David" });
    const ge = addCard(p1, ZONES.BATTLEFIELD, { id: "ge1", Name: "Humility" });

    ec.counters.set("strength_mod", 4);
    ec.counters.set("toughness_mod", 4);
    moveCard(p1, room.state, room.cardLookup, ZONES.BATTLEFIELD, ZONES.DISCARD, hero.id, 1, null, "", "", { isAbilityAction: true });

    const starRec = AbilityExecutionLedger.recordExecution(room, {
      cardId: ec.id,
      controllerId: p2.sessionId,
      isStarAbility: true,
      snapshots: [
        {
          action: AST_ACTIONS.MODIFY_STATS,
          modifications: [
            { cardId: ec.id, strengthDelta: 4, toughnessDelta: 4, prevStrengthMod: 0, hadStrengthMod: false, prevToughnessMod: 0, hadToughnessMod: false },
          ],
        },
        {
          action: AST_ACTIONS.DISCARD,
          movedCards: [{ cardId: hero.id, fromZone: ZONES.BATTLEFIELD, toZone: ZONES.DISCARD, ownerId: p1.sessionId }],
        },
      ],
    });

    const negateIncrease = {
      action: AST_ACTIONS.NEGATE,
      effect_type: "instant",
      target: {
        selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
        scope: [AST_SCOPES.BATTLE],
        zone_owner: "opponent",
        ability_target_actions: ["increase"],
      },
    };
    const res = AstEffectRunner.runSingleEffect(negateIncrease, {
      room,
      player: p1,
      card: ge,
      item: { id: "item-inc", cardId: ge.id },
    });

    expect(res.handled).toBe(true);
    expect(ec.counters.has("strength_mod")).toBe(false);
    // Discard step was not targeted by `increase`, so hero remains in discard
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.DISCARD);
    expect(starRec.steps[0].reverted).toBe(true);
    expect(starRec.steps[1].reverted).toBe(false);
  });

  test("respects CBN, Dominant inherent CBN, CBI timing, and self-negate guard while keeping targets targetable", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const h1 = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Hero 1" });
    const h2 = addCard(p1, ZONES.BATTLEFIELD, { id: "h2", Name: "Hero 2" });
    const h3 = addCard(p1, ZONES.BATTLEFIELD, { id: "h3", Name: "Hero 3" });
    const cbnEnh = addCard(p2, ZONES.BATTLEFIELD, { id: "ee-cbn", Name: "Unstoppable", Type: "Evil Enhancement", Alignment: "Evil" });
    const domCard = addCard(p2, ZONES.BATTLEFIELD, { id: "dom-1", Name: "Christian Martyr", Type: "Dominant", IsDominant: true, Alignment: "Evil" });
    const cbiEnh = addCard(p2, ZONES.BATTLEFIELD, { id: "ee-cbi", Name: "Swift Strike", Type: "Evil Enhancement", Alignment: "Evil" });
    const ge = addCard(p1, ZONES.BATTLEFIELD, { id: "ge-1", Name: "Counter", Type: "Good Enhancement", Alignment: "Good" });

    moveCard(p1, room.state, room.cardLookup, ZONES.BATTLEFIELD, ZONES.DISCARD, h1.id);
    const cbnRec = AbilityExecutionLedger.recordExecution(room, {
      cardId: cbnEnh.id,
      controllerId: p2.sessionId,
      ability: { ability_id: "ab-cbn", is_negatable: false },
      snapshots: [{ action: AST_ACTIONS.DISCARD, movedCards: [{ cardId: h1.id, fromZone: ZONES.BATTLEFIELD, toZone: ZONES.DISCARD, ownerId: p1.sessionId }] }],
    });

    moveCard(p1, room.state, room.cardLookup, ZONES.BATTLEFIELD, ZONES.DISCARD, h2.id);
    const domRec = AbilityExecutionLedger.recordExecution(room, {
      cardId: domCard.id,
      controllerId: p2.sessionId,
      ability: { ability_id: "ab-dom" },
      snapshots: [{ action: AST_ACTIONS.DISCARD, movedCards: [{ cardId: h2.id, fromZone: ZONES.BATTLEFIELD, toZone: ZONES.DISCARD, ownerId: p1.sessionId }] }],
    });

    moveCard(p1, room.state, room.cardLookup, ZONES.BATTLEFIELD, ZONES.DISCARD, h3.id);
    const cbiRec = AbilityExecutionLedger.recordExecution(room, {
      cardId: cbiEnh.id,
      controllerId: p2.sessionId,
      ability: { ability_id: "ab-cbi", is_interruptible: false },
      snapshots: [{ action: AST_ACTIONS.DISCARD, movedCards: [{ cardId: h3.id, fromZone: ZONES.BATTLEFIELD, toZone: ZONES.DISCARD, ownerId: p1.sessionId }] }],
    });

    const negateAll = {
      action: AST_ACTIONS.NEGATE,
      effect_type: "instant",
      target: {
        selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
        scope: [AST_SCOPES.BATTLE],
        zone_owner: "opponent",
      },
    };
    // Later-played negate: blocked by CBN, Dominant, AND CBI (sourcePlayedAtSeq > targetPlayedAtSeq)
    const res = AstEffectRunner.runSingleEffect(negateAll, {
      room,
      player: p1,
      card: ge,
      item: { id: "item-neg", cardId: ge.id },
    });

    expect(res.handled).toBe(true);
    expect(cbnRec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(domRec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(cbiRec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(res.logEntry).toMatch(/cannot be negated/i);
    expect(res.logEntry).toMatch(/cannot be interrupted/i);
    expect(Boolean(domCard.isNegated)).toBe(false);

    // Pre-existing negate (sourcePlayedAtSeq < targetPlayedAtSeq) DOES affect CBI ability (REG CBI timing)
    const preExistingRes = AstEffectRunner.runSingleEffect(negateAll, {
      room,
      player: p1,
      card: ge,
      item: { id: "item-pre", cardId: ge.id },
      sourcePlayedAtSeq: cbiRec.playedAtSeq - 1,
    });
    expect(preExistingRes.handled).toBe(true);
    expect(cbiRec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(room.cardLookup.get(h3.id).zone).toBe(ZONES.BATTLEFIELD);
  });

  test("filters cannot_be_negated cards out of manual negate targeting and never sets isNegated (NEG overlay) on protected cards", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const threeWoes = addCard(p1, ZONES.TERRITORY, {
      id: "tw-1",
      Name: "Three Woes (RoJ)",
      Type: "Dominant",
      Alignment: "Good/Evil",
      inGameType: "Dominant",
      inGameAlignment: "Good",
    });
    const cbnCard = addCard(p2, ZONES.TERRITORY, {
      id: "ec-cbn-1",
      Name: "Protected Evil Character",
      Type: "Evil Character",
      Alignment: "Evil",
      SpecialAbility: "Cannot be negated. Discard a Hero.",
      modifiers: [{ modifier_type: "cannot_be_negated", applies_to: "this_side" }],
    });
    const normalCard = addCard(p2, ZONES.TERRITORY, {
      id: "ec-norm-1",
      Name: "Normal Evil Character",
      Type: "Evil Character",
      Alignment: "Evil",
      SpecialAbility: "Draw 1.",
    });

    const manualOngoingNegate = {
      step: 1,
      action: AST_ACTIONS.NEGATE,
      effect_type: "ongoing",
      duration: "one_round",
      target: {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        zone_owner: "opponent",
        scope: [AST_SCOPES.IN_PLAY],
        alignment: "evil",
        count: { fixed_value: 1 },
      },
    };

    // 1. Target selection excludes the cannot_be_negated card
    const promptRes = AstEffectRunner.runSingleEffect(manualOngoingNegate, {
      room,
      player: p1,
      card: threeWoes,
      item: { id: "it-tw-prompt", cardId: threeWoes.id },
    });
    expect(promptRes.awaitingTargetSelection).toBe(true);
    expect(promptRes.eligible.eligibleCardIds).toContain(normalCard.id);
    expect(promptRes.eligible.eligibleCardIds).not.toContain(cbnCard.id);

    // 2. Even if forced directly onto the CBN card, ongoing suppression & NEG overlay are NOT applied
    const forcedRes = AstEffectRunner.runSingleEffect(manualOngoingNegate, {
      room,
      player: p1,
      card: threeWoes,
      item: { id: "it-tw-forced", cardId: threeWoes.id },
      options: { targetCardIds: [cbnCard.id] },
    });
    expect(forcedRes.handled).toBe(true);
    expect(forcedRes.snapshot?.negateRecord?.createdSuppressionId).toBeNull();
    expect(Boolean(cbnCard.isNegated)).toBe(false);
  });

  test("chained Negate-on-Negate (E1 <- N1 <- N2) reactivates E1 and re-executes its discard", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const hero = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Gideon", Type: "Hero", Alignment: "Good" });
    const ee1 = addCard(p2, ZONES.BATTLEFIELD, { id: "ee1", Name: "Sword of Doom", Type: "Evil Enhancement", Alignment: "Evil" });
    const ge1 = addCard(p1, ZONES.BATTLEFIELD, { id: "ge1", Name: "Divine Negate", Type: "Good Enhancement", Alignment: "Good" });
    const ee2 = addCard(p2, ZONES.BATTLEFIELD, { id: "ee2", Name: "Dark Counter", Type: "Evil Enhancement", Alignment: "Evil" });

    // E1: Bob discards Gideon
    const e1Effect = {
      action: AST_ACTIONS.DISCARD,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "hero", zone_owner: "opponent" },
    };
    const e1Ab = { ability_id: "ab-e1", effects: [e1Effect] };
    const e1Run = AstEffectRunner.runAbility(e1Ab, {
      room,
      player: p2,
      card: ee1,
      item: { id: "i-e1", cardId: ee1.id },
      options: { targetCardIds: [hero.id], specialInitiativeDeclined: true },
    });
    const e1Rec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-e1",
      cardId: ee1.id,
      controllerId: p2.sessionId,
      ability: e1Ab,
      snapshots: e1Run.snapshots,
    });
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.DISCARD);

    // N1: Alice negates E1 -> Gideon returns to battlefield
    const n1Effect = {
      action: AST_ACTIONS.NEGATE,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "evil_enhancement", zone_owner: "opponent" },
    };
    const n1Ab = { ability_id: "ab-n1", effects: [n1Effect] };
    const n1Run = AstEffectRunner.runAbility(n1Ab, {
      room,
      player: p1,
      card: ge1,
      item: { id: "i-n1", cardId: ge1.id },
      options: { targetCardIds: [ee1.id] },
    });
    const n1Rec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-n1",
      cardId: ge1.id,
      controllerId: p1.sessionId,
      ability: n1Ab,
      snapshots: n1Run.snapshots,
    });
    expect(e1Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.BATTLEFIELD);

    // N2: Bob negates N1 -> E1 reactivates and discards Gideon again!
    const n2Effect = {
      action: AST_ACTIONS.NEGATE,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_LAST, scope: [AST_SCOPES.BATTLE], zone_owner: "opponent" },
    };
    const n2Run = AstEffectRunner.runAbility({ ability_id: "ab-n2", effects: [n2Effect] }, {
      room,
      player: p2,
      card: ee2,
      item: { id: "i-n2", cardId: ee2.id },
    });
    expect(n2Run.handled).toBe(true);
    expect(n1Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(e1Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.DISCARD);
    expect(n2Run.snapshots[0].negateRecord.reactivatedSnapshots.length).toBe(1);
  });

  test("Chronicle Undo of a Negate cleanly restores both ledger status and the negated discard", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const hero = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Samuel" });
    const ee1 = addCard(p2, ZONES.BATTLEFIELD, { id: "ee1", Name: "Ambush", Type: "Evil Enhancement", Alignment: "Evil" });
    const ge1 = addCard(p1, ZONES.BATTLEFIELD, { id: "ge1", Name: "Cancel", Type: "Good Enhancement", Alignment: "Good" });

    const e1Effect = {
      action: AST_ACTIONS.DISCARD,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "hero", zone_owner: "opponent" },
    };
    const e1Ab = { ability_id: "ab-e1", effects: [e1Effect] };
    const e1Run = AstEffectRunner.runAbility(e1Ab, {
      room,
      player: p2,
      card: ee1,
      item: { id: "i-e1", cardId: ee1.id },
      options: { targetCardIds: [hero.id], specialInitiativeDeclined: true },
    });
    const e1Rec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-e1",
      cardId: ee1.id,
      controllerId: p2.sessionId,
      ability: e1Ab,
      snapshots: e1Run.snapshots,
    });
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.DISCARD);

    const tx = ChronicleRollbackService.beginTransaction(room, { command: "NegateUndoTest" });
    const n1Effect = {
      action: AST_ACTIONS.NEGATE,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_LAST, scope: [AST_SCOPES.BATTLE], zone_owner: "opponent" },
    };
    const n1Run = AstEffectRunner.runAbility({ ability_id: "ab-n1", effects: [n1Effect] }, {
      room,
      player: p1,
      card: ge1,
      item: { id: "i-n1", cardId: ge1.id },
    });
    ChronicleRollbackService.recordResolution(room, {
      itemData: { id: "i-n1", cardId: ge1.id, controllerId: p1.sessionId, actionType: AST_ACTIONS.NEGATE },
      historyItemId: "i-n1",
      snapshots: n1Run.snapshots,
      action: AST_ACTIONS.NEGATE,
      targetCardIds: [ee1.id],
    });
    ChronicleRollbackService.endTransaction(room, tx);

    expect(e1Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.BATTLEFIELD);

    ChronicleRollbackService.rollbackTransaction(room, tx, p1, { reprompt: false });
    expect(e1Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.DISCARD);
  });

  test("EffectLabelFormatter formats negate and interrupt labels cleanly", () => {
    expect(
      EffectLabelFormatter.formatSingleEffectLabel({
        action: AST_ACTIONS.INTERRUPT,
        target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: [AST_SCOPES.BATTLE] },
      })
    ).toBe("Interrupt the battle");

    expect(
      EffectLabelFormatter.formatSingleEffectLabel({
        action: AST_ACTIONS.NEGATE,
        target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_LAST, target_type: "evil_enhancement" },
      })
    ).toBe("Negate last evil enhancement");
  });

  test("chained_target with ref_step chains Step 1 negate target into Step 2 rescue (Son of God pattern)", () => {
    const { RescueHandler } = require("../src/ast/handlers/RescueHandler");
    const { room, p1, p2, addCard } = createMockRoom();
    const dom = addCard(p1, ZONES.TERRITORY, {
      id: "sog_dom",
      Name: "Son of God",
      Type: "Dominant",
      Alignment: "Good",
      IsCharacter: false,
    });
    const lsFirst = addCard(p2, ZONES.LAND_OF_BONDAGE, {
      id: "ls_first",
      Name: "Lost Soul A",
      Type: "Lost Soul",
      Alignment: "Neutral",
      IsCharacter: false,
    });
    const lsSecond = addCard(p2, ZONES.LAND_OF_BONDAGE, {
      id: "ls_second",
      Name: "Lost Soul B",
      Type: "Lost Soul",
      Alignment: "Neutral",
      IsCharacter: false,
    });

    const ability = {
      ability_id: "ab_1_negate_and_rescue",
      effects: [
        {
          step: 1,
          action: AST_ACTIONS.NEGATE,
          effect_type: "instant",
          creates_context_scope: true,
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: "opponent",
            scope: [ZONES.LAND_OF_BONDAGE],
            target_type: "lost_soul",
            count: { fixed_value: 1 },
          },
        },
        {
          step: 2,
          action: AST_ACTIONS.RESCUE,
          effect_type: "instant",
          dependency: "if_previous_successful",
          target: {
            selection_mode: AST_SELECTION_MODES.CHAINED_TARGET,
            zone_owner: "opponent",
            scope: [ZONES.LAND_OF_BONDAGE],
            target_type: "lost_soul",
            ref_step: 1,
          },
          destination: ZONES.LAND_OF_REDEMPTION,
        },
      ],
    };

    const runRes = AstEffectRunner.runAbility(ability, {
      room,
      player: p1,
      card: dom,
      item: { id: "i_sog", cardId: dom.id },
      options: { targetCardIds: [lsSecond.id] },
    });

    expect(runRes.handled).toBe(true);
    expect(lsFirst.zone).toBe(ZONES.LAND_OF_BONDAGE);
    expect(lsSecond.zone).toBe(ZONES.LAND_OF_REDEMPTION);
    expect(p1.redeemedSouls).toBe(1);

    // Empty chained context must NOT fall back to rescuing an arbitrary Lost Soul
    const emptyRescue = RescueHandler.execute({
      room,
      player: p1,
      effect: ability.effects[1],
      item: { id: "i_sog_empty", cardId: dom.id },
      previousSnapshot: { action: AST_ACTIONS.NEGATE, targetCardIds: [] },
      stepSnapshots: { 1: { action: AST_ACTIONS.NEGATE, targetCardIds: [] } },
      options: {},
    });
    expect(emptyRescue.success).toBe(true);
    expect(emptyRescue.snapshot.movedCards).toHaveLength(0);
    expect(lsFirst.zone).toBe(ZONES.LAND_OF_BONDAGE);
    expect(p2[ZONES.LAND_OF_BONDAGE].some((c) => c.id === lsFirst.id)).toBe(true);
  });

  test("arbitrary-depth Negate chain (E1 <- N2 <- N3 <- N4 <- N5) toggles effects cleanly and supports Undo at Depth 4 and 5", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const hero = addCard(p1, ZONES.BATTLEFIELD, { id: "h_n", Name: "Joshua", Type: "Hero", Alignment: "Good" });
    const e1Card = addCard(p2, ZONES.BATTLEFIELD, { id: "ee_1", Name: "Evil Strike", Type: "Evil Enhancement", Alignment: "Evil" });
    const n2Card = addCard(p1, ZONES.BATTLEFIELD, { id: "ge_2", Name: "Good Negate 2", Type: "Good Enhancement", Alignment: "Good" });
    const n3Card = addCard(p2, ZONES.BATTLEFIELD, { id: "ee_3", Name: "Evil Negate 3", Type: "Evil Enhancement", Alignment: "Evil" });
    const n4Card = addCard(p1, ZONES.BATTLEFIELD, { id: "ge_4", Name: "Good Negate 4", Type: "Good Enhancement", Alignment: "Good" });
    const n5Card = addCard(p2, ZONES.BATTLEFIELD, { id: "ee_5", Name: "Evil Negate 5", Type: "Evil Enhancement", Alignment: "Evil" });

    // E1: P2 discards Joshua
    const e1Ab = {
      ability_id: "ab-e1-depth",
      effects: [
        {
          action: AST_ACTIONS.DISCARD,
          effect_type: "instant",
          target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "hero", zone_owner: "opponent" },
        },
      ],
    };
    const e1Run = AstEffectRunner.runAbility(e1Ab, {
      room,
      player: p2,
      card: e1Card,
      item: { id: "i-e1", cardId: e1Card.id },
      options: { targetCardIds: [hero.id], specialInitiativeDeclined: true },
    });
    const e1Rec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-e1",
      cardId: e1Card.id,
      controllerId: p2.sessionId,
      ability: e1Ab,
      snapshots: e1Run.snapshots,
    });
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.DISCARD);

    const runManualNegate = (id, actor, sourceCard, targetCard, withTx = false) => {
      const ab = {
        ability_id: `ab-${id}`,
        effects: [
          {
            action: AST_ACTIONS.NEGATE,
            effect_type: "instant",
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              scope: [AST_SCOPES.BATTLE],
              zone_owner: "opponent",
            },
          },
        ],
      };
      const tx = withTx ? ChronicleRollbackService.beginTransaction(room, { command: id }) : null;
      const run = AstEffectRunner.runAbility(ab, {
        room,
        player: actor,
        card: sourceCard,
        item: { id: `item-${id}`, cardId: sourceCard.id },
        options: { targetCardIds: [targetCard.id] },
      });
      if (withTx) {
        ChronicleRollbackService.recordResolution(room, {
          itemData: { id: `item-${id}`, cardId: sourceCard.id, controllerId: actor.sessionId, actionType: AST_ACTIONS.NEGATE },
          historyItemId: `item-${id}`,
          snapshots: run.snapshots,
          action: AST_ACTIONS.NEGATE,
          targetCardIds: [targetCard.id],
          ability: ab,
        });
        ChronicleRollbackService.endTransaction(room, tx);
        const rec = AbilityExecutionLedger.queryEntries(room, { cardId: sourceCard.id }).pop();
        return { run, rec, tx };
      }
      const rec = AbilityExecutionLedger.recordExecution(room, {
        chronicleItemId: `item-${id}`,
        cardId: sourceCard.id,
        controllerId: actor.sessionId,
        ability: ab,
        snapshots: run.snapshots,
      });
      return { run, rec, tx: null };
    };

    // Depth 2 (N2 negates E1) -> Joshua returns to Battlefield
    const { rec: n2Rec } = runManualNegate("n2", p1, n2Card, e1Card);
    expect(e1Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.BATTLEFIELD);

    // Depth 3 (N3 negates N2) -> E1 reactivates, Joshua returns to Discard
    const { rec: n3Rec } = runManualNegate("n3", p2, n3Card, n2Card);
    expect(n2Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(e1Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.DISCARD);

    // Depth 4 (N4 negates N3) -> N2 reactivates, E1 re-negated, Joshua returns to Battlefield!
    const { rec: n4Rec, tx: tx4 } = runManualNegate("n4", p1, n4Card, n3Card, true);
    expect(n3Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(n2Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(e1Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.BATTLEFIELD);

    // Undo Depth 4 -> restores Depth 3 (N3 completed, N2 negated, E1 completed, Joshua in Discard!)
    ChronicleRollbackService.rollbackTransaction(room, tx4, p1, { reprompt: false });
    expect(n3Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(n2Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(e1Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.DISCARD);

    // Re-apply Depth 4 -> Joshua back to Battlefield
    const { rec: n4Rec2 } = runManualNegate("n4b", p1, n4Card, n3Card);
    expect(n4Rec2.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(e1Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.BATTLEFIELD);

    // Depth 5 (N5 negates N4) -> N3 reactivates -> N2 re-negated -> E1 reactivates -> Joshua back to Discard!
    const { tx: tx5 } = runManualNegate("n5", p2, n5Card, n4Card, true);
    expect(n4Rec2.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(n3Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(n2Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(e1Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.DISCARD);

    // Undo Depth 5 -> restores Depth 4 (N4 completed, N3 negated, N2 completed, E1 negated, Joshua on Battlefield!)
    ChronicleRollbackService.rollbackTransaction(room, tx5, p2, { reprompt: false });
    expect(n4Rec2.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(n3Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(n2Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(e1Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.BATTLEFIELD);
  });

  test("Dual card in play uses active inGameType and side alignment for negate targeting (New Covenant as neutral Artifact vs GE)", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const { TargetSelectionService } = require("../src/ast/TargetSelectionService");

    const blocker = addCard(p2, ZONES.BATTLEFIELD, {
      id: "ec_incriminators",
      Name: "Emphatic Incriminators (GoC)",
      Type: "Evil Character",
      Alignment: "Evil",
    });

    const newCovenantSides = [
      { Name: "New Covenant", Type: "Covenant", Alignment: "Neutral" },
      { Name: "New Covenant", Type: "GE", Alignment: "Good" },
    ];

    const covAsArtifactInArtifactZone = addCard(p1, ZONES.ARTIFACT, {
      id: "new_cov_art_zone",
      Name: "New Covenant",
      Type: "Covenant/GE",
      Alignment: "Neutral/Good",
      inGameType: "Artifact",
      inGameAlignment: "",
      sides: newCovenantSides,
    });

    const covAsArtifactInTerritory = addCard(p1, ZONES.TERRITORY, {
      id: "new_cov_terr_art",
      Name: "New Covenant",
      Type: "Covenant/GE",
      Alignment: "Neutral/Good",
      inGameType: "Artifact",
      inGameAlignment: "",
      sides: newCovenantSides,
    });

    const covAsGoodEnhancement = addCard(p1, ZONES.BATTLEFIELD, {
      id: "new_cov_ge",
      Name: "New Covenant",
      Type: "Covenant/GE",
      Alignment: "Neutral/Good",
      inGameType: "GE",
      inGameAlignment: "",
      sides: newCovenantSides,
    });

    const negateGoodCardTarget = {
      selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
      zone_owner: "opponent",
      scope: [AST_SCOPES.IN_PLAY],
      target_type: "card",
      alignment: "good",
      count: { fixed_value: 1 },
    };

    const eligible = TargetSelectionService.resolveEligibleTargets(
      room,
      p2,
      negateGoodCardTarget,
      { room, sourceCard: blocker, actionType: AST_ACTIONS.NEGATE }
    );

    expect(eligible.eligibleCardIds).toContain(covAsGoodEnhancement.id);
    expect(eligible.eligibleCardIds).not.toContain(covAsArtifactInArtifactZone.id);
    expect(eligible.eligibleCardIds).not.toContain(covAsArtifactInTerritory.id);
  });
});

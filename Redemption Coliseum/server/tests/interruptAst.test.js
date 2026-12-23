// server/tests/interruptAst.test.js
const { AST_ACTIONS, AST_SELECTION_MODES, AST_SCOPES, AST_EFFECT_TYPES } = require("../../shared/astConstants");
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");
const { AbilityActivationTracker } = require("../../shared/rules/AbilityActivationTracker");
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
    Brigade: overrides.Brigade || "Blue",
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
  const state = {
    players,
    activePlayer: "p1",
    currentPhase: PHASES.BATTLE,
    battlefield: [],
    battle: { isActive: true, rescueAttemptOccurred: true, blockOccurred: true, specialInitiativePlayerId: "", rescueAlreadySucceeded: false },
    effectChronicle: { items: [], history: [], isResolving: false, priorityPlayerId: "" },
    round: 2,
  };

  const room = {
    state,
    cardLookup,
    clients: [{ sessionId: "p1", send: () => {} }, { sessionId: "p2", send: () => {} }],
    broadcast: () => {},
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

  return { room, p1, p2, addCard };
}

describe("InterruptHandler & InterruptFrameService", () => {
  test("Interrupt the battle suspends battle + defeating + last opponent battle abilities without refunding activations", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const hero = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "David", Type: "Hero", Alignment: "Good", Brigade: "Blue" });
    const ec = addCard(p2, ZONES.BATTLEFIELD, { id: "ec1", Name: "Philistine", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const ee = addCard(p2, ZONES.BATTLEFIELD, { id: "ee1", Name: "Ambush", Type: "Evil Enhancement", Alignment: "Evil", Brigade: "Black" });
    const art = addCard(p2, ZONES.TERRITORY, { id: "art1", Name: "Dark Trap", Type: "Artifact", Alignment: "Evil" });
    const ge = addCard(p1, ZONES.BATTLEFIELD, { id: "ge1", Name: "Courage", Type: "Good Enhancement", Alignment: "Good", Brigade: "Blue" });

    // Record battle buff on ec
    const buffEffect = {
      action: AST_ACTIONS.MODIFY_STATS,
      effect_type: "instant",
      strength_mod: 3,
      toughness_mod: 3,
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF },
    };
    const buffRun = AstEffectRunner.runAbility({ ability_id: "ab-buff", effects: [buffEffect] }, {
      room,
      player: p2,
      card: ec,
      item: { id: "i-buff", cardId: ec.id },
    });
    const ecRec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-buff",
      cardId: ec.id,
      controllerId: p2.sessionId,
      ability: { ability_id: "ab-buff", effects: [buffEffect] },
      snapshots: buffRun.snapshots,
    });

    // Outside-battle artifact defeating Alice's hero in battle
    const defeatEffect = {
      action: AST_ACTIONS.DISCARD,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "hero", zone_owner: "opponent" },
    };
    const defeatRun = AstEffectRunner.runAbility({ ability_id: "ab-defeat", effects: [defeatEffect] }, {
      room,
      player: p2,
      card: art,
      item: { id: "i-defeat", cardId: art.id },
      options: { targetCardIds: [hero.id], specialInitiativeDeclined: true },
    });
    const artRec = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-defeat",
      cardId: art.id,
      controllerId: p2.sessionId,
      ability: { ability_id: "ab-defeat", effects: [defeatEffect] },
      playedInBattle: false,
      snapshots: defeatRun.snapshots,
    });

    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.DISCARD);
    expect(ec.counters.get("strength_mod")).toBe(3);
    expect(AbilityActivationTracker.getInstantActivationCount(room, p2.sessionId, ec.id)).toBe(1);

    // Execute Interrupt the battle (even with upstream effect_type: "ongoing", per REG L1958 it runs instant)
    const intEffect = {
      action: AST_ACTIONS.INTERRUPT,
      effect_type: AST_EFFECT_TYPES.ONGOING,
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: [AST_SCOPES.BATTLE] },
    };
    const intRes = AstEffectRunner.runSingleEffect(intEffect, {
      room,
      player: p1,
      card: ge,
      item: { id: "i-int", cardId: ge.id },
    });

    expect(intRes.handled).toBe(true);
    expect(ecRec.status).toBe(EXECUTION_STATUS.SUSPENDED);
    expect(artRec.status).toBe(EXECUTION_STATUS.SUSPENDED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(ec.counters.has("strength_mod")).toBe(false);
    // REG Interrupt -> How to Play: activation count is NOT refunded!
    expect(AbilityActivationTracker.getInstantActivationCount(room, p2.sessionId, ec.id)).toBe(1);
    expect(InterruptFrameService.hasOpenFrames(room)).toBe(true);
    expect(ee.zone).toBe(ZONES.BATTLEFIELD);
  });

  test("paired Chronicle effects + newly enqueued banded Hero keep frame open; discarded card does not reactivate while survivor does in original order", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const hero1 = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Moses", Type: "Hero", Alignment: "Good", Brigade: "Blue" });
    const hero2 = addCard(p1, ZONES.TERRITORY, { id: "h2", Name: "Aaron", Type: "Hero", Alignment: "Good", Brigade: "Blue" });
    const ec = addCard(p2, ZONES.BATTLEFIELD, { id: "ec1", Name: "Pharaoh", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const ee = addCard(p2, ZONES.BATTLEFIELD, { id: "ee1", Name: "Plague", Type: "Evil Enhancement", Alignment: "Evil", Brigade: "Black" });
    const ge = addCard(p1, ZONES.BATTLEFIELD, { id: "ge1", Name: "Staff", Type: "Good Enhancement", Alignment: "Good", Brigade: "Blue" });

    // 1. Record ongoing ACTIVE battle buff on ec (+2/+2)
    const buffEff = {
      action: AST_ACTIONS.MODIFY_STATS,
      effect_type: AST_EFFECT_TYPES.ONGOING,
      duration: "until_end_of_battle",
      strength_mod: 2,
      toughness_mod: 2,
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF },
    };
    const r1 = AstEffectRunner.runAbility({ ability_id: "ab-ec", effects: [buffEff] }, {
      room, player: p2, card: ec, item: { id: "i-ec", cardId: ec.id },
    });
    const recEc = AbilityExecutionLedger.recordExecution(room, {
      cardId: ec.id, controllerId: p2.sessionId, ability: { ability_id: "ab-ec", effects: [buffEff] }, snapshots: r1.snapshots,
    });

    // Record 2: ee discards Moses
    const discEff = {
      action: AST_ACTIONS.DISCARD,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "hero", zone_owner: "opponent" },
    };
    const r2 = AstEffectRunner.runAbility({ ability_id: "ab-ee", effects: [discEff] }, {
      room, player: p2, card: ee, item: { id: "i-ee", cardId: ee.id },
      options: { targetCardIds: [hero1.id], specialInitiativeDeclined: true },
    });
    const recEe = AbilityExecutionLedger.recordExecution(room, {
      cardId: ee.id, controllerId: p2.sessionId, ability: { ability_id: "ab-ee", effects: [discEff] }, snapshots: r2.snapshots,
    });

    expect(room.cardLookup.get(hero1.id).zone).toBe(ZONES.DISCARD);

    // Setup custom abilityResolver driving 2 Chronicle items for ge (step 0 Interrupt, step 1 Band) + banded Aaron's item (discard ee)
    const intEff = {
      action: AST_ACTIONS.INTERRUPT,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: [AST_SCOPES.BATTLE] },
    };
    room.abilityResolver = {
      resolve: (item) => {
        if (item.abilityId === "ge_int") {
          const res = AstEffectRunner.runSingleEffect(intEff, { room, player: p1, card: ge, item });
          return { handled: true, snapshots: [res.snapshot], logEntries: [res.logEntry] };
        }
        if (item.abilityId === "ge_band") {
          moveCard(p1, room.state, room.cardLookup, ZONES.TERRITORY, ZONES.BATTLEFIELD, hero2.id, 1, {}, "", "", { isAbilityAction: true });
          // Banding Aaron enqueues Aaron's on-enter ability while Interrupt frame is open!
          EffectChronicleService.enqueueCards(
            room,
            [{ card: hero2, abilityId: "aaron_discard_ee" }],
            p1.sessionId,
            "BAND"
          );
          return { handled: true, snapshots: [{ action: AST_ACTIONS.BAND, movedCards: [] }], logEntries: [] };
        }
        if (item.abilityId === "aaron_discard_ee") {
          moveCard(p2, room.state, room.cardLookup, ZONES.BATTLEFIELD, ZONES.DISCARD, ee.id, 1, null, "", "", { isAbilityAction: true });
          return { handled: true, snapshots: [{ action: AST_ACTIONS.DISCARD, movedCards: [] }], logEntries: [] };
        }
        return { handled: true, snapshots: [], logEntries: [] };
      },
    };

    EffectChronicleService.enqueueCards(
      room,
      [
        { card: ge, abilityId: "ge_int", abilityGroupId: "grp_ge" },
        { card: ge, abilityId: "ge_band", abilityGroupId: "grp_ge" },
      ],
      p1.sessionId,
      "PLAY_ENHANCEMENT"
    );

    const client1 = room.clients[0];
    // Step 1: Execute Interrupt -> frame opens & tracks sibling `ge_band`
    EffectChronicleService.executeItem(room, client1, room.state.effectChronicle.items[0].id);
    expect(InterruptFrameService.hasOpenFrames(room)).toBe(true);
    expect(room.cardLookup.get(hero1.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(ec.counters.has("strength_mod")).toBe(false);

    // Step 2: Execute paired Band -> enqueues Aaron's item, frame STILL stays open!
    EffectChronicleService.executeItem(room, client1, room.state.effectChronicle.items[0].id);
    expect(InterruptFrameService.hasOpenFrames(room)).toBe(true);
    expect(recEc.status).toBe(EXECUTION_STATUS.SUSPENDED);

    // Step 3: Execute Aaron's discard of `ee` -> frame empties and closes!
    EffectChronicleService.executeItem(room, client1, room.state.effectChronicle.items[0].id);
    expect(InterruptFrameService.hasOpenFrames(room)).toBe(false);

    // Survivor `ec` reactivated (+2/+2 restored), discarded `ee` did NOT reactivate (Moses stays on battlefield!)
    expect(recEc.status).toBe(EXECUTION_STATUS.ACTIVE);
    expect(ec.counters.get("strength_mod")).toBe(2);
    expect(recEe.status).toBe(EXECUTION_STATUS.SUSPENDED);
    expect(room.cardLookup.get(hero1.id).zone).toBe(ZONES.BATTLEFIELD);
  });

  test("Enhancement in battle fails reactivation when no usable character remains in battle (REG L1949)", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const hero = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Gideon", Type: "Hero", Alignment: "Good", Brigade: "Blue" });
    const ec = addCard(p2, ZONES.BATTLEFIELD, { id: "ec1", Name: "Raider", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const ee = addCard(p2, ZONES.BATTLEFIELD, { id: "ee1", Name: "Black Blade", Type: "Evil Enhancement", Alignment: "Evil", Brigade: "Black" });
    const ge = addCard(p1, ZONES.BATTLEFIELD, { id: "ge1", Name: "Interrupt Slash", Type: "Good Enhancement", Alignment: "Good", Brigade: "Blue" });

    const discHero = {
      action: AST_ACTIONS.DISCARD,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "hero", zone_owner: "opponent" },
    };
    const r = AstEffectRunner.runAbility({ ability_id: "ab-ee", effects: [discHero] }, {
      room, player: p2, card: ee, item: { id: "i-ee", cardId: ee.id },
      options: { targetCardIds: [hero.id], specialInitiativeDeclined: true },
    });
    const recEe = AbilityExecutionLedger.recordExecution(room, {
      cardId: ee.id, controllerId: p2.sessionId, ability: { ability_id: "ab-ee", effects: [discHero] }, snapshots: r.snapshots,
    });

    // Multi-step synchronous ability: step 1 Interrupts ee, step 2 discards ec (leaving ee with no usable character!)
    const pairedAb = {
      ability_id: "ab-paired",
      effects: [
        {
          step: 1,
          action: AST_ACTIONS.INTERRUPT,
          effect_type: "instant",
          target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: [AST_SCOPES.BATTLE], target_type: "evil_enhancement", zone_owner: "opponent" },
        },
        {
          step: 2,
          action: AST_ACTIONS.DISCARD,
          effect_type: "instant",
          target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: [AST_SCOPES.BATTLE], target_type: "evil_character", zone_owner: "opponent" },
        },
      ],
    };
    AstEffectRunner.runAbility(pairedAb, {
      room,
      player: p1,
      card: ge,
      item: { id: "i-paired", cardId: ge.id },
      options: { specialInitiativeDeclined: true },
    });

    expect(InterruptFrameService.hasOpenFrames(room)).toBe(false);
    expect(room.cardLookup.get(ec.id).zone).toBe(ZONES.DISCARD);
    expect(recEe.status).toBe(EXECUTION_STATUS.SUSPENDED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.BATTLEFIELD);
  });

  test("automatic_all updates targets on reactivation (REG L1950-1952) while manual single target stays fixed", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const h1 = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Hero 1", Type: "Hero", Alignment: "Good", Brigade: "Blue" });
    const h2 = addCard(p1, ZONES.TERRITORY, { id: "h2", Name: "Hero 2", Type: "Hero", Alignment: "Good", Brigade: "Blue" });
    const ec = addCard(p2, ZONES.BATTLEFIELD, { id: "ec1", Name: "Curse Bringer", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const ge = addCard(p1, ZONES.BATTLEFIELD, { id: "ge1", Name: "Pause", Type: "Good Enhancement", Alignment: "Good", Brigade: "Blue" });

    // automatic_all debuff -2/-2 to all Heroes in battle (currently only h1)
    const debuffAll = {
      action: AST_ACTIONS.MODIFY_STATS,
      effect_type: "instant",
      strength_mod: -2,
      toughness_mod: -2,
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: [AST_SCOPES.BATTLE], target_type: "hero", zone_owner: "opponent" },
    };
    const r = AstEffectRunner.runAbility({ ability_id: "ab-debuff", effects: [debuffAll] }, {
      room, player: p2, card: ec, item: { id: "i-debuff", cardId: ec.id },
    });
    AbilityExecutionLedger.recordExecution(room, {
      cardId: ec.id, controllerId: p2.sessionId, ability: { ability_id: "ab-debuff", effects: [debuffAll] }, snapshots: r.snapshots,
    });
    expect(h1.counters.get("strength_mod")).toBe(-2);
    expect(h2.counters.has("strength_mod")).toBe(false);

    // Interrupt ec -> bring h2 into battle -> close frame -> debuffAll reactivates and now hits BOTH h1 AND h2!
    AstEffectRunner.runSingleEffect(
      { action: AST_ACTIONS.INTERRUPT, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: [AST_SCOPES.BATTLE] } },
      { room, player: p1, card: ge, item: { id: "i-int", cardId: ge.id } }
    );
    expect(h1.counters.has("strength_mod")).toBe(false);

    moveCard(p1, room.state, room.cardLookup, ZONES.TERRITORY, ZONES.BATTLEFIELD, h2.id, 1, {}, "", "", { isAbilityAction: true });
    InterruptFrameService.closeTopFrame(room);

    expect(room.cardLookup.get(h1.id).counters.get("strength_mod")).toBe(-2);
    expect(room.cardLookup.get(h2.id).counters.get("strength_mod")).toBe(-2);
  });

  test("nested counter-interrupt reactivates original interrupt WITHOUT updating its targets (REG L1969)", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const ec1 = addCard(p2, ZONES.BATTLEFIELD, { id: "ec1", Name: "First Evil", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const ec2 = addCard(p2, ZONES.BATTLEFIELD, { id: "ec2", Name: "Second Evil", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const ge1 = addCard(p1, ZONES.BATTLEFIELD, { id: "ge1", Name: "Outer Interrupt", Type: "Good Enhancement", Alignment: "Good", Brigade: "Blue" });
    const ee2 = addCard(p2, ZONES.BATTLEFIELD, { id: "ee2", Name: "Counter Interrupt", Type: "Evil Enhancement", Alignment: "Evil", Brigade: "Black" });
    addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Guard", Type: "Hero", Alignment: "Good", Brigade: "Blue" });

    // E1: ec1 buffs itself +3/+3
    const buffEff = { action: AST_ACTIONS.MODIFY_STATS, effect_type: "instant", strength_mod: 3, toughness_mod: 3, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF } };
    const e1Run = AstEffectRunner.runAbility({ ability_id: "ab-e1", effects: [buffEff] }, { room, player: p2, card: ec1, item: { id: "i-e1", cardId: ec1.id } });
    const e1Rec = AbilityExecutionLedger.recordExecution(room, { cardId: ec1.id, controllerId: p2.sessionId, ability: { ability_id: "ab-e1", effects: [buffEff] }, snapshots: e1Run.snapshots });

    // I1: Alice interrupts the battle (targets only ec1 right now!)
    const i1Eff = { action: AST_ACTIONS.INTERRUPT, effect_type: "instant", target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: [AST_SCOPES.BATTLE] } };
    const i1Run = AstEffectRunner.runSingleEffect(i1Eff, { room, player: p1, card: ge1, item: { id: "i-i1", cardId: ge1.id } });
    const i1Rec = AbilityExecutionLedger.recordExecution(room, { cardId: ge1.id, controllerId: p1.sessionId, ability: { ability_id: "ab-i1", effects: [i1Eff] }, snapshots: [i1Run.snapshot] });
    expect(ec1.counters.has("strength_mod")).toBe(false);

    // I2: Bob interrupts I1 -> I1's frame aborts, E1 temporarily resumes (+3/+3)
    const i2Eff = { action: AST_ACTIONS.INTERRUPT, effect_type: "instant", target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], zone_owner: "opponent" } };
    AstEffectRunner.runSingleEffect(i2Eff, { room, player: p2, card: ee2, item: { id: "i-i2", cardId: ee2.id }, options: { targetCardIds: [ge1.id] } });
    expect(ec1.counters.get("strength_mod")).toBe(3);
    expect(i1Rec.status).toBe(EXECUTION_STATUS.SUSPENDED);

    // During I2, ec2 activates a NEW +4/+4 buff (E2)
    const buffEff2 = { action: AST_ACTIONS.MODIFY_STATS, effect_type: "instant", strength_mod: 4, toughness_mod: 4, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF } };
    const e2Run = AstEffectRunner.runAbility({ ability_id: "ab-e2", effects: [buffEff2] }, { room, player: p2, card: ec2, item: { id: "i-e2", cardId: ec2.id } });
    const e2Rec = AbilityExecutionLedger.recordExecution(room, { cardId: ec2.id, controllerId: p2.sessionId, ability: { ability_id: "ab-e2", effects: [buffEff2] }, snapshots: e2Run.snapshots });
    expect(ec2.counters.get("strength_mod")).toBe(4);

    // I2's frame closes -> I1 reactivates preserving its ORIGINAL targets ([ec1]) and must NOT interrupt ec2 (REG L1969)!
    InterruptFrameService.closeTopFrame(room);
    expect(e1Rec.status).toBe(EXECUTION_STATUS.SUSPENDED);
    expect(ec1.counters.has("strength_mod")).toBe(false);
    expect(e2Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(ec2.counters.get("strength_mod")).toBe(4);
  });

  test("Negate-on-Interrupt immediately aborts open frame and restores suspended ability", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Hero", Type: "Hero", Alignment: "Good", Brigade: "Blue" });
    const ec = addCard(p2, ZONES.BATTLEFIELD, { id: "ec1", Name: "Giant", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const ge = addCard(p1, ZONES.BATTLEFIELD, { id: "ge1", Name: "Interrupt", Type: "Good Enhancement", Alignment: "Good", Brigade: "Blue" });
    const eeNeg = addCard(p2, ZONES.BATTLEFIELD, { id: "ee2", Name: "Negate Interrupt", Type: "Evil Enhancement", Alignment: "Evil", Brigade: "Black" });

    const buffEff = { action: AST_ACTIONS.MODIFY_STATS, effect_type: "instant", strength_mod: 5, toughness_mod: 5, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF } };
    const e1Run = AstEffectRunner.runAbility({ ability_id: "ab-buff", effects: [buffEff] }, { room, player: p2, card: ec, item: { id: "i-e1", cardId: ec.id } });
    const e1Rec = AbilityExecutionLedger.recordExecution(room, { cardId: ec.id, controllerId: p2.sessionId, ability: { ability_id: "ab-buff", effects: [buffEff] }, snapshots: e1Run.snapshots });

    const i1Eff = { action: AST_ACTIONS.INTERRUPT, effect_type: "instant", target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: [AST_SCOPES.BATTLE] } };
    const i1Run = AstEffectRunner.runSingleEffect(i1Eff, { room, player: p1, card: ge, item: { id: "i-i1", cardId: ge.id } });
    const i1Rec = AbilityExecutionLedger.recordExecution(room, { cardId: ge.id, controllerId: p1.sessionId, ability: { ability_id: "ab-i1", effects: [i1Eff] }, snapshots: [i1Run.snapshot] });

    expect(InterruptFrameService.hasOpenFrames(room)).toBe(true);
    expect(ec.counters.has("strength_mod")).toBe(false);

    // Bob negates Alice's Interrupt -> frame aborts and Giant's +5/+5 immediately returns!
    const negEff = { action: AST_ACTIONS.NEGATE, effect_type: "instant", target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_LAST, scope: [AST_SCOPES.BATTLE], zone_owner: "opponent" } };
    const negRun = AstEffectRunner.runSingleEffect(negEff, { room, player: p2, card: eeNeg, item: { id: "i-neg", cardId: eeNeg.id } });

    expect(negRun.handled).toBe(true);
    expect(i1Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(InterruptFrameService.hasOpenFrames(room)).toBe(false);
    expect(e1Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(ec.counters.get("strength_mod")).toBe(5);
  });

  test("Interrupt-on-Negate temporarily restores negated ability during paired effects and re-negates if survivor", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Hero", Type: "Hero", Alignment: "Good", Brigade: "Blue" });
    const ec = addCard(p2, ZONES.BATTLEFIELD, { id: "ec1", Name: "Goliath", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const geNeg = addCard(p1, ZONES.BATTLEFIELD, { id: "ge1", Name: "Silence", Type: "Good Enhancement", Alignment: "Good", Brigade: "Blue" });
    const eeInt = addCard(p2, ZONES.BATTLEFIELD, { id: "ee1", Name: "Break Silence", Type: "Evil Enhancement", Alignment: "Evil", Brigade: "Black" });

    // E1: Goliath +4/+4
    const buffEff = { action: AST_ACTIONS.MODIFY_STATS, effect_type: "instant", strength_mod: 4, toughness_mod: 4, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF } };
    const e1Run = AstEffectRunner.runAbility({ ability_id: "ab-buff", effects: [buffEff] }, { room, player: p2, card: ec, item: { id: "i-e1", cardId: ec.id } });
    const e1Rec = AbilityExecutionLedger.recordExecution(room, { cardId: ec.id, controllerId: p2.sessionId, ability: { ability_id: "ab-buff", effects: [buffEff] }, snapshots: e1Run.snapshots });

    // N1: Alice negates Goliath
    const negEff = { action: AST_ACTIONS.NEGATE, effect_type: "instant", target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], zone_owner: "opponent" } };
    const n1Run = AstEffectRunner.runSingleEffect(negEff, { room, player: p1, card: geNeg, item: { id: "i-n1", cardId: geNeg.id }, options: { targetCardIds: [ec.id] } });
    const n1Rec = AbilityExecutionLedger.recordExecution(room, { cardId: geNeg.id, controllerId: p1.sessionId, ability: { ability_id: "ab-n1", effects: [negEff] }, snapshots: [n1Run.snapshot] });
    expect(ec.counters.has("strength_mod")).toBe(false);

    // I1: Bob interrupts Alice's Negate -> Goliath's +4/+4 returns while frame is open!
    const intEff = { action: AST_ACTIONS.INTERRUPT, effect_type: "instant", target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], zone_owner: "opponent" } };
    AstEffectRunner.runSingleEffect(intEff, { room, player: p2, card: eeInt, item: { id: "i-i1", cardId: eeInt.id }, options: { targetCardIds: [geNeg.id] } });
    expect(n1Rec.status).toBe(EXECUTION_STATUS.SUSPENDED);
    expect(e1Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(ec.counters.get("strength_mod")).toBe(4);

    // Frame closes while Silence is still in battle -> Silence reactivates and negates Goliath again!
    InterruptFrameService.closeTopFrame(room);
    expect(n1Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(e1Rec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(ec.counters.has("strength_mod")).toBe(false);
  });

  test("Chronicle Undo of an Interrupt cleanly pops frame, restores ledger status, and re-applies interrupted effect", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const hero = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Daniel", Type: "Hero", Alignment: "Good", Brigade: "Blue" });
    addCard(p2, ZONES.BATTLEFIELD, { id: "ec1", Name: "Lion", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const ee = addCard(p2, ZONES.BATTLEFIELD, { id: "ee1", Name: "Den", Type: "Evil Enhancement", Alignment: "Evil", Brigade: "Black" });
    const ge = addCard(p1, ZONES.BATTLEFIELD, { id: "ge1", Name: "Rescue", Type: "Good Enhancement", Alignment: "Good", Brigade: "Blue" });

    const discEff = { action: AST_ACTIONS.DISCARD, effect_type: "instant", target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "hero", zone_owner: "opponent" } };
    const e1Run = AstEffectRunner.runAbility({ ability_id: "ab-disc", effects: [discEff] }, {
      room, player: p2, card: ee, item: { id: "i-e1", cardId: ee.id }, options: { targetCardIds: [hero.id], specialInitiativeDeclined: true },
    });
    const e1Rec = AbilityExecutionLedger.recordExecution(room, { cardId: ee.id, controllerId: p2.sessionId, ability: { ability_id: "ab-disc", effects: [discEff] }, snapshots: e1Run.snapshots });
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.DISCARD);

    const tx = ChronicleRollbackService.beginTransaction(room, { command: "InterruptUndoTest" });
    const intEff = { action: AST_ACTIONS.INTERRUPT, effect_type: "instant", target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: [AST_SCOPES.BATTLE] } };
    const intRun = AstEffectRunner.runSingleEffect(intEff, { room, player: p1, card: ge, item: { id: "i-int", cardId: ge.id } });
    ChronicleRollbackService.recordResolution(room, {
      itemData: { id: "i-int", cardId: ge.id, controllerId: p1.sessionId, actionType: AST_ACTIONS.INTERRUPT },
      historyItemId: "i-int",
      snapshots: [intRun.snapshot],
      action: AST_ACTIONS.INTERRUPT,
      targetCardIds: [ee.id],
    });
    ChronicleRollbackService.endTransaction(room, tx);

    expect(InterruptFrameService.hasOpenFrames(room)).toBe(true);
    expect(e1Rec.status).toBe(EXECUTION_STATUS.SUSPENDED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.BATTLEFIELD);

    ChronicleRollbackService.rollbackTransaction(room, tx, p1, { reprompt: false });
    expect(InterruptFrameService.hasOpenFrames(room)).toBe(false);
    expect(e1Rec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.DISCARD);
  });

  test("does NOT leak ledger records or open Interrupt frames across battles or phase transitions (Bug A)", () => {
    const { BattleService } = require("../src/services/BattleService");
    const { EffectChronicleService } = require("../src/services/EffectChronicleService");
    const { room, p1, p2, addCard } = createMockRoom();

    // Battle #1: EC buffs itself, Hero plays Interrupt opening a frame
    const h1 = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Levi", Type: "Hero", Alignment: "Good", Brigade: "Gold" });
    const ec1 = addCard(p2, ZONES.BATTLEFIELD, { id: "ec1", Name: "King Hazael", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const ge1 = addCard(p1, ZONES.BATTLEFIELD, { id: "ge1", Name: "Brought to Egypt", Type: "Good Enhancement", Alignment: "Good", Brigade: "Gold" });

    const buffEff = { action: AST_ACTIONS.MODIFY_STATS, effect_type: "instant", strength_mod: 3, toughness_mod: 3, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF } };
    const buffRun = AstEffectRunner.runAbility({ ability_id: "ab-b1", effects: [buffEff] }, { room, player: p2, card: ec1, item: { id: "i-b1", cardId: ec1.id } });
    AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-b1",
      cardId: ec1.id,
      controllerId: p2.sessionId,
      ability: { ability_id: "ab-b1", effects: [buffEff] },
      snapshots: buffRun.snapshots,
    });

    const intEff = { action: AST_ACTIONS.INTERRUPT, effect_type: "instant", target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: [AST_SCOPES.BATTLE] } };
    const intRun = AstEffectRunner.runSingleEffect(intEff, { room, player: p1, card: ge1, item: { id: "i-bte", cardId: ge1.id } });
    AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-bte",
      cardId: ge1.id,
      controllerId: p1.sessionId,
      ability: { ability_id: "interrupt_battle", effects: [intEff] },
      snapshots: [intRun.snapshot],
    });
    expect(InterruptFrameService.hasOpenFrames(room)).toBe(true);

    // End of Battle #1 + phase transition purge (same path as PhaseTransitionService.completePhaseAdvance)
    EffectChronicleService.purgeHistory(room);
    BattleService.reset(room);

    expect(InterruptFrameService.hasOpenFrames(room)).toBe(false);
    expect(AbilityExecutionLedger.getCurrentBattleEntries(room)).toHaveLength(0);

    // Battle #2: Reserved for Famine (interrupt with target_type: "card", scope: ["battle"]) must NOT interrupt/reactivate Battle #1 records
    const h2 = addCard(p1, ZONES.BATTLEFIELD, { id: "h2", Name: "Levi #2", Type: "Hero", Alignment: "Good", Brigade: "Gold" });
    const ec2 = addCard(p2, ZONES.BATTLEFIELD, { id: "ec2", Name: "Greek Forces", Type: "Evil Character", Alignment: "Evil", Brigade: "Gray" });
    const rff = addCard(p1, ZONES.BATTLEFIELD, { id: "rff", Name: "Reserved for Famine", Type: "Good Enhancement", Alignment: "Good", Brigade: "Gold" });
    expect(h2.zone).toBe(ZONES.BATTLEFIELD);
    expect(ec2.zone).toBe(ZONES.BATTLEFIELD);

    const rffIntEff = {
      action: AST_ACTIONS.INTERRUPT,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "both", scope: [AST_SCOPES.BATTLE], target_type: "card" },
    };
    const rffRun = AstEffectRunner.runSingleEffect(rffIntEff, { room, player: p1, card: rff, item: { id: "i-rff", cardId: rff.id } });
    expect(rffRun.handled).toBe(true);
    expect(rffRun.snapshot.interruptRecord.suspendedExecIds).toHaveLength(0);
    expect(rffRun.snapshot.interruptRecord.reactivatedSnapshots).toHaveLength(0);
    expect(InterruptFrameService.hasOpenFrames(room)).toBe(false);
  });

  test("does NOT revert the movement that put the interrupting sourceCard itself into play (no self-bounce loop)", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Hero", Type: "Hero", Alignment: "Good", Brigade: "Blue" });
    addCard(p2, ZONES.BATTLEFIELD, { id: "ec1", Name: "Blocker", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    addCard(p2, ZONES.TERRITORY, { id: "ec_terr", Name: "Territory Host", Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });
    const maskFear = addCard(p2, ZONES.BATTLEFIELD, { id: "mask_fear", Name: "Mask of Fear (Roots)", Type: "Evil Enhancement", Alignment: "Evil", Brigade: "Black", IsEnhancement: true });
    const maskArr = addCard(p2, ZONES.HAND, { id: "mask_arr", Name: "Mask of Arrogance (Roots)", Type: "Evil Enhancement", Alignment: "Evil", Brigade: "Black", Class: "Territory", IsEnhancement: true });

    // Step 1: Mask of Fear plays Mask of Arrogance from hand into territory and records execution
    const playEff = {
      action: AST_ACTIONS.PLAY,
      effect_type: "instant",
      destination: "territory",
      target: {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        zone_owner: "controller",
        scope: [AST_SCOPES.HAND],
        target_type: "evil_enhancement",
        count: { fixed_value: 1 },
      },
    };
    const playRun = AstEffectRunner.runAbility(
      { ability_id: "ab-play-mask", effects: [playEff] },
      { room, player: p2, card: maskFear, item: { id: "i-mf", cardId: maskFear.id }, options: { targetCardIds: [maskArr.id] } }
    );
    AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "i-mf",
      cardId: maskFear.id,
      controllerId: p2.sessionId,
      ability: { ability_id: "ab-play-mask", effects: [playEff] },
      snapshots: playRun.snapshots,
    });
    expect(room.cardLookup.get(maskArr.id).zone).toBe(ZONES.TERRITORY);

    // Step 2: Mask of Arrogance interrupts the battle -> must NOT bounce itself back to hand
    const intEff = {
      action: AST_ACTIONS.INTERRUPT,
      effect_type: "instant",
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: [AST_SCOPES.BATTLE] },
    };
    const intRun = AstEffectRunner.runSingleEffect(intEff, {
      room,
      player: p2,
      card: room.cardLookup.get(maskArr.id),
      item: { id: "i-ma", cardId: maskArr.id },
    });
    expect(intRun.handled).toBe(true);
    expect(room.cardLookup.get(maskArr.id).zone).toBe(ZONES.TERRITORY);
    expect(p2[ZONES.HAND].map((c) => c.id)).not.toContain(maskArr.id);
  });
});

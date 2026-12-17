// server/tests/specialInitiativeInterruptNegate.test.js
const { AST_ACTIONS, AST_EFFECT_TYPES, AST_SELECTION_MODES } = require("../../shared/astConstants");
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");
const { SpecialInitiativeService } = require("../src/services/SpecialInitiativeService");
const { SpecialInitiativeRuleHelper } = require("../src/services/SpecialInitiativeRuleHelper");
const { NegateSuppressionService, SUPPRESSION_DURATIONS } = require("../src/services/NegateSuppressionService");
const { InterruptFrameService } = require("../src/services/InterruptFrameService");
const { AbilityExecutionLedger } = require("../src/services/AbilityExecutionLedger");
const { NegateHandler } = require("../src/ast/handlers/NegateHandler");
const { InterruptHandler } = require("../src/ast/handlers/InterruptHandler");
const { DiscardHandler } = require("../src/ast/handlers/DiscardHandler");
const { MoveCardCommand } = require("../src/commands/MoveCardCommand");

function makeCard(overrides = {}) {
  return {
    id: overrides.id || `c_${Math.random().toString(36).slice(2, 7)}`,
    templateId: overrides.templateId || "",
    Name: overrides.Name || "Test Card",
    Type: overrides.Type || "Hero",
    Alignment: overrides.Alignment || "Good",
    Brigade: overrides.Brigade || "Blue",
    Class: overrides.Class || "",
    Strength: overrides.Strength ?? 5,
    Toughness: overrides.Toughness ?? 5,
    IsCharacter: overrides.IsCharacter ?? true,
    zone: overrides.zone || ZONES.BATTLEFIELD,
    controllerId: overrides.controllerId || "p1",
    ownerId: overrides.ownerId || overrides.controllerId || "p1",
    originalOwnerId: overrides.originalOwnerId || overrides.controllerId || "p1",
    inGameType: overrides.inGameType || "",
    inGameAlignment: overrides.inGameAlignment || "",
    isFaceUp: true,
    isFaceDown: false,
    isImmune: false,
    isProtected: false,
    protectionReason: "",
    _protection: null,
    counters: new Map(),
    availableActions: [],
    clone() {
      return { ...this, counters: new Map(this.counters), availableActions: [...this.availableActions] };
    },
    ...overrides,
  };
}

function makePlayer(sessionId, name) {
  return {
    sessionId,
    name,
    turn: 1,
    redeemedSouls: 0,
    hand: [],
    deck: [],
    discard: [],
    reserve: [],
    banish: [],
    setAside: [],
    artifact: [],
    territory: [],
    landOfBondage: [],
    landOfRedemption: [],
  };
}

function makeBattleRoom() {
  const p1 = makePlayer("p1", "Alice");
  const p2 = makePlayer("p2", "Bob");
  const players = new Map([
    ["p1", p1],
    ["p2", p2],
  ]);
  const cardLookup = new Map();
  const state = {
    players,
    activePlayer: "p1",
    currentPhase: PHASES.BATTLE,
    round: 1,
    battlefield: [],
    lastBattleCardPlayerId: "p1",
    isArenaMode: false,
    battle: {
      rescuerStrength: 5,
      rescuerToughness: 5,
      blockerStrength: 5,
      blockerToughness: 5,
      initiativePlayerId: "p2",
      specialInitiativePlayerId: "",
      initiativeOverridePlayerId: "",
      rescueAttemptOccurred: true,
      blockOccurred: true,
      rescueAlreadySucceeded: false,
      stateReason: "",
      lastCardPlayedPlayerId: "p1",
    },
    effectChronicle: {
      items: [],
      history: [],
      isResolving: false,
      priorityPlayerId: "",
    },
  };

  const client1 = { sessionId: "p1", send: jest.fn() };
  const client2 = { sessionId: "p2", send: jest.fn() };

  const room = {
    state,
    cardLookup,
    clients: [client1, client2],
    broadcast: jest.fn(),
    broadcastGameLog: jest.fn(),
    abilityResolver: {
      resolve: jest.fn((item, opts) => {
        const srcCard = cardLookup.get(item.cardId);
        const actor = players.get(item.controllerId);
        const eff = item._ability?.effects?.[0];
        if (!eff) return { handled: true, snapshots: [], logEntries: [] };
        const res = DiscardHandler.execute({
          room,
          player: actor,
          card: srcCard,
          effect: eff,
          item,
          ability: item._ability,
          options: opts,
        });
        if (res.awaitingSpecialInitiative) {
          return { handled: true, awaitingSpecialInitiative: true };
        }
        return {
          handled: true,
          snapshots: res.snapshot ? [res.snapshot] : [],
          logEntries: res.logEntry ? [res.logEntry] : [],
        };
      }),
    },
  };

  const placeCard = (card, zone) => {
    card.zone = zone;
    cardLookup.set(card.id, card);
    if (zone === ZONES.BATTLEFIELD) {
      state.battlefield.push(card);
    } else {
      players.get(card.controllerId)[zone].push(card);
    }
    return card;
  };

  const triggerDiscardSi = (sourceCard, targetCard, sourceAbility) => {
    const item = {
      id: `item_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      cardId: sourceCard.id,
      templateId: sourceCard.templateId || "",
      controllerId: sourceCard.controllerId,
      actionType: AST_ACTIONS.DISCARD,
      title: sourceCard.Name,
      abilityId: sourceAbility.ability_id,
      _ability: sourceAbility,
      effectStepIndex: 0,
    };
    state.effectChronicle.items.push(item);
    const siRes = SpecialInitiativeService.checkAndTrigger(
      room,
      players.get(sourceCard.controllerId),
      [targetCard],
      item,
      { targetCardIds: [targetCard.id] },
      "targeted for discard"
    );
    return { item, siRes };
  };

  return { room, state, p1, p2, client1, client2, placeCard, triggerDiscardSi };
}

function makeDiscardAbility(modifiers = []) {
  return {
    ability_id: "discard_opponent_ec",
    modifiers,
    effects: [
      {
        step: 1,
        action: AST_ACTIONS.DISCARD,
        target: {
          selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
          zone_owner: "opponent",
          scope: ["battle"],
          target_type: "evil_character",
        },
      },
    ],
  };
}

function makeControlAbility(action, extraTarget = {}, extraSteps = []) {
  return {
    ability_id: `${action}_battle_ab`,
    effects: [
      {
        step: 1,
        action,
        effect_type: AST_EFFECT_TYPES.INSTANT,
        target: {
          selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
          zone_owner: "opponent",
          scope: ["battle"],
          ...extraTarget,
        },
      },
      ...extraSteps,
    ],
  };
}

describe("Slice 6 — Special Initiative Play Validation & Interrupt/Negate Integration", () => {
  test("rejects non-interrupt/non-negate AST Enhancement, accepts matching AST control Enhancement, and preserves tabletop/Dominant fallbacks", () => {
    const { room, state, p2, client2, placeCard, triggerDiscardSi } = makeBattleRoom();
    const hero = placeCard(makeCard({ id: "h1", Name: "Samson", controllerId: "p1" }), ZONES.BATTLEFIELD);
    const ec = placeCard(
      makeCard({ id: "ec1", Name: "Philistine", Type: "Evil Character", Alignment: "Evil", Brigade: "Black", controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );
    const nonControlEnh = placeCard(
      makeCard({
        id: "ee_draw",
        Name: "Plain Draw Enh",
        Type: "Evil Enhancement",
        Alignment: "Evil",
        Brigade: "Black",
        IsCharacter: false,
        controllerId: "p2",
        _testAbilities: [
          {
            ability_id: "draw_1",
            effects: [{ step: 1, action: AST_ACTIONS.DRAW, count: 1 }],
          },
        ],
      }),
      ZONES.HAND
    );
    const negateEnh = placeCard(
      makeCard({
        id: "ee_neg",
        Name: "Negate Battle Enh",
        Type: "Evil Enhancement",
        Alignment: "Evil",
        Brigade: "Black",
        IsCharacter: false,
        controllerId: "p2",
        _testAbilities: [makeControlAbility(AST_ACTIONS.NEGATE)],
      }),
      ZONES.HAND
    );
    const tabletopEnh = placeCard(
      makeCard({
        id: "ee_tt",
        Name: "Unmodeled Mock Enh",
        Type: "Evil Enhancement",
        Alignment: "Evil",
        Brigade: "Black",
        IsCharacter: false,
        controllerId: "p2",
      }),
      ZONES.HAND
    );
    const evilDom = placeCard(
      makeCard({
        id: "dom_e",
        Name: "Falling Away",
        Type: "Dominant",
        Alignment: "Evil",
        IsCharacter: false,
        controllerId: "p2",
      }),
      ZONES.HAND
    );

    const { siRes } = triggerDiscardSi(hero, ec, makeDiscardAbility());
    expect(siRes.awaitingSpecialInitiative).toBe(true);
    expect(state.battle.specialInitiativePlayerId).toBe("p2");

    // 1. Non-control AST Enhancement is rejected via MoveCardCommand
    const cmd = new MoveCardCommand(room, client2);
    cmd.execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: nonControlEnh.id });
    expect(nonControlEnh.zone).toBe(ZONES.HAND);
    expect(client2.send).toHaveBeenCalledWith(
      "cardMoveFailed",
      expect.objectContaining({ cardId: nonControlEnh.id })
    );
    expect(state.battle.specialInitiativePlayerId).toBe("p2");

    // 2. Tabletop fallback (no AST logic) remains legal
    expect(SpecialInitiativeRuleHelper.validateEnhancementPlay(room, p2, tabletopEnh).valid).toBe(true);

    // 3. Dominant is strictly blocked during Special Initiative (Rulebook p. 10 / REG)
    expect(SpecialInitiativeRuleHelper.validateEnhancementPlay(room, p2, evilDom).valid).toBe(false);

    // 4. Matching AST Negate Enhancement is valid
    const validCheck = SpecialInitiativeRuleHelper.validateEnhancementPlay(room, p2, negateEnh);
    expect(validCheck.valid).toBe(true);
    expect(validCheck.isAstControlPlay).toBe(true);
  });

  test("rejects SI Enhancement targeting CBN/CBI/Dominant removal or when Enhancement is suppressed by ongoing negate", () => {
    const { room, p1, p2, placeCard, triggerDiscardSi } = makeBattleRoom();
    const heroCbn = placeCard(makeCard({ id: "h_cbn", Name: "CBN Hero", controllerId: "p1" }), ZONES.BATTLEFIELD);
    const ec = placeCard(
      makeCard({ id: "ec1", Name: "Guard", Type: "Evil Character", Alignment: "Evil", Brigade: "Black", controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );
    const intEnh = placeCard(
      makeCard({
        id: "ee_int",
        Name: "Interrupt Enh",
        Type: "Evil Enhancement",
        Alignment: "Evil",
        Brigade: "Black",
        IsCharacter: false,
        controllerId: "p2",
        _testAbilities: [makeControlAbility(AST_ACTIONS.INTERRUPT)],
      }),
      ZONES.HAND
    );

    // CBN removing ability blocks SI Enhancement
    triggerDiscardSi(heroCbn, ec, makeDiscardAbility([{ modifier_type: "cannot_be_negated" }]));
    const cbnCheck = SpecialInitiativeRuleHelper.validateEnhancementPlay(room, p2, intEnh);
    expect(cbnCheck.valid).toBe(false);
    expect(cbnCheck.error).toMatch(/cannot be interrupted or negated/i);

    // CBI removing ability also blocks Interrupt SI Enhancement
    room.state.effectChronicle.items = [];
    triggerDiscardSi(heroCbn, ec, makeDiscardAbility([{ modifier_type: "cannot_be_interrupted" }]));
    const cbiCheck = SpecialInitiativeRuleHelper.validateEnhancementPlay(room, p2, intEnh);
    expect(cbiCheck.valid).toBe(false);

    // Normal removing ability, BUT opponent has an active ongoing negate suppressing Evil Enhancements
    room.state.effectChronicle.items = [];
    triggerDiscardSi(heroCbn, ec, makeDiscardAbility([]));
    NegateSuppressionService.registerSuppression(room, {
      sourceCard: heroCbn,
      controllerId: p1.sessionId,
      effect: {
        action: AST_ACTIONS.NEGATE,
        effect_type: AST_EFFECT_TYPES.ONGOING,
        duration: SUPPRESSION_DURATIONS.PERMANENT,
        target: {
          selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
          zone_owner: "opponent",
          scope: ["any"],
          target_type: "evil_enhancement",
        },
      },
    });
    const supCheck = SpecialInitiativeRuleHelper.validateEnhancementPlay(room, p2, intEnh);
    expect(supCheck.valid).toBe(false);
    expect(supCheck.error).toMatch(/currently negated/i);
  });

  test("self-removed SI source card stays targetable (REG L4631-4633) and SI Negate cancels removal permanently", () => {
    const { room, p2, placeCard, triggerDiscardSi } = makeBattleRoom();
    // Self-removed source Enhancement already in Discard (e.g. discarded as cost before removal resolves)
    const selfRemovedEnh = placeCard(
      makeCard({
        id: "ge_cost",
        Name: "Self-Discarding Good Enh",
        Type: "Good Enhancement",
        Alignment: "Good",
        IsCharacter: false,
        controllerId: "p1",
      }),
      ZONES.DISCARD
    );
    const ec = placeCard(
      makeCard({ id: "ec1", Name: "Raider", Type: "Evil Character", Alignment: "Evil", Brigade: "Black", controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );
    const negEnh = placeCard(
      makeCard({
        id: "ee_neg",
        Name: "Counter Negate",
        Type: "Evil Enhancement",
        Alignment: "Evil",
        Brigade: "Black",
        IsCharacter: false,
        controllerId: "p2",
        _testAbilities: [makeControlAbility(AST_ACTIONS.NEGATE, { target_type: "good_enhancement" })],
      }),
      ZONES.BATTLEFIELD
    );

    triggerDiscardSi(selfRemovedEnh, ec, makeDiscardAbility());
    expect(SpecialInitiativeRuleHelper.validateEnhancementPlay(room, p2, negEnh).valid).toBe(true);

    SpecialInitiativeService.consumeSpecialInitiativeOnPlay(room, p2, negEnh);
    expect(room._activeSpecialInitiativeContext?.sourceCardId).toBe(selfRemovedEnh.id);

    const negAb = negEnh._testAbilities[0];
    const negRes = NegateHandler.execute({
      room,
      player: p2,
      card: negEnh,
      ability: negAb,
      effect: negAb.effects[0],
      item: { id: "it_si_neg", cardId: negEnh.id },
    });
    expect(negRes.success).toBe(true);
    expect(negRes.snapshot.negateRecord.negatedSiContext?.state).toBe("NEGATED");
    expect(room._activeSpecialInitiativeContext).toBeNull();
    // Target EC was NOT discarded
    expect(ec.zone).toBe(ZONES.BATTLEFIELD);
  });

  test("SI Interrupt cancels removal if paired effect discards SI source; resumes WITHOUT 2nd SI if source survives (REG L4642-4646)", () => {
    // Sub-case A: SI source discarded during paired effects -> removal cancelled
    {
      const { room, state, p2, placeCard, triggerDiscardSi } = makeBattleRoom();
      const hero = placeCard(makeCard({ id: "h1", Name: "Samson", controllerId: "p1" }), ZONES.BATTLEFIELD);
      const ec = placeCard(
        makeCard({ id: "ec1", Name: "Guard", Type: "Evil Character", Alignment: "Evil", Brigade: "Black", controllerId: "p2" }),
        ZONES.BATTLEFIELD
      );
      const intEnh = placeCard(
        makeCard({
          id: "ee_int",
          Name: "Interrupt & Discard",
          Type: "Evil Enhancement",
          Alignment: "Evil",
          Brigade: "Black",
          IsCharacter: false,
          controllerId: "p2",
          _testAbilities: [makeControlAbility(AST_ACTIONS.INTERRUPT)],
        }),
        ZONES.BATTLEFIELD
      );

      triggerDiscardSi(hero, ec, makeDiscardAbility());
      SpecialInitiativeService.consumeSpecialInitiativeOnPlay(room, p2, intEnh);

      const intAb = intEnh._testAbilities[0];
      const intRes = InterruptHandler.execute({
        room,
        player: p2,
        card: intEnh,
        ability: intAb,
        effect: intAb.effects[0],
        item: { id: "it_si_int", cardId: intEnh.id },
      });
      expect(intRes.success).toBe(true);
      expect(intRes.snapshot.interruptRecord.frameId).toBeTruthy();

      // Paired effect discards the SI source Hero before the frame closes
      hero.zone = ZONES.DISCARD;
      state.battlefield = state.battlefield.filter((c) => c.id !== hero.id);

      InterruptFrameService.closeTopFrame(room);
      expect(room.abilityResolver.resolve).not.toHaveBeenCalled();
      expect(ec.zone).toBe(ZONES.BATTLEFIELD);
    }

    // Sub-case B: SI source survives paired effects -> resumes removal WITHOUT triggering a 2nd SI
    {
      const { room, state, p2, placeCard, triggerDiscardSi } = makeBattleRoom();
      const hero = placeCard(makeCard({ id: "h1", Name: "Samson", controllerId: "p1" }), ZONES.BATTLEFIELD);
      const ec = placeCard(
        makeCard({ id: "ec1", Name: "Guard", Type: "Evil Character", Alignment: "Evil", Brigade: "Black", controllerId: "p2" }),
        ZONES.BATTLEFIELD
      );
      const intEnh = placeCard(
        makeCard({
          id: "ee_int",
          Name: "Interrupt Only",
          Type: "Evil Enhancement",
          Alignment: "Evil",
          Brigade: "Black",
          IsCharacter: false,
          controllerId: "p2",
          _testAbilities: [makeControlAbility(AST_ACTIONS.INTERRUPT)],
        }),
        ZONES.BATTLEFIELD
      );

      triggerDiscardSi(hero, ec, makeDiscardAbility());
      SpecialInitiativeService.consumeSpecialInitiativeOnPlay(room, p2, intEnh);

      const intAb = intEnh._testAbilities[0];
      InterruptHandler.execute({
        room,
        player: p2,
        card: intEnh,
        ability: intAb,
        effect: intAb.effects[0],
        item: { id: "it_si_int2", cardId: intEnh.id },
      });

      // Frame closes with Hero still in battle -> paused discard resumes with skipSpecialInitiative: true
      InterruptFrameService.closeTopFrame(room);
      expect(room.abilityResolver.resolve).toHaveBeenCalledTimes(1);
      expect(room.abilityResolver.resolve.mock.calls[0][1]).toEqual(
        expect.objectContaining({ skipSpecialInitiative: true, specialInitiativeDeclined: true })
      );
      expect(state.battle.specialInitiativePlayerId).toBe("");
      expect(room.cardLookup.get(ec.id).zone).toBe(ZONES.DISCARD);
    }
  });

  test("negating the SI Enhancement triggers a new Special Initiative window (REG L4638-4640)", () => {
    const { room, state, p1, p2, placeCard, triggerDiscardSi } = makeBattleRoom();
    const hero = placeCard(makeCard({ id: "h1", Name: "Samson", controllerId: "p1" }), ZONES.BATTLEFIELD);
    const ec = placeCard(
      makeCard({ id: "ec1", Name: "Guard", Type: "Evil Character", Alignment: "Evil", Brigade: "Black", controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );
    const siNegEnh = placeCard(
      makeCard({
        id: "ee_si_neg",
        Name: "SI Negate Enh",
        Type: "Evil Enhancement",
        Alignment: "Evil",
        Brigade: "Black",
        IsCharacter: false,
        controllerId: "p2",
        _testAbilities: [makeControlAbility(AST_ACTIONS.NEGATE)],
      }),
      ZONES.BATTLEFIELD
    );
    const counterGoodNeg = placeCard(
      makeCard({
        id: "ge_counter",
        Name: "Good Counter Negate",
        Type: "Good Enhancement",
        Alignment: "Good",
        Brigade: "Blue",
        IsCharacter: false,
        controllerId: "p1",
        _testAbilities: [makeControlAbility(AST_ACTIONS.NEGATE)],
      }),
      ZONES.BATTLEFIELD
    );

    // 1. Hero triggers SI on Bob's last EC
    triggerDiscardSi(hero, ec, makeDiscardAbility());
    expect(state.battle.specialInitiativePlayerId).toBe("p2");

    // 2. Bob plays SI Negate Enhancement -> negates paused SI removal
    SpecialInitiativeService.consumeSpecialInitiativeOnPlay(room, p2, siNegEnh);
    expect(state.battle.specialInitiativePlayerId).toBe("");

    const siNegAb = siNegEnh._testAbilities[0];
    const siNegRes = NegateHandler.execute({
      room,
      player: p2,
      card: siNegEnh,
      ability: siNegAb,
      effect: siNegAb.effects[0],
      item: { id: "it_si_neg", cardId: siNegEnh.id },
    });
    AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "it_si_neg",
      cardId: siNegEnh.id,
      abilityId: siNegAb.ability_id,
      ability: siNegAb,
      controllerId: p2.sessionId,
      snapshots: [siNegRes.snapshot],
    });
    expect(state.battle.specialInitiativePlayerId).toBe("");

    // 3. Alice plays counter-Negate targeting Bob's SI Negate Enhancement -> NEW SI re-triggers for Bob!
    const counterAb = counterGoodNeg._testAbilities[0];
    const counterRes = NegateHandler.execute({
      room,
      player: p1,
      card: counterGoodNeg,
      ability: counterAb,
      effect: counterAb.effects[0],
      item: { id: "it_counter", cardId: counterGoodNeg.id },
    });
    expect(counterRes.success).toBe(true);
    expect(state.battle.specialInitiativePlayerId).toBe("p2");
    expect(room._pendingSpecialInitiativeItem).toBeTruthy();
  });

  test("rejects conditional SI Enhancement (Exiled) when its negate condition is unmet (Bug B1)", () => {
    const { room, state, p2, client2, placeCard } = makeBattleRoom();
    const { AbilityResolver } = require("../src/ast/AbilityResolver");
    room.abilityResolver = new AbilityResolver(room);

    // Real cards: Levi, the Fierce (-637060769), Greek Forces (-1753313773), Reserved for Famine (350915671), Exiled (1206330850)
    placeCard(
      makeCard({
        id: "h_levi",
        templateId: "-637060769",
        Name: "Levi, the Fierce",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Gold",
        Identifiers: "Son of Jacob",
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );
    placeCard(
      makeCard({
        id: "ec_greek",
        templateId: "-1753313773",
        Name: "Greek Forces",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Gray",
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );
    const rff = placeCard(
      makeCard({
        id: "ge_rff",
        templateId: "350915671",
        Name: "Reserved for Famine",
        Type: "Good Enhancement",
        Alignment: "Good",
        Brigade: "Gold",
        IsCharacter: false,
        controllerId: "p1",
      }),
      ZONES.HAND
    );
    const exiled = placeCard(
      makeCard({
        id: "ee_exiled",
        templateId: "1206330850",
        Name: "Exiled",
        Type: "Evil Enhancement",
        Alignment: "Evil",
        Brigade: "Gray",
        IsCharacter: false,
        controllerId: "p2",
      }),
      ZONES.HAND
    );

    // Play Reserved for Famine -> interrupts battle and triggers Special Initiative on Greek Forces
    state.battle.initiativePlayerId = "p1";
    new MoveCardCommand(room, room.clients[0]).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: rff.id });
    expect(state.battle.specialInitiativePlayerId).toBe("p2");

    // Without a Roman Emperor in battle, Exiled's negate condition is FALSE -> MUST be rejected in Special Initiative!
    const val = SpecialInitiativeRuleHelper.validateEnhancementPlay(room, p2, exiled);
    expect(val.valid).toBe(false);

    new MoveCardCommand(room, client2).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: exiled.id });
    expect(exiled.zone).toBe(ZONES.HAND);
    expect(state.battle.specialInitiativePlayerId).toBe("p2");
  });

  test("Interrupt -> SI (reserve) -> legal SI-Negate (Exiled with Roman Emperor) sends prompt/resolves without hanging (Bug B2)", () => {
    const { AST_MESSAGES } = require("../../shared/astConstants");
    const { AbilityResolver } = require("../src/ast/AbilityResolver");
    const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
    const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
    const { room, state, client1, client2, placeCard } = makeBattleRoom();
    room.abilityResolver = new AbilityResolver(room);

    placeCard(
      makeCard({
        id: "h_levi",
        templateId: "-637060769",
        Name: "Levi, the Fierce",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Gold",
        Identifiers: "Son of Jacob",
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );
    placeCard(
      makeCard({
        id: "ec_emp",
        templateId: "636671963",
        Name: "Emperor Claudius",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Gray",
        Identifiers: "Roman Emperor",
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );
    const rff = placeCard(
      makeCard({
        id: "ge_rff",
        templateId: "350915671",
        Name: "Reserved for Famine",
        Type: "Good Enhancement",
        Alignment: "Good",
        Brigade: "Gold",
        IsCharacter: false,
        controllerId: "p1",
      }),
      ZONES.HAND
    );
    const exiled = placeCard(
      makeCard({
        id: "ee_exiled",
        templateId: "1206330850",
        Name: "Exiled",
        Type: "Evil Enhancement",
        Alignment: "Evil",
        Brigade: "Gray",
        IsCharacter: false,
        controllerId: "p2",
      }),
      ZONES.HAND
    );

    // 1. Alice plays Reserved for Famine -> Interrupt opens frame + Reserve triggers SI for Bob
    state.battle.initiativePlayerId = "p1";
    new MoveCardCommand(room, client1).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: rff.id });
    expect(state.battle.specialInitiativePlayerId).toBe("p2");

    client2.send.mockClear();

    // 2. Bob legally counters SI with Exiled (has Roman Emperor in battle)
    new MoveCardCommand(room, client2).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: exiled.id });
    expect(exiled.zone).toBe(ZONES.BATTLEFIELD);
    expect(state.battle.specialInitiativePlayerId).toBe("");

    // Must NOT hang silently: either resolved or sent a target selection prompt to client2
    const targetPrompts = client2.send.mock.calls.filter(([msg]) => msg === AST_MESSAGES.REQUEST_TARGET_SELECTION);
    expect(targetPrompts.length).toBeGreaterThan(0);

    // 3. Bob selects Reserved for Famine as the target of Exiled's negate
    const promptPayload = targetPrompts[0][1];
    expect(promptPayload.eligibleCardIds).toContain(rff.id);
    client2.send.mockClear();

    new SelectTargetCommand(room, client2).execute({
      itemId: promptPayload.itemId,
      abilityId: promptPayload.abilityId,
      selectedCardIds: [rff.id],
    });

    // Reserved for Famine's paused SI removal is negated; Emperor Claudius stays in battle
    expect(room.cardLookup.get("ec_emp").zone).toBe(ZONES.BATTLEFIELD);
    expect(room._activeSpecialInitiativeContext).toBeNull();

    // 4. Decline Exiled's optional 2nd ability (banish) -> Chronicle finishes cleanly and no stale Interrupt frames remain!
    const optPrompts = client2.send.mock.calls.filter(([msg]) => msg === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    if (optPrompts.length > 0) {
      new RespondOptionalAbilityCommand(room, client2).execute({
        itemId: optPrompts[0][1].itemId,
        accepted: false,
      });
    }

    expect(state.effectChronicle.items).toHaveLength(0);
    expect(state.effectChronicle.isResolving).toBe(false);
    expect(InterruptFrameService.hasOpenFrames(room)).toBe(false);
  });

  test("AbilityResolver sends REQUEST_TARGET_SELECTION when NegateHandler returns awaitingTargetSelection for a self-removed SI source (Bug B3)", () => {
    const { AST_MESSAGES } = require("../../shared/astConstants");
    const { AbilityResolver } = require("../src/ast/AbilityResolver");
    const { room, p2, client2, placeCard, triggerDiscardSi } = makeBattleRoom();
    room.abilityResolver = new AbilityResolver(room);

    // Self-removed SI source Enhancement already in Discard (out of play -> TargetSelectionService finds 0 in_play cards, NegateHandler merges SI source)
    const selfRemovedEnh = placeCard(
      makeCard({
        id: "ge_self_removed",
        Name: "Self-Discarding Enh",
        Type: "Good Enhancement",
        Alignment: "Good",
        IsCharacter: false,
        controllerId: "p1",
      }),
      ZONES.DISCARD
    );
    const ecEmp = placeCard(
      makeCard({
        id: "ec_emp",
        templateId: "636671963",
        Name: "Emperor Claudius",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Gray",
        Identifiers: "Roman Emperor",
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );
    const exiled = placeCard(
      makeCard({
        id: "ee_exiled",
        templateId: "1206330850",
        Name: "Exiled",
        Type: "Evil Enhancement",
        Alignment: "Evil",
        Brigade: "Gray",
        IsCharacter: false,
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );

    triggerDiscardSi(selfRemovedEnh, ecEmp, makeDiscardAbility());
    SpecialInitiativeService.consumeSpecialInitiativeOnPlay(room, p2, exiled);

    const item = {
      id: "it_exiled_neg",
      cardId: exiled.id,
      templateId: exiled.templateId,
      controllerId: p2.sessionId,
      actionType: "PLAY_EVIL_ENHANCEMENT",
      title: exiled.Name,
      abilityId: "ab_1_negate_good",
      effectStepIndex: 0,
    };
    room.state.effectChronicle.items = [item];
    room.state.effectChronicle.priorityPlayerId = p2.sessionId;
    client2.send.mockClear();

    const res = room.abilityResolver.resolve(item, {});
    expect(res.awaitingTargetSelection).toBe(true);
    const sentPrompts = client2.send.mock.calls.filter(([msg]) => msg === AST_MESSAGES.REQUEST_TARGET_SELECTION);
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0][1].eligibleCardIds).toContain(selfRemovedEnh.id);
  });

  test("playing an SI Enhancement while another Chronicle item remains queued prepends and executes without deadlocking (Bug B4)", () => {
    const { AST_MESSAGES } = require("../../shared/astConstants");
    const { AbilityResolver } = require("../src/ast/AbilityResolver");
    const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
    const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
    const { room, state, client1, client2, placeCard } = makeBattleRoom();
    room.abilityResolver = new AbilityResolver(room);

    placeCard(
      makeCard({
        id: "h_levi",
        templateId: "-637060769",
        Name: "Levi, the Fierce",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Gold",
        Identifiers: "Son of Jacob",
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );
    const ecEmp = placeCard(
      makeCard({
        id: "ec_emp",
        templateId: "636671963",
        Name: "Emperor Claudius",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Gray",
        Identifiers: "Roman Emperor",
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );
    const rff = placeCard(
      makeCard({
        id: "ge_rff",
        templateId: "350915671",
        Name: "Reserved for Famine",
        Type: "Good Enhancement",
        Alignment: "Good",
        Brigade: "Gold",
        IsCharacter: false,
        controllerId: "p1",
      }),
      ZONES.HAND
    );
    const exiled = placeCard(
      makeCard({
        id: "ee_exiled",
        templateId: "1206330850",
        Name: "Exiled",
        Type: "Evil Enhancement",
        Alignment: "Evil",
        Brigade: "Gray",
        IsCharacter: false,
        controllerId: "p2",
      }),
      ZONES.HAND
    );

    // 1. Alice plays Reserved for Famine -> Reserve triggers Special Initiative
    state.battle.initiativePlayerId = "p1";
    new MoveCardCommand(room, client1).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: rff.id });
    expect(state.battle.specialInitiativePlayerId).toBe("p2");

    // 2. Simulate an extra pending Chronicle item queued behind the paused SI item (exact deadlock condition from AaSy57RzH)
    state.effectChronicle.items.push({
      id: "trailing_queued_item",
      cardId: ecEmp.id,
      templateId: "",
      controllerId: "p2",
      actionType: "BLOCK_RESCUE",
      title: "Trailing Queued Item",
      description: "",
      effectLabel: "",
      resultSummary: "",
      effectStepIndex: -1,
      status: "pending",
      order: 2,
      abilityId: "",
      isOptional: true,
    });
    state.effectChronicle.isResolving = true;
    client2.send.mockClear();

    // 3. Bob plays Exiled in Special Initiative -> MUST prepend ahead of trailing item and prompt immediately!
    new MoveCardCommand(room, client2).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: exiled.id });
    expect(state.effectChronicle.items[0].cardId).toBe(exiled.id);
    expect(state.effectChronicle.priorityPlayerId).toBe("p2");

    const targetPrompts = client2.send.mock.calls.filter(([msg]) => msg === AST_MESSAGES.REQUEST_TARGET_SELECTION);
    expect(targetPrompts).toHaveLength(1);

    // 4. Resolve Exiled's negate + decline optional banish + decline trailing item -> Chronicle drains cleanly
    client2.send.mockClear();
    new SelectTargetCommand(room, client2).execute({
      itemId: targetPrompts[0][1].itemId,
      abilityId: targetPrompts[0][1].abilityId,
      selectedCardIds: [rff.id],
    });

    // Advance through remaining optional items
    for (let guard = 0; guard < 4 && state.effectChronicle.items.length > 0; guard++) {
      const head = state.effectChronicle.items[0];
      new RespondOptionalAbilityCommand(room, client2).execute({ itemId: head.id, accepted: false });
    }
    expect(state.effectChronicle.items).toHaveLength(0);
    expect(state.effectChronicle.isResolving).toBe(false);
    expect(InterruptFrameService.hasOpenFrames(room)).toBe(false);
  });

  test("dual-aligned GE/EE Enhancement with shared-side AST negate (e.g. Evade [L]) is accepted in Special Initiative", () => {
    const { room, state, client2, placeCard, triggerDiscardSi } = makeBattleRoom();
    const attackerEnh = placeCard(
      makeCard({
        id: "ge_src",
        Name: "Attacking Enhancement",
        Type: "GE",
        Alignment: "Good",
        IsEnhancement: true,
        IsCharacter: false,
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );
    const ec = placeCard(
      makeCard({
        id: "ec_target",
        Name: "Gray Blocker",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Gray",
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );
    const evade = placeCard(
      makeCard({
        id: "enh_evade",
        templateId: "-198565245",
        Name: "Evade [L]",
        Type: "GE/EE",
        Alignment: "Good/Evil",
        Brigade: "Clay/White (Black)",
        IsEnhancement: true,
        IsCharacter: false,
        controllerId: "p2",
      }),
      ZONES.HAND
    );

    triggerDiscardSi(attackerEnh, ec, makeDiscardAbility());
    expect(state.battle.specialInitiativePlayerId).toBe("p2");

    client2.send.mockClear();
    new MoveCardCommand(room, client2).execute({
      from: ZONES.HAND,
      to: ZONES.BATTLEFIELD,
      cardId: evade.id,
    });

    const rejectToasts = client2.send.mock.calls.filter(
      ([msg, payload]) => msg === "gameToast" && payload?.message === "Only Enhancements in Special Initiative!"
    );
    expect(rejectToasts).toHaveLength(0);
    expect(evade.zone).toBe(ZONES.BATTLEFIELD);
  });
});

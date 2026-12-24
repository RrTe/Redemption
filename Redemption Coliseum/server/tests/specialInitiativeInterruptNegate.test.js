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
    const resolveSpy = jest.spyOn(room.abilityResolver, "resolve");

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

  test("Undefiled [RR2] recognizes I Am Holy [RR2] (2051444983) in hand as a valid good O.T. enhancement target", () => {
    const { DeckService } = require("../src/services/DeckService");
    const { CardFactory } = require("../src/factories/CardFactory");
    const { CardRepository } = require("../../shared/CardRepository");
    const { AbilityLookup } = require("../src/ast/AbilityLookup");
    const { TargetSelectionService } = require("../src/ast/TargetSelectionService");
    DeckService.initDatabase();

    const { room, p1, placeCard } = makeBattleRoom();
    const whiteHero = placeCard(
      makeCard({
        id: "hero_white",
        Name: "White Hero",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );
    const undefiled = placeCard(
      CardFactory.createCard(CardRepository.getById("1853645427"), "p1", "c_undefiled", ZONES.BATTLEFIELD),
      ZONES.BATTLEFIELD
    );
    const iAmHoly = placeCard(
      CardFactory.createCard(CardRepository.getById("2051444983"), "p1", "c_iamholy", ZONES.HAND),
      ZONES.HAND
    );
    const otherOtEnh = placeCard(
      makeCard({
        id: "ge_ot_other",
        Name: "Other OT White Enh",
        Type: "GE",
        Alignment: "Good",
        Brigade: "White",
        Testament: "OT",
        IsEnhancement: true,
        IsCharacter: false,
        controllerId: "p1",
      }),
      ZONES.HAND
    );
    expect(otherOtEnh.zone).toBe(ZONES.HAND);

    const abilities = AbilityLookup.resolveAbilities("1853645427", { card: undefiled });
    const drawPlayAbility = abilities.find((a) => a.ability_id === "undefiled_draw_play");
    const playEffect = drawPlayAbility.effects.find((e) => e.action === AST_ACTIONS.PLAY);

    const eligible = TargetSelectionService.resolveEligibleTargets(room, p1, playEffect.target, {
      room,
      sourceCard: undefiled,
      actorCard: whiteHero,
      ability: drawPlayAbility,
      actionType: AST_ACTIONS.PLAY,
      effect: playEffect,
    });

    expect(eligible.eligibleCardIds).toContain(iAmHoly.id);
  });

  test("interrupted Enhancement in battle does not reactivate and is discarded when its only matching Hero is withdrawn", () => {
    const { room, p1, p2, placeCard } = makeBattleRoom();
    const whiteHero = placeCard(
      makeCard({
        id: "hero_white",
        Name: "White Hero",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );
    const ecTarget = placeCard(
      makeCard({
        id: "ec_nonhuman",
        Name: "Evil Non-Human",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Crimson",
        IsHuman: false,
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );
    const familyBond = placeCard(
      makeCard({
        id: "ge_family_bond",
        templateId: "-205347743",
        Name: "Family Bond [RR2]",
        Type: "GE",
        Alignment: "Good",
        Brigade: "White",
        IsEnhancement: true,
        IsCharacter: false,
        attachedTo: whiteHero.id,
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );
    const refusedToListen = placeCard(
      makeCard({
        id: "ee_refused",
        templateId: "-184837332",
        Name: "Refused to Listen",
        Type: "EE",
        Alignment: "Evil",
        Brigade: "Crimson",
        IsEnhancement: true,
        IsCharacter: false,
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );

    // 1. Family Bond [RR2] discards Evil Non-Human (recorded in ledger)
    const discardAbility = makeDiscardAbility();
    const discardRes = DiscardHandler.execute({
      room,
      player: p1,
      effect: discardAbility.effects[0],
      item: { id: "item_fb", cardId: familyBond.id, abilityId: "fb_discard" },
      options: { targetCardIds: [ecTarget.id], skipSpecialInitiative: true },
    });
    expect(discardRes.success).toBe(true);
    expect(ecTarget.zone).toBe(ZONES.DISCARD);

    const fbRec = AbilityExecutionLedger.recordExecution(room, {
      cardId: familyBond.id,
      controllerId: "p1",
      abilityId: "fb_discard",
      ability: discardAbility,
      card: familyBond,
      playedInBattle: true,
      defeatingPlayerIds: ["p2"],
      steps: [
        {
          stepIndex: 0,
          action: AST_ACTIONS.DISCARD,
          selectionMode: AST_SELECTION_MODES.AUTOMATIC_ALL,
          effect: discardAbility.effects[0],
          snapshot: discardRes.snapshot,
          reverted: false,
        },
      ],
    });

    // 2. Refused to Listen interrupts the battle (suspends Family Bond) and withdraws White Hero
    const intAbility = makeControlAbility(AST_ACTIONS.INTERRUPT);
    const intRes = InterruptHandler.execute({
      room,
      player: p2,
      card: refusedToListen,
      ability: intAbility,
      effect: intAbility.effects[0],
      item: { id: "item_refused", cardId: refusedToListen.id, abilityId: "refused_interrupt" },
    });
    expect(intRes.success).toBe(true);
    expect(intRes.snapshot.interruptRecord.suspendedExecIds).toContain(fbRec.execId);
    expect(room.cardLookup.get(ecTarget.id).zone).toBe(ZONES.BATTLEFIELD);

    // Withdraw White Hero to Territory (simulating Refused to Listen's paired withdraw effect)
    const bfIdx = room.state.battlefield.findIndex((c) => c.id === whiteHero.id);
    room.state.battlefield.splice(bfIdx, 1);
    whiteHero.zone = ZONES.TERRITORY;
    p1.territory.push(whiteHero);

    // 3. Interrupt frame closes -> Family Bond MUST NOT reactivate and MUST be discarded from battlefield
    const closeRes = InterruptFrameService.closeTopFrame(room);
    expect(closeRes.reactivatedExecIds).not.toContain(fbRec.execId);
    expect(closeRes.skippedExecIds).toEqual(
      expect.arrayContaining([expect.objectContaining({ execId: fbRec.execId, reason: "NO_USABLE_CHARACTER_IN_BATTLE" })])
    );
    expect(room.cardLookup.get(ecTarget.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(room.cardLookup.get(familyBond.id).zone).toBe(ZONES.DISCARD);
    expect(p1.discard.some((c) => c.id === familyBond.id)).toBe(true);
  });

  test("paused SI Enhancement removal does not resume and is discarded if its only matching Hero is withdrawn", () => {
    const { room, p1, p2, placeCard, triggerDiscardSi } = makeBattleRoom();
    const { AbilityResolver } = require("../src/ast/AbilityResolver");
    room.abilityResolver = new AbilityResolver(room);
    const resolveSpy = jest.spyOn(room.abilityResolver, "resolve");

    const whiteHero = placeCard(
      makeCard({
        id: "hero_white_si",
        Name: "White Hero",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );
    const ecTarget = placeCard(
      makeCard({
        id: "ec_si_target",
        Name: "Crimson Blocker",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Crimson",
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );
    const familyBond = placeCard(
      makeCard({
        id: "ge_fb_si",
        Name: "Family Bond [RR2]",
        Type: "GE",
        Alignment: "Good",
        Brigade: "White",
        IsEnhancement: true,
        IsCharacter: false,
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );

    const refusedToListen = placeCard(
      makeCard({
        id: "ee_refused_si",
        Name: "Refused to Listen",
        Type: "Evil Enhancement",
        Alignment: "Evil",
        Brigade: "Crimson",
        IsEnhancement: true,
        IsCharacter: false,
        controllerId: "p2",
        _testAbilities: [makeControlAbility(AST_ACTIONS.INTERRUPT)],
      }),
      ZONES.BATTLEFIELD
    );

    triggerDiscardSi(familyBond, ecTarget, makeDiscardAbility());
    SpecialInitiativeService.consumeSpecialInitiativeOnPlay(room, p2, refusedToListen);

    const intAb = refusedToListen._testAbilities[0];
    const intRes = InterruptHandler.execute({
      room,
      player: p2,
      card: refusedToListen,
      ability: intAb,
      effect: intAb.effects[0],
      item: { id: "it_refused_si", cardId: refusedToListen.id },
    });
    expect(intRes.success).toBe(true);
    expect(intRes.snapshot.interruptRecord.frameId).toBeTruthy();

    // Withdraw White Hero to Territory before frame closes
    const bfIdx = room.state.battlefield.findIndex((c) => c.id === whiteHero.id);
    room.state.battlefield.splice(bfIdx, 1);
    whiteHero.zone = ZONES.TERRITORY;
    p1.territory.push(whiteHero);

    InterruptFrameService.closeTopFrame(room);
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(ecTarget.zone).toBe(ZONES.BATTLEFIELD);
    expect(familyBond.zone).toBe(ZONES.DISCARD);
    expect(p1.discard.some((c) => c.id === familyBond.id)).toBe(true);
  });

  test("Undefiled [RR2] played in SI offers I Am Holy [RR2], plays its GE/Good side, and keeps ITB frame open until I Am Holy resolves", () => {
    const { DeckService } = require("../src/services/DeckService");
    const { CardFactory } = require("../src/factories/CardFactory");
    const { CardRepository } = require("../../shared/CardRepository");
    const { AbilityResolver } = require("../src/ast/AbilityResolver");
    const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
    const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
    const { AST_MESSAGES } = require("../../shared/astConstants");
    DeckService.initDatabase();

    const { room, state, p1, p2, client1, placeCard, triggerDiscardSi } = makeBattleRoom();
    room.abilityResolver = new AbilityResolver(room);

    const asaph = placeCard(
      CardFactory.createCard(CardRepository.getById("1180531620"), "p1", "c_asaph", ZONES.BATTLEFIELD),
      ZONES.BATTLEFIELD
    );
    const evilBlocker = placeCard(
      makeCard({
        id: "ec_blocker",
        Name: "Crimson Blocker",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Crimson",
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );
    const evilRemovalEnh = placeCard(
      makeCard({
        id: "ee_removal",
        Name: "Evil Removal",
        Type: "EE",
        Alignment: "Evil",
        Brigade: "Crimson",
        IsEnhancement: true,
        IsCharacter: false,
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );
    const undefiled = placeCard(
      CardFactory.createCard(CardRepository.getById("1853645427"), "p1", "c_undefiled", ZONES.HAND),
      ZONES.HAND
    );
    const iAmHoly = placeCard(
      CardFactory.createCard(CardRepository.getById("2051444983"), "p1", "c_iamholy", ZONES.HAND),
      ZONES.HAND
    );
    const otherOtEnh = placeCard(
      makeCard({
        id: "ge_ot_other",
        Name: "Other OT White Enh",
        Type: "GE",
        Alignment: "Good",
        Brigade: "White",
        Testament: "OT",
        IsEnhancement: true,
        IsCharacter: false,
        controllerId: "p1",
      }),
      ZONES.HAND
    );
    expect(otherOtEnh.zone).toBe(ZONES.HAND);
    const deckCard = placeCard(
      makeCard({
        id: "c_deck1",
        Name: "Drawn Card",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        controllerId: "p1",
      }),
      ZONES.DECK
    );
    expect(deckCard.zone).toBe(ZONES.DECK);

    // 1. Opponent triggers SI against Asaph (p1 gets SI)
    triggerDiscardSi(evilRemovalEnh, asaph, makeDiscardAbility());
    expect(state.battle.specialInitiativePlayerId).toBe("p1");

    // 2. P1 plays Undefiled [RR2] in SI -> Interrupts battle, opens ITB frame, prompts optional draw+play
    client1.send.mockClear();
    new MoveCardCommand(room, client1).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: undefiled.id });
    expect(undefiled.zone).toBe(ZONES.BATTLEFIELD);
    expect(InterruptFrameService.hasOpenFrames(room)).toBe(true);

    const optPrompts = client1.send.mock.calls.filter(([msg]) => msg === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(optPrompts.length).toBeGreaterThanOrEqual(1);

    // 3. P1 accepts Undefiled's optional draw+play choice -> draws 1 and prompts target selection with I Am Holy [RR2]
    client1.send.mockClear();
    const chosenId = optPrompts[0][1].choices?.[0]?.abilityId || "undefiled_draw_play";
    new RespondOptionalAbilityCommand(room, client1).execute({
      itemId: optPrompts[0][1].itemId,
      accepted: true,
      chosenAbilityId: chosenId,
    });
    expect(p1.hand.some((c) => c.id === deckCard.id)).toBe(true);

    const targetPrompts = client1.send.mock.calls.filter(([msg]) => msg === AST_MESSAGES.REQUEST_TARGET_SELECTION);
    expect(targetPrompts).toHaveLength(1);
    expect(targetPrompts[0][1].eligibleCardIds).toContain(iAmHoly.id);
    // ITB frame must still be open while awaiting play target selection
    expect(InterruptFrameService.hasOpenFrames(room)).toBe(true);

    // 4. P1 selects I Am Holy [RR2] -> plays its GE/Good side into battle, discards evil cards in battle, and closes ITB frame only after I Am Holy settles
    client1.send.mockClear();
    new SelectTargetCommand(room, client1).execute({
      itemId: targetPrompts[0][1].itemId,
      abilityId: targetPrompts[0][1].abilityId,
      selectedCardIds: [iAmHoly.id],
    });

    expect(iAmHoly.zone).toBe(ZONES.BATTLEFIELD);
    expect(iAmHoly.inGameType).toBe("GE");
    expect(iAmHoly.inGameAlignment).toBe("Good");
    // I Am Holy's ab_1_discard prompts optional confirmation while ITB frame remains open
    expect(InterruptFrameService.hasOpenFrames(room)).toBe(true);
    const holyOpt = client1.send.mock.calls.find(([msg]) => msg === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(holyOpt).toBeTruthy();

    // P1 confirms I Am Holy -> triggers SI for p2 while ITB frame remains open
    new RespondOptionalAbilityCommand(room, client1).execute({
      itemId: holyOpt[1].itemId,
      accepted: true,
    });
    expect(state.battle.specialInitiativePlayerId).toBe("p2");
    expect(InterruptFrameService.hasOpenFrames(room)).toBe(true);

    // P2 passes SI -> I Am Holy discards evil cards in battle and ITB frame closes only now
    SpecialInitiativeService.resolveSpecialInitiativePass(room, p2);
    expect(evilBlocker.zone).toBe(ZONES.DISCARD);
    expect(evilRemovalEnh.zone).toBe(ZONES.DISCARD);
    expect(asaph.zone).toBe(ZONES.BATTLEFIELD);
    expect(state.effectChronicle.items).toHaveLength(0);
    expect(InterruptFrameService.hasOpenFrames(room)).toBe(false);
  });

  test("dynamic protect aura (actions: [negate]) applies to newly entered cards, blocks opponent interrupt too, and leaves prevent-only unaffected", () => {
    const { EXECUTION_STATUS } = require("../src/services/AbilityExecutionLedger");
    const { ImmunityHandler } = require("../src/ast/handlers/ImmunityHandler");
    const { ProtectionService } = require("../../shared/rules/ProtectionService");
    const { AbilityControlHelper } = require("../src/ast/handlers/AbilityControlHelper");
    const { StaticAbilityService } = require("../src/services/StaticAbilityService");
    const { room, p1, p2, placeCard } = makeBattleRoom();

    const sounders = placeCard(
      makeCard({
        id: "h_sounders",
        Name: "Seven Trumpet Sounders",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        controllerId: "p1",
      }),
      ZONES.TERRITORY
    );
    const oppNegator = placeCard(
      makeCard({
        id: "ee_neg",
        Name: "Opponent Negate",
        Type: "EE",
        Alignment: "Evil",
        IsEnhancement: true,
        IsCharacter: false,
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );
    const ownInterrupter = placeCard(
      makeCard({
        id: "ge_int",
        Name: "Own Interrupt",
        Type: "GE",
        Alignment: "Good",
        IsEnhancement: true,
        IsCharacter: false,
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );

    const protectAbility = {
      ability_id: "seven_trumpet_protect_negation",
      activation_mode: "static",
      effects: [
        {
          action: AST_ACTIONS.PROTECT,
          effect_type: "ongoing",
          duration: "permanent",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "both",
            scope: ["in_play", "battle"],
            target_type: "card",
            card_titles: ["Trumpet"],
          },
          protection_filter: { actions: [AST_ACTIONS.NEGATE] },
        },
      ],
    };

    const res = ImmunityHandler.execute({
      room,
      player: p1,
      effect: protectAbility.effects[0],
      ability: protectAbility,
      item: { cardId: sounders.id },
    });
    expect(res.success).toBe(true);
    expect(res.snapshot.isDynamicAura).toBe(true);

    const auraRec = AbilityExecutionLedger.recordExecution(room, {
      cardId: sounders.id,
      controllerId: p1.sessionId,
      ability: protectAbility,
      isOngoing: true,
      snapshots: [res.snapshot],
    });

    // Newly entered matching card (after ImmunityHandler already ran) dynamically inherits protection
    const newTrumpet = placeCard(
      makeCard({
        id: "ge_trumpet_late",
        Name: "First Trumpet",
        Type: "GE",
        Alignment: "Good",
        IsEnhancement: true,
        IsCharacter: false,
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );
    const newTrumpetRec = AbilityExecutionLedger.recordExecution(room, {
      cardId: newTrumpet.id,
      controllerId: p1.sessionId,
      ability: { ability_id: "trumpet_ab", effects: [{ action: AST_ACTIONS.DRAW }] },
      snapshots: [{ action: AST_ACTIONS.DRAW, cardId: newTrumpet.id }],
    });

    expect(ProtectionService.isProtected(newTrumpet, oppNegator, AST_ACTIONS.NEGATE, { room })).toBe(true);
    expect(ProtectionService.isProtected(newTrumpet, oppNegator, AST_ACTIONS.INTERRUPT, { room })).toBe(true);
    // Own interrupt is not blocked by negate-only protection
    expect(ProtectionService.isProtected(newTrumpet, ownInterrupter, AST_ACTIONS.INTERRUPT, { room })).toBe(false);

    const negCheck = AbilityControlHelper.filterAffectableRecords(room, oppNegator, null, AST_ACTIONS.NEGATE, [newTrumpetRec]);
    expect(negCheck.affectable).toHaveLength(0);
    const intCheck = AbilityControlHelper.filterAffectableRecords(room, oppNegator, null, AST_ACTIONS.INTERRUPT, [newTrumpetRec]);
    expect(intCheck.affectable).toHaveLength(0);

    // When protector leaves play, dynamic protection ends immediately
    StaticAbilityService.deactivateForCard(room, sounders);
    expect(auraRec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(ProtectionService.isProtected(newTrumpet, oppNegator, AST_ACTIONS.NEGATE, { room })).toBe(false);

    // Prevent-only protection does NOT block negate or interrupt
    const preventOnly = placeCard(
      makeCard({
        id: "h_prev_only",
        Name: "Prevent Only Hero",
        Type: "Hero",
        Alignment: "Good",
        isProtected: true,
        _protection: { actions: ["prevent"] },
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );
    expect(ProtectionService.isProtected(preventOnly, oppNegator, AST_ACTIONS.NEGATE, { room })).toBe(false);
    expect(ProtectionService.isProtected(preventOnly, oppNegator, AST_ACTIONS.INTERRUPT, { room })).toBe(false);
  });

  test("Dominant battle negate (Son of God pattern) negates evil battle-entry records without removing cards from battlefield or ending battle", () => {
    const { EXECUTION_STATUS } = require("../src/services/AbilityExecutionLedger");
    const { NegateHandler } = require("../src/ast/handlers/NegateHandler");
    const { ChronicleRollbackService } = require("../src/services/ChronicleRollbackService");
    const { room, state, p1, p2, placeCard } = makeBattleRoom();

    const hero = placeCard(
      makeCard({
        id: "h_sog_atk",
        Name: "Good Hero",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );
    const evilEc = placeCard(
      makeCard({
        id: "ec_banded",
        Name: "Banded Evil Character",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );
    const sonOfGod = placeCard(
      makeCard({
        id: "dom_sog_card",
        Name: "Son of God",
        Type: "Dominant",
        Alignment: "Good",
        IsDominant: true,
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );
    state.battle.rescueAttemptOccurred = true;
    state.battle.blockOccurred = true;

    const ecEntryRec = AbilityExecutionLedger.recordExecution(room, {
      cardId: evilEc.id,
      controllerId: p2.sessionId,
      playedInBattle: true,
      ability: { ability_id: "ec_band_ab", effects: [{ action: AST_ACTIONS.ADD_TO_BATTLE }] },
      snapshots: [
        {
          action: AST_ACTIONS.ADD_TO_BATTLE,
          cardId: evilEc.id,
          movedCards: [{ cardId: evilEc.id, fromZone: ZONES.TERRITORY, toZone: ZONES.BATTLEFIELD, ownerId: p2.sessionId }],
        },
      ],
    });

    const tx = ChronicleRollbackService.beginTransaction(room, { command: "TestSogNegate" });
    const negRes = NegateHandler.execute({
      room,
      player: p1,
      card: sonOfGod,
      item: { cardId: sonOfGod.id },
      effect: {
        action: AST_ACTIONS.NEGATE,
        effect_type: "instant",
        duration: "instant",
        target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "both", scope: ["battle"] },
      },
    });
    ChronicleRollbackService.endTransaction(room, tx);

    expect(negRes.success).toBe(true);
    expect(ecEntryRec.status).toBe(EXECUTION_STATUS.NEGATED);
    // Evil character stays on battlefield and battle continues
    expect(evilEc.zone).toBe(ZONES.BATTLEFIELD);
    expect(hero.zone).toBe(ZONES.BATTLEFIELD);
    expect(state.battle.rescueAttemptOccurred).toBe(true);

    // Undo restores the negated ledger record status cleanly
    ChronicleRollbackService.rollbackTransaction(room, tx, p1);
    expect(ecEntryRec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(evilEc.zone).toBe(ZONES.BATTLEFIELD);
  });

  test("ongoing until_end_of_phase battle negate (Amazing Faith pattern) suppresses newly entering evil cards on BattleService.onCardEnteredBattle", () => {
    const { EXECUTION_STATUS } = require("../src/services/AbilityExecutionLedger");
    const { NegateSuppressionService } = require("../src/services/NegateSuppressionService");
    const { BattleService } = require("../src/services/BattleService");
    const { ChronicleRollbackService } = require("../src/services/ChronicleRollbackService");
    const { room, state, p1, p2, placeCard } = makeBattleRoom();

    const amazingFaith = placeCard(
      makeCard({
        id: "ge_amazing_faith",
        Name: "Amazing Faith (GoC)",
        Type: "GE",
        Alignment: "Good",
        IsEnhancement: true,
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );

    const sup = NegateSuppressionService.registerSuppression(room, {
      sourceCard: amazingFaith,
      controllerId: p1.sessionId,
      effect: {
        action: AST_ACTIONS.NEGATE,
        effect_type: "ongoing",
        duration: "until_end_of_phase",
        target: {
          selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
          zone_owner: "both",
          scope: ["battle"],
          alignment: "evil",
        },
      },
    });
    expect(sup).toBeTruthy();

    // Evil Character starts in territory with an active static/ongoing ability, then enters battle
    const evilEc = placeCard(
      makeCard({
        id: "ec_late_static",
        Name: "Evil Static Guard",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
        controllerId: "p2",
      }),
      ZONES.TERRITORY
    );
    const ecStaticRec = AbilityExecutionLedger.recordExecution(room, {
      cardId: evilEc.id,
      controllerId: p2.sessionId,
      isOngoing: true,
      status: EXECUTION_STATUS.ACTIVE,
      ability: { ability_id: "ec_static_buff", activation_mode: "static", effects: [{ action: AST_ACTIONS.MODIFY_STATS }] },
      snapshots: [{ action: AST_ACTIONS.MODIFY_STATS, cardId: evilEc.id, modifications: [] }],
    });

    // Move evil EC to battlefield and trigger onCardEnteredBattle inside an undo tx
    p2.territory.splice(p2.territory.indexOf(evilEc), 1);
    evilEc.zone = ZONES.BATTLEFIELD;
    state.battlefield.push(evilEc);

    const tx = ChronicleRollbackService.beginTransaction(room, { command: "TestEcEntry" });
    BattleService.onCardEnteredBattle(room, p2, evilEc, ZONES.BATTLEFIELD, { fromZone: ZONES.TERRITORY });
    ChronicleRollbackService.endTransaction(room, tx);

    expect(ecStaticRec.status).toBe(EXECUTION_STATUS.SUSPENDED);
    expect(sup.suppressedExecIds).toContain(ecStaticRec.execId);

    // Undo restores the suspended ongoing record
    ChronicleRollbackService.rollbackTransaction(room, tx, p2);
    expect(ecStaticRec.status).toBe(EXECUTION_STATUS.ACTIVE);
    expect(sup.suppressedExecIds).not.toContain(ecStaticRec.execId);
  });

  test("SI cost self-discard Enhancement (Goliath's Spear [L] pattern) negated and discarded by chained_target with zone_owner controller (Consecration [K] pattern)", () => {
    const { room, state, p1, p2, placeCard } = makeBattleRoom();
    const { AbilityLookup } = require("../src/ast/AbilityLookup");
    const { AbilityResolver } = require("../src/ast/AbilityResolver");
    const { EffectChronicleService } = require("../src/services/EffectChronicleService");
    const { ActionType } = require("../../shared/actions");
    room.abilityResolver = new AbilityResolver(room);

    const hero = placeCard(
      makeCard({ id: "h_si_cost", Name: "David", Type: "Hero", Alignment: "Good", Brigade: "Gold", controllerId: "p1" }),
      ZONES.BATTLEFIELD
    );
    const ec = placeCard(
      makeCard({ id: "ec_si_cost", Name: "Goliath", Type: "Evil Character", Alignment: "Evil", Brigade: "Brown", controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );
    const spear = placeCard(
      makeCard({
        id: "ee_spear",
        templateId: "tpl_test_spear",
        Name: "Goliath's Spear [L]",
        Type: "EE",
        Alignment: "Evil",
        Brigade: "Brown",
        Class: "Weapon",
        IsCharacter: false,
        IsEnhancement: true,
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );
    const consecration = placeCard(
      makeCard({
        id: "ge_consecration",
        templateId: "tpl_test_consecration",
        Name: "Consecration [K]",
        Type: "GE",
        Alignment: "Good",
        Brigade: "Gold",
        IsCharacter: false,
        IsEnhancement: true,
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );

    const spearCostAbility = {
      ability_id: "ab_spear_cost_discard",
      is_optional: false,
      costs: [
        {
          step: 1,
          action: AST_ACTIONS.DISCARD,
          effect_type: AST_EFFECT_TYPES.INSTANT,
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF,
            zone_owner: "controller",
            scope: ["in_play", "set_aside"],
            target_type: "card",
            count: { fixed_value: 1 },
          },
          destination: "discard_pile",
        },
      ],
      effects: [
        {
          step: 2,
          action: AST_ACTIONS.DISCARD,
          effect_type: AST_EFFECT_TYPES.INSTANT,
          dependency: "if_you_do",
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: "either",
            scope: ["in_play", "set_aside"],
            target_type: "hero",
            alignment: "good",
            count: { fixed_value: 1 },
          },
          destination: "discard_pile",
        },
      ],
    };
    const consecrationAbility = {
      ability_id: "ab_consecration_negate_discard",
      is_optional: false,
      effects: [
        {
          step: 1,
          action: AST_ACTIONS.NEGATE,
          effect_type: AST_EFFECT_TYPES.INSTANT,
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: "either",
            scope: ["in_play", "set_aside"],
            target_type: "enhancement",
            alignment: "evil",
            count: { fixed_value: 1 },
          },
        },
        {
          step: 2,
          action: AST_ACTIONS.DISCARD,
          effect_type: AST_EFFECT_TYPES.INSTANT,
          dependency: "if_previous_successful",
          target: {
            selection_mode: AST_SELECTION_MODES.CHAINED_TARGET,
            zone_owner: "controller",
            scope: ["in_play", "set_aside"],
            ref_step: 1,
          },
          destination: "discard_pile",
        },
      ],
    };

    const hasLogicSpy = jest.spyOn(AbilityLookup, "hasLogic").mockImplementation(
      (id) => id === "tpl_test_spear" || id === "tpl_test_consecration"
    );
    const resolveSpy = jest.spyOn(AbilityLookup, "resolveAbilities").mockImplementation((id) => {
      if (id === "tpl_test_spear") return [spearCostAbility];
      if (id === "tpl_test_consecration") return [consecrationAbility];
      return [];
    });

    try {
      // 1. P2 plays Goliath's Spear: Step 0 (cost self-discard) moves Spear battlefield -> discard
      EffectChronicleService.enqueueCards(
        room,
        [
          { card: spear, abilityId: spearCostAbility.ability_id, effectStepIndex: 0, abilityGroupId: "grp_spear" },
          { card: spear, abilityId: spearCostAbility.ability_id, effectStepIndex: 1, abilityGroupId: "grp_spear" },
        ],
        p2.sessionId,
        ActionType.PLAY_EVIL_ENHANCEMENT,
        { autoExecute: false }
      );
      EffectChronicleService.executeItem(room, room.clients[1], state.effectChronicle.items[0].id, { accepted: true });
      expect(spear.zone).toBe(ZONES.DISCARD);

      // Step 1 (discard Hero) triggers Special Initiative for P1
      const step1Res = EffectChronicleService.executeItem(
        room,
        room.clients[1],
        state.effectChronicle.items[0].id,
        { accepted: true, targetCardIds: [hero.id] }
      );
      expect(step1Res.awaitingSpecialInitiative).toBe(true);
      expect(state.battle.specialInitiativePlayerId).toBe(p1.sessionId);

      // 2. P1 plays Consecration in Special Initiative: Step 1 negates Spear (returns it to battlefield),
      // Step 2 chained_target discard (with zone_owner: "controller") MUST still find Spear on P2's battlefield and discard it!
      SpecialInitiativeService.consumeSpecialInitiativeOnPlay(room, p1, consecration);
      const logs = [];
      room.broadcastGameLog = (m) => logs.push(m);

      EffectChronicleService.enqueueCards(
        room,
        [
          { card: consecration, abilityId: consecrationAbility.ability_id, effectStepIndex: 0, abilityGroupId: "grp_cons" },
          { card: consecration, abilityId: consecrationAbility.ability_id, effectStepIndex: 1, abilityGroupId: "grp_cons" },
        ],
        p1.sessionId,
        ActionType.PLAY_GOOD_ENHANCEMENT,
        { autoExecute: false }
      );

      const negRes = EffectChronicleService.executeItem(
        room,
        room.clients[0],
        state.effectChronicle.items[0].id,
        { accepted: true, targetCardIds: [spear.id] }
      );
      expect(negRes.astResult.handled).toBe(true);
      expect(spear.zone).toBe(ZONES.DISCARD);
      expect(hero.zone).toBe(ZONES.BATTLEFIELD);
      expect(ec.zone).toBe(ZONES.BATTLEFIELD);
      expect(logs.some((l) => l.includes("finds no eligible targets to discard"))).toBe(false);
    } finally {
      hasLogicSpy.mockRestore();
      resolveSpy.mockRestore();
    }
  });

  test("3-level real-card Negate chain (Egyptian Spear [K] -> Observe the Sabbath [L] -> Moses kills Egyptian [K]) restores paused SI, supports Undo, and resolves on SI Pass", () => {
    const { AST_MESSAGES } = require("../../shared/astConstants");
    const { DeckService } = require("../src/services/DeckService");
    const { CardFactory } = require("../src/factories/CardFactory");
    const { CardRepository } = require("../../shared/CardRepository");
    const { EffectChronicleState } = require("../src/state/EffectChronicleState");
    const { AbilityResolver } = require("../src/ast/AbilityResolver");
    const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
    const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
    DeckService.initDatabase();

    const { room, state, p1, p2, client1, client2, placeCard } = makeBattleRoom();
    // Use real Colyseus ArraySchema EffectChronicleState to guard against ArraySchema.unshift bugs
    state.effectChronicle = new EffectChronicleState();
    room.abilityResolver = new AbilityResolver(room);

    const battleHero = placeCard(
      makeCard({ id: "c_hero_bf", Name: "Clay Hero", Type: "Hero", Alignment: "Good", Brigade: "Clay/Gold", controllerId: "p1" }),
      ZONES.BATTLEFIELD
    );
    // Second Hero in territory ensures advanceChronicle would mis-prompt if SI pause guard were missing
    const territoryHero = placeCard(
      makeCard({ id: "c_hero_terr", Name: "Backup Hero", Type: "Hero", Alignment: "Good", Brigade: "White", controllerId: "p1" }),
      ZONES.TERRITORY
    );
    expect(territoryHero.zone).toBe(ZONES.TERRITORY);

    const ec = placeCard(
      makeCard({ id: "c_ec_bf", Name: "Egyptian Guard", Type: "Evil Character", Alignment: "Evil", Brigade: "Pale Green/Black", controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );

    const spear = placeCard(
      CardFactory.createCard(CardRepository.getById("798028487"), "p2", "c_spear", ZONES.HAND),
      ZONES.HAND
    );
    const observeSabbath = placeCard(
      CardFactory.createCard(CardRepository.getById("-1026982067"), "p1", "c_ots", ZONES.HAND),
      ZONES.HAND
    );
    const mosesKills = placeCard(
      CardFactory.createCard(CardRepository.getById("518143325"), "p2", "c_moses", ZONES.HAND),
      ZONES.HAND
    );
    const evilInHand = placeCard(
      CardFactory.createCard(CardRepository.getById("-1753313773"), "p2", "c_evil_hand", ZONES.HAND),
      ZONES.HAND
    );
    battleHero.Brigade = "Clay/Gold";
    battleHero.inGameBrigade = "Clay/Gold";
    ec.Brigade = "Pale Green/Black";
    ec.inGameBrigade = "Pale Green/Black";

    const live = (c) => room.cardLookup.get(c.id);

    // 1. P2 plays Egyptian Spear [K] -> accepts Cost (self-discard) -> selects battleHero -> triggers SI for P1
    state.battle.initiativePlayerId = "p2";
    client2.send.mockClear();
    new MoveCardCommand(room, client2).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: spear.id });
    const optSpear = client2.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(optSpear).toBeTruthy();

    client2.send.mockClear();
    new RespondOptionalAbilityCommand(room, client2).execute({ itemId: optSpear[1].itemId, accepted: true });
    expect(live(spear).zone).toBe(ZONES.DISCARD);

    const selSpearTarget = client2.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
    expect(selSpearTarget).toBeTruthy();
    new SelectTargetCommand(room, client2).execute({
      itemId: selSpearTarget[1].itemId,
      abilityId: selSpearTarget[1].abilityId,
      selectedCardIds: [battleHero.id],
    });
    expect(state.battle.specialInitiativePlayerId).toBe("p1");
    expect(live(battleHero).zone).toBe(ZONES.BATTLEFIELD);

    // 2. P1 plays Observe the Sabbath [L] in SI -> target picker MUST include self-discarded Egyptian Spear alongside EC
    client1.send.mockClear();
    client2.send.mockClear();
    new MoveCardCommand(room, client1).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: observeSabbath.id });
    expect(live(observeSabbath).zone).toBe(ZONES.BATTLEFIELD);
    const selOtsNeg = client1.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
    expect(selOtsNeg).toBeTruthy();
    expect(selOtsNeg[1].eligibleCardIds).toContain(spear.id);

    client2.send.mockClear();
    new SelectTargetCommand(room, client1).execute({
      itemId: selOtsNeg[1].itemId,
      abilityId: selOtsNeg[1].abilityId,
      selectedCardIds: [spear.id],
    });
    expect(live(spear).zone).toBe(ZONES.BATTLEFIELD);
    expect(live(spear).isNegated).toBe(true);

    // Step 2 of Observe the Sabbath: opponent (P2) topdecks an evil card from hand
    const selOtsTop = client2.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
    expect(selOtsTop).toBeTruthy();
    new SelectTargetCommand(room, client2).execute({
      itemId: selOtsTop[1].itemId,
      abilityId: selOtsTop[1].abilityId,
      selectedCardIds: [evilInHand.id],
    });
    expect(live(evilInHand).zone).toBe(ZONES.DECK);
    expect(state.effectChronicle.items).toHaveLength(0);

    // 3. P2 plays Moses kills Egyptian [K] -> chooses negate_good_enhancement -> targets Observe the Sabbath [L]
    state.battle.initiativePlayerId = "p2";
    client2.send.mockClear();
    new MoveCardCommand(room, client2).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: mosesKills.id });
    const choiceMoses = client2.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(choiceMoses).toBeTruthy();

    client2.send.mockClear();
    new RespondOptionalAbilityCommand(room, client2).execute({
      itemId: choiceMoses[1].itemId,
      accepted: true,
      chosenAbilityId: "negate_good_enhancement",
    });
    const selMoses = client2.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
    expect(selMoses).toBeTruthy();
    expect(selMoses[1].eligibleCardIds).toContain(observeSabbath.id);

    client2.send.mockClear();
    const mosesSelectCmd = new SelectTargetCommand(room, client2);
    mosesSelectCmd.execute({
      itemId: selMoses[1].itemId,
      abilityId: selMoses[1].abilityId,
      selectedCardIds: [observeSabbath.id],
    });

    // Verify Depth 3 restoration: OtS topdeck undone, Spear cost re-paid, SI re-triggered for P1 without mis-prompting P2
    expect(live(evilInHand).zone).toBe(ZONES.HAND);
    expect(live(spear).zone).toBe(ZONES.DISCARD);
    expect(live(spear).isNegated).toBe(false);
    expect(live(observeSabbath).isNegated).toBe(true);
    expect(live(battleHero).zone).toBe(ZONES.BATTLEFIELD);
    expect(state.battle.specialInitiativePlayerId).toBe("p1");
    expect(state.effectChronicle.priorityPlayerId).toBe("p1");
    expect(state.effectChronicle.isResolving).toBe(true);
    expect(state.effectChronicle.items).toHaveLength(1);
    expect(state.effectChronicle.items[0].pendingSpecialInitiative).toBeTruthy();
    expect(client2.send.mock.calls.filter(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION)).toHaveLength(0);

    // 4. Undo Moses kills Egyptian target selection -> restores Depth 2 state atomically (including OtS topdeck!)
    mosesSelectCmd.undo();
    expect(live(evilInHand).zone).toBe(ZONES.DECK);
    expect(live(spear).zone).toBe(ZONES.BATTLEFIELD);
    expect(live(spear).isNegated).toBe(true);
    expect(live(observeSabbath).isNegated).toBe(false);
    expect(state.battle.specialInitiativePlayerId).toBe("");
    expect(state.effectChronicle.items[0].cardId).toBe(mosesKills.id);

    // 5. Re-execute Moses kills Egyptian -> SI re-triggers again -> P1 passes SI -> battleHero is discarded!
    new SelectTargetCommand(room, client2).execute({
      itemId: state.effectChronicle.items[0].id,
      abilityId: "negate_good_enhancement",
      selectedCardIds: [observeSabbath.id],
    });
    expect(state.battle.specialInitiativePlayerId).toBe("p1");

    SpecialInitiativeService.resolveSpecialInitiativePass(room, p1);
    expect(live(battleHero).zone).toBe(ZONES.DISCARD);
    expect(state.battle.specialInitiativePlayerId).toBe("");
    expect(state.effectChronicle.items).toHaveLength(0);
    expect(state.effectChronicle.isResolving).toBe(false);
  });

  test("4-level & 5-level Negate chain with Special Initiative and Undo toggles Spear/OtS/Moses cleanly at every depth", () => {
    const { AST_MESSAGES } = require("../../shared/astConstants");
    const { DeckService } = require("../src/services/DeckService");
    const { CardFactory } = require("../src/factories/CardFactory");
    const { CardRepository } = require("../../shared/CardRepository");
    const { EffectChronicleState } = require("../src/state/EffectChronicleState");
    const { AbilityResolver } = require("../src/ast/AbilityResolver");
    const { AbilityLookup } = require("../src/ast/AbilityLookup");
    const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
    const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
    DeckService.initDatabase();

    const { room, state, client1, client2, placeCard } = makeBattleRoom();
    state.effectChronicle = new EffectChronicleState();
    room.abilityResolver = new AbilityResolver(room);

    const battleHero = placeCard(
      makeCard({ id: "c_hero_4", Name: "Clay Hero 4", Type: "Hero", Alignment: "Good", Brigade: "Clay/Gold", controllerId: "p1" }),
      ZONES.BATTLEFIELD
    );
    const ec = placeCard(
      makeCard({ id: "c_ec_4", Name: "Egyptian Guard 4", Type: "Evil Character", Alignment: "Evil", Brigade: "Pale Green/Black", controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );

    const spear = placeCard(
      CardFactory.createCard(CardRepository.getById("798028487"), "p2", "c_spear_4", ZONES.HAND),
      ZONES.HAND
    );
    const observeSabbath = placeCard(
      CardFactory.createCard(CardRepository.getById("-1026982067"), "p1", "c_ots_4", ZONES.HAND),
      ZONES.HAND
    );
    const mosesKills = placeCard(
      CardFactory.createCard(CardRepository.getById("518143325"), "p2", "c_moses_4", ZONES.HAND),
      ZONES.HAND
    );
    const evilInHand = placeCard(
      CardFactory.createCard(CardRepository.getById("-1753313773"), "p2", "c_evil_hand_4", ZONES.HAND),
      ZONES.HAND
    );
    battleHero.Brigade = "Clay/Gold";
    battleHero.inGameBrigade = "Clay/Gold";
    ec.Brigade = "Pale Green/Black";
    ec.inGameBrigade = "Pale Green/Black";
    const counter4Good = placeCard(
      makeCard({
        id: "c_counter4",
        templateId: "tpl_counter4_good",
        Name: "Good Counter Negate 4",
        Type: "GE",
        Alignment: "Good",
        Brigade: "Gold",
        IsEnhancement: true,
        IsCharacter: false,
        controllerId: "p1",
      }),
      ZONES.HAND
    );
    const counter5Evil = placeCard(
      makeCard({
        id: "c_counter5",
        templateId: "tpl_counter5_evil",
        Name: "Evil Counter Negate 5",
        Type: "EE",
        Alignment: "Evil",
        Brigade: "Black",
        IsEnhancement: true,
        IsCharacter: false,
        controllerId: "p2",
      }),
      ZONES.HAND
    );

    const counter4Ab = {
      ability_id: "ab_counter4_negate_evil",
      activation_mode: "immediate",
      is_optional: false,
      effects: [
        {
          step: 1,
          action: AST_ACTIONS.NEGATE,
          effect_type: AST_EFFECT_TYPES.INSTANT,
          duration: "instant",
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: "both",
            scope: ["in_play", "set_aside"],
            target_type: "enhancement",
            alignment: "evil",
            count: { fixed_value: 1 },
          },
        },
      ],
    };
    const counter5Ab = {
      ability_id: "ab_counter5_negate_good",
      activation_mode: "immediate",
      is_optional: false,
      effects: [
        {
          step: 1,
          action: AST_ACTIONS.NEGATE,
          effect_type: AST_EFFECT_TYPES.INSTANT,
          duration: "instant",
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: "both",
            scope: ["in_play", "set_aside"],
            target_type: "enhancement",
            alignment: "good",
            count: { fixed_value: 1 },
          },
        },
      ],
    };

    const origHasLogic = AbilityLookup.hasLogic.bind(AbilityLookup);
    const origResolve = AbilityLookup.resolveAbilities.bind(AbilityLookup);
    const hasLogicSpy = jest.spyOn(AbilityLookup, "hasLogic").mockImplementation((id) =>
      id === "tpl_counter4_good" || id === "tpl_counter5_evil" || origHasLogic(id)
    );
    const resolveSpy = jest.spyOn(AbilityLookup, "resolveAbilities").mockImplementation((id, opts) => {
      if (id === "tpl_counter4_good") return [counter4Ab];
      if (id === "tpl_counter5_evil") return [counter5Ab];
      return origResolve(id, opts);
    });

    const live = (c) => room.cardLookup.get(c.id);

    try {
      // Depth 1: Egyptian Spear -> triggers SI for P1
      state.battle.initiativePlayerId = "p2";
      client2.send.mockClear();
      new MoveCardCommand(room, client2).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: spear.id });
      const optSpear = client2.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
      new RespondOptionalAbilityCommand(room, client2).execute({ itemId: optSpear[1].itemId, accepted: true });
      expect(live(spear).zone).toBe(ZONES.DISCARD);
      expect(state.battle.specialInitiativePlayerId).toBe("p1");

      // Depth 2: Observe the Sabbath in SI -> negates Spear + topdecks evilInHand
      client1.send.mockClear();
      new MoveCardCommand(room, client1).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: observeSabbath.id });
      const selOtsNeg = client1.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      client2.send.mockClear();
      new SelectTargetCommand(room, client1).execute({
        itemId: selOtsNeg[1].itemId,
        abilityId: selOtsNeg[1].abilityId,
        selectedCardIds: [spear.id],
      });
      const selOtsTop = client2.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      new SelectTargetCommand(room, client2).execute({
        itemId: selOtsTop[1].itemId,
        abilityId: selOtsTop[1].abilityId,
        selectedCardIds: [evilInHand.id],
      });
      expect(live(spear).zone).toBe(ZONES.BATTLEFIELD);
      expect(live(evilInHand).zone).toBe(ZONES.DECK);

      // Depth 3: Moses kills Egyptian -> negates Observe the Sabbath -> Spear re-paid & SI re-triggers for P1!
      state.battle.initiativePlayerId = "p2";
      client2.send.mockClear();
      new MoveCardCommand(room, client2).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: mosesKills.id });
      const optMoses = client2.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
      client2.send.mockClear();
      new RespondOptionalAbilityCommand(room, client2).execute({
        itemId: optMoses[1].itemId,
        accepted: true,
        chosenAbilityId: "negate_good_enhancement",
      });
      const selMoses = client2.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      new SelectTargetCommand(room, client2).execute({
        itemId: selMoses[1].itemId,
        abilityId: selMoses[1].abilityId,
        selectedCardIds: [observeSabbath.id],
      });
      expect(live(spear).zone).toBe(ZONES.DISCARD);
      expect(live(evilInHand).zone).toBe(ZONES.HAND);
      expect(state.battle.specialInitiativePlayerId).toBe("p1");

      // Depth 4: P1 plays Counter 4 in re-triggered SI targeting Moses kills Egyptian!
      client1.send.mockClear();
      new MoveCardCommand(room, client1).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: counter4Good.id });
      const selC4 = client1.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      expect(selC4).toBeTruthy();
      expect(selC4[1].eligibleCardIds).toContain(mosesKills.id);

      const c4SelectCmd = new SelectTargetCommand(room, client1);
      c4SelectCmd.execute({
        itemId: selC4[1].itemId,
        abilityId: selC4[1].abilityId,
        selectedCardIds: [mosesKills.id],
      });

      // Depth 4 assertions: Moses negated, OtS reactivated (topdeck re-applied + Spear re-negated & returned), SI cancelled!
      expect(live(mosesKills).isNegated).toBe(true);
      expect(live(observeSabbath).isNegated).toBe(false);
      expect(live(spear).zone).toBe(ZONES.BATTLEFIELD);
      expect(live(spear).isNegated).toBe(true);
      expect(live(evilInHand).zone).toBe(ZONES.DECK);
      expect(live(battleHero).zone).toBe(ZONES.BATTLEFIELD);
      expect(state.battle.specialInitiativePlayerId).toBe("");
      expect(state.effectChronicle.items).toHaveLength(0);
      expect(room._activeSpecialInitiativeContext).toBeNull();

      // Undo Depth 4 -> restores exact Depth 3 state cleanly!
      c4SelectCmd.undo();
      expect(live(spear).zone).toBe(ZONES.DISCARD);
      expect(live(spear).isNegated).toBe(false);
      expect(live(evilInHand).zone).toBe(ZONES.HAND);
      expect(live(mosesKills).isNegated).toBe(false);
      expect(live(observeSabbath).isNegated).toBe(true);
      expect(room._activeSpecialInitiativeContext).toBeTruthy();

      // Re-apply Depth 4
      new SelectTargetCommand(room, client1).execute({
        itemId: state.effectChronicle.items[0].id,
        abilityId: counter4Ab.ability_id,
        selectedCardIds: [mosesKills.id],
      });
      expect(live(spear).zone).toBe(ZONES.BATTLEFIELD);
      expect(live(evilInHand).zone).toBe(ZONES.DECK);
      expect(state.battle.specialInitiativePlayerId).toBe("");

      // Depth 5: P2 plays Counter 5 targeting Counter 4 -> Moses reactivates -> OtS negated again -> Spear re-paid & SI re-triggers AGAIN!
      state.battle.initiativePlayerId = "p2";
      client2.send.mockClear();
      new MoveCardCommand(room, client2).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: counter5Evil.id });
      const selC5 = client2.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      expect(selC5).toBeTruthy();
      expect(selC5[1].eligibleCardIds).toContain(counter4Good.id);

      new SelectTargetCommand(room, client2).execute({
        itemId: selC5[1].itemId,
        abilityId: selC5[1].abilityId,
        selectedCardIds: [counter4Good.id],
      });

      expect(live(counter4Good).isNegated).toBe(true);
      expect(live(mosesKills).isNegated).toBe(false);
      expect(live(observeSabbath).isNegated).toBe(true);
      expect(live(evilInHand).zone).toBe(ZONES.HAND);
      expect(live(spear).zone).toBe(ZONES.DISCARD);
      expect(live(spear).isNegated).toBe(false);
      expect(live(battleHero).zone).toBe(ZONES.BATTLEFIELD);
      expect(state.battle.specialInitiativePlayerId).toBe("p1");
      expect(state.effectChronicle.priorityPlayerId).toBe("p1");
      expect(state.effectChronicle.items).toHaveLength(1);
      expect(state.effectChronicle.items[0].pendingSpecialInitiative).toBeTruthy();
    } finally {
      hasLogicSpy.mockRestore();
      resolveSpy.mockRestore();
    }
  });
});

// server/tests/ongoingNegateAst.test.js
const { AST_ACTIONS, AST_EFFECT_TYPES, AST_SELECTION_MODES } = require("../../shared/astConstants");
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");
const { AstEffectRunner } = require("../src/ast/AstEffectRunner");
const { NegateHandler } = require("../src/ast/handlers/NegateHandler");
const { InterruptHandler } = require("../src/ast/handlers/InterruptHandler");
const { AbilityExecutionLedger } = require("../src/services/AbilityExecutionLedger");
const { InterruptFrameService } = require("../src/services/InterruptFrameService");
const { NegateSuppressionService, SUPPRESSION_DURATIONS } = require("../src/services/NegateSuppressionService");
const { ChronicleRollbackService } = require("../src/services/ChronicleRollbackService");
const { BattleService } = require("../src/services/BattleService");
const { BattleCalculator } = require("../../shared/BattleCalculator");
const { moveCard } = require("../src/services/cardService");

function getStr(card) {
  return BattleCalculator.getCardStats(card).strength;
}
function getTgh(card) {
  return BattleCalculator.getCardStats(card).toughness;
}

function makeCard(overrides = {}) {
  const card = {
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
      const copy = { ...this, counters: new Map(this.counters), availableActions: [...this.availableActions] };
      return copy;
    },
    ...overrides,
  };
  return card;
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

function makeRoom() {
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
    lastBattleCardPlayerId: "",
    isArenaMode: false,
    battle: {
      rescuerStrength: 0,
      rescuerToughness: 0,
      blockerStrength: 0,
      blockerToughness: 0,
      initiativePlayerId: "p1",
      specialInitiativePlayerId: "",
      initiativeOverridePlayerId: "",
      rescueAttemptOccurred: true,
      blockOccurred: true,
      rescueAlreadySucceeded: false,
      stateReason: "",
      lastCardPlayedPlayerId: "",
    },
    effectChronicle: {
      items: [],
      history: [],
      isResolving: false,
      priorityPlayerId: "",
    },
  };

  const room = {
    state,
    cardLookup,
    clients: [],
    broadcast: jest.fn(),
    broadcastGameLog: jest.fn(),
  };

  const placeCard = (card, zone) => {
    card.zone = zone;
    cardLookup.set(card.id, card);
    if (zone === ZONES.BATTLEFIELD) {
      state.battlefield.push(card);
    } else {
      const owner = players.get(card.controllerId);
      owner[zone].push(card);
    }
    return card;
  };

  return { room, state, p1, p2, placeCard };
}

function makeOngoingBuffAbility(strengthMod = 3, toughnessMod = 3, extra = {}) {
  return {
    ability_id: extra.ability_id || "buff_self",
    is_optional: false,
    modifiers: extra.modifiers || [],
    effects: [
      {
        step: 1,
        action: AST_ACTIONS.MODIFY_STATS,
        effect_type: AST_EFFECT_TYPES.ONGOING,
        duration: extra.duration || "until_end_of_battle",
        strength_mod: strengthMod,
        toughness_mod: toughnessMod,
        target: {
          selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF,
          zone_owner: "controller",
          scope: ["battle"],
        },
      },
    ],
  };
}

function makeOngoingNegateEffect(overrides = {}) {
  return {
    step: 1,
    action: AST_ACTIONS.NEGATE,
    effect_type: AST_EFFECT_TYPES.ONGOING,
    duration: overrides.duration || SUPPRESSION_DURATIONS.PERMANENT,
    while_condition: overrides.while_condition,
    target: {
      selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
      zone_owner: "opponent",
      scope: ["in_play"],
      target_type: "evil_character",
      ...(overrides.target || {}),
    },
  };
}

describe("Slice 5 — Ongoing NegateSuppressionService & Lifecycle Re-Evaluation", () => {
  test("blocks new activation of matching opponent ability while respecting CBN, Dominant, and CBI timing", () => {
    const { room, p1, p2, placeCard } = makeRoom();
    const negator = placeCard(makeCard({ id: "hero_neg", Name: "Negating Hero", controllerId: "p1" }), ZONES.BATTLEFIELD);
    const ecNormal = placeCard(
      makeCard({ id: "ec_norm", Name: "Raider", Type: "Evil Character", Alignment: "Evil", controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );
    const ecCbn = placeCard(
      makeCard({ id: "ec_cbn", Name: "CBN Evil", Type: "Evil Character", Alignment: "Evil", controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );
    const ecCbiAfter = placeCard(
      makeCard({ id: "ec_cbi_after", Name: "CBI After", Type: "Evil Character", Alignment: "Evil", controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );
    const domCard = placeCard(
      makeCard({ id: "dom_1", Name: "Christian Martyr", Type: "Dominant", Alignment: "Evil", IsCharacter: false, controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );

    // CBI ability played BEFORE ongoing negate is established (seq 1)
    const ecCbiBefore = placeCard(
      makeCard({ id: "ec_cbi_before", Name: "CBI Before", Type: "Evil Character", Alignment: "Evil", controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );
    const cbiBeforeAbility = makeOngoingBuffAbility(2, 2, {
      ability_id: "cbi_before_ab",
      modifiers: [{ modifier_type: "cannot_be_interrupted" }],
    });
    const beforeRun = AstEffectRunner.runAbility(cbiBeforeAbility, { room, player: p2, card: ecCbiBefore, item: { id: "it_pre", cardId: ecCbiBefore.id } });
    const recCbiBefore = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "it_pre",
      cardId: ecCbiBefore.id,
      abilityId: cbiBeforeAbility.ability_id,
      ability: cbiBeforeAbility,
      controllerId: p2.sessionId,
      snapshots: beforeRun.snapshots,
    });
    expect(getStr(ecCbiBefore)).toBe(7);

    // Establish ongoing negate (createdAtSeq > recCbiBefore.playedAtSeq)
    const negEffect = makeOngoingNegateEffect({ target: { target_type: "card", scope: ["in_play"], zone_owner: "opponent" } });
    const negRes = NegateHandler.execute({
      room,
      player: p1,
      card: negator,
      effect: negEffect,
      ability: { ability_id: "ongoing_neg", effects: [negEffect] },
      item: { id: "it_neg", cardId: negator.id },
    });
    expect(negRes.success).toBe(true);
    expect(negRes.snapshot.negateRecord.createdSuppressionId).toBeTruthy();

    // CBI card played BEFORE ongoing negate remains unaffected
    expect(getStr(ecCbiBefore)).toBe(7);
    expect(
      NegateSuppressionService.isAbilitySuppressed(room, ecCbiBefore, cbiBeforeAbility, {
        playedAtSeq: recCbiBefore.playedAtSeq,
      })
    ).toBe(false);

    // New normal opponent ability is blocked/negated by ongoing suppression
    const normalRun = AstEffectRunner.runAbility(makeOngoingBuffAbility(2, 2), {
      room,
      player: p2,
      card: ecNormal,
      item: { id: "it_norm", cardId: ecNormal.id },
    });
    expect(normalRun.negatedByOngoing).toBe(true);
    expect(getStr(ecNormal)).toBe(5);

    // New CBI ability played AFTER ongoing negate IS negated (REG CBI timing)
    const cbiAfterAbility = makeOngoingBuffAbility(2, 2, { modifiers: [{ modifier_type: "cannot_be_interrupted" }] });
    const cbiAfterRun = AstEffectRunner.runAbility(cbiAfterAbility, {
      room,
      player: p2,
      card: ecCbiAfter,
      item: { id: "it_cbi_after", cardId: ecCbiAfter.id },
    });
    expect(cbiAfterRun.negatedByOngoing).toBe(true);
    expect(getStr(ecCbiAfter)).toBe(5);

    // CBN ability is NEVER suppressed
    const cbnAbility = makeOngoingBuffAbility(2, 2, { modifiers: [{ modifier_type: "cannot_be_negated" }] });
    const cbnRun = AstEffectRunner.runAbility(cbnAbility, {
      room,
      player: p2,
      card: ecCbn,
      item: { id: "it_cbn", cardId: ecCbn.id },
    });
    expect(cbnRun.negatedByOngoing).toBeUndefined();
    expect(getStr(ecCbn)).toBe(7);

    // Dominant is NEVER suppressed
    expect(
      NegateSuppressionService.isAbilitySuppressed(room, domCard, { ability_id: "dom_ab", effects: [] })
    ).toBe(false);
  });

  test("reversibly suppresses active ongoing stats and immunity, and restores them when source leaves play", () => {
    const { room, state, p1, p2, placeCard } = makeRoom();
    const ec = placeCard(
      makeCard({ id: "ec_1", Name: "Goliath", Type: "Evil Character", Alignment: "Evil", Strength: 6, Toughness: 6, controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );
    const negator = placeCard(makeCard({ id: "hero_neg", Name: "David", controllerId: "p1" }), ZONES.BATTLEFIELD);

    // EC activates ongoing +3/+3 buff and immunity
    const buffAb = makeOngoingBuffAbility(3, 3);
    const buffRes = AstEffectRunner.runAbility(buffAb, { room, player: p2, card: ec, item: { id: "it_buff", cardId: ec.id } });
    AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "it_buff",
      cardId: ec.id,
      abilityId: buffAb.ability_id,
      ability: buffAb,
      controllerId: p2.sessionId,
      snapshots: buffRes.snapshots,
    });
    expect(getStr(ec)).toBe(9);
    expect(getTgh(ec)).toBe(9);

    // Hero activates permanent ongoing negate
    const negEff = makeOngoingNegateEffect({ duration: SUPPRESSION_DURATIONS.PERMANENT });
    NegateHandler.execute({
      room,
      player: p1,
      card: negator,
      effect: negEff,
      ability: { ability_id: "neg_perm", effects: [negEff] },
      item: { id: "it_neg", cardId: negator.id },
    });

    // Ongoing buff is suppressed
    expect(getStr(ec)).toBe(6);
    expect(getTgh(ec)).toBe(6);
    expect(NegateSuppressionService.getActiveSuppressions(room)).toHaveLength(1);

    // Source leaves play (discarded via moveCard) -> suppression ends and EC buff restores!
    moveCard(p1, state, room.cardLookup, ZONES.BATTLEFIELD, ZONES.DISCARD, negator.id, 1, null, null, null, { isAbilityAction: true });
    expect(NegateSuppressionService.getActiveSuppressions(room)).toHaveLength(0);
    expect(getStr(ec)).toBe(9);
    expect(getTgh(ec)).toBe(9);
  });

  test("toggles while_condition suppression off when condition fails and back on when met again", () => {
    const { room, state, p1, p2, placeCard } = makeRoom();
    const negator = placeCard(makeCard({ id: "hero_neg", Name: "Judge", controllerId: "p1" }), ZONES.TERRITORY);
    const allyHero = placeCard(makeCard({ id: "ally_h", Name: "Witness", Brigade: "Gold", controllerId: "p1" }), ZONES.TERRITORY);
    const ec = placeCard(
      makeCard({ id: "ec_1", Name: "Philistine", Type: "Evil Character", Alignment: "Evil", Strength: 4, Toughness: 4, controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );

    const buffAb = makeOngoingBuffAbility(2, 2);
    const buffRun = AstEffectRunner.runAbility(buffAb, { room, player: p2, card: ec, item: { id: "it_ec", cardId: ec.id } });
    AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "it_ec",
      cardId: ec.id,
      abilityId: buffAb.ability_id,
      ability: buffAb,
      controllerId: p2.sessionId,
      snapshots: buffRun.snapshots,
    });
    expect(getStr(ec)).toBe(6);

    const whileConds = [
      {
        condition_type: "zone_check",
        operator: ">=",
        value: 1,
        selector: {
          zone_owner: "controller",
          scope: ["territory"],
          target_type: "hero",
          brigades: ["Gold"],
        },
      },
    ];
    const negEff = makeOngoingNegateEffect({ duration: SUPPRESSION_DURATIONS.WHILE_CONDITION });
    const negAb = { ability_id: "while_neg", conditions: whileConds, effects: [negEff] };
    NegateHandler.execute({
      room,
      player: p1,
      card: negator,
      effect: negEff,
      ability: negAb,
      item: { id: "it_wn", cardId: negator.id },
    });

    // Condition met -> EC buff suppressed
    expect(getStr(ec)).toBe(4);

    // Move Gold Hero out of territory -> condition fails -> EC buff restored
    moveCard(p1, state, room.cardLookup, ZONES.TERRITORY, ZONES.DISCARD, allyHero.id, 1, null, null, null, { isAbilityAction: true });
    expect(getStr(ec)).toBe(6);

    // Return Gold Hero to territory -> condition met again -> EC buff re-suppressed
    moveCard(p1, state, room.cardLookup, ZONES.DISCARD, ZONES.TERRITORY, allyHero.id, 1, null, null, null, { isAbilityAction: true });
    expect(getStr(ec)).toBe(4);
  });

  test("expires ongoing suppressions on battle end, phase end, turn end, and round advance", () => {
    const { room, state, p1, placeCard } = makeRoom();
    const src = placeCard(makeCard({ id: "h_src", Name: "Joanna", controllerId: "p1" }), ZONES.BATTLEFIELD);

    NegateSuppressionService.registerSuppression(room, {
      sourceCard: src,
      controllerId: p1.sessionId,
      effect: makeOngoingNegateEffect({ duration: SUPPRESSION_DURATIONS.UNTIL_END_OF_BATTLE }),
    });
    NegateSuppressionService.registerSuppression(room, {
      sourceCard: src,
      controllerId: p1.sessionId,
      effect: makeOngoingNegateEffect({ duration: SUPPRESSION_DURATIONS.UNTIL_END_OF_PHASE }),
    });
    NegateSuppressionService.registerSuppression(room, {
      sourceCard: src,
      controllerId: p1.sessionId,
      effect: makeOngoingNegateEffect({ duration: SUPPRESSION_DURATIONS.THIS_TURN }),
    });
    NegateSuppressionService.registerSuppression(room, {
      sourceCard: src,
      controllerId: p1.sessionId,
      effect: makeOngoingNegateEffect({ duration: SUPPRESSION_DURATIONS.ONE_ROUND }),
    });

    expect(NegateSuppressionService.getActiveSuppressions(room)).toHaveLength(4);

    BattleService.reset(room);
    expect(NegateSuppressionService.getActiveSuppressions(room).map((s) => s.duration)).toEqual([
      SUPPRESSION_DURATIONS.UNTIL_END_OF_PHASE,
      SUPPRESSION_DURATIONS.THIS_TURN,
      SUPPRESSION_DURATIONS.ONE_ROUND,
    ]);

    ChronicleRollbackService.purgePhaseRegistry(room);
    expect(NegateSuppressionService.getActiveSuppressions(room).map((s) => s.duration)).toEqual([
      SUPPRESSION_DURATIONS.THIS_TURN,
      SUPPRESSION_DURATIONS.ONE_ROUND,
    ]);

    NegateSuppressionService.onTurnEnd(room);
    expect(NegateSuppressionService.getActiveSuppressions(room).map((s) => s.duration)).toEqual([
      SUPPRESSION_DURATIONS.ONE_ROUND,
    ]);

    state.round = 2;
    NegateSuppressionService.onRoundAdvance(room);
    expect(NegateSuppressionService.getActiveSuppressions(room)).toHaveLength(0);
  });

  test("negating an ongoing negate permanently restores suppressed effects; interrupting pauses and resumes on frame close", () => {
    const { room, p1, p2, placeCard } = makeRoom();
    const ec = placeCard(
      makeCard({ id: "ec_1", Name: "Raider", Type: "Evil Character", Alignment: "Evil", Strength: 5, Toughness: 5, controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );
    const heroNeg = placeCard(makeCard({ id: "hero_neg", Name: "Ongoing Negator", controllerId: "p1" }), ZONES.BATTLEFIELD);
    const ecInt = placeCard(
      makeCard({ id: "ec_int", Name: "Interrupter", Type: "Evil Enhancement", Alignment: "Evil", IsCharacter: false, controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );
    const ecNeg = placeCard(
      makeCard({ id: "ec_neg", Name: "Counter Negate", Type: "Evil Enhancement", Alignment: "Evil", IsCharacter: false, controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );

    // 1. EC buffs +3/+3 (5->8)
    const buffAb = makeOngoingBuffAbility(3, 3);
    const buffRun = AstEffectRunner.runAbility(buffAb, { room, player: p2, card: ec, item: { id: "it_buff", cardId: ec.id } });
    AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "it_buff",
      cardId: ec.id,
      abilityId: buffAb.ability_id,
      ability: buffAb,
      controllerId: p2.sessionId,
      snapshots: buffRun.snapshots,
    });
    expect(getStr(ec)).toBe(8);

    // 2. Hero applies ongoing negate (8->5)
    const negEff = makeOngoingNegateEffect({ duration: SUPPRESSION_DURATIONS.PERMANENT });
    const negRun = NegateHandler.execute({
      room,
      player: p1,
      card: heroNeg,
      effect: negEff,
      ability: { ability_id: "hero_neg_ab", effects: [negEff] },
      item: { id: "it_hneg", cardId: heroNeg.id },
    });
    AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "it_hneg",
      cardId: heroNeg.id,
      abilityId: "hero_neg_ab",
      ability: { ability_id: "hero_neg_ab", effects: [negEff] },
      controllerId: p1.sessionId,
      snapshots: [negRun.snapshot],
    });
    expect(getStr(ec)).toBe(5);
    expect(NegateSuppressionService.getActiveSuppressions(room)).toHaveLength(1);

    // 3. Interrupt the ongoing negate -> paused during frame, EC buff temporarily restored (5->8)
    const intEff = {
      step: 1,
      action: AST_ACTIONS.INTERRUPT,
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "opponent", scope: ["battle"] },
    };
    const intRun = InterruptHandler.execute({
      room,
      player: p2,
      card: ecInt,
      effect: intEff,
      ability: { ability_id: "int_ab", effects: [intEff] },
      item: { id: "it_int", cardId: ecInt.id },
    });
    expect(intRun.success).toBe(true);
    expect(getStr(ec)).toBe(8);
    expect(NegateSuppressionService.isAbilitySuppressed(room, ec, buffAb)).toBe(false);

    // 4. Frame closes (hero survived) -> ongoing negate resumes without duplicating suppression, EC suppressed again (8->5)
    InterruptFrameService.closeTopFrame(room);
    expect(NegateSuppressionService.getActiveSuppressions(room)).toHaveLength(1);
    expect(getStr(ec)).toBe(5);

    // 5. Instant Negate on the ongoing negate -> permanently removes suppression, EC restored to 8 (not 11!)
    const counterNegEff = {
      step: 1,
      action: AST_ACTIONS.NEGATE,
      effect_type: AST_EFFECT_TYPES.INSTANT,
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "opponent", scope: ["battle"] },
    };
    const counterRun = NegateHandler.execute({
      room,
      player: p2,
      card: ecNeg,
      effect: counterNegEff,
      ability: { ability_id: "cneg_ab", effects: [counterNegEff] },
      item: { id: "it_cneg", cardId: ecNeg.id },
    });
    expect(counterRun.success).toBe(true);
    expect(NegateSuppressionService.getActiveSuppressions(room)).toHaveLength(0);
    expect(getStr(ec)).toBe(8);
  });

  test("Chronicle Undo of an ongoing negate removes suppression and restores suppressed ongoing stats", () => {
    const { room, p1, p2, placeCard } = makeRoom();
    const ec = placeCard(
      makeCard({ id: "ec_1", Name: "Raider", Type: "Evil Character", Alignment: "Evil", Strength: 5, Toughness: 5, controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );
    const heroNeg = placeCard(makeCard({ id: "hero_neg", Name: "Ongoing Negator", controllerId: "p1" }), ZONES.BATTLEFIELD);

    const buffAb = makeOngoingBuffAbility(2, 2);
    const buffRun = AstEffectRunner.runAbility(buffAb, { room, player: p2, card: ec, item: { id: "it_buff", cardId: ec.id } });
    AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "it_buff",
      cardId: ec.id,
      abilityId: buffAb.ability_id,
      ability: buffAb,
      controllerId: p2.sessionId,
      snapshots: buffRun.snapshots,
    });
    expect(getStr(ec)).toBe(7);

    const tx = ChronicleRollbackService.beginTransaction(room, { source: "test_ongoing_negate" });
    const negEff = makeOngoingNegateEffect({ duration: SUPPRESSION_DURATIONS.PERMANENT });
    const negAb = { ability_id: "hero_neg_ab", effects: [negEff] };
    const negRun = NegateHandler.execute({
      room,
      player: p1,
      card: heroNeg,
      effect: negEff,
      ability: negAb,
      item: { id: "it_hneg", cardId: heroNeg.id },
    });
    ChronicleRollbackService.recordResolution(room, {
      itemData: { id: "it_hneg", cardId: heroNeg.id, controllerId: p1.sessionId, abilityId: "hero_neg_ab", effectStepIndex: 0 },
      action: AST_ACTIONS.NEGATE,
      ability: negAb,
      snapshots: [negRun.snapshot],
    });
    ChronicleRollbackService.endTransaction(room, tx);

    expect(getStr(ec)).toBe(5);
    expect(NegateSuppressionService.getActiveSuppressions(room)).toHaveLength(1);

    ChronicleRollbackService.rollbackTransaction(room, tx, p1);
    expect(NegateSuppressionService.getActiveSuppressions(room)).toHaveLength(0);
    expect(getStr(ec)).toBe(7);
  });

  test("While condition on permanent ongoing negate (Seth, the Appointed) deactivates immediately when condition ceases and suppresses choice/optional dialog with toast", () => {
    const { AbilityResolver } = require("../src/ast/AbilityResolver");
    const { AbilityLookup } = require("../src/ast/AbilityLookup");
    const { AST_MESSAGES } = require("../../shared/astConstants");
    const { SERVER_MESSAGES } = require("../../shared/protocolConstants");
    const { ActionType } = require("../../shared/actions");

    const { room, p1, p2, placeCard } = makeRoom();
    const client1 = { sessionId: "p1", send: jest.fn() };
    const client2 = { sessionId: "p2", send: jest.fn() };
    room.clients.push(client1, client2);
    room.abilityResolver = new AbilityResolver(room);

    const seth = placeCard(
      makeCard({
        id: "seth_1",
        templateId: "682473451",
        Name: "Seth, the Appointed [RR2]",
        Type: "Hero",
        Alignment: "Good",
        Identifier: "Antediluvian",
        Strength: 5,
        Toughness: 5,
        controllerId: "p1",
      }),
      ZONES.TERRITORY
    );
    const secondAntediluvian = placeCard(
      makeCard({
        id: "enoch_1",
        Name: "Enoch",
        Type: "Hero",
        Alignment: "Good",
        Identifier: "Antediluvian",
        Strength: 4,
        Toughness: 4,
        controllerId: "p1",
      }),
      ZONES.TERRITORY
    );
    const alexanders = placeCard(
      makeCard({
        id: "alex_1",
        templateId: "302809553",
        Name: "Alexander's Destroyers",
        Type: "Evil Character",
        Alignment: "Evil",
        Identifier: "Greek",
        Strength: 6,
        Toughness: 6,
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );
    // Add an extra Greek in hand so Alexander's choice options would otherwise be viable
    placeCard(
      makeCard({
        id: "greek_hand",
        Name: "Greek Ally",
        Type: "Evil Character",
        Alignment: "Evil",
        Identifier: "Greek",
        controllerId: "p2",
      }),
      ZONES.HAND
    );
    placeCard(
      makeCard({
        id: "p2_deck_1",
        Name: "Deck Card",
        Type: "Hero",
        controllerId: "p2",
      }),
      ZONES.DECK
    );

    const sethAb = AbilityLookup.resolveAbilities("682473451", { card: seth }).find(
      (a) => a.ability_id === "seth_negate_enhancements_characters"
    );
    expect(sethAb).toBeDefined();

    // Register Seth's permanent ongoing negate with While condition (>= 1 other Good Antediluvian)
    const sethRun = AstEffectRunner.runAbility(sethAb, {
      room,
      player: p1,
      card: seth,
      item: { id: "it_seth", cardId: seth.id },
    });
    expect(sethRun.handled).toBe(true);

    // 1. With second Antediluvian in play: Alexander's Destroyers abilities are suppressed
    //    AND resolving Alexander's choice_group must NOT open REQUEST_OPTIONAL_ABILITY, emitting GAME_TOAST instead.
    const resolveWhileNegated = room.abilityResolver.resolve({
      id: "it_alex_1",
      cardId: alexanders.id,
      templateId: "302809553",
      controllerId: p2.sessionId,
      actionType: ActionType.BLOCK_RESCUE,
      _choiceGroup: "alexander_destroyers_choice",
      title: alexanders.Name,
    });
    expect(resolveWhileNegated.negatedByOngoing).toBe(true);
    expect(client2.send).not.toHaveBeenCalledWith(AST_MESSAGES.REQUEST_OPTIONAL_ABILITY, expect.anything());
    expect(client2.send).toHaveBeenCalledWith(
      SERVER_MESSAGES.GAME_TOAST,
      expect.objectContaining({
        type: "warning",
        message: expect.stringContaining("negated"),
      })
    );

    // Also verify single optional ability suppression emits toast without prompt
    const singleOptionalCard = placeCard(
      makeCard({
        id: "opt_ec_1",
        Name: "Optional EC",
        Type: "Evil Character",
        Alignment: "Evil",
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );
    client2.send.mockClear();
    const singleOptAb = {
      ability_id: "single_opt_draw",
      activation_mode: "immediate",
      is_optional: true,
      effects: [{ step: 1, action: AST_ACTIONS.DRAW, target: { scope: ["deck"] }, count: { fixed_value: 1 } }],
    };
    const prevHasLogic = AbilityLookup.hasLogic;
    const prevResolve = AbilityLookup.resolveAbilities;
    AbilityLookup.hasLogic = (tid) => (tid === "tpl_single_opt" ? true : prevHasLogic.call(AbilityLookup, tid));
    AbilityLookup.resolveAbilities = (tid, ctx) =>
      tid === "tpl_single_opt" ? [singleOptAb] : prevResolve.call(AbilityLookup, tid, ctx);
    try {
      singleOptionalCard.templateId = "tpl_single_opt";
      const singleRes = room.abilityResolver.resolve({
        id: "it_single_opt",
        cardId: singleOptionalCard.id,
        templateId: "tpl_single_opt",
        controllerId: p2.sessionId,
        actionType: ActionType.ACTIVATE_ABILITY,
        title: singleOptionalCard.Name,
      });
      expect(singleRes.negatedByOngoing).toBe(true);
      expect(client2.send).not.toHaveBeenCalledWith(AST_MESSAGES.REQUEST_OPTIONAL_ABILITY, expect.anything());
      expect(client2.send).toHaveBeenCalledWith(
        SERVER_MESSAGES.GAME_TOAST,
        expect.objectContaining({ type: "warning" })
      );
    } finally {
      AbilityLookup.hasLogic = prevHasLogic;
      AbilityLookup.resolveAbilities = prevResolve;
    }

    // 2. Remove the second Antediluvian before blocking -> Seth's While condition is NO LONGER met!
    moveCard(p1, room.state, room.cardLookup, ZONES.TERRITORY, ZONES.DISCARD, secondAntediluvian.id, 1, null, "", "", { isAbilityAction: true });

    const alexAbilities = AbilityLookup.resolveAbilities("302809553", { card: alexanders });
    const alexBandAb = alexAbilities.find((a) => a.ability_id === "alexander_destroyers_band");
    expect(NegateSuppressionService.isAbilitySuppressed(room, alexanders, alexBandAb)).toBe(false);

    // Resolving Alexander's Destroyers now opens the choice dialog normally
    client2.send.mockClear();
    const resolveAfterRemoved = room.abilityResolver.resolve({
      id: "it_alex_2",
      cardId: alexanders.id,
      templateId: "302809553",
      controllerId: p2.sessionId,
      actionType: ActionType.BLOCK_RESCUE,
      _choiceGroup: "alexander_destroyers_choice",
      title: alexanders.Name,
    });
    expect(resolveAfterRemoved.awaitingConfirmation).toBe(true);
    expect(client2.send).toHaveBeenCalledWith(AST_MESSAGES.REQUEST_OPTIONAL_ABILITY, expect.anything());
  });

  test("Ongoing modify_stats with While condition suspends automatically when condition becomes unmet", () => {
    const { room, p1, placeCard } = makeRoom();
    const warrior = placeCard(
      makeCard({ id: "w_1", Name: "Warrior", Strength: 5, Toughness: 5, controllerId: "p1" }),
      ZONES.BATTLEFIELD
    );
    const ally = placeCard(
      makeCard({ id: "ally_1", Name: "Priest Ally", Identifier: "Priest", controllerId: "p1" }),
      ZONES.TERRITORY
    );

    const conditionalBuffAb = {
      ability_id: "buff_while_priest",
      conditions: [
        {
          condition_type: "zone_check",
          selector: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "controller",
            scope: ["in_play"],
            identifiers: ["Priest"],
          },
          operator: ">=",
          value: 1,
        },
      ],
      effects: [
        {
          step: 1,
          action: AST_ACTIONS.MODIFY_STATS,
          effect_type: AST_EFFECT_TYPES.ONGOING,
          duration: SUPPRESSION_DURATIONS.PERMANENT,
          strength_mod: 3,
          toughness_mod: 3,
          target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF },
        },
      ],
    };

    const run = AstEffectRunner.runAbility(conditionalBuffAb, {
      room,
      player: p1,
      card: warrior,
      item: { id: "it_w_buff", cardId: warrior.id },
    });
    AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "it_w_buff",
      cardId: warrior.id,
      abilityId: conditionalBuffAb.ability_id,
      ability: conditionalBuffAb,
      controllerId: p1.sessionId,
      snapshots: run.snapshots,
    });
    expect(getStr(warrior)).toBe(8);

    // Removing the Priest ally causes reevaluateSuppressions (triggered by moveCard) to suspend the ongoing buff
    moveCard(p1, room.state, room.cardLookup, ZONES.TERRITORY, ZONES.DISCARD, ally.id, 1, null, "", "", { isAbilityAction: true });
    expect(getStr(warrior)).toBe(5);
  });

  test("targeted manual_controller ongoing negate with 0 valid targets in scope does not register a blanket suppression", () => {
    const { room, state, p1, p2, placeCard } = makeRoom();
    const hero = placeCard(
      makeCard({
        id: "coth_1",
        Name: "Captain of the Host [II]",
        Type: "Hero",
        Alignment: "Good",
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );
    // Opponent only has an Evil Character in hand (not in_play / set_aside)
    const handEvil = placeCard(
      makeCard({
        id: "ec_hand_1",
        Name: "Hand Evil",
        Type: "Evil Character",
        Alignment: "Evil",
        controllerId: "p2",
      }),
      ZONES.HAND
    );

    const targetedNegateEffect = {
      step: 1,
      action: AST_ACTIONS.NEGATE,
      effect_type: AST_EFFECT_TYPES.ONGOING,
      duration: SUPPRESSION_DURATIONS.PERMANENT,
      target: {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        zone_owner: "opponent",
        scope: ["in_play", "set_aside"],
        target_type: "card",
        alignment: "evil",
        count: { fixed_value: 1 },
      },
    };
    const targetedNegateAb = {
      ability_id: "targeted_negate_evil",
      effects: [targetedNegateEffect],
    };

    const res = NegateHandler.execute({
      room,
      player: p1,
      card: hero,
      ability: targetedNegateAb,
      effect: targetedNegateEffect,
      item: { id: "it_coth", cardId: hero.id },
    });

    expect(res.success).toBe(true);
    expect(res.awaitingTargetSelection).toBeUndefined();
    expect(res.snapshot?.negateRecord?.createdSuppressionId).toBeNull();
    expect(res.logEntry).not.toContain("establishes an ongoing negate");
    expect(NegateSuppressionService.getActiveSuppressions(room)).toHaveLength(0);

    // Moving the hand card into battle as blocker later must NOT be suppressed
    state.battle.initiativePlayerId = p2.sessionId;
    state.battle.blockOccurred = false;
    moveCard(p2, state, room.cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, handEvil.id, 1);
    expect(handEvil.zone).toBe(ZONES.BATTLEFIELD);
    const laterAb = makeOngoingBuffAbility(2, 2, { ability_id: "later_ec_ab" });
    expect(NegateSuppressionService.isAbilitySuppressed(room, handEvil, laterAb)).toBe(false);
  });

  test("pre-existing ongoing negate does not suppress abilities or cards with cannot_be_prevented / is_preventable: false (REG v11.1.0)", () => {
    const { room, p1, p2, placeCard } = makeRoom();
    const hero = placeCard(
      makeCard({
        id: "h_sup",
        Name: "Ongoing Negate Hero",
        Type: "Hero",
        Alignment: "Good",
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );

    // Establish a blanket ongoing negate targeting opponent Evil Characters BEFORE targets are played
    NegateSuppressionService.registerSuppression(room, {
      sourceCard: hero,
      controllerId: p1.sessionId,
      sourcePlayedAtSeq: 1,
      effect: makeOngoingNegateEffect({
        duration: SUPPRESSION_DURATIONS.PERMANENT,
        target: {
          selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
          zone_owner: "opponent",
          scope: ["in_play"],
          target_type: "evil_character",
          alignment: "evil",
        },
      }),
    });

    const normalEc = placeCard(
      makeCard({ id: "ec_norm", Name: "Normal EC", Type: "Evil Character", Alignment: "Evil", controllerId: "p2" }),
      ZONES.BATTLEFIELD
    );
    const normalAb = {
      ability_id: "normal_ec_ab",
      is_preventable: true,
      effects: [{ step: 1, action: AST_ACTIONS.DRAW, target: { scope: ["deck"] }, count: { fixed_value: 1 } }],
    };
    expect(NegateSuppressionService.isAbilitySuppressed(room, normalEc, normalAb, { playedAtSeq: 5 })).toBe(true);

    // 1. Ability-level is_preventable: false
    const unpreventableAb = {
      ability_id: "unpreventable_ec_ab",
      is_preventable: false,
      effects: [{ step: 1, action: AST_ACTIONS.EXCHANGE, target: { scope: ["deck"] }, count: { fixed_value: 1 } }],
    };
    expect(NegateSuppressionService.isAbilitySuppressed(room, normalEc, unpreventableAb, { playedAtSeq: 5 })).toBe(false);

    // 2. Card/side-level cannot_be_prevented modifier (applies_to: "this_side") even if ability flag is omitted
    const sideCbpCard = placeCard(
      makeCard({
        id: "ec_cbp_side",
        Name: "Side CBP EC",
        Type: "Evil Character",
        Alignment: "Evil",
        controllerId: "p2",
        modifiers: [{ modifier_type: "cannot_be_prevented", applies_to: "this_side" }],
      }),
      ZONES.BATTLEFIELD
    );
    const plainAbOnCbpCard = {
      ability_id: "plain_ab_on_cbp",
      effects: [{ step: 1, action: AST_ACTIONS.EXCHANGE, target: { scope: ["deck"] }, count: { fixed_value: 1 } }],
    };
    expect(NegateSuppressionService.isAbilitySuppressed(room, sideCbpCard, plainAbOnCbpCard, { playedAtSeq: 5 })).toBe(false);

    // 3. Real card template sample: The Deceiver (RoJ) (201612962)
    const { AbilityLookup } = require("../src/ast/AbilityLookup");
    const deceiver = placeCard(
      makeCard({
        id: "ec_deceiver",
        templateId: "201612962",
        Name: "The Deceiver (RoJ)",
        Type: "Evil Character",
        Alignment: "Evil",
        controllerId: "p2",
      }),
      ZONES.BATTLEFIELD
    );
    const deceiverAb = AbilityLookup.resolveAbilities("201612962", { card: deceiver })[0];
    expect(deceiverAb).toBeDefined();
    expect(NegateSuppressionService.isAbilitySuppressed(room, deceiver, deceiverAb, { playedAtSeq: 5 })).toBe(false);

    // 4. REG Cannot be Prevented -> Special Conditions: an instant negate activated AFTER the card is played CAN affect it
    const activeBuffAb = makeOngoingBuffAbility(3, 3, {
      ability_id: "cbp_buff",
      modifiers: [{ modifier_type: "cannot_be_prevented" }],
    });
    const run = AstEffectRunner.runAbility(activeBuffAb, {
      room,
      player: p2,
      card: normalEc,
      item: { id: "it_cbp_buff", cardId: normalEc.id },
      options: { skipSuppressionCheck: true },
    });
    AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "it_cbp_buff",
      cardId: normalEc.id,
      abilityId: activeBuffAb.ability_id,
      ability: activeBuffAb,
      controllerId: p2.sessionId,
      playedAtSeq: 5,
      snapshots: run.snapshots,
    });
    expect(getStr(normalEc)).toBe(8);

    const instantNeg = NegateHandler.execute({
      room,
      player: p1,
      card: hero,
      ability: { ability_id: "later_instant_neg", effects: [] },
      effect: {
        step: 1,
        action: AST_ACTIONS.NEGATE,
        effect_type: AST_EFFECT_TYPES.INSTANT,
        target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "opponent", scope: ["in_play"] },
      },
      sourcePlayedAtSeq: 10,
      item: { id: "it_later_neg", cardId: hero.id },
    });
    expect(instantNeg.success).toBe(true);
    expect(getStr(normalEc)).toBe(5);
  });

  test("instant targeted negate on Territory card persists into battle (REG p. 58) and rolls back cleanly on Undo", () => {
    const { BattleTriggerService } = require("../src/services/BattleTriggerService");
    const { ChronicleRollbackService } = require("../src/services/ChronicleRollbackService");
    const { room, state, p1, p2, placeCard } = makeRoom();
    const moses = placeCard(
      makeCard({
        id: "moses_1",
        templateId: "-1861302300",
        Name: "Moses, the Deliverer [Fundraiser]",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Red",
        controllerId: "p1",
      }),
      ZONES.BATTLEFIELD
    );
    const pharaohsArmy = placeCard(
      makeCard({
        id: "pa_1",
        templateId: "1256507765",
        Name: "Pharaoh's Army [K]",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Brown",
        controllerId: "p2",
      }),
      ZONES.TERRITORY
    );

    const negEffect = {
      step: 1,
      action: AST_ACTIONS.NEGATE,
      effect_type: AST_EFFECT_TYPES.INSTANT,
      duration: "instant",
      target: {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        zone_owner: "either",
        scope: ["in_play", "set_aside"],
        target_type: "card",
        alignment: "evil",
        count: { fixed_value: 1 },
      },
    };
    const tx = ChronicleRollbackService.beginTransaction(room, { command: "TestNegate" });
    const negRes = NegateHandler.execute({
      room,
      player: p1,
      card: moses,
      effect: negEffect,
      ability: { ability_id: "ab_1_negate", effects: [negEffect] },
      item: { id: "it_moses_neg", cardId: moses.id },
      options: { targetCardIds: [pharaohsArmy.id] },
    });
    const endedTx = ChronicleRollbackService.endTransaction(room, tx);
    expect(negRes.success).toBe(true);
    expect(negRes.snapshot.negateRecord.createdSuppressionId).toBeTruthy();

    // Pharaoh's Army now enters battle to block -> choice_group must be suppressed
    moveCard(p2, state, room.cardLookup, ZONES.TERRITORY, ZONES.BATTLEFIELD, pharaohsArmy.id, 1, null, null, null, {
      isAbilityAction: true,
    });
    const skipped = [];
    const entries = BattleTriggerService.findBattleEntryAstAbilities(
      room,
      p2,
      room.cardLookup.get(pharaohsArmy.id),
      "BLOCK_RESCUE",
      skipped
    );
    expect(entries).toHaveLength(0);
    expect(skipped.some((s) => s.reason === "SUPPRESSED_BY_ONGOING_NEGATE")).toBe(true);

    // Real ChronicleRollbackService Undo rolls back the suppression so Pharaoh's Army triggers normally again
    ChronicleRollbackService.rollbackTransaction(room, endedTx, p1, { reprompt: false });
    expect(NegateSuppressionService.getActiveSuppressions(room)).toHaveLength(0);
    const entriesAfterUndo = BattleTriggerService.findBattleEntryAstAbilities(
      room,
      p2,
      room.cardLookup.get(pharaohsArmy.id),
      "BLOCK_RESCUE"
    );
    expect(entriesAfterUndo.length).toBeGreaterThan(0);
  });
});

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
});

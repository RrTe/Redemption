// server/tests/rules/abilityActivationLimits.test.js
const { RoomState } = require("../../src/state/RoomState");
const { PlayerState } = require("../../src/state/PlayerState");
const { Card } = require("../../src/state/Card");
const { AbilityLookup } = require("../../src/ast/AbilityLookup");
const { AbilityResolver } = require("../../src/ast/AbilityResolver");
const { AstEffectRunner } = require("../../src/ast/AstEffectRunner");
const { EffectChronicleService } = require("../../src/services/EffectChronicleService");
const { BattleService } = require("../../src/services/BattleService");
const { PhaseTransitionService } = require("../../src/services/PhaseTransitionService");
const { ResolveChronicleCommand } = require("../../src/commands/ResolveChronicleCommand");
const { RespondOptionalAbilityCommand } = require("../../src/commands/RespondOptionalAbilityCommand");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const {
  AST_ACTIONS,
  AST_ACTIVATION_MODES,
  AST_EFFECT_TYPES,
  AST_LIMIT_SCOPES,
  MAX_INSTANT_ACTIVATIONS_PER_CARD_PER_TURN,
} = require("../../../shared/astConstants");
const { CHRONICLE_ACTIONS } = require("../../../shared/effectChronicleConstants");
const { PHASES } = require("../../../shared/phases");
const { ZONES } = require("../../../shared/zones");

describe("Rule 1: Per-Card Instant Activation Cap (max 4/turn), Limit Modifiers & Repeat Accounting", () => {
  let room;
  let state;
  let p1;
  let p2;
  let c1;
  let c2;
  const registeredTemplates = [];

  function registerSyntheticTemplate(templateId, sides) {
    AbilityLookup._loadData();
    AbilityLookup._cardsLogic[templateId] = { card_id: templateId, sides };
    registeredTemplates.push(templateId);
  }

  function makeCard(id, templateId, ownerId, zone = ZONES.TERRITORY, extra = {}) {
    const card = Object.assign(new Card(), {
      id,
      templateId,
      Name: `Card_${id}`,
      Type: "Hero",
      Alignment: "Good",
      Brigade: "White",
      IsCharacter: true,
      controllerId: ownerId,
      originalOwnerId: ownerId,
      zone,
      ...extra,
    });
    room.cardLookup.set(id, card);
    const owner = state.players.get(ownerId);
    if (zone === ZONES.BATTLEFIELD) state.battlefield.push(card);
    else if (owner && owner[zone]) owner[zone].push(card);
    return card;
  }

  function fillDeck(player, count = 20) {
    for (let i = 0; i < count; i++) {
      const card = Object.assign(new Card(), {
        id: `${player.sessionId}_deck_${i}`,
        Name: `DeckCard_${i}`,
        Type: "Hero",
        Alignment: "Good",
        controllerId: player.sessionId,
        originalOwnerId: player.sessionId,
        zone: ZONES.DECK,
      });
      room.cardLookup.set(card.id, card);
      player[ZONES.DECK].push(card);
    }
  }

  beforeEach(() => {
    state = new RoomState();
    p1 = Object.assign(new PlayerState(), { sessionId: "p1", name: "Player 1", turn: 1 });
    p2 = Object.assign(new PlayerState(), { sessionId: "p2", name: "Player 2", turn: 1 });
    state.players.set("p1", p1);
    state.players.set("p2", p2);
    state.activePlayer = "p1";
    state.currentPhase = PHASES.BATTLE;
    state.round = 1;

    c1 = { sessionId: "p1", send: jest.fn() };
    c2 = { sessionId: "p2", send: jest.fn() };

    room = {
      roomId: "limit-test-room",
      state,
      clients: [c1, c2],
      cardLookup: new Map(),
      undoManager: { clear: jest.fn() },
      broadcast: jest.fn(),
      broadcastGameLog: jest.fn(),
      phaseService: {
        advancePhase: jest.fn((st) => {
          const order = Object.values(PHASES);
          const idx = order.indexOf(st.currentPhase);
          if (idx === order.length - 1) {
            st.activePlayer = st.activePlayer === "p1" ? "p2" : "p1";
            st.currentPhase = PHASES.DRAW;
            if (st.activePlayer === "p1") st.round += 1;
          } else {
            st.currentPhase = order[idx + 1];
          }
          return null;
        }),
      },
    };
    room.abilityResolver = new AbilityResolver(room);
    fillDeck(p1, 20);
    fillDeck(p2, 20);
  });

  afterEach(() => {
    for (const tid of registeredTemplates.splice(0, registeredTemplates.length)) {
      delete AbilityLookup._cardsLogic[tid];
    }
  });

  test("allows up to 4 instant-effect activations on the same card per turn and blocks the 5th", () => {
    const tid = "tpl_instant_draw_4";
    registerSyntheticTemplate(tid, {
      top: {
        abilities: [
          {
            ability_id: "ab_draw",
            activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
            conditions: [],
            effects: [
              {
                step: 1,
                action: AST_ACTIONS.DRAW,
                effect_type: AST_EFFECT_TYPES.INSTANT,
                duration: "instant",
                count: { fixed_value: 1 },
              },
            ],
          },
        ],
      },
    });
    const card = makeCard("c_1", tid, "p1");

    for (let i = 1; i <= MAX_INSTANT_ACTIVATIONS_PER_CARD_PER_TURN; i++) {
      EffectChronicleService.enqueueCards(room, [{ card, abilityId: "ab_draw" }], "p1", "ACTIVATE");
      const cmd = new ResolveChronicleCommand(room, c1);
      cmd.execute({ action: CHRONICLE_ACTIONS.EXECUTE, itemId: state.effectChronicle.items[0].id });
      expect(p1[ZONES.HAND].length).toBe(i);
    }

    expect(AbilityActivationTracker.getInstantActivationCount(room, "p1", card.id)).toBe(4);

    // 5th activation in the same turn is blocked
    EffectChronicleService.enqueueCards(room, [{ card, abilityId: "ab_draw" }], "p1", "ACTIVATE");
    const blockedCmd = new ResolveChronicleCommand(room, c1);
    blockedCmd.execute({ action: CHRONICLE_ACTIONS.EXECUTE, itemId: state.effectChronicle.items[0].id });

    expect(p1[ZONES.HAND].length).toBe(4);
    expect(c1.send).toHaveBeenCalledWith(
      "gameToast",
      expect.objectContaining({ type: "warning" })
    );
    expect(AbilityActivationTracker.getInstantActivationCount(room, "p1", card.id)).toBe(4);
  });

  test("two physical copies of the same template have independent 4/turn caps", () => {
    const tid = "tpl_shared_copy";
    registerSyntheticTemplate(tid, {
      top: {
        abilities: [
          {
            ability_id: "ab_draw",
            activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
            conditions: [],
            effects: [{ step: 1, action: AST_ACTIONS.DRAW, effect_type: "instant", count: { fixed_value: 1 } }],
          },
        ],
      },
    });
    const copyA = makeCard("copy_a", tid, "p1");
    const copyB = makeCard("copy_b", tid, "p1");
    const ability = AbilityLookup.getCardLogic(tid).sides.top.abilities[0];

    for (let i = 0; i < 4; i++) {
      expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: copyA, ability }).allowed).toBe(true);
      AbilityActivationTracker.recordActivation(room, { playerId: "p1", card: copyA, ability, itemId: `a_${i}` });
    }
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: copyA, ability }).allowed).toBe(false);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: copyB, ability }).allowed).toBe(true);
  });

  test("two distinct instant abilities on the same card share the 4/turn card cap", () => {
    const tid = "tpl_two_instant_abs";
    registerSyntheticTemplate(tid, {
      top: {
        abilities: [
          {
            ability_id: "ab_1",
            activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
            conditions: [],
            effects: [{ step: 1, action: AST_ACTIONS.DRAW, effect_type: "instant", count: { fixed_value: 1 } }],
          },
          {
            ability_id: "ab_2",
            activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
            conditions: [],
            effects: [{ step: 1, action: AST_ACTIONS.DRAW, effect_type: "instant", count: { fixed_value: 1 } }],
          },
        ],
      },
    });
    const card = makeCard("c_two_abs", tid, "p1");
    const [ab1, ab2] = AbilityLookup.getCardLogic(tid).sides.top.abilities;

    AbilityActivationTracker.recordActivation(room, { playerId: "p1", card, ability: ab1, itemId: "i1" });
    AbilityActivationTracker.recordActivation(room, { playerId: "p1", card, ability: ab1, itemId: "i2" });
    AbilityActivationTracker.recordActivation(room, { playerId: "p1", card, ability: ab2, itemId: "i3" });
    AbilityActivationTracker.recordActivation(room, { playerId: "p1", card, ability: ab2, itemId: "i4" });

    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card, ability: ab1 }).allowed).toBe(false);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card, ability: ab2 }).allowed).toBe(false);
  });

  test("multi-step ability counts as 1 activation and completes remaining steps on the 4th activation", () => {
    const tid = "tpl_multi_step";
    registerSyntheticTemplate(tid, {
      top: {
        abilities: [
          {
            ability_id: "ab_multi",
            activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
            conditions: [],
            effects: [
              { step: 1, action: AST_ACTIONS.DRAW, effect_type: "instant", count: { fixed_value: 1 } },
              { step: 2, action: AST_ACTIONS.DRAW, effect_type: "instant", count: { fixed_value: 1 } },
            ],
          },
        ],
      },
    });
    const card = makeCard("c_multi", tid, "p1");
    const ab = AbilityLookup.getCardLogic(tid).sides.top.abilities[0];

    // Pre-use 3 activations
    for (let i = 0; i < 3; i++) {
      AbilityActivationTracker.recordActivation(room, { playerId: "p1", card, ability: ab, itemId: `pre_${i}` });
    }

    // 4th activation has 2 steps sharing an _abilityGroupId
    const grp = "grp_4th";
    EffectChronicleService.enqueueCards(
      room,
      [
        { card, abilityId: "ab_multi", effectStepIndex: 0, abilityGroupId: grp },
        { card, abilityId: "ab_multi", effectStepIndex: 1, abilityGroupId: grp },
      ],
      "p1",
      "ACTIVATE"
    );

    const step1Cmd = new ResolveChronicleCommand(room, c1);
    step1Cmd.execute({ action: CHRONICLE_ACTIONS.EXECUTE, itemId: state.effectChronicle.items[0].id });

    // Step 1 recorded the 4th activation; Step 2 in the same group must STILL execute!
    expect(AbilityActivationTracker.getInstantActivationCount(room, "p1", card.id)).toBe(4);
    expect(state.effectChronicle.items.length).toBe(1);

    const step2Cmd = new ResolveChronicleCommand(room, c1);
    step2Cmd.execute({ action: CHRONICLE_ACTIONS.EXECUTE, itemId: state.effectChronicle.items[0].id });

    expect(AbilityActivationTracker.getInstantActivationCount(room, "p1", card.id)).toBe(4);
    expect(p1[ZONES.HAND].length).toBe(2);
    expect(state.effectChronicle.items.length).toBe(0);
  });

  test("ongoing-only abilities do not consume the 4/turn instant cap, while mixed instant+ongoing abilities do", () => {
    const ongoingOnly = {
      ability_id: "ab_ongoing",
      activation_mode: AST_ACTIVATION_MODES.STATIC,
      effects: [{ step: 1, action: AST_ACTIONS.PROTECT, effect_type: AST_EFFECT_TYPES.ONGOING, duration: "while_condition" }],
    };
    const mixed = {
      ability_id: "ab_mixed",
      activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
      effects: [
        { step: 1, action: AST_ACTIONS.DRAW, effect_type: AST_EFFECT_TYPES.INSTANT, duration: "instant" },
        { step: 2, action: AST_ACTIONS.PROTECT, effect_type: AST_EFFECT_TYPES.ONGOING, duration: "this_turn" },
      ],
    };
    const card = makeCard("c_mix", "tpl_none", "p1");

    expect(AbilityActivationTracker.hasInstantEffect(ongoingOnly)).toBe(false);
    expect(AbilityActivationTracker.hasInstantEffect(mixed)).toBe(true);

    for (let i = 0; i < 5; i++) {
      expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card, ability: ongoingOnly }).allowed).toBe(true);
      AbilityActivationTracker.recordActivation(room, { playerId: "p1", card, ability: ongoingOnly, itemId: `ong_${i}` });
    }
    expect(AbilityActivationTracker.getInstantActivationCount(room, "p1", card.id)).toBe(0);

    for (let i = 0; i < 4; i++) {
      expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card, ability: mixed }).allowed).toBe(true);
      AbilityActivationTracker.recordActivation(room, { playerId: "p1", card, ability: mixed, itemId: `mix_${i}` });
    }
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card, ability: mixed }).allowed).toBe(false);
    // Ongoing-only remains unaffected by instant cap
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card, ability: ongoingOnly }).allowed).toBe(true);
  });

  test("declined optional abilities and unmet conditions do not consume activation slots", () => {
    const tid = "tpl_optional_cond";
    registerSyntheticTemplate(tid, {
      top: {
        abilities: [
          {
            ability_id: "ab_opt",
            activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
            is_optional: true,
            conditions: [{ condition_type: "phase_check", phase: PHASES.BATTLE }],
            effects: [{ step: 1, action: AST_ACTIONS.DRAW, effect_type: "instant", count: { fixed_value: 1 } }],
          },
        ],
      },
    });
    const card = makeCard("c_opt", tid, "p1");

    EffectChronicleService.enqueueCards(room, [{ card, abilityId: "ab_opt", isOptional: true }], "p1", "ACTIVATE");
    new RespondOptionalAbilityCommand(room, c1).execute({
      itemId: state.effectChronicle.items[0].id,
      accepted: false,
    });
    expect(AbilityActivationTracker.getInstantActivationCount(room, "p1", card.id)).toBe(0);

    state.currentPhase = PHASES.PREP;
    EffectChronicleService.enqueueCards(room, [{ card, abilityId: "ab_opt" }], "p1", "ACTIVATE");
    new ResolveChronicleCommand(room, c1).execute({
      action: CHRONICLE_ACTIONS.EXECUTE,
      itemId: state.effectChronicle.items[0].id,
    });
    expect(AbilityActivationTracker.getInstantActivationCount(room, "p1", card.id)).toBe(0);
  });

  test("explicit limit modifiers enforce battle, turn, round, and game scopes and reset at exact boundaries", () => {
    const makeLimitedAbility = (id, per, count = 1) => ({
      ability_id: id,
      activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
      modifiers: [{ modifier_type: "limit", applies_to: "this_ability", limit_params: { count, per } }],
      effects: [{ step: 1, action: AST_ACTIONS.DRAW, effect_type: "instant", count: { fixed_value: 1 } }],
    });

    const cardBattle = makeCard("c_lim_battle", "tpl_none", "p1");
    const cardTurn = makeCard("c_lim_turn", "tpl_none", "p1");
    const cardRound = makeCard("c_lim_round", "tpl_none", "p1");
    const cardGame = makeCard("c_lim_game", "tpl_none", "p1");
    const abBattle = makeLimitedAbility("ab_battle", AST_LIMIT_SCOPES.BATTLE, 1);
    const abTurn = makeLimitedAbility("ab_turn", AST_LIMIT_SCOPES.TURN, 1);
    const abRound = makeLimitedAbility("ab_round", AST_LIMIT_SCOPES.ROUND, 1);
    const abGame = makeLimitedAbility("ab_game", AST_LIMIT_SCOPES.GAME, 1);

    AbilityActivationTracker.recordActivation(room, { playerId: "p1", card: cardBattle, ability: abBattle, itemId: "b1" });
    AbilityActivationTracker.recordActivation(room, { playerId: "p1", card: cardTurn, ability: abTurn, itemId: "t1" });
    AbilityActivationTracker.recordActivation(room, { playerId: "p1", card: cardRound, ability: abRound, itemId: "r1" });
    AbilityActivationTracker.recordActivation(room, { playerId: "p1", card: cardGame, ability: abGame, itemId: "g1" });

    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: cardBattle, ability: abBattle }).allowed).toBe(false);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: cardTurn, ability: abTurn }).allowed).toBe(false);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: cardRound, ability: abRound }).allowed).toBe(false);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: cardGame, ability: abGame }).allowed).toBe(false);

    // Battle reset clears only battle limit
    BattleService.reset(room);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: cardBattle, ability: abBattle }).allowed).toBe(true);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: cardTurn, ability: abTurn }).allowed).toBe(false);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: cardRound, ability: abRound }).allowed).toBe(false);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: cardGame, ability: abGame }).allowed).toBe(false);

    // Turn transition (p1 -> p2, same round) clears turn limit, preserves round and game limits
    state.currentPhase = PHASES.DISCARD;
    PhaseTransitionService.completePhaseAdvance(room, state, p1);
    expect(state.activePlayer).toBe("p2");
    expect(state.round).toBe(1);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: cardTurn, ability: abTurn }).allowed).toBe(true);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: cardRound, ability: abRound }).allowed).toBe(false);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: cardGame, ability: abGame }).allowed).toBe(false);

    // Round transition (p2 -> p1, round 1 -> 2) clears round limit, preserves game limit forever
    state.currentPhase = PHASES.DISCARD;
    PhaseTransitionService.completePhaseAdvance(room, state, p2);
    expect(state.activePlayer).toBe("p1");
    expect(state.round).toBe(2);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: cardRound, ability: abRound }).allowed).toBe(true);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card: cardGame, ability: abGame }).allowed).toBe(false);
  });

  test("usage limits are counted separately per controlling player (REG S. 22)", () => {
    const tid = "tpl_per_player";
    registerSyntheticTemplate(tid, {
      top: {
        modifiers: [{ modifier_type: "limit", applies_to: "this_side", limit_params: { count: 1, per: "turn" } }],
        abilities: [
          {
            ability_id: "ab_shared_lim",
            activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
            conditions: [],
            effects: [{ step: 1, action: AST_ACTIONS.DRAW, effect_type: "instant", count: { fixed_value: 1 } }],
          },
        ],
      },
    });
    const card = makeCard("c_ctrl", tid, "p1");
    const ability = AbilityLookup.getCardLogic(tid).sides.top.abilities[0];
    const sideModifiers = AbilityLookup.getSideLimitModifiers(tid);

    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card, ability, sideModifiers }).allowed).toBe(true);
    AbilityActivationTracker.recordActivation(room, { playerId: "p1", card, ability, itemId: "p1_act" });
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card, ability, sideModifiers }).allowed).toBe(false);

    // Opponent gaining control has their own separate usage count
    card.controllerId = "p2";
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p2", card, ability, sideModifiers }).allowed).toBe(true);
  });

  test("repeat accounting: repeat 3 times = 4 total activations; repeat 4 times capped at 4/turn or limit modifier (REG S. 69)", () => {
    const card = makeCard("c_rep", "tpl_none", "p1");
    const instantAb = {
      ability_id: "ab_rep",
      activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
      effects: [{ step: 1, action: AST_ACTIONS.DRAW, effect_type: "instant" }],
    };

    expect(AbilityActivationTracker.calculateTotalActivationsWithRepeat(3)).toBe(4);
    expect(AbilityActivationTracker.calculateTotalActivationsWithRepeat(0)).toBe(1);

    const plan3 = AbilityActivationTracker.resolveRepeatPlan(room, {
      playerId: "p1",
      card,
      ability: instantAb,
      repetitions: 3,
    });
    expect(plan3).toEqual({
      requestedRepetitions: 3,
      requestedTotalActivations: 4,
      allowedRepetitions: 3,
      allowedTotalActivations: 4,
      cappedByLimit: false,
      remainingAfterPlan: 0,
    });

    const plan4 = AbilityActivationTracker.resolveRepeatPlan(room, {
      playerId: "p1",
      card,
      ability: instantAb,
      repetitions: 4,
    });
    expect(plan4).toEqual({
      requestedRepetitions: 4,
      requestedTotalActivations: 5,
      allowedRepetitions: 3,
      allowedTotalActivations: 4,
      cappedByLimit: true,
      remainingAfterPlan: 0,
    });

    // If initial activation already happened + 1 prior use, only 2 repetitions remain
    AbilityActivationTracker.recordActivation(room, { playerId: "p1", card, ability: instantAb, itemId: "prev" });
    AbilityActivationTracker.recordActivation(room, { playerId: "p1", card, ability: instantAb, itemId: "init" });
    const planMid = AbilityActivationTracker.resolveRepeatPlan(room, {
      playerId: "p1",
      card,
      ability: instantAb,
      repetitions: 3,
      initialAlreadyRecorded: true,
    });
    expect(planMid.allowedRepetitions).toBe(2);
    expect(planMid.allowedTotalActivations).toBe(3);
    expect(planMid.cappedByLimit).toBe(true);

    // Explicit limit: 2 per battle caps repeat 3 times to 1 repetition (2 total)
    const limitedAb = {
      ...instantAb,
      modifiers: [{ modifier_type: "limit", applies_to: "this_ability", limit_params: { count: 2, per: "battle" } }],
    };
    const card2 = makeCard("c_rep2", "tpl_none", "p1");
    const planMod = AbilityActivationTracker.resolveRepeatPlan(room, {
      playerId: "p1",
      card: card2,
      ability: limitedAb,
      repetitions: 3,
    });
    expect(planMod.allowedTotalActivations).toBe(2);
    expect(planMod.allowedRepetitions).toBe(1);
    expect(planMod.cappedByLimit).toBe(true);
  });

  test("Chronicle Undo and future-Negate refundActivation restore both 4/turn cap and limit modifiers", () => {
    const tid = "tpl_undo_refund";
    registerSyntheticTemplate(tid, {
      top: {
        abilities: [
          {
            ability_id: "ab_lim",
            activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
            modifiers: [{ modifier_type: "limit", applies_to: "this_ability", limit_params: { count: 1, per: "turn" } }],
            conditions: [],
            effects: [{ step: 1, action: AST_ACTIONS.DRAW, effect_type: "instant", count: { fixed_value: 1 } }],
          },
        ],
      },
    });
    const card = makeCard("c_undo", tid, "p1");
    const ab = AbilityLookup.getCardLogic(tid).sides.top.abilities[0];

    EffectChronicleService.enqueueCards(room, [{ card, abilityId: "ab_lim" }], "p1", "ACTIVATE");
    const cmd = new ResolveChronicleCommand(room, c1);
    cmd.execute({ action: CHRONICLE_ACTIONS.EXECUTE, itemId: state.effectChronicle.items[0].id });

    expect(AbilityActivationTracker.getInstantActivationCount(room, "p1", card.id)).toBe(1);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card, ability: ab }).allowed).toBe(false);

    // Undo refunds the activation slot
    cmd.undo();
    expect(AbilityActivationTracker.getInstantActivationCount(room, "p1", card.id)).toBe(0);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card, ability: ab }).allowed).toBe(true);

    // Direct future-Negate refundActivation hook
    const rec = AbilityActivationTracker.recordActivation(room, {
      playerId: "p1",
      card,
      ability: ab,
      itemId: "future_neg_item",
    });
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card, ability: ab }).allowed).toBe(false);

    const refunded = AbilityActivationTracker.refundActivation(room, {
      activationId: rec.activationId,
      reason: "negated",
    });
    expect(refunded).toBe(1);
    expect(AbilityActivationTracker.getInstantActivationCount(room, "p1", card.id)).toBe(0);
    expect(AbilityActivationTracker.canActivate(room, { playerId: "p1", card, ability: ab }).allowed).toBe(true);
  });

  test("Arena Mode bypasses both the 4/turn instant cap and explicit limit modifiers", () => {
    state.isArenaMode = true;
    const card = makeCard("c_arena", "tpl_none", "p1");
    const ab = {
      ability_id: "ab_arena",
      activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
      modifiers: [{ modifier_type: "limit", applies_to: "this_ability", limit_params: { count: 1, per: "game" } }],
      effects: [{ step: 1, action: AST_ACTIONS.DRAW, effect_type: "instant" }],
    };

    for (let i = 0; i < 6; i++) {
      AbilityActivationTracker.recordActivation(room, { playerId: "p1", card, ability: ab, itemId: `ar_${i}` });
      const res = AbilityActivationTracker.canActivate(room, { playerId: "p1", card, ability: ab });
      expect(res.allowed).toBe(true);
      expect(res.bypassedArena).toBe(true);
    }
  });
});

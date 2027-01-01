import test from "node:test";
import assert from "node:assert/strict";
import { BOT_MESSAGES } from "../src/config.js";
import { AstMetadataLookup } from "../src/engine/AstMetadataLookup.js";
import { BasicTurnPolicy } from "../src/engine/BasicTurnPolicy.js";
import { BattleTacticsPolicy } from "../src/engine/BattleTacticsPolicy.js";
import { FSM_STATES, PhaseFsm } from "../src/engine/PhaseFsm.js";
import { ZONES } from "../../shared/zones.js";
import { ActionType } from "../../shared/actions.js";
import { CARD_TYPES } from "../../shared/card-constants.js";
import { BATTLE_STATE_REASON } from "../../shared/battleConstants.js";

const { PHASES, DRAW_STEPS } = BOT_MESSAGES;
const BOT_ID = "bot_session";
const OPP_ID = "opp_session";

function makeCard(overrides = {}) {
  return {
    id: overrides.id || "c_1",
    templateId: overrides.templateId || "",
    Name: overrides.Name || "Test Card",
    Type: overrides.Type || CARD_TYPES.HERO,
    Alignment: overrides.Alignment || "Good",
    Brigade: overrides.Brigade || "Blue",
    Strength: overrides.Strength !== undefined ? String(overrides.Strength) : "5",
    Toughness: overrides.Toughness !== undefined ? String(overrides.Toughness) : "5",
    IsCharacter: overrides.IsCharacter ?? false,
    IsEnhancement: overrides.IsEnhancement ?? false,
    controllerId: overrides.controllerId || BOT_ID,
    originalOwnerId: overrides.originalOwnerId || overrides.controllerId || BOT_ID,
    zone: overrides.zone || ZONES.HAND,
    counters: overrides.counters || {},
    ...overrides,
  };
}

function makeState(overrides = {}) {
  const botPlayer = {
    sessionId: BOT_ID,
    hand: [],
    territory: [],
    discard: [],
    land_of_bondage: [],
    ...(overrides.botPlayer || {}),
  };
  const oppPlayer = {
    sessionId: OPP_ID,
    hand: [],
    territory: [],
    discard: [],
    land_of_bondage: [],
    ...(overrides.oppPlayer || {}),
  };
  const { botPlayer: _b, oppPlayer: _o, ...rest } = overrides;

  return {
    round: 2,
    activePlayer: BOT_ID,
    currentPhase: PHASES.BATTLE,
    drawStep: DRAW_STEPS.NONE,
    priorityPlayerId: "",
    isArenaMode: false,
    winnerId: "",
    battlefield: [],
    effectChronicle: { items: [] },
    battle: {
      initiativePlayerId: "",
      specialInitiativePlayerId: "",
      initiativeOverridePlayerId: "",
      lastCardPlayedPlayerId: "",
      stateReason: BATTLE_STATE_REASON.LOSING_NUMBERS,
      rescueAttemptOccurred: true,
      blockOccurred: true,
      ...(overrides.battle || {}),
    },
    players: new Map([
      [BOT_ID, botPlayer],
      [OPP_ID, oppPlayer],
    ]),
    ...rest,
  };
}

function createTestLookup() {
  return new AstMetadataLookup({
    rawData: {
      enh_static_buff: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "buff_hero",
                activation_mode: "immediate",
                effects: [
                  {
                    step: 1,
                    action: "modify_stats",
                    strength_mod: 4,
                    toughness_mod: 4,
                    target: { selection_mode: "automatic_all", zone_owner: "controller", target_type: "hero", scope: ["battle"] },
                  },
                ],
              },
            ],
          },
        },
      },
      enh_vanilla_buff: {
        sides: {
          top: {
            abilities: [],
          },
        },
      },
      enh_draw_value: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "battle_draw",
                activation_mode: "immediate",
                effects: [
                  { step: 1, action: "draw", target: { zone_owner: "controller", scope: ["deck"] } },
                ],
              },
            ],
          },
        },
      },
      enh_protect_si: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "protect_hero",
                activation_mode: "immediate",
                effects: [
                  { step: 1, action: "protect", target: { zone_owner: "controller", scope: ["battle"] } },
                ],
              },
            ],
          },
        },
      },
      enh_interrupt_si: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "interrupt_battle",
                activation_mode: "immediate",
                effects: [
                  { step: 1, action: "interrupt", target: { zone_owner: "opponent", scope: ["battle"] } },
                ],
              },
            ],
          },
        },
      },
      enh_negate_si: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "negate_removal",
                activation_mode: "immediate",
                effects: [
                  { step: 1, action: "negate", target: { zone_owner: "opponent", scope: ["battle"] } },
                ],
              },
            ],
          },
        },
      },
      star_board: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "star_discard_opp",
                is_star: true,
                effects: [{ step: 1, action: "discard", target: { zone_owner: "opponent", scope: ["territory"] } }],
              },
            ],
          },
        },
      },
      star_draw: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "star_draw_2",
                is_star: true,
                effects: [{ step: 1, action: "draw", target: { zone_owner: "controller", scope: ["deck"] } }],
              },
            ],
          },
        },
      },
      star_self_harm: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "star_self_discard",
                is_star: true,
                is_optional: true,
                effects: [{ step: 1, action: "discard", target: { zone_owner: "controller", scope: ["hand"] } }],
              },
            ],
          },
        },
      },
      si_src_cbi_cbn: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_cbi_cbn_remove",
                activation_mode: "immediate",
                is_interruptible: false,
                is_negatable: false,
                modifiers: [
                  { modifier_type: "cannot_be_interrupted", applies_to: "this_ability" },
                  { modifier_type: "cannot_be_negated", applies_to: "this_ability" },
                ],
                effects: [{ step: 1, action: "discard", target: { zone_owner: "opponent", scope: ["battle"] } }],
              },
            ],
          },
        },
      },
      si_src_cbi_only: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_cbi_remove",
                activation_mode: "immediate",
                is_interruptible: false,
                is_negatable: true,
                effects: [{ step: 1, action: "discard", target: { zone_owner: "opponent", scope: ["battle"] } }],
              },
            ],
          },
        },
      },
      si_src_side_cbn: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_side_withdraw",
                activation_mode: "immediate",
                is_interruptible: true,
                is_negatable: true,
                modifiers: [],
                effects: [{ step: 1, action: "withdraw", target: { zone_owner: "opponent", scope: ["battle"] } }],
              },
              {
                ability_id: "ab_side_cbn_guard",
                activation_mode: "static",
                modifiers: [{ modifier_type: "cannot_be_negated", applies_to: "this_side" }],
                effects: [],
              },
            ],
          },
        },
      },
      si_src_side_level_mod_cbn: {
        sides: {
          top: {
            modifiers: [{ modifier_type: "cannot_be_negated", applies_to: "this_side" }],
            abilities: [
              {
                ability_id: "fallen_star_withdraw_heroes",
                activation_mode: "immediate",
                is_interruptible: true,
                is_negatable: true,
                modifiers: [],
                effects: [{ step: 1, action: "withdraw", target: { zone_owner: "opponent", scope: ["battle"] } }],
              },
            ],
          },
        },
      },
    },
  });
}

test("BattleTacticsPolicy plays an Enhancement with static modify_stats to turn a losing battle into a win", () => {
  const astLookup = createTestLookup();
  const policy = new BattleTacticsPolicy({ astLookup });

  const myHero = makeCard({ id: "h_1", Type: CARD_TYPES.HERO, Brigade: "Blue", Strength: "4", Toughness: "4", zone: ZONES.BATTLEFIELD });
  const oppEc = makeCard({ id: "ec_1", Type: CARD_TYPES.EC, Alignment: "Evil", Brigade: "Black", Strength: "7", Toughness: "7", controllerId: OPP_ID, zone: ZONES.BATTLEFIELD });
  const staticBuffEnh = makeCard({
    id: "enh_buff",
    templateId: "enh_static_buff",
    Name: "Valor of Blue",
    Type: CARD_TYPES.GE,
    Brigade: "Blue",
    IsEnhancement: true,
    Strength: "0",
    Toughness: "0",
  });

  const state = makeState({
    battlefield: [myHero, oppEc],
    battle: { initiativePlayerId: BOT_ID, stateReason: BATTLE_STATE_REASON.LOSING_NUMBERS },
    botPlayer: { hand: [staticBuffEnh] },
  });

  const action = policy.decideInitiativeAction(state, BOT_ID);
  assert.equal(action?.messageType, BOT_MESSAGES.MOVE_CARD);
  assert.equal(action?.payload.from, ZONES.HAND);
  assert.equal(action?.payload.to, ZONES.BATTLEFIELD);
  assert.equal(action?.payload.cardId, "enh_buff");
});

test("BattleTacticsPolicy avoids overkill when already winning cleanly, unless Enhancement yields extra non-combat value", () => {
  const astLookup = createTestLookup();
  const fsm = new PhaseFsm({ astLookup });

  const strongHero = makeCard({ id: "h_win", Type: CARD_TYPES.HERO, Brigade: "Blue", Strength: "9", Toughness: "9", zone: ZONES.BATTLEFIELD });
  const weakEc = makeCard({ id: "ec_lose", Type: CARD_TYPES.EC, Alignment: "Evil", Brigade: "Black", Strength: "4", Toughness: "4", controllerId: OPP_ID, zone: ZONES.BATTLEFIELD });
  const overkillEnh = makeCard({
    id: "enh_overkill",
    templateId: "enh_vanilla_buff",
    Name: "Extra Sword",
    Type: CARD_TYPES.GE,
    Brigade: "Blue",
    IsEnhancement: true,
    Strength: "3",
    Toughness: "3",
  });

  const winningState = makeState({
    battlefield: [strongHero, weakEc],
    battle: { initiativePlayerId: BOT_ID, stateReason: BATTLE_STATE_REASON.STALEMATE },
    botPlayer: { hand: [overkillEnh] },
  });

  const passRes = fsm.evaluate(winningState, BOT_ID);
  assert.equal(passRes.fsmState, FSM_STATES.BATTLE_INITIATIVE);
  assert.equal(passRes.action?.messageType, BOT_MESSAGES.PASS_INITIATIVE);

  const drawEnh = makeCard({
    id: "enh_draw",
    templateId: "enh_draw_value",
    Name: "Wisdom Scroll",
    Type: CARD_TYPES.GE,
    Brigade: "Blue",
    IsEnhancement: true,
    Strength: "1",
    Toughness: "1",
  });
  const winningWithDraw = makeState({
    battlefield: [strongHero, weakEc],
    battle: { initiativePlayerId: BOT_ID, stateReason: BATTLE_STATE_REASON.STALEMATE },
    botPlayer: { hand: [overkillEnh, drawEnh] },
  });

  const playDraw = fsm.evaluate(winningWithDraw, BOT_ID);
  assert.equal(playDraw.action?.messageType, BOT_MESSAGES.MOVE_CARD);
  assert.equal(playDraw.action?.payload.cardId, "enh_draw");
});

test("BattleTacticsPolicy Special Initiative plays only REG-legal interrupt/negate Enhancements and passes on non-control cards", () => {
  const astLookup = createTestLookup();
  const fsm = new PhaseFsm({ astLookup });

  const myHero = makeCard({ id: "h_1", Type: CARD_TYPES.HERO, Brigade: "Blue", Strength: "6", Toughness: "6", zone: ZONES.BATTLEFIELD });
  const oppEc = makeCard({ id: "ec_1", Type: CARD_TYPES.EC, Alignment: "Evil", Brigade: "Black", Strength: "6", Toughness: "6", controllerId: OPP_ID, zone: ZONES.BATTLEFIELD });
  const plainEnh = makeCard({
    id: "enh_plain",
    templateId: "enh_vanilla_buff",
    Type: CARD_TYPES.GE,
    Brigade: "Blue",
    IsEnhancement: true,
    Strength: "3",
    Toughness: "3",
  });
  const protectEnh = makeCard({
    id: "enh_protect",
    templateId: "enh_protect_si",
    Type: CARD_TYPES.GE,
    Brigade: "Blue",
    IsEnhancement: true,
    Strength: "0",
    Toughness: "0",
  });
  const interruptEnh = makeCard({
    id: "enh_interrupt",
    templateId: "enh_interrupt_si",
    Name: "Interrupting Grace",
    Type: CARD_TYPES.GE,
    Brigade: "Blue",
    IsEnhancement: true,
    Strength: "0",
    Toughness: "0",
  });
  const negateEnh = makeCard({
    id: "enh_negate",
    templateId: "enh_negate_si",
    Name: "Negating Shield",
    Type: CARD_TYPES.GE,
    Brigade: "Blue",
    IsEnhancement: true,
    Strength: "0",
    Toughness: "0",
  });

  // Non-control Enhancements (plain stats, protect, draw) must NOT be played in Special Initiative.
  const siPassState = makeState({
    battlefield: [myHero, oppEc],
    battle: { specialInitiativePlayerId: BOT_ID },
    botPlayer: { hand: [plainEnh, protectEnh] },
  });
  const siPass = fsm.evaluate(siPassState, BOT_ID);
  assert.equal(siPass.fsmState, FSM_STATES.SPECIAL_INITIATIVE);
  assert.equal(siPass.action?.messageType, BOT_MESSAGES.PASS_INITIATIVE);

  // Interrupt Enhancement IS played when available.
  const siInterruptState = makeState({
    battlefield: [myHero, oppEc],
    battle: { specialInitiativePlayerId: BOT_ID },
    botPlayer: { hand: [protectEnh, interruptEnh] },
  });
  const siInterrupt = fsm.evaluate(siInterruptState, BOT_ID);
  assert.equal(siInterrupt.action?.messageType, BOT_MESSAGES.MOVE_CARD);
  assert.equal(siInterrupt.action?.payload.cardId, "enh_interrupt");

  // Negate Enhancement is preferred over bare Interrupt.
  const siNegateState = makeState({
    battlefield: [myHero, oppEc],
    battle: { specialInitiativePlayerId: BOT_ID },
    botPlayer: { hand: [interruptEnh, negateEnh] },
  });
  const siNegate = fsm.evaluate(siNegateState, BOT_ID);
  assert.equal(siNegate.action?.messageType, BOT_MESSAGES.MOVE_CARD);
  assert.equal(siNegate.action?.payload.cardId, "enh_negate");
});

test("BasicTurnPolicy tactical block prefers winning EC over higher-stat-sum Mutual Destruction EC", () => {
  const policy = new BasicTurnPolicy({ astLookup: createTestLookup() });

  const attacker = makeCard({ id: "opp_h", Type: CARD_TYPES.HERO, Strength: "5", Toughness: "5", controllerId: OPP_ID, zone: ZONES.BATTLEFIELD });
  const mutualHighSumEc = makeCard({
    id: "ec_mutual",
    Name: "Glass Cannon",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "10",
    Toughness: "4",
    zone: ZONES.TERRITORY,
  });
  const cleanWinEc = makeCard({
    id: "ec_win",
    Name: "Solid Defender",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "6",
    Toughness: "6",
    zone: ZONES.TERRITORY,
  });

  const blockState = makeState({
    activePlayer: OPP_ID,
    battlefield: [attacker],
    battle: {
      stateReason: BATTLE_STATE_REASON.UNBLOCKED,
      rescueAttemptOccurred: true,
      blockOccurred: false,
    },
    botPlayer: { territory: [mutualHighSumEc, cleanWinEc] },
  });

  const blockAction = policy.decideBlockAction(blockState, BOT_ID);
  assert.equal(blockAction?.payload.cardId, "ec_win");

  // When only Mutual Destruction vs Loss exist, prefer Mutual Destruction even if Loss has higher stat sum.
  const strongAttacker = makeCard({ id: "opp_h2", Type: CARD_TYPES.HERO, Strength: "6", Toughness: "6", controllerId: OPP_ID, zone: ZONES.BATTLEFIELD });
  const mutualEc = makeCard({
    id: "ec_md",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "6",
    Toughness: "4",
    zone: ZONES.TERRITORY,
  });
  const losingHighSumEc = makeCard({
    id: "ec_loss",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "5",
    Toughness: "6",
    zone: ZONES.TERRITORY,
  });

  const mdState = makeState({
    activePlayer: OPP_ID,
    battlefield: [strongAttacker],
    battle: {
      stateReason: BATTLE_STATE_REASON.UNBLOCKED,
      rescueAttemptOccurred: true,
      blockOccurred: false,
    },
    botPlayer: { territory: [losingHighSumEc, mutualEc] },
  });
  assert.equal(policy.decideBlockAction(mdState, BOT_ID)?.payload.cardId, "ec_md");
});

test("BattleTacticsPolicy decideDrawSequenceAction prioritizes Draw/Resource Star cards before Board effects and skips harmful optional cards", () => {
  const astLookup = createTestLookup();
  const fsm = new PhaseFsm({ astLookup });

  const boardStar = makeCard({
    id: "s_board",
    templateId: "star_board",
    IsStarCard: true,
    availableActions: [{ type: ActionType.ACTIVATE_STAR_ABILITY }],
  });
  const drawStar = makeCard({
    id: "s_draw",
    templateId: "star_draw",
    IsStarCard: true,
    availableActions: [{ type: ActionType.ACTIVATE_STAR_ABILITY }],
  });
  const harmStar = makeCard({
    id: "s_harm",
    templateId: "star_self_harm",
    IsStarCard: true,
    availableActions: [{ type: ActionType.ACTIVATE_STAR_ABILITY, isMandatory: false }],
  });

  const drawState = makeState({
    currentPhase: PHASES.DRAW,
    drawStep: DRAW_STEPS.ACTIVE_STARS,
    priorityPlayerId: BOT_ID,
    botPlayer: { hand: [harmStar, boardStar, drawStar] },
  });

  const res = fsm.evaluate(drawState, BOT_ID);
  assert.equal(res.fsmState, FSM_STATES.DRAW_SEQUENCE);
  assert.equal(res.action?.messageType, BOT_MESSAGES.SUBMIT_DRAW_SEQUENCE);
  assert.deepEqual(res.action?.payload, {
    step: DRAW_STEPS.ACTIVE_STARS,
    orderedCardIds: ["s_draw", "s_board"],
  });
});

test("BattleTacticsPolicy decideDrawSequenceAction skips Vanilla Lost Souls and unmodeled cards without executable AST abilities", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      651296967: {
        sides: { top: { abilities: [] } },
      },
    },
  });
  const fsm = new PhaseFsm({ astLookup });

  const vanillaSoul = makeCard({
    id: "ls_vanilla",
    templateId: "651296967",
    Name: "Lost Soul Luke 15:15-16 (J)",
    Type: CARD_TYPES.LOST_SOUL,
    zone: ZONES.LAND_OF_BONDAGE,
    availableActions: [{ type: ActionType.ACTIVATE_ABILITY }],
  });
  const unmodeledSoul = makeCard({
    id: "ls_unknown",
    templateId: "999999999",
    Type: CARD_TYPES.LOST_SOUL,
    zone: ZONES.LAND_OF_BONDAGE,
    availableActions: [{ type: ActionType.ACTIVATE_ABILITY }],
  });

  const soulStepState = makeState({
    currentPhase: PHASES.DRAW,
    drawStep: DRAW_STEPS.ACTIVE_SOULS,
    priorityPlayerId: BOT_ID,
    botPlayer: { land_of_bondage: [vanillaSoul, unmodeledSoul] },
  });

  const res = fsm.evaluate(soulStepState, BOT_ID);
  assert.equal(res.fsmState, FSM_STATES.DRAW_SEQUENCE);
  assert.equal(res.action?.messageType, BOT_MESSAGES.SUBMIT_DRAW_SEQUENCE);
  assert.deepEqual(res.action?.payload, {
    step: DRAW_STEPS.ACTIVE_SOULS,
    orderedCardIds: [],
  });
});

test("BattleTacticsPolicy Special Initiative precheck skips interrupt/negate cards blocked by cannot_be_interrupted or cannot_be_negated", () => {
  const astLookup = createTestLookup();
  const policy = new BattleTacticsPolicy({ astLookup });

  assert.deepEqual(astLookup.getAbilityControlProtection("si_src_cbi_cbn", "ab_cbi_cbn_remove"), {
    cannotBeInterrupted: true,
    cannotBeNegated: true,
  });
  assert.deepEqual(astLookup.getAbilityControlProtection("si_src_cbi_only", "ab_cbi_remove"), {
    cannotBeInterrupted: true,
    cannotBeNegated: false,
  });
  assert.deepEqual(astLookup.getAbilityControlProtection("si_src_side_cbn", "ab_side_withdraw"), {
    cannotBeInterrupted: false,
    cannotBeNegated: true,
  });
  assert.deepEqual(
    astLookup.getAbilityControlProtection("si_src_side_level_mod_cbn", "fallen_star_withdraw_heroes"),
    {
      cannotBeInterrupted: false,
      cannotBeNegated: true,
    },
  );

  const myHero = makeCard({ id: "h_1", Type: CARD_TYPES.HERO, Brigade: "Blue", Strength: "6", Toughness: "6", zone: ZONES.BATTLEFIELD });
  const oppEc = makeCard({ id: "ec_1", Type: CARD_TYPES.EC, Alignment: "Evil", Brigade: "Black", Strength: "6", Toughness: "6", controllerId: OPP_ID, zone: ZONES.BATTLEFIELD });
  const interruptEnh = makeCard({
    id: "enh_interrupt",
    templateId: "enh_interrupt_si",
    Type: CARD_TYPES.GE,
    Brigade: "Blue",
    IsEnhancement: true,
    Strength: "0",
    Toughness: "0",
  });
  const negateEnh = makeCard({
    id: "enh_negate",
    templateId: "enh_negate_si",
    Type: CARD_TYPES.GE,
    Brigade: "Blue",
    IsEnhancement: true,
    Strength: "0",
    Toughness: "0",
  });

  // 1. Both CBI and CBN -> must pass (return null) even with both interrupt and negate in hand.
  const bothBlockedState = makeState({
    battlefield: [myHero, oppEc],
    battle: { specialInitiativePlayerId: BOT_ID },
    effectChronicle: {
      items: [{ id: "ci_1", templateId: "si_src_cbi_cbn", abilityId: "ab_cbi_cbn_remove", pendingSpecialInitiative: true }],
    },
    botPlayer: { hand: [interruptEnh, negateEnh] },
  });
  assert.equal(policy.decideSpecialInitiativeAction(bothBlockedState, BOT_ID), null);

  // 2. Side-level CBN only -> skips negate Enhancement, plays interrupt Enhancement instead.
  const cbnOnlyState = makeState({
    battlefield: [myHero, oppEc],
    battle: { specialInitiativePlayerId: BOT_ID },
    effectChronicle: {
      items: [{ id: "ci_2", templateId: "si_src_side_cbn", abilityId: "ab_side_withdraw" }],
    },
    botPlayer: { hand: [negateEnh, interruptEnh] },
  });
  assert.equal(policy.decideSpecialInitiativeAction(cbnOnlyState, BOT_ID)?.payload.cardId, "enh_interrupt");

  // 3. Side-level CBN with only negate in hand -> must pass (return null).
  const cbnOnlyNoInterruptState = makeState({
    battlefield: [myHero, oppEc],
    battle: { specialInitiativePlayerId: BOT_ID },
    effectChronicle: {
      items: [{ id: "ci_3", templateId: "si_src_side_cbn", abilityId: "ab_side_withdraw" }],
    },
    botPlayer: { hand: [negateEnh] },
  });
  assert.equal(policy.decideSpecialInitiativeAction(cbnOnlyNoInterruptState, BOT_ID), null);

  // 4. CBI only -> skips interrupt Enhancement, plays negate Enhancement; passes if only interrupt in hand.
  const cbiOnlyState = makeState({
    battlefield: [myHero, oppEc],
    battle: { specialInitiativePlayerId: BOT_ID },
    effectChronicle: {
      items: [{ id: "ci_4", templateId: "si_src_cbi_only", abilityId: "ab_cbi_remove" }],
    },
    botPlayer: { hand: [interruptEnh, negateEnh] },
  });
  assert.equal(policy.decideSpecialInitiativeAction(cbiOnlyState, BOT_ID)?.payload.cardId, "enh_negate");

  const cbiOnlyNoNegateState = makeState({
    battlefield: [myHero, oppEc],
    battle: { specialInitiativePlayerId: BOT_ID },
    effectChronicle: {
      items: [{ id: "ci_5", templateId: "si_src_cbi_only", abilityId: "ab_cbi_remove" }],
    },
    botPlayer: { hand: [interruptEnh] },
  });
  // 5. Side-object modifiers (sides.top.modifiers like 'The Fallen Star') also block negate-only SI plays.
  const sideObjCbnState = makeState({
    battlefield: [myHero, oppEc],
    battle: { specialInitiativePlayerId: BOT_ID },
    effectChronicle: {
      items: [{ id: "ci_6", templateId: "si_src_side_level_mod_cbn", abilityId: "fallen_star_withdraw_heroes" }],
    },
    botPlayer: { hand: [negateEnh] },
  });
  assert.equal(policy.decideSpecialInitiativeAction(sideObjCbnState, BOT_ID), null);
});

test("BattleTacticsPolicy rescue prefers Hero with matching hand Enhancement & On-Attack ability, and plays Dominants cleanly", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      tpl_hero_band: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "hero_band",
                activation_mode: "triggered",
                effects: [{ step: 1, action: "band", target: { zone_owner: "controller", scope: ["territory"] } }],
              },
            ],
          },
        },
      },
      tpl_good_dom: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "dom_rescue",
                activation_mode: "immediate",
                effects: [{ step: 1, action: "rescue", target: { zone_owner: "opponent" } }],
              },
            ],
          },
        },
      },
      tpl_evil_dom: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "dom_discard",
                activation_mode: "immediate",
                effects: [{ step: 1, action: "discard", target: { zone_owner: "opponent", scope: ["battle"] } }],
              },
            ],
          },
        },
      },
    },
  });
  const turnPolicy = new BasicTurnPolicy({ astLookup });

  const vanillaBiggerHero = makeCard({
    id: "h_vanilla",
    Type: CARD_TYPES.HERO,
    Brigade: "Red",
    Strength: "6",
    Toughness: "6",
    zone: ZONES.TERRITORY,
  });
  const blueAbilityHero = makeCard({
    id: "h_blue_ab",
    templateId: "tpl_hero_band",
    Type: CARD_TYPES.HERO,
    Brigade: "Blue",
    Strength: "5",
    Toughness: "5",
    zone: ZONES.TERRITORY,
  });
  const blueEnh = makeCard({
    id: "ge_blue",
    Type: CARD_TYPES.GE,
    Brigade: "Blue",
    IsEnhancement: true,
    Strength: "3",
    Toughness: "3",
    zone: ZONES.HAND,
  });
  const oppSoul = makeCard({
    id: "ls_opp",
    Type: CARD_TYPES.LOST_SOUL,
    Alignment: "Neutral",
    controllerId: OPP_ID,
    zone: ZONES.LAND_OF_BONDAGE,
  });

  const attackChoice = turnPolicy.decideRescueAttemptAction(
    makeState({
      activePlayer: BOT_ID,
      currentPhase: PHASES.BATTLE,
      battle: { rescueAttemptOccurred: false, stateReason: BATTLE_STATE_REASON.NO_BATTLE },
      botPlayer: { territory: [vanillaBiggerHero, blueAbilityHero], hand: [blueEnh] },
      oppPlayer: { land_of_bondage: [oppSoul], territory: [] },
    }),
    BOT_ID,
  );
  assert.equal(attackChoice?.payload.cardId, "h_blue_ab");

  // Good Dominant plays in Prep/Initiative when Lost Soul is available, never in Special Initiative.
  const goodDom = makeCard({
    id: "dom_good",
    templateId: "tpl_good_dom",
    Type: CARD_TYPES.DOMINANT,
    Alignment: "Good",
    Brigade: "",
    zone: ZONES.HAND,
  });
  const evilDom = makeCard({
    id: "dom_evil",
    templateId: "tpl_evil_dom",
    Type: CARD_TYPES.DOMINANT,
    Alignment: "Evil",
    Brigade: "",
    zone: ZONES.HAND,
  });

  const prepDom = turnPolicy.decidePrepAction(
    makeState({
      activePlayer: BOT_ID,
      currentPhase: PHASES.PREP,
      botPlayer: { hand: [goodDom, blueEnh] },
      oppPlayer: { land_of_bondage: [oppSoul] },
    }),
    BOT_ID,
  );
  assert.equal(prepDom?.payload.cardId, "dom_good");

  const battleDomDefense = turnPolicy.decideInitiativeAction(
    makeState({
      activePlayer: OPP_ID,
      currentPhase: PHASES.BATTLE,
      battlefield: [
        makeCard({ id: "opp_h", Type: CARD_TYPES.HERO, Strength: "9", Toughness: "9", controllerId: OPP_ID, zone: ZONES.BATTLEFIELD }),
        makeCard({ id: "my_ec", Type: CARD_TYPES.EC, Alignment: "Evil", Strength: "4", Toughness: "4", controllerId: BOT_ID, zone: ZONES.BATTLEFIELD }),
      ],
      battle: { initiativePlayerId: BOT_ID, stateReason: BATTLE_STATE_REASON.LOSING_NUMBERS, blockOccurred: true },
      botPlayer: { hand: [evilDom] },
    }),
    BOT_ID,
  );
  assert.equal(battleDomDefense?.payload.cardId, "dom_evil");
  assert.equal(battleDomDefense?.payload.to, ZONES.TERRITORY);
});

test("BattleTacticsPolicy checks add-to-battle Dominant (e.g. Warrior Overtaken) when bot has no characters left in battle", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      dom_warrior_overtaken: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_2_cost_discard_to_add_to_battle",
                activation_mode: "immediate",
                costs: [
                  {
                    step: 1,
                    action: "discard",
                    target: { zone_owner: "either", target_type: "hero", scope: ["territory"] },
                  },
                ],
                effects: [
                  {
                    step: 2,
                    action: "add to battle",
                    target: { zone_owner: "either", target_type: "character", alignment: "evil", scope: ["hand", "territory"] },
                  },
                ],
              },
            ],
          },
        },
      },
    },
  });
  const tactics = new BattleTacticsPolicy({ astLookup });
  const dom = makeCard({
    id: "dom_wo",
    templateId: "dom_warrior_overtaken",
    Name: "Warrior Overtaken [L]",
    Type: CARD_TYPES.DOMINANT,
    Alignment: "Evil",
    zone: ZONES.HAND,
  });
  const oppHero = makeCard({
    id: "opp_h",
    Name: "Attacker",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Strength: "8",
    Toughness: "8",
    controllerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const action = tactics.decideBattleSwingDominantAction(
    makeState({
      activePlayer: OPP_ID,
      currentPhase: PHASES.BATTLE,
      battlefield: [oppHero],
      battle: { initiativePlayerId: BOT_ID, stateReason: BATTLE_STATE_REASON.LOSING_NUMBERS, blockOccurred: true },
      botPlayer: { hand: [dom] },
    }),
    BOT_ID,
  );
  assert.equal(action?.payload.cardId, "dom_wo");
  assert.equal(action?.payload.to, ZONES.TERRITORY);
});

test("BattleTacticsPolicy chooses opposite alignment of active battle Enhancement over older Territory/Artifact cards for different-alignment dual cards (e.g. Three Woes)", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      dom_three_woes: {
        sides: {
          shared: {
            abilities: [
              {
                ability_id: "three_woes_place_and_negate",
                activation_mode: "immediate",
                effects: [
                  {
                    step: 1,
                    action: "place",
                    target: { selection_mode: "automatic_self", zone_owner: "controller", scope: ["in_play"], target_type: "curse", alignment: "evil" },
                  },
                  {
                    step: 2,
                    action: "negate",
                    target: {
                      selection_mode: "manual_controller",
                      zone_owner: "either",
                      scope: ["in_play", "set_aside"],
                      target_type: "card",
                      relative_filters: [
                        { attribute: "alignment", relation: "different", reference: "self" },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    },
  });
  const tactics = new BattleTacticsPolicy({ astLookup });

  const threeWoes = makeCard({
    id: "dom_tw",
    templateId: "dom_three_woes",
    Name: "Three Woes (RoJ)",
    Type: CARD_TYPES.DOMINANT,
    Alignment: "Good/Evil",
    zone: ZONES.HAND,
    controllerId: BOT_ID,
  });

  // Case 1: Opponent has an active Good Enhancement in Battle, plus older Evil Artifact & Evil Territory cards.
  // Bot must choose inGameAlignment: "Evil" so Three Woes can negate the active Good Enhancement in Battle.
  const myEc = makeCard({
    id: "bot_ec",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Strength: "5",
    Toughness: "5",
    controllerId: BOT_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const oppHero = makeCard({
    id: "opp_hero",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Strength: "6",
    Toughness: "6",
    controllerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const oppGoodBattleEnh = makeCard({
    id: "opp_ge_battle",
    Name: "Authority of Christ",
    Type: CARD_TYPES.GE,
    Alignment: "Good",
    Strength: "2",
    Toughness: "2",
    SpecialAbility: "Negate an evil card.",
    controllerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const oppOldEvilArtifact = makeCard({
    id: "opp_art_evil",
    Name: "Unholy Writ",
    Type: CARD_TYPES.ARTIFACT,
    Alignment: "Evil",
    SpecialAbility: "Deactivate at end of turn.",
    controllerId: OPP_ID,
    zone: ZONES.ARTIFACT,
  });
  const oppOldEvilTerr = makeCard({
    id: "opp_terr_evil",
    Name: "Idle Evil Card",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Strength: "7",
    Toughness: "7",
    controllerId: OPP_ID,
    zone: ZONES.TERRITORY,
  });

  const actionVsGoodBattle = tactics.decideBattleSwingDominantAction(
    makeState({
      activePlayer: OPP_ID,
      currentPhase: PHASES.BATTLE,
      battlefield: [myEc, oppHero, oppGoodBattleEnh],
      battle: { initiativePlayerId: BOT_ID, stateReason: BATTLE_STATE_REASON.LOSING_NUMBERS, blockOccurred: true },
      botPlayer: { hand: [threeWoes] },
      oppPlayer: { territory: [oppOldEvilTerr], artifact: [oppOldEvilArtifact] },
    }),
    BOT_ID,
  );
  assert.equal(actionVsGoodBattle?.payload.cardId, "dom_tw");
  assert.equal(actionVsGoodBattle?.payload.inGameAlignment, "Evil");

  // Case 2 (symmetric): Opponent has an active Evil Enhancement in Battle, plus older Good Artifact & Good Territory cards.
  // Bot must choose inGameAlignment: "Good" so Three Woes can negate the active Evil Enhancement in Battle.
  const myHero = makeCard({
    id: "bot_hero",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Strength: "5",
    Toughness: "5",
    controllerId: BOT_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const oppEc = makeCard({
    id: "opp_ec",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Strength: "6",
    Toughness: "6",
    controllerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const oppEvilBattleEnh = makeCard({
    id: "opp_ee_battle",
    Name: "Wickedness of the Belt",
    Type: CARD_TYPES.EE,
    Alignment: "Evil",
    Strength: "2",
    Toughness: "2",
    SpecialAbility: "Discard a Hero.",
    controllerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const oppOldGoodArtifact = makeCard({
    id: "opp_art_good",
    Name: "Ark of the Covenant",
    Type: CARD_TYPES.ARTIFACT,
    Alignment: "Good",
    SpecialAbility: "Old territory artifact.",
    controllerId: OPP_ID,
    zone: ZONES.ARTIFACT,
  });
  const oppOldGoodTerr = makeCard({
    id: "opp_terr_good",
    Name: "Idle Good Hero",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Strength: "7",
    Toughness: "7",
    controllerId: OPP_ID,
    zone: ZONES.TERRITORY,
  });
  const oppLostSoul = makeCard({
    id: "opp_ls",
    Type: CARD_TYPES.LOST_SOUL,
    Alignment: "Neutral",
    controllerId: OPP_ID,
    zone: ZONES.LAND_OF_BONDAGE,
  });

  const actionVsEvilBattle = tactics.decideBattleSwingDominantAction(
    makeState({
      activePlayer: BOT_ID,
      currentPhase: PHASES.BATTLE,
      battlefield: [myHero, oppEc, oppEvilBattleEnh],
      battle: { initiativePlayerId: BOT_ID, stateReason: BATTLE_STATE_REASON.LOSING_NUMBERS, blockOccurred: true },
      botPlayer: { hand: [threeWoes] },
      oppPlayer: {
        territory: [oppOldGoodTerr],
        artifact: [oppOldGoodArtifact],
        land_of_bondage: [oppLostSoul],
      },
    }),
    BOT_ID,
  );
  assert.equal(actionVsEvilBattle?.payload.cardId, "dom_tw");
  assert.equal(actionVsEvilBattle?.payload.inGameAlignment, "Good");
});

import test from "node:test";
import assert from "node:assert/strict";
import { BATTLE_STATE_REASON } from "../../shared/battleConstants.js";
import { BOT_MESSAGES } from "../src/config.js";
import { AstMetadataLookup } from "../src/engine/AstMetadataLookup.js";
import { FSM_STATES, PhaseFsm, isActiveDrawStep } from "../src/engine/PhaseFsm.js";
import { resolveDeckPath } from "../src/config.js";
import { parseSeriesArgs } from "../scripts/runBotSeries.js";

const { PHASES, DRAW_STEPS } = BOT_MESSAGES;
const BOT_ID = "bot_session";
const OPP_ID = "opp_session";

function createBaseState(overrides = {}) {
  return {
    round: 1,
    activePlayer: BOT_ID,
    currentPhase: PHASES.DRAW,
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
      stateReason: "NO_BATTLE",
    },
    ...overrides,
  };
}

test("isActiveDrawStep returns true only for active sub-steps", () => {
  assert.equal(isActiveDrawStep(DRAW_STEPS.ACTIVE_STARS), true);
  assert.equal(isActiveDrawStep(DRAW_STEPS.OPPONENT_STARS), true);
  assert.equal(isActiveDrawStep(DRAW_STEPS.ACTIVE_SOULS), true);
  assert.equal(isActiveDrawStep(DRAW_STEPS.OPPONENT_SOULS), true);
  assert.equal(isActiveDrawStep(DRAW_STEPS.NONE), false);
  assert.equal(isActiveDrawStep(DRAW_STEPS.COMPLETED), false);
  assert.equal(isActiveDrawStep(""), false);
});

test("PhaseFsm waits when match has not started and halts on game over", () => {
  const fsm = new PhaseFsm();

  const preStart = fsm.evaluate(createBaseState({ currentPhase: "" }), BOT_ID);
  assert.equal(preStart.fsmState, FSM_STATES.WAITING_FOR_MATCH);
  assert.equal(preStart.action, null);

  const gameOver = fsm.evaluate(createBaseState({ winnerId: OPP_ID }), BOT_ID);
  assert.equal(gameOver.fsmState, FSM_STATES.GAME_OVER);
  assert.equal(gameOver.action, null);
});

test("PhaseFsm handles drawStep priority for bot and waits when opponent has priority", () => {
  const fsm = new PhaseFsm();

  const botDraw = fsm.evaluate(
    createBaseState({
      drawStep: DRAW_STEPS.OPPONENT_STARS,
      activePlayer: OPP_ID,
      priorityPlayerId: BOT_ID,
    }),
    BOT_ID,
  );
  assert.equal(botDraw.fsmState, FSM_STATES.DRAW_SEQUENCE);
  assert.equal(botDraw.action?.messageType, BOT_MESSAGES.SUBMIT_DRAW_SEQUENCE);
  assert.deepEqual(botDraw.action?.payload, {
    step: DRAW_STEPS.OPPONENT_STARS,
    orderedCardIds: [],
  });

  const oppDraw = fsm.evaluate(
    createBaseState({
      drawStep: DRAW_STEPS.ACTIVE_STARS,
      activePlayer: BOT_ID,
      priorityPlayerId: OPP_ID,
    }),
    BOT_ID,
  );
  assert.equal(oppDraw.fsmState, FSM_STATES.DRAW_SEQUENCE);
  assert.equal(oppDraw.action, null);
});

test("PhaseFsm advances all own turn phases when unblocked", () => {
  const fsm = new PhaseFsm();

  for (const phase of Object.values(PHASES)) {
    const res = fsm.evaluate(createBaseState({ currentPhase: phase }), BOT_ID);
    assert.equal(res.fsmState, FSM_STATES.OWN_TURN_PHASE);
    assert.equal(res.action?.messageType, BOT_MESSAGES.NEXT_PHASE);
  }
});

test("PhaseFsm blocks nextPhase while chronicle items, AST prompt, or phase handshake are pending", () => {
  const fsm = new PhaseFsm();

  const withChronicle = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.PREP,
      effectChronicle: { items: [{ id: "item_1" }] },
    }),
    BOT_ID,
  );
  assert.equal(withChronicle.fsmState, FSM_STATES.WAITING_CHRONICLE);
  assert.equal(withChronicle.action, null);

  const withAstPrompt = fsm.evaluate(
    createBaseState({ currentPhase: PHASES.PREP }),
    BOT_ID,
    { hasActiveAstPrompt: true },
  );
  assert.equal(withAstPrompt.fsmState, FSM_STATES.WAITING_CHRONICLE);
  assert.equal(withAstPrompt.action, null);

  const withHandshake = fsm.evaluate(
    createBaseState({ currentPhase: PHASES.BATTLE }),
    BOT_ID,
    { awaitingPhaseTransition: true },
  );
  assert.equal(withHandshake.fsmState, FSM_STATES.WAITING_PHASE_HANDSHAKE);
  assert.equal(withHandshake.action, null);
});

test("PhaseFsm passes Special Initiative and normal Battle Initiative, without ping-ponging", () => {
  const fsm = new PhaseFsm();

  const specialInit = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.BATTLE,
      activePlayer: OPP_ID,
      effectChronicle: { items: [{ id: "si_item" }] },
      battle: {
        initiativePlayerId: OPP_ID,
        specialInitiativePlayerId: BOT_ID,
        initiativeOverridePlayerId: "",
        lastCardPlayedPlayerId: OPP_ID,
      },
    }),
    BOT_ID,
  );
  assert.equal(specialInit.fsmState, FSM_STATES.SPECIAL_INITIATIVE);
  assert.equal(specialInit.action?.messageType, BOT_MESSAGES.PASS_INITIATIVE);

  const normalInit = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.BATTLE,
      activePlayer: OPP_ID,
      battle: {
        initiativePlayerId: BOT_ID,
        specialInitiativePlayerId: "",
        initiativeOverridePlayerId: "",
        lastCardPlayedPlayerId: OPP_ID,
        stateReason: "LOSING_NUMBERS",
      },
    }),
    BOT_ID,
  );
  assert.equal(normalInit.fsmState, FSM_STATES.BATTLE_INITIATIVE);
  assert.equal(normalInit.action?.messageType, BOT_MESSAGES.PASS_INITIATIVE);

  // Opponent passed initiative back to active bot -> bot should advance phase instead of passing back.
  const overridePassBack = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.BATTLE,
      activePlayer: BOT_ID,
      battle: {
        initiativePlayerId: BOT_ID,
        specialInitiativePlayerId: "",
        initiativeOverridePlayerId: BOT_ID,
        lastCardPlayedPlayerId: BOT_ID,
        stateReason: "STALEMATE",
      },
    }),
    BOT_ID,
  );
  assert.equal(overridePassBack.fsmState, FSM_STATES.OWN_TURN_PHASE);
  assert.equal(overridePassBack.action?.messageType, BOT_MESSAGES.NEXT_PHASE);
});

test("PhaseFsm stays idle on opponent turn outside prompts and initiative", () => {
  const fsm = new PhaseFsm();
  const res = fsm.evaluate(
    createBaseState({ activePlayer: OPP_ID, currentPhase: PHASES.PREP }),
    BOT_ID,
  );
  assert.equal(res.fsmState, FSM_STATES.OPPONENT_TURN);
  assert.equal(res.action, null);
});

test("PhaseFsm passes stuck tabletop chronicle items when bot holds priority, but still waits for executable AST items", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      vanilla_ls: { sides: { top: { abilities: [] } } },
      ast_hero: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "hero_draw",
                effects: [{ step: 1, action: "draw", target: { zone_owner: "controller", scope: ["deck"] } }],
              },
            ],
          },
        },
      },
    },
  });
  const fsm = new PhaseFsm({ astLookup });

  const tabletopRes = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.DRAW,
      effectChronicle: {
        priorityPlayerId: BOT_ID,
        items: [{ id: "chron_tt", templateId: "vanilla_ls", abilityId: "", title: "Vanilla LS" }],
      },
    }),
    BOT_ID,
  );
  assert.equal(tabletopRes.fsmState, FSM_STATES.WAITING_CHRONICLE);
  assert.equal(tabletopRes.action?.messageType, BOT_MESSAGES.CHRONICLE_MESSAGES.RESOLVE_ITEM);
  assert.deepEqual(tabletopRes.action?.payload, {
    action: BOT_MESSAGES.CHRONICLE_ACTIONS.PASS,
    itemId: "chron_tt",
  });

  const astItemRes = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.BATTLE,
      effectChronicle: {
        priorityPlayerId: BOT_ID,
        items: [{ id: "chron_ast", templateId: "ast_hero", abilityId: "hero_draw", title: "AST Hero" }],
      },
    }),
    BOT_ID,
  );
  assert.equal(astItemRes.fsmState, FSM_STATES.WAITING_CHRONICLE);
  assert.equal(astItemRes.action, null);
});

test("PhaseFsm waits without advancing during unblocked battle and priority hold against human opponent, while Bot-vs-Bot keeps advancing", () => {
  const fsm = new PhaseFsm({ turnPolicy: null });

  const unblockedHuman = createBaseState({
    currentPhase: PHASES.BATTLE,
    isBotMatch: true,
    battle: {
      initiativePlayerId: "",
      specialInitiativePlayerId: "",
      initiativeOverridePlayerId: "",
      lastCardPlayedPlayerId: BOT_ID,
      stateReason: BATTLE_STATE_REASON.UNBLOCKED,
      rescueAttemptOccurred: true,
      blockOccurred: false,
      blockDeclined: false,
    },
  });
  const waitDefender = fsm.evaluate(unblockedHuman, BOT_ID);
  assert.equal(waitDefender.fsmState, FSM_STATES.BATTLE_WAIT_DEFENDER);
  assert.equal(waitDefender.action, null);

  // Once human defender explicitly passes block, bot advances Battle Phase
  const afterDecline = fsm.evaluate(
    {
      ...unblockedHuman,
      battle: { ...unblockedHuman.battle, blockDeclined: true },
    },
    BOT_ID,
  );
  assert.equal(afterDecline.fsmState, FSM_STATES.OWN_TURN_PHASE);
  assert.equal(afterDecline.action?.messageType, BOT_MESSAGES.NEXT_PHASE);

  // Bot-vs-Bot (isBotMatch: false) keeps immediate advance behavior
  const unblockedBotVsBot = fsm.evaluate(
    { ...unblockedHuman, isBotMatch: false },
    BOT_ID,
  );
  assert.equal(unblockedBotVsBot.fsmState, FSM_STATES.OWN_TURN_PHASE);
  assert.equal(unblockedBotVsBot.action?.messageType, BOT_MESSAGES.NEXT_PHASE);

  // Human priority hold ("Wait / React") halts phase advancement without timeout
  const heldState = createBaseState({
    currentPhase: PHASES.BATTLE,
    isBotMatch: true,
    phaseHoldPlayerId: OPP_ID,
  });
  const waitHold = fsm.evaluate(heldState, BOT_ID);
  assert.equal(waitHold.fsmState, FSM_STATES.WAITING_OPPONENT_HOLD);
  assert.equal(waitHold.action, null);
});

test("PhaseFsm passInit and passSI action keys include phaseHoldPlayerId to prevent deduplication deadlock", () => {
  const fsm = new PhaseFsm({ turnPolicy: null });

  const initHeld = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.BATTLE,
      activePlayer: OPP_ID,
      phaseHoldPlayerId: BOT_ID,
      battle: {
        initiativePlayerId: BOT_ID,
        specialInitiativePlayerId: "",
        initiativeOverridePlayerId: "",
        lastCardPlayedPlayerId: OPP_ID,
        stateReason: BATTLE_STATE_REASON.STALEMATE,
      },
    }),
    BOT_ID,
  );
  const initCleared = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.BATTLE,
      activePlayer: OPP_ID,
      phaseHoldPlayerId: "",
      battle: {
        initiativePlayerId: BOT_ID,
        specialInitiativePlayerId: "",
        initiativeOverridePlayerId: "",
        lastCardPlayedPlayerId: OPP_ID,
        stateReason: BATTLE_STATE_REASON.STALEMATE,
      },
    }),
    BOT_ID,
  );
  assert.notEqual(initHeld.action?.key, initCleared.action?.key);

  const siHeld = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.BATTLE,
      activePlayer: OPP_ID,
      phaseHoldPlayerId: BOT_ID,
      effectChronicle: { items: [{ id: "si_1" }] },
      battle: {
        initiativePlayerId: OPP_ID,
        specialInitiativePlayerId: BOT_ID,
        initiativeOverridePlayerId: "",
        lastCardPlayedPlayerId: OPP_ID,
      },
    }),
    BOT_ID,
  );
  const siCleared = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.BATTLE,
      activePlayer: OPP_ID,
      phaseHoldPlayerId: "",
      effectChronicle: { items: [{ id: "si_1" }] },
      battle: {
        initiativePlayerId: OPP_ID,
        specialInitiativePlayerId: BOT_ID,
        initiativeOverridePlayerId: "",
        lastCardPlayedPlayerId: OPP_ID,
      },
    }),
    BOT_ID,
  );
  assert.notEqual(siHeld.action?.key, siCleared.action?.key);
});

test("PhaseFsm actively passes in Awaiting Blocker (UNBLOCKED) when defending bot has no legal blocker", () => {
  const fsm = new PhaseFsm({ turnPolicy: { decideBlockAction: () => null } });

  const awaitingBlocker = createBaseState({
    currentPhase: PHASES.BATTLE,
    activePlayer: OPP_ID,
    battle: {
      initiativePlayerId: "",
      specialInitiativePlayerId: "",
      initiativeOverridePlayerId: "",
      lastCardPlayedPlayerId: OPP_ID,
      stateReason: BATTLE_STATE_REASON.UNBLOCKED,
      blockDeclined: false,
    },
  });

  const res = fsm.evaluate(awaitingBlocker, BOT_ID);
  assert.equal(res.fsmState, FSM_STATES.BATTLE_BLOCK);
  assert.equal(res.action?.messageType, BOT_MESSAGES.PASS_INITIATIVE);
});

test("PhaseFsm blocks nextPhase during pendingRescueSoulSelection, resolving chronicle, and active drawStep", () => {
  const fsm = new PhaseFsm({ turnPolicy: null });

  const rescuePending = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.BATTLE,
      battle: {
        initiativePlayerId: "",
        specialInitiativePlayerId: "",
        initiativeOverridePlayerId: "",
        lastCardPlayedPlayerId: BOT_ID,
        stateReason: BATTLE_STATE_REASON.UNBLOCKED,
        blockDeclined: true,
        pendingRescueSoulSelection: true,
      },
    }),
    BOT_ID,
  );
  assert.equal(rescuePending.fsmState, FSM_STATES.WAITING_CHRONICLE);
  assert.equal(rescuePending.action, null);

  const resolvingChronicle = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.PREP,
      effectChronicle: { items: [], isResolving: true },
    }),
    BOT_ID,
  );
  assert.equal(resolvingChronicle.fsmState, FSM_STATES.WAITING_CHRONICLE);
  assert.equal(resolvingChronicle.action, null);

  const activeDrawWait = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.DRAW,
      drawStep: DRAW_STEPS.ACTIVE_SOULS,
      priorityPlayerId: OPP_ID,
    }),
    BOT_ID,
  );
  assert.equal(activeDrawWait.fsmState, FSM_STATES.DRAW_SEQUENCE);
  assert.equal(activeDrawWait.action, null);
});

test("PhaseFsm never emits battlefield attack/block moves once phase has left PHASES.BATTLE", () => {
  let blockCalled = false;
  let rescueCalled = false;
  const fsm = new PhaseFsm({
    turnPolicy: {
      decidePrepAction: () => null,
      decideDiscardAction: () => null,
      decideBlockAction: () => {
        blockCalled = true;
        return {
          key: "move:block",
          messageType: BOT_MESSAGES.MOVE_CARD,
          payload: { from: "territory", to: "battlefield", cardId: "ec_1" },
          reason: "Illegal late block",
        };
      },
      decideRescueAttemptAction: () => {
        rescueCalled = true;
        return {
          key: "move:attack",
          messageType: BOT_MESSAGES.MOVE_CARD,
          payload: { from: "territory", to: "battlefield", cardId: "hero_1" },
          reason: "Illegal late attack",
        };
      },
    },
  });

  const postBattleDefender = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.DISCARD,
      activePlayer: OPP_ID,
      battle: {
        stateReason: BATTLE_STATE_REASON.UNBLOCKED,
        blockDeclined: false,
        initiativePlayerId: "",
        specialInitiativePlayerId: "",
      },
    }),
    BOT_ID,
  );
  assert.equal(blockCalled, false);
  assert.equal(postBattleDefender.action, null);

  const postBattleAttacker = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.DISCARD,
      activePlayer: BOT_ID,
      battle: {
        stateReason: BATTLE_STATE_REASON.NO_BATTLE,
        initiativePlayerId: "",
        specialInitiativePlayerId: "",
      },
    }),
    BOT_ID,
  );
  assert.equal(rescueCalled, false);
  assert.equal(postBattleAttacker.action?.messageType, BOT_MESSAGES.NEXT_PHASE);
});

test("PhaseFsm immediately sends passSI when Special Initiative removing ability is both CBI and CBN", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      tpl_cbi_cbn_flags: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "unstoppable_discard",
                is_interruptible: false,
                is_negatable: false,
                effects: [{ step: 1, action: "discard", target: { zone_owner: "opponent", scope: ["battle"] } }],
              },
            ],
          },
        },
      },
      tpl_cbi_cbn_mods: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "mod_banish",
                modifiers: [
                  { modifier_type: "cannot_be_interrupted", applies_to: "this_ability" },
                  { modifier_type: "cannot_be_negated", applies_to: "this_ability" },
                ],
                effects: [{ step: 1, action: "banish", target: { zone_owner: "opponent", scope: ["battle"] } }],
              },
            ],
          },
        },
      },
    },
  });

  let siPolicyInvoked = false;
  const fsm = new PhaseFsm({
    astLookup,
    turnPolicy: {
      decideSpecialInitiativeAction: () => {
        siPolicyInvoked = true;
        return {
          key: "move:illegal_si_enh",
          messageType: BOT_MESSAGES.MOVE_CARD,
          payload: { from: "hand", to: "battlefield", cardId: "enh_1" },
          reason: "Should not be played against CBI+CBN",
        };
      },
    },
  });

  const flagsRes = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.BATTLE,
      activePlayer: OPP_ID,
      effectChronicle: {
        items: [{ id: "si_1", templateId: "tpl_cbi_cbn_flags", abilityId: "unstoppable_discard", controllerId: OPP_ID }],
      },
      battle: {
        specialInitiativePlayerId: BOT_ID,
        lastCardPlayedPlayerId: OPP_ID,
      },
    }),
    BOT_ID,
  );
  assert.equal(siPolicyInvoked, false);
  assert.equal(flagsRes.fsmState, FSM_STATES.SPECIAL_INITIATIVE);
  assert.equal(flagsRes.action?.messageType, BOT_MESSAGES.PASS_INITIATIVE);

  // Also works when abilityId is empty on synced ChronicleItem (inferred from active-side removal ability).
  const modsRes = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.BATTLE,
      activePlayer: OPP_ID,
      effectChronicle: {
        items: [{ id: "si_2", templateId: "tpl_cbi_cbn_mods", abilityId: "", controllerId: OPP_ID }],
      },
      battle: {
        specialInitiativePlayerId: BOT_ID,
        lastCardPlayedPlayerId: OPP_ID,
      },
    }),
    BOT_ID,
  );
  assert.equal(siPolicyInvoked, false);
  assert.equal(modsRes.fsmState, FSM_STATES.SPECIAL_INITIATIVE);
  assert.equal(modsRes.action?.messageType, BOT_MESSAGES.PASS_INITIATIVE);
});

test("PhaseFsm suppresses battlefield moves while pendingTransitionLock is active and resolveDeckPath handles IDs & paths", () => {
  const fsm = new PhaseFsm({
    turnPolicy: {
      decideBlockAction: () => ({
        key: "move:block",
        messageType: BOT_MESSAGES.MOVE_CARD,
        payload: { from: "territory", to: "battlefield", cardId: "ec_1" },
        reason: "Should be suppressed by pendingTransitionLock",
      }),
    },
  });

  const locked = fsm.evaluate(
    createBaseState({
      currentPhase: PHASES.BATTLE,
      activePlayer: OPP_ID,
      battle: { stateReason: BATTLE_STATE_REASON.UNBLOCKED },
    }),
    BOT_ID,
    { pendingTransitionLock: true },
  );
  assert.equal(locked.fsmState, FSM_STATES.WAITING_PHASE_HANDSHAKE);
  assert.equal(locked.action, null);

  const byId = resolveDeckPath("bot_tournament_meta");
  const byRelPath = resolveDeckPath("decks\\bot_tournament_meta.json");
  assert.equal(byId, byRelPath);

  const seriesCfg = parseSeriesArgs([
    "--deck-a",
    "bot_tournament_meta",
    "--deck-b",
    "decks\\bot_tournament_meta.json",
  ]);
  assert.equal(seriesCfg.deckA, byId);
  assert.equal(seriesCfg.deckB, byId);
});

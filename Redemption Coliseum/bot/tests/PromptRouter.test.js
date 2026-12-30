import test from "node:test";
import assert from "node:assert/strict";
import { BOT_MESSAGES, TOAST_TYPES } from "../src/config.js";
import { ZONES } from "../../shared/zones.js";
import { CARD_TYPES } from "../../shared/card-constants.js";
import { BATTLE_STATE_REASON } from "../../shared/battleConstants.js";
import { ActionScheduler } from "../src/engine/ActionScheduler.js";
import {
  PromptRouter,
  buildOptionalAbilityResponse,
  buildTargetSelectionResponse,
} from "../src/engine/PromptRouter.js";

const { PHASES, DRAW_STEPS, AST_MESSAGES } = BOT_MESSAGES;
const BOT_ID = "bot_session";
const OPP_ID = "opp_session";

/**
 * Deterministic fake clock for testing ActionScheduler and PromptRouter reaction delays.
 */
function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();

  return {
    get now() {
      return now;
    },
    setTimer(fn, delay) {
      const id = nextId++;
      tasks.set(id, { id, fn, runAt: now + delay });
      return id;
    },
    clearTimer(id) {
      tasks.delete(id);
    },
    advanceBy(ms) {
      now += ms;
      while (true) {
        const due = Array.from(tasks.values())
          .filter((t) => t.runAt <= now)
          .sort((a, b) => a.runAt - b.runAt || a.id - b.id);
        if (due.length === 0) break;
        const next = due[0];
        tasks.delete(next.id);
        next.fn();
      }
    },
    pendingCount() {
      return tasks.size;
    },
  };
}

function createRouterHarness(options = {}) {
  const clock = createFakeClock();
  const sent = [];
  const scheduler = new ActionScheduler({
    setTimer: (fn, delay) => clock.setTimer(fn, delay),
    clearTimer: (id) => clock.clearTimer(id),
  });
  const router = new PromptRouter({
    sessionId: BOT_ID,
    send: (type, payload) => sent.push({ at: clock.now, type, payload }),
    reactionDelayMs: options.reactionDelayMs ?? 300,
    phaseRetryDelayMs: options.phaseRetryDelayMs ?? 1200,
    scheduler,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  return { clock, sent, router };
}

test("buildOptionalAbilityResponse accepts beneficial optional draw, declines harmful self-discard & SI, and picks best choice", () => {
  assert.deepEqual(
    buildOptionalAbilityResponse({
      itemId: "item_1",
      action: "draw",
      allowDecline: true,
    }),
    { itemId: "item_1", accepted: true },
  );

  assert.deepEqual(
    buildOptionalAbilityResponse({
      itemId: "item_harm",
      action: "discard",
      promptText: "Discard 1 card from your hand?",
      allowDecline: true,
    }),
    { itemId: "item_harm", accepted: false },
  );

  assert.deepEqual(
    buildOptionalAbilityResponse({
      itemId: "item_si",
      abilityId: "special_initiative",
      action: "special_initiative",
    }),
    { itemId: "item_si", accepted: false },
  );

  assert.deepEqual(
    buildOptionalAbilityResponse({
      itemId: "item_choice",
      allowDecline: false,
      choices: [
        { abilityId: "ab_1", label: "Opt 1", action: "draw", disabled: true },
        { abilityId: "ab_2", label: "Opt 2", action: "discard", disabled: false },
        { abilityId: "ab_3", label: "Opt 3", action: "bounce", disabled: false },
      ],
    }),
    { itemId: "item_choice", accepted: true, chosenAbilityId: "ab_2" },
  );

  assert.deepEqual(
    buildOptionalAbilityResponse({
      itemId: "item_all_disabled",
      allowDecline: false,
      choices: [{ abilityId: "ab_1", label: "Opt 1", action: "draw", disabled: true }],
    }),
    { itemId: "item_all_disabled", accepted: false },
  );
});

test("buildTargetSelectionResponse picks minTargets eligible card IDs, cancels if short, or selects first pile", () => {
  assert.deepEqual(
    buildTargetSelectionResponse({
      abilityId: "ab_card",
      itemId: "item_2",
      targetType: "card",
      eligibleCardIds: ["c1", "c2", "c3", "c4"],
      minTargets: 2,
      maxTargets: 3,
      canCancel: true,
    }),
    {
      abilityId: "ab_card",
      itemId: "item_2",
      selectedCardIds: ["c1", "c2"],
    },
  );

  assert.deepEqual(
    buildTargetSelectionResponse({
      abilityId: "ab_zero",
      itemId: "item_3",
      targetType: "card",
      eligibleCardIds: ["c1"],
      minTargets: 0,
      maxTargets: 1,
      canCancel: false,
    }),
    {
      abilityId: "ab_zero",
      itemId: "item_3",
      selectedCardIds: [],
    },
  );

  assert.deepEqual(
    buildTargetSelectionResponse({
      abilityId: "ab_short",
      itemId: "item_4",
      targetType: "card",
      eligibleCardIds: ["c1"],
      minTargets: 2,
      maxTargets: 2,
      canCancel: true,
    }),
    {
      abilityId: "ab_short",
      itemId: "item_4",
      cancelled: true,
    },
  );

  assert.deepEqual(
    buildTargetSelectionResponse({
      abilityId: "ab_pile",
      itemId: "item_5",
      targetType: "pile",
      eligiblePiles: [
        { id: "opp:deck", label: "Opp Deck", ownerId: OPP_ID, zone: "deck" },
        { id: "bot:deck", label: "My Deck", ownerId: BOT_ID, zone: "deck" },
      ],
      minTargets: 1,
      maxTargets: 1,
      canCancel: true,
    }),
    {
      abilityId: "ab_pile",
      itemId: "item_5",
      selectedPileId: "opp:deck",
    },
  );
});

test("PromptRouter respects configurable reaction delay and deduplicates repeated state changes", () => {
  const { clock, sent, router } = createRouterHarness({ reactionDelayMs: 350 });

  const state = {
    round: 1,
    activePlayer: BOT_ID,
    currentPhase: PHASES.DRAW,
    drawStep: DRAW_STEPS.ACTIVE_STARS,
    priorityPlayerId: BOT_ID,
    isArenaMode: false,
    winnerId: "",
    effectChronicle: { items: [] },
  };

  router.handleStateChange(state);
  router.handleStateChange({ ...state });
  clock.advanceBy(349);
  assert.equal(sent.length, 0);

  clock.advanceBy(1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, BOT_MESSAGES.SUBMIT_DRAW_SEQUENCE);
  assert.equal(sent[0].at, 350);

  // Subsequent identical state change must not emit a duplicate submitDrawSequence.
  router.handleStateChange({ ...state });
  clock.advanceBy(500);
  assert.equal(sent.length, 1);
});

test("PromptRouter handles phaseTransitionPrompt, waiting, and retry after declined handshake", () => {
  const { clock, sent, router } = createRouterHarness({
    reactionDelayMs: 250,
    phaseRetryDelayMs: 1000,
  });

  // Self-originated prompt is ignored; opponent prompt is accepted after reactionDelayMs.
  router.handleMessage(BOT_MESSAGES.PHASE_TRANSITION_PROMPT, {
    requestingPlayerId: BOT_ID,
    fromPhase: PHASES.PREP,
    toPhase: PHASES.BATTLE,
  });
  router.handleMessage(BOT_MESSAGES.PHASE_TRANSITION_PROMPT, {
    requestingPlayerId: OPP_ID,
    fromPhase: PHASES.BATTLE,
    toPhase: PHASES.DISCARD,
  });

  clock.advanceBy(250);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, BOT_MESSAGES.RESPOND_PHASE_TRANSITION);
  assert.deepEqual(sent[0].payload, { accept: true });

  // Bot requests phase advance, server sends phaseTransitionWaiting, opponent holds priority.
  const battleState = {
    round: 1,
    activePlayer: BOT_ID,
    currentPhase: PHASES.BATTLE,
    drawStep: DRAW_STEPS.NONE,
    priorityPlayerId: "",
    isArenaMode: false,
    winnerId: "",
    effectChronicle: { items: [] },
    battle: { initiativePlayerId: "", specialInitiativePlayerId: "", initiativeOverridePlayerId: "" },
  };
  router.handleStateChange(battleState);
  clock.advanceBy(250);
  assert.equal(sent[1].type, BOT_MESSAGES.NEXT_PHASE);

  router.handleMessage(BOT_MESSAGES.PHASE_TRANSITION_WAITING, {
    fromPhase: PHASES.BATTLE,
    toPhase: PHASES.DISCARD,
  });
  router.handleStateChange(battleState);
  clock.advanceBy(500);
  assert.equal(sent.length, 2);

  router.handleMessage(BOT_MESSAGES.PHASE_TRANSITION_RESOLVED, {
    accepted: false,
    fromPhase: PHASES.BATTLE,
    toPhase: PHASES.DISCARD,
  });
  clock.advanceBy(999);
  assert.equal(sent.length, 2);
  clock.advanceBy(1);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].type, BOT_MESSAGES.NEXT_PHASE);
});

test("PromptRouter setReactionDelayMs updates delay dynamically and clamps invalid values", () => {
  const { router } = createRouterHarness({ reactionDelayMs: 2000 });
  assert.equal(router.reactionDelayMs, 2000);
  router.setReactionDelayMs(500);
  assert.equal(router.reactionDelayMs, 500);
  router.setReactionDelayMs(3500);
  assert.equal(router.reactionDelayMs, 3500);
  router.setReactionDelayMs(-100);
  assert.equal(router.reactionDelayMs, 3500);
  router.setReactionDelayMs(Number.NaN);
  assert.equal(router.reactionDelayMs, 3500);
});

test("PromptRouter handles optional ability, target selection, cancelInteraction, and undo prompt", () => {
  const { clock, sent, router } = createRouterHarness({ reactionDelayMs: 200 });

  router.handleMessage(AST_MESSAGES.REQUEST_OPTIONAL_ABILITY, {
    itemId: "opt_1",
    cardTitle: "Test Hero",
    allowDecline: true,
    action: "draw",
  });
  clock.advanceBy(200);
  assert.equal(sent[0].type, AST_MESSAGES.RESPOND_OPTIONAL_ABILITY);
  assert.deepEqual(sent[0].payload, { itemId: "opt_1", accepted: true });

  router.handleMessage(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
    abilityId: "ab_1",
    itemId: "tgt_1",
    targetType: "card",
    eligibleCardIds: ["c10", "c20"],
    minTargets: 1,
    maxTargets: 1,
    canCancel: false,
  });
  clock.advanceBy(200);
  assert.equal(sent[1].type, AST_MESSAGES.SELECT_TARGET);
  assert.deepEqual(sent[1].payload, {
    abilityId: "ab_1",
    itemId: "tgt_1",
    selectedCardIds: ["c10"],
  });

  // Pending AST selection is aborted cleanly on cancelInteraction.
  router.handleMessage(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
    abilityId: "ab_cancel",
    itemId: "tgt_2",
    targetType: "card",
    eligibleCardIds: ["c30"],
    minTargets: 1,
    maxTargets: 1,
    canCancel: true,
  });
  router.handleMessage(AST_MESSAGES.CANCEL_INTERACTION, { reason: "cancelled" });
  clock.advanceBy(500);
  assert.equal(sent.length, 2);

  // Opponent undo confirmation is accepted.
  router.handleMessage(BOT_MESSAGES.UNDO_CONFIRMATION_PROMPT, {
    requestingPlayerId: OPP_ID,
    requestingPlayerName: "Human",
    count: 2,
  });
  clock.advanceBy(200);
  assert.equal(sent[2].type, BOT_MESSAGES.RESOLVE_UNDO);
  assert.deepEqual(sent[2].payload, { accepted: true, count: 2 });
});

test("PromptRouter stops pending actions when game ends", () => {
  const { clock, sent, router } = createRouterHarness({ reactionDelayMs: 200 });
  router.handleStateChange({
    round: 1,
    activePlayer: BOT_ID,
    currentPhase: PHASES.PREP,
    drawStep: DRAW_STEPS.NONE,
    winnerId: "",
  });
  assert.equal(clock.pendingCount(), 1);

  router.handleStateChange({
    round: 1,
    activePlayer: BOT_ID,
    currentPhase: PHASES.PREP,
    drawStep: DRAW_STEPS.NONE,
    winnerId: BOT_ID,
  });
  assert.equal(clock.pendingCount(), 0);
  clock.advanceBy(500);
  assert.equal(sent.length, 0);
});

test("PromptRouter ignores AST No valid targets toast and blocks rejected moveCard only on cardMoveFailed", () => {
  const { clock, sent, router } = createRouterHarness({ reactionDelayMs: 200 });

  const heroA = {
    id: "hero_a",
    Name: "Hero A",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Brigade: "Blue",
    Strength: "8",
    Toughness: "8",
    controllerId: BOT_ID,
    originalOwnerId: BOT_ID,
    zone: ZONES.HAND,
    counters: {},
  };
  const heroB = {
    id: "hero_b",
    Name: "Hero B",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Brigade: "Silver",
    Strength: "5",
    Toughness: "5",
    controllerId: BOT_ID,
    originalOwnerId: BOT_ID,
    zone: ZONES.HAND,
    counters: {},
  };

  const prepState = {
    round: 2,
    activePlayer: BOT_ID,
    currentPhase: PHASES.PREP,
    drawStep: DRAW_STEPS.NONE,
    isArenaMode: false,
    winnerId: "",
    battlefield: [],
    effectChronicle: { items: [] },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [heroA, heroB], territory: [], discard: [], land_of_bondage: [] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
    ]),
  };

  // 1. Dispatches Hero A first.
  router.handleStateChange(prepState);
  clock.advanceBy(200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, BOT_MESSAGES.MOVE_CARD);
  assert.equal(sent[0].payload.cardId, "hero_a");

  // 2. AST warning toast ("No valid targets.") after a moveCard must NOT block Hero A.
  router.handleMessage(BOT_MESSAGES.GAME_TOAST, {
    type: TOAST_TYPES.WARNING,
    message: "Hero A: No valid targets.",
  });
  clock.advanceBy(400);
  assert.equal(sent.length, 1);
  assert.equal(router.blockedMoveKeys.size, 0);

  // 3. Server rejects Hero A with cardMoveFailed -> bot blocks Hero A and schedules Hero B.
  router.handleMessage(BOT_MESSAGES.CARD_MOVE_FAILED, {
    cardId: "hero_a",
    from: ZONES.HAND,
    to: ZONES.TERRITORY,
    error: "Cannot move Hero A right now!",
  });
  clock.advanceBy(200);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].type, BOT_MESSAGES.MOVE_CARD);
  assert.equal(sent[1].payload.cardId, "hero_b");

  // 4. Server also rejects Hero B -> bot blocks Hero B and cleanly advances to nextPhase.
  router.handleMessage(BOT_MESSAGES.CARD_MOVE_FAILED, {
    cardId: "hero_b",
    from: ZONES.HAND,
    to: ZONES.TERRITORY,
    error: "Cannot move Hero B right now!",
  });
  clock.advanceBy(200);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].type, BOT_MESSAGES.NEXT_PHASE);

  // 5. Phase change clears blockedMoveKeys so Hero A is eligible again in Round 3 Prep.
  router.handleStateChange({
    ...prepState,
    round: 3,
    currentPhase: PHASES.PREP,
  });
  clock.advanceBy(200);
  assert.equal(sent.length, 4);
  assert.equal(sent[3].type, BOT_MESSAGES.MOVE_CARD);
  assert.equal(sent[3].payload.cardId, "hero_a");
});

test("PromptRouter holds battle phaseTransitionPrompt when a legal Evil Character can block", () => {
  const { clock, sent, router } = createRouterHarness({ reactionDelayMs: 200 });

  const oppHero = {
    id: "opp_hero",
    Name: "Attacker",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Brigade: "Blue",
    Strength: "6",
    Toughness: "6",
    controllerId: OPP_ID,
    originalOwnerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
    counters: {},
  };
  const myEc = {
    id: "my_ec",
    Name: "Blocker",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "7",
    Toughness: "7",
    controllerId: BOT_ID,
    originalOwnerId: BOT_ID,
    zone: ZONES.TERRITORY,
    counters: {},
  };

  router.handleStateChange({
    round: 2,
    activePlayer: OPP_ID,
    currentPhase: PHASES.BATTLE,
    drawStep: DRAW_STEPS.NONE,
    isArenaMode: false,
    winnerId: "",
    battlefield: [oppHero],
    effectChronicle: { items: [] },
    battle: {
      stateReason: BATTLE_STATE_REASON.UNBLOCKED,
      rescueAttemptOccurred: true,
      blockOccurred: false,
      initiativePlayerId: "",
      specialInitiativePlayerId: "",
      initiativeOverridePlayerId: "",
    },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [], territory: [myEc], discard: [], land_of_bondage: [] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
    ]),
  });

  // Cancel initial scheduled block so we specifically test phaseTransitionPrompt holding & re-triggering.
  router.handleMessage(BOT_MESSAGES.PHASE_TRANSITION_PROMPT, {
    requestingPlayerId: OPP_ID,
    fromPhase: PHASES.BATTLE,
    toPhase: PHASES.DISCARD,
  });

  clock.advanceBy(200);
  const responses = sent.map((m) => m.type);
  assert.ok(responses.includes(BOT_MESSAGES.MOVE_CARD), "Bot should dispatch block moveCard");
  const transitionReply = sent.find((m) => m.type === BOT_MESSAGES.RESPOND_PHASE_TRANSITION);
  assert.deepEqual(transitionReply?.payload, { accept: false });
});

test("PromptRouter waits without timeout for human opponent during unblocked battle and after Wait/React decline", () => {
  const { clock, sent, router } = createRouterHarness({
    reactionDelayMs: 200,
    phaseRetryDelayMs: 1000,
  });

  const baseBattleState = {
    round: 2,
    activePlayer: BOT_ID,
    currentPhase: PHASES.BATTLE,
    drawStep: DRAW_STEPS.NONE,
    isArenaMode: false,
    isBotMatch: true,
    phaseHoldPlayerId: "",
    winnerId: "",
    battlefield: [],
    effectChronicle: { items: [] },
    battle: {
      stateReason: BATTLE_STATE_REASON.UNBLOCKED,
      rescueAttemptOccurred: true,
      blockOccurred: false,
      blockDeclined: false,
      initiativePlayerId: "",
      specialInitiativePlayerId: "",
      initiativeOverridePlayerId: "",
    },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
    ]),
  };

  // 1. Unblocked battle against human: no nextPhase even after 60s
  router.handleStateChange(baseBattleState);
  clock.advanceBy(60000);
  assert.equal(sent.length, 0);

  // 2. Human clicks Pass in BattleHUD -> blockDeclined becomes true -> bot sends nextPhase
  const declinedBlockState = {
    ...baseBattleState,
    battle: { ...baseBattleState.battle, blockDeclined: true },
  };
  router.handleStateChange(declinedBlockState);
  clock.advanceBy(200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, BOT_MESSAGES.NEXT_PHASE);

  // 3. Human clicks Wait / React on Phase Transition modal -> NO retry timer even after 60s
  router.handleMessage(BOT_MESSAGES.PHASE_TRANSITION_WAITING, {
    fromPhase: PHASES.BATTLE,
    toPhase: PHASES.DISCARD,
  });
  router.handleMessage(BOT_MESSAGES.PHASE_TRANSITION_RESOLVED, {
    accepted: false,
    fromPhase: PHASES.BATTLE,
    toPhase: PHASES.DISCARD,
  });
  clock.advanceBy(60000);
  assert.equal(sent.length, 1, "Bot must not retry nextPhase on a timer against a human opponent");

  // 4. Server syncs phaseHoldPlayerId = OPP_ID -> bot still waits indefinitely
  router.handleStateChange({
    ...declinedBlockState,
    phaseHoldPlayerId: OPP_ID,
  });
  clock.advanceBy(60000);
  assert.equal(sent.length, 1);

  // 5. Human acts or releases hold (phaseHoldPlayerId cleared) -> bot resumes and sends nextPhase
  router.handleStateChange({
    ...declinedBlockState,
    phaseHoldPlayerId: "",
  });
  clock.advanceBy(200);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].type, BOT_MESSAGES.NEXT_PHASE);
});

test("PromptRouter remembers SI trigger cardId across chained SI response and prioritizes it in target selection", () => {
  const { clock, sent, router } = createRouterHarness({ reactionDelayMs: 100 });

  const oppHero = {
    id: "opp_hero_big",
    Name: "Chenaniah, Chief Singer",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Strength: "9",
    Toughness: "9",
    IsCharacter: true,
    controllerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
    counters: {},
  };
  const oppSiEnh = {
    id: "opp_si_enh",
    Name: "Royal Parade (LoC)",
    Type: CARD_TYPES.GOOD_ENHANCEMENT,
    Alignment: "Good",
    Strength: "0",
    Toughness: "0",
    IsCharacter: false,
    controllerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
    counters: {},
  };
  const botEc = {
    id: "bot_ec_1",
    Name: "Bot EC",
    Type: CARD_TYPES.EVIL_CHARACTER,
    Alignment: "Evil",
    Strength: "6",
    Toughness: "6",
    IsCharacter: true,
    controllerId: BOT_ID,
    zone: ZONES.BATTLEFIELD,
    counters: {},
  };

  router.handleStateChange({
    round: 2,
    activePlayer: OPP_ID,
    currentPhase: PHASES.BATTLE,
    drawStep: DRAW_STEPS.NONE,
    winnerId: "",
    battlefield: [oppHero, oppSiEnh, botEc],
    battle: { specialInitiativePlayerId: BOT_ID },
    effectChronicle: {
      items: [{ id: "ci_si", cardId: "opp_si_enh", controllerId: OPP_ID }],
      history: [],
    },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
    ]),
  });

  assert.equal(router.activeSiTriggerCardId, "opp_si_enh");

  // Simulate SI consumed and bot resolves target selection (negate) from chained SI card
  router.handleStateChange({
    round: 2,
    activePlayer: OPP_ID,
    currentPhase: PHASES.BATTLE,
    drawStep: DRAW_STEPS.NONE,
    winnerId: "",
    battlefield: [oppHero, oppSiEnh, botEc],
    battle: { specialInitiativePlayerId: "" },
    effectChronicle: { items: [], history: [] },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
    ]),
  });

  router.handleMessage(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
    itemId: "it_neg_chain",
    abilityId: "negate_target",
    action: "negate",
    targetType: "card",
    eligibleCardIds: ["opp_hero_big", "opp_si_enh"],
    minTargets: 1,
    maxTargets: 1,
    canCancel: false,
  });

  clock.advanceBy(100);
  const selectMsg = sent.find((m) => m.type === AST_MESSAGES.SELECT_TARGET);
  assert.ok(selectMsg, "Bot should send SELECT_TARGET response");
  assert.deepEqual(selectMsg.payload.selectedCardIds, ["opp_si_enh"]);
});

test("PromptRouter excludes rejected targets on retry and falls back to next candidate or cancel", () => {
  const { clock, sent, router } = createRouterHarness({ reactionDelayMs: 50 });

  const cardA = {
    id: "cand_a",
    Name: "Candidate A",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Strength: "8",
    Toughness: "8",
    controllerId: OPP_ID,
    originalOwnerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
    counters: {},
  };
  const cardB = {
    id: "cand_b",
    Name: "Candidate B",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Strength: "4",
    Toughness: "4",
    controllerId: OPP_ID,
    originalOwnerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
    counters: {},
  };

  router.handleStateChange({
    round: 2,
    activePlayer: OPP_ID,
    currentPhase: PHASES.BATTLE,
    drawStep: DRAW_STEPS.NONE,
    winnerId: "",
    battlefield: [cardA, cardB],
    battle: {},
    effectChronicle: { items: [{ id: "it_retry", cardId: "src_1", controllerId: BOT_ID }], history: [] },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
    ]),
  });

  // Initial prompt picks Candidate A
  router.handleMessage(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
    itemId: "it_retry",
    abilityId: "negate_target",
    action: "negate",
    targetType: "card",
    eligibleCardIds: ["cand_a", "cand_b"],
    minTargets: 1,
    maxTargets: 1,
    canCancel: true,
  });
  clock.advanceBy(50);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].payload.selectedCardIds, ["cand_a"]);

  // Server rejects Candidate A -> bot excludes cand_a and selects cand_b
  router.handleMessage(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
    itemId: "it_retry",
    abilityId: "negate_target",
    action: "negate",
    targetType: "card",
    eligibleCardIds: ["cand_a", "cand_b"],
    minTargets: 1,
    maxTargets: 1,
    canCancel: true,
    retryReason: "CARD_NOT_ELIGIBLE: cand_a",
    rejectedCardIds: ["cand_a"],
  });
  clock.advanceBy(50);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].payload.selectedCardIds, ["cand_b"]);

  // Server also rejects Candidate B -> no valid candidate remains, bot cancels
  router.handleMessage(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
    itemId: "it_retry",
    abilityId: "negate_target",
    action: "negate",
    targetType: "card",
    eligibleCardIds: ["cand_a", "cand_b"],
    minTargets: 1,
    maxTargets: 1,
    canCancel: true,
    retryReason: "CARD_NOT_ELIGIBLE: cand_b",
    rejectedCardIds: ["cand_b"],
  });
  clock.advanceBy(50);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].payload.cancelled, true);
});

test("PromptRouter locks territory-to-battlefield moves after passInitiative or nextPhase until next handleStateChange", () => {
  const { clock, sent, router } = createRouterHarness({ reactionDelayMs: 50 });

  const myEc = {
    id: "bot_ec",
    Name: "Guard",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Strength: "5",
    Toughness: "5",
    controllerId: BOT_ID,
    originalOwnerId: BOT_ID,
    zone: ZONES.TERRITORY,
  };
  const oppHero = {
    id: "opp_hero",
    Name: "Attacker",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Strength: "5",
    Toughness: "5",
    controllerId: OPP_ID,
    originalOwnerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
  };

  // Bot holds initiative with no playable cards -> sends passInitiative and activates pendingTransitionLock.
  router.handleStateChange({
    round: 2,
    activePlayer: OPP_ID,
    currentPhase: PHASES.BATTLE,
    drawStep: DRAW_STEPS.NONE,
    winnerId: "",
    battlefield: [oppHero, myEc],
    battle: {
      initiativePlayerId: BOT_ID,
      stateReason: BATTLE_STATE_REASON.LOSING_NUMBERS,
      blockOccurred: true,
      rescueAttemptOccurred: true,
    },
    effectChronicle: { items: [] },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [], territory: [myEc], discard: [], land_of_bondage: [] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
    ]),
  });

  clock.advanceBy(50);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, BOT_MESSAGES.PASS_INITIATIVE);
  assert.equal(router.pendingTransitionLock, true);

  // Even if cancelInteraction triggers re-evaluation before the next state update arrives, no move is dispatched.
  router.handleMessage(AST_MESSAGES.CANCEL_INTERACTION, {});
  clock.advanceBy(100);
  assert.equal(sent.length, 1);

  // Next state update clears the lock and allows normal evaluation.
  router.handleStateChange({
    round: 2,
    activePlayer: BOT_ID,
    currentPhase: PHASES.PREP,
    drawStep: DRAW_STEPS.NONE,
    winnerId: "",
    battlefield: [],
    battle: { stateReason: BATTLE_STATE_REASON.NO_BATTLE },
    effectChronicle: { items: [] },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [], territory: [myEc], discard: [], land_of_bondage: [] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
    ]),
  });
  assert.equal(router.pendingTransitionLock, false);
  clock.advanceBy(50);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].type, BOT_MESSAGES.NEXT_PHASE);
  assert.equal(router.pendingTransitionLock, true);
});

test("PromptRouter Prep safeguard blocks silently dropped moveCard after timeout and advances to nextPhase", () => {
  const { clock, sent, router } = createRouterHarness({ reactionDelayMs: 100 });
  router.moveTimeoutMs = 1000;

  const artCard = {
    id: "art_stuck",
    Name: "Stuck Artifact",
    Type: CARD_TYPES.ARTIFACT,
    Alignment: "Good",
    controllerId: BOT_ID,
    originalOwnerId: BOT_ID,
    zone: ZONES.HAND,
    counters: {},
  };

  const prepState = {
    round: 2,
    activePlayer: BOT_ID,
    currentPhase: PHASES.PREP,
    drawStep: DRAW_STEPS.NONE,
    isArenaMode: false,
    winnerId: "",
    battlefield: [],
    effectChronicle: { items: [] },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [artCard], territory: [], artifact: [], discard: [], land_of_bondage: [] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [], artifact: [], discard: [], land_of_bondage: [] }],
    ]),
  };

  // 1. Dispatch Hero/Card in Prep -> server never confirms nor sends cardMoveFailed.
  const stuckHero = {
    id: "hero_stuck",
    Name: "Stuck Hero",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Brigade: "Blue",
    Strength: "6",
    Toughness: "6",
    controllerId: BOT_ID,
    originalOwnerId: BOT_ID,
    zone: ZONES.HAND,
    counters: {},
  };
  prepState.players.get(BOT_ID).hand = [stuckHero, artCard];
  router.handleStateChange(prepState);
  clock.advanceBy(100);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, BOT_MESSAGES.MOVE_CARD);
  const firstCardId = sent[0].payload.cardId;
  const secondCardId = firstCardId === "art_stuck" ? "hero_stuck" : "art_stuck";

  // 2. First fallback timeout fires -> blocks first stuck move and schedules the second card.
  clock.advanceBy(1000);
  clock.advanceBy(100);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].type, BOT_MESSAGES.MOVE_CARD);
  assert.equal(sent[1].payload.cardId, secondCardId);

  // 3. Second fallback timeout fires -> blocks second stuck move and advances to nextPhase (no permanent hang).
  clock.advanceBy(1000);
  clock.advanceBy(100);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].type, BOT_MESSAGES.NEXT_PHASE);
});

test("PromptRouter unblocks in-flight Prep move when cardMoveFailed arrives with mismatched zone or gameError", () => {
  const { clock, sent, router } = createRouterHarness({ reactionDelayMs: 100 });

  const hero = {
    id: "hero_err",
    Name: "Err Hero",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Brigade: "Blue",
    Strength: "5",
    Toughness: "5",
    controllerId: BOT_ID,
    originalOwnerId: BOT_ID,
    zone: ZONES.HAND,
    counters: {},
  };
  const prepState = {
    round: 2,
    activePlayer: BOT_ID,
    currentPhase: PHASES.PREP,
    drawStep: DRAW_STEPS.NONE,
    isArenaMode: false,
    winnerId: "",
    battlefield: [],
    effectChronicle: { items: [] },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [hero], territory: [], discard: [], land_of_bondage: [] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
    ]),
  };

  router.handleStateChange(prepState);
  clock.advanceBy(100);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, BOT_MESSAGES.MOVE_CARD);

  // Even if server sends generic gameError without cardMoveFailed, bot discards failed move and advances.
  router.handleMessage(BOT_MESSAGES.GAME_ERROR, { message: "Move rejected internally" });
  clock.advanceBy(100);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].type, BOT_MESSAGES.NEXT_PHASE);
});

test("PromptRouter handles interactive starting-player picks and turn order in headless Bot-vs-Bot while waiting for human in Single Player", () => {
  const { router: headlessRouter, clock: hClock, sent: hSent } = createRouterHarness({
    reactionDelayMs: 80,
  });

  // 1a. Headless Bot-vs-Bot Rarity Draw picking (picks first available slot)
  headlessRouter.handleStateChange({
    awaitingFirstPlayerChoice: true,
    firstPlayerRollWinnerId: "",
    firstPlayerRollJson: JSON.stringify({
      method: "rarity_draw",
      stage: "picking",
      sequenceId: 2,
      rarityDraw: {
        totalSlots: 4,
        activePickerId: BOT_ID,
        pickedSlotsByPlayer: { [OPP_ID]: 0 },
      },
    }),
    isBotMatch: false,
    currentPhase: "",
    winnerId: "",
  });
  hClock.advanceBy(80);
  assert.equal(hSent.length, 1);
  assert.equal(hSent[0].type, BOT_MESSAGES.CHOOSE_FIRST_PLAYER);
  assert.deepEqual(hSent[0].payload, { action: "pick", slotIndex: 1 });

  // 1b. Headless Bot-vs-Bot RPS picking + reroll after tie
  headlessRouter.handleStateChange({
    awaitingFirstPlayerChoice: true,
    firstPlayerRollWinnerId: "",
    firstPlayerRollJson: JSON.stringify({
      method: "rps",
      stage: "picking",
      sequenceId: 3,
      rpsPicking: { lockedPlayerIds: [], tieCount: 1, lastTieThrow: "rock" },
    }),
    isBotMatch: false,
    currentPhase: "",
    winnerId: "",
  });
  hClock.advanceBy(80);
  assert.equal(hSent.length, 2);
  assert.equal(hSent[1].payload.action, "pick");
  assert.ok(["rock", "paper", "scissors"].includes(hSent[1].payload.rpsThrow));

  // 1c. Headless Bot-vs-Bot resolved turn-order choice
  headlessRouter.handleStateChange({
    awaitingFirstPlayerChoice: true,
    firstPlayerRollWinnerId: BOT_ID,
    firstPlayerRollJson: JSON.stringify({
      method: "rps",
      stage: "resolved",
      sequenceId: 4,
      winnerId: BOT_ID,
      loserId: OPP_ID,
    }),
    isBotMatch: false,
    currentPhase: "",
    winnerId: "",
  });
  hClock.advanceBy(80);
  assert.equal(hSent.length, 3);
  assert.deepEqual(hSent[2].payload, { action: "turn_order", choice: "first" });

  // 2. Single-Player vs Human (isBotMatch: true) -> never hijacks picks or Continue
  const { router: spRouter, clock: spClock, sent: spSent } = createRouterHarness({
    reactionDelayMs: 80,
  });
  spRouter.handleStateChange({
    awaitingFirstPlayerChoice: true,
    firstPlayerRollWinnerId: BOT_ID,
    firstPlayerRollJson: JSON.stringify({
      method: "coin",
      stage: "picking",
      sequenceId: 1,
      coin: { assignedFaces: {} },
    }),
    isBotMatch: true,
    currentPhase: "",
    winnerId: "",
  });
  spClock.advanceBy(500);
  assert.equal(spSent.length, 0);
});

test("PromptRouter preserves human attacker pre-block action window after Hero push and blocks once phase transition is requested", () => {
  const { clock, sent, router } = createRouterHarness({
    reactionDelayMs: 100,
    phaseRetryDelayMs: 500,
  });

  const myEc = {
    id: "ec_guard",
    Name: "Guard",
    Type: "Evil Character",
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "8",
    Toughness: "8",
    IsCharacter: true,
    zone: ZONES.TERRITORY,
    controllerId: BOT_ID,
  };
  const oppHero = {
    id: "hero_attacker",
    Name: "Attacker Hero",
    Type: "Hero",
    Alignment: "Good",
    Brigade: "Blue",
    Strength: "6",
    Toughness: "6",
    IsCharacter: true,
    zone: ZONES.BATTLEFIELD,
    controllerId: OPP_ID,
  };

  const unblockedAfterHeroAbility = {
    round: 2,
    activePlayer: OPP_ID,
    currentPhase: PHASES.BATTLE,
    drawStep: DRAW_STEPS.NONE,
    isArenaMode: false,
    isBotMatch: true,
    phaseHoldPlayerId: "",
    winnerId: "",
    battlefield: [oppHero],
    effectChronicle: { items: [], isResolving: false },
    battle: {
      stateReason: BATTLE_STATE_REASON.UNBLOCKED,
      rescueAttemptOccurred: true,
      blockOccurred: false,
      blockDeclined: false,
      initiativePlayerId: "",
      specialInitiativePlayerId: "",
      initiativeOverridePlayerId: "",
    },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [], territory: [myEc], discard: [], land_of_bondage: [] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
    ]),
  };

  // 1. After Hero push and ability resolution, bot must NOT block immediately against human attacker
  router.handleStateChange(unblockedAfterHeroAbility);
  clock.advanceBy(2000);
  assert.equal(sent.length, 0, "Bot should preserve human attacker's pre-block action window");

  // 2. Human attacker finishes pre-block actions and requests Next Phase -> bot holds once and blocks
  router.handleMessage(BOT_MESSAGES.PHASE_TRANSITION_PROMPT, {
    requestingPlayerId: OPP_ID,
    fromPhase: PHASES.BATTLE,
    toPhase: PHASES.DISCARD,
  });
  clock.advanceBy(100);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, BOT_MESSAGES.RESPOND_PHASE_TRANSITION);
  assert.deepEqual(sent[0].payload, { accept: false });

  // Server broadcasts PHASE_TRANSITION_RESOLVED { accepted: false } and sets phaseHoldPlayerId = BOT_ID
  router.handleMessage(BOT_MESSAGES.PHASE_TRANSITION_RESOLVED, {
    accepted: false,
    fromPhase: PHASES.BATTLE,
    toPhase: PHASES.DISCARD,
  });
  router.handleStateChange({
    ...unblockedAfterHeroAbility,
    phaseHoldPlayerId: BOT_ID,
  });

  clock.advanceBy(100);
  const blockMoves = sent.filter((m) => m.type === BOT_MESSAGES.MOVE_CARD);
  assert.equal(blockMoves.length, 1, "Bot should present blocker once after attacker passes window");
  assert.equal(blockMoves[0].payload.cardId, "ec_guard");
  assert.equal(blockMoves[0].payload.to, ZONES.BATTLEFIELD);
});

test("PromptRouter activates unused Once-per-game manual ability in Territory and stops after consumption or warning", () => {
  const { clock, sent, router } = createRouterHarness({ reactionDelayMs: 50 });

  const accumulator = {
    id: "ec_accum",
    templateId: "-1117292569",
    Name: "The Accumulator (GoC)",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Orange",
    Strength: "7",
    Toughness: "7",
    controllerId: BOT_ID,
    originalOwnerId: BOT_ID,
    zone: ZONES.TERRITORY,
    isFaceDown: false,
    hasManualAbility: true,
    counters: {},
  };

  const makePrepState = (hasManualAbility) => ({
    round: 2,
    activePlayer: BOT_ID,
    currentPhase: PHASES.PREP,
    drawStep: DRAW_STEPS.COMPLETED,
    isArenaMode: false,
    winnerId: "",
    battlefield: [],
    battle: {},
    effectChronicle: { items: [], history: [] },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [], territory: [{ ...accumulator, hasManualAbility }], discard: [], land_of_bondage: [] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
    ]),
  });

  // 1. Unused Once-per-game manual ability -> bot sends ACTIVATE_ABILITY
  router.handleStateChange(makePrepState(true));
  clock.advanceBy(100);
  const activateMsgs = sent.filter((m) => m.type === BOT_MESSAGES.ACTIVATE_ABILITY);
  assert.equal(activateMsgs.length, 1);
  assert.deepEqual(activateMsgs[0].payload, { cardId: "ec_accum" });

  // 2. After consumption (hasManualAbility = false) -> bot advances phase instead of re-activating
  router.handleStateChange(makePrepState(false));
  clock.advanceBy(100);
  assert.equal(sent.filter((m) => m.type === BOT_MESSAGES.ACTIVATE_ABILITY).length, 1);
  assert.equal(sent[sent.length - 1].type, BOT_MESSAGES.NEXT_PHASE);
});

test("PromptRouter never re-triggers a manual once-per-game ability in a loop when hasManualAbility stays true across phases", () => {
  const { clock, sent, router } = createRouterHarness({ reactionDelayMs: 100 });
  const ananias = {
    id: "hero_ananias_1",
    Name: "Ananias of Damascus",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Brigade: "Clay",
    Strength: "5",
    Toughness: "5",
    controllerId: BOT_ID,
    originalOwnerId: BOT_ID,
    zone: ZONES.TERRITORY,
    isFaceDown: false,
    hasManualAbility: true,
    counters: {},
  };

  const makeState = (round, phase, chronicleItems = []) => ({
    round,
    activePlayer: BOT_ID,
    currentPhase: phase,
    drawStep: DRAW_STEPS.COMPLETED,
    isArenaMode: false,
    winnerId: "",
    battlefield: [],
    battle: {},
    effectChronicle: { items: chronicleItems, history: [] },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [], territory: [{ ...ananias }], discard: [], land_of_bondage: [] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
    ]),
  });

  // 1. First activation sends ACTIVATE_ABILITY
  router.handleStateChange(makeState(2, PHASES.PREP));
  clock.advanceBy(100);
  assert.equal(sent.filter((m) => m.type === BOT_MESSAGES.ACTIVATE_ABILITY).length, 1);

  // 2. Chronicle runs and completes with no valid targets -> hasManualAbility remains true!
  router.handleStateChange(makeState(2, PHASES.PREP, [{ id: "chr_1", cardId: "hero_ananias_1" }]));
  router.handleStateChange(makeState(2, PHASES.PREP, []));
  clock.advanceBy(300);

  // Must NOT re-send ACTIVATE_ABILITY; must advance phase instead
  assert.equal(sent.filter((m) => m.type === BOT_MESSAGES.ACTIVATE_ABILITY).length, 1);
  assert.equal(sent[sent.length - 1].type, BOT_MESSAGES.NEXT_PHASE);

  // 3. Even on a later turn in Prep with hasManualAbility still true, same card is never triggered again
  router.handleStateChange(makeState(4, PHASES.PREP, []));
  clock.advanceBy(300);
  assert.equal(sent.filter((m) => m.type === BOT_MESSAGES.ACTIVATE_ABILITY).length, 1);
});

test("PromptRouter pauses state actions while revealedCards are visible to a human opponent", () => {
  const { clock, sent, router } = createRouterHarness({ reactionDelayMs: 100, humanOpponent: true });
  const baseState = {
    round: 2,
    activePlayer: BOT_ID,
    currentPhase: PHASES.PREP,
    drawStep: DRAW_STEPS.COMPLETED,
    isArenaMode: false,
    isBotMatch: true,
    winnerId: "",
    battlefield: [],
    battle: {},
    effectChronicle: { items: [], history: [] },
    revealedCards: [{ id: "rev_1", Name: "Revealed Card" }],
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [], discard: [], land_of_bondage: [] }],
    ]),
  };

  // While revealedCards is non-empty, bot must pause and send nothing
  router.handleStateChange(baseState);
  clock.advanceBy(500);
  assert.equal(sent.length, 0);

  // Once human dismisses the reveal dialog (revealedCards cleared), bot resumes
  router.handleStateChange({ ...baseState, revealedCards: [] });
  clock.advanceBy(100);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, BOT_MESSAGES.NEXT_PHASE);
});

import test from "node:test";
import assert from "node:assert/strict";
import { ZONES } from "../../shared/zones.js";
import { PHASES } from "../../shared/phases.js";
import { AST_ACTIONS, AST_ZONE_OWNERS, AST_SCOPES } from "../../shared/astConstants.js";
import { BOT_DIFFICULTIES, DEFAULT_BOT_DIFFICULTY } from "../../shared/botConstants.js";
import { SPECIAL_INITIATIVE_KEY, parseCliConfig } from "../src/config.js";
import { AstMetadataLookup } from "../src/engine/AstMetadataLookup.js";
import { BattleTacticsPolicy } from "../src/engine/BattleTacticsPolicy.js";
import { PhaseFsm } from "../src/engine/PhaseFsm.js";
import {
  scoreOptionalAbilityResponse,
  scoreTargetSelectionResponse,
} from "../src/engine/AstPromptScorer.js";
import { parseSeriesArgs } from "../scripts/runBotSeries.js";

function createTestLookup() {
  return new AstMetadataLookup({
    rawData: {
      tpl_ge_buff_big: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_buff_big",
                activation_mode: "immediate",
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.MODIFY_STATS,
                    strength_mod: 6,
                    toughness_mod: 6,
                    target: { zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "hero" },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_ge_interrupt: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_interrupt_opp",
                activation_mode: "immediate",
                is_optional: true,
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.INTERRUPT,
                    target: { zone_owner: AST_ZONE_OWNERS.OPPONENT, scope: [AST_SCOPES.BATTLE], target_type: "evil_enhancement" },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_ge_interrupt_self: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_interrupt_self",
                activation_mode: "immediate",
                is_optional: true,
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.INTERRUPT,
                    target: { zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "hero" },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_ge_negate: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_negate_opp",
                activation_mode: "immediate",
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.NEGATE,
                    target: { zone_owner: AST_ZONE_OWNERS.OPPONENT, scope: [AST_SCOPES.BATTLE], target_type: "evil_enhancement" },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_marginal_opt: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_small_utility",
                activation_mode: "immediate",
                is_optional: true,
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.SHUFFLE,
                    target: { zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.DECK] },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_ee_buff_big: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_ee_buff_big",
                activation_mode: "immediate",
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.MODIFY_STATS,
                    strength_mod: 6,
                    toughness_mod: 6,
                    target: { zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "evil_character" },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_ee_removal: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_ee_discard_hero",
                activation_mode: "immediate",
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.DISCARD,
                    target: { zone_owner: AST_ZONE_OWNERS.OPPONENT, scope: [AST_SCOPES.BATTLE], target_type: "hero" },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_ge_buff_small: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_buff_small",
                activation_mode: "immediate",
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.MODIFY_STATS,
                    strength_mod: 4,
                    toughness_mod: 4,
                    target: { zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "hero" },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_ge_buff_and_removal: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_buff_and_discard",
                activation_mode: "immediate",
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.MODIFY_STATS,
                    strength_mod: 4,
                    toughness_mod: 4,
                    target: { zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "hero" },
                  },
                  {
                    step: 2,
                    action: AST_ACTIONS.DISCARD,
                    target: { zone_owner: AST_ZONE_OWNERS.OPPONENT, scope: [AST_SCOPES.BATTLE], target_type: "evil_character" },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_ge_buff_and_draw: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_buff_and_draw",
                activation_mode: "immediate",
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.MODIFY_STATS,
                    strength_mod: 4,
                    toughness_mod: 4,
                    target: { zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "hero" },
                  },
                  {
                    step: 2,
                    action: AST_ACTIONS.DRAW,
                    target: { zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.DECK] },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_ee_buff_small: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_ee_buff_small",
                activation_mode: "immediate",
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.MODIFY_STATS,
                    strength_mod: 4,
                    toughness_mod: 4,
                    target: { zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "evil_character" },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_ee_buff_and_negate: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_ee_buff_negate",
                activation_mode: "immediate",
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.MODIFY_STATS,
                    strength_mod: 4,
                    toughness_mod: 4,
                    target: { zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.BATTLE], target_type: "evil_character" },
                  },
                  {
                    step: 2,
                    action: AST_ACTIONS.NEGATE,
                    target: { zone_owner: AST_ZONE_OWNERS.OPPONENT, scope: [AST_SCOPES.BATTLE], target_type: "good_enhancement" },
                  },
                ],
              },
            ],
          },
        },
      },
    },
  });
}

function makeCard(overrides = {}) {
  return {
    id: overrides.id || "c1",
    templateId: overrides.templateId || "",
    Name: overrides.Name || "Test Card",
    Type: overrides.Type || ["Hero"],
    Brigade: overrides.Brigade || ["Blue"],
    Strength: overrides.Strength ?? 5,
    Toughness: overrides.Toughness ?? 5,
    controllerId: overrides.controllerId || "bot",
    originalOwnerId: overrides.originalOwnerId || "bot",
    zone: overrides.zone || ZONES.HAND,
    counters: {},
    ...overrides,
  };
}

test("parseCliConfig parses --difficulty, BOT_DIFFICULTY, and rejects invalid difficulties", () => {
  assert.equal(parseCliConfig([], {}).difficulty, DEFAULT_BOT_DIFFICULTY);
  assert.equal(parseCliConfig([], { BOT_DIFFICULTY: "hard" }).difficulty, BOT_DIFFICULTIES.HARD);
  assert.equal(
    parseCliConfig(["--difficulty", "easy"], { BOT_DIFFICULTY: "hard" }).difficulty,
    BOT_DIFFICULTIES.EASY,
  );
  assert.throws(
    () => parseCliConfig(["--difficulty", "nightmare"], {}),
    /Invalid difficulty/i,
  );
});

test("easy difficulty disables battle Enhancement tactics, Special Initiative, and declines marginal prompts", () => {
  const astLookup = createTestLookup();
  const easyPolicy = new BattleTacticsPolicy({
    astLookup,
    difficulty: BOT_DIFFICULTIES.EASY,
    rng: () => 0.5,
  });
  const normalPolicy = new BattleTacticsPolicy({
    astLookup,
    difficulty: BOT_DIFFICULTIES.NORMAL,
  });

  const hero = makeCard({ id: "h1", Type: ["Hero"], Brigade: ["Blue"], Strength: 4, Toughness: 4, zone: ZONES.BATTLEFIELD });
  const ec = makeCard({ id: "ec1", Type: ["Evil Character"], Brigade: ["Black"], Strength: 7, Toughness: 7, controllerId: "opp", originalOwnerId: "opp", zone: ZONES.BATTLEFIELD });
  const geBuff = makeCard({ id: "ge1", templateId: "tpl_ge_buff_big", Type: ["Good Enhancement"], Brigade: ["Blue"], Strength: 0, Toughness: 0, zone: ZONES.HAND });
  const geInterrupt = makeCard({ id: "ge2", templateId: "tpl_ge_interrupt", Type: ["Good Enhancement"], Brigade: ["Blue"], Strength: 0, Toughness: 0, zone: ZONES.HAND });

  const state = {
    activePlayer: "bot",
    currentPhase: PHASES.BATTLE,
    battlefield: [hero, ec],
    battle: {
      initiativePlayerId: "bot",
      specialInitiativePlayerId: "bot",
      blockOccurred: true,
      lastCardPlayedPlayerId: "opp",
    },
    players: {
      bot: { sessionId: "bot", [ZONES.HAND]: [geBuff, geInterrupt], [ZONES.TERRITORY]: [] },
      opp: { sessionId: "opp", [ZONES.HAND]: [], [ZONES.TERRITORY]: [] },
    },
  };

  assert.equal(easyPolicy.decideInitiativeAction(state, "bot"), null);
  assert.ok(normalPolicy.decideInitiativeAction(state, "bot"), "normal should play winning Enhancement");

  assert.equal(easyPolicy.decideSpecialInitiativeAction(state, "bot"), null);
  assert.ok(normalPolicy.decideSpecialInitiativeAction(state, "bot"), "normal should counter SI with INTERRUPT");

  const marginalMsg = {
    itemId: "item_1",
    templateId: "tpl_marginal_opt",
    abilityId: "ab_small_utility",
    action: AST_ACTIONS.SHUFFLE,
    allowDecline: true,
  };
  assert.equal(
    scoreOptionalAbilityResponse(marginalMsg, { astLookup, difficulty: BOT_DIFFICULTIES.EASY }).accepted,
    false,
    "easy declines marginal optional ability below threshold",
  );
  assert.equal(
    scoreOptionalAbilityResponse(marginalMsg, { astLookup, difficulty: BOT_DIFFICULTIES.NORMAL }).accepted,
    true,
    "normal accepts positive-score optional ability",
  );

  const siPrompt = { itemId: "item_si", action: SPECIAL_INITIATIVE_KEY, abilityId: SPECIAL_INITIATIVE_KEY };
  assert.equal(
    scoreOptionalAbilityResponse(siPrompt, { state, sessionId: "bot", astLookup, difficulty: BOT_DIFFICULTIES.EASY }).accepted,
    false,
    "easy declines Special Initiative prompts",
  );
});

test("hard difficulty 2-ply Rescue Attempt rewards smaller Hero inducing LOSING_NUMBERS initiative with matching winning Enhancement", () => {
  const astLookup = createTestLookup();
  const normalPolicy = new BattleTacticsPolicy({ astLookup, difficulty: BOT_DIFFICULTIES.NORMAL });
  const hardPolicy = new BattleTacticsPolicy({ astLookup, difficulty: BOT_DIFFICULTIES.HARD });

  // Strong opponent EC (7/7) in Territory
  const oppEc = makeCard({
    id: "opp_ec",
    Name: "Goliath",
    Type: ["Evil Character"],
    Brigade: ["Black"],
    Strength: 7,
    Toughness: 7,
    controllerId: "opp",
    originalOwnerId: "opp",
    zone: ZONES.TERRITORY,
  });
  // Smaller Blue Hero (5/5): loses by numbers vs 7/7 -> gets LOSING_NUMBERS initiative, AND has Blue +6/+6 GE in hand!
  const smallBlueHero = makeCard({
    id: "hero_small_blue",
    Name: "Young David",
    Type: ["Hero"],
    Brigade: ["Blue"],
    Strength: 5,
    Toughness: 5,
    zone: ZONES.TERRITORY,
  });
  // Larger Red Hero (6/8): stalemates (neither dies, 6<7 and 7<8) -> defender played last, holds minor Red GE (no 2-ply LOSING_NUMBERS initiative)
  const bigRedHero = makeCard({
    id: "hero_big_red",
    Name: "Big Red Hero",
    Type: ["Hero"],
    Brigade: ["Red"],
    Strength: 6,
    Toughness: 8,
    zone: ZONES.TERRITORY,
  });
  const blueBuffGe = makeCard({
    id: "ge_blue_win",
    templateId: "tpl_ge_buff_big",
    Name: "Sling Stone",
    Type: ["Good Enhancement"],
    Brigade: ["Blue"],
    Strength: 0,
    Toughness: 0,
    zone: ZONES.HAND,
  });
  const redMinorGe = makeCard({
    id: "ge_red_minor",
    Name: "Minor Red Spear",
    Type: ["Good Enhancement"],
    Brigade: ["Red"],
    Strength: 1,
    Toughness: 1,
    zone: ZONES.HAND,
  });

  const state = {
    activePlayer: "bot",
    currentPhase: PHASES.BATTLE,
    battlefield: [],
    battle: {},
    players: {
      bot: {
        sessionId: "bot",
        [ZONES.TERRITORY]: [smallBlueHero, bigRedHero],
        [ZONES.HAND]: [blueBuffGe, redMinorGe],
      },
      opp: {
        sessionId: "opp",
        [ZONES.TERRITORY]: [oppEc],
        [ZONES.LAND_OF_BONDAGE]: [makeCard({ id: "ls1", Type: ["Lost Soul"], controllerId: "opp", originalOwnerId: "opp", zone: ZONES.LAND_OF_BONDAGE })],
      },
    },
  };

  const candSmall = { card: smallBlueHero, synergy: 1 };
  const candBig = { card: bigRedHero, synergy: 1 };

  const normalSmall = normalPolicy.scoreRescueCandidate(candSmall, state, "bot");
  const normalBig = normalPolicy.scoreRescueCandidate(candBig, state, "bot");
  assert.ok(normalBig > normalSmall, `Expected normal to prefer bigger stalemate hero (${normalBig} > ${normalSmall})`);

  const hardSmall = hardPolicy.scoreRescueCandidate(candSmall, state, "bot");
  const hardBig = hardPolicy.scoreRescueCandidate(candBig, state, "bot");
  assert.ok(
    hardSmall > hardBig,
    `Expected hard 2-ply initiative check to prefer smaller Hero with winning Enhancement (${hardSmall} > ${hardBig})`,
  );
});

test("AST_ACTIONS.INTERRUPT is positively scored in Battle Initiative, Special Initiative, Optional prompts, and Target Selection", () => {
  const astLookup = createTestLookup();
  const tactics = new BattleTacticsPolicy({ astLookup, difficulty: BOT_DIFFICULTIES.HARD });

  const hero = makeCard({ id: "h1", Type: ["Hero"], Brigade: ["Blue"], Strength: 5, Toughness: 5, zone: ZONES.BATTLEFIELD });
  const ec = makeCard({ id: "ec1", Type: ["Evil Character"], Brigade: ["Black"], Strength: 6, Toughness: 6, controllerId: "opp", originalOwnerId: "opp", zone: ZONES.BATTLEFIELD });
  const oppEe = makeCard({ id: "ee1", Type: ["Evil Enhancement"], Brigade: ["Black"], Strength: 2, Toughness: 2, controllerId: "opp", originalOwnerId: "opp", zone: ZONES.BATTLEFIELD });
  const geInterrupt = makeCard({ id: "ge_int", templateId: "tpl_ge_interrupt", Name: "Interrupt Shield", Type: ["Good Enhancement"], Brigade: ["Blue"], Strength: 0, Toughness: 0, zone: ZONES.HAND });

  const battleState = {
    activePlayer: "bot",
    currentPhase: PHASES.BATTLE,
    battlefield: [hero, ec, oppEe],
    battle: {
      initiativePlayerId: "bot",
      blockOccurred: true,
      lastCardPlayedPlayerId: "opp",
    },
    players: {
      bot: { sessionId: "bot", [ZONES.HAND]: [geInterrupt], [ZONES.TERRITORY]: [] },
      opp: { sessionId: "opp", [ZONES.HAND]: [], [ZONES.TERRITORY]: [] },
    },
  };

  const initAction = tactics.decideInitiativeAction(battleState, "bot");
  assert.ok(initAction, "INTERRUPT Enhancement should be playable in regular battle initiative against opponent battle presence");
  assert.equal(initAction.payload.cardId, "ge_int");

  const optOpp = scoreOptionalAbilityResponse(
    { itemId: "opt_int_1", templateId: "tpl_ge_interrupt", abilityId: "ab_interrupt_opp", action: AST_ACTIONS.INTERRUPT, allowDecline: true },
    { state: battleState, sessionId: "bot", astLookup, difficulty: BOT_DIFFICULTIES.NORMAL },
  );
  assert.equal(optOpp.accepted, true, "Optional INTERRUPT targeting opponent must be accepted");

  const optSelf = scoreOptionalAbilityResponse(
    { itemId: "opt_int_2", templateId: "tpl_ge_interrupt_self", abilityId: "ab_interrupt_self", action: AST_ACTIONS.INTERRUPT, allowDecline: true },
    { state: battleState, sessionId: "bot", astLookup, difficulty: BOT_DIFFICULTIES.NORMAL },
  );
  assert.equal(optSelf.accepted, false, "Optional INTERRUPT targeting own card must be declined");

  const targetRes = scoreTargetSelectionResponse(
    {
      itemId: "tgt_int_1",
      templateId: "tpl_ge_interrupt",
      abilityId: "ab_interrupt_opp",
      action: AST_ACTIONS.INTERRUPT,
      eligibleCardIds: ["h1", "ee1"],
      minTargets: 1,
      maxTargets: 1,
      canCancel: false,
    },
    { state: battleState, sessionId: "bot", astLookup, difficulty: BOT_DIFFICULTIES.HARD },
  );
  assert.deepEqual(targetRes.selectedCardIds, ["ee1"], "INTERRUPT target selection must pick opponent card over own Hero");
});

test("parseSeriesArgs validates series runner options cleanly", () => {
  const cfg = parseSeriesArgs(["--matches", "3", "--difficulty-a", "easy", "--difficulty-b", "hard", "--deck-a", "bot_starter", "--deck-b", "bot_tactical"]);
  assert.equal(cfg.matches, 3);
  assert.equal(cfg.difficultyA, BOT_DIFFICULTIES.EASY);
  assert.equal(cfg.difficultyB, BOT_DIFFICULTIES.HARD);
  assert.ok(cfg.deckA.endsWith("bot_starter.json"));
  assert.ok(cfg.deckB.endsWith("bot_tactical.json"));
});

test("easy difficulty decision noise is stable across repeated PhaseFsm.evaluate calls on the same state (no PromptRouter recheck deadlock)", () => {
  const astLookup = createTestLookup();
  const fsm = new PhaseFsm({ astLookup, difficulty: BOT_DIFFICULTIES.EASY });
  const h1 = makeCard({ id: "h1", Name: "Hero 1", Type: ["Hero"], Brigade: ["Blue"], Strength: 5, Toughness: 5, zone: ZONES.HAND });
  const h2 = makeCard({ id: "h2", Name: "Hero 2", Type: ["Hero"], Brigade: ["Blue"], Strength: 5, Toughness: 5, zone: ZONES.HAND });
  const h3 = makeCard({ id: "h3", Name: "Hero 3", Type: ["Hero"], Brigade: ["Blue"], Strength: 5, Toughness: 5, zone: ZONES.HAND });
  const state = {
    round: 1,
    activePlayer: "bot",
    currentPhase: PHASES.PREP,
    battlefield: [],
    battle: {},
    players: {
      bot: { sessionId: "bot", [ZONES.HAND]: [h1, h2, h3], [ZONES.TERRITORY]: [] },
      opp: { sessionId: "opp", [ZONES.HAND]: [], [ZONES.TERRITORY]: [] },
    },
  };

  const first = fsm.evaluate(state, "bot");
  assert.ok(first.action, "easy bot should choose a Prep action");
  for (let i = 0; i < 20; i++) {
    const recheck = fsm.evaluate(state, "bot");
    assert.equal(
      recheck.action?.key,
      first.action.key,
      "Repeated evaluations of identical state must return the exact same action.key so PromptRouter recheck never drops the action",
    );
  }
});

test("AstPromptScorer and BattleTacticsPolicy handle newly implemented PLAY, SEARCH, LOOK, and REVEAL actions", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      tpl_play_own: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_play_own",
                activation_mode: "immediate",
                is_optional: true,
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.PLAY,
                    target: { zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.HAND] },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_play_opp: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_play_opp",
                activation_mode: "immediate",
                is_optional: true,
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.PLAY,
                    target: { zone_owner: AST_ZONE_OWNERS.OPPONENT, scope: [AST_SCOPES.HAND] },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_look_opp: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_look_opp",
                activation_mode: "immediate",
                is_optional: true,
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.LOOK,
                    target: { zone_owner: AST_ZONE_OWNERS.OPPONENT, scope: [AST_SCOPES.HAND] },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_reveal_opp: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_reveal_opp",
                activation_mode: "immediate",
                is_optional: true,
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.REVEAL,
                    target: { zone_owner: AST_ZONE_OWNERS.OPPONENT, scope: [AST_SCOPES.HAND] },
                  },
                ],
              },
            ],
          },
        },
      },
    },
  });

  assert.equal(
    scoreOptionalAbilityResponse(
      { itemId: "i1", templateId: "tpl_play_own", abilityId: "ab_play_own", action: AST_ACTIONS.PLAY, allowDecline: true },
      { astLookup, difficulty: BOT_DIFFICULTIES.NORMAL },
    ).accepted,
    true,
    "Optional PLAY for controller should be accepted",
  );
  assert.equal(
    scoreOptionalAbilityResponse(
      { itemId: "i2", templateId: "tpl_play_opp", abilityId: "ab_play_opp", action: AST_ACTIONS.PLAY, allowDecline: true },
      { astLookup, difficulty: BOT_DIFFICULTIES.NORMAL },
    ).accepted,
    false,
    "Optional PLAY granting opponent a free card should be declined",
  );
  assert.equal(
    scoreOptionalAbilityResponse(
      { itemId: "i3", templateId: "tpl_look_opp", abilityId: "ab_look_opp", action: AST_ACTIONS.LOOK, allowDecline: true },
      { astLookup, difficulty: BOT_DIFFICULTIES.NORMAL },
    ).accepted,
    true,
    "Optional LOOK should be accepted on normal",
  );
  assert.equal(
    scoreOptionalAbilityResponse(
      { itemId: "i4", templateId: "tpl_reveal_opp", abilityId: "ab_reveal_opp", action: AST_ACTIONS.REVEAL, allowDecline: true },
      { astLookup, difficulty: BOT_DIFFICULTIES.NORMAL },
    ).accepted,
    true,
    "Optional REVEAL on opponent should be accepted on normal",
  );

  // Pile target selection for LOOK prefers opponent's non-empty pile
  const pileRes = scoreTargetSelectionResponse(
    {
      itemId: "i5",
      templateId: "tpl_look_opp",
      abilityId: "ab_look_opp",
      action: AST_ACTIONS.LOOK,
      targetType: "pile",
      eligiblePiles: [
        { id: "bot_deck", ownerId: "bot", zone: ZONES.DECK },
        { id: "opp_deck", ownerId: "opp", zone: ZONES.DECK },
      ],
    },
    {
      state: {
        players: {
          bot: { sessionId: "bot", [ZONES.DECK]: [makeCard({ id: "b1" })] },
          opp: { sessionId: "opp", [ZONES.DECK]: [makeCard({ id: "o1" })] },
        },
      },
      sessionId: "bot",
      astLookup,
      difficulty: BOT_DIFFICULTIES.NORMAL,
    },
  );
  assert.equal(pileRes.selectedPileId, "opp_deck");
});

test("hard difficulty 2-ply Block lookahead rewards smaller EC inducing LOSING_NUMBERS initiative with matching winning or removal Evil Enhancement", () => {
  const astLookup = createTestLookup();
  const normalPolicy = new BattleTacticsPolicy({ astLookup, difficulty: BOT_DIFFICULTIES.NORMAL });
  const hardPolicy = new BattleTacticsPolicy({ astLookup, difficulty: BOT_DIFFICULTIES.HARD });

  const oppHero = makeCard({
    id: "opp_hero",
    Name: "Mighty Hero",
    Type: ["Hero"],
    Brigade: ["Blue"],
    Strength: 7,
    Toughness: 7,
    controllerId: "opp",
    originalOwnerId: "opp",
    zone: ZONES.BATTLEFIELD,
  });
  // Smaller Black EC (5/5): loses by numbers vs 7/7 Hero -> gets LOSING_NUMBERS initiative with matching Black EE!
  const smallBlackEc = makeCard({
    id: "ec_small_black",
    Name: "Cunning Assassin",
    Type: ["Evil Character"],
    Alignment: "Evil",
    Brigade: ["Black"],
    Strength: 5,
    Toughness: 5,
    zone: ZONES.TERRITORY,
  });
  // Larger Brown EC (6/8): stalemates (6<7, 7<8) -> attacker gets initiative, no matching EE.
  const bigBrownEc = makeCard({
    id: "ec_big_brown",
    Name: "Wall Guard",
    Type: ["Evil Character"],
    Alignment: "Evil",
    Brigade: ["Brown"],
    Strength: 6,
    Toughness: 8,
    zone: ZONES.TERRITORY,
  });
  // Free clean-win Brown EC (8/8): already wins cleanly without burning an Enhancement.
  const cleanWinBrownEc = makeCard({
    id: "ec_clean_win",
    Name: "Champion Giant",
    Type: ["Evil Character"],
    Alignment: "Evil",
    Brigade: ["Brown"],
    Strength: 8,
    Toughness: 8,
    zone: ZONES.TERRITORY,
  });
  const blackBuffEe = makeCard({
    id: "ee_black_buff",
    templateId: "tpl_ee_buff_big",
    Name: "Dark Blade",
    Type: ["Evil Enhancement"],
    Alignment: "Evil",
    Brigade: ["Black"],
    Strength: 0,
    Toughness: 0,
    zone: ZONES.HAND,
  });
  const blackRemovalEe = makeCard({
    id: "ee_black_removal",
    templateId: "tpl_ee_removal",
    Name: "Ambush Trap",
    Type: ["Evil Enhancement"],
    Alignment: "Evil",
    Brigade: ["Black"],
    Strength: 0,
    Toughness: 0,
    zone: ZONES.HAND,
  });

  const makeBlockState = (hand) => ({
    activePlayer: "opp",
    currentPhase: PHASES.BATTLE,
    battlefield: [oppHero],
    battle: { rescueAttemptOccurred: true, blockOccurred: false },
    players: {
      bot: { sessionId: "bot", [ZONES.TERRITORY]: [smallBlackEc, bigBrownEc], [ZONES.HAND]: hand },
      opp: { sessionId: "opp", [ZONES.TERRITORY]: [], [ZONES.HAND]: [] },
    },
  });

  const candSmall = { card: smallBlackEc, synergy: 1 };
  const candBig = { card: bigBrownEc, synergy: 0 };
  const candCleanWin = { card: cleanWinBrownEc, synergy: 0 };

  const stateWithBuff = makeBlockState([blackBuffEe]);
  const normalSmall = normalPolicy.scoreBlockCandidate(candSmall, stateWithBuff, "bot").score;
  const normalBig = normalPolicy.scoreBlockCandidate(candBig, stateWithBuff, "bot").score;
  assert.ok(normalBig > normalSmall, `Expected normal to prefer stalemate EC (${normalBig} > ${normalSmall})`);

  const hardSmallBuff = hardPolicy.scoreBlockCandidate(candSmall, stateWithBuff, "bot").score;
  const hardBigBuff = hardPolicy.scoreBlockCandidate(candBig, stateWithBuff, "bot").score;
  const hardCleanWin = hardPolicy.scoreBlockCandidate(candCleanWin, stateWithBuff, "bot").score;
  assert.ok(
    hardSmallBuff > hardBigBuff,
    `Expected hard 2-ply block lookahead to prefer smaller EC with winning EE (${hardSmallBuff} > ${hardBigBuff})`,
  );
  assert.ok(
    hardCleanWin > hardSmallBuff,
    `Expected hard to still prefer free clean-win EC over spending an EE (${hardCleanWin} > ${hardSmallBuff})`,
  );

  // Strong 0/0 Removal EE also triggers 2-ply block bonus on hard.
  const stateWithRemoval = makeBlockState([blackRemovalEe]);
  const hardSmallRemoval = hardPolicy.scoreBlockCandidate(candSmall, stateWithRemoval, "bot").score;
  const hardBigRemoval = hardPolicy.scoreBlockCandidate(candBig, stateWithRemoval, "bot").score;
  assert.ok(
    hardSmallRemoval > hardBigRemoval,
    `Expected hard 2-ply block lookahead to reward smaller EC backed by strong removal EE (${hardSmallRemoval} > ${hardBigRemoval})`,
  );
});

test("hard difficulty Battle Initiative conserves valuable Enhancements when a simpler Enhancement already secures OUTCOME_RANK_WIN", () => {
  const astLookup = createTestLookup();
  const normalPolicy = new BattleTacticsPolicy({ astLookup, difficulty: BOT_DIFFICULTIES.NORMAL });
  const hardPolicy = new BattleTacticsPolicy({ astLookup, difficulty: BOT_DIFFICULTIES.HARD });

  const hero = makeCard({ id: "h1", Type: ["Hero"], Brigade: ["Blue"], Strength: 4, Toughness: 4, zone: ZONES.BATTLEFIELD });
  const oppEc = makeCard({ id: "ec1", Type: ["Evil Character"], Alignment: "Evil", Brigade: ["Black"], Strength: 7, Toughness: 7, controllerId: "opp", originalOwnerId: "opp", zone: ZONES.BATTLEFIELD });

  // All three turn 4/4 vs 7/7 into HERO_WINS (8/8+ vs 7/7).
  const plainSmallBuff = makeCard({ id: "ge_plain_small", templateId: "tpl_ge_buff_small", Name: "Simple Shield", Type: ["Good Enhancement"], Brigade: ["Blue"], Strength: 0, Toughness: 0, zone: ZONES.HAND });
  const plainBigBuff = makeCard({ id: "ge_plain_big", templateId: "tpl_ge_buff_big", Name: "Huge Shield", Type: ["Good Enhancement"], Brigade: ["Blue"], Strength: 0, Toughness: 0, zone: ZONES.HAND });
  const removalBuff = makeCard({ id: "ge_removal_buff", templateId: "tpl_ge_buff_and_removal", Name: "Sword of Removal", Type: ["Good Enhancement"], Brigade: ["Blue"], Strength: 0, Toughness: 0, zone: ZONES.HAND });
  const drawBuff = makeCard({ id: "ge_draw_buff", templateId: "tpl_ge_buff_and_draw", Name: "Scroll of Valor", Type: ["Good Enhancement"], Brigade: ["Blue"], Strength: 0, Toughness: 0, zone: ZONES.HAND });

  const attackerState = {
    activePlayer: "bot",
    currentPhase: PHASES.BATTLE,
    battlefield: [hero, oppEc],
    battle: { initiativePlayerId: "bot", blockOccurred: true, lastCardPlayedPlayerId: "opp" },
    players: {
      bot: { sessionId: "bot", [ZONES.HAND]: [removalBuff, drawBuff, plainBigBuff, plainSmallBuff], [ZONES.TERRITORY]: [] },
      opp: { sessionId: "opp", [ZONES.HAND]: [], [ZONES.TERRITORY]: [] },
    },
  };

  // Normal keeps existing highest-totalScore selection (removal+buff), while Hard conserves and plays the cheapest winning plain buff.
  assert.equal(normalPolicy.decideInitiativeAction(attackerState, "bot")?.payload.cardId, "ge_removal_buff");
  assert.equal(hardPolicy.decideInitiativeAction(attackerState, "bot")?.payload.cardId, "ge_plain_small");

  // Defender side (EVIL_WINS): Hard prefers plain +4/+4 EE over +4/+4 + Negate EE.
  const oppHero = makeCard({ id: "opp_h", Type: ["Hero"], Brigade: ["Blue"], Strength: 7, Toughness: 7, controllerId: "opp", originalOwnerId: "opp", zone: ZONES.BATTLEFIELD });
  const myEc = makeCard({ id: "my_ec", Type: ["Evil Character"], Alignment: "Evil", Brigade: ["Black"], Strength: 4, Toughness: 4, zone: ZONES.BATTLEFIELD });
  const plainEe = makeCard({ id: "ee_plain", templateId: "tpl_ee_buff_small", Type: ["Evil Enhancement"], Alignment: "Evil", Brigade: ["Black"], Strength: 0, Toughness: 0, zone: ZONES.HAND });
  const negateEe = makeCard({ id: "ee_negate", templateId: "tpl_ee_buff_and_negate", Type: ["Evil Enhancement"], Alignment: "Evil", Brigade: ["Black"], Strength: 0, Toughness: 0, zone: ZONES.HAND });

  const defenderState = {
    activePlayer: "opp",
    currentPhase: PHASES.BATTLE,
    battlefield: [oppHero, myEc],
    battle: { initiativePlayerId: "bot", blockOccurred: true, lastCardPlayedPlayerId: "bot" },
    players: {
      bot: { sessionId: "bot", [ZONES.HAND]: [negateEe, plainEe], [ZONES.TERRITORY]: [] },
      opp: { sessionId: "opp", [ZONES.HAND]: [], [ZONES.TERRITORY]: [] },
    },
  };

  assert.equal(hardPolicy.decideInitiativeAction(defenderState, "bot")?.payload.cardId, "ee_plain");
});

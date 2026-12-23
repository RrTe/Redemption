import test from "node:test";
import assert from "node:assert/strict";
import { BOT_MESSAGES } from "../src/config.js";
import { AstMetadataLookup } from "../src/engine/AstMetadataLookup.js";
import { BasicTurnPolicy } from "../src/engine/BasicTurnPolicy.js";
import { FSM_STATES, PhaseFsm } from "../src/engine/PhaseFsm.js";
import { ZONES } from "../../shared/zones.js";
import { CARD_TYPES, MAX_HAND_SIZE, STANDARD_WIN_SOULS } from "../../shared/card-constants.js";
import { BATTLE_STATE_REASON, BATTLE_TYPES } from "../../shared/battleConstants.js";

const { PHASES, DRAW_STEPS } = BOT_MESSAGES;
const BOT_ID = "bot_session";
const OPP_ID = "opp_session";

function makeCard(overrides = {}) {
  return {
    id: overrides.id || "card_1",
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
    currentPhase: PHASES.PREP,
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
      stateReason: BATTLE_STATE_REASON.NO_BATTLE,
      rescueAttemptOccurred: false,
      blockOccurred: false,
      ...(overrides.battle || {}),
    },
    players: new Map([
      [BOT_ID, botPlayer],
      [OPP_ID, oppPlayer],
    ]),
    ...rest,
  };
}

test("BasicTurnPolicy Prep plays legal characters/support cards with brigade synergy and staggered coords", () => {
  const policy = new BasicTurnPolicy();

  const silverHero = makeCard({
    id: "h_silver",
    Name: "Silver Hero",
    Type: CARD_TYPES.HERO,
    Brigade: "Silver",
    Strength: "8",
    Toughness: "8",
  });
  const blueHero = makeCard({
    id: "h_blue",
    Name: "Blue Hero",
    Type: CARD_TYPES.HERO,
    Brigade: "Blue",
    Strength: "5",
    Toughness: "5",
  });
  const blueEnh = makeCard({
    id: "ge_blue",
    Name: "Blue Shield",
    Type: CARD_TYPES.GE,
    Brigade: "Blue",
    IsEnhancement: true,
    Strength: "3",
    Toughness: "3",
  });
  const lostSoul = makeCard({
    id: "ls_1",
    Name: "Lost Soul",
    Type: CARD_TYPES.LOST_SOUL,
    Alignment: "Neutral",
    Brigade: "",
    Strength: "0",
    Toughness: "0",
  });
  const dominant = makeCard({
    id: "dom_1",
    Name: "Son of God",
    Type: CARD_TYPES.DOMINANT,
    Alignment: "Good",
    Brigade: "",
  });
  const fortress = makeCard({
    id: "fort_1",
    Name: "Tabernacle",
    Type: CARD_TYPES.FORTRESS,
    Alignment: "Good",
    Brigade: "Blue",
    Strength: "0",
    Toughness: "0",
  });

  const existingBlueHero = makeCard({
    id: "h_existing",
    Name: "Existing Hero",
    Type: CARD_TYPES.HERO,
    Brigade: "Blue",
    zone: ZONES.TERRITORY,
  });

  const state = makeState({
    currentPhase: PHASES.PREP,
    botPlayer: {
      hand: [lostSoul, dominant, fortress, silverHero, blueHero, blueEnh],
      territory: [existingBlueHero],
    },
  });

  const firstMove = policy.decidePrepAction(state, BOT_ID);
  assert.equal(firstMove?.messageType, BOT_MESSAGES.MOVE_CARD);
  assert.equal(firstMove?.payload.from, ZONES.HAND);
  assert.equal(firstMove?.payload.to, ZONES.TERRITORY);
  assert.equal(firstMove?.payload.cardId, "h_blue");
  assert.equal(firstMove?.payload.coords.targetPlayerId, BOT_ID);
  assert.equal(typeof firstMove?.payload.coords.x, "number");
  assert.equal(typeof firstMove?.payload.coords.y, "number");
  assert.ok(firstMove.payload.coords.x > 260, "Second hero in lane should advance X coordinate");

  // With characters removed from hand, Fortress is played next; GE/LS/Dominant are ignored.
  const supportOnlyState = makeState({
    currentPhase: PHASES.PREP,
    botPlayer: {
      hand: [lostSoul, dominant, fortress, blueEnh],
      territory: [existingBlueHero, blueHero],
    },
  });
  const supportMove = policy.decidePrepAction(supportOnlyState, BOT_ID);
  assert.equal(supportMove?.payload.cardId, "fort_1");

  // With only GE/LS/Dominant left, Prep has nothing more to play.
  const nothingLeftState = makeState({
    currentPhase: PHASES.PREP,
    botPlayer: {
      hand: [lostSoul, dominant, blueEnh],
      territory: [existingBlueHero, blueHero, fortress],
    },
  });
  assert.equal(policy.decidePrepAction(nothingLeftState, BOT_ID), null);
});

test("BasicTurnPolicy Battle Rescue Attempt prefers territory heroes, skips paralyzed, and requires opponent Lost Soul", () => {
  const policy = new BasicTurnPolicy();

  const oppSoul = makeCard({
    id: "opp_ls",
    Name: "Lost Soul",
    Type: CARD_TYPES.LOST_SOUL,
    controllerId: OPP_ID,
    originalOwnerId: OPP_ID,
    zone: ZONES.LAND_OF_BONDAGE,
  });

  const paralyzedHero = makeCard({
    id: "h_para",
    Name: "Paralyzed Hero",
    Type: CARD_TYPES.HERO,
    Brigade: "Blue",
    Strength: "10",
    Toughness: "10",
    isParalyzed: true,
    zone: ZONES.TERRITORY,
  });
  const territoryHero = makeCard({
    id: "h_terr",
    Name: "Territory Hero",
    Type: CARD_TYPES.HERO,
    Brigade: "Blue",
    Strength: "6",
    Toughness: "6",
    zone: ZONES.TERRITORY,
  });
  const handHero = makeCard({
    id: "h_hand",
    Name: "Hand Hero",
    Type: CARD_TYPES.HERO,
    Brigade: "Silver",
    Strength: "9",
    Toughness: "9",
    zone: ZONES.HAND,
  });

  const rescueState = makeState({
    currentPhase: PHASES.BATTLE,
    botPlayer: {
      territory: [paralyzedHero, territoryHero],
      hand: [handHero],
    },
    oppPlayer: {
      land_of_bondage: [oppSoul],
    },
  });

  const attack = policy.decideRescueAttemptAction(rescueState, BOT_ID);
  assert.equal(attack?.messageType, BOT_MESSAGES.MOVE_CARD);
  assert.equal(attack?.payload.from, ZONES.TERRITORY);
  assert.equal(attack?.payload.to, ZONES.BATTLEFIELD);
  assert.equal(attack?.payload.cardId, "h_terr");

  // Falls back to hand Hero if no legal territory Hero exists.
  const handFallbackState = makeState({
    currentPhase: PHASES.BATTLE,
    botPlayer: {
      territory: [paralyzedHero],
      hand: [handHero],
    },
    oppPlayer: {
      land_of_bondage: [oppSoul],
    },
  });
  const handAttack = policy.decideRescueAttemptAction(handFallbackState, BOT_ID);
  assert.equal(handAttack?.payload.from, ZONES.HAND);
  assert.equal(handAttack?.payload.cardId, "h_hand");

  // Does not attack if opponent has no Lost Soul in Land of Bondage.
  const noSoulState = makeState({
    currentPhase: PHASES.BATTLE,
    botPlayer: { territory: [territoryHero] },
    oppPlayer: { land_of_bondage: [] },
  });
  assert.equal(policy.decideRescueAttemptAction(noSoulState, BOT_ID), null);

  // Does not attack again after rescueAttemptOccurred is true.
  const alreadyAttackedState = makeState({
    currentPhase: PHASES.BATTLE,
    battle: { rescueAttemptOccurred: true },
    botPlayer: { territory: [territoryHero] },
    oppPlayer: { land_of_bondage: [oppSoul] },
  });
  assert.equal(policy.decideRescueAttemptAction(alreadyAttackedState, BOT_ID), null);

  // Skip hopeless Rescue Attempt when opponent has an active EC that defeats the Hero cleanly.
  const oppWithBigEc = makeState({
    currentPhase: PHASES.BATTLE,
    botPlayer: {
      territory: [
        makeCard({ id: "h_weak", Type: CARD_TYPES.HERO, Alignment: "Good", Strength: "2", Toughness: "2", Brigade: "Blue", zone: ZONES.TERRITORY }),
      ],
      hand: [],
    },
    oppPlayer: {
      territory: [
        makeCard({
          id: "ec_giant",
          Type: CARD_TYPES.EC,
          Alignment: "Evil",
          Strength: "9",
          Toughness: "9",
          controllerId: OPP_ID,
          zone: ZONES.TERRITORY,
        }),
      ],
      [ZONES.LAND_OF_BONDAGE]: [makeCard({ id: "opp_ls", Type: CARD_TYPES.LOST_SOUL, Alignment: "Neutral", controllerId: OPP_ID, zone: ZONES.LAND_OF_BONDAGE })],
    },
  });
  assert.equal(policy.decideRescueAttemptAction(oppWithBigEc, BOT_ID), null);

  // Risk-free Battle Challenge allows attacking even against a stronger EC.
  const challengeWithBigEc = makeState({
    currentPhase: PHASES.BATTLE,
    battle: { rescueAttemptOccurred: false, battleType: BATTLE_TYPES.BATTLE_CHALLENGE },
    botPlayer: {
      territory: [
        makeCard({ id: "h_weak", Type: CARD_TYPES.HERO, Alignment: "Good", Strength: "2", Toughness: "2", Brigade: "Blue", zone: ZONES.TERRITORY }),
      ],
      hand: [],
    },
    oppPlayer: {
      territory: [
        makeCard({
          id: "ec_giant",
          Type: CARD_TYPES.EC,
          Alignment: "Evil",
          Strength: "9",
          Toughness: "9",
          controllerId: OPP_ID,
          zone: ZONES.TERRITORY,
        }),
      ],
      [ZONES.LAND_OF_BONDAGE]: [makeCard({ id: "opp_ls", Type: CARD_TYPES.LOST_SOUL, Alignment: "Neutral", controllerId: OPP_ID, zone: ZONES.LAND_OF_BONDAGE })],
    },
  });
  assert.equal(policy.decideRescueAttemptAction(challengeWithBigEc, BOT_ID)?.payload.cardId, "h_weak");
});

test("BasicTurnPolicy Battle Block picks strongest legal Evil Character on UNBLOCKED attack", () => {
  const policy = new BasicTurnPolicy();

  const attackingHero = makeCard({
    id: "opp_hero",
    Name: "Opponent Hero",
    Type: CARD_TYPES.HERO,
    controllerId: OPP_ID,
    originalOwnerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const weakEc = makeCard({
    id: "ec_weak",
    Name: "Weak Guard",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "4",
    Toughness: "4",
    zone: ZONES.TERRITORY,
  });
  const strongEc = makeCard({
    id: "ec_strong",
    Name: "Strong Captain",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Gray",
    Strength: "8",
    Toughness: "7",
    zone: ZONES.TERRITORY,
  });
  const paralyzedEc = makeCard({
    id: "ec_para",
    Name: "Paralyzed Giant",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "12",
    Toughness: "12",
    isParalyzed: true,
    zone: ZONES.TERRITORY,
  });

  const oppAttackState = makeState({
    activePlayer: OPP_ID,
    currentPhase: PHASES.BATTLE,
    battlefield: [attackingHero],
    battle: {
      stateReason: BATTLE_STATE_REASON.UNBLOCKED,
      rescueAttemptOccurred: true,
      blockOccurred: false,
    },
    botPlayer: {
      territory: [weakEc, paralyzedEc, strongEc],
      hand: [],
    },
  });

  const block = policy.decideBlockAction(oppAttackState, BOT_ID);
  assert.equal(block?.messageType, BOT_MESSAGES.MOVE_CARD);
  assert.equal(block?.payload.from, ZONES.TERRITORY);
  assert.equal(block?.payload.to, ZONES.BATTLEFIELD);
  assert.equal(block?.payload.cardId, "ec_strong");

  // Does not block if blockOccurred is already true.
  const alreadyBlockedState = makeState({
    activePlayer: OPP_ID,
    currentPhase: PHASES.BATTLE,
    battlefield: [attackingHero],
    battle: {
      stateReason: BATTLE_STATE_REASON.UNBLOCKED,
      rescueAttemptOccurred: true,
      blockOccurred: true,
    },
    botPlayer: { territory: [strongEc] },
  });
  assert.equal(policy.decideBlockAction(alreadyBlockedState, BOT_ID), null);
});

test("BasicTurnPolicy Discard Phase trims hand above MAX_HAND_SIZE without discarding Lost Souls", () => {
  const policy = new BasicTurnPolicy();

  const lostSouls = Array.from({ length: 10 }, (_, idx) =>
    makeCard({
      id: `ls_${idx}`,
      Name: `Lost Soul ${idx}`,
      Type: CARD_TYPES.LOST_SOUL,
      Alignment: "Neutral",
      Brigade: "",
      Strength: "0",
      Toughness: "0",
    }),
  );
  const weakSite = makeCard({
    id: "site_weak",
    Name: "Weak Site",
    Type: CARD_TYPES.SITE,
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "0",
    Toughness: "0",
  });
  const orphanEnh = makeCard({
    id: "ee_orphan",
    Name: "Orphan Enhancement",
    Type: CARD_TYPES.EE,
    Alignment: "Evil",
    Brigade: "Crimson",
    IsEnhancement: true,
    Strength: "2",
    Toughness: "2",
  });
  const strongHero = makeCard({
    id: "h_keep",
    Name: "Strong Hero",
    Type: CARD_TYPES.HERO,
    Brigade: "Blue",
    Strength: "8",
    Toughness: "8",
  });
  const fillers = Array.from({ length: 5 }, (_, idx) =>
    makeCard({
      id: `h_fill_${idx}`,
      Name: `Hero ${idx}`,
      Type: CARD_TYPES.HERO,
      Brigade: "Blue",
      Strength: "5",
      Toughness: "5",
    }),
  );

  // 10 + 1 + 1 + 1 + 5 = 18 cards (> MAX_HAND_SIZE 16)
  const overLimitHand = [...lostSouls, weakSite, orphanEnh, strongHero, ...fillers];
  assert.equal(overLimitHand.length, MAX_HAND_SIZE + 2);

  const discardState = makeState({
    currentPhase: PHASES.DISCARD,
    botPlayer: { hand: overLimitHand },
  });

  const discardMove = policy.decideDiscardAction(discardState, BOT_ID);
  assert.equal(discardMove?.messageType, BOT_MESSAGES.MOVE_CARD);
  assert.equal(discardMove?.payload.from, ZONES.HAND);
  assert.equal(discardMove?.payload.to, ZONES.DISCARD);
  assert.equal(discardMove?.payload.cardId, "site_weak");

  // Even if all non-Lost-Soul cards are gone except 1 weak card and hand is still > MAX_HAND_SIZE, Lost Souls are never chosen.
  const onlySoulsAndOneCard = [
    ...Array.from({ length: MAX_HAND_SIZE }, (_, idx) =>
      makeCard({
        id: `soul_only_${idx}`,
        Name: `Soul ${idx}`,
        Type: CARD_TYPES.LOST_SOUL,
        Alignment: "Neutral",
        Strength: "0",
        Toughness: "0",
      }),
    ),
    orphanEnh,
  ];
  const lsGuardState = makeState({
    currentPhase: PHASES.DISCARD,
    botPlayer: { hand: onlySoulsAndOneCard },
  });
  assert.equal(policy.decideDiscardAction(lsGuardState, BOT_ID)?.payload.cardId, "ee_orphan");

  // Within end-of-turn hand limit (8) -> no discard needed.
  const legalHandState = makeState({
    currentPhase: PHASES.DISCARD,
    botPlayer: { hand: overLimitHand.slice(0, 8) },
  });
  assert.equal(policy.decideDiscardAction(legalHandState, BOT_ID), null);
});

test("PhaseFsm integrates BasicTurnPolicy states while still prioritizing Chronicle and Special Initiative", () => {
  const fsm = new PhaseFsm();

  const hero = makeCard({
    id: "h_1",
    Name: "Gideon",
    Type: CARD_TYPES.HERO,
    Brigade: "Blue",
    Strength: "7",
    Toughness: "7",
  });

  const prepRes = fsm.evaluate(
    makeState({
      currentPhase: PHASES.PREP,
      botPlayer: { hand: [hero] },
    }),
    BOT_ID,
  );
  assert.equal(prepRes.fsmState, FSM_STATES.PREP_PLAY);
  assert.equal(prepRes.action?.messageType, BOT_MESSAGES.MOVE_CARD);

  // Pending EffectChronicle blocks Prep plays cleanly.
  const chronicleBlocked = fsm.evaluate(
    makeState({
      currentPhase: PHASES.PREP,
      effectChronicle: { items: [{ id: "chron_1" }] },
      botPlayer: { hand: [hero] },
    }),
    BOT_ID,
  );
  assert.equal(chronicleBlocked.fsmState, FSM_STATES.WAITING_CHRONICLE);
  assert.equal(chronicleBlocked.action, null);
});

test("BasicTurnPolicy Prep plays useful Support cards & activates Artifacts without overwriting stronger active Artifacts", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      tpl_draw_cov: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "cov_draw",
                activation_mode: "immediate",
                effects: [{ step: 1, action: "draw", target: { zone_owner: "controller" } }],
              },
            ],
          },
        },
      },
      tpl_strong_art: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "art_draw_protect",
                activation_mode: "static",
                effects: [
                  { step: 1, action: "draw", target: { zone_owner: "controller" } },
                  { step: 2, action: "protect", target: { zone_owner: "controller" } },
                ],
              },
            ],
          },
        },
      },
      tpl_weak_art: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "art_small_buff",
                activation_mode: "static",
                effects: [{ step: 1, action: "modify_stats", strength_mod: 1, toughness_mod: 1, target: { zone_owner: "controller" } }],
              },
            ],
          },
        },
      },
    },
  });
  const policy = new BasicTurnPolicy({ astLookup });

  const cov = makeCard({
    id: "cov_1",
    Name: "Helpful Covenant",
    templateId: "tpl_draw_cov",
    Type: "Covenant",
    Alignment: "Good",
  });
  const hero = makeCard({
    id: "h_1",
    Name: "Vanilla Hero",
    Type: CARD_TYPES.HERO,
    Strength: "6",
    Toughness: "6",
  });
  const strongArt = makeCard({
    id: "art_strong",
    Name: "Strong Artifact",
    templateId: "tpl_strong_art",
    Type: CARD_TYPES.ARTIFACT,
    Alignment: "Good",
  });
  const weakArt = makeCard({
    id: "art_weak",
    Name: "Weak Artifact",
    templateId: "tpl_weak_art",
    Type: CARD_TYPES.ARTIFACT,
    Alignment: "Good",
  });

  // 1. Useful Covenant activates in the Artifact zone (not Territory) before generic Hero in Prep.
  const covFirst = policy.decidePrepAction(
    makeState({
      currentPhase: PHASES.PREP,
      botPlayer: { hand: [hero, cov], [ZONES.ARTIFACT]: [] },
    }),
    BOT_ID,
  );
  assert.equal(covFirst?.payload.cardId, "cov_1");
  assert.equal(covFirst?.payload.to, ZONES.ARTIFACT);

  // 2. Artifact in hand activates to artifact_pile when none is active.
  const activateArt = policy.decidePrepAction(
    makeState({
      currentPhase: PHASES.PREP,
      botPlayer: { hand: [strongArt], [ZONES.ARTIFACT]: [] },
    }),
    BOT_ID,
  );
  assert.equal(activateArt?.payload.cardId, "art_strong");
  assert.equal(activateArt?.payload.to, ZONES.ARTIFACT);

  // 3. Do NOT overwrite a stronger active Artifact with a weaker one in hand.
  const activeStrong = { ...strongArt, zone: ZONES.ARTIFACT, isFaceDown: false };
  const skipWeakArt = policy.decidePrepAction(
    makeState({
      currentPhase: PHASES.PREP,
      botPlayer: { hand: [weakArt], [ZONES.ARTIFACT]: [activeStrong] },
    }),
    BOT_ID,
  );
  assert.equal(skipWeakArt, null);
});

test("BasicTurnPolicy avoids suicidal block with important EC unless opponent is at matchpoint", () => {
  const policy = new BasicTurnPolicy();
  const strongHero = makeCard({
    id: "opp_giant",
    Type: CARD_TYPES.HERO,
    Strength: "10",
    Toughness: "10",
    controllerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const importantEc = makeCard({
    id: "ec_imp",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Strength: "6",
    Toughness: "6",
    zone: ZONES.TERRITORY,
  });

  const nonMatchpointState = makeState({
    activePlayer: OPP_ID,
    currentPhase: PHASES.BATTLE,
    battlefield: [strongHero],
    battle: {
      stateReason: BATTLE_STATE_REASON.UNBLOCKED,
      rescueAttemptOccurred: true,
      blockOccurred: false,
    },
    botPlayer: { territory: [importantEc], hand: [] },
    oppPlayer: { land_of_redemption: [{ id: "s1" }, { id: "s2" }] },
  });
  assert.equal(policy.decideBlockAction(nonMatchpointState, BOT_ID), null);

  const matchpointSouls = Array.from({ length: STANDARD_WIN_SOULS - 1 }, (_, i) => ({
    id: `rs_${i}`,
    Type: CARD_TYPES.LOST_SOUL,
  }));
  const matchpointState = makeState({
    activePlayer: OPP_ID,
    currentPhase: PHASES.BATTLE,
    battlefield: [strongHero],
    battle: {
      stateReason: BATTLE_STATE_REASON.UNBLOCKED,
      rescueAttemptOccurred: true,
      blockOccurred: false,
    },
    botPlayer: { territory: [importantEc], hand: [] },
    oppPlayer: { land_of_redemption: matchpointSouls },
  });
  const forcedBlock = policy.decideBlockAction(matchpointState, BOT_ID);
  assert.equal(forcedBlock?.payload.cardId, "ec_imp");
});

test("BasicTurnPolicy skips Territory-Class Enhancement when no matching character is in Territory", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      tc_draw: {
        sides: {
          top: {
            classes: ["Territory"],
            abilities: [
              {
                ability_id: "draw_1",
                activation_mode: "immediate",
                effects: [{ step: 1, action: "draw", target: { zone_owner: "controller", scope: ["deck"] } }],
              },
            ],
          },
        },
      },
    },
  });
  const policy = new BasicTurnPolicy({ astLookup });
  const tcBlue = makeCard({
    id: "tc_blue",
    templateId: "tc_draw",
    Name: "Blue TC",
    Type: CARD_TYPES.GE,
    Alignment: "Good",
    Brigade: "Blue",
    Class: "Territory",
    IsEnhancement: true,
  });
  const redHero = makeCard({
    id: "h_red",
    Name: "Red Hero",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Brigade: "Red",
    IsCharacter: true,
    zone: ZONES.TERRITORY,
  });
  const blueHero = makeCard({
    id: "h_blue",
    Name: "Blue Hero",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Brigade: "Blue",
    IsCharacter: true,
    zone: ZONES.TERRITORY,
  });

  // No matching brigade character -> rejected
  assert.equal(
    policy.decidePrepAction(makeState({ botPlayer: { hand: [tcBlue], territory: [redHero] } }), BOT_ID),
    null,
  );
  // Matching brigade character -> allowed
  const playAction = policy.decidePrepAction(
    makeState({ botPlayer: { hand: [tcBlue], territory: [blueHero] } }),
    BOT_ID,
  );
  assert.equal(playAction?.payload.cardId, "tc_blue");
});

test("BasicTurnPolicy declines blocking a Battle Challenge by default when losing or stalemate without value", () => {
  const policy = new BasicTurnPolicy({ difficulty: "normal" });
  const hero = makeCard({
    id: "h_atk",
    Name: "Strong Hero",
    Type: CARD_TYPES.HERO,
    Brigade: "Blue",
    Strength: "7",
    Toughness: "7",
    IsCharacter: true,
    controllerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const weakEc = makeCard({
    id: "ec_weak",
    Name: "Weak EC",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "4",
    Toughness: "4",
    IsCharacter: true,
    zone: ZONES.TERRITORY,
  });
  const state = makeState({
    activePlayer: OPP_ID,
    currentPhase: PHASES.BATTLE,
    battlefield: [hero],
    battle: {
      stateReason: BATTLE_STATE_REASON.UNBLOCKED,
      battleType: BATTLE_TYPES.BATTLE_CHALLENGE,
      blockOccurred: false,
      blockDeclined: false,
    },
    botPlayer: { territory: [weakEc], hand: [] },
  });

  assert.equal(policy.decideBlockAction(state, BOT_ID), null);
});

test("BasicTurnPolicy blocks a Battle Challenge when blocker clearly defeats the attacking Hero", () => {
  const policy = new BasicTurnPolicy({ difficulty: "normal" });
  const hero = makeCard({
    id: "h_small",
    Name: "Small Hero",
    Type: CARD_TYPES.HERO,
    Brigade: "Blue",
    Strength: "4",
    Toughness: "4",
    IsCharacter: true,
    controllerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const bigEc = makeCard({
    id: "ec_big",
    Name: "Big EC",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "8",
    Toughness: "8",
    IsCharacter: true,
    zone: ZONES.TERRITORY,
  });
  const state = makeState({
    activePlayer: OPP_ID,
    currentPhase: PHASES.BATTLE,
    battlefield: [hero],
    battle: {
      stateReason: BATTLE_STATE_REASON.UNBLOCKED,
      battleType: BATTLE_TYPES.BATTLE_CHALLENGE,
      blockOccurred: false,
      blockDeclined: false,
    },
    botPlayer: { territory: [bigEc], hand: [] },
  });

  const action = policy.decideBlockAction(state, BOT_ID);
  assert.equal(action?.payload.cardId, "ec_big");
});

test("BasicTurnPolicy blocks a Battle Challenge when matching Evil Enhancement provides value without pointless loss", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      ee_draw: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "draw_2",
                activation_mode: "triggered",
                trigger_event: "on_play",
                effects: [{ step: 1, action: "draw", target: { zone_owner: "controller", scope: ["deck"] } }],
              },
            ],
          },
        },
      },
    },
  });
  const policy = new BasicTurnPolicy({ difficulty: "normal", astLookup });
  const hero = makeCard({
    id: "h_even",
    Name: "Even Hero",
    Type: CARD_TYPES.HERO,
    Brigade: "Blue",
    Strength: "5",
    Toughness: "6",
    IsCharacter: true,
    controllerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const evenEc = makeCard({
    id: "ec_even",
    Name: "Even EC",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "4",
    Toughness: "6",
    IsCharacter: true,
    zone: ZONES.TERRITORY,
  });
  const valueEnh = makeCard({
    id: "ee_val",
    templateId: "ee_draw",
    Name: "Value Draw EE",
    Type: CARD_TYPES.EE,
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "1",
    Toughness: "1",
    IsEnhancement: true,
    zone: ZONES.HAND,
  });
  const state = makeState({
    activePlayer: OPP_ID,
    currentPhase: PHASES.BATTLE,
    battlefield: [hero],
    battle: {
      stateReason: BATTLE_STATE_REASON.UNBLOCKED,
      battleType: BATTLE_TYPES.BATTLE_CHALLENGE,
      blockOccurred: false,
      blockDeclined: false,
    },
    botPlayer: { territory: [evenEc], hand: [valueEnh] },
  });

  const action = policy.decideBlockAction(state, BOT_ID);
  assert.equal(action?.payload.cardId, "ec_even");
});

test("BasicTurnPolicy defers Rescue Dominant in Prep and Battle when a viable Hero can rescue an unprotected Lost Soul", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      tpl_rescue_dom: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_negate_and_rescue",
                activation_mode: "immediate",
                effects: [
                  { step: 1, action: "negate", target: { zone_owner: "opponent", scope: ["land_of_bondage"] } },
                  { step: 2, action: "rescue", target: { zone_owner: "opponent", scope: ["land_of_bondage"] } },
                ],
              },
            ],
          },
        },
      },
    },
  });
  const policy = new BasicTurnPolicy({ astLookup });

  const rescueDom = makeCard({
    id: "dom_sog",
    templateId: "tpl_rescue_dom",
    Name: "Son of God",
    Type: CARD_TYPES.DOMINANT,
    Alignment: "Good",
    Brigade: "",
    zone: ZONES.HAND,
  });
  const strongHero = makeCard({
    id: "h_win",
    Name: "Winning Hero",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Brigade: "Blue",
    Strength: "8",
    Toughness: "8",
    IsCharacter: true,
    zone: ZONES.TERRITORY,
  });
  const weakEc = makeCard({
    id: "ec_small",
    Name: "Small EC",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "4",
    Toughness: "4",
    IsCharacter: true,
    controllerId: OPP_ID,
    zone: ZONES.TERRITORY,
  });
  const bigEc = makeCard({
    id: "ec_huge",
    Name: "Huge EC",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "12",
    Toughness: "12",
    IsCharacter: true,
    controllerId: OPP_ID,
    zone: ZONES.TERRITORY,
  });
  const openSoul = makeCard({
    id: "ls_open",
    Name: "Lost Soul",
    Type: CARD_TYPES.LOST_SOUL,
    Alignment: "Neutral",
    controllerId: OPP_ID,
    zone: ZONES.LAND_OF_BONDAGE,
  });
  const protectedSoul = makeCard({
    id: "ls_prot",
    Name: "Protected Lost Soul",
    Type: CARD_TYPES.LOST_SOUL,
    Alignment: "Neutral",
    isProtected: true,
    controllerId: OPP_ID,
    zone: ZONES.LAND_OF_BONDAGE,
  });

  // 1. Prep with viable Hero and unprotected Lost Soul: hold back Rescue Dominant.
  const prepHold = policy.decidePrepAction(
    makeState({
      currentPhase: PHASES.PREP,
      botPlayer: { hand: [rescueDom], territory: [strongHero] },
      oppPlayer: { territory: [weakEc], land_of_bondage: [openSoul] },
    }),
    BOT_ID,
  );
  assert.equal(prepHold, null);

  // 2. Battle with viable Hero and unprotected Lost Soul: attack with Hero instead of playing Rescue Dominant first.
  const battleHeroFirst = policy.decideRescueAttemptAction(
    makeState({
      currentPhase: PHASES.BATTLE,
      botPlayer: { hand: [rescueDom], territory: [strongHero] },
      oppPlayer: { territory: [weakEc], land_of_bondage: [openSoul] },
    }),
    BOT_ID,
  );
  assert.equal(battleHeroFirst?.payload.cardId, "h_win");
  assert.equal(battleHeroFirst?.payload.to, ZONES.BATTLEFIELD);

  // 3. Prep when Hero is in hand (not yet in territory) and opponent has no blocker: still defer Rescue Dominant.
  const prepPlayHeroFirst = policy.decidePrepAction(
    makeState({
      currentPhase: PHASES.PREP,
      botPlayer: { hand: [rescueDom, { ...strongHero, id: "h_hand", zone: ZONES.HAND }], territory: [] },
      oppPlayer: { territory: [], land_of_bondage: [openSoul] },
    }),
    BOT_ID,
  );
  assert.equal(prepPlayHeroFirst?.payload.cardId, "h_hand");

  // 4. Prep when opponent's Lost Soul is protected: allow Rescue Dominant play.
  const prepProtectedSoul = policy.decidePrepAction(
    makeState({
      currentPhase: PHASES.PREP,
      botPlayer: { hand: [rescueDom], territory: [strongHero] },
      oppPlayer: { territory: [weakEc], land_of_bondage: [protectedSoul] },
    }),
    BOT_ID,
  );
  assert.equal(prepProtectedSoul?.payload.cardId, "dom_sog");

  // 5. Prep when Hero loses cleanly against a huge EC: allow Rescue Dominant play.
  const prepUnwinnable = policy.decidePrepAction(
    makeState({
      currentPhase: PHASES.PREP,
      botPlayer: { hand: [rescueDom], territory: [strongHero] },
      oppPlayer: { territory: [bigEc], land_of_bondage: [openSoul] },
    }),
    BOT_ID,
  );
  assert.equal(prepUnwinnable?.payload.cardId, "dom_sog");

  // 6. Battle when Hero loses cleanly: fall back to Rescue Dominant.
  const battleFallback = policy.decideRescueAttemptAction(
    makeState({
      currentPhase: PHASES.BATTLE,
      botPlayer: { hand: [rescueDom], territory: [strongHero] },
      oppPlayer: { territory: [bigEc], land_of_bondage: [openSoul] },
    }),
    BOT_ID,
  );
  assert.equal(battleFallback?.payload.cardId, "dom_sog");
});

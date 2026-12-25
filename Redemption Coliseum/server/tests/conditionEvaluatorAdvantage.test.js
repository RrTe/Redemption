// server/tests/conditionEvaluatorAdvantage.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { ConditionEvaluator } = require("../src/ast/ConditionEvaluator");
const { MoveCardCommand } = require("../src/commands/MoveCardCommand");
const { PhaseTransitionService } = require("../src/services/PhaseTransitionService");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { CardRepository } = require("../../shared/CardRepository");
const { cardDatabase } = require("../src/data/cardDatabase");
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");

describe("ConditionEvaluator: Advantage, Turn, and Cost Conditions", () => {
  let room;
  let state;
  let p1;
  let p2;
  let client1;
  let client2;

  beforeAll(() => {
    if (!CardRepository.isInitialized) {
      CardRepository.initialize(cardDatabase);
    }
  });

  beforeEach(() => {
    state = new RoomState();
    p1 = Object.assign(new PlayerState(), { sessionId: "p1", name: "Player 1" });
    p2 = Object.assign(new PlayerState(), { sessionId: "p2", name: "Player 2" });
    state.players.set("p1", p1);
    state.players.set("p2", p2);
    state.activePlayer = "p1";
    state.currentPhase = PHASES.PREP;

    client1 = { sessionId: "p1", send: jest.fn() };
    client2 = { sessionId: "p2", send: jest.fn() };

    room = {
      roomId: "cond-eval-room",
      state,
      clients: [client1, client2],
      cardLookup: new Map(),
      broadcastGameLog: jest.fn(),
      broadcast: jest.fn(),
      phaseService: {
        advancePhase: jest.fn((st) => {
          st.activePlayer = st.activePlayer === "p1" ? "p2" : "p1";
          st.currentPhase = PHASES.DRAW;
          return { movedCards: [] };
        }),
      },
    };
  });

  function createCard(id, name, zone, ownerId, extra = {}) {
    const card = Object.assign(
      new Card(),
      {
        id,
        templateId: extra.templateId || id,
        Name: name,
        zone,
        ownerId,
        originalOwnerId: ownerId,
        controllerId: ownerId,
      },
      extra
    );
    room.cardLookup.set(id, card);
    if (zone === ZONES.BATTLEFIELD) {
      state.battlefield.push(card);
    } else {
      const p = state.players.get(ownerId);
      if (p && p[zone]) p[zone].push(card);
    }
    return card;
  }

  describe("1. board_advantage (all 6 real variants)", () => {
    test("counts in-play + set_aside + non-soul LoR cards and excludes Lost Souls / Redeemed Souls / hand", () => {
      const condNeb = AbilityLookup.getCardLogic("61588602").sides.top.abilities[1].conditions; // == "opponent"
      const condDepraved = AbilityLookup.getCardLogic("375985827").sides.top.abilities[1].conditions[1]; // < 0
      const condNineveh = AbilityLookup.getCardLogic("-949708643").sides.shared.abilities[1].conditions; // == (no value)

      const src = createCard("src_p1", "Source", ZONES.TERRITORY, "p1", { Type: "Hero", Alignment: "Good" });
      createCard("sa_p2", "Set Aside Fortress", ZONES.SET_ASIDE, "p2", { Type: "Fortress" });
      createCard("hand_p1", "Hand Card", ZONES.HAND, "p1", { Type: "Hero" });
      createCard("ls_p1", "Lost Soul 1", ZONES.LAND_OF_BONDAGE, "p1", { Type: "Lost Soul" });
      createCard("lor_p1", "Redeemed Soul", ZONES.LAND_OF_REDEMPTION, "p1", { Type: "Lost Soul" });

      // p1 board: 1 (src_p1); p2 board: 1 (sa_p2) -> tie => false
      expect(ConditionEvaluator.evaluate(condNeb, { room, player: p1, card: src }).valid).toBe(false);
      expect(ConditionEvaluator.evaluate([condDepraved], { room, player: p1, card: src }).valid).toBe(false);
      expect(ConditionEvaluator.evaluate(condNineveh, { room, player: p1, card: src }).valid).toBe(false);

      // Give p2 a second board card in battlefield -> opponent has board advantage => true across all 3 variants
      createCard("bf_p2", "Blocker", ZONES.BATTLEFIELD, "p2", { Type: "Evil Character", Alignment: "Evil" });
      expect(ConditionEvaluator.evaluate(condNeb, { room, player: p1, card: src }).valid).toBe(true);
      expect(ConditionEvaluator.evaluate([condDepraved], { room, player: p1, card: src }).valid).toBe(true);
      expect(ConditionEvaluator.evaluate(condNineveh, { room, player: p1, card: src }).valid).toBe(true);
    });

    test("evaluates Outsiders (in_play except Lost Souls), Jethro (tie vs leader), and Eli the Judge (evil card advantage)", () => {
      const condOutsiders = AbilityLookup.getCardLogic("416866607").sides.top.abilities[1].conditions;
      const condJethro = AbilityLookup.getCardLogic("681205968").sides.top.abilities[0].conditions;
      const condEliJudge = AbilityLookup.getCardLogic("-227062172").sides.top.abilities[0].conditions;

      // Outsiders: ignores set_aside and Lost Souls; counts in_play
      createCard("sa_p2", "Set Aside", ZONES.SET_ASIDE, "p2", { Type: "Fortress" });
      createCard("ls_p2", "LS in Terr", ZONES.TERRITORY, "p2", { Type: "Lost Soul" });
      const ecSelf = createCard("ec_self", "Outsiders", ZONES.BATTLEFIELD, "p1", { Type: "Evil Character", Alignment: "Evil" });
      expect(ConditionEvaluator.evaluate(condOutsiders, { room, player: p1, card: ecSelf }).valid).toBe(false);

      createCard("h_p2_1", "Hero 1", ZONES.TERRITORY, "p2", { Type: "Hero", Alignment: "Good", Gender: "male", Testament: "OT" });
      createCard("h_p2_2", "Hero 2", ZONES.BATTLEFIELD, "p2", { Type: "Hero", Alignment: "Good", Gender: "male", Testament: "OT" });
      expect(ConditionEvaluator.evaluate(condOutsiders, { room, player: p1, card: ecSelf }).valid).toBe(true);

      // Jethro: OT male Hero in territory tie vs leader
      createCard("h_p1_ot", "David", ZONES.TERRITORY, "p1", { Type: "Hero", Alignment: "Good", Gender: "male", Testament: "OT" });
      expect(ConditionEvaluator.evaluate(condJethro, { room, player: p1 }).valid).toBe(false); // 1 vs 1 in territory
      createCard("h_p1_ot2", "Solomon", ZONES.TERRITORY, "p1", { Type: "Hero", Alignment: "Good", Gender: "male", Testament: "OT" });
      expect(ConditionEvaluator.evaluate(condJethro, { room, player: p1 }).valid).toBe(true); // 2 vs 1 in territory

      // Eli, the Judge: opponent evil card advantage in play (p1 has ec_self=1, p2 has 0 -> false; add 2 evil to p2 -> true)
      expect(ConditionEvaluator.evaluate(condEliJudge, { room, player: p1 }).valid).toBe(false);
      createCard("e_p2_1", "Evil 1", ZONES.TERRITORY, "p2", { Type: "Evil Character", Alignment: "Evil" });
      createCard("e_p2_2", "Evil 2", ZONES.TERRITORY, "p2", { Type: "Evil Character", Alignment: "Evil" });
      expect(ConditionEvaluator.evaluate(condEliJudge, { room, player: p1 }).valid).toBe(true);
    });
  });

  describe("2. play_advantage (in-play, battle initiative, and enhancements played this turn)", () => {
    test("1199649699 King Xerxes counts only cards in play (excludes set_aside and Lost Souls)", () => {
      const condXerxes = AbilityLookup.getCardLogic("1199649699").sides.top.abilities[1].conditions;
      createCard("sa_p2", "Set Aside", ZONES.SET_ASIDE, "p2", { Type: "Fortress" });
      createCard("ls_p2", "LS", ZONES.LAND_OF_BONDAGE, "p2", { Type: "Lost Soul" });
      const xerxes = createCard("xerxes", "Xerxes", ZONES.BATTLEFIELD, "p1", { Type: "Evil Character", Alignment: "Evil" });

      expect(ConditionEvaluator.evaluate(condXerxes, { room, player: p1, card: xerxes }).valid).toBe(false);

      createCard("h_p2_1", "Hero 1", ZONES.TERRITORY, "p2", { Type: "Hero", Alignment: "Good" });
      createCard("h_p2_2", "Hero 2", ZONES.BATTLEFIELD, "p2", { Type: "Hero", Alignment: "Good" });
      expect(ConditionEvaluator.evaluate(condXerxes, { room, player: p1, card: xerxes }).valid).toBe(true);
    });

    test("1853558370 / -966672416 evaluate initiative in battle and in-play advantage outside battle", () => {
      const condNameOfLord = AbilityLookup.getCardLogic("1853558370").sides.top.abilities[1].conditions;

      state.currentPhase = PHASES.BATTLE;
      state.battle.initiativePlayerId = "p2";
      expect(ConditionEvaluator.evaluate(condNameOfLord, { room, player: p1 }).valid).toBe(false);

      state.battle.initiativePlayerId = "p1";
      expect(ConditionEvaluator.evaluate(condNameOfLord, { room, player: p1 }).valid).toBe(true);

      // Outside battle with no initiative set -> pure REG play advantage (cards in play)
      state.currentPhase = PHASES.PREP;
      state.battle.initiativePlayerId = "";
      createCard("c_p1", "Hero 1", ZONES.TERRITORY, "p1", { Type: "Hero" });
      expect(ConditionEvaluator.evaluate(condNameOfLord, { room, player: p1 }).valid).toBe(true);
    });

    test("-804546233 Proud Pharisee tracks Enhancements played this turn across MoveCardCommand, Undo, and Turn End", () => {
      const condPharisee = AbilityLookup.getCardLogic("-804546233").sides.top.abilities[1].conditions;

      // Carried weapon from previous turn in territory must NOT block Proud Pharisee
      createCard("old_weapon", "Sword", ZONES.TERRITORY, "p1", {
        Type: "GE",
        Alignment: "Good",
        IsEnhancement: true,
      });
      expect(ConditionEvaluator.evaluate(condPharisee, { room, player: p1 }).valid).toBe(true);

      // Playing an enhancement via MoveCardCommand marks this turn as having played an enhancement
      state.currentPhase = PHASES.BATTLE;
      state.battle.initiativePlayerId = "p1";
      createCard("hero_bf", "Battle Hero", ZONES.BATTLEFIELD, "p1", {
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
      });
      const enhHand = createCard("enh_hand", "New Enh", ZONES.HAND, "p1", {
        Type: "GE",
        Alignment: "Good",
        IsEnhancement: true,
      });
      const moveEnh = new MoveCardCommand(room, client1);
      moveEnh.execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: enhHand.id });
      expect(ConditionEvaluator.evaluate(condPharisee, { room, player: p1 }).valid).toBe(false);

      // Undo reverts turn play count
      moveEnh.undo();
      expect(ConditionEvaluator.evaluate(condPharisee, { room, player: p1 }).valid).toBe(true);

      // Re-play enhancement in battle, then advance to next turn -> resets turn play tracking
      state.battle.initiativePlayerId = "p1";
      new MoveCardCommand(room, client1).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: enhHand.id });
      expect(ConditionEvaluator.evaluate(condPharisee, { room, player: p1 }).valid).toBe(false);

      PhaseTransitionService.executePhaseAdvance(room, state, p1);
      expect(ConditionEvaluator.evaluate(condPharisee, { room, player: p1 }).valid).toBe(true);
    });
  });

  describe("3. redeemed_soul_advantage, lost_soul_advantage, is_turn_of, and was_cost_paid", () => {
    test("redeemed_soul_advantage evaluates < 0 (872731732) and == 'opponent' (1664898214)", () => {
      const condSow = [AbilityLookup.getCardLogic("872731732").sides.top.abilities[0].conditions[1]];
      const condPhinehas = AbilityLookup.getCardLogic("1664898214").sides.top.abilities[1].conditions;

      p1.redeemedSouls = 1;
      p2.redeemedSouls = 1;
      expect(ConditionEvaluator.evaluate(condSow, { room, player: p1 }).valid).toBe(false);
      expect(ConditionEvaluator.evaluate(condPhinehas, { room, player: p1 }).valid).toBe(false);

      // Opponent gains a Redeemed Soul in Land of Redemption
      createCard("lor_p2_1", "LS", ZONES.LAND_OF_REDEMPTION, "p2", { Type: "Lost Soul" });
      createCard("lor_p2_2", "LS 2", ZONES.LAND_OF_REDEMPTION, "p2", { Type: "Lost Soul" });
      expect(ConditionEvaluator.evaluate(condSow, { room, player: p1 }).valid).toBe(true);
      expect(ConditionEvaluator.evaluate(condPhinehas, { room, player: p1 }).valid).toBe(true);
    });

    test("lost_soul_advantage (1308914268 Alexander) counts Land of Bondage / captured humans and excludes non-humans and LoR", () => {
      const condAlex = AbilityLookup.getCardLogic("1308914268").sides.top.abilities[1].conditions;

      createCard("ls_p1", "LS 1", ZONES.LAND_OF_BONDAGE, "p1", { Type: "Lost Soul" });
      createCard("ls_p2", "LS 2", ZONES.LAND_OF_BONDAGE, "p2", { Type: "Lost Soul" });
      // Non-human captured character in LoB does NOT count as Lost Soul (REG line 3504); LoR does not count
      createCard("cap_angel", "Captured Angel", ZONES.LAND_OF_BONDAGE, "p2", { Type: "Hero", IsCharacter: true, IsHuman: false });
      createCard("lor_p2", "Rescued Soul", ZONES.LAND_OF_REDEMPTION, "p2", { Type: "Lost Soul" });
      expect(ConditionEvaluator.evaluate(condAlex, { room, player: p1 }).valid).toBe(false);

      // Captured human in opponent LoB DOES count as Lost Soul
      createCard("cap_human", "Captured Prophet", ZONES.LAND_OF_BONDAGE, "p2", { Type: "Hero", IsCharacter: true, IsHuman: true });
      expect(ConditionEvaluator.evaluate(condAlex, { room, player: p1 }).valid).toBe(true);
    });

    test("is_turn_of evaluates value: 1 (338958662) and value: true (1689524727) against activePlayer", () => {
      const condWanderer = [AbilityLookup.getCardLogic("338958662").sides.top.abilities[0].conditions[0]];
      const condNewBeg = AbilityLookup.getCardLogic("1689524727").sides.top.abilities[1].conditions;

      state.activePlayer = "p1";
      expect(ConditionEvaluator.evaluate(condWanderer, { room, player: p1 }).valid).toBe(true);
      expect(ConditionEvaluator.evaluate(condNewBeg, { room, player: p1 }).valid).toBe(true);
      expect(ConditionEvaluator.evaluate(condWanderer, { room, player: p2 }).valid).toBe(false);

      state.activePlayer = "p2";
      expect(ConditionEvaluator.evaluate(condWanderer, { room, player: p1 }).valid).toBe(false);
      expect(ConditionEvaluator.evaluate(condNewBeg, { room, player: p2 }).valid).toBe(true);
    });

    test("was_cost_paid evaluates explicit context, card._lastCostPaid, and boolean variants", () => {
      const condNotPaid = [{ condition_type: "was_cost_paid", operator: "==", value: false }];
      const judith = createCard("judith_c", "-293124111", "Judith", ZONES.BATTLEFIELD, "p2");

      expect(ConditionEvaluator.evaluate(condNotPaid, { room, player: p2, card: judith }).valid).toBe(true);

      judith._lastCostPaid = true;
      expect(ConditionEvaluator.evaluate(condNotPaid, { room, player: p2, card: judith }).valid).toBe(false);
      expect(ConditionEvaluator.evaluate([{ condition_type: "was_cost_paid", operator: "==", value: true }], { room, player: p2, card: judith }).valid).toBe(true);
      expect(ConditionEvaluator.evaluate(condNotPaid, { room, player: p2, card: judith, wasCostPaid: false }).valid).toBe(true);
    });

    test("zone_owner: 'either' on private deck (1513746253 Grain Tenders) evaluates per player and explicit ['in_play'] (-622696180 Amminadab) excludes set-aside", () => {
      // 1513746253 Grain Tenders: "If a player has 10 or fewer cards in deck"
      const condGrain = AbilityLookup.getCardLogic("1513746253").sides.top.abilities[0].conditions;
      for (let i = 0; i < 11; i++) {
        createCard(`p1_d_${i}`, `P1 Deck ${i}`, ZONES.DECK, "p1");
        createCard(`p2_d_${i}`, `P2 Deck ${i}`, ZONES.DECK, "p2");
      }
      expect(ConditionEvaluator.evaluate(condGrain, { room, player: p1 }).valid).toBe(false);

      // Dropping opponent's deck to 10 cards satisfies "a player's deck <= 10"
      p2.deck.pop();
      expect(ConditionEvaluator.evaluate(condGrain, { room, player: p1 }).valid).toBe(true);

      // -622696180 Amminadab: explicit "in play" condition (scope: ["in_play"]) excludes set-aside cards
      const condAmminadab = AbilityLookup.getCardLogic("-622696180").sides.top.abilities[0].conditions;
      const saOnly = createCard("sa_card", "Set Aside Hero", ZONES.TERRITORY, "p1", {
        Type: "Hero",
        Alignment: "Good",
        isSetAside: true,
      });
      saOnly.counters.set("setaside", 1);
      expect(ConditionEvaluator.evaluate(condAmminadab, { room, player: p1 }).valid).toBe(false);

      createCard("in_play_card", "In Play Hero", ZONES.TERRITORY, "p1", {
        Type: "Hero",
        Alignment: "Good",
      });
      expect(ConditionEvaluator.evaluate(condAmminadab, { room, player: p1 }).valid).toBe(true);
    });

    test("brigade_advantage (1038198688 The Depraved) compares distinct in-play brigades between opponent and controller", () => {
      const condDepraved = AbilityLookup.getCardLogic("1038198688").sides.top.abilities[1].conditions
        .filter((c) => c.condition_type === "brigade_advantage");
      expect(condDepraved).toHaveLength(1);

      createCard("p1_b1", "White Hero", ZONES.TERRITORY, "p1", { Type: "Hero", Alignment: "Good", Brigade: "White" });
      createCard("p1_b2", "White Hero 2", ZONES.TERRITORY, "p1", { Type: "Hero", Alignment: "Good", Brigade: "White" });
      createCard("p2_b1", "Black EC", ZONES.TERRITORY, "p2", { Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });

      // Tied at 1 distinct brigade each -> opponent does NOT have brigade advantage
      expect(ConditionEvaluator.evaluate(condDepraved, { room, player: p1 }).valid).toBe(false);

      // Opponent gains second distinct brigade -> opponent has brigade advantage (2 > 1)
      createCard("p2_b2", "Crimson EC", ZONES.BATTLEFIELD, "p2", { Type: "Evil Character", Alignment: "Evil", Brigade: "Crimson" });
      expect(ConditionEvaluator.evaluate(condDepraved, { room, player: p1 }).valid).toBe(true);
    });

    test("brigade_count (-1402023733 Lost Soul Jeremiah 17:9) counts distinct brigades across selector matches", () => {
      const condPunisher = AbilityLookup.getCardLogic("-1402023733").sides.top.abilities[0].conditions;
      createCard("opp_g1", "Blue Hero", ZONES.TERRITORY, "p2", { Type: "Hero", Alignment: "Good", Brigade: "Blue" });
      createCard("opp_g2", "Gold/Silver Hero", ZONES.TERRITORY, "p2", { Type: "Hero", Alignment: "Good", Brigade: "Gold/Silver" });
      createCard("opp_e1", "Black EC", ZONES.TERRITORY, "p2", { Type: "Evil Character", Alignment: "Evil", Brigade: "Black" });

      // 3 distinct good brigades (Blue, Gold, Silver) -> NOT > 3
      expect(ConditionEvaluator.evaluate(condPunisher, { room, player: p1 }).valid).toBe(false);

      // 4th distinct good brigade (White) -> > 3 passes
      createCard("opp_g3", "White Hero", ZONES.BATTLEFIELD, "p2", { Type: "Hero", Alignment: "Good", Brigade: "White" });
      expect(ConditionEvaluator.evaluate(condPunisher, { room, player: p1 }).valid).toBe(true);
    });

    test("calendar_month (1699807031 Mary Promo) evaluates real/injected calendar month with == and !=", () => {
      const condMary = AbilityLookup.getCardLogic("1699807031").sides.top.abilities[0].conditions
        .filter((c) => c.condition_type === "calendar_month");
      expect(condMary).toHaveLength(1);

      const decDate = new Date("2026-12-15T12:00:00Z");
      const novDate = new Date("2026-11-15T12:00:00Z");
      expect(ConditionEvaluator.evaluate(condMary, { room, player: p1, now: decDate }).valid).toBe(true);
      expect(ConditionEvaluator.evaluate(condMary, { room, player: p1, now: novDate }).valid).toBe(false);
      expect(
        ConditionEvaluator.evaluate([{ condition_type: "calendar_month", operator: "!=", value: "december" }], {
          room,
          player: p1,
          now: novDate,
        }).valid
      ).toBe(true);
    });

    test("hand_advantage '< 0' (Ptolemy -2004106585), bare '<' (-1668906150), _compareNumbers '==', and 'regardless' protection bypass", () => {
      const { TargetSelectionService } = require("../src/ast/TargetSelectionService");
      const { AST_ACTIONS } = require("../../shared/astConstants");

      // 1. Ptolemy (-2004106585) ptolemy_discard: automatic_self in battle + hand_advantage < 0
      const ptolemyAbility = AbilityLookup.getCardLogic("-2004106585").sides.top.abilities[0];
      const ptolemy = createCard("ptolemy_1", "Ptolemy, Ruler of Egypt", ZONES.TERRITORY, "p1", {
        templateId: "-2004106585",
        Type: "Evil Character",
        Alignment: "Evil",
      });
      createCard("p1_h1", "P1 Hand 1", ZONES.HAND, "p1");
      createCard("p2_h1", "P2 Hand 1", ZONES.HAND, "p2");
      createCard("p2_h2", "P2 Hand 2", ZONES.HAND, "p2");

      // In territory (not battle) -> zone_check fails
      expect(ConditionEvaluator.evaluate(ptolemyAbility.conditions, { room, player: p1, card: ptolemy }).valid).toBe(false);

      // Move Ptolemy to battle with opponent hand advantage (1 vs 2) -> valid
      p1.territory.splice(p1.territory.indexOf(ptolemy), 1);
      ptolemy.zone = ZONES.BATTLEFIELD;
      state.battlefield.push(ptolemy);
      expect(ConditionEvaluator.evaluate(ptolemyAbility.conditions, { room, player: p1, card: ptolemy }).valid).toBe(true);

      // Tied hands (2 vs 2) -> fails
      createCard("p1_h2", "P1 Hand 2", ZONES.HAND, "p1");
      expect(ConditionEvaluator.evaluate(ptolemyAbility.conditions, { room, player: p1, card: ptolemy }).valid).toBe(false);

      // 2. Self-Righteous Prayer (-1668906150) bare hand_advantage '<' without value
      const srpCond = [{ condition_type: "hand_advantage", operator: "<" }];
      expect(ConditionEvaluator.evaluate(srpCond, { room, player: p1 }).valid).toBe(false);
      createCard("p2_h3", "P2 Hand 3", ZONES.HAND, "p2");
      expect(ConditionEvaluator.evaluate(srpCond, { room, player: p1 }).valid).toBe(true);

      // 3. _compareNumbers('==') must not crash with stray search-history code
      expect(ConditionEvaluator._compareNumbers(2, "==", 2)).toBe(true);
      expect(ConditionEvaluator._compareNumbers(1, "==", 2)).toBe(false);

      // 4. 'regardless' modifier on ptolemy_discard bypasses target protection
      const protectedHero = createCard("prot_hero", "Protected Hero", ZONES.TERRITORY, "p2", {
        Type: "Hero",
        Alignment: "Good",
        isProtected: true,
        _protection: { protectedFrom: ["all"], active: true },
      });
      const discardEffect = ptolemyAbility.effects[0];
      const eligible = TargetSelectionService.resolveEligibleTargets(room, p1, discardEffect.target, {
        room,
        sourceCard: ptolemy,
        ability: ptolemyAbility,
        actionType: AST_ACTIONS.DISCARD,
      });
      expect(eligible.eligibleCardIds).toContain(protectedHero.id);
    });

    test("zone_check with scope: ['battle'], target_type: 'character', gender, and is_human (Banner of Love -1767937100)", () => {
      const bannerAbility = AbilityLookup.getCardLogic("-1767937100").sides.top.abilities[2];
      const banner = createCard("banner_1", "Banner of Love", ZONES.BATTLEFIELD, "p1", {
        templateId: "-1767937100",
        Type: "GE",
        Alignment: "Good",
      });

      createCard("male_human", "Gideon", ZONES.BATTLEFIELD, "p1", {
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        Gender: "Male",
        IsHuman: true,
      });
      expect(ConditionEvaluator.evaluate(bannerAbility.conditions, { room, player: p1, card: banner }).valid).toBe(false);

      // Non-human female character must not satisfy is_human: true
      createCard("female_angel", "Female Messenger", ZONES.BATTLEFIELD, "p1", {
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        Gender: "Female",
        IsHuman: false,
      });
      expect(ConditionEvaluator.evaluate(bannerAbility.conditions, { room, player: p1, card: banner }).valid).toBe(false);

      // Female human character in battle satisfies Male + Female Human condition
      createCard("female_human", "Jephthah's Daughter", ZONES.BATTLEFIELD, "p1", {
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        Gender: "Female",
        IsHuman: true,
      });
      expect(ConditionEvaluator.evaluate(bannerAbility.conditions, { room, player: p1, card: banner }).valid).toBe(true);
    });

    test("zone_check with operator '>=' enforces 'used by' actorCard/attachedTo and battle zone for equipped weapon (Joshua's Sword 869231736)", () => {
      const { BattleActivationOrderService } = require("../src/services/BattleActivationOrderService");
      const { BattleTriggerService } = require("../src/services/BattleTriggerService");

      const swordDiscardAb = AbilityLookup.getCardLogic("869231736").sides.top.abilities[1];
      const sword = createCard("wpn_joshua_sword", "Joshua's Sword", ZONES.BATTLEFIELD, "p1", {
        templateId: "869231736",
        Type: "GE",
        Alignment: "Good",
        Brigade: "Gold",
        Class: "Weapon",
        IsEnhancement: true,
      });
      const joshua = createCard("h_joshua_cmd", "Joshua, the Commander", ZONES.TERRITORY, "p1", {
        templateId: "-546615752",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Gold",
        Class: "Warrior",
        IsCharacter: true,
      });
      const officiators = createCard("h_officiators", "Joshua's Officiators", ZONES.BATTLEFIELD, "p1", {
        templateId: "-964595716",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Gold",
        Class: "Warrior",
        IsCharacter: true,
      });

      // 1. Equipped to Joshua, the Commander in Territory (not battle) -> false
      sword.attachedTo = joshua.id;
      sword.zone = ZONES.TERRITORY;
      expect(
        ConditionEvaluator.evaluate(swordDiscardAb.conditions, { room, player: p1, card: sword, actorCard: joshua }).valid
      ).toBe(false);
      expect(
        ConditionEvaluator.evaluate(swordDiscardAb.conditions, { room, player: p1, card: sword }).valid
      ).toBe(false);

      // 2. Move Joshua, the Commander (with sword attached) into battle -> true
      p1.territory.splice(p1.territory.indexOf(joshua), 1);
      joshua.zone = ZONES.BATTLEFIELD;
      state.battlefield.push(joshua);
      sword.zone = ZONES.BATTLEFIELD;
      expect(
        ConditionEvaluator.evaluate(swordDiscardAb.conditions, { room, player: p1, card: sword, actorCard: joshua }).valid
      ).toBe(true);
      expect(
        ConditionEvaluator.evaluate(swordDiscardAb.conditions, { room, player: p1, card: sword }).valid
      ).toBe(true);

      // 3. Re-attach sword to Joshua's Officiators while Joshua, the Commander is ALSO in battle -> false (not used by Joshua!)
      sword.attachedTo = officiators.id;
      expect(
        ConditionEvaluator.evaluate(swordDiscardAb.conditions, { room, player: p1, card: sword, actorCard: officiators }).valid
      ).toBe(false);
      expect(
        ConditionEvaluator.evaluate(swordDiscardAb.conditions, { room, player: p1, card: sword }).valid
      ).toBe(false);

      // Verify BattleActivationOrderService Step 4 passes hostCard as actorCard
      const orderHelpers = {
        findBattleEntryAstAbilities: BattleTriggerService.findBattleEntryAstAbilities.bind(BattleTriggerService),
        resolveAbilityFlags: BattleTriggerService._resolveAbilityFlags.bind(BattleTriggerService),
        hasNoExecutableSpecialAbility: () => false,
      };
      const qOfficiators = BattleActivationOrderService.buildGroupQueue(room, p1, [officiators], orderHelpers);
      expect(qOfficiators.orderedItems.some((i) => i.abilityId === "joshuas_sword_discard")).toBe(false);

      BattleActivationOrderService.resetBattle(room);
      sword.attachedTo = joshua.id;
      const qJoshua = BattleActivationOrderService.buildGroupQueue(room, p1, [joshua], orderHelpers);
      expect(qJoshua.orderedItems.some((i) => i.abilityId === "joshuas_sword_discard")).toBe(true);

      // 4. Unattached in battle while Joshua, the Commander is in battle -> true
      sword.attachedTo = null;
      expect(
        ConditionEvaluator.evaluate(swordDiscardAb.conditions, { room, player: p1, card: sword }).valid
      ).toBe(true);
    });
  });
});

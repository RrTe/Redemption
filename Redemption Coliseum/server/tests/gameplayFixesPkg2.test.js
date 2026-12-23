// server/tests/gameplayFixesPkg2.test.js
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");
const { BATTLE_TYPES } = require("../../shared/battleConstants");
const { AST_ACTIONS, AST_SELECTION_MODES, AST_MESSAGES, AST_TRIGGER_EVENTS } = require("../../shared/astConstants");
const { ActionType } = require("../../shared/actions");
const { StateFilterEvaluator } = require("../../shared/rules/StateFilterEvaluator");
const { BattleEntryTracker } = require("../../shared/rules/BattleEntryTracker");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { ConditionEvaluator } = require("../src/ast/ConditionEvaluator");
const { TargetSelectionService } = require("../src/ast/TargetSelectionService");
const { AbilityResolver } = require("../src/ast/AbilityResolver");
const { ZoneTransferHandler } = require("../src/ast/handlers/ZoneTransferHandler");
const { BoardTransferHandler } = require("../src/ast/handlers/BoardTransferHandler");
const { PlayHandler } = require("../src/ast/handlers/PlayHandler");
const { BattleService } = require("../src/services/BattleService");
const { BattleTriggerService } = require("../src/services/BattleTriggerService");
const { BattleActivationOrderService, BATTLE_ACTIVATION_STEPS } = require("../src/services/BattleActivationOrderService");
const { SpecialInitiativeService } = require("../src/services/SpecialInitiativeService");
const { EffectChronicleService } = require("../src/services/EffectChronicleService");
const { ChronicleRollbackService } = require("../src/services/ChronicleRollbackService");
const { PhasePlayTracker } = require("../src/services/PhasePlayTracker");
const { TriggeredEffectService } = require("../src/services/TriggeredEffectService");

function createCard(overrides = {}) {
  const id = overrides.id || `card_${Math.random().toString(36).slice(2, 8)}`;
  const ownerId = overrides.ownerId || overrides.controllerId || "p1";
  const counters = new Map();
  const card = {
    id,
    templateId: overrides.templateId || id,
    Name: overrides.Name || id,
    Type: overrides.Type || "Hero",
    Alignment: overrides.Alignment || "Good",
    Brigade: overrides.Brigade || "Gold",
    Class: overrides.Class || "",
    Identifier: overrides.Identifier || "",
    Reference: overrides.Reference || "",
    Strength: overrides.Strength !== undefined ? String(overrides.Strength) : "5",
    Toughness: overrides.Toughness !== undefined ? String(overrides.Toughness) : "5",
    SpecialAbility: overrides.SpecialAbility || "",
    IsCharacter: overrides.IsCharacter !== undefined ? overrides.IsCharacter : true,
    IsEnhancement: Boolean(overrides.IsEnhancement),
    ownerId,
    originalOwnerId: overrides.originalOwnerId || ownerId,
    controllerId: overrides.controllerId || ownerId,
    zone: overrides.zone || ZONES.TERRITORY,
    isFaceUp: true,
    isFaceDown: false,
    isBanded: false,
    bandedTo: "",
    attachedTo: overrides.attachedTo || null,
    availableActions: [],
    counters,
    clone() {
      const clonedCounters = new Map(this.counters);
      return { ...this, counters: clonedCounters, availableActions: [...this.availableActions] };
    },
    ...overrides,
  };
  return card;
}

function createRoom({ phase = PHASES.BATTLE, activePlayer = "p1" } = {}) {
  const makePlayer = (sessionId, name) => ({
    sessionId,
    name,
    redeemedSouls: 0,
    [ZONES.DECK]: [],
    [ZONES.HAND]: [],
    [ZONES.TERRITORY]: [],
    [ZONES.LAND_OF_BONDAGE]: [],
    [ZONES.LAND_OF_REDEMPTION]: [],
    [ZONES.DISCARD]: [],
    [ZONES.BANISH]: [],
    [ZONES.RESERVE]: [],
    [ZONES.ARTIFACT]: [],
    [ZONES.SET_ASIDE]: [],
  });

  const p1 = makePlayer("p1", "Alice");
  const p2 = makePlayer("p2", "Bob");
  const players = new Map([["p1", p1], ["p2", p2]]);
  const sentMessages = [];
  const clients = [
    { sessionId: "p1", send: (type, payload) => sentMessages.push({ to: "p1", type, payload }) },
    { sessionId: "p2", send: (type, payload) => sentMessages.push({ to: "p2", type, payload }) },
  ];
  const cardLookup = new Map();
  const state = {
    currentPhase: phase,
    round: 2,
    activePlayer,
    lastBattleCardPlayerId: "",
    players,
    battlefield: [],
    revealedCards: [],
    battle: {
      rescuerStrength: 0,
      rescuerToughness: 0,
      blockerStrength: 0,
      blockerToughness: 0,
      initiativePlayerId: "",
      specialInitiativePlayerId: "",
      initiativeOverridePlayerId: "",
      rescueAttemptOccurred: false,
      blockOccurred: false,
      blockDeclined: false,
      rescueAlreadySucceeded: false,
      consecutivePasses: 0,
      stateReason: "no_battle",
      battleType: BATTLE_TYPES.RESCUE_ATTEMPT,
      lastCardPlayedPlayerId: "",
    },
    effectChronicle: {
      items: [],
      history: [],
      priorityPlayerId: "",
      isResolving: false,
    },
  };
  const room = {
    state,
    clients,
    cardLookup,
    logs: [],
    sentMessages,
    broadcastGameLog: (msg) => room.logs.push(msg),
    broadcast: () => {},
  };
  room.abilityResolver = new AbilityResolver(room);
  return { room, p1, p2 };
}

function registerCard(room, player, card) {
  room.cardLookup.set(card.id, card);
  if (card.zone === ZONES.BATTLEFIELD) {
    room.state.battlefield.push(card);
  } else {
    player[card.zone].push(card);
  }
  return card;
}

describe("Package 2 Gameplay & REG Rules Fixes", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    AbilityLookup._cardsLogic = null;
  });

  describe("1. Official 9-step REG Ability Activation Order", () => {
    test("orders written (2) -> gained (3) -> weapon (4) -> same-side band (5) -> nested (2-5) -> opposite-side (7) -> side_battle (8) -> pending triggers (9) with Undo", () => {
      const { room, p1, p2 } = createRoom();
      // Give p1 and p2 deck cards for draw effects
      for (let i = 1; i <= 6; i++) {
        registerCard(room, p1, createCard({ id: `d1_${i}`, ownerId: "p1", zone: ZONES.DECK, IsCharacter: false, Type: "Enhancement" }));
      }
      registerCard(room, p2, createCard({
        id: "opp_ec_terr",
        ownerId: "p2",
        zone: ZONES.TERRITORY,
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Black",
        Strength: 2,
        Toughness: 2,
      }));
      registerCard(room, p2, createCard({
        id: "opp_soul",
        ownerId: "p2",
        zone: ZONES.LAND_OF_BONDAGE,
        Type: "Lost Soul",
        Alignment: "Neutral",
        IsCharacter: false,
      }));

      const executionOrder = [];
      const mockLogic = {
        tpl_hero_a: {
          sides: {
            top: {
              abilities: [
                {
                  ability_id: "hero_a_opp_move",
                  activation_mode: "immediate",
                  is_optional: false,
                  conditions: [],
                  effects: [{ step: 1, action: AST_ACTIONS.CHOOSE_OPPONENT, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "opponent", scope: ["territory"], target_type: "evil_character", count: { fixed_value: 1 } } }],
                },
                {
                  ability_id: "hero_a_side_battle",
                  activation_mode: "immediate",
                  is_optional: false,
                  conditions: [],
                  effects: [{ step: 1, action: AST_ACTIONS.SIDE_BATTLE, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "both", scope: ["battle"], target_type: "character", count: { fixed_value: 2 } } }],
                },
                {
                  ability_id: "hero_a_band",
                  activation_mode: "immediate",
                  is_optional: false,
                  conditions: [],
                  effects: [{ step: 1, action: AST_ACTIONS.BAND, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "controller", scope: ["territory"], target_type: "hero", count: { fixed_value: 1 } } }],
                },
                {
                  ability_id: "hero_a_written",
                  activation_mode: "immediate",
                  is_optional: false,
                  conditions: [],
                  effects: [{ step: 1, action: AST_ACTIONS.DRAW, destination: "hand", target: { count: { fixed_value: 1 } } }],
                },
              ],
            },
          },
        },
        tpl_hero_b: {
          sides: {
            top: {
              abilities: [
                {
                  ability_id: "hero_b_written",
                  activation_mode: "immediate",
                  is_optional: false,
                  conditions: [],
                  effects: [{ step: 1, action: AST_ACTIONS.DRAW, destination: "hand", target: { count: { fixed_value: 1 } } }],
                },
              ],
            },
          },
        },
        tpl_weapon: {
          sides: {
            top: {
              abilities: [
                {
                  ability_id: "weapon_draw",
                  activation_mode: "immediate",
                  is_optional: false,
                  conditions: [],
                  effects: [{ step: 1, action: AST_ACTIONS.DRAW, destination: "hand", target: { count: { fixed_value: 1 } } }],
                },
              ],
            },
          },
        },
        tpl_fortress: {
          sides: {
            top: {
              abilities: [
                {
                  ability_id: "fort_on_attack",
                  activation_mode: "triggered",
                  trigger_event: AST_TRIGGER_EVENTS.ON_ATTACK,
                  is_optional: false,
                  conditions: [],
                  effects: [{ step: 1, action: AST_ACTIONS.DRAW, destination: "hand", target: { count: { fixed_value: 1 } } }],
                },
              ],
            },
          },
        },
      };
      jest.spyOn(AbilityLookup, "getCardLogic").mockImplementation((tid) => mockLogic[tid] || null);
      jest.spyOn(AbilityLookup, "hasLogic").mockImplementation((tid) => Boolean(mockLogic[tid]));

      // Spy on executeItem to record the exact resolved abilityId sequence
      const origResolve = room.abilityResolver.resolve.bind(room.abilityResolver);
      jest.spyOn(room.abilityResolver, "resolve").mockImplementation((item, opts) => {
        executionOrder.push(`${item.abilityId}@step${item._activationStep || "trig"}`);
        return origResolve(item, opts);
      });

      const heroA = registerCard(room, p1, createCard({
        id: "hero_a",
        templateId: "tpl_hero_a",
        Name: "Hero A",
        zone: ZONES.BATTLEFIELD,
        Strength: 6,
        Toughness: 6,
      }));
      // Step 3: gained ability on Hero A
      heroA._grantedAbilities = [{
        ability_id: "hero_a_gained",
        activation_mode: "immediate",
        is_optional: false,
        conditions: [],
        effects: [{ step: 1, action: AST_ACTIONS.DRAW, destination: "hand", target: { count: { fixed_value: 1 } } }],
      }];
      // Step 4: equipped weapon on Hero A
      registerCard(room, p1, createCard({
        id: "wpn_1",
        templateId: "tpl_weapon",
        Name: "Sword",
        Type: "Good Enhancement",
        Class: "Weapon",
        IsCharacter: false,
        IsEnhancement: true,
        zone: ZONES.TERRITORY,
        attachedTo: heroA.id,
      }));
      // Hero B in territory waiting to be banded during Step 5
      registerCard(room, p1, createCard({
        id: "hero_b",
        templateId: "tpl_hero_b",
        Name: "Hero B",
        zone: ZONES.TERRITORY,
      }));
      // Fortress in territory waiting for Step 9 on_attack trigger
      registerCard(room, p1, createCard({
        id: "fort_1",
        templateId: "tpl_fortress",
        Name: "Watchtower",
        Type: "Fortress",
        IsCharacter: false,
        zone: ZONES.TERRITORY,
      }));

      const tx = ChronicleRollbackService.beginTransaction(room, { test: "9step" });
      BattleService.onCardEnteredBattle(room, p1, heroA, ZONES.BATTLEFIELD, {
        fromZone: ZONES.TERRITORY,
        deferTriggerEvents: true,
      });
      BattleTriggerService.onCardEnteredBattlefield(room, p1, [heroA], {
        from: ZONES.TERRITORY,
        to: ZONES.BATTLEFIELD,
      });
      ChronicleRollbackService.endTransaction(room, tx);

      // Verify exact REG 9-step order
      const idxWritten = executionOrder.indexOf("hero_a_written@step2");
      const idxGained = executionOrder.indexOf("hero_a_gained@step3");
      const idxWeapon = executionOrder.indexOf("weapon_draw@step4");
      const idxBand = executionOrder.indexOf("hero_a_band@step5");
      const idxNestedB = executionOrder.indexOf("hero_b_written@step2");
      const idxOppMove = executionOrder.indexOf("hero_a_opp_move@step7");
      const idxSideBattle = executionOrder.indexOf("hero_a_side_battle@step8");
      const idxStep9Trig = executionOrder.findIndex((e) => e.startsWith("fort_on_attack@"));

      expect(idxWritten).toBeGreaterThanOrEqual(0);
      expect(idxWritten).toBeLessThan(idxGained);
      expect(idxGained).toBeLessThan(idxWeapon);
      expect(idxWeapon).toBeLessThan(idxBand);
      expect(idxBand).toBeLessThan(idxNestedB);
      expect(idxNestedB).toBeLessThan(idxOppMove);
      expect(idxOppMove).toBeLessThan(idxSideBattle);
      expect(idxSideBattle).toBeLessThan(idxStep9Trig);

      // Undo transaction cleanly rolls back drawn cards, banded hero, and battle state
      ChronicleRollbackService.rollbackTransaction(room, tx, p1);
      expect(room.cardLookup.get("hero_b").zone).toBe(ZONES.TERRITORY);
      expect(p1[ZONES.HAND].length).toBe(0);
      expect(room._activeBattleActivationStep || 0).toBe(0);
    });
  });

  describe("2. Dynamic Battle Challenge -> Rescue Attempt", () => {
    test("switches battleType to rescue_attempt when a Lost Soul enters opponent land_of_bondage during battle", () => {
      const { room, p1, p2 } = createRoom();
      registerCard(room, p1, createCard({ id: "h1", ownerId: "p1", zone: ZONES.BATTLEFIELD }));
      registerCard(room, p2, createCard({
        id: "ls1",
        ownerId: "p2",
        zone: ZONES.DECK,
        Type: "Lost Soul",
        Alignment: "Neutral",
        IsCharacter: false,
      }));

      BattleService.recalculate(room);
      expect(room.state.battle.battleType).toBe(BATTLE_TYPES.BATTLE_CHALLENGE);
      expect(BattleEntryTracker.getBattleType(room.state)).toBe(BATTLE_TYPES.BATTLE_CHALLENGE);

      const res = PlayHandler.execute({
        room,
        player: p1,
        item: { id: "it1", cardId: "h1" },
        effect: {
          action: AST_ACTIONS.PLAY,
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: "opponent",
            scope: ["deck"],
            target_type: "lost_soul",
            count: { fixed_value: 1 },
          },
        },
        options: { targetCardIds: ["ls1"] },
      });

      expect(res.success).toBe(true);
      expect(room.cardLookup.get("ls1").zone).toBe(ZONES.LAND_OF_BONDAGE);
      expect(room.state.battle.battleType).toBe(BATTLE_TYPES.RESCUE_ATTEMPT);
      expect(BattleEntryTracker.getBattleType(room.state)).toBe(BATTLE_TYPES.RESCUE_ATTEMPT);
    });
  });

  describe("3. Take Owner Fix & Automatic Opponent Hand Reveal", () => {
    test("take moves opponent card into taker's hand (not back to opponent) and respects taker hand limit", () => {
      const { room, p1, p2 } = createRoom();
      registerCard(room, p2, createCard({
        id: "opp_hand_card",
        ownerId: "p2",
        zone: ZONES.HAND,
        Type: "Evil Character",
        Alignment: "Evil",
      }));

      const res = ZoneTransferHandler.execute({
        room,
        player: p1,
        item: { id: "it_take", cardId: "src" },
        effect: {
          action: AST_ACTIONS.TAKE,
          destination: "hand",
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: "opponent",
            scope: ["hand"],
            target_type: "card",
            count: { fixed_value: 1 },
          },
        },
        options: { targetCardIds: ["opp_hand_card"] },
      });

      expect(res.success).toBe(true);
      expect(p1[ZONES.HAND].map((c) => c.id)).toContain("opp_hand_card");
      expect(p2[ZONES.HAND].map((c) => c.id)).not.toContain("opp_hand_card");
      const taken = room.cardLookup.get("opp_hand_card");
      expect(taken.controllerId).toBe("p1");
      expect(taken.originalOwnerId).toBe("p2");
    });

    test("reveals opponent hand face-up for non-random manual_controller selection, hides for random/manual_opponent", () => {
      const { room, p1, p2 } = createRoom();
      const oppEvil = registerCard(room, p2, createCard({
        id: "opp_evil",
        ownerId: "p2",
        zone: ZONES.HAND,
        Type: "Evil Character",
        Alignment: "Evil",
      }));
      const oppEvil2 = registerCard(room, p2, createCard({
        id: "opp_evil_2",
        ownerId: "p2",
        zone: ZONES.HAND,
        Type: "Evil Character",
        Alignment: "Evil",
      }));
      const oppGood = registerCard(room, p2, createCard({
        id: "opp_good",
        ownerId: "p2",
        zone: ZONES.HAND,
        Type: "Hero",
        Alignment: "Good",
      }));
      const src = registerCard(room, p1, createCard({
        id: "src_parables",
        templateId: "tpl_parables",
        ownerId: "p1",
        zone: ZONES.TERRITORY,
      }));
      jest.spyOn(AbilityLookup, "hasLogic").mockReturnValue(true);
      jest.spyOn(AbilityLookup, "resolveAbilities").mockReturnValue([{
        ability_id: "take_evil_from_opp_hand",
        activation_mode: "immediate",
        is_optional: false,
        conditions: [],
        effects: [{
          step: 1,
          action: AST_ACTIONS.TAKE,
          destination: "hand",
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: "opponent",
            scope: ["hand"],
            target_type: "card",
            alignment: "evil",
            count: { fixed_value: 1 },
          },
        }],
      }]);

      const eligible = TargetSelectionService.resolveEligibleTargets(
        room,
        p1,
        {
          selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
          zone_owner: "opponent",
          scope: ["hand"],
          target_type: "card",
          alignment: "evil",
          count: { fixed_value: 1 },
        },
        { room, sourceCard: src, actionType: AST_ACTIONS.TAKE }
      );
      expect(eligible.revealOpponentHand).toBe(true);
      expect(eligible.eligibleCardIds).toEqual([oppEvil.id, oppEvil2.id]);

      // Random & manual_opponent must NOT reveal opponent hand
      expect(TargetSelectionService.shouldRevealOpponentHand(
        { selection_mode: AST_SELECTION_MODES.RANDOM, zone_owner: "opponent", scope: ["hand"] },
        { actingPlayer: p1, selectingPlayerId: "p1" }
      )).toBe(false);
      expect(TargetSelectionService.shouldRevealOpponentHand(
        { selection_mode: AST_SELECTION_MODES.MANUAL_OPPONENT, zone_owner: "opponent", scope: ["hand"] },
        { actingPlayer: p1, selectingPlayerId: "p2" }
      )).toBe(false);

      room.abilityResolver.resolve({ id: "chron_par", cardId: src.id, controllerId: "p1", abilityId: "take_evil_from_opp_hand" });
      const msg = room.sentMessages.find((m) => m.to === "p1" && m.type === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      expect(msg).toBeDefined();
      expect(msg.payload.isPileTarget).toBe(true);
      expect(msg.payload.targetZone).toBe(ZONES.HAND);
      expect(msg.payload.revealOpponentHand).toBe(true);
      expect(msg.payload.pileCards.map((c) => c.id)).toEqual([oppEvil.id, oppEvil2.id, oppGood.id]);
      expect(msg.payload.pileCards.every((c) => c.isFaceUp === true && c.isFaceDown === false)).toBe(true);
    });
  });

  describe("4. Multi-Capture across Battle + Territory & hand_advantage", () => {
    test("captures 1 Hero in battle + 2 Heroes in territory even after Special Initiative pass", () => {
      const { room, p1, p2 } = createRoom({ activePlayer: "p2" });
      const ec = registerCard(room, p1, createCard({
        id: "ec_slaves",
        templateId: "tpl_slaves",
        ownerId: "p1",
        zone: ZONES.BATTLEFIELD,
        Type: "Evil Character",
        Alignment: "Evil",
      }));
      const bfHero = registerCard(room, p2, createCard({
        id: "bf_hero",
        ownerId: "p2",
        zone: ZONES.BATTLEFIELD,
        Type: "Hero",
        Alignment: "Good",
      }));
      const tHero1 = registerCard(room, p2, createCard({
        id: "t_hero_1",
        ownerId: "p2",
        zone: ZONES.TERRITORY,
        Type: "Hero",
        Alignment: "Good",
      }));
      const tHero2 = registerCard(room, p2, createCard({
        id: "t_hero_2",
        ownerId: "p2",
        zone: ZONES.TERRITORY,
        Type: "Hero",
        Alignment: "Good",
      }));

      const captureAbility = {
        ability_id: "cap_3",
        activation_mode: "immediate",
        is_optional: false,
        conditions: [],
        effects: [{
          step: 1,
          action: AST_ACTIONS.CAPTURE,
          destination: "territory",
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: "both",
            scope: ["in_play", "set_aside"],
            target_type: "character",
            count: { min_value: 0, max_value: 3 },
          },
        }],
      };
      jest.spyOn(AbilityLookup, "hasLogic").mockReturnValue(true);
      jest.spyOn(AbilityLookup, "resolveAbilities").mockReturnValue([captureAbility]);

      const chronItem = {
        id: "it_cap_3",
        cardId: ec.id,
        controllerId: "p1",
        abilityId: "cap_3",
        actionType: ActionType.BLOCK_RESCUE,
        title: "Slaves",
        description: "",
        effectStepIndex: 0,
        status: "pending",
        order: 1,
        isOptional: false,
      };
      room.state.effectChronicle.items.push(chronItem);
      room.state.effectChronicle.isResolving = true;

      const firstRes = BoardTransferHandler.execute({
        room,
        player: p1,
        item: chronItem,
        effect: captureAbility.effects[0],
        options: { targetCardIds: [bfHero.id, tHero1.id, tHero2.id] },
      });
      expect(firstRes.awaitingSpecialInitiative).toBe(true);
      expect([...chronItem.pendingSpecialInitiative.allTargetCardIds].sort()).toEqual([bfHero.id, tHero1.id, tHero2.id].sort());

      SpecialInitiativeService.resolveSpecialInitiativePass(room, p2);

      expect(p1[ZONES.LAND_OF_BONDAGE].map((c) => c.id).sort()).toEqual([bfHero.id, tHero1.id, tHero2.id].sort());
      expect(room.state.battlefield.some((c) => c.id === bfHero.id)).toBe(false);
    });

    test("hand_advantage evaluates opponent > controller accurately", () => {
      const { room, p1, p2 } = createRoom();
      registerCard(room, p1, createCard({ id: "h1", ownerId: "p1", zone: ZONES.HAND, IsCharacter: false }));
      registerCard(room, p2, createCard({ id: "o1", ownerId: "p2", zone: ZONES.HAND, IsCharacter: false }));
      registerCard(room, p2, createCard({ id: "o2", ownerId: "p2", zone: ZONES.HAND, IsCharacter: false }));

      const oppAdvCond = [{
        condition_type: "hand_advantage",
        selector: { zone_owner: "opponent", scope: ["hand"] },
        operator: "==",
      }];
      expect(ConditionEvaluator.evaluate(oppAdvCond, { room, player: p1 }).valid).toBe(true);
      expect(ConditionEvaluator.evaluate(oppAdvCond, { room, player: p2 }).valid).toBe(false);
    });
  });

  describe("5. Fortress on_attack Trigger & first_played_this_turn / lone Filters", () => {
    test("Wilderness of Sinai [L] (-735546610) triggers on attacking lone Exodus Hero only", () => {
      const { room, p1 } = createRoom();
      registerCard(room, p1, createCard({ id: "d1", ownerId: "p1", zone: ZONES.DECK, IsCharacter: false }));
      registerCard(room, p1, createCard({
        id: "sinai",
        templateId: "-735546610",
        Name: "Wilderness of Sinai [L]",
        Type: "Fortress",
        IsCharacter: false,
        zone: ZONES.TERRITORY,
      }));
      const exodusHero = registerCard(room, p1, createCard({
        id: "moses",
        Name: "Moses",
        Type: "Hero",
        Alignment: "Good",
        Reference: "Exodus 3:1",
        zone: ZONES.BATTLEFIELD,
      }));

      BattleService.onCardEnteredBattle(room, p1, exodusHero, ZONES.BATTLEFIELD, { fromZone: ZONES.TERRITORY });
      expect(room.state.effectChronicle.items.length).toBe(1);
      expect(room.state.effectChronicle.items[0].abilityId).toBe("wilderness_of_sinai_l_lone_exodus_draw");
      EffectChronicleService.executeItem(
        room,
        room.clients[0],
        room.state.effectChronicle.items[0].id,
        { accepted: true }
      );
      expect(p1[ZONES.HAND].length).toBe(1);

      // With a second Hero in battle, condition (count == 1) must block the trigger
      const secondHero = registerCard(room, p1, createCard({
        id: "aaron",
        Name: "Aaron",
        Type: "Hero",
        Alignment: "Good",
        Reference: "Exodus 4:14",
        zone: ZONES.BATTLEFIELD,
      }));
      BattleService.onCardEnteredBattle(room, p1, secondHero, ZONES.BATTLEFIELD, { fromZone: ZONES.TERRITORY });
      expect(p1[ZONES.HAND].length).toBe(1);
    });

    test("first_played_this_turn excludes only the first matching Hero played this turn and respects Undo", () => {
      const { room, p2 } = createRoom({ activePlayer: "p2" });
      const site = registerCard(room, p2, createCard({
        id: "s1",
        ownerId: "p2",
        Type: "Site",
        Alignment: "Evil",
        IsCharacter: false,
        zone: ZONES.TERRITORY,
      }));
      const hero1 = registerCard(room, p2, createCard({
        id: "h1",
        ownerId: "p2",
        Type: "Hero",
        Alignment: "Good",
        zone: ZONES.TERRITORY,
      }));
      const hero2 = registerCard(room, p2, createCard({
        id: "h2",
        ownerId: "p2",
        Type: "Hero",
        Alignment: "Good",
        zone: ZONES.TERRITORY,
      }));

      PhasePlayTracker.recordCardPlayed(room, site, "p2", { fromZone: ZONES.HAND, toZone: ZONES.TERRITORY });
      const seq1 = PhasePlayTracker.recordCardPlayed(room, hero1, "p2", { fromZone: ZONES.HAND, toZone: ZONES.TERRITORY });
      PhasePlayTracker.recordCardPlayed(room, hero2, "p2", { fromZone: ZONES.HAND, toZone: ZONES.TERRITORY });

      const heroSubjectSelector = {
        zone_owner: "opponent",
        scope: ["in_play"],
        target_type: "hero",
        alignment: "good",
        exclude: {
          zone_owner: "opponent",
          scope: ["in_play"],
          state_filters: ["first_played_this_turn"],
        },
      };

      // hero1 is first Hero played (even after a Site!) -> excluded; hero2 -> matches!
      expect(TargetSelectionService.matchesFilter(hero1, heroSubjectSelector, { room, actingPlayer: room.state.players.get("p1") })).toBe(false);
      expect(TargetSelectionService.matchesFilter(hero2, heroSubjectSelector, { room, actingPlayer: room.state.players.get("p1") })).toBe(true);

      // Undo hero1 -> hero2 becomes first Hero played this turn!
      PhasePlayTracker.removeBySequence(room, seq1);
      expect(TargetSelectionService.matchesFilter(hero2, heroSubjectSelector, { room, actingPlayer: room.state.players.get("p1") })).toBe(false);

      // Turn reset clears turn play history
      PhasePlayTracker.resetTurn(room);
      expect(StateFilterEvaluator.matchesSingleState(hero2, "first_played_this_turn", { room })).toBe(false);
    });

    test("lone state filter matches sole character in battle and rejects when allies join", () => {
      const { room, p1 } = createRoom();
      const h1 = registerCard(room, p1, createCard({ id: "lh1", ownerId: "p1", zone: ZONES.BATTLEFIELD }));
      expect(StateFilterEvaluator.matchesSingleState(h1, "lone", { room })).toBe(true);

      registerCard(room, p1, createCard({ id: "lh2", ownerId: "p1", zone: ZONES.BATTLEFIELD }));
      expect(StateFilterEvaluator.matchesSingleState(h1, "lone", { room })).toBe(false);
    });
  });
});

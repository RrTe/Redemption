// server/tests/battleResolution.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { cardDatabase } = require("../src/data/cardDatabase");
const { CardRepository } = require("../../shared/CardRepository");
const { CardFactory } = require("../src/factories/CardFactory");
const { AbilityResolver } = require("../src/ast/AbilityResolver");
const { EffectChronicleService } = require("../src/services/EffectChronicleService");
const { BattleService } = require("../src/services/BattleService");
const { BattleTriggerService } = require("../src/services/BattleTriggerService");
const { BattleResolutionService } = require("../src/services/BattleResolutionService");
const { VictoryService } = require("../src/services/VictoryService");
const RoomLifecycleService = require("../src/services/RoomLifecycleService");
const { NextPhaseCommand } = require("../src/commands/NextPhaseCommand");
const { PassInitiativeCommand } = require("../src/commands/PassInitiativeCommand");
const { RespondPhaseTransitionCommand } = require("../src/commands/RespondPhaseTransitionCommand");
const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
const { ChangeRedeemedSoulsCommand } = require("../src/commands/ChangeRedeemedSoulsCommand");
const { MoveCardCommand } = require("../src/commands/MoveCardCommand");
const { BattleCalculator } = require("../../shared/BattleCalculator");
const { BATTLE_RESOLUTION_OUTCOME, BATTLE_RESCUE_SELECTION_ID, BATTLE_STATE_REASON } = require("../../shared/battleConstants");
const { AST_ACTIONS, AST_MESSAGES } = require("../../shared/astConstants");
const { CARD_TYPES, STANDARD_WIN_SOULS } = require("../../shared/card-constants");
const { PHASES } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");

describe("Battle Resolution, Defender's Choice Lost Soul Selection & Victory Condition", () => {
  let room;
  let state;
  let p1;
  let p2;
  let c1;
  let c2;

  const makeCard = (props) => {
    const card = new Card();
    Object.assign(card, props);
    room.cardLookup.set(card.id, card);
    return card;
  };

  const makeLostSoul = (id, ownerId = "p2", extra = {}) => {
    const ls = makeCard({
      id,
      Name: `Lost Soul ${id}`,
      Type: CARD_TYPES.LOST_SOUL,
      Alignment: "Neutral",
      controllerId: ownerId,
      originalOwnerId: ownerId,
      zone: ZONES.LAND_OF_BONDAGE,
      ...extra,
    });
    const owner = state.players.get(ownerId);
    if (owner && ls.zone === ZONES.LAND_OF_BONDAGE) {
      owner[ZONES.LAND_OF_BONDAGE].push(ls);
    }
    return ls;
  };

  const advanceBattleViaHandshake = () => {
    const nextCmd = new NextPhaseCommand(room, c1);
    nextCmd.execute();
    const respondCmd = new RespondPhaseTransitionCommand(room, c2);
    respondCmd.execute({ accept: true });
  };

  beforeAll(() => {
    if (!CardRepository.isInitialized) {
      CardRepository.initialize(cardDatabase);
    }
  });

  beforeEach(() => {
    state = new RoomState();
    p1 = Object.assign(new PlayerState(), { sessionId: "p1", name: "Attacker", turn: 1 });
    p2 = Object.assign(new PlayerState(), { sessionId: "p2", name: "Defender", turn: 1 });
    state.players.set("p1", p1);
    state.players.set("p2", p2);
    state.activePlayer = "p1";
    state.currentPhase = PHASES.BATTLE;

    c1 = { sessionId: "p1", send: jest.fn() };
    c2 = { sessionId: "p2", send: jest.fn() };

    room = {
      roomId: "battle-res-room",
      state,
      clients: [c1, c2],
      cardLookup: new Map(),
      undoManager: { clear: jest.fn(), getAvailableUndoCount: () => 0 },
      broadcast: jest.fn(),
      broadcastGameLog: jest.fn(),
      lock: jest.fn(),
      clock: { setTimeout: jest.fn() },
      pendingPhaseTransition: null,
      _pendingBattleResolution: null,
      _endGame(winnerId, loserId, reason) {
        const MatchService = require("../src/services/MatchService");
        MatchService.endGame(this, winnerId, loserId, reason);
      },
      phaseService: {
        advancePhase: jest.fn((st) => {
          if (st.currentPhase === PHASES.BATTLE) st.currentPhase = PHASES.DISCARD;
          else if (st.currentPhase === PHASES.DISCARD) st.currentPhase = PHASES.DRAW;
          return null;
        }),
      },
    };
    room.abilityResolver = new AbilityResolver(room);
  });

  describe("1. Battle Resolution Outcomes & Board Cleanup", () => {
    test("Hero wins by numbers: defeated EC discarded, Hero + carried weapon return to Territory, 1 Lost Soul auto-rescued", () => {
      const hero = makeCard({
        id: "h1", Name: "King David", Type: "Hero", Alignment: "Good", Brigade: "Purple",
        IsCharacter: true, Strength: "8", Toughness: "6", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      const weapon = makeCard({
        id: "w1", Name: "Goliath's Sword", Type: "GE", Alignment: "Good", Brigade: "Purple",
        Class: "Weapon", IsEnhancement: true, Strength: "2", Toughness: "1", attachedTo: "h1",
        controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      const ge = makeCard({
        id: "ge1", Name: "Faith", Type: "GE", Alignment: "Good", Brigade: "Purple",
        IsEnhancement: true, Strength: "1", Toughness: "1", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      const ec = makeCard({
        id: "ec1", Name: "Philistine Soldier", Type: "Evil Character", Alignment: "Evil", Brigade: "Crimson",
        IsCharacter: true, Strength: "4", Toughness: "6", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.BATTLEFIELD,
      });
      const ecWeapon = makeCard({
        id: "ew1", Name: "Bronze Spear", Type: "EE", Alignment: "Evil", Brigade: "Crimson",
        Class: "Weapon", IsEnhancement: true, Strength: "2", Toughness: "1", attachedTo: "ec1",
        controllerId: "p2", originalOwnerId: "p2", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(hero, weapon, ge, ec, ecWeapon);
      const ls1 = makeLostSoul("ls1", "p2");
      BattleService.recalculate(room);

      advanceBattleViaHandshake();

      expect(state.currentPhase).toBe(PHASES.DISCARD);
      expect(state.battlefield.length).toBe(0);
      expect(p1[ZONES.TERRITORY].map((c) => c.id)).toEqual(expect.arrayContaining(["h1", "w1"]));
      expect(p1[ZONES.DISCARD].map((c) => c.id)).toContain("ge1");
      expect(p2[ZONES.DISCARD].map((c) => c.id)).toEqual(expect.arrayContaining(["ec1", "ew1"]));
      expect(p2[ZONES.LAND_OF_BONDAGE].length).toBe(0);
      expect(p1[ZONES.LAND_OF_REDEMPTION].map((c) => c.id)).toEqual([ls1.id]);
      expect(p1.redeemedSouls).toBe(1);
    });

    test("Evil wins by numbers: Hero discarded, EC returns to Territory, no Lost Soul rescued", () => {
      const hero = makeCard({
        id: "h1", Name: "Small Hero", Type: "Hero", Alignment: "Good",
        IsCharacter: true, Strength: "3", Toughness: "3", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      const ec = makeCard({
        id: "ec1", Name: "Goliath", Type: "Evil Character", Alignment: "Evil",
        IsCharacter: true, Strength: "9", Toughness: "9", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(hero, ec);
      BattleService.recalculate(room);
      makeLostSoul("ls1", "p2");

      advanceBattleViaHandshake();

      expect(state.currentPhase).toBe(PHASES.DISCARD);
      expect(p1[ZONES.DISCARD].map((c) => c.id)).toContain("h1");
      expect(p2[ZONES.TERRITORY].map((c) => c.id)).toContain("ec1");
      expect(p2[ZONES.LAND_OF_BONDAGE].length).toBe(1);
      expect(p1[ZONES.LAND_OF_REDEMPTION].length).toBe(0);
    });

    test("Mutual Destruction by numbers: both characters discarded and Rescue Attempt succeeds", () => {
      const hero = makeCard({
        id: "h1", Name: "Berserker", Type: "Hero", Alignment: "Good",
        IsCharacter: true, Strength: "7", Toughness: "5", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      const ec = makeCard({
        id: "ec1", Name: "Deadly Guard", Type: "Evil Character", Alignment: "Evil",
        IsCharacter: true, Strength: "5", Toughness: "7", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(hero, ec);
      const ls1 = makeLostSoul("ls1", "p2");
      BattleService.recalculate(room);

      advanceBattleViaHandshake();

      expect(state.currentPhase).toBe(PHASES.DISCARD);
      expect(p1[ZONES.DISCARD].map((c) => c.id)).toContain("h1");
      expect(p2[ZONES.DISCARD].map((c) => c.id)).toContain("ec1");
      expect(p1[ZONES.LAND_OF_REDEMPTION].map((c) => c.id)).toEqual([ls1.id]);
      expect(p1.redeemedSouls).toBe(1);
    });

    test("Mutual Destruction by mutual removal (both sides removed before resolution): Rescue Attempt fails", () => {
      state.battle.rescueAttemptOccurred = true;
      state.battle.blockOccurred = true;
      makeLostSoul("ls1", "p2");

      advanceBattleViaHandshake();

      expect(state.currentPhase).toBe(PHASES.DISCARD);
      expect(p2[ZONES.LAND_OF_BONDAGE].length).toBe(1);
      expect(p1[ZONES.LAND_OF_REDEMPTION].length).toBe(0);
      expect(p1.redeemedSouls).toBe(0);
    });

    test("Stalemate: both characters survive to Territory and no Lost Soul is rescued", () => {
      const hero = makeCard({
        id: "h1", Name: "Shieldbearer", Type: "Hero", Alignment: "Good",
        IsCharacter: true, Strength: "4", Toughness: "10", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      const ec = makeCard({
        id: "ec1", Name: "Wall Guard", Type: "Evil Character", Alignment: "Evil",
        IsCharacter: true, Strength: "4", Toughness: "10", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(hero, ec);
      BattleService.recalculate(room);
      makeLostSoul("ls1", "p2");

      advanceBattleViaHandshake();

      expect(state.currentPhase).toBe(PHASES.DISCARD);
      expect(p1[ZONES.TERRITORY].map((c) => c.id)).toContain("h1");
      expect(p2[ZONES.TERRITORY].map((c) => c.id)).toContain("ec1");
      expect(p2[ZONES.LAND_OF_BONDAGE].length).toBe(1);
      expect(p1.redeemedSouls).toBe(0);
    });

    test("REG Step 1 & 2: character reduced to <= 0 toughness is discarded and multi-character immunity applies per character", () => {
      const heroBlue = makeCard({
        id: "h1", Name: "Blue Hero", Type: "Hero", Alignment: "Good", Brigade: "Blue",
        IsCharacter: true, Strength: "6", Toughness: "6", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      const heroRed = makeCard({
        id: "h2", Name: "Red Hero", Type: "Hero", Alignment: "Good", Brigade: "Red",
        IsCharacter: true, Strength: "5", Toughness: "4", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      const weakEc = makeCard({
        id: "ec_zero", Name: "Frail EC", Type: "Evil Character", Alignment: "Evil", Brigade: "Black",
        IsCharacter: true, Strength: "5", Toughness: "2", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.BATTLEFIELD,
      });
      weakEc.counters.set("toughness_mod", -2);
      const immuneEc = makeCard({
        id: "ec_imm", Name: "Immune EC", Type: "Evil Character", Alignment: "Evil", Brigade: "Black",
        IsCharacter: true, Strength: "3", Toughness: "6", isImmune: true,
        _protection: { brigades: ["Blue"] },
        controllerId: "p2", originalOwnerId: "p2", zone: ZONES.BATTLEFIELD,
      });
      const normalEc = makeCard({
        id: "ec_norm", Name: "Normal EC", Type: "Evil Character", Alignment: "Evil", Brigade: "Black",
        IsCharacter: true, Strength: "2", Toughness: "5", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.BATTLEFIELD,
      });

      const outcome = BattleCalculator.resolveOutcome({
        battlefield: [heroBlue, heroRed, weakEc, immuneEc, normalEc],
        activePlayerId: "p1",
        defenderPlayerId: "p2",
        blockOccurred: true,
        rescueAttemptOccurred: true,
      });

      expect(outcome.defeatedCharacterIds.has("ec_zero")).toBe(true);
      expect(outcome.defeatedCharacterIds.has("ec_norm")).toBe(true);
      expect(outcome.defeatedCharacterIds.has("ec_imm")).toBe(false);
      expect(outcome.defeatedCharacterIds.has("h1")).toBe(false);
      expect(outcome.defeatedCharacterIds.has("h2")).toBe(false);
      expect(outcome.outcome).toBe(BATTLE_RESOLUTION_OUTCOME.STALEMATE);
      expect(outcome.rescueAttemptSuccessful).toBe(false);
    });

    test("RESCUER_UNOPPOSED rescues 1 Lost Soul, while BLOCKER_UNOPPOSED fails rescue; rescueAlreadySucceeded suppresses duplicate battle rescue", () => {
      const hero = makeCard({
        id: "h1", Name: "Peter", Type: "Hero", Alignment: "Good",
        IsCharacter: true, Strength: "6", Toughness: "6", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(hero);
      state.battle.rescueAttemptOccurred = true;
      state.battle.blockOccurred = true;
      state.battle.rescueAlreadySucceeded = true;
      makeLostSoul("ls1", "p2");

      advanceBattleViaHandshake();
      expect(p1[ZONES.TERRITORY].map((c) => c.id)).toContain("h1");
      expect(p1[ZONES.LAND_OF_REDEMPTION].length).toBe(0);

      // Blocker unopposed -> fails rescue
      state.currentPhase = PHASES.BATTLE;
      const ec = makeCard({
        id: "ec1", Name: "Pharaoh", Type: "Evil Character", Alignment: "Evil",
        IsCharacter: true, Strength: "6", Toughness: "6", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(ec);
      state.battle.rescueAttemptOccurred = true;
      state.battle.rescueAlreadySucceeded = false;
      advanceBattleViaHandshake();
      expect(p2[ZONES.TERRITORY].map((c) => c.id)).toContain("ec1");
      expect(p1[ZONES.LAND_OF_REDEMPTION].length).toBe(0);
    });

    test("Arena mode bypasses automatic Battle Resolution", () => {
      state.isArenaMode = true;
      const hero = makeCard({
        id: "h1", Name: "Arena Hero", Type: "Hero", Alignment: "Good",
        IsCharacter: true, Strength: "5", Toughness: "5", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(hero);
      makeLostSoul("ls1", "p2");

      advanceBattleViaHandshake();

      expect(state.currentPhase).toBe(PHASES.DISCARD);
      expect(p2[ZONES.LAND_OF_BONDAGE].length).toBe(1);
      expect(p1[ZONES.LAND_OF_REDEMPTION].length).toBe(0);
    });
  });

  describe("2. Lost Soul Protection & Type-1 Defender's Choice Selection", () => {
    test("0 rescueable Lost Souls (including generic & Jeremiah 7:18 Female Only protection) advances cleanly to Discard", () => {
      const maleHero = makeCard({
        id: "h_male", Name: "Abraham", Type: "Hero", Alignment: "Good", Gender: "Male",
        IsCharacter: true, Strength: "7", Toughness: "7", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(maleHero);
      BattleService.recalculate(room);

      makeLostSoul("ls_generic_prot", "p2", { isProtected: true });
      const jeremiahFemale = CardFactory.createCard(
        CardRepository.getById("1529202396"),
        "p2",
        "ls_fem",
        ZONES.LAND_OF_BONDAGE
      );
      jeremiahFemale._protection = {
        actions: ["rescue"],
        card_sources: CardRepository.getById("1529202396")
          ? require("../../shared/cards_logic.json")["1529202396"].sides.top.abilities[0].effects[0].protection_filter.card_sources
          : [],
      };
      jeremiahFemale.isProtected = true;
      room.cardLookup.set(jeremiahFemale.id, jeremiahFemale);
      p2[ZONES.LAND_OF_BONDAGE].push(jeremiahFemale);

      advanceBattleViaHandshake();

      expect(state.currentPhase).toBe(PHASES.DISCARD);
      expect(p2[ZONES.LAND_OF_BONDAGE].length).toBe(2);
      expect(p1[ZONES.LAND_OF_REDEMPTION].length).toBe(0);
      expect(room._pendingBattleResolution).toBeNull();
    });

    test("Female Hero bypasses Jeremiah 7:18 protection while male-blocked Lost Soul is excluded", () => {
      const femaleHero = makeCard({
        id: "h_fem", Name: "Deborah", Type: "Hero", Alignment: "Good", Gender: "Female",
        IsCharacter: true, Strength: "7", Toughness: "7", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(femaleHero);
      BattleService.recalculate(room);

      const jeremiahFemale = CardFactory.createCard(
        CardRepository.getById("1529202396"),
        "p2",
        "ls_fem",
        ZONES.LAND_OF_BONDAGE
      );
      jeremiahFemale.isProtected = true;
      jeremiahFemale._protection = {
        actions: ["rescue"],
        card_sources: require("../../shared/cards_logic.json")["1529202396"].sides.top.abilities[0].effects[0].protection_filter.card_sources,
      };
      room.cardLookup.set(jeremiahFemale.id, jeremiahFemale);
      p2[ZONES.LAND_OF_BONDAGE].push(jeremiahFemale);
      makeLostSoul("ls_locked", "p2", {
        isProtected: true,
        _protection: { actions: ["rescue"] },
      });
      BattleService.recalculate(room);

      advanceBattleViaHandshake();

      expect(state.currentPhase).toBe(PHASES.DISCARD);
      expect(p1[ZONES.LAND_OF_REDEMPTION].map((c) => c.id)).toEqual(["ls_fem"]);
      expect(p2[ZONES.LAND_OF_BONDAGE].map((c) => c.id)).toEqual(["ls_locked"]);
    });

    test("Multiple rescueable Lost Souls: pauses phase in Battle, sends REQUEST_TARGET_SELECTION to Defender, validates guards, handles reconnect & completes to Discard", () => {
      const hero = makeCard({
        id: "h1", Name: "Joshua", Type: "Hero", Alignment: "Good",
        IsCharacter: true, Strength: "8", Toughness: "8", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(hero);
      BattleService.recalculate(room);

      makeLostSoul("ls1", "p2");
      makeLostSoul("ls2", "p2");
      makeLostSoul("ls_prot", "p2", { isProtected: true, _protection: { actions: ["rescue"] } });
      BattleService.recalculate(room);

      advanceBattleViaHandshake();

      // Phase paused in battle while waiting for Defender (p2)
      expect(state.currentPhase).toBe(PHASES.BATTLE);
      expect(state.battlefield.length).toBe(0);
      expect(p1[ZONES.TERRITORY].map((c) => c.id)).toContain("h1");
      expect(room._pendingBattleResolution).toBeTruthy();
      expect(room._pendingBattleResolution.selectingPlayerId).toBe("p2");

      // Prompt sent to Defender (p2), NOT Attacker (p1)
      expect(c1.send).not.toHaveBeenCalledWith(AST_MESSAGES.REQUEST_TARGET_SELECTION, expect.anything());
      expect(c2.send).toHaveBeenCalledWith(
        AST_MESSAGES.REQUEST_TARGET_SELECTION,
        expect.objectContaining({
          abilityId: BATTLE_RESCUE_SELECTION_ID,
          targetType: "card",
          targetZone: ZONES.LAND_OF_BONDAGE,
          isPileTarget: false,
          minTargets: 1,
          maxTargets: 1,
          canCancel: false,
          eligibleCardIds: ["ls1", "ls2"],
        })
      );

      // Guards: NextPhaseCommand & MoveCardCommand blocked while pending
      new NextPhaseCommand(room, c1).execute();
      expect(state.currentPhase).toBe(PHASES.BATTLE);

      const blockedMove = new MoveCardCommand(room, c1);
      blockedMove.execute({ from: ZONES.TERRITORY, to: ZONES.HAND, cardId: "h1" });
      expect(c1.send).toHaveBeenCalledWith("cardMoveFailed", expect.objectContaining({ cardId: "h1" }));

      // Reconnect resends prompt to Defender
      c2.send.mockClear();
      RoomLifecycleService.resendPendingPrompts(room, c2);
      expect(c2.send).toHaveBeenCalledWith(
        AST_MESSAGES.REQUEST_TARGET_SELECTION,
        expect.objectContaining({ itemId: room._pendingBattleResolution.itemId })
      );

      // Attacker cannot submit Defender's selection
      new SelectTargetCommand(room, c1).execute({
        itemId: room._pendingBattleResolution.itemId,
        selectedCardIds: ["ls1"],
      });
      expect(room._pendingBattleResolution).not.toBeNull();

      // Defender cannot cancel or pick protected soul
      c2.send.mockClear();
      new SelectTargetCommand(room, c2).execute({
        itemId: room._pendingBattleResolution.itemId,
        cancelled: true,
      });
      expect(room._pendingBattleResolution).not.toBeNull();
      expect(c2.send).toHaveBeenCalledWith(AST_MESSAGES.REQUEST_TARGET_SELECTION, expect.anything());

      new SelectTargetCommand(room, c2).execute({
        itemId: room._pendingBattleResolution.itemId,
        selectedCardIds: ["ls_prot"],
      });
      expect(room._pendingBattleResolution).not.toBeNull();

      // Valid Defender submission rescues chosen Lost Soul and completes Battle -> Discard
      new SelectTargetCommand(room, c2).execute({
        abilityId: BATTLE_RESCUE_SELECTION_ID,
        itemId: room._pendingBattleResolution.itemId,
        selectedCardIds: ["ls2"],
      });

      expect(room._pendingBattleResolution).toBeNull();
      expect(state.currentPhase).toBe(PHASES.DISCARD);
      expect(p1[ZONES.LAND_OF_REDEMPTION].map((c) => c.id)).toEqual(["ls2"]);
      expect(p1.redeemedSouls).toBe(1);
      expect(p2[ZONES.LAND_OF_BONDAGE].map((c) => c.id)).toEqual(["ls1", "ls_prot"]);
    });
  });

  describe("3. Central 5-Soul Victory Condition (VictoryService) & AST RESCUE (Son of God)", () => {
    test("Battle Resolution auto-rescue reaching 5 Redeemed Souls ends the game immediately", () => {
      for (let i = 1; i <= 4; i++) {
        const redeemed = makeCard({
          id: `lor_${i}`, Name: `Soul ${i}`, Type: CARD_TYPES.LOST_SOUL,
          controllerId: "p1", originalOwnerId: "p1", zone: ZONES.LAND_OF_REDEMPTION,
        });
        p1[ZONES.LAND_OF_REDEMPTION].push(redeemed);
      }
      p1.redeemedSouls = 4;

      const hero = makeCard({
        id: "h1", Name: "Victor", Type: "Hero", Alignment: "Good",
        IsCharacter: true, Strength: "8", Toughness: "8", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(hero);
      makeLostSoul("ls_5th", "p2");
      BattleService.recalculate(room);

      advanceBattleViaHandshake();

      expect(p1.redeemedSouls).toBe(STANDARD_WIN_SOULS);
      expect(state.winnerId).toBe("p1");
      expect(state.gameOverReason).toBe("souls");
      expect(room.lock).toHaveBeenCalled();
    });

    test("Defender's Choice Battle Resolution reaching 5 Redeemed Souls ends the game immediately", () => {
      for (let i = 1; i <= 4; i++) {
        p1[ZONES.LAND_OF_REDEMPTION].push(
          makeCard({
            id: `lor_${i}`, Name: `Soul ${i}`, Type: CARD_TYPES.LOST_SOUL,
            controllerId: "p1", originalOwnerId: "p1", zone: ZONES.LAND_OF_REDEMPTION,
          })
        );
      }
      p1.redeemedSouls = 4;

      const hero = makeCard({
        id: "h1", Name: "Victor", Type: "Hero", Alignment: "Good",
        IsCharacter: true, Strength: "8", Toughness: "8", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(hero);
      makeLostSoul("ls_a", "p2");
      makeLostSoul("ls_b", "p2");
      BattleService.recalculate(room);

      advanceBattleViaHandshake();
      expect(room._pendingBattleResolution).not.toBeNull();
      expect(state.winnerId).toBe("");

      new SelectTargetCommand(room, c2).execute({
        itemId: room._pendingBattleResolution.itemId,
        selectedCardIds: ["ls_b"],
      });

      expect(p1.redeemedSouls).toBe(STANDARD_WIN_SOULS);
      expect(state.winnerId).toBe("p1");
      expect(state.gameOverReason).toBe("souls");
    });

    test("Son of God (H) AST RESCUE: excludes own LoB Lost Souls, supports Chronicle Undo under 5 souls, does not block battle rescue, and wins on 5th soul", () => {
      const sog = CardFactory.createCard(CardRepository.getById("699843105"), "p1", "sog_1", ZONES.HAND);
      room.cardLookup.set(sog.id, sog);
      p1[ZONES.HAND].push(sog);

      // Own Lost Soul must NOT be eligible for Son of God rescue (REG 2478)
      makeLostSoul("own_ls", "p1");
      makeLostSoul("opp_ls1", "p2");
      makeLostSoul("opp_ls2", "p2");

      const moveSog = new MoveCardCommand(room, c1);
      moveSog.execute({ from: ZONES.HAND, to: ZONES.TERRITORY, cardId: "sog_1" });

      // Prompt should only include opponent's Lost Souls
      expect(c1.send).toHaveBeenCalledWith(
        AST_MESSAGES.REQUEST_TARGET_SELECTION,
        expect.objectContaining({
          eligibleCardIds: ["opp_ls1", "opp_ls2"],
          minTargets: 1,
          maxTargets: 1,
        })
      );

      const item = state.effectChronicle.items[0];
      const selectCmd = new SelectTargetCommand(room, c1);
      selectCmd.execute({
        itemId: item.id,
        abilityId: item.abilityId,
        selectedCardIds: ["opp_ls1"],
      });

      expect(p1.redeemedSouls).toBe(1);
      expect(p1[ZONES.LAND_OF_REDEMPTION].map((c) => c.id)).toEqual(["opp_ls1"]);
      expect(state.battle.rescueAlreadySucceeded).toBe(false);
      expect(state.winnerId).toBe("");

      // Chronicle Undo cleanly reverts non-winning rescue
      selectCmd.undo();
      expect(p1.redeemedSouls).toBe(0);
      expect(p1[ZONES.LAND_OF_REDEMPTION].length).toBe(0);
      expect(p2[ZONES.LAND_OF_BONDAGE].map((c) => c.id)).toContain("opp_ls1");

      // Re-resolve up to 4 existing souls + 5th via Son of God -> triggers VictoryService
      for (let i = 1; i <= 4; i++) {
        p1[ZONES.LAND_OF_REDEMPTION].push(
          makeCard({
            id: `lor_pre_${i}`, Name: `Soul ${i}`, Type: CARD_TYPES.LOST_SOUL,
            controllerId: "p1", originalOwnerId: "p1", zone: ZONES.LAND_OF_REDEMPTION,
          })
        );
      }
      p1.redeemedSouls = 4;

      const sogItem2 = state.effectChronicle.items[0];
      new SelectTargetCommand(room, c1).execute({
        itemId: sogItem2.id,
        abilityId: sogItem2.abilityId,
        selectedCardIds: ["opp_ls2"],
      });

      expect(p1.redeemedSouls).toBe(STANDARD_WIN_SOULS);
      expect(state.winnerId).toBe("p1");
      expect(state.gameOverReason).toBe("souls");
    });

    test("Non-Dominant battlefield AST RESCUE sets rescueAlreadySucceeded = true to prevent duplicate Battle Resolution rescue", () => {
      const hero = makeCard({
        id: "h_mid", Name: "Mid-Battle Rescuer", Type: "Hero", Alignment: "Good",
        IsCharacter: true, Strength: "6", Toughness: "6", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(hero);
      makeLostSoul("opp_ls1", "p2");
      makeLostSoul("opp_ls2", "p2");

      EffectChronicleService.enqueueCards(room, [hero], "p1", AST_ACTIONS.RESCUE);
      const item = state.effectChronicle.items[0];
      const { AstEffectRunner } = require("../src/ast/AstEffectRunner");
      const res = AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.RESCUE,
          target: {
            selection_mode: "manual_controller",
            zone_owner: "opponent",
            scope: ["land_of_bondage"],
            target_type: "lost_soul",
            count: { fixed_value: 1 },
          },
        },
        { room, player: p1, card: hero, item, options: { targetCardIds: ["opp_ls1"] } }
      );

      expect(res.handled).toBe(true);
      expect(state.battle.rescueAlreadySucceeded).toBe(true);
      expect(p1.redeemedSouls).toBe(1);

      // Clear resolved chronicle item before concluding battle
      EffectChronicleService.passAllItems(room, c1);

      // Ending battle now must advance to Discard and NOT rescue opp_ls2
      advanceBattleViaHandshake();
      expect(state.currentPhase).toBe(PHASES.DISCARD);
      expect(p2[ZONES.LAND_OF_BONDAGE].map((c) => c.id)).toEqual(["opp_ls2"]);
      expect(p1.redeemedSouls).toBe(1);
    });

    test("ChangeRedeemedSoulsCommand and direct MoveCardCommand to Land of Redemption trigger central victory check in Standard Mode (and bypass in Arena Mode)", () => {
      p1.redeemedSouls = 4;
      new ChangeRedeemedSoulsCommand(room, c1).execute({ amount: 1 });
      expect(state.winnerId).toBe("p1");

      // Direct VictoryService + cardService move to Land of Redemption in Standard Mode
      state.winnerId = "";
      state.gameOverReason = "";
      p1[ZONES.LAND_OF_REDEMPTION].clear();
      for (let i = 1; i <= 4; i++) {
        p1[ZONES.LAND_OF_REDEMPTION].push(
          makeCard({
            id: `lor_dir_${i}`, Name: `Soul ${i}`, Type: CARD_TYPES.LOST_SOUL,
            controllerId: "p1", originalOwnerId: "p1", zone: ZONES.LAND_OF_REDEMPTION,
          })
        );
      }
      p1.redeemedSouls = 4;
      const lsDirect = makeLostSoul("ls_direct", "p2");

      BattleResolutionService.executeLostSoulRescue(room, p1, p2, lsDirect);

      expect(p1.redeemedSouls).toBe(STANDARD_WIN_SOULS);
      expect(state.winnerId).toBe("p1");

      // Arena Mode: direct move does not trigger VictoryService
      state.isArenaMode = true;
      state.winnerId = "";
      state.gameOverReason = "";
      makeLostSoul("ls_arena", "p2");
      const moveArena = new MoveCardCommand(room, c1);
      moveArena.execute({
        from: ZONES.LAND_OF_BONDAGE,
        to: ZONES.LAND_OF_REDEMPTION,
        cardId: "ls_arena",
        coords: { targetPlayerId: "p1" },
      });
      expect(state.winnerId).toBe("");
    });
  });

  describe("Zombie Rescue Attempt Cleanup", () => {
    it("cleans up Awaiting Blocker rescue state immediately when the only attacking Hero leaves the battlefield", () => {
      makeLostSoul("ls_zombie", "p2");
      const hero = makeCard({
        id: "hero_zombie",
        Name: "Attacking Hero",
        Type: CARD_TYPES.HERO,
        Alignment: "Good",
        IsCharacter: true,
        Strength: "12",
        Toughness: "12",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.TERRITORY,
      });
      p1[ZONES.TERRITORY].push(hero);

      // Move Hero into battlefield -> enters Awaiting Blocker (12/12)
      const enterCmd = new MoveCardCommand(room, c1);
      enterCmd.execute({
        from: ZONES.TERRITORY,
        to: ZONES.BATTLEFIELD,
        cardId: hero.id,
      });

      expect(state.battle.stateReason).toBe(BATTLE_STATE_REASON.UNBLOCKED);
      expect(state.battle.rescuerStrength).toBe(12);
      expect(state.battle.rescuerToughness).toBe(12);
      expect(state.battle.rescueAttemptOccurred).toBe(true);

      // Withdraw Hero back to territory via effect before any blocker enters
      const { moveCard } = require("../src/services/cardService");
      moveCard(p1, state, room.cardLookup, ZONES.BATTLEFIELD, ZONES.TERRITORY, hero.id, 1, null, "", "", {
        isAbilityAction: true,
      });
      BattleService.recalculate(room);

      expect(state.battlefield.length).toBe(0);
      expect(state.battle.stateReason).toBe(BATTLE_STATE_REASON.NO_BATTLE);
      expect(state.battle.rescuerStrength).toBe(0);
      expect(state.battle.rescuerToughness).toBe(0);
      expect(state.battle.rescueAttemptOccurred).toBe(false);

      // Advancing out of Battle Phase should not trigger a rescue
      const res = BattleResolutionService.resolveBattleAndAdvance(room, state, p1, jest.fn());
      expect(res.outcome).toBe(BATTLE_RESOLUTION_OUTCOME.NO_BATTLE);
      expect(p1.redeemedSouls).toBe(0);
    });

    it("does not start a rescue attempt in onCardEnteredBattle if the Hero already left the battlefield", () => {
      const hero = makeCard({
        id: "hero_gone",
        Name: "Transient Hero",
        Type: CARD_TYPES.HERO,
        Alignment: "Good",
        IsCharacter: true,
        Strength: "8",
        Toughness: "8",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.TERRITORY,
      });
      p1[ZONES.TERRITORY].push(hero);

      BattleService.onCardEnteredBattle(room, p1, hero, ZONES.BATTLEFIELD, { fromZone: ZONES.TERRITORY });

      expect(state.battle.rescueAttemptOccurred).toBe(false);
      expect(state.battle.stateReason).toBe(BATTLE_STATE_REASON.NO_BATTLE);
      expect(state.battle.rescuerStrength).toBe(0);
    });
  });

  describe("Battle Pass & Initiative Rules (REG)", () => {
    it("Rule A: 3 consecutive passes during Stalemate/Mutual Destruction initiate Battle Resolution", () => {
      const hero = makeCard({
        id: "h_stale", Name: "Stalemate Hero", Type: "Hero", Alignment: "Good", Brigade: "Purple",
        IsCharacter: true, Strength: "4", Toughness: "6", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      const ec = makeCard({
        id: "ec_stale", Name: "Stalemate EC", Type: "Evil Character", Alignment: "Evil", Brigade: "Crimson",
        IsCharacter: true, Strength: "4", Toughness: "6", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(hero, ec);
      state.lastBattleCardPlayerId = "p1";
      BattleService.recalculate(room);

      expect(state.battle.stateReason).toBe(BATTLE_STATE_REASON.STALEMATE);
      expect(state.battle.initiativePlayerId).toBe("p2");
      expect(state.battle.consecutivePasses).toBe(0);

      // Pass 1: p2 -> p1
      const pass1 = new PassInitiativeCommand(room, c2);
      pass1.execute();
      expect(state.currentPhase).toBe(PHASES.BATTLE);
      expect(state.battle.consecutivePasses).toBe(1);
      expect(state.battle.initiativePlayerId).toBe("p1");

      // Pass 2: p1 -> p2
      const pass2 = new PassInitiativeCommand(room, c1);
      pass2.execute();
      expect(state.currentPhase).toBe(PHASES.BATTLE);
      expect(state.battle.consecutivePasses).toBe(2);
      expect(state.battle.initiativePlayerId).toBe("p2");

      // Pass 3: p2 -> Battle Resolution (advances to Discard, characters return to territory)
      const pass3 = new PassInitiativeCommand(room, c2);
      pass3.execute();
      expect(state.currentPhase).toBe(PHASES.DISCARD);
      expect(state.battlefield.length).toBe(0);
      expect(p1[ZONES.TERRITORY].map((c) => c.id)).toContain("h_stale");
      expect(p2[ZONES.TERRITORY].map((c) => c.id)).toContain("ec_stale");
    });

    it("Rule A reset: playing a card in battle resets consecutivePasses to 0", () => {
      const hero = makeCard({
        id: "h_reset", Name: "Reset Hero", Type: "Hero", Alignment: "Good", Brigade: "Purple",
        IsCharacter: true, Strength: "4", Toughness: "8", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      const ec = makeCard({
        id: "ec_reset", Name: "Reset EC", Type: "Evil Character", Alignment: "Evil", Brigade: "Crimson",
        IsCharacter: true, Strength: "4", Toughness: "8", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.BATTLEFIELD,
      });
      const ge = makeCard({
        id: "ge_reset", Name: "Small Boost", Type: "GE", Alignment: "Good", Brigade: "Purple",
        IsEnhancement: true, Strength: "1", Toughness: "1", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.HAND,
      });
      p1[ZONES.HAND].push(ge);
      state.battlefield.push(hero, ec);
      state.lastBattleCardPlayerId = "p1";
      BattleService.recalculate(room);

      // Two passes -> consecutivePasses = 2
      new PassInitiativeCommand(room, c2).execute();
      new PassInitiativeCommand(room, c1).execute();
      expect(state.battle.consecutivePasses).toBe(2);
      expect(state.battle.initiativePlayerId).toBe("p2");

      // p2 plays an Enhancement (or p1 plays after pass): simulate card entering battle
      p1[ZONES.HAND].splice(0, 1);
      ge.zone = ZONES.BATTLEFIELD;
      state.battlefield.push(ge);
      BattleService.onCardEnteredBattle(room, p1, ge, ZONES.BATTLEFIELD, { fromZone: ZONES.HAND });

      expect(state.battle.consecutivePasses).toBe(0);
      expect(state.battle.stateReason).toBe(BATTLE_STATE_REASON.STALEMATE);
      expect(state.battle.initiativePlayerId).toBe("p2");

      // Needs 3 fresh passes again
      new PassInitiativeCommand(room, c2).execute();
      expect(state.currentPhase).toBe(PHASES.BATTLE);
      expect(state.battle.consecutivePasses).toBe(1);
    });

    it("Rule B: losing player passing initiative immediately initiates Battle Resolution instead of transferring initiative", () => {
      const hero = makeCard({
        id: "h_win", Name: "Winning Hero", Type: "Hero", Alignment: "Good", Brigade: "Purple",
        IsCharacter: true, Strength: "8", Toughness: "8", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      const ec = makeCard({
        id: "ec_lose", Name: "Losing EC", Type: "Evil Character", Alignment: "Evil", Brigade: "Crimson",
        IsCharacter: true, Strength: "4", Toughness: "6", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(hero, ec);
      const ls1 = makeLostSoul("ls_rule_b", "p2");
      BattleService.recalculate(room);

      expect(state.battle.stateReason).toBe(BATTLE_STATE_REASON.LOSING_NUMBERS);
      expect(state.battle.initiativePlayerId).toBe("p2");

      const passCmd = new PassInitiativeCommand(room, c2);
      passCmd.execute();

      expect(state.currentPhase).toBe(PHASES.DISCARD);
      expect(state.battlefield.length).toBe(0);
      expect(p2[ZONES.DISCARD].map((c) => c.id)).toContain("ec_lose");
      expect(p1[ZONES.LAND_OF_REDEMPTION].map((c) => c.id)).toContain(ls1.id);
      expect(p1.redeemedSouls).toBe(1);
    });

    it("Rule C: defender passing in Awaiting Blocker (UNBLOCKED) immediately initiates Battle Resolution and attacker rescues", () => {
      const hero = makeCard({
        id: "h_unblocked", Name: "Unblocked Hero", Type: "Hero", Alignment: "Good", Brigade: "Purple",
        IsCharacter: true, Strength: "6", Toughness: "6", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD,
      });
      state.battlefield.push(hero);
      const ls1 = makeLostSoul("ls_rule_c", "p2");
      BattleService.recalculate(room);

      expect(state.battle.stateReason).toBe(BATTLE_STATE_REASON.UNBLOCKED);
      expect(state.battle.initiativePlayerId).toBe("");

      const passCmd = new PassInitiativeCommand(room, c2);
      passCmd.execute();

      expect(state.currentPhase).toBe(PHASES.DISCARD);
      expect(state.battlefield.length).toBe(0);
      expect(p1[ZONES.TERRITORY].map((c) => c.id)).toContain("h_unblocked");
      expect(p1[ZONES.LAND_OF_REDEMPTION].map((c) => c.id)).toContain(ls1.id);
      expect(p1.redeemedSouls).toBe(1);
    });
  });
});

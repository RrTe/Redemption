// server/tests/combatBoardFlowHandlers.test.js
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");
const { AST_ACTIONS } = require("../../shared/astConstants");
const { BATTLE_RESOLUTION_OUTCOME, BATTLE_STATE_REASON } = require("../../shared/battleConstants");
const { BattleCalculator } = require("../../shared/BattleCalculator");
const { AstEffectRunner } = require("../src/ast/AstEffectRunner");
const { ReleaseHandler } = require("../src/ast/handlers/ReleaseHandler");
const { HealHandler } = require("../src/ast/handlers/HealHandler");
const { ParalyzeHandler } = require("../src/ast/handlers/ParalyzeHandler");
const { DiseaseHandler } = require("../src/ast/handlers/DiseaseHandler");
const { FirstStrikeHandler } = require("../src/ast/handlers/FirstStrikeHandler");
const { ResurrectHandler } = require("../src/ast/handlers/ResurrectHandler");
const { EndBattleHandler } = require("../src/ast/handlers/EndBattleHandler");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const { EffectMutationReapplier } = require("../src/ast/EffectMutationReapplier");
const MatchService = require("../src/services/MatchService");
const { BattleService } = require("../src/services/BattleService");
const { TriggeredEffectService } = require("../src/services/TriggeredEffectService");

function makeCard(overrides = {}) {
  const rawCounters = overrides.counters;
  const card = {
    ...overrides,
    id: overrides.id || "c1",
    templateId: overrides.templateId || "",
    controllerId: overrides.controllerId || "p1",
    originalOwnerId: overrides.originalOwnerId || overrides.controllerId || "p1",
    Name: overrides.Name || "Test Character",
    Type: overrides.Type || "Hero",
    Alignment: overrides.Alignment || "Good",
    Brigade: overrides.Brigade || "Blue",
    Strength: overrides.Strength ?? "5",
    Toughness: overrides.Toughness ?? "5",
    Class: overrides.Class || "",
    Identifier: overrides.Identifier || "",
    IsCharacter: overrides.IsCharacter !== undefined ? overrides.IsCharacter : true,
    IsEnhancement: Boolean(overrides.IsEnhancement),
    zone: overrides.zone || ZONES.TERRITORY,
    isProtected: Boolean(overrides.isProtected),
    isImmune: Boolean(overrides.isImmune),
    isCaptured: Boolean(overrides.isCaptured),
    isParalyzed: Boolean(overrides.isParalyzed),
    paralyzeRounds: overrides.paralyzeRounds || 0,
    isPoisoned: Boolean(overrides.isPoisoned),
    isDiseased: Boolean(overrides.isDiseased),
    isSetAside: Boolean(overrides.isSetAside),
    setAsideRounds: overrides.setAsideRounds || 0,
    attachedTo: overrides.attachedTo ?? null,
    hasFirstStrike: Boolean(overrides.hasFirstStrike),
    aboutToBeDiscarded: Boolean(overrides.aboutToBeDiscarded),
    counters: rawCounters instanceof Map
      ? new Map(rawCounters)
      : Array.isArray(rawCounters)
        ? new Map(rawCounters)
        : new Map(Object.entries(rawCounters || {})),
  };
  card.clone = () => makeCard({ ...card, counters: new Map(card.counters) });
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
    territory: [],
    set_aside: [],
    land_of_bondage: [],
    land_of_redemption: [],
    artifact: [],
  };
}

function makeRoom(phase = PHASES.BATTLE) {
  const p1 = makePlayer("p1", "Alice");
  const p2 = makePlayer("p2", "Bob");
  const state = {
    players: new Map([
      ["p1", p1],
      ["p2", p2],
    ]),
    battlefield: [],
    activePlayer: "p1",
    currentPhase: phase,
    round: 1,
    lastBattleCardPlayerId: "",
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
      stateReason: BATTLE_STATE_REASON.NO_BATTLE,
      battleType: "rescue_attempt",
      lastCardPlayedPlayerId: "",
    },
    effectChronicle: { items: [], history: [], isResolving: false, priorityPlayerId: "" },
  };
  const cardLookup = new Map();
  const logs = [];
  const room = {
    state,
    cardLookup,
    clients: [],
    broadcastGameLog: (msg) => logs.push(msg),
    broadcast: () => {},
  };
  return { room, p1, p2, logs };
}

function placeCard(room, owner, zone, card) {
  card.zone = zone;
  if (zone === ZONES.BATTLEFIELD) {
    room.state.battlefield.push(card);
  } else {
    owner[zone].push(card);
  }
  room.cardLookup.set(card.id, card);
  return card;
}

describe("Sprint D2 Combat & Board-Flow Handlers", () => {
  test("AstEffectRunner registers all Sprint D2 actions", () => {
    expect(AstEffectRunner.isActionSupported(AST_ACTIONS.RELEASE)).toBe(true);
    expect(AstEffectRunner.isActionSupported(AST_ACTIONS.HEAL)).toBe(true);
    expect(AstEffectRunner.isActionSupported(AST_ACTIONS.PARALYZE)).toBe(true);
    expect(AstEffectRunner.isActionSupported(AST_ACTIONS.DISEASE)).toBe(true);
    expect(AstEffectRunner.isActionSupported(AST_ACTIONS.FIRST_STRIKE)).toBe(true);
    expect(AstEffectRunner.isActionSupported(AST_ACTIONS.RESURRECT)).toBe(true);
    expect(AstEffectRunner.isActionSupported(AST_ACTIONS.END_THE_BATTLE)).toBe(true);
  });

  describe("ReleaseHandler (REG Release)", () => {
    test("releases captured hero to owner territory, clears guard attachment, emits on_release, and supports Undo", () => {
      const { room, p1, p2 } = makeRoom(PHASES.PREP);
      const hero = placeCard(
        room,
        p2,
        ZONES.LAND_OF_BONDAGE,
        makeCard({
          id: "cap_hero",
          Name: "Joseph",
          controllerId: "p2",
          originalOwnerId: "p1",
          isCaptured: true,
          attachedTo: "guard_1",
        })
      );
      const emitSpy = jest.spyOn(TriggeredEffectService, "emitEvent").mockImplementation(() => ({ queued: 0 }));

      const res = ReleaseHandler.execute({
        room,
        player: p1,
        effect: { action: AST_ACTIONS.RELEASE, destination: "territory" },
        options: { targetCardIds: [hero.id] },
      });

      const liveHero = room.cardLookup.get(hero.id);
      expect(res.success).toBe(true);
      expect(p1.territory.some((c) => c.id === hero.id)).toBe(true);
      expect(p2.land_of_bondage.some((c) => c.id === hero.id)).toBe(false);
      expect(liveHero.isCaptured).toBe(false);
      expect(liveHero.attachedTo).toBeNull();
      expect(liveHero.controllerId).toBe("p1");
      expect(emitSpy).toHaveBeenCalledWith(room, "on_release", expect.objectContaining({ subjectCard: liveHero }));
      emitSpy.mockRestore();

      // Undo restores hero to opponent's LoB with isCaptured & attachedTo restored
      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      const revertedHero = room.cardLookup.get(hero.id);
      expect(p2.land_of_bondage.some((c) => c.id === hero.id)).toBe(true);
      expect(revertedHero.isCaptured).toBe(true);
      expect(revertedHero.attachedTo).toBe("guard_1");
    });

    test("releases a Lost Soul held in a Site back to owner's general Land of Bondage", () => {
      const { room, p1 } = makeRoom(PHASES.PREP);
      const ls = placeCard(
        room,
        p1,
        ZONES.LAND_OF_BONDAGE,
        makeCard({
          id: "ls_held",
          Name: "Lost Soul",
          Type: "Lost Soul",
          IsCharacter: false,
          isLostSoul: true,
          attachedTo: "site_1",
        })
      );

      const res = ReleaseHandler.execute({
        room,
        player: p1,
        effect: { action: AST_ACTIONS.RELEASE },
        options: { targetCardIds: [ls.id] },
      });

      expect(res.success).toBe(true);
      expect(ls.zone).toBe(ZONES.LAND_OF_BONDAGE);
      expect(ls.attachedTo).toBeNull();

      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      expect(ls.attachedTo).toBe("site_1");
    });

    test("respects manual target selection and returns awaitingTargetSelection", () => {
      const { room, p1, p2 } = makeRoom(PHASES.PREP);
      const hero = placeCard(
        room,
        p2,
        ZONES.LAND_OF_BONDAGE,
        makeCard({
          id: "cap_manual",
          Name: "Daniel",
          controllerId: "p2",
          originalOwnerId: "p1",
          isCaptured: true,
        })
      );

      const res = ReleaseHandler.execute({
        room,
        player: p1,
        effect: {
          action: AST_ACTIONS.RELEASE,
          target: {
            selection_mode: "manual_controller",
            zone_owner: "both",
            scope: ["in_play"],
            state_filters: ["captured"],
            count: { fixed_value: 1 },
          },
        },
      });

      expect(res.awaitingTargetSelection).toBe(true);
      expect(res.eligible.eligibleCardIds).toContain(hero.id);
    });
  });

  describe("HealHandler (REG Heal)", () => {
    test("removes poison/disease/paralyze/set-aside counters, negative stat mods, rescues aboutToBeDiscarded, and supports Undo", () => {
      const { room, p1 } = makeRoom(PHASES.BATTLE);
      const hero = placeCard(
        room,
        p1,
        ZONES.BATTLEFIELD,
        makeCard({
          id: "sick_hero",
          Name: "Hezekiah",
          isPoisoned: true,
          isDiseased: true,
          isParalyzed: true,
          paralyzeRounds: 2,
          isSetAside: true,
          setAsideRounds: 1,
          aboutToBeDiscarded: true,
          counters: [
            ["poison", 2],
            ["disease", 3],
            ["paralyze", 2],
            ["setaside", 1],
            ["strength_mod", -3],
            ["toughness_mod", -2],
          ],
        })
      );

      const res = HealHandler.execute({
        room,
        player: p1,
        effect: { action: AST_ACTIONS.HEAL },
        options: { targetCardIds: [hero.id] },
      });

      const liveHero = room.cardLookup.get(hero.id);
      expect(res.success).toBe(true);
      expect(liveHero.zone).toBe(ZONES.TERRITORY);
      expect(liveHero.aboutToBeDiscarded).toBe(false);
      expect(liveHero.isPoisoned).toBe(false);
      expect(liveHero.isDiseased).toBe(false);
      expect(liveHero.isParalyzed).toBe(false);
      expect(liveHero.isSetAside).toBe(false);
      expect(liveHero.counters.size).toBe(0);

      // Undo restores counters, flags, negative mods, and battlefield location
      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      const revertedHero = room.cardLookup.get(hero.id);
      expect(revertedHero.zone).toBe(ZONES.BATTLEFIELD);
      expect(revertedHero.aboutToBeDiscarded).toBe(true);
      expect(revertedHero.isPoisoned).toBe(true);
      expect(revertedHero.isDiseased).toBe(true);
      expect(revertedHero.isParalyzed).toBe(true);
      expect(revertedHero.counters.get("poison")).toBe(2);
      expect(revertedHero.counters.get("disease")).toBe(3);
      expect(revertedHero.counters.get("paralyze")).toBe(2);
      expect(revertedHero.counters.get("strength_mod")).toBe(-3);
      expect(revertedHero.counters.get("toughness_mod")).toBe(-2);
    });
  });

  describe("ParalyzeHandler & DiseaseHandler (Upkeep + Protection + Undo/Reapply)", () => {
    test("ParalyzeHandler sets counter & flag, skips protected/immune, expires in Upkeep without discarding, and supports Undo/Reapply", () => {
      const { room, p1 } = makeRoom(PHASES.PREP);
      const hero = placeCard(room, p1, ZONES.TERRITORY, makeCard({ id: "ph1", Name: "Gideon" }));
      const immHero = placeCard(room, p1, ZONES.TERRITORY, makeCard({ id: "ph2", Name: "Moses", isImmune: true }));

      const res = ParalyzeHandler.execute({
        room,
        player: p1,
        effect: { action: AST_ACTIONS.PARALYZE, value: 2 },
        options: { targetCardIds: [hero.id, immHero.id] },
      });

      expect(res.success).toBe(true);
      expect(hero.isParalyzed).toBe(true);
      expect(hero.counters.get("paralyze")).toBe(2);
      expect(immHero.isParalyzed).toBe(false);

      // Undo & Reapply
      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      expect(hero.isParalyzed).toBe(false);
      expect(hero.counters.has("paralyze")).toBe(false);

      EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
      expect(hero.isParalyzed).toBe(true);
      expect(hero.counters.get("paralyze")).toBe(2);

      // Upkeep countdown 2 -> 1 -> 0 clears paralyze but keeps hero in territory
      MatchService.handleUpkeepPhase(room);
      expect(hero.counters.get("paralyze")).toBe(1);
      expect(hero.isParalyzed).toBe(true);

      MatchService.handleUpkeepPhase(room);
      expect(hero.counters.has("paralyze")).toBe(false);
      expect(hero.isParalyzed).toBe(false);
      expect(hero.zone).toBe(ZONES.TERRITORY);
    });

    test("DiseaseHandler sets disease counter, skips protected, discards at 0 in Upkeep, and supports Undo", () => {
      const { room, p1 } = makeRoom(PHASES.UPKEEP);
      const hero = placeCard(room, p1, ZONES.TERRITORY, makeCard({ id: "dh1", Name: "Job" }));
      const protHero = placeCard(room, p1, ZONES.TERRITORY, makeCard({ id: "dh2", Name: "Enoch", isProtected: true }));

      const res = DiseaseHandler.execute({
        room,
        player: p1,
        effect: { action: AST_ACTIONS.DISEASE, value: 2 },
        options: { targetCardIds: [hero.id, protHero.id] },
      });

      expect(res.success).toBe(true);
      expect(hero.isDiseased).toBe(true);
      expect(hero.counters.get("disease")).toBe(2);
      expect(protHero.isDiseased).toBe(false);

      // Undo removes disease counter and flag
      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      expect(hero.isDiseased).toBe(false);
      expect(hero.counters.has("disease")).toBe(false);

      // Reapply and run two upkeeps -> discards on 0
      EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
      MatchService.handleUpkeepPhase(room);
      expect(hero.counters.get("disease")).toBe(1);
      expect(hero.zone).toBe(ZONES.TERRITORY);

      MatchService.handleUpkeepPhase(room);
      expect(p1.discard.some((c) => c.id === hero.id)).toBe(true);
    });

    test("handleUpkeepPhase decrements paralyze, setaside, poison, and disease by exactly 1 per pass and leaves permanent paralyze intact", () => {
      const { room, p1 } = makeRoom(PHASES.UPKEEP);
      const card = placeCard(
        room,
        p1,
        ZONES.TERRITORY,
        makeCard({
          id: "upkeep_all",
          Name: "Elisha",
          isParalyzed: true,
          paralyzeRounds: 3,
          isSetAside: true,
          setAsideRounds: 3,
          isPoisoned: true,
          isDiseased: true,
          counters: [
            ["paralyze", 3],
            ["setaside", 3],
            ["poison", 3],
            ["disease", 3],
          ],
        })
      );
      const permCard = placeCard(
        room,
        p1,
        ZONES.TERRITORY,
        makeCard({
          id: "upkeep_perm",
          Name: "Pharaoh",
          isParalyzed: true,
          paralyzeRounds: 1,
          _paralyzePermanent: true,
          counters: [["paralyze", 1]],
        })
      );

      MatchService.handleUpkeepPhase(room);

      expect(card.counters.get("paralyze")).toBe(2);
      expect(card.paralyzeRounds).toBe(2);
      expect(card.counters.get("setaside")).toBe(2);
      expect(card.setAsideRounds).toBe(2);
      expect(card.counters.get("poison")).toBe(2);
      expect(card.counters.get("disease")).toBe(2);
      expect(card.zone).toBe(ZONES.TERRITORY);

      expect(permCard.counters.get("paralyze")).toBe(1);
      expect(permCard.isParalyzed).toBe(true);
    });
  });

  describe("FirstStrikeHandler & BattleCalculator (REG First Strike)", () => {
    test("single-sided First Strike wins mutual destruction in both initiative and resolution, with Undo/Reapply", () => {
      const { room, p1, p2 } = makeRoom(PHASES.BATTLE);
      const hero = placeCard(
        room,
        p1,
        ZONES.BATTLEFIELD,
        makeCard({ id: "fs_hero", Name: "Joshua", controllerId: "p1", Strength: "6", Toughness: "6" })
      );
      const ec = placeCard(
        room,
        p2,
        ZONES.BATTLEFIELD,
        makeCard({
          id: "fs_ec",
          Name: "Goliath",
          Type: "Evil Character",
          Alignment: "Evil",
          controllerId: "p2",
          Strength: "6",
          Toughness: "6",
        })
      );

      // Without First Strike -> Mutual Destruction
      let outcome = BattleCalculator.resolveOutcome({
        battlefield: room.state.battlefield,
        activePlayerId: "p1",
        defenderPlayerId: "p2",
        blockOccurred: true,
        rescueAttemptOccurred: true,
      });
      expect(outcome.outcome).toBe(BATTLE_RESOLUTION_OUTCOME.MUTUAL_DESTRUCTION);

      // Grant First Strike to hero
      const res = FirstStrikeHandler.execute({
        room,
        player: p1,
        effect: { action: AST_ACTIONS.FIRST_STRIKE, duration: "until_end_of_phase" },
        options: { targetCardIds: [hero.id] },
      });
      expect(res.success).toBe(true);
      expect(hero.hasFirstStrike).toBe(true);
      expect(room.state.battle.initiativePlayerId).toBe("p2");

      outcome = BattleCalculator.resolveOutcome({
        battlefield: room.state.battlefield,
        activePlayerId: "p1",
        defenderPlayerId: "p2",
        blockOccurred: true,
        rescueAttemptOccurred: true,
      });
      expect(outcome.outcome).toBe(BATTLE_RESOLUTION_OUTCOME.HERO_WINS);
      expect(outcome.survivingCharacterIds.has(hero.id)).toBe(true);
      expect(outcome.defeatedCharacterIds.has(ec.id)).toBe(true);

      // Both sides have First Strike -> cancels out to Mutual Destruction per REG
      ec.hasFirstStrike = true;
      outcome = BattleCalculator.resolveOutcome({
        battlefield: room.state.battlefield,
        activePlayerId: "p1",
        defenderPlayerId: "p2",
        blockOccurred: true,
        rescueAttemptOccurred: true,
      });
      expect(outcome.outcome).toBe(BATTLE_RESOLUTION_OUTCOME.MUTUAL_DESTRUCTION);

      // Undo removes First Strike from hero
      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      expect(hero.hasFirstStrike).toBe(false);
    });
  });

  describe("ResurrectHandler (REG Resurrect)", () => {
    test("resurrects character from discard to territory (or battle) and supports Undo", () => {
      const { room, p1 } = makeRoom(PHASES.BATTLE);
      const hero = placeCard(room, p1, ZONES.DISCARD, makeCard({ id: "res_h", Name: "Lazarus" }));

      const res = ResurrectHandler.execute({
        room,
        player: p1,
        effect: { action: AST_ACTIONS.RESURRECT, destination: "territory" },
        options: { targetCardIds: [hero.id] },
      });

      expect(res.success).toBe(true);
      expect(p1.territory.some((c) => c.id === hero.id)).toBe(true);
      expect(p1.discard.some((c) => c.id === hero.id)).toBe(false);

      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      expect(p1.discard.some((c) => c.id === hero.id)).toBe(true);
      expect(p1.territory.some((c) => c.id === hero.id)).toBe(false);

      // Resurrect directly into battle
      const battleRes = ResurrectHandler.execute({
        room,
        player: p1,
        effect: { action: AST_ACTIONS.RESURRECT, destination: "battle" },
        options: { targetCardIds: [hero.id] },
      });
      expect(battleRes.success).toBe(true);
      expect(room.state.battlefield.some((c) => c.id === hero.id)).toBe(true);

      EffectMutationReverser.revertSnapshot(room, battleRes.snapshot, p1, { isUndo: true });
      expect(p1.discard.some((c) => c.id === hero.id)).toBe(true);
    });
  });

  describe("EndBattleHandler (REG End the Battle)", () => {
    test("immediately resolves battlefield, clears pending Chronicle items, transitions to Discard, and Undo restores everything", () => {
      const { room, p1, p2 } = makeRoom(PHASES.BATTLE);
      const hero = placeCard(
        room,
        p1,
        ZONES.BATTLEFIELD,
        makeCard({ id: "eb_h", Name: "David", controllerId: "p1", Strength: "5", Toughness: "5" })
      );
      const ec = placeCard(
        room,
        p2,
        ZONES.BATTLEFIELD,
        makeCard({
          id: "eb_ec",
          Name: "Philistine",
          Type: "Evil Character",
          Alignment: "Evil",
          controllerId: "p2",
          Strength: "3",
          Toughness: "5",
        })
      );
      room.state.battle.rescueAttemptOccurred = true;
      room.state.battle.blockOccurred = true;
      room.state.effectChronicle.items.push({ id: "pending_1", cardId: "x", controllerId: "p2", status: "pending", order: 1 });

      const res = EndBattleHandler.execute({
        room,
        player: p1,
        item: { id: "eb_item", cardId: hero.id },
        effect: { action: AST_ACTIONS.END_THE_BATTLE },
      });

      expect(res.success).toBe(true);
      expect(room.state.currentPhase).toBe(PHASES.DISCARD);
      expect(room.state.battlefield.length).toBe(0);
      expect(p1.territory.some((c) => c.id === hero.id)).toBe(true);
      expect(p2.discard.some((c) => c.id === ec.id)).toBe(true);
      expect(room.state.effectChronicle.items.length).toBe(0);

      // Undo restores phase, cards on battlefield, battle flags, and pending Chronicle item
      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      expect(room.state.currentPhase).toBe(PHASES.BATTLE);
      expect(room.state.battlefield.some((c) => c.id === hero.id)).toBe(true);
      expect(room.state.battlefield.some((c) => c.id === ec.id)).toBe(true);
      expect(room.state.battle.rescueAttemptOccurred).toBe(true);
      expect(room.state.battle.blockOccurred).toBe(true);
      expect(room.state.effectChronicle.items.some((i) => i.id === "pending_1")).toBe(true);

      // BattleService.recalculate runs cleanly after Undo
      BattleService.recalculate(room);
      expect(room.state.battle.rescuerStrength).toBe(5);
      expect(room.state.battle.blockerStrength).toBe(3);
    });
  });
});

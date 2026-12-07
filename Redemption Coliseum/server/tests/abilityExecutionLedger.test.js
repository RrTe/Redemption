const { AST_ACTIONS } = require("../../shared/astConstants");
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");
const { AbilityActivationTracker } = require("../../shared/rules/AbilityActivationTracker");
const { AbilityExecutionLedger, EXECUTION_STATUS } = require("../src/services/AbilityExecutionLedger");
const { ChronicleRollbackService } = require("../src/services/ChronicleRollbackService");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const { moveCard } = require("../src/services/cardService");

function createMockRoom() {
  const makePlayer = (sessionId, name) => ({
    sessionId,
    name,
    [ZONES.HAND]: [],
    [ZONES.DECK]: [],
    [ZONES.TERRITORY]: [],
    [ZONES.DISCARD]: [],
    [ZONES.BANISH]: [],
    [ZONES.RESERVE]: [],
    [ZONES.LAND_OF_BONDAGE]: [],
    [ZONES.LAND_OF_REDEMPTION]: [],
    [ZONES.ARTIFACT]: [],
    [ZONES.SET_ASIDE]: [],
    redeemedSouls: 0,
  });

  const p1 = makePlayer("p1", "Player 1");
  const p2 = makePlayer("p2", "Player 2");
  const cardLookup = new Map();

  const room = {
    cardLookup,
    broadcast: jest.fn(),
    broadcastGameLog: jest.fn(),
    state: {
      currentPhase: PHASES.BATTLE,
      activePlayer: "p1",
      isArenaMode: true,
      players: new Map([
        ["p1", p1],
        ["p2", p2],
      ]),
      battlefield: [],
      battle: {
        isActive: true,
        rescueAttemptOccurred: true,
        blockOccurred: true,
        rescueAlreadySucceeded: false,
        initiativeOverridePlayerId: "",
        specialInitiativePlayerId: "",
      },
      effectChronicle: {
        items: [],
        history: [],
        priorityPlayerId: "",
        isResolving: false,
      },
    },
  };

  const addCard = (player, zone, overrides) => {
    const card = {
      id: overrides.id,
      Name: overrides.Name || overrides.id,
      Type: overrides.Type || "Hero",
      Alignment: overrides.Alignment || "Good",
      controllerId: player.sessionId,
      ownerId: player.sessionId,
      originalOwnerId: player.sessionId,
      zone,
      counters: new Map(),
      availableActions: [],
      ...overrides,
    };
    card.clone = function clone() {
      return { ...this, counters: new Map(this.counters), availableActions: [...this.availableActions], clone: this.clone };
    };
    if (zone === ZONES.BATTLEFIELD) {
      room.state.battlefield.push(card);
    } else if (player[zone]) {
      player[zone].push(card);
    }
    cardLookup.set(card.id, card);
    return card;
  };

  return { room, p1, p2, addCard };
}

describe("AbilityExecutionLedger & EffectMutationReverser — Slice 2", () => {
  test("records executions per phase epoch and isolates previous-phase entries", () => {
    const { room, p1, addCard } = createMockRoom();
    const hero = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "David" });

    const rec1 = AbilityExecutionLedger.recordExecution(room, {
      chronicleItemId: "item-1",
      cardId: hero.id,
      controllerId: p1.sessionId,
      snapshots: [{ action: AST_ACTIONS.DRAW, movedCards: [] }],
    });

    expect(rec1.execId).toBe("exec_1");
    expect(AbilityExecutionLedger.queryEntries(room)).toHaveLength(1);

    ChronicleRollbackService.purgePhaseRegistry(room);
    expect(AbilityExecutionLedger.queryEntries(room)).toHaveLength(0);
    expect(AbilityExecutionLedger.queryEntries(room, { includeAllPhases: true })).toHaveLength(1);
  });

  test("Interrupt reversal preserves activation count (refundActivation: false), while Negate refunds it", () => {
    const { room, p1, addCard } = createMockRoom();
    const hero = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Moses" });
    const ability = { ability_id: "ab-draw", effects: [{ action: AST_ACTIONS.DRAW, effect_type: "instant" }] };

    const actRec = AbilityActivationTracker.recordActivation(room, {
      playerId: p1.sessionId,
      card: hero,
      ability,
    });
    expect(AbilityActivationTracker.getInstantActivationCount(room, p1.sessionId, hero.id)).toBe(1);

    const execRec = AbilityExecutionLedger.recordExecution(room, {
      cardId: hero.id,
      controllerId: p1.sessionId,
      ability,
      snapshots: [{ action: AST_ACTIONS.DRAW, activationId: actRec.activationId, movedCards: [] }],
    });

    // Interrupt: refundActivation = false -> count stays 1 (REG Interrupt -> How to Play)
    AbilityExecutionLedger.revertRecordsSimultaneously(room, [execRec], p1, {
      targetStatus: EXECUTION_STATUS.SUSPENDED,
      refundActivation: false,
    });
    expect(execRec.status).toBe(EXECUTION_STATUS.SUSPENDED);
    expect(AbilityActivationTracker.getInstantActivationCount(room, p1.sessionId, hero.id)).toBe(1);

    // Reset step reverted flag to verify Negate refunds activation
    execRec.steps[0].reverted = false;
    AbilityExecutionLedger.revertRecordsSimultaneously(room, [execRec], p1, {
      targetStatus: EXECUTION_STATUS.NEGATED,
      refundActivation: true,
    });
    expect(execRec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(AbilityActivationTracker.getInstantActivationCount(room, p1.sessionId, hero.id)).toBe(0);
  });

  test("simultaneous multi-ability rollback unwinds chained moves newest-to-oldest and skips moved-away cards & diverted Lost Souls", () => {
    const { room, p1, p2, addCard } = createMockRoom();
    const hero = addCard(p1, ZONES.TERRITORY, { id: "h1", Name: "Joshua" });
    const movedAway = addCard(p1, ZONES.TERRITORY, { id: "h2", Name: "Caleb" });
    const ls = addCard(p1, ZONES.DECK, { id: "ls1", Name: "Lost Soul", Type: "Lost Soul", isLostSoul: true });

    // Ability 1: moves hero Territory -> Battle, movedAway Territory -> Discard, ls Deck -> LoB (diversion)
    moveCard(p1, room.state, room.cardLookup, ZONES.TERRITORY, ZONES.BATTLEFIELD, hero.id);
    moveCard(p1, room.state, room.cardLookup, ZONES.TERRITORY, ZONES.DISCARD, movedAway.id);
    moveCard(p1, room.state, room.cardLookup, ZONES.DECK, ZONES.LAND_OF_BONDAGE, ls.id);
    const rec1 = AbilityExecutionLedger.recordExecution(room, {
      cardId: "src-1",
      controllerId: p2.sessionId,
      snapshots: [
        {
          action: AST_ACTIONS.DISCARD,
          movedCards: [
            { cardId: hero.id, fromZone: ZONES.TERRITORY, toZone: ZONES.BATTLEFIELD, ownerId: p1.sessionId },
            { cardId: movedAway.id, fromZone: ZONES.TERRITORY, toZone: ZONES.DISCARD, ownerId: p1.sessionId },
            { cardId: ls.id, fromZone: ZONES.DECK, toZone: ZONES.LAND_OF_BONDAGE, ownerId: p1.sessionId, wasLostSoulDiversion: true },
          ],
        },
      ],
    });

    // Ability 2: moves hero Battle -> Discard (chained move)
    moveCard(p1, room.state, room.cardLookup, ZONES.BATTLEFIELD, ZONES.DISCARD, hero.id);
    const rec2 = AbilityExecutionLedger.recordExecution(room, {
      cardId: "src-2",
      controllerId: p2.sessionId,
      snapshots: [
        {
          action: AST_ACTIONS.DISCARD,
          movedCards: [
            { cardId: hero.id, fromZone: ZONES.BATTLEFIELD, toZone: ZONES.DISCARD, ownerId: p1.sessionId },
          ],
        },
      ],
    });

    // Unrelated Ability 3 moves `movedAway` from Discard -> Banish (so it is no longer in second location)
    moveCard(p1, room.state, room.cardLookup, ZONES.DISCARD, ZONES.BANISH, movedAway.id);

    // Simultaneously negate rec1 and rec2 (REG Negate -> Special Conditions, lines 2035-2042)
    AbilityExecutionLedger.revertRecordsSimultaneously(room, [rec1, rec2], p1, {
      targetStatus: EXECUTION_STATUS.NEGATED,
      requireCurrentZoneMatch: true,
      skipDivertedLostSouls: true,
    });

    // Chained hero returns all the way to Territory (prior to first negated ability)
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.TERRITORY);
    // Card that already left Discard stays in Banish
    expect(room.cardLookup.get(movedAway.id).zone).toBe(ZONES.BANISH);
    // Diverted Lost Soul stays in Land of Bondage
    expect(room.cardLookup.get(ls.id).zone).toBe(ZONES.LAND_OF_BONDAGE);
  });

  test("actionFilter selectively reverts only matching effect actions (including directional increase/decrease)", () => {
    const { room, p1, addCard } = createMockRoom();
    const hero = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Gideon" });
    hero.counters.set("strength_mod", 3);
    hero.counters.set("toughness_mod", 3);

    const drawSnap = { action: AST_ACTIONS.DRAW, movedCards: [] };
    const buffSnap = {
      action: AST_ACTIONS.MODIFY_STATS,
      modifications: [
        {
          cardId: hero.id,
          strengthDelta: 3,
          toughnessDelta: 3,
          prevStrengthMod: 0,
          hadStrengthMod: false,
          prevToughnessMod: 0,
          hadToughnessMod: false,
        },
      ],
    };

    expect(
      EffectMutationReverser.matchesActionFilter(buffSnap, { abilityTargetActions: ["increase"] })
    ).toBe(true);
    expect(
      EffectMutationReverser.matchesActionFilter(buffSnap, { abilityTargetActions: ["decrease"] })
    ).toBe(false);
    expect(
      EffectMutationReverser.matchesActionFilter(drawSnap, { excludeAbilityActions: [AST_ACTIONS.DRAW] })
    ).toBe(false);

    EffectMutationReverser.revertSnapshot(room, buffSnap, p1, {
      actionFilter: { abilityTargetActions: ["decrease"] },
    });
    expect(hero.counters.get("strength_mod")).toBe(3);

    EffectMutationReverser.revertSnapshot(room, buffSnap, p1, {
      actionFilter: { abilityTargetActions: ["increase"] },
    });
    expect(hero.counters.has("strength_mod")).toBe(false);
  });

  test("reversing a snapshot with negateRecord restores target ledger status & unrefunds activation (Negate-on-Negate foundation)", () => {
    const { room, p1, addCard } = createMockRoom();
    const hero = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Samuel" });
    const ab = { ability_id: "ab-1", effects: [{ action: AST_ACTIONS.DRAW, effect_type: "instant" }] };
    const act = AbilityActivationTracker.recordActivation(room, { playerId: p1.sessionId, card: hero, ability: ab });

    const targetRec = AbilityExecutionLedger.recordExecution(room, {
      cardId: hero.id,
      controllerId: p1.sessionId,
      ability: ab,
      snapshots: [{ action: AST_ACTIONS.DRAW, activationId: act.activationId, movedCards: [] }],
    });

    // Simulate N1 negating targetRec
    const negRes = AbilityExecutionLedger.revertRecordsSimultaneously(room, [targetRec], p1, {
      targetStatus: EXECUTION_STATUS.NEGATED,
      refundActivation: true,
    });
    expect(targetRec.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(AbilityActivationTracker.getInstantActivationCount(room, p1.sessionId, hero.id)).toBe(0);

    // Simulate N2 reversing N1's snapshot containing negateRecord
    const n1Snap = {
      action: AST_ACTIONS.NEGATE,
      negateRecord: {
        affectedExecs: negRes.affectedExecs,
        createdSuppressionId: "sup_1",
      },
    };
    const revRes = EffectMutationReverser.revertSnapshot(room, n1Snap, p1);
    expect(targetRec.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(targetRec.steps[0].reverted).toBe(false);
    expect(AbilityActivationTracker.getInstantActivationCount(room, p1.sessionId, hero.id)).toBe(1);
    expect(revRes.reactivateExecIds).toEqual([targetRec.execId]);
    expect(revRes.removedSuppressionIds).toEqual(["sup_1"]);
  });

  test("ChronicleRollbackService transaction Undo rolls back ledger ADD and SET_STATUS deltas atomically", () => {
    const { room, p1, addCard } = createMockRoom();
    const hero = addCard(p1, ZONES.BATTLEFIELD, { id: "h1", Name: "Elijah" });

    // Record initial execution outside tx
    const rec1 = AbilityExecutionLedger.recordExecution(room, {
      cardId: hero.id,
      controllerId: p1.sessionId,
      snapshots: [{ action: AST_ACTIONS.DRAW, movedCards: [] }],
    });

    const tx = ChronicleRollbackService.beginTransaction(room, { command: "TestTx" });
    AbilityExecutionLedger.setStatus(room, rec1.execId, EXECUTION_STATUS.NEGATED, { markReverted: true });
    const rec2 = AbilityExecutionLedger.recordExecution(room, {
      cardId: "neg-1",
      controllerId: "p2",
      snapshots: [{ action: AST_ACTIONS.NEGATE }],
    });
    ChronicleRollbackService.endTransaction(room, tx);

    expect(rec1.status).toBe(EXECUTION_STATUS.NEGATED);
    expect(rec1.steps[0].reverted).toBe(true);
    expect(AbilityExecutionLedger.getById(room, rec2.execId)).not.toBeNull();

    ChronicleRollbackService.rollbackTransaction(room, tx, p1, { reprompt: false });
    expect(rec1.status).toBe(EXECUTION_STATUS.COMPLETED);
    expect(rec1.steps[0].reverted).toBe(false);
    expect(AbilityExecutionLedger.getById(room, rec2.execId)).toBeNull();
  });
});

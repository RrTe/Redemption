// server/tests/handLimits.test.js
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");
const { MAX_HAND_SIZE, DEFAULT_END_TURN_HAND_SIZE } = require("../../shared/card-constants");
const { SERVER_MESSAGES } = require("../../shared/protocolConstants");
const { MovementRules } = require("../../shared/rules/MovementRules");
const { getEffectiveEndTurnHandLimit } = require("../../shared/rules/HandSizeEvaluator");
const { NextPhaseCommand } = require("../src/commands/NextPhaseCommand");
const { PhaseTransitionService } = require("../src/services/PhaseTransitionService");

function makeCards(count, prefix = "c") {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}_${i}`,
    Name: `Card ${i}`,
    zone: ZONES.HAND,
    controllerId: "p1",
    originalOwnerId: "p1",
    Type: "Hero",
  }));
}

function makeRoom(handCount = 8, territoryCards = []) {
  const p1 = {
    sessionId: "p1",
    name: "Alice",
    turn: 1,
    hand: makeCards(handCount, "h"),
    territory: territoryCards,
    land_of_bondage: [],
    discard: [],
    deck: [],
    reserve: [],
    banish: [],
    land_of_redemption: [],
  };
  const state = {
    players: new Map([["p1", p1]]),
    battlefield: [],
    activePlayer: "p1",
    currentPhase: PHASES.DISCARD,
    drawStep: "completed",
    effectChronicle: { items: [] },
    isArenaMode: false,
  };
  const toasts = [];
  const client = {
    sessionId: "p1",
    send: (type, payload) => toasts.push({ type, payload }),
  };
  const room = {
    roomId: "room_hand_test",
    state,
    clients: [client],
    handshakePreferences: new Map(),
  };
  return { room, client, p1, toasts };
}

describe("Hand limit rules & dynamic End-of-Turn Hand Size (REG p. 46)", () => {
  describe("MovementRules.handLimitRule (hard 16-card cap)", () => {
    test("allows moving cards into hand when below 16 (e.g. 10/16)", () => {
      const { room } = makeRoom(10);
      const res = MovementRules.handLimitRule({
        state: room.state,
        fromZone: ZONES.TERRITORY,
        toZone: ZONES.HAND,
        cardControllerId: "p1",
        targetPlayerId: "p1",
      });
      expect(res.valid).toBe(true);
    });

    test("blocks moving a new card into hand at 16/16", () => {
      const { room } = makeRoom(MAX_HAND_SIZE);
      const res = MovementRules.handLimitRule({
        state: room.state,
        fromZone: ZONES.RESERVE,
        toZone: ZONES.HAND,
        cardControllerId: "p1",
        targetPlayerId: "p1",
      });
      expect(res.valid).toBe(false);
      expect(res.error).toContain(`${MAX_HAND_SIZE}/${MAX_HAND_SIZE}`);
    });

    test("allows reordering/moving a card that is already in the same hand even at 16/16", () => {
      const { room } = makeRoom(MAX_HAND_SIZE);
      const res = MovementRules.handLimitRule({
        state: room.state,
        fromZone: ZONES.HAND,
        toZone: ZONES.HAND,
        cardControllerId: "p1",
        targetPlayerId: "p1",
      });
      expect(res.valid).toBe(true);
    });
  });

  describe("HandSizeEvaluator.getEffectiveEndTurnHandLimit", () => {
    test("returns base 8, adds Land of Moab (+1 -> 9), ignores negated/face-down, supports reduce/set & clamping", () => {
      const landOfMoab = {
        id: "moab_1",
        controllerId: "p1",
        isFaceDown: false,
        isNegated: false,
        abilities: [
          {
            activation_mode: "static",
            effects: [
              {
                action: "change hand size",
                strength_mod: 1,
                target: { zone_owner: "controller" },
              },
            ],
          },
        ],
      };

      const { room: rBase } = makeRoom(8, []);
      expect(getEffectiveEndTurnHandLimit(rBase.state, "p1")).toBe(DEFAULT_END_TURN_HAND_SIZE);

      const { room: rMoab } = makeRoom(9, [landOfMoab]);
      expect(getEffectiveEndTurnHandLimit(rMoab.state, "p1")).toBe(9);

      const { room: rNeg } = makeRoom(9, [{ ...landOfMoab, isNegated: true }]);
      expect(getEffectiveEndTurnHandLimit(rNeg.state, "p1")).toBe(8);

      const { room: rFaceDown } = makeRoom(9, [{ ...landOfMoab, isFaceDown: true }]);
      expect(getEffectiveEndTurnHandLimit(rFaceDown.state, "p1")).toBe(8);

      const reduceCard = {
        id: "red_1",
        controllerId: "p1",
        isFaceDown: false,
        isNegated: false,
        abilities: [
          {
            activation_mode: "static",
            effects: [{ action: "change hand size", strength_mod: -2, target: { zone_owner: "controller" } }],
          },
        ],
      };
      const { room: rRed } = makeRoom(8, [landOfMoab, reduceCard]);
      expect(getEffectiveEndTurnHandLimit(rRed.state, "p1")).toBe(7);

      const setCard = {
        id: "set_1",
        controllerId: "p1",
        isFaceDown: false,
        isNegated: false,
        abilities: [
          {
            activation_mode: "static",
            effects: [{ action: "change hand size", operation: "set", set_value: 5, target: { zone_owner: "controller" } }],
          },
        ],
      };
      const { room: rSet } = makeRoom(8, [landOfMoab, setCard]);
      expect(getEffectiveEndTurnHandLimit(rSet.state, "p1")).toBe(5);
    });
  });

  describe("NextPhaseCommand end-of-turn Discard Phase enforcement", () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    test("blocks ending Discard Phase when hand > 8 (no modifier) and allows at <= 9 with Land of Moab", () => {
      const advanceSpy = jest.spyOn(PhaseTransitionService, "executePhaseAdvance").mockImplementation(() => {});

      // 9 cards, no modifier -> blocked
      const { room: r1, client: c1, toasts: t1 } = makeRoom(9, []);
      new NextPhaseCommand(r1, c1).execute({});
      expect(advanceSpy).not.toHaveBeenCalled();
      expect(t1.some((t) => t.type === SERVER_MESSAGES.GAME_TOAST && t.payload.message.includes("9/8"))).toBe(true);

      // 9 cards, Land of Moab active -> allowed
      const moab = {
        id: "moab_active",
        templateId: "",
        controllerId: "p1",
        isFaceDown: false,
        isNegated: false,
        abilities: [
          {
            activation_mode: "static",
            effects: [{ action: "change hand size", strength_mod: 1, target: { zone_owner: "controller" } }],
          },
        ],
      };
      const { room: r2, client: c2 } = makeRoom(9, [moab]);
      new NextPhaseCommand(r2, c2).execute({});
      expect(advanceSpy).toHaveBeenCalledTimes(1);

      // 10 cards, Land of Moab active -> blocked
      advanceSpy.mockClear();
      const { room: r3, client: c3, toasts: t3 } = makeRoom(10, [moab]);
      new NextPhaseCommand(r3, c3).execute({});
      expect(advanceSpy).not.toHaveBeenCalled();
      expect(t3.some((t) => t.type === SERVER_MESSAGES.GAME_TOAST && t.payload.message.includes("10/9"))).toBe(true);
    });
  });
});

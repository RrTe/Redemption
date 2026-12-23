const {
  MovementRules,
  LostSoulMovementRule,
  ForeignPileRule,
  ReserveFirstRoundRule,
  HandLimitRule,
} = require("../../../shared/rules/MovementRules.js");
const { ZONES } = require("../../../shared/zones.js");
const { PHASES } = require("../../../shared/phases.js");
const { CARD_TYPES, MAX_HAND_SIZE } = require("../../../shared/card-constants.js");

describe("MovementRules (Isolated Pure Function Unit Tests)", () => {
  const p1 = "p1";
  const p2 = "p2";

  describe("LostSoulMovementRule", () => {
    const lostSoul = { Name: "Lost Soul", Type: CARD_TYPES.LOST_SOUL, originalOwnerId: p1, controllerId: p1 };
    const hero = { Name: "Hero", Type: CARD_TYPES.HERO, originalOwnerId: p1 };

    test("passes non-Lost Soul cards automatically", () => {
      expect(LostSoulMovementRule({ card: hero, toZone: ZONES.HAND })).toEqual({ valid: true });
    });

    test("allows moving Lost Soul to Land of Bondage", () => {
      expect(LostSoulMovementRule({ card: lostSoul, toZone: ZONES.LAND_OF_BONDAGE, targetPlayerId: p1 })).toEqual({ valid: true });
      expect(LostSoulMovementRule({ card: lostSoul, toZone: ZONES.LAND_OF_BONDAGE, targetPlayerId: p2 })).toEqual({ valid: true });
    });

    test("allows moving Lost Soul to own Deck or Discard", () => {
      expect(LostSoulMovementRule({ card: lostSoul, toZone: ZONES.DECK, targetPlayerId: p1 })).toEqual({ valid: true });
      expect(LostSoulMovementRule({ card: lostSoul, toZone: ZONES.DISCARD, targetPlayerId: p1 })).toEqual({ valid: true });
      expect(LostSoulMovementRule({ card: lostSoul, toZone: ZONES.DECK, targetPlayerId: p2 })).toEqual({ valid: false, error: "Invalid move for Lost Soul!" });
    });

    test("allows rescue move to opponent Redemption only from Land of Bondage", () => {
      const validRescue = {
        card: lostSoul,
        toZone: ZONES.LAND_OF_REDEMPTION,
        fromZone: ZONES.LAND_OF_BONDAGE,
        targetPlayerId: p2,
        cardControllerId: p1,
      };
      expect(LostSoulMovementRule(validRescue)).toEqual({ valid: true });

      // Own Lost Soul previously placed in opponent's Land of Bondage (e.g. Hopper)
      // can be rescued back into original owner's Land of Redemption.
      const hopperRescue = {
        card: { ...lostSoul, originalOwnerId: p1, controllerId: p2 },
        toZone: ZONES.LAND_OF_REDEMPTION,
        fromZone: ZONES.LAND_OF_BONDAGE,
        targetPlayerId: p1,
        cardControllerId: p2,
      };
      expect(LostSoulMovementRule(hopperRescue)).toEqual({ valid: true });

      const selfRedeemFromOwnLoB = {
        card: lostSoul,
        toZone: ZONES.LAND_OF_REDEMPTION,
        fromZone: ZONES.LAND_OF_BONDAGE,
        targetPlayerId: p1,
        cardControllerId: p1,
      };
      expect(LostSoulMovementRule(selfRedeemFromOwnLoB)).toEqual({ valid: false, error: "Invalid move for Lost Soul!" });

      const invalidRescue = { ...validRescue, fromZone: ZONES.HAND };
      expect(LostSoulMovementRule(invalidRescue)).toEqual({ valid: false, error: "Invalid move for Lost Soul!" });
    });

    test("rejects invalid Lost Soul moves like Hand or Territory", () => {
      expect(LostSoulMovementRule({ card: lostSoul, toZone: ZONES.HAND, targetPlayerId: p1 })).toEqual({ valid: false, error: "Invalid move for Lost Soul!" });
      expect(LostSoulMovementRule({ card: lostSoul, toZone: ZONES.TERRITORY, targetPlayerId: p1 })).toEqual({ valid: false, error: "Invalid move for Lost Soul!" });
    });
  });

  describe("ForeignPileRule", () => {
    const cardP1 = { Name: "Card", originalOwnerId: p1 };

    test("allows placement in own piles", () => {
      expect(ForeignPileRule({ card: cardP1, toZone: ZONES.DECK, targetPlayerId: p1 })).toEqual({ valid: true });
      expect(ForeignPileRule({ card: cardP1, toZone: ZONES.DISCARD, targetPlayerId: p1 })).toEqual({ valid: true });
      expect(ForeignPileRule({ card: cardP1, toZone: ZONES.RESERVE, targetPlayerId: p1 })).toEqual({ valid: true });
      expect(ForeignPileRule({ card: cardP1, toZone: ZONES.BANISH, targetPlayerId: p1 })).toEqual({ valid: true });
    });

    test("rejects placement in opponent piles", () => {
      expect(ForeignPileRule({ card: cardP1, toZone: ZONES.DECK, targetPlayerId: p2 }))
        .toEqual({ valid: false, error: "Cannot move cards to opponent's pile!" });
      expect(ForeignPileRule({ card: cardP1, toZone: ZONES.DISCARD, targetPlayerId: p2 }))
        .toEqual({ valid: false, error: "Cannot move cards to opponent's pile!" });
    });

    test("allows non-pile zones regardless of target player", () => {
      expect(ForeignPileRule({ card: cardP1, toZone: ZONES.TERRITORY, targetPlayerId: p2 })).toEqual({ valid: true });
      expect(ForeignPileRule({ card: cardP1, toZone: ZONES.HAND, targetPlayerId: p2 })).toEqual({ valid: true });
    });
  });

  describe("ReserveFirstRoundRule", () => {
    test("blocks taking cards from Reserve in round 1", () => {
      const stateRound1 = { round: 1 };
      expect(ReserveFirstRoundRule({ fromZone: ZONES.RESERVE, toZone: ZONES.HAND, state: stateRound1 }))
        .toEqual({ valid: false, error: "Cannot take cards from Reserve in Round 1!" });
    });

    test("allows reordering within Reserve in round 1", () => {
      const stateRound1 = { round: 1 };
      expect(ReserveFirstRoundRule({ fromZone: ZONES.RESERVE, toZone: ZONES.RESERVE, state: stateRound1 }))
        .toEqual({ valid: true });
    });

    test("allows taking cards from Reserve in round 2+", () => {
      const stateRound2 = { round: 2 };
      expect(ReserveFirstRoundRule({ fromZone: ZONES.RESERVE, toZone: ZONES.HAND, state: stateRound2 }))
        .toEqual({ valid: true });
    });
  });

  describe("HandLimitRule", () => {
    test("allows move to Hand when limit is not reached", () => {
      const players = new Map();
      players.set(p1, { [ZONES.HAND]: new Array(MAX_HAND_SIZE - 1) });
      const state = { players };

      expect(HandLimitRule({ toZone: ZONES.HAND, targetPlayerId: p1, state })).toEqual({ valid: true });
    });

    test("blocks move to Hand when limit is reached", () => {
      const players = new Map();
      players.set(p1, { [ZONES.HAND]: new Array(MAX_HAND_SIZE) });
      const state = { players };

      expect(HandLimitRule({ toZone: ZONES.HAND, targetPlayerId: p1, state }))
        .toEqual({ valid: false, error: `Hand limit reached (${MAX_HAND_SIZE}/${MAX_HAND_SIZE})!` });
    });
  });

  describe("Standard-Mode manual board, backward-move, phase, and TC enhancement rules", () => {
    const heroBlue = { id: "h_blue", Name: "Blue Hero", Type: CARD_TYPES.HERO, Alignment: "Good", Brigade: "Blue", IsCharacter: true, originalOwnerId: p1, controllerId: p1 };
    const tcEnhBlue = { id: "tc_blue", Name: "Blue TC Enh", Type: CARD_TYPES.GE, Alignment: "Good", Brigade: "Blue", Class: "Territory", IsEnhancement: true, originalOwnerId: p1, controllerId: p1 };
    const site = { id: "site_1", Name: "Egypt", Type: CARD_TYPES.SITE, Alignment: "Evil", originalOwnerId: p1, controllerId: p1 };
    const lostSoul = { id: "ls_1", Name: "Lost Soul", Type: CARD_TYPES.LOST_SOUL, originalOwnerId: p1, controllerId: p1 };

    function makeStdState(phase = PHASES.PREP, territoryP1 = [], extra = {}) {
      const players = new Map([
        [p1, { sessionId: p1, [ZONES.HAND]: [], [ZONES.TERRITORY]: territoryP1, [ZONES.LAND_OF_BONDAGE]: [] }],
        [p2, { sessionId: p2, [ZONES.HAND]: [], [ZONES.TERRITORY]: [], [ZONES.LAND_OF_BONDAGE]: [] }],
      ]);
      return { isArenaMode: false, activePlayer: p1, currentPhase: phase, round: 2, players, ...extra };
    }

    test("blocks manual moves to opponent LoB/Territory, non-Soul into own LoB, and Sites into LoB (Territory only)", () => {
      const state = makeStdState();
      expect(MovementRules.validate({ card: lostSoul, fromZone: ZONES.HAND, toZone: ZONES.LAND_OF_BONDAGE, targetPlayerId: p2, state, options: { actingPlayerId: p1 } }).valid).toBe(false);
      expect(MovementRules.validate({ card: heroBlue, fromZone: ZONES.HAND, toZone: ZONES.TERRITORY, targetPlayerId: p2, state, options: { actingPlayerId: p1 } }).valid).toBe(false);
      expect(MovementRules.validate({ card: heroBlue, fromZone: ZONES.HAND, toZone: ZONES.LAND_OF_BONDAGE, targetPlayerId: p1, state, options: { actingPlayerId: p1 } }).valid).toBe(false);
      expect(MovementRules.validate({ card: site, fromZone: ZONES.HAND, toZone: ZONES.LAND_OF_BONDAGE, targetPlayerId: p1, state, options: { actingPlayerId: p1 } }).valid).toBe(false);
      expect(MovementRules.validate({ card: site, fromZone: ZONES.HAND, toZone: ZONES.TERRITORY, targetPlayerId: p1, state, options: { actingPlayerId: p1 } }).valid).toBe(true);
      // Effect-driven moves bypass manual ownership guard
      expect(MovementRules.validate({ card: lostSoul, fromZone: ZONES.LAND_OF_BONDAGE, toZone: ZONES.LAND_OF_BONDAGE, targetPlayerId: p2, state, options: { actingPlayerId: p1, isAbilityAction: true } }).valid).toBe(true);
    });

    test("blocks manual backward moves to hand or deck in Standard Mode, allows in Arena and Undo", () => {
      const state = makeStdState();
      expect(MovementRules.validate({ card: heroBlue, fromZone: ZONES.TERRITORY, toZone: ZONES.HAND, targetPlayerId: p1, state, options: { actingPlayerId: p1 } }).valid).toBe(false);
      expect(MovementRules.validate({ card: heroBlue, fromZone: ZONES.DISCARD, toZone: ZONES.DECK, targetPlayerId: p1, state, options: { actingPlayerId: p1 } }).valid).toBe(false);
      expect(MovementRules.validate({ card: heroBlue, fromZone: ZONES.TERRITORY, toZone: ZONES.HAND, targetPlayerId: p1, state: { ...state, isArenaMode: true }, options: { actingPlayerId: p1 } }).valid).toBe(true);
      expect(MovementRules.validate({ card: heroBlue, fromZone: ZONES.TERRITORY, toZone: ZONES.HAND, targetPlayerId: p1, state, options: { actingPlayerId: p1, isAbilityAction: true } }).valid).toBe(true);
    });

    test("enforces Prep/Discard phase and matching character + 1/turn for TC Enhancements", () => {
      // Wrong phase
      const battleState = makeStdState(PHASES.BATTLE, [heroBlue]);
      expect(MovementRules.validate({ card: heroBlue, fromZone: ZONES.HAND, toZone: ZONES.TERRITORY, targetPlayerId: p1, state: battleState, options: { actingPlayerId: p1 } }).valid).toBe(false);
      // Discard phase allowed
      const discardState = makeStdState(PHASES.DISCARD, [heroBlue]);
      expect(MovementRules.validate({ card: heroBlue, fromZone: ZONES.HAND, toZone: ZONES.TERRITORY, targetPlayerId: p1, state: discardState, options: { actingPlayerId: p1 } }).valid).toBe(true);
      // TC Enhancement without matching char rejected
      const noCharState = makeStdState(PHASES.PREP, []);
      expect(MovementRules.validate({ card: tcEnhBlue, fromZone: ZONES.HAND, toZone: ZONES.TERRITORY, targetPlayerId: p1, state: noCharState, options: { actingPlayerId: p1 } }).valid).toBe(false);
      // TC Enhancement with matching char allowed once per turn
      const matchState = makeStdState(PHASES.PREP, [heroBlue]);
      expect(MovementRules.validate({ card: tcEnhBlue, fromZone: ZONES.HAND, toZone: ZONES.TERRITORY, targetPlayerId: p1, state: matchState, options: { actingPlayerId: p1 } }).valid).toBe(true);
      const usedState = makeStdState(PHASES.PREP, [heroBlue], { _turnPlayedTerritoryEnhancements: { [p1]: 1 } });
      expect(MovementRules.validate({ card: tcEnhBlue, fromZone: ZONES.HAND, toZone: ZONES.TERRITORY, targetPlayerId: p1, state: usedState, options: { actingPlayerId: p1 } }).valid).toBe(false);
    });
  });
});

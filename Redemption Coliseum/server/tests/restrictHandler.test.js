// server/tests/restrictHandler.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { AstEffectRunner } = require("../src/ast/AstEffectRunner");
const { PlayLegalityHelper } = require("../src/ast/PlayLegalityHelper");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const { RestrictService } = require("../src/services/RestrictService");
const { BattleService } = require("../src/services/BattleService");
const { moveCard } = require("../src/services/cardService");
const { AST_ACTIONS, AST_EFFECT_TYPES, AST_SELECTION_MODES } = require("../../shared/astConstants");
const { PHASES } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");

describe("AST RestrictHandler & RestrictService (REG v11.1.0)", () => {
  let room;
  let state;
  let p1;
  let p2;

  const createCard = (props) => {
    const card = new Card();
    Object.assign(card, {
      id: props.id || `card_${Math.random().toString(36).slice(2, 8)}`,
      Name: props.Name || "Test Card",
      Type: props.Type || "Hero",
      Alignment: props.Alignment || "Good",
      Brigade: props.Brigade || "Blue",
      Strength: props.Strength ?? "5",
      Toughness: props.Toughness ?? "5",
      zone: props.zone || ZONES.TERRITORY,
      ownerId: props.ownerId || "p1",
      originalOwnerId: props.originalOwnerId || props.ownerId || "p1",
      controllerId: props.controllerId || props.ownerId || "p1",
      ...props,
    });
    room.cardLookup.set(card.id, card);
    return card;
  };

  beforeEach(() => {
    state = new RoomState();
    p1 = Object.assign(new PlayerState(), { sessionId: "p1", name: "Player 1" });
    p2 = Object.assign(new PlayerState(), { sessionId: "p2", name: "Player 2" });
    state.players.set("p1", p1);
    state.players.set("p2", p2);
    state.activePlayer = "p1";
    state.currentPhase = PHASES.BATTLE;
    state.round = 1;

    room = {
      state,
      clients: [
        { sessionId: "p1", send: jest.fn() },
        { sessionId: "p2", send: jest.fn() },
      ],
      cardLookup: new Map(),
      broadcast: jest.fn(),
      broadcastGameLog: jest.fn(),
      chatHistory: [],
    };
  });

  describe("1. Player & Zone Restrictions (Draw / Search + Duration Cleanup)", () => {
    test("Restricts opponent from drawing this turn and expires on turn end", () => {
      const src = createCard({ id: "src_1", Name: "Prison Guard", zone: ZONES.TERRITORY, ownerId: "p1" });
      p1.territory.push(src);

      const d1 = createCard({ id: "d1", Name: "Card 1", zone: ZONES.DECK, ownerId: "p1" });
      const d2 = createCard({ id: "d2", Name: "Card 2", zone: ZONES.DECK, ownerId: "p2" });
      p1.deck.push(d1);
      p2.deck.push(d2);

      const res = AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.RESTRICT,
          effect_type: AST_EFFECT_TYPES.ONGOING,
          duration: "this_turn",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "opponent",
            scope: ["in_play"],
            ability_target_actions: ["draw"],
          },
        },
        { room, player: p1, item: { cardId: src.id, abilityId: "ab_1" } }
      );
      expect(res.handled).toBe(true);
      expect(res.snapshot?.restrictionEntryId).toBeTruthy();

      // Opponent (p2) cannot draw
      const drawP2 = AstEffectRunner.runSingleEffect(
        { action: AST_ACTIONS.DRAW, count: { fixed_value: 1 }, target: { zone_owner: "controller" } },
        { room, player: p2, item: { cardId: "other_1" } }
      );
      expect(drawP2.snapshot?.movedCards?.length || 0).toBe(0);
      expect(p2.deck.length).toBe(1);

      // Controller (p1) can still draw
      const drawP1 = AstEffectRunner.runSingleEffect(
        { action: AST_ACTIONS.DRAW, count: { fixed_value: 1 }, target: { zone_owner: "controller" } },
        { room, player: p1, item: { cardId: "other_2" } }
      );
      expect(drawP1.snapshot?.movedCards?.length).toBe(1);
      expect(p1.hand.length).toBe(1);

      // Turn end clears `this_turn` restriction
      RestrictService.onTurnEnd(room);
      const drawP2After = AstEffectRunner.runSingleEffect(
        { action: AST_ACTIONS.DRAW, count: { fixed_value: 1 }, target: { zone_owner: "controller" } },
        { room, player: p2, item: { cardId: "other_3" } }
      );
      expect(drawP2After.snapshot?.movedCards?.length).toBe(1);
      expect(p2.hand.length).toBe(1);
    });

    test("Restricts both players from searching deck until end of phase", () => {
      const src = createCard({ id: "src_search", Name: "Babel", zone: ZONES.TERRITORY, ownerId: "p1" });
      p1.territory.push(src);
      const deckCard = createCard({ id: "dc_1", Name: "Hero X", Type: "Hero", zone: ZONES.DECK, ownerId: "p2" });
      p2.deck.push(deckCard);

      AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.RESTRICT,
          effect_type: AST_EFFECT_TYPES.ONGOING,
          duration: "until_end_of_phase",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "both",
            scope: ["deck"],
            ability_target_actions: ["search"],
          },
        },
        { room, player: p1, item: { cardId: src.id } }
      );

      const searchRes = AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.SEARCH,
          target: { zone_owner: "controller", scope: ["deck"], target_type: "hero" },
        },
        { room, player: p2, item: { cardId: "s_1" } }
      );
      expect(searchRes.snapshot?.movedCards?.length || 0).toBe(0);
      expect(p2.deck.length).toBe(1);

      RestrictService.onPhaseEnd(room);
      expect(RestrictService.checkRestriction(room, { action: AST_ACTIONS.SEARCH, playerId: "p2", fromZone: ZONES.DECK }).restricted).toBe(false);
    });
  });

  describe("2. Play Restrictions & Per-Turn Count Limits", () => {
    test("Blocks Evil Enhancements until end of battle and clears on BattleService.endBattle", () => {
      const src = createCard({ id: "src_enh", Name: "Authority of Christ", zone: ZONES.BATTLEFIELD, ownerId: "p1" });
      const blocker = createCard({ id: "ec_1", Name: "Pharisee", Type: "Evil Character", Alignment: "Evil", Brigade: "Gray", zone: ZONES.BATTLEFIELD, ownerId: "p2" });
      const evilEnh = createCard({ id: "ee_1", Name: "Evil Plot", Type: "EE", Alignment: "Evil", Brigade: "Gray", zone: ZONES.HAND, ownerId: "p2" });
      state.battlefield.push(src, blocker);
      p2.hand.push(evilEnh);

      AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.RESTRICT,
          effect_type: AST_EFFECT_TYPES.ONGOING,
          duration: "until_end_of_battle",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "opponent",
            scope: ["battle", "hand"],
            target_type: "enhancement",
            alignment: "evil",
            ability_target_actions: ["play"],
          },
        },
        { room, player: p1, item: { cardId: src.id } }
      );

      const checkBlocked = PlayLegalityHelper.validatePlayLegality(evilEnh, ZONES.BATTLEFIELD, room, p2, { fromZone: ZONES.HAND });
      expect(checkBlocked.valid).toBe(false);

      BattleService.reset(room);
      state.currentPhase = PHASES.BATTLE;
      state.battlefield.push(blocker);
      const checkAllowed = PlayLegalityHelper.validatePlayLegality(evilEnh, ZONES.BATTLEFIELD, room, p2, { fromZone: ZONES.HAND });
      expect(checkAllowed.valid).toBe(true);
    });

    test("Enforces count limit (e.g. may only play 1 Enhancement per turn)", () => {
      const src = createCard({ id: "src_cnt", Name: "Law Limit", zone: ZONES.TERRITORY, ownerId: "p1" });
      const hero = createCard({ id: "h_1", Name: "Moses", Type: "Hero", Alignment: "Good", Brigade: "White", zone: ZONES.BATTLEFIELD, ownerId: "p1" });
      const enh1 = createCard({ id: "ge_1", Name: "Prayer 1", Type: "GE", Alignment: "Good", Brigade: "White", zone: ZONES.HAND, ownerId: "p1" });
      const enh2 = createCard({ id: "ge_2", Name: "Prayer 2", Type: "GE", Alignment: "Good", Brigade: "White", zone: ZONES.HAND, ownerId: "p1" });
      p1.territory.push(src);
      state.battlefield.push(hero);
      p1.hand.push(enh1, enh2);

      AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.RESTRICT,
          effect_type: AST_EFFECT_TYPES.ONGOING,
          duration: "this_turn",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "both",
            scope: ["in_play"],
            target_type: "enhancement",
            ability_target_actions: ["play"],
            count: { fixed_value: 1 },
          },
        },
        { room, player: p1, item: { cardId: src.id } }
      );

      expect(PlayLegalityHelper.validatePlayLegality(enh1, ZONES.BATTLEFIELD, room, p1, { fromZone: ZONES.HAND }).valid).toBe(true);
      RestrictService.recordActionUsage(room, {
        action: AST_ACTIONS.PLAY,
        playerId: "p1",
        card: enh1,
        fromZone: ZONES.HAND,
        toZone: ZONES.BATTLEFIELD,
      });

      const secondCheck = PlayLegalityHelper.validatePlayLegality(enh2, ZONES.BATTLEFIELD, room, p1, { fromZone: ZONES.HAND });
      expect(secondCheck.valid).toBe(false);
    });
  });

  describe("3. Battle & Banding Restrictions", () => {
    test("Blocks BandHandler when banding is restricted", () => {
      const leader = createCard({ id: "h_lead", Name: "David", Type: "Hero", Alignment: "Good", Brigade: "Purple", zone: ZONES.BATTLEFIELD, ownerId: "p1" });
      const mate = createCard({ id: "h_mate", Name: "Jonathan", Type: "Hero", Alignment: "Good", Brigade: "Purple", zone: ZONES.TERRITORY, ownerId: "p1" });
      const src = createCard({ id: "src_band", Name: "No Banding", zone: ZONES.TERRITORY, ownerId: "p2" });
      state.battlefield.push(leader);
      p1.territory.push(mate);
      p2.territory.push(src);

      AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.RESTRICT,
          effect_type: AST_EFFECT_TYPES.ONGOING,
          duration: "until_end_of_battle",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "opponent",
            scope: ["in_play", "battle"],
            ability_target_actions: ["band"],
          },
        },
        { room, player: p2, item: { cardId: src.id } }
      );

      const bandRes = AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.BAND,
          target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "controller", scope: ["territory"], target_type: "hero" },
        },
        { room, player: p1, item: { cardId: leader.id } }
      );
      expect(bandRes.snapshot?.bandedCards?.length || 0).toBe(0);
      expect(mate.zone).toBe(ZONES.TERRITORY);
    });

    test("Blocks character from attacking when battle_restriction is 'attack'", () => {
      const hero = createCard({ id: "h_atk", Name: "Gideon", Type: "Hero", Alignment: "Good", Brigade: "Green", zone: ZONES.TERRITORY, ownerId: "p1" });
      const src = createCard({ id: "src_atk", Name: "Pacify", zone: ZONES.TERRITORY, ownerId: "p2" });
      p1.territory.push(hero);
      p2.territory.push(src);

      AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.RESTRICT,
          effect_type: AST_EFFECT_TYPES.ONGOING,
          duration: "this_turn",
          battle_restriction: "attack",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "opponent",
            scope: ["in_play"],
            target_type: "hero",
          },
        },
        { room, player: p2, item: { cardId: src.id } }
      );

      const atkCheck = PlayLegalityHelper.validatePlayLegality(hero, ZONES.BATTLEFIELD, room, p1, { fromZone: ZONES.TERRITORY });
      expect(atkCheck.valid).toBe(false);
    });
  });

  describe("4. REG Protect vs. Restrict & Leave-Play / Chronicle Undo", () => {
    test("Protect from Evil does NOT prevent an Evil Restrict card from restricting a protected Hero", () => {
      const evilSrc = createCard({ id: "evil_src", Name: "Evil Restrictor", Type: "Evil Character", Alignment: "Evil", zone: ZONES.TERRITORY, ownerId: "p2" });
      const protectedHero = createCard({
        id: "prot_hero",
        Name: "Protected Hero",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Gold",
        zone: ZONES.TERRITORY,
        ownerId: "p1",
        isImmune: true,
        isProtected: true,
        _protection: { fromHarm: true, alignments: ["evil"], actions: [] },
      });
      p2.territory.push(evilSrc);
      p1.territory.push(protectedHero);

      AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.RESTRICT,
          effect_type: AST_EFFECT_TYPES.ONGOING,
          duration: "permanent",
          battle_restriction: "attack",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "opponent",
            scope: ["in_play"],
            target_type: "hero",
          },
        },
        { room, player: p2, item: { cardId: evilSrc.id } }
      );

      const check = PlayLegalityHelper.validatePlayLegality(protectedHero, ZONES.BATTLEFIELD, room, p1, { fromZone: ZONES.TERRITORY });
      expect(check.valid).toBe(false);

      // Removing source card from play lifts the permanent restriction
      moveCard(p2, state, room.cardLookup, ZONES.TERRITORY, ZONES.DISCARD, evilSrc.id, 1, null, "", "", { isAbilityAction: true });
      const checkAfterLeave = PlayLegalityHelper.validatePlayLegality(protectedHero, ZONES.BATTLEFIELD, room, p1, { fromZone: ZONES.TERRITORY });
      expect(checkAfterLeave.valid).toBe(true);
    });

    test("Chronicle Undo cleanly removes registered restriction", () => {
      const src = createCard({ id: "src_undo", Name: "Undo Restrictor", zone: ZONES.TERRITORY, ownerId: "p1" });
      p1.territory.push(src);

      const res = AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.RESTRICT,
          effect_type: AST_EFFECT_TYPES.ONGOING,
          duration: "this_turn",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "opponent",
            ability_target_actions: ["draw"],
          },
        },
        { room, player: p1, item: { cardId: src.id } }
      );

      expect(RestrictService.checkRestriction(room, { action: AST_ACTIONS.DRAW, playerId: "p2" }).restricted).toBe(true);

      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      expect(RestrictService.checkRestriction(room, { action: AST_ACTIONS.DRAW, playerId: "p2" }).restricted).toBe(false);
    });
  });
});

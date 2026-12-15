// server/tests/searchAst.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { AstEffectRunner } = require("../src/ast/AstEffectRunner");
const { TargetSelectionService } = require("../src/ast/TargetSelectionService");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const { ConditionEvaluator } = require("../src/ast/ConditionEvaluator");
const { SearchTracker } = require("../src/services/SearchTracker");
const { DiscardHandler } = require("../src/ast/handlers/DiscardHandler");
const { ZoneTransferHandler } = require("../src/ast/handlers/ZoneTransferHandler");
const { AST_ACTIONS, AST_SELECTION_MODES, AST_SCOPES, AST_ZONE_OWNERS } = require("../../shared/astConstants");
const { PHASES } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");
const { MAX_HAND_SIZE } = require("../../shared/card-constants");

describe("AST Search Handler (REG v11.1.0)", () => {
  let room;
  let state;
  let p1;
  let p2;

  const createCard = (props) => {
    const card = new Card();
    Object.assign(card, props);
    return card;
  };

  beforeEach(() => {
    state = new RoomState();
    p1 = Object.assign(new PlayerState(), { sessionId: "p1", name: "Player 1" });
    p2 = Object.assign(new PlayerState(), { sessionId: "p2", name: "Player 2" });
    state.players.set("p1", p1);
    state.players.set("p2", p2);
    state.activePlayer = "p1";
    state.currentPhase = PHASES.PREPARATION;
    state.round = 2;

    room = {
      state,
      clients: [
        { sessionId: "p1", send: jest.fn() },
        { sessionId: "p2", send: jest.fn() },
      ],
      cardLookup: new Map(),
      broadcast: jest.fn(),
      chatHistory: [],
    };
  });

  test("Deck search moves matching target to Hand by default, reveals it, and shuffles deck", () => {
    const source = createCard({
      id: "src_1",
      Name: "Source Hero",
      Type: "Hero",
      IsCharacter: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.TERRITORY,
    });
    const d1 = createCard({ id: "d1", Name: "Card A", Type: "Enhancement", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const d2 = createCard({ id: "d2", Name: "Target Hero", Type: "Hero", Alignment: "Good", Brigade: "Gold", IsCharacter: true, controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const d3 = createCard({ id: "d3", Name: "Card C", Type: "Enhancement", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });

    [source, d1, d2, d3].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p1.deck.push(d1, d2, d3);

    const ability = {
      ability_id: "ab_search_deck",
      effects: [
        {
          step: 1,
          action: AST_ACTIONS.SEARCH,
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: AST_ZONE_OWNERS.CONTROLLER,
            scope: [AST_SCOPES.DECK],
            target_type: "hero",
            count: { fixed_value: 1 },
          },
        },
      ],
    };

    const res = AstEffectRunner.runAbility(ability, {
      room,
      player: p1,
      card: source,
      item: { cardId: source.id },
    });

    expect(res.handled).toBe(true);
    expect(p1.hand.map((c) => c.id)).toEqual(["d2"]);
    expect(d2.zone).toBe(ZONES.HAND);
    expect(p1.deck.map((c) => c.id)).toHaveLength(2);
    expect(res.snapshots[0].foundCardIds).toEqual(["d2"]);
    expect(res.snapshots[0].revealedCardIds).toEqual(["d2"]);
    expect(res.snapshots[0].deckOrderSnapshots).toEqual([
      { playerId: "p1", zone: ZONES.DECK, previousCardIds: ["d1", "d2", "d3"] },
    ]);
  });

  test("Deck search with zero matching cards still succeeds and shuffles deck", () => {
    const source = createCard({ id: "src_1", Name: "Source", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.TERRITORY });
    const deckCards = ["d1", "d2", "d3", "d4"].map((id) =>
      createCard({ id, Name: `Enh ${id}`, Type: "Enhancement", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK })
    );
    [source, ...deckCards].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p1.deck.push(...deckCards);

    const shuffleSpy = jest.spyOn(require("../src/services/cardService"), "shuffle");
    const ability = {
      ability_id: "ab_search_miss",
      effects: [
        {
          step: 1,
          action: AST_ACTIONS.SEARCH,
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: AST_ZONE_OWNERS.CONTROLLER,
            scope: [AST_SCOPES.DECK],
            target_type: "hero",
            count: { fixed_value: 1 },
          },
          destination: "hand",
        },
      ],
    };

    const res = AstEffectRunner.runAbility(ability, {
      room,
      player: p1,
      card: source,
      item: { cardId: source.id },
    });

    expect(res.handled).toBe(true);
    expect(p1.hand).toHaveLength(0);
    expect(p1.deck).toHaveLength(4);
    expect(shuffleSpy).toHaveBeenCalledTimes(1);
    expect(res.snapshots[0].foundCardIds).toEqual([]);
    expect(res.snapshots[0].deckOrderSnapshots[0].previousCardIds).toEqual(["d1", "d2", "d3", "d4"]);
    shuffleSpy.mockRestore();
  });

  test("Controller may fail-search (decline to find target) and deck is still shuffled", () => {
    const source = createCard({ id: "src_1", Name: "Source", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.TERRITORY });
    const heroInDeck = createCard({ id: "h1", Name: "Hero 1", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const otherInDeck = createCard({ id: "d2", Name: "Card 2", Type: "Enhancement", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    [source, heroInDeck, otherInDeck].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p1.deck.push(heroInDeck, otherInDeck);

    const targetDef = {
      selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
      zone_owner: AST_ZONE_OWNERS.CONTROLLER,
      scope: [AST_SCOPES.DECK],
      target_type: "hero",
      count: { fixed_value: 1 },
    };

    const eligible = TargetSelectionService.resolveEligibleTargets(room, p1, targetDef, {
      room,
      sourceCard: source,
      actionType: AST_ACTIONS.SEARCH,
    });
    expect(eligible.minTargets).toBe(0);
    expect(TargetSelectionService.validateSelection({ selectedCardIds: [] }, eligible).valid).toBe(true);

    const shuffleSpy = jest.spyOn(require("../src/services/cardService"), "shuffle");
    const res = AstEffectRunner.runAbility(
      { ability_id: "ab_fail_search", effects: [{ step: 1, action: AST_ACTIONS.SEARCH, target: targetDef }] },
      { room, player: p1, card: source, item: { cardId: source.id }, options: { targetCardIds: [] } }
    );

    expect(res.handled).toBe(true);
    expect(res.snapshots[0].failedSearch).toBe(true);
    expect(p1.hand).toHaveLength(0);
    expect(p1.deck).toHaveLength(2);
    expect(shuffleSpy).toHaveBeenCalledTimes(1);
    shuffleSpy.mockRestore();
  });

  test("Reserve search respects Round-1 Reserve block and Zone Protection", () => {
    const source = createCard({ id: "src_1", Name: "Source", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.TERRITORY });
    const resCard = createCard({ id: "r1", Name: "Reserve Hero", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.RESERVE });
    const oppResCard = createCard({ id: "r2", Name: "Opp Reserve Hero", Type: "Hero", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.RESERVE });
    [source, resCard, oppResCard].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p1.reserve.push(resCard);
    p2.reserve.push(oppResCard);

    state.round = 1;
    const reserveAbility = {
      ability_id: "ab_search_reserve",
      effects: [
        {
          step: 1,
          action: AST_ACTIONS.SEARCH,
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: AST_ZONE_OWNERS.CONTROLLER,
            scope: [AST_SCOPES.RESERVE_PILE],
            target_type: "hero",
            count: { fixed_value: 1 },
          },
        },
      ],
    };

    const r1Result = AstEffectRunner.runAbility(reserveAbility, {
      room,
      player: p1,
      card: source,
      item: { cardId: source.id },
    });
    expect(r1Result.snapshots[0].movedCards).toHaveLength(0);
    expect(resCard.zone).toBe(ZONES.RESERVE);

    // Round 2 respects ProtectionService.isZoneProtected on opponent's Reserve
    state.round = 2;
    const protector = createCard({
      id: "prot_1",
      Name: "Protector",
      Type: "Artifact",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.TERRITORY,
      isProtected: true,
      _protection: { actions: [AST_ACTIONS.SEARCH], opponent: true },
      _zoneProtection: { scope: [AST_SCOPES.RESERVE_PILE], actions: [AST_ACTIONS.SEARCH], opponent: true },
    });
    room.cardLookup.set(protector.id, protector);
    p2.territory.push(protector);

    const oppReserveAbility = {
      ability_id: "ab_search_opp_reserve",
      effects: [
        {
          step: 1,
          action: AST_ACTIONS.SEARCH,
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: AST_ZONE_OWNERS.OPPONENT,
            scope: [AST_SCOPES.RESERVE_PILE],
            target_type: "hero",
            count: { fixed_value: 1 },
          },
        },
      ],
    };

    const protectedResult = AstEffectRunner.runAbility(oppReserveAbility, {
      room,
      player: p1,
      card: source,
      item: { cardId: source.id },
    });
    expect(protectedResult.snapshots[0].movedCards).toHaveLength(0);

    // Removing protection allows Reserve search in Round 2
    protector.isProtected = false;
    protector._protection = null;
    protector._zoneProtection = null;
    const r2Result = AstEffectRunner.runAbility(oppReserveAbility, {
      room,
      player: p1,
      card: source,
      item: { cardId: source.id },
    });
    expect(r2Result.snapshots[0].movedCards).toHaveLength(1);
    expect(room.cardLookup.get("r2").zone).toBe(ZONES.HAND);
  });

  test("Hand-limit overflow redirects searched card from Hand to Discard", () => {
    const source = createCard({ id: "src_1", Name: "Source", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.TERRITORY });
    const target = createCard({ id: "e_target", Name: "Found Enhancement", Type: "Enhancement", IsEnhancement: true, controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    [source, target].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p1.deck.push(target);

    for (let i = 0; i < MAX_HAND_SIZE; i++) {
      const filler = createCard({ id: `hand_${i}`, Name: `Hand ${i}`, Type: "Enhancement", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.HAND });
      room.cardLookup.set(filler.id, filler);
      p1.hand.push(filler);
    }

    const res = AstEffectRunner.runAbility(
      {
        ability_id: "ab_overflow",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.SEARCH,
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.DECK],
              target_type: "enhancement",
              count: { fixed_value: 1 },
            },
            destination: "hand",
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id } }
    );

    expect(res.handled).toBe(true);
    expect(room.cardLookup.get("e_target").zone).toBe(ZONES.DISCARD);
    expect(p1.discard.map((c) => c.id)).toContain("e_target");
  });

  test("Paired search -> place chains found card to Territory and Chronicle Undo restores deck order", () => {
    const source = createCard({ id: "src_1", Name: "Source", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.TERRITORY });
    const d1 = createCard({ id: "d1", Name: "Filler 1", Type: "Enhancement", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const d2 = createCard({ id: "d2", Name: "Target Artifact", Type: "Artifact", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const d3 = createCard({ id: "d3", Name: "Filler 2", Type: "Enhancement", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    [source, d1, d2, d3].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p1.deck.push(d1, d2, d3);

    const ability = {
      ability_id: "ab_search_place",
      effects: [
        {
          step: 1,
          action: AST_ACTIONS.SEARCH,
          creates_context_scope: true,
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: AST_ZONE_OWNERS.CONTROLLER,
            scope: [AST_SCOPES.DECK],
            target_type: "artifact",
            count: { fixed_value: 1 },
          },
        },
        {
          step: 2,
          action: AST_ACTIONS.PLACE,
          target: {
            selection_mode: AST_SELECTION_MODES.CHAINED_TARGET,
            zone_owner: AST_ZONE_OWNERS.CONTROLLER,
            scope: [AST_SCOPES.CONTEXT_SCOPE],
            target_type: "artifact",
            ref_step: 1,
          },
          destination: "territory",
        },
      ],
    };

    const res = AstEffectRunner.runAbility(ability, {
      room,
      player: p1,
      card: source,
      item: { cardId: source.id },
    });

    expect(res.handled).toBe(true);
    expect(res.snapshots).toHaveLength(2);
    expect(res.snapshots[0].movedCards).toHaveLength(0);
    expect(res.snapshots[0].foundCardIds).toEqual(["d2"]);
    expect(d2.zone).toBe(ZONES.TERRITORY);
    expect(p1.territory.map((c) => c.id)).toContain("d2");

    // Rollback in reverse order
    for (let i = res.snapshots.length - 1; i >= 0; i--) {
      EffectMutationReverser.revertSnapshot(room, res.snapshots[i], p1, { isUndo: true });
    }

    expect(room.cardLookup.get("d2").zone).toBe(ZONES.DECK);
    expect(p1.deck.map((c) => c.id)).toEqual(["d1", "d2", "d3"]);
  });

  test("REG Search tracking captures explicit and implicit searches (including 0 targets), scopes phase vs turn, evaluates Prince of Greece condition, and rolls back on Undo", () => {
    const princeCard = createCard({
      id: "prince_1",
      Name: "The Prince of Greece [T2C]",
      Type: "Evil Character",
      Alignment: "Evil",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const oppDeckFiller = createCard({
      id: "opp_d1",
      Name: "Opponent Card",
      Type: "Hero",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.DECK,
    });
    const oppHandCard = createCard({
      id: "opp_h1",
      Name: "Opponent Hand Card",
      Type: "Enhancement",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.HAND,
    });
    [princeCard, oppDeckFiller, oppHandCard].forEach((c) => room.cardLookup.set(c.id, c));
    state.battlefield.push(princeCard);
    p2.deck.push(oppDeckFiller);
    p2.hand.push(oppHandCard);

    const princeCondition = [
      {
        condition_type: "zone_check",
        selector: {
          selection_mode: "automatic_all",
          zone_owner: "opponent",
          scope: ["in_play", "set_aside"],
          targets_abilities: true,
          ability_target_actions: ["search"],
        },
        operator: "==",
      },
    ];

    // Before any opponent search: condition must be false
    expect(ConditionEvaluator.evaluate(princeCondition, { room, player: p1, card: princeCard }).valid).toBe(false);

    // Opponent performs an implicit search on their Reserve with 0 matching targets -> still counts as a search per REG!
    const zeroTargetRes = ZoneTransferHandler.execute({
      room,
      player: p2,
      effect: {
        action: AST_ACTIONS.TAKE,
        target: {
          selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
          zone_owner: AST_ZONE_OWNERS.CONTROLLER,
          scope: [AST_SCOPES.RESERVE_PILE],
          target_type: "artifact",
          count: { fixed_value: 1 },
        },
      },
      item: { cardId: "p2_src" },
    });
    expect(zeroTargetRes.success).toBe(true);
    expect(SearchTracker.hasSearchedThisPhase(room, "p2")).toBe(true);
    expect(SearchTracker.hasSearchedThisTurn(room, "p2")).toBe(true);
    expect(ConditionEvaluator.evaluate(princeCondition, { room, player: p1, card: princeCard }).valid).toBe(true);

    // Undo rolls back search count cleanly
    EffectMutationReverser.revertSnapshot(room, zeroTargetRes.snapshot, p2, { isUndo: true });
    expect(SearchTracker.hasSearchedThisTurn(room, "p2")).toBe(false);
    expect(ConditionEvaluator.evaluate(princeCondition, { room, player: p1, card: princeCard }).valid).toBe(false);

    // Opponent discards from opponent's hand (targeted search of concealed hand)
    const oppHandDiscard = DiscardHandler.execute({
      room,
      player: p2,
      effect: {
        action: AST_ACTIONS.DISCARD,
        target: {
          selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
          zone_owner: AST_ZONE_OWNERS.OPPONENT,
          scope: [AST_SCOPES.HAND],
        },
      },
      item: { cardId: "p2_src" },
    });
    expect(oppHandDiscard.success).toBe(true);
    expect(SearchTracker.hasSearchedThisPhase(room, "p2")).toBe(true);

    // Phase reset clears phase count while preserving turn count until turn reset
    SearchTracker.resetPhase(room);
    expect(SearchTracker.hasSearchedThisPhase(room, "p2")).toBe(false);
    expect(SearchTracker.hasSearchedThisTurn(room, "p2")).toBe(true);
    expect(ConditionEvaluator.evaluate([{ condition_type: "searched_this_phase" }], { room, player: p1, card: princeCard }).valid).toBe(false);
    expect(ConditionEvaluator.evaluate(princeCondition, { room, player: p1, card: princeCard }).valid).toBe(true);

    SearchTracker.resetTurn(room);
    expect(SearchTracker.hasSearchedThisTurn(room, "p2")).toBe(false);
    expect(ConditionEvaluator.evaluate(princeCondition, { room, player: p1, card: princeCard }).valid).toBe(false);

    // Positional top_of_deck target must NOT be flagged as a search
    expect(SearchTracker.isImplicitSearchTarget({ scope: ["top_of_deck"], zone_owner: AST_ZONE_OWNERS.CONTROLLER })).toBe(false);
    expect(SearchTracker.isImplicitSearchTarget({ scope: [AST_SCOPES.HAND], zone_owner: AST_ZONE_OWNERS.OPPONENT })).toBe(true);
    expect(SearchTracker.isImplicitSearchTarget({ scope: [AST_SCOPES.HAND], zone_owner: AST_ZONE_OWNERS.CONTROLLER })).toBe(false);
  });
});

// server/tests/visibilityAst.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { AstEffectRunner } = require("../src/ast/AstEffectRunner");
const { AbilityResolver } = require("../src/ast/AbilityResolver");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { CardVisibilityService } = require("../src/services/CardVisibilityService");
const { EffectChronicleService } = require("../src/services/EffectChronicleService");
const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const { StateFilterEvaluator } = require("../../shared/rules/StateFilterEvaluator");
const { ActionType } = require("../../shared/actions");
const { AST_ACTIONS, AST_MESSAGES, AST_SELECTION_MODES, AST_SCOPES, AST_ZONE_OWNERS } = require("../../shared/astConstants");
const { PHASES } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");

describe("AST Look & Reveal Handlers (REG v11.1.0)", () => {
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
      broadcastGameLog: jest.fn(),
      chatHistory: [],
    };
  });

  test("Private look makes top N of Deck and opponent Hand visible only to viewer without moving cards", () => {
    const source = createCard({ id: "src_1", Name: "Source", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.TERRITORY });
    const d1 = createCard({ id: "d1", Name: "Top 1", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const d2 = createCard({ id: "d2", Name: "Top 2", Type: "Enhancement", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const d3 = createCard({ id: "d3", Name: "Top 3", Type: "Enhancement", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const oh1 = createCard({ id: "oh1", Name: "Opp Hand 1", Type: "Evil Character", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
    [source, d1, d2, d3, oh1].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p1.deck.push(d1, d2, d3);
    p2.hand.push(oh1);

    const lookDeckRes = AstEffectRunner.runAbility(
      {
        ability_id: "ab_look_deck",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.LOOK,
            target: {
              selection_mode: AST_SELECTION_MODES.AUTOMATIC_NEXT,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.DECK],
              count: { fixed_value: 2 },
            },
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id }, options: { keepVisibilityOpen: true } }
    );

    expect(lookDeckRes.handled).toBe(true);
    expect(lookDeckRes.snapshots[0].lookedCardIds).toEqual(["d1", "d2"]);
    expect(p1.deck.map((c) => c.id)).toEqual(["d1", "d2", "d3"]);
    expect(state.revealedCards).toHaveLength(0);
    expect(CardVisibilityService.isCardVisibleToPlayer(room, "d1", "p1")).toBe(true);
    expect(CardVisibilityService.isCardVisibleToPlayer(room, "d1", "p2")).toBe(false);

    const lookHandRes = AstEffectRunner.runAbility(
      {
        ability_id: "ab_look_hand",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.LOOK,
            target: {
              selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
              zone_owner: AST_ZONE_OWNERS.OPPONENT,
              scope: [AST_SCOPES.HAND],
              target_type: "card",
            },
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id }, options: { keepVisibilityOpen: true } }
    );

    expect(lookHandRes.snapshots[0].lookedCardIds).toEqual(["oh1"]);
    expect(oh1.zone).toBe(ZONES.HAND);
    expect(state.revealedCards).toHaveLength(0);
    expect(CardVisibilityService.isCardVisibleToPlayer(room, "oh1", "p1")).toBe(true);
    expect(CardVisibilityService.isCardVisibleToPlayer(room, "oh1", "p2")).toBe(false);
  });

  test("Public reveal populates RoomState.revealedCards with detached clones visible to both players without moving cards", () => {
    const source = createCard({ id: "src_1", Name: "Source", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.TERRITORY });
    const oh1 = createCard({ id: "oh1", Name: "Opp Hand 1", Type: "Evil Character", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
    const oh2 = createCard({ id: "oh2", Name: "Opp Hand 2", Type: "EE", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
    [source, oh1, oh2].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p2.hand.push(oh1, oh2);

    const res = AstEffectRunner.runAbility(
      {
        ability_id: "ab_reveal_rand",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.REVEAL,
            target: {
              selection_mode: AST_SELECTION_MODES.RANDOM,
              zone_owner: AST_ZONE_OWNERS.OPPONENT,
              scope: [AST_SCOPES.HAND],
              target_type: "card",
              count: { fixed_value: 2 },
            },
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id }, options: { keepVisibilityOpen: true } }
    );

    expect(res.handled).toBe(true);
    expect(res.snapshots[0].revealedCardIds).toHaveLength(2);
    expect(p2.hand.map((c) => c.id)).toEqual(["oh1", "oh2"]);
    expect(state.revealedCards).toHaveLength(2);
    expect(state.actionTakerId).toBe("p1");
    expect(StateFilterEvaluator.matchesSingleState(oh1, "revealed", { room })).toBe(true);
    expect(CardVisibilityService.isCardVisibleToPlayer(room, "oh1", "p1")).toBe(true);
    expect(CardVisibilityService.isCardVisibleToPlayer(room, "oh1", "p2")).toBe(true);
  });

  test("Paired look -> take -> underdeck (context_scope + context_remainder) moves chosen card to Hand, remainder to bottom, and resets visibility", () => {
    const source = createCard({ id: "src_1", Name: "Source", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.TERRITORY });
    const d1 = createCard({ id: "d1", Name: "Enh 1", Type: "Enhancement", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const d2 = createCard({ id: "d2", Name: "Hero 2", Type: "Hero", IsCharacter: true, controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const d3 = createCard({ id: "d3", Name: "Enh 3", Type: "Enhancement", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const d4 = createCard({ id: "d4", Name: "Bottom Untouched", Type: "Enhancement", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    [source, d1, d2, d3, d4].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p1.deck.push(d1, d2, d3, d4);

    const ability = {
      ability_id: "ab_look_take_underdeck",
      effects: [
        {
          step: 1,
          action: AST_ACTIONS.LOOK,
          creates_context_scope: true,
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_NEXT,
            zone_owner: AST_ZONE_OWNERS.CONTROLLER,
            scope: [AST_SCOPES.DECK],
            count: { fixed_value: 3 },
          },
        },
        {
          step: 2,
          action: AST_ACTIONS.TAKE,
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: AST_ZONE_OWNERS.CONTROLLER,
            scope: [AST_SCOPES.CONTEXT_SCOPE],
            target_type: "hero",
            count: { fixed_value: 1 },
          },
          destination: "hand",
        },
        {
          step: 3,
          action: AST_ACTIONS.UNDERDECK,
          target: {
            selection_mode: AST_SELECTION_MODES.CONTEXT_REMAINDER,
            zone_owner: AST_ZONE_OWNERS.CONTROLLER,
            scope: [AST_SCOPES.CONTEXT_SCOPE],
            ref_step: 1,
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
    expect(p1.deck.map((c) => c.id)).toEqual(["d4", "d1", "d3"]);
    expect(CardVisibilityService.isCardVisibleToPlayer(room, "d1", "p1")).toBe(false);
    expect(CardVisibilityService.isCardVisibleToPlayer(room, "d3", "p1")).toBe(false);
  });

  test("Paired reveal -> discard shows cards during resolution and resets unmoved card visibility after completion", () => {
    const source = createCard({ id: "src_1", Name: "Source", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.TERRITORY });
    const od1 = createCard({ id: "od1", Name: "Good Card", Type: "Hero", Alignment: "Good", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.DECK });
    const od2 = createCard({ id: "od2", Name: "Evil Card", Type: "Evil Character", Alignment: "Evil", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.DECK });
    [source, od1, od2].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p2.deck.push(od1, od2);

    const openSpy = jest.spyOn(CardVisibilityService, "openSession");
    const closeSpy = jest.spyOn(CardVisibilityService, "closeSession");

    const res = AstEffectRunner.runAbility(
      {
        ability_id: "ab_reveal_discard",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.REVEAL,
            creates_context_scope: true,
            target: {
              selection_mode: AST_SELECTION_MODES.AUTOMATIC_NEXT,
              zone_owner: AST_ZONE_OWNERS.OPPONENT,
              scope: [AST_SCOPES.DECK],
              count: { fixed_value: 2 },
            },
          },
          {
            step: 2,
            action: AST_ACTIONS.DISCARD,
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.OPPONENT,
              scope: [AST_SCOPES.CONTEXT_SCOPE],
              alignment: "evil",
              count: { fixed_value: 1 },
            },
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id } }
    );

    expect(res.handled).toBe(true);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(p2.discard.map((c) => c.id)).toEqual(["od2"]);
    expect(p2.deck.map((c) => c.id)).toEqual(["od1"]);
    expect(state.revealedCards).toHaveLength(0);
    expect(room.cardLookup.get("od1").isRevealed).toBe(false);
    expect(room.broadcast).toHaveBeenCalledWith("revealedCardsCleared", {});
  });

  test("Standalone reveal resets automatically on completion and Chronicle Undo reverts visibility state", () => {
    const source = createCard({ id: "src_1", Name: "Source", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.TERRITORY });
    const h1 = createCard({ id: "h1", Name: "Hand Card", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.HAND });
    [source, h1].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p1.hand.push(h1);

    const standaloneRes = AstEffectRunner.runAbility(
      {
        ability_id: "ab_standalone_reveal",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.REVEAL,
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.HAND],
              target_type: "card",
              count: { fixed_value: 1 },
            },
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id } }
    );

    expect(standaloneRes.handled).toBe(true);
    expect(standaloneRes.snapshots[0].revealedCardIds).toEqual(["h1"]);
    expect(state.revealedCards).toHaveLength(0);
    expect(h1.isRevealed).toBe(false);
    expect(room.broadcast).toHaveBeenCalledWith("revealedCardsCleared", {});

    // Verify Undo rollback restores pre-reveal state even if visibility session was still open
    const openRes = AstEffectRunner.runAbility(
      {
        ability_id: "ab_open_reveal",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.REVEAL,
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.HAND],
              target_type: "card",
              count: { fixed_value: 1 },
            },
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id }, options: { keepVisibilityOpen: true } }
    );
    expect(state.revealedCards).toHaveLength(1);
    expect(h1.isRevealed).toBe(true);

    EffectMutationReverser.revertSnapshot(room, openRes.snapshots[0], p1, { isUndo: true });
    expect(state.revealedCards).toHaveLength(0);
    expect(h1.isRevealed).toBe(false);
    expect(state.actionTakerId).toBe("");
  });

  test("Zone protection blocks look/reveal while Round-1 Reserve look remains allowed", () => {
    state.round = 1;
    const source = createCard({ id: "src_1", Name: "Source", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.TERRITORY });
    const resCard = createCard({ id: "r1", Name: "Reserve Card", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.RESERVE });
    const oppHandCard = createCard({ id: "oh1", Name: "Opp Hand", Type: "Evil Character", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
    const protector = createCard({
      id: "prot_1",
      Name: "Protector",
      Type: "Artifact",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.TERRITORY,
      isProtected: true,
      _protection: { actions: [AST_ACTIONS.LOOK], opponent: true },
      _zoneProtection: { scope: [AST_SCOPES.HAND], actions: [AST_ACTIONS.LOOK], opponent: true },
    });
    [source, resCard, oppHandCard, protector].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p1.reserve.push(resCard);
    p2.hand.push(oppHandCard);
    p2.territory.push(protector);

    const reserveLook = AstEffectRunner.runAbility(
      {
        ability_id: "ab_look_r1_reserve",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.LOOK,
            target: {
              selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.RESERVE_PILE],
              target_type: "card",
            },
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id } }
    );
    expect(reserveLook.handled).toBe(true);
    expect(reserveLook.snapshots[0].lookedCardIds).toEqual(["r1"]);

    const protectedLook = AstEffectRunner.runAbility(
      {
        ability_id: "ab_look_protected_hand",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.LOOK,
            target: {
              selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
              zone_owner: AST_ZONE_OWNERS.OPPONENT,
              scope: [AST_SCOPES.HAND],
              target_type: "card",
            },
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id } }
    );
    expect(protectedLook.handled).toBe(true);
    expect(protectedLook.snapshots[0].lookedCardIds).toEqual([]);
  });

  test("Colon reveal -> dynamic draw X (1138085385 Hannah) opens read-only viewer for both players, counts revealed evil brigades, draws X upon dismiss, and supports Undo", () => {
    room.broadcastGameLog = jest.fn();
    room.abilityResolver = new AbilityResolver(room);
    const hannah = createCard({
      id: "hannah_1",
      templateId: "1138085385",
      Name: "Hannah",
      Type: "Hero",
      Alignment: "Good",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const d1 = createCard({ id: "p1_d1", Name: "Drawn Hero 1", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const d2 = createCard({ id: "p1_d2", Name: "Drawn Hero 2", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const d3 = createCard({ id: "p1_d3", Name: "Remaining Deck Card", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const oh1 = createCard({ id: "p2_h1", Name: "Opp Evil 1", Type: "Evil Character", Alignment: "Evil", Brigade: "Black", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
    const oh2 = createCard({ id: "p2_h2", Name: "Opp Evil 2", Type: "EE", Alignment: "Evil", Brigade: "Crimson", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
    const oh3 = createCard({ id: "p2_h3", Name: "Opp Good", Type: "Hero", Alignment: "Good", Brigade: "White", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
    [hannah, d1, d2, d3, oh1, oh2, oh3].forEach((c) => room.cardLookup.set(c.id, c));
    p1.battlefield.push(hannah);
    p1.deck.push(d1, d2, d3);
    p2.hand.push(oh1, oh2, oh3);

    EffectChronicleService.enqueueCards(room, [hannah], "p1", ActionType.ACTIVATE_ABILITY, {
      autoExecute: false,
      abilityId: "reveal_hand_draw",
    });
    const item = state.effectChronicle.items[0];
    const execRes = EffectChronicleService.executeItem(room, room.clients[0], item.id, {
      accepted: true,
      _isInteractiveRoot: true,
    });

    // Step 1 (reveal) pauses with read-only inspect dialog for viewer AND keeps revealedCards populated for opponent
    expect(execRes.awaitingTargetSelection).toBe(true);
    expect(state.revealedCards.map((c) => c.id)).toEqual(["p2_h1", "p2_h2", "p2_h3"]);
    expect(state.actionTakerId).toBe("p1");
    expect(p1.hand).toHaveLength(0);
    expect(room.clients[0].send).toHaveBeenCalledWith(
      AST_MESSAGES.REQUEST_TARGET_SELECTION,
      expect.objectContaining({
        itemId: item.id,
        isPileTarget: true,
        minTargets: 0,
        maxTargets: 0,
        canCancel: true,
        eligibleCardIds: [],
        pileCards: expect.arrayContaining([
          expect.objectContaining({ id: "p2_h1" }),
          expect.objectContaining({ id: "p2_h2" }),
          expect.objectContaining({ id: "p2_h3" }),
        ]),
      })
    );

    // Dismissing the read-only viewer (human Close or bot cancelled:true) closes reveal & draws X = 2 (Black + Crimson; White is Good)
    const dismissCmd = new SelectTargetCommand(room, room.clients[0]);
    dismissCmd.execute({ itemId: item.id, abilityId: "reveal_hand_draw", cancelled: true });

    expect(state.revealedCards).toHaveLength(0);
    expect(room.broadcast).toHaveBeenCalledWith("revealedCardsCleared", {});
    expect(p1.hand.map((c) => c.id)).toEqual(["p1_d1", "p1_d2"]);
    expect(state.effectChronicle.items).toHaveLength(0);

    // Undo cleanly reverts both drawn cards
    dismissCmd.undo();
    expect(p1.hand).toHaveLength(0);
    expect(p1.deck.map((c) => c.id)).toEqual(["p1_d1", "p1_d2", "p1_d3"]);
  });

  test("Colon reveal -> dynamic draw X draws 0 cards without opening viewer when opponent hand is empty", () => {
    room.broadcastGameLog = jest.fn();
    room.abilityResolver = new AbilityResolver(room);
    const hannah = createCard({
      id: "hannah_empty",
      templateId: "1138085385",
      Name: "Hannah",
      Type: "Hero",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const d1 = createCard({ id: "p1_d1", Name: "Deck Card", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    [hannah, d1].forEach((c) => room.cardLookup.set(c.id, c));
    p1.battlefield.push(hannah);
    p1.deck.push(d1);

    const hannahAbility = AbilityLookup.resolveAbilities("1138085385", { card: hannah }).find(
      (a) => a.ability_id === "reveal_hand_draw"
    );
    const runnerRes = AstEffectRunner.runAbility(hannahAbility, {
      room,
      player: p1,
      card: hannah,
      item: { id: "it_empty", cardId: hannah.id },
    });

    expect(runnerRes.handled).toBe(true);
    expect(p1.hand).toHaveLength(0);
    expect(state.revealedCards).toHaveLength(0);
    expect(room.clients[0].send).not.toHaveBeenCalledWith(AST_MESSAGES.REQUEST_TARGET_SELECTION, expect.anything());
  });

  test("Standalone private look opens read-only viewer only for viewer without populating RoomState.revealedCards", () => {
    room.broadcastGameLog = jest.fn();
    room.abilityResolver = new AbilityResolver(room);
    const spy = jest.spyOn(AbilityLookup, "hasLogic").mockReturnValue(true);
    const resolveSpy = jest.spyOn(AbilityLookup, "resolveAbilities").mockReturnValue([
      {
        ability_id: "ab_private_look",
        activation_mode: "immediate",
        is_optional: false,
        conditions: [],
        costs: [],
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.LOOK,
            target: {
              selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
              zone_owner: AST_ZONE_OWNERS.OPPONENT,
              scope: [AST_SCOPES.HAND],
              target_type: "card",
            },
          },
        ],
      },
    ]);

    try {
      const src = createCard({ id: "src_look", templateId: "tmpl_look", Name: "Scout", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD });
      const oh1 = createCard({ id: "oh_secret", Name: "Secret Card", Type: "EE", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
      [src, oh1].forEach((c) => room.cardLookup.set(c.id, c));
      p1.battlefield.push(src);
      p2.hand.push(oh1);

      EffectChronicleService.enqueueCards(room, [src], "p1", ActionType.ACTIVATE_ABILITY, {
        autoExecute: false,
        abilityId: "ab_private_look",
      });
      const item = state.effectChronicle.items[0];
      const execRes = EffectChronicleService.executeItem(room, room.clients[0], item.id, { accepted: true });

      expect(execRes.awaitingTargetSelection).toBe(true);
      expect(state.revealedCards).toHaveLength(0);
      expect(room.clients[0].send).toHaveBeenCalledWith(
        AST_MESSAGES.REQUEST_TARGET_SELECTION,
        expect.objectContaining({
          isPileTarget: true,
          minTargets: 0,
          maxTargets: 0,
          pileCards: [expect.objectContaining({ id: "oh_secret" })],
        })
      );
      expect(room.clients[1].send).not.toHaveBeenCalled();

      const dismissCmd = new SelectTargetCommand(room, room.clients[0]);
      dismissCmd.execute({ itemId: item.id, abilityId: "ab_private_look", cancelled: true });
      expect(state.effectChronicle.items).toHaveLength(0);
      expect(CardVisibilityService.isCardVisibleToPlayer(room, "oh_secret", "p1")).toBe(false);
    } finally {
      spy.mockRestore();
      resolveSpy.mockRestore();
    }
  });

  test("Paired reveal -> manual context_scope take skips redundant read-only modal and scopes pileCards strictly to revealed cards", () => {
    room.broadcastGameLog = jest.fn();
    room.abilityResolver = new AbilityResolver(room);
    const spy = jest.spyOn(AbilityLookup, "hasLogic").mockReturnValue(true);
    const resolveSpy = jest.spyOn(AbilityLookup, "resolveAbilities").mockReturnValue([
      {
        ability_id: "ab_reveal_take_context",
        activation_mode: "immediate",
        is_optional: false,
        conditions: [],
        costs: [],
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.REVEAL,
            creates_context_scope: true,
            target: {
              selection_mode: AST_SELECTION_MODES.AUTOMATIC_NEXT,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.DECK],
              count: { fixed_value: 2 },
            },
          },
          {
            step: 2,
            action: AST_ACTIONS.TAKE,
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.CONTEXT_SCOPE],
              target_type: "hero",
              count: { fixed_value: 1 },
            },
            destination: "hand",
          },
        ],
      },
    ]);

    try {
      const src = createCard({ id: "src_ctx", templateId: "tmpl_ctx", Name: "Seer", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD });
      const d1 = createCard({ id: "d1", Name: "Top Hero", Type: "Hero", IsCharacter: true, controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
      const d2 = createCard({ id: "d2", Name: "Top Enh", Type: "GE", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
      const d3 = createCard({ id: "d3", Name: "Hidden Bottom", Type: "Hero", IsCharacter: true, controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
      [src, d1, d2, d3].forEach((c) => room.cardLookup.set(c.id, c));
      p1.battlefield.push(src);
      p1.deck.push(d1, d2, d3);

      EffectChronicleService.enqueueCards(room, [src], "p1", ActionType.ACTIVATE_ABILITY, {
        autoExecute: false,
        abilityId: "ab_reveal_take_context",
      });
      const item = state.effectChronicle.items[0];
      const execRes = EffectChronicleService.executeItem(room, room.clients[0], item.id, { accepted: true });

      expect(execRes.awaitingTargetSelection).toBe(true);
      // Visibility stays open during Step 2 selection so opponent sees the revealed cards
      expect(state.revealedCards.map((c) => c.id)).toEqual(["d1", "d2"]);
      // Only a single interactive prompt (Step 2) was sent, strictly scoped to d1 & d2 (never leaking d3!)
      const reqCalls = room.clients[0].send.mock.calls.filter(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      expect(reqCalls).toHaveLength(1);
      expect(reqCalls[0][1].isPileTarget).toBe(true);
      expect(reqCalls[0][1].eligibleCardIds).toEqual(["d1"]);
      expect(reqCalls[0][1].pileCards.map((c) => c.id)).toEqual(["d1", "d2"]);

      const selectCmd = new SelectTargetCommand(room, room.clients[0]);
      selectCmd.execute({ itemId: item.id, abilityId: "ab_reveal_take_context", selectedCardIds: ["d1"] });

      expect(p1.hand.map((c) => c.id)).toEqual(["d1"]);
      expect(state.revealedCards).toHaveLength(0);
      expect(room.cardLookup.get("d2").isRevealed).toBe(false);
    } finally {
      spy.mockRestore();
      resolveSpy.mockRestore();
    }
  });

  test("Per-step Chronicle items (effectStepIndex 0 reveal -> effectStepIndex 1 draw) advance cleanly after dismiss", () => {
    room.broadcastGameLog = jest.fn();
    room.abilityResolver = new AbilityResolver(room);
    const hannah = createCard({
      id: "hannah_split",
      templateId: "1138085385",
      Name: "Hannah",
      Type: "Hero",
      Alignment: "Good",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const d1 = createCard({ id: "p1_split_d1", Name: "Drawn Card", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const oh1 = createCard({ id: "p2_split_h1", Name: "Opp Hand Card", Type: "Evil Character", Alignment: "Evil", Brigade: "Pale Green", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
    [hannah, d1, oh1].forEach((c) => room.cardLookup.set(c.id, c));
    p1.battlefield.push(hannah);
    p1.deck.push(d1);
    p2.hand.push(oh1);

    const groupId = "grp_hannah_split";
    EffectChronicleService.enqueueCards(
      room,
      [
        { card: hannah, abilityId: "reveal_hand_draw", effectStepIndex: 0, isOptional: false, abilityGroupId: groupId },
        { card: hannah, abilityId: "reveal_hand_draw", effectStepIndex: 1, isOptional: false, abilityGroupId: groupId },
      ],
      "p1",
      ActionType.RESCUE_ATTEMPT,
      { autoExecute: false }
    );

    const step0Item = state.effectChronicle.items[0];
    const execRes = EffectChronicleService.executeItem(room, room.clients[0], step0Item.id, {
      accepted: true,
      autoExecute: true,
      autoExecuteSupported: true,
    });

    expect(execRes.awaitingTargetSelection).toBe(true);
    expect(state.revealedCards.map((c) => c.id)).toEqual(["p2_split_h1"]);
    expect(p1.hand).toHaveLength(0);

    const dismissCmd = new SelectTargetCommand(room, room.clients[0]);
    dismissCmd.execute({ itemId: step0Item.id, abilityId: "reveal_hand_draw", cancelled: true });

    expect(state.revealedCards).toHaveLength(0);
    expect(p1.hand.map((c) => c.id)).toEqual(["p1_split_d1"]);
    expect(state.effectChronicle.items).toHaveLength(0);
  });

  test("Dynamic selector with zone_owner: 'target_player' (-422167252 Duplicity GoC) draws per-player X meek Lost Souls", () => {
    const duplicity = createCard({
      id: "dup_1",
      templateId: "-422167252",
      Name: "Duplicity (GoC)",
      Type: "EE",
      Alignment: "Evil",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const p1Ls1 = createCard({ id: "p1_ls1", Name: "Meek LS 1", Type: "Lost Soul", Alignment: "Neutral", IsMeek: true, controllerId: "p1", originalOwnerId: "p1", zone: ZONES.LAND_OF_BONDAGE });
    const p1Ls2 = createCard({ id: "p1_ls2", Name: "Meek LS 2", Type: "Lost Soul", Alignment: "Neutral", IsMeek: true, controllerId: "p1", originalOwnerId: "p1", zone: ZONES.LAND_OF_BONDAGE });
    const p2Ls1 = createCard({ id: "p2_ls1", Name: "Opp Meek LS", Type: "Lost Soul", Alignment: "Neutral", IsMeek: true, controllerId: "p2", originalOwnerId: "p2", zone: ZONES.LAND_OF_BONDAGE });
    const p1d1 = createCard({ id: "p1_d1", Name: "P1 Deck 1", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const p1d2 = createCard({ id: "p1_d2", Name: "P1 Deck 2", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const p1d3 = createCard({ id: "p1_d3", Name: "P1 Deck 3", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const p2d1 = createCard({ id: "p2_d1", Name: "P2 Deck 1", Type: "Hero", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.DECK });
    const p2d2 = createCard({ id: "p2_d2", Name: "P2 Deck 2", Type: "Hero", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.DECK });
    [duplicity, p1Ls1, p1Ls2, p2Ls1, p1d1, p1d2, p1d3, p2d1, p2d2].forEach((c) => room.cardLookup.set(c.id, c));
    p1.battlefield.push(duplicity);
    p1[ZONES.LAND_OF_BONDAGE].push(p1Ls1, p1Ls2);
    p2[ZONES.LAND_OF_BONDAGE].push(p2Ls1);
    p1.deck.push(p1d1, p1d2, p1d3);
    p2.deck.push(p2d1, p2d2);

    const dupAbility = AbilityLookup.resolveAbilities("-422167252", { card: duplicity }).find(
      (a) => a.ability_id === "ee_interrupt_battle_play_enhancement_draw"
    );
    const drawEffect = dupAbility.effects.find((e) => e.action === AST_ACTIONS.DRAW);
    const res = AstEffectRunner.runSingleEffect(drawEffect, {
      room,
      player: p1,
      card: duplicity,
      item: { cardId: duplicity.id },
    });

    expect(res.handled).toBe(true);
    expect(p1.hand.map((c) => c.id)).toEqual(["p1_d1", "p1_d2"]);
    expect(p2.hand.map((c) => c.id)).toEqual(["p2_d1"]);
  });

  test("AstEffectRunner.isCostSnapshotPaid recognizes visibility, shuffle, negate, and interrupt costs", () => {
    expect(AstEffectRunner.isCostSnapshotPaid(null)).toBe(false);
    expect(AstEffectRunner.isCostSnapshotPaid({ movedCards: [], revealedCardIds: [] })).toBe(false);
    expect(AstEffectRunner.isCostSnapshotPaid({ revealedCardIds: ["c1"] })).toBe(true);
    expect(AstEffectRunner.isCostSnapshotPaid({ lookedCardIds: ["c1"] })).toBe(true);
    expect(AstEffectRunner.isCostSnapshotPaid({ deckOrderSnapshots: [{ ownerId: "p1", order: [] }] })).toBe(true);
    expect(AstEffectRunner.isCostSnapshotPaid({ negateRecord: { affectedExecs: [{}] } })).toBe(true);
    expect(AstEffectRunner.isCostSnapshotPaid({ interruptRecord: { frameId: "f1" } })).toBe(true);
  });

  test("Reveal on hands (zone_owner: 'both') displays revealed cards to player even when chained step finds 0 valid targets (REG S. 14)", () => {
    room.broadcastGameLog = jest.fn();
    room.abilityResolver = new AbilityResolver(room);
    const spy = jest.spyOn(AbilityLookup, "hasLogic").mockReturnValue(true);
    const resolveSpy = jest.spyOn(AbilityLookup, "resolveAbilities").mockReturnValue([
      {
        ability_id: "ab_scattered_sheep_like",
        activation_mode: "triggered",
        is_optional: false,
        conditions: [],
        costs: [],
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.REVEAL,
            creates_context_scope: true,
            target: {
              selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
              zone_owner: AST_ZONE_OWNERS.BOTH,
              scope: [AST_SCOPES.HAND],
            },
          },
          {
            step: 2,
            action: AST_ACTIONS.UNDERDECK,
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.CONTEXT_SCOPE],
              count: { fixed_value: 1 },
            },
            destination: "deck",
            destination_position: "bottom",
          },
        ],
      },
    ]);

    try {
      const src = createCard({ id: "ss_src", templateId: "tmpl_ss", Name: "Scattered Sheep", Type: "Lost Soul", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.LAND_OF_BONDAGE });
      const oh1 = createCard({ id: "ss_oh1", Name: "Opp Hero", Type: "Hero", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
      const oh2 = createCard({ id: "ss_oh2", Name: "Opp Enh", Type: "GE", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
      [src, oh1, oh2].forEach((c) => room.cardLookup.set(c.id, c));
      p1[ZONES.LAND_OF_BONDAGE].push(src);
      p2.hand.push(oh1, oh2); // p1 hand is intentionally empty -> step 2 has 0 valid targets

      EffectChronicleService.enqueueCards(room, [src], "p1", ActionType.ACTIVATE_ABILITY, {
        autoExecute: false,
        abilityId: "ab_scattered_sheep_like",
      });
      const item = state.effectChronicle.items[0];
      const execRes = EffectChronicleService.executeItem(room, room.clients[0], item.id, { accepted: true });

      expect(execRes.awaitingTargetSelection).toBe(true);
      expect(state.revealedCards.map((c) => c.id)).toEqual(["ss_oh1", "ss_oh2"]);
      const reqCalls = room.clients[0].send.mock.calls.filter(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      expect(reqCalls).toHaveLength(1);
      expect(reqCalls[0][1].pileCards.map((c) => c.id)).toEqual(["ss_oh1", "ss_oh2"]);
      expect(reqCalls[0][1].minTargets).toBe(0);
      expect(reqCalls[0][1].maxTargets).toBe(0);

      // Dismissing the reveal dialog completes step 2 cleanly with 0 targets and clears visibility
      new SelectTargetCommand(room, room.clients[0]).execute({ itemId: item.id, cancelled: false, selectedCardIds: [] });
      expect(state.revealedCards).toHaveLength(0);
      expect(state.effectChronicle.items).toHaveLength(0);
    } finally {
      spy.mockRestore();
      resolveSpy.mockRestore();
    }
  });

  test("Per-step context_scope look(6) -> take(manual_controller up to 1) -> underdeck(context_remainder) opens selection dialog and supports 1-card take, 0-card take, and Undo (Divination [K] pattern)", () => {
    const divAbility = {
      ability_id: "ab_divination_pattern",
      is_optional: false,
      conditions: [],
      costs: [],
      effects: [
        {
          step: 1,
          action: AST_ACTIONS.LOOK,
          effect_type: "instant",
          duration: "instant",
          creates_context_scope: true,
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_NEXT,
            zone_owner: AST_ZONE_OWNERS.CONTROLLER,
            scope: [AST_SCOPES.DECK],
            count: { fixed_value: 6 },
          },
        },
        {
          step: 2,
          action: AST_ACTIONS.TAKE,
          effect_type: "instant",
          duration: "instant",
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: AST_ZONE_OWNERS.CONTROLLER,
            scope: [AST_SCOPES.CONTEXT_SCOPE],
            count: { min_value: 0, max_value: 1 },
          },
          destination: "hand",
        },
        {
          step: 3,
          action: AST_ACTIONS.UNDERDECK,
          effect_type: "instant",
          duration: "instant",
          target: {
            selection_mode: AST_SELECTION_MODES.CONTEXT_REMAINDER,
            zone_owner: AST_ZONE_OWNERS.CONTROLLER,
            scope: [AST_SCOPES.CONTEXT_SCOPE],
          },
          destination: "deck",
          destination_position: "bottom",
        },
      ],
    };

    const hasLogicSpy = jest.spyOn(AbilityLookup, "hasLogic").mockImplementation((id) => id === "tmpl_div");
    const resolveSpy = jest.spyOn(AbilityLookup, "resolveAbilities").mockImplementation((id) =>
      id === "tmpl_div" ? [divAbility] : []
    );

    try {
      room.abilityResolver = new AbilityResolver(room);
      const src = createCard({ id: "div_src", templateId: "tmpl_div", Name: "Divination [K]", Type: "EE", Alignment: "Evil", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.TERRITORY });
      const deckCards = Array.from({ length: 8 }, (_, idx) =>
        createCard({ id: `div_d${idx + 1}`, Name: `Card ${idx + 1}`, Type: "Evil Character", Alignment: "Evil", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK })
      );
      [src, ...deckCards].forEach((c) => room.cardLookup.set(c.id, c));
      p1.territory.push(src);
      p1.deck.push(...deckCards);

      const groupId = "grp_div_1";
      EffectChronicleService.enqueueCards(
        room,
        [
          { card: src, abilityId: divAbility.ability_id, effectStepIndex: 0, abilityGroupId: groupId },
          { card: src, abilityId: divAbility.ability_id, effectStepIndex: 1, abilityGroupId: groupId },
          { card: src, abilityId: divAbility.ability_id, effectStepIndex: 2, abilityGroupId: groupId },
        ],
        "p1",
        ActionType.PLAY_EVIL_ENHANCEMENT,
        { autoExecute: false }
      );

      // Step 0 (look 6) runs and automatically advances into Step 1 (take up to 1), opening the 6-card selection dialog
      const startRes = EffectChronicleService.executeItem(room, room.clients[0], state.effectChronicle.items[0].id, {
        accepted: true,
        autoExecute: true,
      });
      expect(startRes.astResult.handled).toBe(true);
      const takePrompt = room.clients[0].send.mock.calls.filter(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION).pop();
      expect(takePrompt).toBeTruthy();
      expect(takePrompt[1].action).toBe(AST_ACTIONS.TAKE);
      expect(takePrompt[1].eligibleCardIds).toEqual(["div_d1", "div_d2", "div_d3", "div_d4", "div_d5", "div_d6"]);
      expect(takePrompt[1].pileCards.map((c) => c.id)).toEqual(["div_d1", "div_d2", "div_d3", "div_d4", "div_d5", "div_d6"]);
      expect(takePrompt[1].minTargets).toBe(0);
      expect(takePrompt[1].maxTargets).toBe(1);

      // Pick div_d2 -> moves to hand, then Step 2 automatically underdecks the remaining 5 cards
      const takeCmd = new SelectTargetCommand(room, room.clients[0]);
      takeCmd.execute({ itemId: takePrompt[1].itemId, abilityId: divAbility.ability_id, selectedCardIds: ["div_d2"] });
      expect(p1.hand.map((c) => c.id)).toEqual(["div_d2"]);
      expect(p1.deck.map((c) => c.id)).toEqual(["div_d7", "div_d8", "div_d1", "div_d3", "div_d4", "div_d5", "div_d6"]);
      expect(state.effectChronicle.items).toHaveLength(0);

      // Undo reverses the take + underdeck cleanly back to the exact original deck order
      takeCmd.undo();
      expect(p1.hand).toHaveLength(0);
      expect(p1.deck.map((c) => c.id)).toEqual(["div_d1", "div_d2", "div_d3", "div_d4", "div_d5", "div_d6", "div_d7", "div_d8"]);

      // Choosing 0 cards takes nothing and underdecks all 6 looked cards
      const takeZeroCmd = new SelectTargetCommand(room, room.clients[0]);
      takeZeroCmd.execute({ itemId: takePrompt[1].itemId, abilityId: divAbility.ability_id, selectedCardIds: [] });
      expect(p1.hand).toHaveLength(0);
      expect(p1.deck.map((c) => c.id)).toEqual(["div_d7", "div_d8", "div_d1", "div_d2", "div_d3", "div_d4", "div_d5", "div_d6"]);
    } finally {
      hasLogicSpy.mockRestore();
      resolveSpy.mockRestore();
    }
  });

  test("Opponent hand verification reveal on 0 matches keeps choice_group option enabled, reveals hand before completing with 0 targets, and supports Undo (Teaching in Parables (GoC) -482711692)", () => {
    const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
    room.broadcastGameLog = jest.fn();
    room.abilityResolver = new AbilityResolver(room);

    const parables = createCard({
      id: "ge_parables",
      templateId: "-482711692",
      Name: "Teaching in Parables (GoC)",
      Type: "GE",
      Alignment: "Good",
      Class: "Territory",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.TERRITORY,
    });
    const oppGood1 = createCard({
      id: "opp_good_h1",
      Name: "Good Hero A",
      Type: "Hero",
      Alignment: "Good",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.HAND,
    });
    const oppGood2 = createCard({
      id: "opp_good_h2",
      Name: "Good Enh B",
      Type: "GE",
      Alignment: "Good",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.HAND,
    });
    const oppBattleEc = createCard({
      id: "opp_battle_ec",
      Name: "Philistine",
      Type: "Evil Character",
      Alignment: "Evil",
      IsCharacter: true,
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.BATTLEFIELD,
    });
    [parables, oppGood1, oppGood2, oppBattleEc].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(parables);
    p2.hand.push(oppGood1, oppGood2);
    state.battlefield.push(oppBattleEc);

    EffectChronicleService.enqueueCards(
      room,
      [{ card: parables, choiceGroup: "teaching_in_parables_zone", isOptional: true }],
      "p1",
      ActionType.PLAY_GOOD_ENHANCEMENT,
      { autoExecute: true }
    );

    // Choice modal keeps the opponent-hand branch ENABLED even though opponent has 0 evil cards
    const choicePrompt = room.clients[0].send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(choicePrompt).toBeTruthy();
    const handChoice = choicePrompt[1].choices.find((c) => c.abilityId === "teaching_in_parables_reserve_hand");
    expect(handChoice).toBeTruthy();
    expect(handChoice.disabled).toBe(false);

    // Selecting opponent-hand branch reveals opponent's entire hand for verification (0 targets)
    const itemId = state.effectChronicle.items[0].id;
    const chooseCmd = new RespondOptionalAbilityCommand(room, room.clients[0]);
    chooseCmd.execute({ itemId, accepted: true, chosenAbilityId: "teaching_in_parables_reserve_hand" });

    expect(state.revealedCards.map((c) => c.id)).toEqual(["opp_good_h1", "opp_good_h2"]);
    expect(oppGood1.isRevealed).toBe(true);
    const verifyPrompt = room.clients[0].send.mock.calls
      .filter(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION)
      .pop();
    expect(verifyPrompt).toBeTruthy();
    expect(verifyPrompt[1]).toEqual(
      expect.objectContaining({
        revealOpponentHand: true,
        isPileTarget: true,
        targetZone: ZONES.HAND,
        eligibleCardIds: [],
        minTargets: 0,
        maxTargets: 0,
        canCancel: true,
      })
    );
    expect(verifyPrompt[1].pileCards.map((c) => c.id)).toEqual(["opp_good_h1", "opp_good_h2"]);

    // Undo while verification modal is open clears revealedCards cleanly
    chooseCmd.undo();
    expect(state.revealedCards).toHaveLength(0);
    expect(oppGood1.isRevealed).toBe(false);

    // Re-choose and dismiss verification modal -> completes cleanly with 0 cards reserved
    const chooseCmd2 = new RespondOptionalAbilityCommand(room, room.clients[0]);
    chooseCmd2.execute({ itemId, accepted: true, chosenAbilityId: "teaching_in_parables_reserve_hand" });
    const dismissCmd = new SelectTargetCommand(room, room.clients[0]);
    dismissCmd.execute({ itemId, abilityId: "teaching_in_parables_reserve_hand", cancelled: true });

    expect(state.revealedCards).toHaveLength(0);
    expect(p2.hand.map((c) => c.id)).toEqual(["opp_good_h1", "opp_good_h2"]);
    expect(p2.reserve).toHaveLength(0);
    expect(state.effectChronicle.items).toHaveLength(0);

    // Empty opponent hand (0 cards total) disables the hand option since empty hand is public knowledge
    p2.hand.splice(0, p2.hand.length);
    const abilities = AbilityLookup.resolveAbilities("-482711692", { card: parables });
    const handAb = abilities.find((a) => a.ability_id === "teaching_in_parables_reserve_hand");
    expect(room.abilityResolver._evaluateAbilityViability(handAb, p1, parables).viable).toBe(false);
  });

  test("Opponent hand manual_controller with 1 eligible evil card reveals opponent hand instead of auto-reserving (Teaching in Parables (GoC) -482711692)", () => {
    const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
    room.broadcastGameLog = jest.fn();
    room.abilityResolver = new AbilityResolver(room);

    const parables = createCard({
      id: "ge_parables_single",
      templateId: "-482711692",
      Name: "Teaching in Parables (GoC)",
      Type: "GE",
      Alignment: "Good",
      Class: "Territory",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.TERRITORY,
    });
    const oppGood = createCard({
      id: "opp_hand_good",
      Name: "Good Hero",
      Type: "Hero",
      Alignment: "Good",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.HAND,
    });
    const oppEvilNonDom = createCard({
      id: "opp_hand_evil",
      Name: "Philistine Soldier",
      Type: "Evil Character",
      Alignment: "Evil",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.HAND,
    });
    const oppEvilDom = createCard({
      id: "opp_hand_evil_dom",
      Name: "Falling Away",
      Type: "Dominant",
      Alignment: "Evil",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.HAND,
    });
    [parables, oppGood, oppEvilNonDom, oppEvilDom].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(parables);
    p2.hand.push(oppGood, oppEvilNonDom, oppEvilDom);

    EffectChronicleService.enqueueCards(
      room,
      [{ card: parables, abilityId: "teaching_in_parables_reserve_hand", isOptional: false }],
      "p1",
      ActionType.PLAY_GOOD_ENHANCEMENT,
      { autoExecute: true }
    );

    // Must NOT auto-reserve without showing opponent's hand
    expect(p2.reserve).toHaveLength(0);
    expect(p2.hand.map((c) => c.id)).toEqual(["opp_hand_good", "opp_hand_evil", "opp_hand_evil_dom"]);

    const targetPrompt = room.clients[0].send.mock.calls
      .filter(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION)
      .pop();
    expect(targetPrompt).toBeTruthy();
    expect(targetPrompt[1]).toEqual(
      expect.objectContaining({
        revealOpponentHand: true,
        isPileTarget: true,
        targetZone: ZONES.HAND,
        eligibleCardIds: ["opp_hand_evil"],
        minTargets: 1,
        maxTargets: 1,
      })
    );
    expect(targetPrompt[1].pileCards.map((c) => c.id)).toEqual(["opp_hand_good", "opp_hand_evil", "opp_hand_evil_dom"]);

    const itemId = state.effectChronicle.items[0].id;
    const selectCmd = new SelectTargetCommand(room, room.clients[0]);
    selectCmd.execute({
      itemId,
      abilityId: "teaching_in_parables_reserve_hand",
      selectedCardIds: ["opp_hand_evil"],
    });

    expect(p2.reserve.map((c) => c.id)).toEqual(["opp_hand_evil"]);
    expect(p2.hand.map((c) => c.id)).toEqual(["opp_hand_good", "opp_hand_evil_dom"]);
  });

  test("Step-level condition and prior opponent-hand reveal prevent duplicate prompt on 0 matches (Spies at Ai -1358703878)", () => {
    room.broadcastGameLog = jest.fn();
    room.abilityResolver = new AbilityResolver(room);

    const spies = createCard({
      id: "hero_spies",
      templateId: "-1358703878",
      Name: "Spies at Ai",
      Type: "Hero",
      Alignment: "Good",
      Brigade: "Gold",
      Class: "Warrior",
      IsCharacter: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const oh1 = createCard({ id: "oh_1", Name: "Good 1", Type: "Hero", Alignment: "Good", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
    const oh2 = createCard({ id: "oh_2", Name: "Evil 2", Type: "EE", Alignment: "Evil", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
    [spies, oh1, oh2].forEach((c) => room.cardLookup.set(c.id, c));
    state.battlefield.push(spies);
    p2.hand.push(oh1, oh2);

    // 1. Opponent has only 2 cards (< 3): Step 1 reveals hand, Step 2 condition (>= 3) skips take after dismiss
    EffectChronicleService.enqueueCards(
      room,
      [{ card: spies, abilityId: "spies_at_ai_reveal_and_take", isOptional: false }],
      "p1",
      ActionType.RESCUE_ATTEMPT,
      { autoExecute: true }
    );
    expect(state.revealedCards.map((c) => c.id)).toEqual(["oh_1", "oh_2"]);
    const item1 = state.effectChronicle.items[0];
    new SelectTargetCommand(room, room.clients[0]).execute({
      itemId: item1.id,
      abilityId: "spies_at_ai_reveal_and_take",
      cancelled: true,
    });
    expect(state.revealedCards).toHaveLength(0);
    expect(p1.hand).toHaveLength(0);
    expect(p2.hand.map((c) => c.id)).toEqual(["oh_1", "oh_2"]);
    expect(state.effectChronicle.items).toHaveLength(0);

    // 2. Opponent has 3 Good cards (>= 3, 0 Evil): Step 1 reveals all 3; after dismiss Step 2 completes without duplicate reveal
    oh2.Alignment = "Good";
    oh2.Type = "Hero";
    const oh3 = createCard({ id: "oh_3", Name: "Good 3", Type: "GE", Alignment: "Good", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
    room.cardLookup.set(oh3.id, oh3);
    p2.hand.push(oh3);
    room.clients[0].send.mockClear();

    EffectChronicleService.enqueueCards(
      room,
      [{ card: spies, abilityId: "spies_at_ai_reveal_and_take", isOptional: false }],
      "p1",
      ActionType.RESCUE_ATTEMPT,
      { autoExecute: true }
    );
    expect(state.revealedCards.map((c) => c.id)).toEqual(["oh_1", "oh_2", "oh_3"]);
    const item2 = state.effectChronicle.items[0];
    new SelectTargetCommand(room, room.clients[0]).execute({
      itemId: item2.id,
      abilityId: "spies_at_ai_reveal_and_take",
      cancelled: true,
    });
    expect(state.revealedCards).toHaveLength(0);
    expect(p1.hand).toHaveLength(0);
    expect(state.effectChronicle.items).toHaveLength(0);
    const targetPrompts = room.clients[0].send.mock.calls.filter(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
    expect(targetPrompts).toHaveLength(1);
  });

  test("Single-Player Bot reveal pauses and sends read-only reveal inspect dialog to Human player until dismissed", () => {
    room.isBotMatch = true;
    room.state.isBotMatch = true;
    room.botSessionId = "p1";
    room.humanSessionId = "p2";
    room.broadcastGameLog = jest.fn();
    room.abilityResolver = new AbilityResolver(room);

    // Bot (p1) plays Hannah (1138085385): reveal opponent's (human p2) hand, then draw X
    const hannah = createCard({
      id: "bot_hannah_1",
      templateId: "1138085385",
      Name: "Hannah",
      Type: "Hero",
      Alignment: "Good",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const botDeckCard = createCard({
      id: "bot_d1",
      Name: "Bot Drawn Card",
      Type: "Hero",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.DECK,
    });
    const humanEvilCard = createCard({
      id: "human_h1",
      Name: "Human Evil Card",
      Type: "Evil Character",
      Alignment: "Evil",
      Brigade: "Black",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.HAND,
    });
    [hannah, botDeckCard, humanEvilCard].forEach((c) => room.cardLookup.set(c.id, c));
    p1.battlefield.push(hannah);
    p1.deck.push(botDeckCard);
    p2.hand.push(humanEvilCard);

    EffectChronicleService.enqueueCards(room, [hannah], "p1", ActionType.ACTIVATE_ABILITY, {
      autoExecute: false,
      abilityId: "reveal_hand_draw",
    });
    const item = state.effectChronicle.items[0];
    const execRes = EffectChronicleService.executeItem(room, room.clients[0], item.id, {
      accepted: true,
      _isInteractiveRoot: true,
    });

    // Bot must pause; Human (p2) receives the reveal dialog and holds Chronicle priority
    expect(execRes.awaitingTargetSelection).toBe(true);
    expect(state.revealedCards.map((c) => c.id)).toEqual(["human_h1"]);
    expect(state.effectChronicle.priorityPlayerId).toBe("p2");
    expect(p1.hand).toHaveLength(0);

    const botPrompts = room.clients[0].send.mock.calls.filter(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
    const humanPrompts = room.clients[1].send.mock.calls.filter(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
    expect(botPrompts).toHaveLength(0);
    expect(humanPrompts).toHaveLength(1);
    expect(humanPrompts[0][1]).toMatchObject({
      itemId: item.id,
      isPileTarget: true,
      minTargets: 0,
      maxTargets: 0,
      canCancel: true,
      pileCards: [expect.objectContaining({ id: "human_h1" })],
    });

    // Human clicks OK / Close -> sends SELECT_TARGET (cancelled: true) -> Bot resumes and draws 1
    new SelectTargetCommand(room, room.clients[1]).execute({
      itemId: item.id,
      abilityId: "reveal_hand_draw",
      cancelled: true,
    });

    expect(state.revealedCards).toHaveLength(0);
    expect(p1.hand.map((c) => c.id)).toEqual(["bot_d1"]);
    expect(state.effectChronicle.items).toHaveLength(0);
  });

  test("Reveal hand (creates_context_scope) -> discard top X of opponent deck by revealed brigades preserves target.scope=['deck'] and leaves opponent hand untouched (Queen Tahpenes [2024 - Seasonal] 1342529542)", () => {
    room.broadcastGameLog = jest.fn();
    room.abilityResolver = new AbilityResolver(room);

    const tahpenes = createCard({
      id: "tahpenes_1",
      templateId: "1342529542",
      Name: "Queen Tahpenes [2024 - Seasonal]",
      Type: "Evil Character",
      Alignment: "Evil",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const oh1 = createCard({ id: "qt_h1", Name: "Opp Hand 1", Type: "Hero", Alignment: "Good", Brigade: "Blue", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
    const oh2 = createCard({ id: "qt_h2", Name: "Opp Hand 2", Type: "Hero", Alignment: "Good", Brigade: "Gold", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
    const oh3 = createCard({ id: "qt_h3", Name: "Opp Hand 3", Type: "GE", Alignment: "Good", Brigade: "Blue", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
    const od1 = createCard({ id: "qt_d1", Name: "Opp Deck 1", Type: "Hero", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.DECK });
    const od2 = createCard({ id: "qt_d2", Name: "Opp Deck 2", Type: "Hero", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.DECK });
    const od3 = createCard({ id: "qt_d3", Name: "Opp Deck 3", Type: "Hero", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.DECK });
    const od4 = createCard({ id: "qt_d4", Name: "Opp Deck 4", Type: "Hero", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.DECK });
    [tahpenes, oh1, oh2, oh3, od1, od2, od3, od4].forEach((c) => room.cardLookup.set(c.id, c));
    state.battlefield.push(tahpenes);
    p2.hand.push(oh1, oh2, oh3);
    p2.deck.push(od1, od2, od3, od4);

    EffectChronicleService.enqueueCards(room, [tahpenes], "p1", ActionType.BLOCK_RESCUE, {
      autoExecute: false,
      abilityId: "queen_tahpenes_reveal_discard_hand",
    });
    const item = state.effectChronicle.items[0];
    const execRes = EffectChronicleService.executeItem(room, room.clients[0], item.id, {
      accepted: true,
      _isInteractiveRoot: true,
    });

    // Step 1 reveals opponent's hand and pauses for inspection without discarding yet
    expect(execRes.awaitingTargetSelection).toBe(true);
    expect(state.revealedCards.map((c) => c.id)).toEqual(["qt_h1", "qt_h2", "qt_h3"]);
    expect(p2.hand.map((c) => c.id)).toEqual(["qt_h1", "qt_h2", "qt_h3"]);
    expect(p2.deck.map((c) => c.id)).toEqual(["qt_d1", "qt_d2", "qt_d3", "qt_d4"]);
    expect(p2.discard).toHaveLength(0);

    // Dismissing the reveal dialog executes Step 2: discards exactly X = 2 (Blue + Gold) top cards from opponent's DECK
    const dismissCmd = new SelectTargetCommand(room, room.clients[0]);
    dismissCmd.execute({ itemId: item.id, abilityId: "queen_tahpenes_reveal_discard_hand", cancelled: true });

    expect(state.revealedCards).toHaveLength(0);
    expect(p2.discard.map((c) => c.id)).toEqual(["qt_d1", "qt_d2"]);
    expect(p2.deck.map((c) => c.id)).toEqual(["qt_d3", "qt_d4"]);
    expect(p2.hand.map((c) => c.id)).toEqual(["qt_h1", "qt_h2", "qt_h3"]);
    expect(state.effectChronicle.items).toHaveLength(0);
  });

  test("Assyrian Invaders (726862362): manual_controller take from opponent reserve_pile in choice_group presents opponent reserve face-up even with 1 card", () => {
    const assyrianInvaders = createCard({
      id: "ai_1",
      templateId: "726862362",
      Name: "Assyrian Invaders",
      Type: "Evil Character",
      Alignment: "Evil",
      Brigade: "Gray",
      IsCharacter: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const oppResCard = createCard({
      id: "opp_res_1",
      Name: "Opponent Reserve Hero",
      Type: "Hero",
      Alignment: "Good",
      Brigade: "Blue",
      IsCharacter: true,
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.RESERVE,
    });
    [assyrianInvaders, oppResCard].forEach((c) => room.cardLookup.set(c.id, c));
    state.battlefield.push(assyrianInvaders);
    p2.reserve.push(oppResCard);

    const resolver = new AbilityResolver(room);
    const item = {
      id: "chron_ai_1",
      cardId: assyrianInvaders.id,
      controllerId: "p1",
      title: assyrianInvaders.Name,
      actionType: ActionType.BLOCK_RESCUE,
    };

    // 1. Initial resolution prompts the choice_group options
    const choicePromptRes = resolver.resolve(item, {});
    expect(choicePromptRes.handled).toBe(true);
    expect(choicePromptRes.awaitingConfirmation).toBe(true);
    expect(room.clients[0].send).toHaveBeenCalledWith(
      AST_MESSAGES.REQUEST_OPTIONAL_ABILITY,
      expect.objectContaining({
        cardId: assyrianInvaders.id,
        action: "choose",
      }),
    );

    room.clients[0].send.mockClear();

    // 2. Choosing take_card_from_opponent_reserve MUST open face-up card selection UI (never auto-take even with 1 card)
    const selectPromptRes = resolver.resolve(item, {
      accepted: true,
      chosenAbilityId: "take_card_from_opponent_reserve",
    });
    expect(selectPromptRes.handled).toBe(true);
    expect(selectPromptRes.awaitingTargetSelection).toBe(true);
    expect(p2.reserve.map((c) => c.id)).toEqual(["opp_res_1"]);
    expect(p1.hand).toHaveLength(0);

    expect(room.clients[0].send).toHaveBeenCalledWith(
      AST_MESSAGES.REQUEST_TARGET_SELECTION,
      expect.objectContaining({
        abilityId: "take_card_from_opponent_reserve",
        targetType: "card",
        targetZone: ZONES.RESERVE,
        isPileTarget: true,
        eligibleCardIds: ["opp_res_1"],
        pileCards: expect.arrayContaining([
          expect.objectContaining({
            id: "opp_res_1",
            Name: "Opponent Reserve Hero",
          }),
        ]),
      }),
    );

    // 3. Submitting the selected card moves it from opponent's reserve to controller's hand
    const execRes = resolver.resolve(item, {
      accepted: true,
      chosenAbilityId: "take_card_from_opponent_reserve",
      targetCardIds: ["opp_res_1"],
    });
    expect(execRes.handled).toBe(true);
    expect(p2.reserve).toHaveLength(0);
    expect(p1.hand.map((c) => c.id)).toEqual(["opp_res_1"]);
  });
});

// server/tests/battleTriggerAst.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { MoveCardCommand } = require("../src/commands/MoveCardCommand");
const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
const { AbilityResolver } = require("../src/ast/AbilityResolver");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");
const { AST_MESSAGES } = require("../../shared/astConstants");
const { CHRONICLE_STATUS } = require("../../shared/effectChronicleConstants");
const { ActionType } = require("../../shared/actions");

describe("Phase 3: Battlefield & Combat Triggers (Battle Primitives)", () => {
  let room;
  let state;
  let player1;
  let player2;
  let client1;
  let client2;
  let sentMessages1;
  let sentMessages2;

  beforeEach(() => {
    state = new RoomState();

    player1 = Object.assign(new PlayerState(), { sessionId: "p1", name: "Hero Player" });
    player2 = Object.assign(new PlayerState(), { sessionId: "p2", name: "Defending Player" });
    state.players.set("p1", player1);
    state.players.set("p2", player2);
    state.activePlayer = "p1";
    state.currentPhase = PHASES.BATTLE;

    sentMessages1 = [];
    sentMessages2 = [];
    client1 = { sessionId: "p1", send: jest.fn((m, p) => sentMessages1.push({ msgType: m, payload: p })) };
    client2 = { sessionId: "p2", send: jest.fn((m, p) => sentMessages2.push({ msgType: m, payload: p })) };

    room = {
      roomId: "battle-room-1",
      state,
      clients: [client1, client2],
      cardLookup: new Map(),
      broadcastGameLog: jest.fn(),
      broadcast: jest.fn(),
    };
    room.abilityResolver = new AbilityResolver(room);
  });

  function createCard(id, templateId, name, zone, ownerId, extra = {}) {
    const card = Object.assign(new Card(), {
      id, templateId, Name: name, ImageFile: `${templateId}_art`,
      zone, ownerId, originalOwnerId: ownerId, controllerId: ownerId,
    }, extra);

    room.cardLookup.set(id, card);
    if (zone === ZONES.BATTLEFIELD) {
      state.battlefield.push(card);
    } else {
      const p = state.players.get(ownerId);
      if (p && p[zone]) p[zone].push(card);
    }
    return card;
  }

  test("1. Blocking with Egyptian Horsemen triggers BLOCK_RESCUE and requests optional ability prompt", () => {
    // Setup player 2's deck and Egyptian Horsemen in Territory
    createCard("c_hero_test1", "hero_t1", "Attacking Hero", ZONES.BATTLEFIELD, "p1", {
      Type: "Hero", Alignment: "Good", IsCharacter: true, Brigade: "Silver",
    });
    createCard("deck_ec1", "101", "Evil Deck 1", ZONES.DECK, "p2");
    createCard("deck_ec2", "102", "Evil Deck 2", ZONES.DECK, "p2");
    const horsemen = createCard("c_horse", "2041723113", "Egyptian Horsemen (1st Print - K)", ZONES.TERRITORY, "p2", {
      Type: "Evil Character",
      Alignment: "Evil",
      IsCharacter: true,
    });

    expect(player2.hand.length).toBe(0);
    expect(player2.deck.length).toBe(2);

    // Defending player blocks by moving Egyptian Horsemen into Battlefield
    const moveCmd = new MoveCardCommand(room, client2);
    moveCmd.execute({
      from: ZONES.TERRITORY,
      to: ZONES.BATTLEFIELD,
      cardId: horsemen.id,
    });

    // Card is on the battlefield (along with attacking hero)
    expect(horsemen.zone).toBe(ZONES.BATTLEFIELD);
    expect(state.battlefield.length).toBe(2);

    // Enqueued into Effect Chronicle with actionType BLOCK_RESCUE
    expect(state.effectChronicle.items.length).toBe(1);
    const item = state.effectChronicle.items[0];
    expect(item.actionType).toBe(ActionType.BLOCK_RESCUE);
    expect(item.cardId).toBe(horsemen.id);
    expect(item.isOptional).toBe(true);

    // Client 2 (defending player) received the optional ability prompt
    expect(client2.send).toHaveBeenCalledWith(
      AST_MESSAGES.REQUEST_OPTIONAL_ABILITY,
      expect.objectContaining({
        abilityId: "ab_1_draw",
        itemId: item.id,
        cardId: horsemen.id,
        cardTitle: expect.stringContaining("Egyptian Horsemen"),
        promptText: "Draw 2 cards?",
      })
    );

    // Defending player accepts prompt -> draws 2 cards
    const optCmd = new RespondOptionalAbilityCommand(room, client2);
    optCmd.execute({ itemId: item.id, accepted: true });

    expect(player2.deck.length).toBe(0);
    expect(player2.hand.length).toBe(2);
    expect(state.effectChronicle.items.length).toBe(0);
    expect(state.effectChronicle.history.length).toBe(1);
    expect(state.effectChronicle.history[0].status).toBe(CHRONICLE_STATUS.COMPLETED);
    expect(room.broadcastGameLog).toHaveBeenCalledWith(
      expect.stringContaining("Defending Player draws 2 card(s)")
    );
  });

  test("2. Declining Egyptian Horsemen block trigger passes without drawing", () => {
    createCard("c_hero_test2", "hero_t2", "Attacking Hero", ZONES.BATTLEFIELD, "p1", {
      Type: "Hero", Alignment: "Good", IsCharacter: true, Brigade: "Silver",
    });
    createCard("deck_ec1", "101", "Evil Deck 1", ZONES.DECK, "p2");
    const horsemen = createCard("c_horse", "2041723113", "Egyptian Horsemen", ZONES.HAND, "p2", {
      Type: "Evil Character",
      Alignment: "Evil",
      IsCharacter: true,
    });

    const moveCmd = new MoveCardCommand(room, client2);
    moveCmd.execute({
      from: ZONES.HAND,
      to: ZONES.BATTLEFIELD,
      cardId: horsemen.id,
    });

    expect(state.effectChronicle.items.length).toBe(1);
    const item = state.effectChronicle.items[0];

    // Defending player declines prompt
    const optCmd = new RespondOptionalAbilityCommand(room, client2);
    optCmd.execute({ itemId: item.id, accepted: false });

    expect(player2.deck.length).toBe(1);
    expect(player2.hand.length).toBe(0);
    expect(state.effectChronicle.items.length).toBe(0);
    expect(state.effectChronicle.history.length).toBe(1);
    expect(state.effectChronicle.history[0].status).toBe(CHRONICLE_STATUS.PASSED);
  });

  test("3. Graceful Fallback: Character without AST entry moves to battlefield without hard-fail", () => {
    const vanillaHero = createCard("v_hero", "9999999", "Vanilla Hero", ZONES.TERRITORY, "p1", {
      Type: "Hero",
      Alignment: "Good",
      IsCharacter: true,
    });

    const moveCmd = new MoveCardCommand(room, client1);
    expect(() => {
      moveCmd.execute({
        from: ZONES.TERRITORY,
        to: ZONES.BATTLEFIELD,
        cardId: vanillaHero.id,
      });
    }).not.toThrow();

    // Card placed on battlefield cleanly
    expect(vanillaHero.zone).toBe(ZONES.BATTLEFIELD);
    expect(state.battlefield.length).toBe(1);
    // No chronicle items or errors created
    expect(state.effectChronicle.items.length).toBe(0);
  });

  test("4. Moving within Battlefield does not re-trigger battle entrance triggers", () => {
    const horsemen = createCard("c_horse_in_battle", "2041723113", "Egyptian Horsemen", ZONES.BATTLEFIELD, "p2", {
      Type: "Evil Character",
      Alignment: "Evil",
      IsCharacter: true,
    });

    const moveCmd = new MoveCardCommand(room, client2);
    moveCmd.execute({
      from: ZONES.BATTLEFIELD,
      to: ZONES.BATTLEFIELD,
      cardId: horsemen.id,
      coords: { x: 500, y: 300 },
    });

    // No chronicle triggers on intra-zone position update
    expect(state.effectChronicle.items.length).toBe(0);
  });

  test("5. Star abilities NEVER trigger when character enters battlefield", () => {
    AbilityLookup._loadData()["star_hero_test"] = {
      card_id: "star_hero_test",
      card_name: "Star Hero",
      sides: {
        shared: {
          abilities: [
            {
              ability_id: "star_draw_cards",
              activation_mode: "immediate",
              effects: [{ action: "draw" }],
            },
          ],
        },
      },
    };

    const starHero = createCard("sh_enter", "star_hero_test", "Star Hero", ZONES.TERRITORY, "p1", {
      Type: "Hero",
      Alignment: "Good",
      IsCharacter: true,
      IsStarCard: true,
    });

    const moveCmd = new MoveCardCommand(room, client1);
    moveCmd.execute({
      from: ZONES.TERRITORY,
      to: ZONES.BATTLEFIELD,
      cardId: starHero.id,
    });

    expect(starHero.zone).toBe(ZONES.BATTLEFIELD);
    expect(state.effectChronicle.items.length).toBe(0);
  });

  it("never triggers Amminadab Star discard ability on rescue attempt entry", () => {
    const amminadab = createCard("ammi_1", "-622696180", "Amminadab", ZONES.TERRITORY, "p1", {
      Type: "Hero", Alignment: "Good", IsCharacter: true, IsStarCard: true,
    });
    const moveCmd = new MoveCardCommand(room, client1);
    moveCmd.execute({ from: ZONES.TERRITORY, to: ZONES.BATTLEFIELD, cardId: amminadab.id });
    expect(amminadab.zone).toBe(ZONES.BATTLEFIELD);
    const hasDiscard = state.effectChronicle.items.some((i) => i.abilityId === "ab_1_discard");
    expect(hasDiscard).toBe(false);
  });

  test("6. Playing Good Enhancement in battle triggers PLAY_GOOD_ENHANCEMENT and executes AST Draw", () => {
    createCard("c_hero_active", "hero_active_1", "Active Hero", ZONES.BATTLEFIELD, "p1", {
      Type: "Hero", Alignment: "Good", IsCharacter: true, Brigade: "Silver",
    });

    AbilityLookup._loadData()["ge_ast_draw"] = {
      card_id: "ge_ast_draw",
      card_name: "Good Enhancement Draw",
      sides: {
        top: {
          abilities: [
            {
              ability_id: "ab_ge_draw",
              activation_mode: "immediate",
              is_optional: true,
              conditions: [],
              effects: [{ action: "draw", target: { count: { fixed_value: 2 } } }],
            },
          ],
        },
      },
    };
    createCard("d_p1_1", "d1", "Deck 1", ZONES.DECK, "p1");
    createCard("d_p1_2", "d2", "Deck 2", ZONES.DECK, "p1");

    const goodEnh = createCard("ge_card_1", "ge_ast_draw", "Good Enhancement Draw", ZONES.HAND, "p1", {
      Type: "Good Enhancement", Alignment: "Good", IsEnhancement: true, Brigade: "Silver",
      SpecialAbility: "You may draw 2 cards.",
    });

    state.battle.initiativePlayerId = "p1";
    const moveCmd = new MoveCardCommand(room, client1);
    moveCmd.execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: goodEnh.id });

    expect(goodEnh.zone).toBe(ZONES.BATTLEFIELD);
    expect(state.effectChronicle.items.length).toBe(1);
    const item = state.effectChronicle.items[0];
    expect(item.actionType).toBe(ActionType.PLAY_GOOD_ENHANCEMENT);
    expect(item.cardId).toBe(goodEnh.id);

    const optCmd = new RespondOptionalAbilityCommand(room, client1);
    optCmd.execute({ itemId: item.id, accepted: true });

    expect(player1.hand.length).toBe(2);
    expect(player1.deck.length).toBe(0);
    expect(state.effectChronicle.items.length).toBe(0);
  });

  test("7. Playing Evil Enhancement in battle triggers PLAY_EVIL_ENHANCEMENT and tabletop fallback", () => {
    createCard("c_ec_blocker", "ec_blocker_1", "Blocking EC", ZONES.BATTLEFIELD, "p2", {
      Type: "Evil Character", Alignment: "Evil", IsCharacter: true, Brigade: "Pale Green",
    });

    const evilEnh = createCard("ee_card_1", "ee_tt_test", "Evil Tabletop Enhancement", ZONES.HAND, "p2", {
      Type: "Evil Enhancement", Alignment: "Evil", IsEnhancement: true, Brigade: "Pale Green",
      SpecialAbility: "Discard all Heroes in battle.",
    });

    state.battle.initiativePlayerId = "p2";
    const moveCmd = new MoveCardCommand(room, client2);
    moveCmd.execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: evilEnh.id });

    expect(evilEnh.zone).toBe(ZONES.BATTLEFIELD);
    expect(state.effectChronicle.items.length).toBe(1);
    const item = state.effectChronicle.items[0];
    expect(item.actionType).toBe(ActionType.PLAY_EVIL_ENHANCEMENT);
    expect(item.cardId).toBe(evilEnh.id);
    expect(item.isOptional).toBe(true);

    const optCmd = new RespondOptionalAbilityCommand(room, client2);
    optCmd.execute({ itemId: item.id, accepted: true });

    expect(state.effectChronicle.items.length).toBe(0);
    expect(state.effectChronicle.history.length).toBe(1);
    expect(state.effectChronicle.history[0].status).toBe(CHRONICLE_STATUS.COMPLETED);
    expect(room.broadcastGameLog).toHaveBeenCalledWith(
      expect.stringContaining("Defending Player activates {{ee_tt_test|Evil Tabletop Enhancement}}")
    );
  });

  test("8. Blocking with 1980697983 The Babylonian Merchants does NOT fire reactive on_search capture ability", () => {
    createCard("h_human_1", "hero_human_1", "Moses", ZONES.BATTLEFIELD, "p1", {
      Type: "Hero",
      Alignment: "Good",
      IsCharacter: true,
      IsHuman: true,
      Strength: "9",
      Toughness: "9",
      ORDIR: ["Human"],
    });

    const merchants = createCard("ec_merch", "1980697983", "The Babylonian Merchants", ZONES.TERRITORY, "p2", {
      Type: "Evil Character",
      Alignment: "Evil",
      IsCharacter: true,
      IsHuman: true,
      Strength: "2",
      Toughness: "8",
      SpecialAbility:
        "Babylonian. Unity: Evil Characters (Babylonian). If an opponent uses a search ability, you may capture their human to a Land of Bondage. While in battle, if opponent plays an Enhancement, you may take a crimson Enhancement from Reserve.",
    });

    const moveCmd = new MoveCardCommand(room, client2);
    moveCmd.execute({
      from: ZONES.TERRITORY,
      to: ZONES.BATTLEFIELD,
      cardId: merchants.id,
    });

    expect(merchants.zone).toBe(ZONES.BATTLEFIELD);
    expect(state.effectChronicle.items.length).toBe(0);
    expect(client2.send).not.toHaveBeenCalledWith(
      AST_MESSAGES.REQUEST_OPTIONAL_ABILITY,
      expect.anything()
    );

    // Defense-in-depth: AbilityResolver never falls back to abilities[0] (on_search) on an empty-abilityId BLOCK_RESCUE item
    const directRes = room.abilityResolver.resolve({
      id: "stray_merch_item",
      cardId: merchants.id,
      controllerId: "p2",
      actionType: ActionType.BLOCK_RESCUE,
      abilityId: "",
      isOptional: true,
    });
    expect(directRes.handled).toBe(false);
    expect(client2.send).not.toHaveBeenCalledWith(
      AST_MESSAGES.REQUEST_OPTIONAL_ABILITY,
      expect.anything()
    );
  });

  test("9. Battle-scoped delayed interceptor: Jairus' Daughter (GoC) (1988346583) topdecks self and tosses the next evil Enhancement played this battle", () => {
    const { BattleNextCardInterceptorService } = require("../src/services/BattleNextCardInterceptorService");
    const { BattleService } = require("../src/services/BattleService");

    // 1. Jairus' Daughter enters battle (no Evil Enhancement in battle yet!)
    const jairusDaughter = createCard("h_jairus", "1988346583", "Jairus' Daughter (GoC)", ZONES.TERRITORY, "p1", {
      Type: "Hero",
      Alignment: "Good",
      Brigade: "Clay",
      IsCharacter: true,
      Strength: "2",
      Toughness: "2",
      SpecialAbility: "You may topdeck this Hero to toss the next evil Enhancement played this battle.",
    });

    const attackCmd = new MoveCardCommand(room, client1);
    attackCmd.execute({
      from: ZONES.TERRITORY,
      to: ZONES.BATTLEFIELD,
      cardId: jairusDaughter.id,
    });

    // Optional ability prompt opens (NOT skipped with "Skipped (no cost/target)")
    expect(state.effectChronicle.items.length).toBeGreaterThanOrEqual(1);
    const jairusItem = state.effectChronicle.items[0];
    expect(jairusItem.cardId).toBe(jairusDaughter.id);

    // 2. Player accepts optional ability -> topdecks Jairus' Daughter and registers battle interceptor
    const optCmd = new RespondOptionalAbilityCommand(room, client1);
    optCmd.execute({ itemId: jairusItem.id, accepted: true });

    expect(room.cardLookup.get(jairusDaughter.id).zone).toBe(ZONES.DECK);
    expect(BattleNextCardInterceptorService.getActiveInterceptors(room)).toHaveLength(1);

    // 3. Another Hero is in battle and opponent blocks with an Evil Character (should NOT trigger the evil Enhancement interceptor)
    createCard("h_ally_jd", "hero_ally_jd", "Peter", ZONES.BATTLEFIELD, "p1", {
      Type: "Hero",
      Alignment: "Good",
      Brigade: "Blue",
      IsCharacter: true,
      Strength: "5",
      Toughness: "5",
    });
    const blocker = createCard("ec_block_jd", "ec_plain", "Pharisee", ZONES.TERRITORY, "p2", {
      Type: "Evil Character",
      Alignment: "Evil",
      Brigade: "Black",
      IsCharacter: true,
      Strength: "6",
      Toughness: "6",
    });
    const blockCmd = new MoveCardCommand(room, client2);
    blockCmd.execute({
      from: ZONES.TERRITORY,
      to: ZONES.BATTLEFIELD,
      cardId: blocker.id,
    });
    expect(room.cardLookup.get(blocker.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(BattleNextCardInterceptorService.getActiveInterceptors(room)).toHaveLength(1);

    // 4. Opponent plays an Evil Enhancement into battle -> automatically tossed to Discard!
    state.battle.initiativePlayerId = "p2";
    const evilEnh = createCard("ee_next_1", "ee_plain_1", "Wickedness", ZONES.HAND, "p2", {
      Type: "EE",
      Alignment: "Evil",
      Brigade: "Black",
      IsEnhancement: true,
      Strength: "3",
      Toughness: "3",
    });
    const playEeCmd = new MoveCardCommand(room, client2);
    playEeCmd.execute({
      from: ZONES.HAND,
      to: ZONES.BATTLEFIELD,
      cardId: evilEnh.id,
    });

    expect(room.cardLookup.get(evilEnh.id).zone).toBe(ZONES.DISCARD);
    expect(BattleNextCardInterceptorService.getActiveInterceptors(room)).toHaveLength(0);

    // 5. A second Evil Enhancement played later in the same battle is NOT tossed
    state.battle.initiativePlayerId = "p2";
    const secondEvilEnh = createCard("ee_next_2", "ee_plain_2", "Second Strike", ZONES.HAND, "p2", {
      Type: "EE",
      Alignment: "Evil",
      Brigade: "Black",
      IsEnhancement: true,
      Strength: "2",
      Toughness: "2",
    });
    const playEe2Cmd = new MoveCardCommand(room, client2);
    playEe2Cmd.execute({
      from: ZONES.HAND,
      to: ZONES.BATTLEFIELD,
      cardId: secondEvilEnh.id,
    });
    expect(room.cardLookup.get(secondEvilEnh.id).zone).toBe(ZONES.BATTLEFIELD);

    // 6. Battle end cleans up any remaining interceptors
    BattleService.reset(room);
    expect(BattleNextCardInterceptorService.getActiveInterceptors(room)).toHaveLength(0);
  });
});


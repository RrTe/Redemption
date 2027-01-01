// server/tests/dominantPlaceAndUpkeep.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { MoveCardCommand } = require("../src/commands/MoveCardCommand");
const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
const { AbilityResolver } = require("../src/ast/AbilityResolver");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const { PhaseTransitionService } = require("../src/services/PhaseTransitionService");
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");
const { AST_MESSAGES } = require("../../shared/astConstants");

function createRoom(initialPhase = PHASES.UPKEEP) {
  const state = new RoomState();
  state.currentPhase = initialPhase;
  state.activePlayer = "p1";
  state.round = 1;

  const p1 = Object.assign(new PlayerState(), { sessionId: "p1", name: "Alice" });
  const p2 = Object.assign(new PlayerState(), { sessionId: "p2", name: "Bob" });
  state.players.set("p1", p1);
  state.players.set("p2", p2);

  const sentP1 = [];
  const sentP2 = [];
  const client1 = { sessionId: "p1", send: jest.fn((t, payload) => sentP1.push({ t, payload })) };
  const client2 = { sessionId: "p2", send: jest.fn((t, payload) => sentP2.push({ t, payload })) };

  const room = {
    roomId: "test-three-woes-room",
    state,
    clients: [client1, client2],
    cardLookup: new Map(),
    broadcastGameLog: jest.fn(),
    broadcast: jest.fn(),
  };
  room.abilityResolver = new AbilityResolver(room);

  function addCard(id, templateId, name, zone, ownerId, extra = {}) {
    const card = Object.assign(
      new Card(),
      {
        id,
        templateId,
        Name: name,
        zone,
        ownerId,
        originalOwnerId: ownerId,
        controllerId: ownerId,
      },
      extra,
    );
    room.cardLookup.set(id, card);
    const owner = state.players.get(ownerId);
    if (zone === ZONES.BATTLEFIELD) {
      state.battlefield.push(card);
    } else if (owner && owner[zone]) {
      owner[zone].push(card);
    }
    return card;
  }

  return { room, state, p1, p2, client1, client2, sentP1, sentP2, addCard };
}

describe("Dominants with action: place (Three Woes RoJ 1038819888)", () => {
  test("stays in Territory after resolution, negates 2 targets when played during own Upkeep, and triggers 1 target on subsequent own Upkeep", () => {
    const { room, state, p1, p2, client1, sentP1, addCard } = createRoom(PHASES.UPKEEP);

    const threeWoes = addCard("dom_three_woes", "1038819888", "Three Woes (RoJ)", ZONES.HAND, "p1", {
      Type: "Dominant",
      Alignment: "Evil",
      SpecialAbility:
        "Place in territory as an Evil Curse. Negate a Good card for one round. During your upkeep, you may negate a Good card for one round.",
    });

    const hero1 = addCard("hero_1", "hero_t1", "Moses", ZONES.TERRITORY, "p2", {
      Type: "Hero",
      Alignment: "Good",
      Brigade: "Blue",
      IsCharacter: true,
    });
    const hero2 = addCard("hero_2", "hero_t2", "David", ZONES.TERRITORY, "p2", {
      Type: "Hero",
      Alignment: "Good",
      Brigade: "Red",
      IsCharacter: true,
    });
    const hero3 = addCard("hero_3", "hero_t3", "Elijah", ZONES.TERRITORY, "p2", {
      Type: "Hero",
      Alignment: "Good",
      Brigade: "Green",
      IsCharacter: true,
    });

    // 1. Play Three Woes from hand to Territory during controller's own Upkeep Phase
    const playCmd = new MoveCardCommand(room, client1);
    playCmd.execute({
      from: ZONES.HAND,
      to: ZONES.TERRITORY,
      cardId: threeWoes.id,
    });

    // Step 1 (place) should have marked Three Woes as placed in Territory and advanced to Step 2 (negate target prompt)
    const liveThreeWoes = room.cardLookup.get(threeWoes.id);
    expect(liveThreeWoes.zone).toBe(ZONES.TERRITORY);
    expect(liveThreeWoes.isPlaced).toBe(true);
    const firstTargetPrompt = sentP1.filter((m) => m.t === AST_MESSAGES.REQUEST_TARGET_SELECTION).pop();
    expect(firstTargetPrompt).toBeDefined();

    // 2. Select first negate target (hero1)
    const sel1 = new SelectTargetCommand(room, client1);
    sel1.execute({
      abilityId: firstTargetPrompt.payload.abilityId,
      itemId: firstTargetPrompt.payload.itemId,
      selectedCardIds: [hero1.id],
    });
    expect(hero1.isNegated).toBe(true);

    // 3. Same-Upkeep triggered optional ability (`three_woes_roj_upkeep_negate`) should now prompt controller
    const upkeepOptPrompt = sentP1.filter((m) => m.t === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY).pop();
    expect(upkeepOptPrompt).toBeDefined();
    expect(upkeepOptPrompt.payload.abilityId).toBe("three_woes_roj_upkeep_negate");

    // Accept the optional upkeep ability -> prompts for second target
    const optResp = new RespondOptionalAbilityCommand(room, client1);
    optResp.execute({
      itemId: upkeepOptPrompt.payload.itemId,
      accepted: true,
    });

    const secondTargetPrompt = sentP1.filter((m) => m.t === AST_MESSAGES.REQUEST_TARGET_SELECTION).pop();
    expect(secondTargetPrompt).toBeDefined();
    expect(secondTargetPrompt.payload.itemId).toBe(upkeepOptPrompt.payload.itemId);

    // Select second negate target (hero2)
    const sel2 = new SelectTargetCommand(room, client1);
    sel2.execute({
      abilityId: secondTargetPrompt.payload.abilityId,
      itemId: secondTargetPrompt.payload.itemId,
      selectedCardIds: [hero2.id],
    });

    // Both targets are negated, Chronicle is finished, and Three Woes MUST remain in Territory (not Discard!)
    expect(hero1.isNegated).toBe(true);
    expect(hero2.isNegated).toBe(true);
    expect(state.effectChronicle.items.length).toBe(0);
    expect(room.cardLookup.get(threeWoes.id).zone).toBe(ZONES.TERRITORY);
    expect(p1.territory.some((c) => c.id === threeWoes.id)).toBe(true);
    expect(p1.discard.some((c) => c.id === threeWoes.id)).toBe(false);

    // 4. Opponent's Upkeep Phase must NOT trigger p1's Three Woes
    sentP1.length = 0;
    state.activePlayer = "p2";
    state.currentPhase = PHASES.UPKEEP;
    PhaseTransitionService._emitPhaseEntryTriggers(room, state, { isNewTurn: false, movedCards: [] });
    expect(sentP1.filter((m) => m.t === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY).length).toBe(0);

    // 5. Controller's NEXT Upkeep Phase triggers Three Woes's optional upkeep negate for 1 target (hero3)
    state.activePlayer = "p1";
    state.round = 2;
    state.currentPhase = PHASES.UPKEEP;
    PhaseTransitionService._emitPhaseEntryTriggers(room, state, { isNewTurn: false, movedCards: [] });

    const nextUpkeepOpt = sentP1.filter((m) => m.t === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY).pop();
    expect(nextUpkeepOpt).toBeDefined();
    expect(nextUpkeepOpt.payload.abilityId).toBe("three_woes_roj_upkeep_negate");

    new RespondOptionalAbilityCommand(room, client1).execute({
      itemId: nextUpkeepOpt.payload.itemId,
      accepted: true,
    });
    const thirdTargetPrompt = sentP1.filter((m) => m.t === AST_MESSAGES.REQUEST_TARGET_SELECTION).pop();
    expect(thirdTargetPrompt).toBeDefined();

    new SelectTargetCommand(room, client1).execute({
      abilityId: thirdTargetPrompt.payload.abilityId,
      itemId: thirdTargetPrompt.payload.itemId,
      selectedCardIds: [hero3.id],
    });
    expect(hero3.isNegated).toBe(true);
    expect(room.cardLookup.get(threeWoes.id).zone).toBe(ZONES.TERRITORY);
    expect(p1.discard.some((c) => c.id === threeWoes.id)).toBe(false);
  });

  test("EffectMutationReverser cleanly reverts placedChanges on Undo", () => {
    const { room, p1, addCard } = createRoom(PHASES.PREP);
    const threeWoes = addCard("dom_undo", "1038819888", "Three Woes (RoJ)", ZONES.TERRITORY, "p1", {
      Type: "Dominant",
      Alignment: "Evil",
      isPlaced: true,
    });

    EffectMutationReverser.revertSnapshot(
      room,
      {
        action: "place",
        placedChanges: [{ cardId: threeWoes.id, prevIsPlaced: false, toZone: ZONES.TERRITORY }],
      },
      p1,
    );

    expect(threeWoes.isPlaced).toBe(false);
  });
});

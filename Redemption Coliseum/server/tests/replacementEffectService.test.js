// server/tests/replacementEffectService.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { AbilityResolver } = require("../src/ast/AbilityResolver");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const { EffectMutationReapplier } = require("../src/ast/EffectMutationReapplier");
const { EffectChronicleService } = require("../src/services/EffectChronicleService");
const { ReplacementEffectService } = require("../src/services/ReplacementEffectService");
const { ReplacementSpecParser } = require("../src/services/ReplacementSpecParser");
const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
const {
  AST_ACTIONS,
  AST_ACTIVATION_MODES,
  AST_MESSAGES,
  AST_SCOPES,
  AST_SELECTION_MODES,
  AST_ZONE_OWNERS,
} = require("../../shared/astConstants");
const { CARD_TYPES, ALIGNMENTS } = require("../../shared/card-constants");
const { PHASES } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");

const PHILISTINE_ARCHER_L_ID = "-990097322";

describe("ReplacementEffectService — instead modifier execution (structured, text-based, target-owner choice, Undo/Reapply)", () => {
  const registeredTemplates = [];
  let room;
  let state;
  let p1;
  let p2;
  let c1;
  let c2;
  let logs;

  const registerTemplate = (templateId, cardType, abilities) => {
    const map = AbilityLookup._loadData();
    map[templateId] = {
      card_id: templateId,
      name: templateId,
      sides: { top: { type: cardType, abilities } },
    };
    registeredTemplates.push(templateId);
  };

  const makeCard = (props) => {
    const card = new Card();
    Object.assign(
      card,
      {
        Strength: "5",
        Toughness: "5",
        Alignment: ALIGNMENTS.GOOD,
        originalOwnerId: props.controllerId || "",
        ...props,
      }
    );
    room.cardLookup.set(card.id, card);
    const owner = state.players.get(card.controllerId);
    if (card.zone === ZONES.BATTLEFIELD) state.battlefield.push(card);
    else if (owner && owner[card.zone]) owner[card.zone].push(card);
    return card;
  };

  const seedDeck = (player, prefix, count = 3) => {
    for (let i = 1; i <= count; i++) {
      makeCard({
        id: `${prefix}_deck_${i}`,
        Name: `${prefix} Deck ${i}`,
        Type: CARD_TYPES.HERO,
        controllerId: player.sessionId,
        originalOwnerId: player.sessionId,
        zone: ZONES.DECK,
      });
    }
  };

  beforeEach(() => {
    logs = [];
    state = new RoomState();
    state.currentPhase = PHASES.BATTLE;
    state.activePlayer = "p1";

    p1 = new PlayerState();
    p1.sessionId = "p1";
    p1.name = "Player 1";
    p2 = new PlayerState();
    p2.sessionId = "p2";
    p2.name = "Player 2";
    state.players.set("p1", p1);
    state.players.set("p2", p2);

    c1 = { sessionId: "p1", send: jest.fn() };
    c2 = { sessionId: "p2", send: jest.fn() };

    room = {
      roomId: "test-repl-room",
      state,
      cardLookup: new Map(),
      clients: [c1, c2],
      broadcast: jest.fn(),
      broadcastGameLog: (msg) => logs.push(msg),
    };
    room.abilityResolver = new AbilityResolver(room);
    seedDeck(p1, "p1", 3);
    seedDeck(p2, "p2", 3);
  });

  afterAll(() => {
    const map = AbilityLookup._loadData();
    for (const id of registeredTemplates) delete map[id];
  });

  test("ReplacementSpecParser parses Philistine Archer text spec strictly and rejects unparsed card titles", () => {
    const archerSpec = ReplacementSpecParser.parseSpec(
      {
        trigger_event: "underdeck a Hero in a territory",
        replace_with_action: "underdeck a good card from hand by Hero's owner",
      },
      { originalAction: AST_ACTIONS.UNDERDECK }
    );
    expect(archerSpec).not.toBeNull();
    expect(archerSpec.actorRole).toBe("target_owner");
    expect(archerSpec.isOptional).toBe(false);
    expect(archerSpec.replaceOriginalTarget).toBe(false);
    expect(archerSpec.trigger).toMatchObject({
      actions: [AST_ACTIONS.UNDERDECK],
      targetType: "hero",
      scope: [AST_SCOPES.TERRITORY],
    });
    expect(archerSpec.effects[0]).toMatchObject({
      action: AST_ACTIONS.UNDERDECK,
      destination: "deck",
      destination_position: "bottom",
      target: {
        selection_mode: AST_SELECTION_MODES.MANUAL_OPPONENT,
        zone_owner: AST_ZONE_OWNERS.CONTROLLER,
        scope: [AST_SCOPES.HAND],
        target_type: "card",
        alignment: "good",
        count: { fixed_value: 1 },
      },
    });

    // Must not mis-parse named card titles as generic "discard a card from hand"
    const namedCardSpec = ReplacementSpecParser.parseSpec(
      {
        trigger_event: "discard all human Heroes",
        replace_with_action: "discard Word of Their Testimony or Blood of the Lamb from hand",
      },
      { originalAction: AST_ACTIONS.DISCARD }
    );
    expect(namedCardSpec).toBeNull();

    // Must ignore self-ability single-verb no-op matching the primary action
    const noopSpec = ReplacementSpecParser.parseSpec(
      { trigger_event: "discard", replace_with_action: "set-aside" },
      { originalAction: AST_ACTIONS.SET_ASIDE }
    );
    expect(noopSpec).toBeNull();
  });

  test("Philistine Archer [L]: owner has 1 matching Good card in hand -> auto-replaces Hero underdeck with hand underdeck, plus Undo & Reapply", () => {
    const archer = makeCard({
      id: "ec_archer_1",
      Name: "Philistine Archer [L]",
      Type: CARD_TYPES.EVIL_CHARACTER,
      Alignment: ALIGNMENTS.EVIL,
      templateId: PHILISTINE_ARCHER_L_ID,
      controllerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const targetHero = makeCard({
      id: "h_p2_terr",
      Name: "David",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
      controllerId: "p2",
      zone: ZONES.TERRITORY,
    });
    const goodHandCard = makeCard({
      id: "ge_p2_hand",
      Name: "Good Blessing",
      Type: CARD_TYPES.GOOD_ENHANCEMENT,
      Alignment: ALIGNMENTS.GOOD,
      controllerId: "p2",
      zone: ZONES.HAND,
    });
    makeCard({
      id: "ee_p2_hand",
      Name: "Evil Plot",
      Type: CARD_TYPES.EVIL_ENHANCEMENT,
      Alignment: ALIGNMENTS.EVIL,
      controllerId: "p2",
      zone: ZONES.HAND,
    });

    EffectChronicleService.enqueueCards(room, [archer], "p1", "BLOCK_RESCUE", {
      abilityId: "egyptian_archer_underdeck_hero",
      autoExecute: true,
      autoExecuteSupported: true,
    });
    const itemId = state.effectChronicle.items[0].id;

    // Accept optional ability on Philistine Archer [L]
    new RespondOptionalAbilityCommand(room, c1).execute({ itemId, accepted: true });
    expect(state.effectChronicle.priorityPlayerId).toBe("p1");

    // P1 selects P2's Hero in territory -> P2 has exactly 1 Good card in hand -> auto-replaced!
    const selectHeroCmd = new SelectTargetCommand(room, c1);
    selectHeroCmd.execute({
      itemId,
      abilityId: "egyptian_archer_underdeck_hero",
      selectedCardIds: [targetHero.id],
    });

    expect(room.cardLookup.get(targetHero.id).zone).toBe(ZONES.TERRITORY);
    expect(room.cardLookup.get(goodHandCard.id).zone).toBe(ZONES.DECK);
    expect(p2.deck[p2.deck.length - 1].id).toBe(goodHandCard.id);
    expect(p2.hand.map((c) => c.id)).toEqual(["ee_p2_hand"]);
    expect(state.effectChronicle.items.length).toBe(0);

    // Undo reverses replacement cleanly: Good card returns to P2's hand, Hero stays in territory
    selectHeroCmd.undo();
    expect(room.cardLookup.get(goodHandCard.id).zone).toBe(ZONES.HAND);
    expect(p2.hand[0].id).toBe(goodHandCard.id);
    expect(room.cardLookup.get(targetHero.id).zone).toBe(ZONES.TERRITORY);
    expect(state.effectChronicle.items.length).toBe(1);

    // Verify EffectMutationReapplier replays replacementSnapshots cleanly
    const recordedResolve = selectHeroCmd.chronicleTx.entries.find((e) => e.type === "RESOLVE_ITEM");
    expect(recordedResolve?.snapshots?.[0]?.replacementSnapshots?.length).toBeGreaterThan(0);
    const replayRes = EffectMutationReapplier.reapplySnapshot(room, recordedResolve.snapshots[0], p1);
    expect(replayRes.applied).toBe(true);
    expect(replayRes.snapshot.replacementSnapshots.length).toBeGreaterThan(0);
    expect(room.cardLookup.get(goodHandCard.id).zone).toBe(ZONES.DECK);
    expect(p2.deck[p2.deck.length - 1].id).toBe(goodHandCard.id);

    // And reverting the reapplied snapshot restores hand again
    EffectMutationReverser.revertSnapshot(room, replayRes.snapshot, p1, { isUndo: true });
    expect(room.cardLookup.get(goodHandCard.id).zone).toBe(ZONES.HAND);
  });

  test("Philistine Archer [L]: owner has 2 matching Good cards in hand -> manual_opponent prompt to owner, validates choice, and supports Undo", () => {
    const archer = makeCard({
      id: "ec_archer_2",
      Name: "Philistine Archer [L]",
      Type: CARD_TYPES.EVIL_CHARACTER,
      Alignment: ALIGNMENTS.EVIL,
      templateId: PHILISTINE_ARCHER_L_ID,
      controllerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const targetHero = makeCard({
      id: "h_p2_terr_2",
      Name: "Joshua",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
      controllerId: "p2",
      zone: ZONES.TERRITORY,
    });
    const good1 = makeCard({
      id: "ge_p2_1",
      Name: "Good Card 1",
      Type: CARD_TYPES.GOOD_ENHANCEMENT,
      Alignment: ALIGNMENTS.GOOD,
      controllerId: "p2",
      zone: ZONES.HAND,
    });
    const good2 = makeCard({
      id: "ge_p2_2",
      Name: "Good Card 2",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
      controllerId: "p2",
      zone: ZONES.HAND,
    });
    const evil1 = makeCard({
      id: "ee_p2_1",
      Name: "Evil Card 1",
      Type: CARD_TYPES.EVIL_ENHANCEMENT,
      Alignment: ALIGNMENTS.EVIL,
      controllerId: "p2",
      zone: ZONES.HAND,
    });

    EffectChronicleService.enqueueCards(room, [archer], "p1", "BLOCK_RESCUE", {
      abilityId: "egyptian_archer_underdeck_hero",
      autoExecute: true,
      autoExecuteSupported: true,
    });
    const itemId = state.effectChronicle.items[0].id;
    new RespondOptionalAbilityCommand(room, c1).execute({ itemId, accepted: true });

    // P1 chooses P2's Hero -> pauses for P2 to pick one of P2's 2 Good cards in hand
    new SelectTargetCommand(room, c1).execute({
      itemId,
      abilityId: "egyptian_archer_underdeck_hero",
      selectedCardIds: [targetHero.id],
    });

    expect(state.effectChronicle.items.length).toBe(1);
    expect(state.effectChronicle.priorityPlayerId).toBe("p2");
    expect(room.cardLookup.get(targetHero.id).zone).toBe(ZONES.TERRITORY);

    const lastP2Msg = c2.send.mock.calls.filter(([type]) => type === AST_MESSAGES.REQUEST_TARGET_SELECTION).pop();
    expect(lastP2Msg).toBeDefined();
    expect(lastP2Msg[1]).toMatchObject({
      itemId,
      targetZone: ZONES.HAND,
      isReplacement: true,
      minTargets: 1,
      maxTargets: 1,
      canCancel: false,
      eligibleCardIds: [good1.id, good2.id],
    });

    // Submitting an ineligible Evil card is rejected and re-prompts P2
    c2.send.mockClear();
    new SelectTargetCommand(room, c2).execute({
      itemId,
      selectedCardIds: [evil1.id],
    });
    expect(state.effectChronicle.items.length).toBe(1);
    expect(c2.send).toHaveBeenCalledWith(
      AST_MESSAGES.REQUEST_TARGET_SELECTION,
      expect.objectContaining({ retryReason: expect.any(String), isReplacement: true })
    );

    // P2 picks good2 -> good2 goes to bottom of P2's deck, Hero stays in territory
    const ownerSelectCmd = new SelectTargetCommand(room, c2);
    ownerSelectCmd.execute({
      itemId,
      selectedCardIds: [good2.id],
    });
    expect(room.cardLookup.get(targetHero.id).zone).toBe(ZONES.TERRITORY);
    expect(room.cardLookup.get(good2.id).zone).toBe(ZONES.DECK);
    expect(p2.deck[p2.deck.length - 1].id).toBe(good2.id);
    expect(p2.hand.map((c) => c.id)).toEqual([good1.id, evil1.id]);
    expect(state.effectChronicle.items.length).toBe(0);

    // Undo restores good2 to P2's hand and re-opens the replacement selection prompt for P2
    c2.send.mockClear();
    ownerSelectCmd.undo();
    expect(room.cardLookup.get(good2.id).zone).toBe(ZONES.HAND);
    expect(room.cardLookup.get(targetHero.id).zone).toBe(ZONES.TERRITORY);
    expect(state.effectChronicle.items.length).toBe(1);
    expect(state.effectChronicle.priorityPlayerId).toBe("p2");
    expect(state.effectChronicle.items[0]._pendingReplacementSelection).toBeDefined();
    expect(c2.send).toHaveBeenCalledWith(
      AST_MESSAGES.REQUEST_TARGET_SELECTION,
      expect.objectContaining({ isReplacement: true, eligibleCardIds: [good1.id, good2.id] })
    );
  });

  test("Philistine Archer [L]: owner has no matching Good card in hand -> primary action underdecks the Hero normally", () => {
    const archer = makeCard({
      id: "ec_archer_3",
      Name: "Philistine Archer [L]",
      Type: CARD_TYPES.EVIL_CHARACTER,
      Alignment: ALIGNMENTS.EVIL,
      templateId: PHILISTINE_ARCHER_L_ID,
      controllerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const targetHero = makeCard({
      id: "h_p2_terr_3",
      Name: "Gideon",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
      controllerId: "p2",
      zone: ZONES.TERRITORY,
    });
    // Only an Evil card in hand -> does not satisfy "Good card in hand"
    makeCard({
      id: "ee_p2_only",
      Name: "Evil Only",
      Type: CARD_TYPES.EVIL_ENHANCEMENT,
      Alignment: ALIGNMENTS.EVIL,
      controllerId: "p2",
      zone: ZONES.HAND,
    });

    EffectChronicleService.enqueueCards(room, [archer], "p1", "BLOCK_RESCUE", {
      abilityId: "egyptian_archer_underdeck_hero",
      autoExecute: true,
      autoExecuteSupported: true,
    });
    const itemId = state.effectChronicle.items[0].id;
    new RespondOptionalAbilityCommand(room, c1).execute({ itemId, accepted: true });

    const selectHeroCmd = new SelectTargetCommand(room, c1);
    selectHeroCmd.execute({
      itemId,
      abilityId: "egyptian_archer_underdeck_hero",
      selectedCardIds: [targetHero.id],
    });

    expect(room.cardLookup.get(targetHero.id).zone).toBe(ZONES.DECK);
    expect(p2.deck[p2.deck.length - 1].id).toBe(targetHero.id);
    expect(p2.hand.map((c) => c.id)).toEqual(["ee_p2_only"]);
    expect(state.effectChronicle.items.length).toBe(0);

    // Undo restores the underdecked Hero back to P2's territory
    selectHeroCmd.undo();
    expect(room.cardLookup.get(targetHero.id).zone).toBe(ZONES.TERRITORY);
  });

  test("Structured replacement_effects spec executes owner-hand replacement when condition is met and falls back otherwise", () => {
    registerTemplate("tpl_structured_instead", CARD_TYPES.EVIL_CHARACTER, [
      {
        ability_id: "ab_struct_instead",
        activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
        is_optional: false,
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.DISCARD,
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.OPPONENT,
              scope: [AST_SCOPES.TERRITORY],
              target_type: "hero",
              count: { fixed_value: 1 },
            },
          },
        ],
        modifiers: [
          {
            modifier_type: "instead",
            applies_to: "this_ability",
            replacement_effects: [
              {
                trigger_event: "discard",
                actor_role: "target_owner",
                effect: {
                  action: AST_ACTIONS.UNDERDECK,
                  target: {
                    selection_mode: AST_SELECTION_MODES.MANUAL_OPPONENT,
                    zone_owner: AST_ZONE_OWNERS.CONTROLLER,
                    scope: [AST_SCOPES.HAND],
                    target_type: "card",
                    alignment: "good",
                    count: { fixed_value: 1 },
                  },
                },
              },
            ],
          },
        ],
      },
    ]);

    const src = makeCard({
      id: "ec_struct",
      Name: "Structured Replacer",
      Type: CARD_TYPES.EVIL_CHARACTER,
      Alignment: ALIGNMENTS.EVIL,
      templateId: "tpl_structured_instead",
      controllerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const hero = makeCard({
      id: "h_struct",
      Name: "Protected Hero",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
      controllerId: "p2",
      zone: ZONES.TERRITORY,
    });
    const handGood = makeCard({
      id: "ge_struct",
      Name: "Hand Sacrifice",
      Type: CARD_TYPES.GOOD_ENHANCEMENT,
      Alignment: ALIGNMENTS.GOOD,
      controllerId: "p2",
      zone: ZONES.HAND,
    });

    const item = { id: "it_struct", cardId: src.id, controllerId: "p1", abilityId: "ab_struct_instead" };
    const ability = AbilityLookup.resolveAbilities("tpl_structured_instead", { card: src })[0];
    const replRes = ReplacementEffectService.interceptTargets(
      room,
      p1,
      [{ card: hero, owner: p2 }],
      () => ["would_be_discarded"],
      { item, sourceCard: src, ability, originalAction: AST_ACTIONS.DISCARD }
    );
    expect(replRes.awaitingConfirmation).toBe(false);
    expect(replRes.awaitingTargetSelection).toBe(false);
    expect(replRes.remainingTargets).toHaveLength(0);
    expect(replRes.replacementSnapshots).toHaveLength(1);
    expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.TERRITORY);
    expect(room.cardLookup.get(handGood.id).zone).toBe(ZONES.DECK);
    expect(p2.deck[p2.deck.length - 1].id).toBe(handGood.id);

    // Undo restores handGood to P2's hand
    EffectMutationReverser.revertSnapshots(room, replRes.replacementSnapshots, p1, { isUndo: true });
    expect(room.cardLookup.get(handGood.id).zone).toBe(ZONES.HAND);
  });
});

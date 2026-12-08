// server/tests/choiceGroupAndPileTargeting.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { AbilityResolver } = require("../src/ast/AbilityResolver");
const { TargetSelectionService } = require("../src/ast/TargetSelectionService");
const { BattleTriggerService } = require("../src/services/BattleTriggerService");
const { EffectChronicleService } = require("../src/services/EffectChronicleService");
const { AST_ACTIONS, AST_MESSAGES, AST_SELECTION_MODES, AST_SCOPES } = require("../../shared/astConstants");
const { ActionType } = require("../../shared/actions");
const { PHASES } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");

describe("Choice Group & Universal Pile Targeting (Transitional Solution)", () => {
  let room;
  let state;
  let p1;
  let p2;
  let resolver;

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
    state.currentPhase = PHASES.BATTLE;

    const lookupMap = new Map();
    room = {
      state,
      clients: [
        { sessionId: "p1", send: jest.fn() },
        { sessionId: "p2", send: jest.fn() },
      ],
      cardLookup: lookupMap,
      broadcast: jest.fn(),
      broadcastGameLog: jest.fn(),
      chatHistory: [],
    };
    resolver = new AbilityResolver(room);
    room.abilityResolver = resolver;
  });

  describe("1. Choice Group Resolution ('Make Bricks!' pattern)", () => {
    beforeEach(() => {
      // Mock Make Bricks card in AbilityLookup._cardsLogic
      AbilityLookup._loadData();
      AbilityLookup._cardsLogic["make_bricks_test"] = {
        card_id: "make_bricks_test",
        card_name: "Make Bricks! [K]",
        sides: {
          top: {
            abilities: [
              {
                ability_id: "topdeck_evil_card_from_reserve",
                activation_mode: "immediate",
                is_optional: true,
                choice_group: "choice_1",
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.TOPDECK,
                    target: {
                      selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
                      zone_owner: "controller",
                      scope: ["reserve_pile"],
                      target_type: "card",
                      alignment: "evil",
                      count: { fixed_value: 1 },
                    },
                    destination: "deck",
                    destination_position: "top",
                  },
                ],
              },
              {
                ability_id: "underdeck_hero",
                activation_mode: "immediate",
                is_optional: true,
                choice_group: "choice_1",
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.UNDERDECK,
                    target: {
                      selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
                      zone_owner: "either",
                      scope: [AST_SCOPES.IN_PLAY],
                      target_type: "hero",
                      count: { fixed_value: 1 },
                    },
                    destination: "deck",
                    destination_position: "bottom",
                  },
                ],
              },
            ],
          },
        },
      };
    });

    test("Prompts player with choices when entering battle with choice_group", () => {
      const card = createCard({
        id: "mb_card_1",
        templateId: "make_bricks_test",
        Name: "Make Bricks! [K]",
        Type: "Evil Enhancement",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.BATTLEFIELD,
      });
      room.cardLookup.set(card.id, card);

      const hero = createCard({
        id: "hero_opp_1",
        Name: "Faithful Defender",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        controllerId: "p2",
        originalOwnerId: "p2",
        zone: ZONES.BATTLEFIELD,
      });
      room.cardLookup.set(hero.id, hero);
      state.battlefield.push(hero);

      // Battle entrance enqueues card without locking abilityId
      const triggerRes = BattleTriggerService.handleCardBattleEntry(room, p1, card, {
        from: ZONES.HAND,
        to: ZONES.BATTLEFIELD,
      });
      expect(triggerRes.triggered).toBe(true);

      const chronicle = state.effectChronicle;
      expect(chronicle.items.length).toBe(1);
      const item = chronicle.items[0];
      expect(item.abilityId).toBe(""); // Not locked yet!

      const clientP1 = room.clients.find((c) => c.sessionId === "p1");
      const resolveRes = resolver.resolve(item);

      expect(resolveRes.handled).toBe(true);
      expect(resolveRes.awaitingConfirmation).toBe(true);

      expect(clientP1.send).toHaveBeenCalledWith(
        AST_MESSAGES.REQUEST_OPTIONAL_ABILITY,
        expect.objectContaining({
          action: "choose",
          choices: expect.arrayContaining([
            expect.objectContaining({ abilityId: "topdeck_evil_card_from_reserve" }),
            expect.objectContaining({ abilityId: "underdeck_hero" }),
          ]),
        })
      );
    });

    test("Executes only the chosen ability when player selects Option 2 (underdeck_hero)", () => {
      const card = createCard({
        id: "mb_card_2",
        templateId: "make_bricks_test",
        Name: "Make Bricks! [K]",
        Type: "Evil Enhancement",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.BATTLEFIELD,
      });
      room.cardLookup.set(card.id, card);

      const hero = createCard({
        id: "hero_opp",
        Name: "Faithful Defender",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        controllerId: "p2",
        originalOwnerId: "p2",
        zone: ZONES.BATTLEFIELD,
      });
      room.cardLookup.set(hero.id, hero);
      state.battlefield.push(hero);

      const item = {
        id: "item_mb_2",
        cardId: card.id,
        controllerId: "p1",
        title: card.Name,
        actionType: ActionType.PLAY_EVIL_ENHANCEMENT,
        abilityId: "",
      };

      // Player selects option 'underdeck_hero'
      const resolveRes = resolver.resolve(item, {
        accepted: true,
        chosenAbilityId: "underdeck_hero",
      });

      expect(resolveRes.handled).toBe(true);
      expect(item.abilityId).toBe("underdeck_hero");

      // Now target selection requests targeting the hero
      const clientP1 = room.clients.find((c) => c.sessionId === "p1");
      expect(clientP1.send).toHaveBeenCalledWith(
        AST_MESSAGES.REQUEST_TARGET_SELECTION,
        expect.objectContaining({
          abilityId: "underdeck_hero",
          eligibleCardIds: expect.arrayContaining(["hero_opp"]),
        })
      );
    });
  });

  describe("2. Universal Pile Targeting (SelectionDialogScene routing)", () => {
    test("Identifies pile target and tags targetZone for reserve_pile", () => {
      const evilReserveCard = createCard({
        id: "ec_res",
        Name: "Egyptian Magician",
        Alignment: "Evil",
        zone: ZONES.RESERVE,
      });
      p1.reserve.push(evilReserveCard);
      room.cardLookup.set(evilReserveCard.id, evilReserveCard);

      const targetDef = {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        zone_owner: "controller",
        scope: ["reserve_pile"],
        target_type: "card",
        count: { fixed_value: 1 },
      };

      const result = TargetSelectionService.resolveEligibleTargets(room, p1, targetDef, {
        isOptional: true,
      });

      expect(result.targetType).toBe("card");
      expect(result.isPileTarget).toBe(true);
      expect(result.targetZone).toBe(ZONES.RESERVE);
      expect(result.canCancel).toBe(true);
      expect(result.eligibleCardIds).toContain("ec_res");
    });

    test("Identifies pile target and tags targetZone for discard_pile and banish_pile", () => {
      const discardCard = createCard({ id: "card_disc", Name: "Lost Card", zone: ZONES.DISCARD });
      p1.discard.push(discardCard);
      room.cardLookup.set(discardCard.id, discardCard);

      const targetDefDiscard = {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        zone_owner: "controller",
        scope: ["discard_pile"],
        target_type: "card",
        count: { fixed_value: 1 },
      };

      const resultDiscard = TargetSelectionService.resolveEligibleTargets(room, p1, targetDefDiscard);
      expect(resultDiscard.isPileTarget).toBe(true);
      expect(resultDiscard.targetZone).toBe(ZONES.DISCARD);

      const banishCard = createCard({ id: "card_ban", Name: "Banished Soul", zone: ZONES.BANISH });
      p2.banish.push(banishCard);
      room.cardLookup.set(banishCard.id, banishCard);

      const targetDefBanish = {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        zone_owner: "opponent",
        scope: ["banish_pile"],
        target_type: "card",
        count: { fixed_value: 1 },
      };

      const resultBanish = TargetSelectionService.resolveEligibleTargets(room, p1, targetDefBanish);
      expect(resultBanish.isPileTarget).toBe(true);
      expect(resultBanish.targetZone).toBe(ZONES.BANISH);
    });
  });

  describe("3. Cancellation & Anti-Softlock Guarantee", () => {
    test("Optional targeting provides canCancel: true to prevent game lock", () => {
      const targetDef = {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        zone_owner: "controller",
        scope: ["reserve_pile"],
        target_type: "card",
        count: { fixed_value: 1 },
      };

      const result = TargetSelectionService.resolveEligibleTargets(room, p1, targetDef, {
        isOptional: true,
      });

      expect(result.canCancel).toBe(true);
    });
  });

  describe("4. Hybrid Board + Pile Targeting (Mixed Scopes)", () => {
    beforeEach(() => {
      AbilityLookup._loadData();
      AbilityLookup._cardsLogic["hybrid_exchange_test"] = {
        card_id: "hybrid_exchange_test",
        card_name: "Jeiel Test Hero",
        sides: {
          top: {
            abilities: [
              {
                ability_id: "hybrid_exchange_musician",
                activation_mode: "immediate",
                is_optional: true,
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.EXCHANGE,
                    target: {
                      selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
                      zone_owner: "controller",
                      scope: ["hand", "deck", "territory"],
                      target_type: "hero",
                      brigades: ["White"],
                      alignment: "good",
                      identifiers: ["Musician"],
                      count: { fixed_value: 1 },
                    },
                    destination: "in_play",
                  },
                ],
              },
            ],
          },
        },
      };
    });

    test("Retains non-empty interactive searchedPiles alongside board/hand eligibleCardIds", () => {
      const handHero = createCard({
        id: "h_hand",
        Name: "Hand Musician",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        Identifier: "Musician",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.HAND,
      });
      const deckHero = createCard({
        id: "h_deck",
        Name: "Deck Musician",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        Identifier: "Musician",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.DECK,
      });
      const deckOther = createCard({
        id: "c_deck_other",
        Name: "Non-Musician",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Blue",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.DECK,
      });
      p1.hand.push(handHero);
      p1.deck.push(deckHero, deckOther);
      room.cardLookup.set(handHero.id, handHero);
      room.cardLookup.set(deckHero.id, deckHero);
      room.cardLookup.set(deckOther.id, deckOther);

      const targetDef = AbilityLookup._cardsLogic["hybrid_exchange_test"].sides.top.abilities[0].effects[0].target;
      const result = TargetSelectionService.resolveEligibleTargets(room, p1, targetDef, {
        room,
        actionType: AST_ACTIONS.EXCHANGE,
      });

      expect(result.targetType).toBe("card");
      expect(result.isPileTarget).toBe(false);
      expect(result.eligibleCardIds).toEqual(expect.arrayContaining(["h_hand", "h_deck"]));
      expect(result.eligibleCardIds).not.toContain("c_deck_other");
      expect(result.searchedPiles).toEqual([`p1:${ZONES.DECK}`]);
      expect(result.hasSearchableNonEmptyPile).toBe(true);
    });

    test("Omits empty piles and artifact pile from mixed-scope searchedPiles", () => {
      const handCard = createCard({
        id: "art_hand",
        Name: "Hand Artifact",
        Type: "Artifact",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.HAND,
      });
      const artPileCard = createCard({
        id: "art_pile",
        Name: "Active Artifact",
        Type: "Artifact",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.ARTIFACT,
      });
      p1.hand.push(handCard);
      p1.artifact.push(artPileCard);
      room.cardLookup.set(handCard.id, handCard);
      room.cardLookup.set(artPileCard.id, artPileCard);

      const targetDef = {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        zone_owner: "controller",
        scope: ["hand", "deck", "artifact_pile"],
        target_type: "artifact",
        count: { fixed_value: 1 },
      };

      const result = TargetSelectionService.resolveEligibleTargets(room, p1, targetDef, { room });

      expect(result.isPileTarget).toBe(false);
      expect(result.eligibleCardIds).toEqual(expect.arrayContaining(["art_hand", "art_pile"]));
      expect(result.searchedPiles).toEqual([]);
    });

    test("AbilityResolver sends searchedPiles and authoritative pileCards tagged with pileId and skips silent auto-targeting", () => {
      const source = createCard({
        id: "jeiel_src",
        templateId: "hybrid_exchange_test",
        Name: "Jeiel Test Hero",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.BATTLEFIELD,
      });
      const deckHero = createCard({
        id: "deck_musician_only",
        Name: "Deck Musician",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        Identifier: "Musician",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.DECK,
      });
      const deckFiller = createCard({
        id: "deck_filler",
        Name: "Filler Card",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Black",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.DECK,
      });
      state.battlefield.push(source);
      p1.deck.push(deckHero, deckFiller);
      room.cardLookup.set(source.id, source);
      room.cardLookup.set(deckHero.id, deckHero);
      room.cardLookup.set(deckFiller.id, deckFiller);

      const item = {
        id: "chron_hybrid_1",
        cardId: source.id,
        controllerId: "p1",
        title: source.Name,
        actionType: AST_ACTIONS.EXCHANGE,
        isOptional: true,
        isConfirmed: true,
      };

      const res = resolver.resolve(item, { accepted: true, chosenAbilityId: "hybrid_exchange_musician" });

      expect(res.awaitingTargetSelection).toBe(true);
      const p1Client = room.clients[0];
      const promptCall = p1Client.send.mock.calls.find(([type]) => type === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      expect(promptCall).toBeDefined();
      const payload = promptCall[1];
      expect(payload.isPileTarget).toBe(false);
      expect(payload.searchedPiles).toEqual([`p1:${ZONES.DECK}`]);
      expect(payload.eligibleCardIds).toEqual(["deck_musician_only"]);
      expect(Array.isArray(payload.pileCards)).toBe(true);
      expect(payload.pileCards.map((c) => c.id)).toEqual(["deck_musician_only", "deck_filler"]);
      expect(payload.pileCards.every((c) => c.pileId === `p1:${ZONES.DECK}`)).toBe(true);

      // Selection validation accepts the deck card directly from the same prompt
      const targetDef = AbilityLookup._cardsLogic["hybrid_exchange_test"].sides.top.abilities[0].effects[0].target;
      const eligible = TargetSelectionService.resolveEligibleTargets(room, p1, targetDef, {
        room,
        sourceCard: source,
        actionType: AST_ACTIONS.EXCHANGE,
      });
      expect(
        TargetSelectionService.validateSelection({ selectedCardIds: ["deck_musician_only"] }, eligible).valid
      ).toBe(true);
    });

    test("Opens read-only deck inspection (fail-to-find) when 0 matches exist across mixed scopes but deck is non-empty", () => {
      const source = createCard({
        id: "jeiel_src_empty",
        templateId: "hybrid_exchange_test",
        Name: "Jeiel Test Hero",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.BATTLEFIELD,
      });
      const deckFiller = createCard({
        id: "deck_only_filler",
        Name: "Filler Card",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Black",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.DECK,
      });
      state.battlefield.push(source);
      p1.deck.push(deckFiller);
      room.cardLookup.set(source.id, source);
      room.cardLookup.set(deckFiller.id, deckFiller);

      const item = {
        id: "chron_hybrid_empty",
        cardId: source.id,
        controllerId: "p1",
        title: source.Name,
        actionType: AST_ACTIONS.EXCHANGE,
        isOptional: true,
        isConfirmed: true,
      };

      const res = resolver.resolve(item, { accepted: true, chosenAbilityId: "hybrid_exchange_musician" });

      expect(res.awaitingTargetSelection).toBe(true);
      const p1Client = room.clients[0];
      const promptCall = p1Client.send.mock.calls.find(([type]) => type === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      expect(promptCall).toBeDefined();
      const payload = promptCall[1];
      expect(payload.isPileTarget).toBe(true);
      expect(payload.targetZone).toBe(ZONES.DECK);
      expect(payload.maxTargets).toBe(0);
      expect(payload.eligibleCardIds).toEqual([]);
      expect(payload.promptText).toContain("your Deck");
      expect(payload.pileCards.map((c) => c.id)).toEqual(["deck_only_filler"]);
    });
  });
});

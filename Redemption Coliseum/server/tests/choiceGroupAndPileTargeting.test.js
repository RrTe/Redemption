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
      state.battlefield.push(card);

      const userEc = createCard({
        id: "ec_user_1",
        Name: "Egyptian Taskmaster",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.BATTLEFIELD,
      });
      room.cardLookup.set(userEc.id, userEc);
      state.battlefield.push(userEc);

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

  describe("5. Destination Grouping & Round 1 Reserve Lock in Choice Dialog", () => {
    beforeEach(() => {
      AbilityLookup._loadData();
      AbilityLookup._cardsLogic["multi_dest_search_test"] = {
        card_id: "multi_dest_search_test",
        card_name: "Multi-Dest Search Card",
        sides: {
          top: {
            abilities: [
              {
                ability_id: "search_evil_character_to_hand",
                is_optional: true,
                trigger_event: ["on_drawn"],
                choice_group: "choice_1",
                conditions: [],
                costs: [],
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.SEARCH,
                    destination: "hand",
                    target: {
                      selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
                      zone_owner: "controller",
                      scope: [AST_SCOPES.DECK, AST_SCOPES.RESERVE_PILE],
                      target_type: "evil_character",
                      alignment: "evil",
                      count: { fixed_value: 1 },
                    },
                  },
                ],
              },
              {
                ability_id: "search_evil_character_to_play",
                is_optional: true,
                trigger_event: ["on_drawn"],
                choice_group: "choice_1",
                conditions: [],
                costs: [],
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.SEARCH,
                    destination: "in_play",
                    target: {
                      selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
                      zone_owner: "controller",
                      scope: [AST_SCOPES.DECK, AST_SCOPES.RESERVE_PILE],
                      target_type: "evil_character",
                      alignment: "evil",
                      count: { fixed_value: 1 },
                    },
                  },
                ],
              },
            ],
          },
        },
      };
    });

    test("Groups source-zone choices with Hand preselected and Territory option in Round 2+", () => {
      state.round = 2;
      const source = createCard({
        id: "src_multi_dest",
        templateId: "multi_dest_search_test",
        Name: "Multi-Dest Search Card",
        Type: "Lost Soul",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.LAND_OF_BONDAGE,
      });
      const deckEvil = createCard({
        id: "deck_evil_1",
        Name: "Deck Evil",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Black",
        IsCharacter: true,
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.DECK,
      });
      const reserveEvil = createCard({
        id: "res_evil_1",
        Name: "Reserve Evil",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Black",
        IsCharacter: true,
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.RESERVE,
      });
      p1[ZONES.LAND_OF_BONDAGE].push(source);
      p1.deck.push(deckEvil);
      p1.reserve.push(reserveEvil);
      room.cardLookup.set(source.id, source);
      room.cardLookup.set(deckEvil.id, deckEvil);
      room.cardLookup.set(reserveEvil.id, reserveEvil);

      const item = {
        id: "item_multi_dest_r2",
        cardId: source.id,
        controllerId: "p1",
        title: source.Name,
        actionType: ActionType.PLAY_CARD,
        abilityId: "",
      };

      const res = resolver.resolve(item);
      expect(res.awaitingConfirmation).toBe(true);

      const clientP1 = room.clients.find((c) => c.sessionId === "p1");
      const optCall = clientP1.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
      expect(optCall).toBeDefined();
      const choices = optCall[1].choices;

      expect(choices).toHaveLength(2);
      expect(choices[0]).toMatchObject({
        abilityId: "search_evil_character_to_hand__scope_deck",
        label: "Search evil character from deck",
        disabled: false,
      });
      expect(choices[1]).toMatchObject({
        abilityId: "search_evil_character_to_hand__scope_reserve_pile",
        label: "Search evil character from reserve",
        disabled: false,
      });
      expect(choices[0].destinationOptions).toEqual([
        {
          destination: "hand",
          label: "Hand",
          abilityId: "search_evil_character_to_hand__scope_deck",
          disabled: false,
          choiceLabel: "Search evil character from deck",
        },
        {
          destination: "in_play",
          label: "Territory",
          abilityId: "search_evil_character_to_play__scope_deck",
          disabled: false,
          choiceLabel: "Search evil character from deck",
        },
      ]);
    });

    test("Disables Reserve source button with (Round 1) for both destinations in Round 1 while keeping Deck enabled", () => {
      state.round = 1;
      const source = createCard({
        id: "src_multi_dest_r1",
        templateId: "multi_dest_search_test",
        Name: "Multi-Dest Search Card",
        Type: "Lost Soul",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.LAND_OF_BONDAGE,
      });
      const deckEvil = createCard({
        id: "deck_evil_r1",
        Name: "Deck Evil",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Black",
        IsCharacter: true,
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.DECK,
      });
      const reserveEvil = createCard({
        id: "res_evil_r1",
        Name: "Reserve Evil",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Black",
        IsCharacter: true,
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.RESERVE,
      });
      p1[ZONES.LAND_OF_BONDAGE].push(source);
      p1.deck.push(deckEvil);
      p1.reserve.push(reserveEvil);
      room.cardLookup.set(source.id, source);
      room.cardLookup.set(deckEvil.id, deckEvil);
      room.cardLookup.set(reserveEvil.id, reserveEvil);

      const item = {
        id: "item_multi_dest_r1",
        cardId: source.id,
        controllerId: "p1",
        title: source.Name,
        actionType: ActionType.PLAY_CARD,
        abilityId: "",
      };

      const res = resolver.resolve(item);
      expect(res.awaitingConfirmation).toBe(true);

      const clientP1 = room.clients.find((c) => c.sessionId === "p1");
      const optCall = clientP1.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
      expect(optCall).toBeDefined();
      const choices = optCall[1].choices;

      expect(choices).toHaveLength(2);
      expect(choices[0].disabled).toBe(false);
      expect(choices[0].label).toBe("Search evil character from deck");

      expect(choices[1].disabled).toBe(true);
      expect(choices[1].label).toBe("Search evil character from reserve (Round 1)");
      expect(choices[1].destinationOptions).toEqual([
        {
          destination: "hand",
          label: "Hand",
          abilityId: "search_evil_character_to_hand__scope_reserve_pile",
          disabled: true,
          choiceLabel: "Search evil character from reserve (Round 1)",
        },
        {
          destination: "in_play",
          label: "Territory",
          abilityId: "search_evil_character_to_play__scope_reserve_pile",
          disabled: true,
          choiceLabel: "Search evil character from reserve (Round 1)",
        },
      ]);
    });
  });

  describe("6. Multi-Pile Territory Immediate Trigger (deck + reserve_pile) with Undo & Reapply", () => {
    beforeEach(() => {
      AbilityLookup._loadData();
      AbilityLookup._cardsLogic["multi_pile_terr_topdeck_test"] = {
        card_id: "multi_pile_terr_topdeck_test",
        card_name: "Bravery of David Test",
        sides: {
          top: {
            classes: ["Territory"],
            abilities: [
              {
                ability_id: "ab_1_topdeck",
                activation_mode: "immediate",
                is_optional: true,
                conditions: [],
                costs: [],
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.TOPDECK,
                    destination: "deck",
                    destination_position: "top",
                    target: {
                      selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
                      zone_owner: "controller",
                      scope: [AST_SCOPES.DECK, AST_SCOPES.RESERVE_PILE],
                      target_type: "enhancement",
                      alignment: "good",
                      references: ["I Samuel"],
                      count: { fixed_value: 1 },
                    },
                  },
                ],
              },
            ],
          },
        },
      };
    });

    test("TerritoryPlayTriggerService exposes both deck and reserve choices when deck has no matches and reserve has a valid target, and Undo/Reapply restore exact positions", () => {
      const { TerritoryPlayTriggerService } = require("../src/services/TerritoryPlayTriggerService");
      const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
      const { EffectMutationReapplier } = require("../src/ast/EffectMutationReapplier");

      state.currentPhase = PHASES.PREPARATION;
      state.round = 2;

      const source = createCard({
        id: "bod_src",
        templateId: "multi_pile_terr_topdeck_test",
        Name: "Bravery of David Test",
        Type: "Good Enhancement",
        Alignment: "Good",
        Class: "Territory",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.TERRITORY,
      });
      const deckFiller = createCard({
        id: "deck_nonmatch",
        Name: "Non-Matching Card",
        Type: "Hero",
        Alignment: "Good",
        Reference: "Genesis 1:1",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.DECK,
      });
      const reserveFiller = createCard({
        id: "res_filler",
        Name: "Reserve Filler",
        Type: "Evil Character",
        Alignment: "Evil",
        Reference: "Exodus 1:1",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.RESERVE,
      });
      const reserveMatch = createCard({
        id: "res_isam_enh",
        Name: "Sling Stones",
        Type: "GE",
        Alignment: "Good",
        Reference: "I Samuel 17:40",
        IsEnhancement: true,
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.RESERVE,
      });
      [source, deckFiller, reserveFiller, reserveMatch].forEach((c) => room.cardLookup.set(c.id, c));
      p1.territory.push(source);
      p1.deck.push(deckFiller);
      p1.reserve.push(reserveFiller, reserveMatch);

      TerritoryPlayTriggerService.emitTerritoryPlayTriggers(room, p1, [source], {
        toZone: ZONES.TERRITORY,
      });

      expect(state.effectChronicle.items).toHaveLength(1);
      const item = state.effectChronicle.items[0];
      expect(item.abilityId).toBe("");
      expect(item._choiceGroup).toBe("ab_1_topdeck_pile_choice");

      const clientP1 = room.clients.find((c) => c.sessionId === "p1");
      const optCall = clientP1.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
      expect(optCall).toBeDefined();
      expect(optCall[1].action).toBe("choose");
      expect(optCall[1].choices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            abilityId: "ab_1_topdeck__scope_deck",
            disabled: false,
          }),
          expect.objectContaining({
            abilityId: "ab_1_topdeck__scope_reserve_pile",
            disabled: false,
          }),
        ])
      );

      // Selecting the reserve option targets ZONES.RESERVE with the valid I Samuel enhancement
      clientP1.send.mockClear();
      const targetPromptRes = resolver.resolve(item, {
        accepted: true,
        chosenAbilityId: "ab_1_topdeck__scope_reserve_pile",
      });
      expect(targetPromptRes.awaitingTargetSelection).toBe(true);
      const targetCall = clientP1.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      expect(targetCall).toBeDefined();
      expect(targetCall[1].targetZone).toBe(ZONES.RESERVE);
      expect(targetCall[1].isPileTarget).toBe(true);
      expect(targetCall[1].eligibleCardIds).toEqual(["res_isam_enh"]);

      // Executing the chosen reserve target topdecks it onto p1.deck[0]
      const execRes = resolver.resolve(item, {
        accepted: true,
        targetCardIds: ["res_isam_enh"],
      });
      expect(execRes.handled).toBe(true);
      expect(p1.deck.map((c) => c.id)).toEqual(["res_isam_enh", "deck_nonmatch"]);
      expect(p1.reserve.map((c) => c.id)).toEqual(["res_filler"]);

      // Undo restores card back to original index in reserve
      EffectMutationReverser.revertSnapshot(room, execRes.snapshots[0], p1, { isUndo: true });
      expect(p1.deck.map((c) => c.id)).toEqual(["deck_nonmatch"]);
      expect(p1.reserve.map((c) => c.id)).toEqual(["res_filler", "res_isam_enh"]);
      expect(room.cardLookup.get("res_isam_enh").zone).toBe(ZONES.RESERVE);

      // Reapply puts the card back on top of deck
      EffectMutationReapplier.reapplySnapshot(room, execRes.snapshots[0], p1);
      expect(p1.deck.map((c) => c.id)).toEqual(["res_isam_enh", "deck_nonmatch"]);
      expect(p1.reserve.map((c) => c.id)).toEqual(["res_filler"]);
      expect(room.cardLookup.get("res_isam_enh").zone).toBe(ZONES.DECK);
    });

    test("TargetSelectionService maps reserve_pile -> ZONES.RESERVE in unexpanded multi-pile queries", () => {
      state.round = 2;
      const deckCard = createCard({
        id: "d_only",
        Name: "Deck Card",
        Type: "Hero",
        Alignment: "Good",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.DECK,
      });
      const resEnh = createCard({
        id: "r_match",
        Name: "David's Sling",
        Type: "GE",
        Alignment: "Good",
        Reference: "I Samuel 17:40",
        IsEnhancement: true,
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.RESERVE,
      });
      p1.deck.push(deckCard);
      p1.reserve.push(resEnh);
      room.cardLookup.set(deckCard.id, deckCard);
      room.cardLookup.set(resEnh.id, resEnh);

      const targetDef = {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        zone_owner: "controller",
        scope: [AST_SCOPES.DECK, AST_SCOPES.RESERVE_PILE],
        target_type: "enhancement",
        alignment: "good",
        references: ["I Samuel"],
        count: { fixed_value: 1 },
      };

      const twoStep = TargetSelectionService.resolveEligibleTargets(room, p1, targetDef, {
        room,
        actionType: AST_ACTIONS.TOPDECK,
      });
      expect(twoStep.targetType).toBe("pile");
      expect(twoStep.isTwoStepPileChoice).toBe(true);
      expect(twoStep.eligiblePiles.map((p) => p.id)).toEqual([`p1:${ZONES.DECK}`, `p1:${ZONES.RESERVE}`]);

      const chosenReserve = TargetSelectionService.resolveEligibleTargets(room, p1, targetDef, {
        room,
        actionType: AST_ACTIONS.TOPDECK,
        selectedPileId: `p1:${ZONES.RESERVE}`,
      });
      expect(chosenReserve.targetType).toBe("card");
      expect(chosenReserve.targetZone).toBe(ZONES.RESERVE);
      expect(chosenReserve.eligibleCardIds).toEqual(["r_match"]);
    });

    test("zone_owner: 'either' on deck with automatic_next and automatic_last offers both decks and affects chosen opponent deck", () => {
      const p1Top = createCard({ id: "p1_top", Name: "P1 Top", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
      const p1Bot = createCard({ id: "p1_bot", Name: "P1 Bot", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
      const p2Top = createCard({ id: "p2_top", Name: "P2 Top", Type: "Hero", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.DECK });
      const p2Mid = createCard({ id: "p2_mid", Name: "P2 Mid", Type: "Hero", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.DECK });
      const p2Bot = createCard({ id: "p2_bot", Name: "P2 Bot", Type: "Hero", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.DECK });
      p1.deck.push(p1Top, p1Bot);
      p2.deck.push(p2Top, p2Mid, p2Bot);
      [p1Top, p1Bot, p2Top, p2Mid, p2Bot].forEach((c) => room.cardLookup.set(c.id, c));

      const src = createCard({ id: "either_deck_src", templateId: "tpl_either_deck", Name: "Children [RR2]", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD });
      room.cardLookup.set(src.id, src);

      AbilityLookup._cardsLogic["tpl_either_deck"] = {
        card_id: "tpl_either_deck",
        card_name: "Children [RR2]",
        sides: {
          top: {
            abilities: [
              {
                ability_id: "reserve_top_2_either",
                activation_mode: "immediate",
                is_optional: false,
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.RESERVE,
                    target: {
                      selection_mode: AST_SELECTION_MODES.AUTOMATIC_NEXT,
                      zone_owner: "either",
                      scope: [AST_SCOPES.DECK],
                      target_type: "card",
                      count: { fixed_value: 2 },
                    },
                    destination: "reserve_pile",
                  },
                ],
              },
              {
                ability_id: "reserve_bottom_1_either",
                activation_mode: "immediate",
                is_optional: false,
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.RESERVE,
                    target: {
                      selection_mode: AST_SELECTION_MODES.AUTOMATIC_LAST,
                      zone_owner: "either",
                      scope: [AST_SCOPES.DECK],
                      target_type: "card",
                      count: { fixed_value: 1 },
                    },
                    destination: "reserve_pile",
                  },
                ],
              },
            ],
          },
        },
      };

      const itemTop = { id: "item_either_top", cardId: src.id, controllerId: "p1", abilityId: "reserve_top_2_either", isConfirmed: true };
      const promptTop = resolver.resolve(itemTop, { accepted: true });
      expect(promptTop.awaitingTargetSelection).toBe(true);
      expect(promptTop.eligible.targetType).toBe("pile");
      expect(promptTop.eligible.eligiblePiles.map((p) => p.id)).toEqual([`p1:${ZONES.DECK}`, `p2:${ZONES.DECK}`]);

      const execTop = resolver.resolve(itemTop, { accepted: true, targetPileId: `p2:${ZONES.DECK}` });
      expect(execTop.handled).toBe(true);
      expect(p2.reserve.map((c) => c.id)).toEqual(["p2_top", "p2_mid"]);
      expect(p2.deck.map((c) => c.id)).toEqual(["p2_bot"]);
      expect(p1.deck.map((c) => c.id)).toEqual(["p1_top", "p1_bot"]);

      const itemBot = { id: "item_either_bot", cardId: src.id, controllerId: "p1", abilityId: "reserve_bottom_1_either", isConfirmed: true };
      const promptBot = resolver.resolve(itemBot, { accepted: true });
      expect(promptBot.awaitingTargetSelection).toBe(true);
      expect(promptBot.eligible.targetType).toBe("pile");
      expect(promptBot.eligible.eligiblePiles.map((p) => p.id)).toEqual([`p1:${ZONES.DECK}`, `p2:${ZONES.DECK}`]);

      const execBot = resolver.resolve(itemBot, { accepted: true, targetPileId: `p1:${ZONES.DECK}` });
      expect(execBot.handled).toBe(true);
      expect(p1.reserve.map((c) => c.id)).toEqual(["p1_bot"]);
      expect(p1.deck.map((c) => c.id)).toEqual(["p1_top"]);
    });

    test("zone_owner: 'either' on hand with automatic_all (look at a hand) prompts between both hands", () => {
      const p1Hand = createCard({ id: "p1_h1", Name: "P1 Hand Card", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.HAND });
      const p2Hand1 = createCard({ id: "p2_h1", Name: "P2 Hand Card 1", Type: "Hero", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
      const p2Hand2 = createCard({ id: "p2_h2", Name: "P2 Hand Card 2", Type: "GE", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.HAND });
      p1.hand.push(p1Hand);
      p2.hand.push(p2Hand1, p2Hand2);
      [p1Hand, p2Hand1, p2Hand2].forEach((c) => room.cardLookup.set(c.id, c));

      const src = createCard({ id: "either_hand_src", templateId: "tpl_either_hand", Name: "Children [RR2]", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD });
      room.cardLookup.set(src.id, src);

      AbilityLookup._cardsLogic["tpl_either_hand"] = {
        card_id: "tpl_either_hand",
        card_name: "Children [RR2]",
        sides: {
          top: {
            abilities: [
              {
                ability_id: "children_look",
                activation_mode: "immediate",
                is_optional: false,
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.LOOK,
                    target: {
                      selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
                      zone_owner: "either",
                      scope: [AST_SCOPES.HAND],
                      target_type: "card",
                    },
                  },
                ],
              },
            ],
          },
        },
      };

      const item = { id: "item_either_hand", cardId: src.id, controllerId: "p1", abilityId: "children_look", isConfirmed: true };
      const promptRes = resolver.resolve(item, { accepted: true });
      expect(promptRes.awaitingTargetSelection).toBe(true);
      expect(promptRes.eligible.targetType).toBe("pile");
      expect(promptRes.eligible.eligiblePiles.map((p) => p.id)).toEqual([`p1:${ZONES.HAND}`, `p2:${ZONES.HAND}`]);

      const execRes = resolver.resolve(item, { accepted: true, targetPileId: `p2:${ZONES.HAND}` });
      expect(execRes.handled).toBe(true);
      expect(execRes.awaitingTargetSelection).toBe(true);
      expect(item._awaitingVisibilityDismiss).toBe(true);
      expect(item._accumulatedSnapshots[0].lookedCardIds).toEqual(["p2_h1", "p2_h2"]);
      expect(item._visibilityInspectPayload.pileCards.map((c) => c.id)).toEqual(["p2_h1", "p2_h2"]);
    });

    test("E2E Samaritan Water Jar (GoC) (-1123631141): Step 2 after cost discard prompts My Deck vs Opponent's Deck and reserves top 3 (diverting top Lost Soul)", () => {
      const { TerritoryPlayTriggerService } = require("../src/services/TerritoryPlayTriggerService");
      const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
      const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");

      state.currentPhase = PHASES.PREPARATION;
      state.round = 2;

      const jar = createCard({
        id: "jar_e2e_1",
        templateId: "-1123631141",
        Name: "Samaritan Water Jar (GoC)",
        Type: "Artifact",
        Alignment: "Neutral",
        controllerId: "p1",
        originalOwnerId: "p1",
        zone: ZONES.ARTIFACT,
        isFaceUp: true,
        isFaceDown: false,
      });
      p1.artifact.push(jar);
      room.cardLookup.set(jar.id, jar);

      const p1DeckCards = [
        createCard({ id: "p1_d1", Name: "P1 Card 1", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK }),
        createCard({ id: "p1_d2", Name: "P1 Card 2", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK }),
        createCard({ id: "p1_d3", Name: "P1 Card 3", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK }),
      ];
      const p2TopLs = createCard({
        id: "p2_d1_ls",
        Name: "Lost Soul",
        Type: "Lost Soul",
        isLostSoul: true,
        controllerId: "p2",
        originalOwnerId: "p2",
        zone: ZONES.DECK,
      });
      const p2DeckCards = [
        p2TopLs,
        createCard({ id: "p2_d2", Name: "P2 Card 2", Type: "Hero", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.DECK }),
        createCard({ id: "p2_d3", Name: "P2 Card 3", Type: "Evil Character", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.DECK }),
        createCard({ id: "p2_d4", Name: "P2 Card 4", Type: "Hero", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.DECK }),
      ];
      p1.deck.push(...p1DeckCards);
      p2.deck.push(...p2DeckCards);
      [...p1DeckCards, ...p2DeckCards].forEach((c) => room.cardLookup.set(c.id, c));

      const clientP1 = room.clients[0];

      // 1. Activate Artifact -> prompts choice_group "choice_1"
      TerritoryPlayTriggerService.emitArtifactActivationTriggers(room, p1, [jar]);
      expect(state.effectChronicle.items).toHaveLength(1);
      const choiceItemId = state.effectChronicle.items[0].id;
      expect(clientP1.send).toHaveBeenCalledWith(
        AST_MESSAGES.REQUEST_OPTIONAL_ABILITY,
        expect.objectContaining({
          action: "choose",
          itemId: choiceItemId,
        })
      );

      // 2. Player chooses Option 1 (discard self -> reserve top 3 of either deck)
      clientP1.send.mockClear();
      new RespondOptionalAbilityCommand(room, clientP1).execute({
        itemId: choiceItemId,
        accepted: true,
        chosenAbilityId: "samaritan_jar_goc_discard_reserve",
      });

      // Cost Step 1 moved Samaritan Water Jar to discard; Step 2 must pause for deck owner choice!
      expect(p1.discard.map((c) => c.id)).toContain(jar.id);
      expect(p1.deck.map((c) => c.id)).toEqual(["p1_d1", "p1_d2", "p1_d3"]);
      expect(p1.reserve).toHaveLength(0);

      const pilePromptCall = clientP1.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      expect(pilePromptCall).toBeDefined();
      const pilePayload = pilePromptCall[1];
      expect(pilePayload.targetType).toBe("pile");
      expect(pilePayload.eligiblePiles.map((p) => p.id)).toEqual([`p1:${ZONES.DECK}`, `p2:${ZONES.DECK}`]);

      // 3. Player selects Opponent's Deck -> top 3 cards removed from p2.deck (top LS diverted to LoB, next 2 to reserve)
      new SelectTargetCommand(room, clientP1).execute({
        itemId: pilePayload.itemId,
        abilityId: "samaritan_jar_goc_discard_reserve",
        selectedPileId: `p2:${ZONES.DECK}`,
      });

      expect(p1.deck.map((c) => c.id)).toEqual(["p1_d1", "p1_d2", "p1_d3"]);
      expect(p2[ZONES.LAND_OF_BONDAGE].map((c) => c.id)).toEqual(["p2_d1_ls"]);
      expect(p2.reserve.map((c) => c.id)).toEqual(["p2_d2", "p2_d3"]);
      expect(p2.deck.map((c) => c.id)).toEqual(["p2_d4"]);
      expect(state.effectChronicle.items).toHaveLength(0);
    });
  });
});

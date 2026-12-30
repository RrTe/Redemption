const {
  CardRepository,
  splitFlipName,
  isDualSided,
  LEGACY_DUALS,
} = require("../../shared/CardRepository.js");

describe("Dual Card Name Parsing & Resolution", () => {
  describe("splitFlipName", () => {
    test("returns null for non-string, empty, or undefined inputs", () => {
      expect(splitFlipName(null)).toBeNull();
      expect(splitFlipName(undefined)).toBeNull();
      expect(splitFlipName("")).toBeNull();
      expect(splitFlipName(12345)).toBeNull();
    });

    test("ignores Lost Souls with scripture citations containing slashes", () => {
      expect(splitFlipName("Lost Soul [James 4:6 / Proverbs 3:34 - RoJ]")).toBeNull();
      expect(splitFlipName("Lost Soul \"Grumbled\" [Exodus 15:24] [1st Print - K]")).toBeNull();
    });

    test("resolves LEGACY_DUALS without space-separated slashes", () => {
      expect(splitFlipName("Abram/Abraham")).toEqual(["Abram", "Abraham"]);
      expect(splitFlipName("Saul/Paul")).toEqual(["Saul", "Paul"]);
      expect(splitFlipName("Saul/Paul (Ap)")).toEqual(["Saul (Ap)", "Paul (Ap)"]);
      expect(splitFlipName("Banks of the Nile/Pharaoh's Court")).toEqual([
        "Banks of the Nile",
        "Pharaoh's Court",
      ]);
      expect(splitFlipName("Magicians' Staves/Magicians' Snakes")).toEqual([
        "Magicians' Staves",
        "Magicians' Snakes",
      ]);
    });

    test("ignores slashes embedded strictly within parentheses or brackets", () => {
      expect(splitFlipName("Outsiders (Black/Gold) (RoJ AB)")).toBeNull();
      expect(splitFlipName("Priests of Dagon [Gold/Brown]")).toBeNull();
    });

    test("correctly parses modern dual cards and distributes suffix to both sides", () => {
      expect(
        splitFlipName("Amminadab, the Generous / Amminadab, the Gracious (LoC)")
      ).toEqual([
        "Amminadab, the Generous (LoC)",
        "Amminadab, the Gracious (LoC)",
      ]);

      expect(
        splitFlipName("Mary, Mother of James / Mary, the Caregiver (GoC)")
      ).toEqual([
        "Mary, Mother of James (GoC)",
        "Mary, the Caregiver (GoC)",
      ]);

      expect(
        splitFlipName("Azor, the Recusant / Azor, the Submissive [LoC]")
      ).toEqual([
        "Azor, the Recusant [LoC]",
        "Azor, the Submissive [LoC]",
      ]);
    });

    test("handles dual card names without suffix", () => {
      expect(splitFlipName("Aaron / Moses")).toEqual(["Aaron", "Moses"]);
    });

    test("returns null for non-dual names or multiple slashes", () => {
      expect(splitFlipName("Egyptian Horsemen")).toBeNull();
      expect(splitFlipName("Alpha / Beta / Gamma")).toBeNull();
    });
  });

  describe("isDualSided", () => {
    test("detects dual-sided card objects and strings", () => {
      expect(isDualSided({ sides: [{ Name: "A" }, { Name: "B" }] })).toBe(true);
      expect(isDualSided({ CardSides: { bottom: { Name: "B" } } })).toBe(true);
      expect(isDualSided("Amminadab, the Generous / Amminadab, the Gracious (LoC)")).toBe(true);
      expect(isDualSided("Saul/Paul")).toBe(true);
    });

    test("returns false for Lost Souls and single-sided cards", () => {
      expect(isDualSided("Lost Soul [James 4:6 / Proverbs 3:34 - RoJ]")).toBe(false);
      expect(isDualSided("Outsiders (Black/Gold) (RoJ AB)")).toBe(false);
      expect(isDualSided("Egyptian Horsemen")).toBe(false);
    });
  });

  describe("CardRepository.get integration", () => {
    beforeAll(() => {
      const mockDatabase = [
        {
          id: "-622696180",
          Name: "Amminadab, the Generous (LoC)",
          sides: [
            { Name: "Amminadab, the Generous (LoC)" },
            { Name: "Amminadab, the Gracious (LoC)" },
          ],
        },
        {
          id: "201",
          Name: "Saul",
          sides: [{ Name: "Saul" }, { Name: "Paul" }],
        },
        {
          id: "301",
          Name: "Outsiders (Black/Gold) (RoJ AB)",
        },
        {
          id: "401",
          Name: "Lost Soul [James 4:6 / Proverbs 3:34 - RoJ]",
        },
      ];
      CardRepository.initialize(mockDatabase);
    });

    test("retrieves card by composite dual name", () => {
      const card = CardRepository.get(
        "Amminadab, the Generous / Amminadab, the Gracious (LoC)"
      );
      expect(card).toBeDefined();
      expect(card.id).toBe("-622696180");
    });

    test("retrieves card by either side name directly", () => {
      const top = CardRepository.get("Amminadab, the Generous (LoC)");
      const bot = CardRepository.get("Amminadab, the Gracious (LoC)");
      expect(top).toBeDefined();
      expect(bot).toBeDefined();
      expect(top.id).toBe("-622696180");
      expect(bot.id).toBe("-622696180");
    });

    test("retrieves legacy dual cards via splitFlipName fallback", () => {
      const card = CardRepository.get("Saul/Paul");
      expect(card).toBeDefined();
      expect(card.id).toBe("201");
    });

    test("retrieves single-sided cards with slash in parens without misinterpreting", () => {
      const card = CardRepository.get("Outsiders (Black/Gold) (RoJ AB)");
      expect(card).toBeDefined();
      expect(card.id).toBe("301");
    });

    test("retrieves Lost Soul citations with slash without misinterpreting", () => {
      const card = CardRepository.get("Lost Soul [James 4:6 / Proverbs 3:34 - RoJ]");
      expect(card).toBeDefined();
      expect(card.id).toBe("401");
    });
  });

  describe("Named multi-side cards (City / Fortress / Site) normalization and target matching", () => {
    const { normalizeCard } = require("../../shared/utils.js");
    const { CardFactory } = require("../src/factories/CardFactory");
    const { TargetSelectionService } = require("../src/ast/TargetSelectionService");
    const { ZONES } = require("../../shared/zones");
    const { AST_SELECTION_MODES, AST_SCOPES } = require("../../shared/astConstants");

    test("Sychar (GoC) with named CardSides.City/Fortress/Site is matched as fortress in deck, discard, reserve, and in play until inGameType is fixed", () => {
      const rawSychar = {
        Id: "-1350670986",
        Set: "GoC",
        ImageFile: "024-Sychar",
        CardSides: {
          shared: {
            Name: "Sychar (GoC)",
            Alignment: "Neutral",
            SpecialAbility: "SITE: ... FORT: ...",
            IsCloud: false,
            IsMeek: false,
          },
          City: { Type: "City" },
          Fortress: { Type: "Fortress" },
          Site: { Type: "Site" },
        },
        ORDIR: ["John Card"],
      };

      const normalized = normalizeCard(rawSychar);
      expect(normalized.Type).toEqual(["City", "Fortress", "Site"]);
      expect(normalized.sides.map((s) => s.Type)).toEqual(["City", "Fortress", "Site"]);

      const p1 = {
        sessionId: "p1",
        name: "Player 1",
        deck: [],
        discard: [],
        reserve: [],
        territory: [],
        hand: [],
        banish: [],
        artifact: [],
        set_aside: [],
        land_of_bondage: [],
        land_of_redemption: [],
      };
      const room = {
        state: {
          round: 2,
          players: new Map([["p1", p1]]),
          battlefield: [],
        },
        cardLookup: new Map(),
      };

      const inDeck = CardFactory.createCard(normalized, "p1", "sychar_deck", ZONES.DECK);
      const inDiscard = CardFactory.createCard(normalized, "p1", "sychar_discard", ZONES.DISCARD);
      const inReserve = CardFactory.createCard(normalized, "p1", "sychar_reserve", ZONES.RESERVE);
      const inTerritoryUnset = CardFactory.createCard(normalized, "p1", "sychar_terr_unset", ZONES.TERRITORY);
      const inTerritoryAsSite = CardFactory.createCard(normalized, "p1", "sychar_terr_site", ZONES.TERRITORY);
      inTerritoryAsSite.inGameType = "Site";

      p1.deck.push(inDeck);
      p1.discard.push(inDiscard);
      p1.reserve.push(inReserve);
      p1.territory.push(inTerritoryUnset, inTerritoryAsSite);
      [inDeck, inDiscard, inReserve, inTerritoryUnset, inTerritoryAsSite].forEach((c) => room.cardLookup.set(c.id, c));

      for (const [scopeToken, expectedId] of [
        [AST_SCOPES.DECK, "sychar_deck"],
        [AST_SCOPES.DISCARD_PILE, "sychar_discard"],
        [AST_SCOPES.RESERVE_PILE, "sychar_reserve"],
      ]) {
        const res = TargetSelectionService.resolveEligibleTargets(
          room,
          p1,
          {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: "controller",
            scope: [scopeToken],
            target_type: "fortress",
            count: { fixed_value: 1 },
          },
          { room }
        );
        expect(res.eligibleCardIds).toEqual([expectedId]);
      }

      const inPlayRes = TargetSelectionService.resolveEligibleTargets(
        room,
        p1,
        {
          selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
          zone_owner: "controller",
          scope: [AST_SCOPES.IN_PLAY],
          target_type: "fortress",
          count: { fixed_value: 1 },
        },
        { room }
      );
      expect(inPlayRes.eligibleCardIds).toEqual(["sychar_terr_unset"]);
    });

    test("The Resurrection [UR+] (GoC) (310217779) matches Sychar (GoC) as good Gospel Fortress and Empty Tomb Hero in deck, and rejects evil Gospel Fortress / Sychar locked as Site", () => {
      const { AbilityLookup } = require("../src/ast/AbilityLookup");

      const rawSychar = {
        Id: "-1350670986",
        Set: "GoC",
        ImageFile: "024-Sychar",
        IsGospel: true,
        CardSides: {
          shared: {
            Name: "Sychar (GoC)",
            Alignment: "Neutral",
            SpecialAbility: "SITE: ... FORT: ...",
            IsCloud: false,
            IsMeek: false,
          },
          City: { Type: "City" },
          Fortress: { Type: "Fortress" },
          Site: { Type: "Site" },
        },
        ORDIR: ["John Card"],
      };
      const rawEvilFort = {
        Id: "-828161931",
        Set: "GoC",
        ImageFile: "Den_of_Thieves",
        IsGospel: true,
        CardSides: {
          top: { Name: "Den of Thieves (GoC)", Type: "Fortress", Alignment: "Evil" },
        },
        ORDIR: ["Matthew Card"],
      };
      const rawEmptyTombHero = {
        Id: "1959882489",
        Set: "GoC",
        ImageFile: "142-Joanna",
        IsCharacter: true,
        IsGospel: true,
        Testament: "NT",
        CardSides: {
          shared: {
            Alignment: "Good",
            Type: "Hero",
            IsHuman: true,
            ORDIR: ["Church", "Empty Tomb Hero", "Luke Card"],
          },
          top: { Name: "Joanna, the Generous (GoC)", Brigades: ["White"], Strength: 8, Toughness: 5 },
          bottom: { Name: "Joanna, Wife of Chuza (GoC)", Brigades: ["Clay"], Strength: 5, Toughness: 8 },
        },
        ORDIR: ["Church", "Empty Tomb Hero", "Luke Card"],
      };

      const normSychar = normalizeCard(rawSychar);
      const normEvilFort = normalizeCard(rawEvilFort);
      const normEmptyTomb = normalizeCard(rawEmptyTombHero);
      CardRepository.initialize([normSychar, normEvilFort, normEmptyTomb]);

      const p1 = {
        sessionId: "p1",
        name: "Player 1",
        deck: [],
        discard: [],
        reserve: [],
        territory: [],
        hand: [],
        banish: [],
        artifact: [],
        set_aside: [],
        land_of_bondage: [],
        land_of_redemption: [],
      };
      const room = {
        state: { round: 2, players: new Map([["p1", p1]]), battlefield: [] },
        cardLookup: new Map(),
      };

      const sycharDeck = CardFactory.createCard(normSychar, "p1", "sychar_res_deck", ZONES.DECK);
      const evilFortDeck = CardFactory.createCard(normEvilFort, "p1", "evil_fort_deck", ZONES.DECK);
      const joannaDeck = CardFactory.createCard(normEmptyTomb, "p1", "joanna_res_deck", ZONES.DECK);
      const sycharSiteInPlay = CardFactory.createCard(normSychar, "p1", "sychar_site_play", ZONES.TERRITORY);
      sycharSiteInPlay.inGameType = "Site";
      p1.deck.push(sycharDeck, evilFortDeck, joannaDeck);
      p1.territory.push(sycharSiteInPlay);
      [sycharDeck, evilFortDeck, joannaDeck, sycharSiteInPlay].forEach((c) => room.cardLookup.set(c.id, c));

      const resurrectionAbilities = AbilityLookup.resolveAbilities("310217779", {});
      const playFortAndHero = resurrectionAbilities.find((a) => a.ability_id === "resurrection_ur_play_fortress_and_hero");
      expect(playFortAndHero).toBeTruthy();

      const step1 = playFortAndHero.effects[0];
      const step2 = playFortAndHero.effects[1];

      const step1DeckRes = TargetSelectionService.resolveEligibleTargets(room, p1, step1.target, {
        room,
        actionType: step1.action,
        selectedPileId: "p1:deck",
      });
      expect(step1DeckRes.eligibleCardIds).toEqual(["sychar_res_deck"]);

      // Sychar locked as Site in Territory must NOT match good Fortress
      expect(
        TargetSelectionService.matchesFilter(sycharSiteInPlay, step1.target, {
          room,
          candidateZone: ZONES.TERRITORY,
        })
      ).toBe(false);

      const step2DeckRes = TargetSelectionService.resolveEligibleTargets(room, p1, step2.target, {
        room,
        actionType: step2.action,
        selectedPileId: "p1:deck",
      });
      expect(step2DeckRes.eligibleCardIds).toEqual(["joanna_res_deck"]);

      // Banding step (count: { min_value: 0, max_value: 3 }) exposes Territory NT human Heroes with minTargets=0, maxTargets=3
      const bandAbility = resurrectionAbilities.find((a) => a.ability_id === "resurrection_ur_band");
      expect(bandAbility).toBeTruthy();
      const h1 = CardFactory.createCard(normEmptyTomb, "p1", "nt_hero_1", ZONES.TERRITORY);
      const h2 = CardFactory.createCard(normEmptyTomb, "p1", "nt_hero_2", ZONES.TERRITORY);
      p1.territory.push(h1, h2);
      room.cardLookup.set(h1.id, h1);
      room.cardLookup.set(h2.id, h2);
      const bandRes = TargetSelectionService.resolveEligibleTargets(room, p1, bandAbility.effects[0].target, {
        room,
        actionType: bandAbility.effects[0].action,
      });
      expect(bandRes.eligibleCardIds).toEqual(["nt_hero_1", "nt_hero_2"]);
      expect(bandRes.minTargets).toBe(0);
      expect(bandRes.maxTargets).toBe(2);
      expect(bandRes.requiresSelection).toBe(true);
    });

    test("REG City rule: out-of-play counts as City/Fortress/Site, play choice offers ONLY Fortress & Site (never City), and in-play keeps City + chosen inGameType while rejecting unchosen type", () => {
      const { SideAttributeEvaluator } = require("../../shared/rules/SideAttributeEvaluator");
      const { PlayHandler } = require("../src/ast/handlers/PlayHandler");

      const rawSychar = {
        Id: "-1350670986",
        Set: "GoC",
        ImageFile: "024-Sychar",
        CardSides: {
          shared: {
            Name: "Sychar (GoC)",
            Alignment: "Neutral",
            SpecialAbility: "SITE: ... FORT: ...",
          },
          City: { Type: "City" },
          Fortress: { Type: "Fortress" },
          Site: { Type: "Site" },
        },
        ORDIR: ["John Card"],
      };
      const normSychar = normalizeCard(rawSychar);
      CardRepository.initialize([normSychar]);

      // 1. Out of play (Deck, Hand, Discard, Reserve): counts simultaneously as City, Fortress, and Site
      for (const zone of [ZONES.DECK, ZONES.HAND, ZONES.DISCARD, ZONES.RESERVE]) {
        const card = CardFactory.createCard(normSychar, "p1", `sychar_${zone}`, zone);
        expect(SideAttributeEvaluator.isCityCard(card)).toBe(true);
        expect(SideAttributeEvaluator.resolveEffectiveCardTypes(card)).toEqual(["City", "Fortress", "Site"]);
        expect(TargetSelectionService.matchesFilter(card, { target_type: "city" }, { candidateZone: zone })).toBe(true);
        expect(TargetSelectionService.matchesFilter(card, { target_type: "fortress" }, { candidateZone: zone })).toBe(true);
        expect(TargetSelectionService.matchesFilter(card, { target_type: "site" }, { candidateZone: zone })).toBe(true);
      }

      // 2. Playing a City card offers ONLY Fortress and Site — City must NEVER appear as a 3rd option
      const handSychar = CardFactory.createCard(normSychar, "p1", "sychar_play_choice", ZONES.HAND);
      const playChoice = PlayHandler._resolveMultiSidePlayChoice(
        handSychar,
        { target_type: "card" },
        { action: "play" },
        ZONES.TERRITORY,
        { state: { activePlayer: "p1" } },
        { sessionId: "p1" },
        {}
      );
      expect(playChoice.needsPrompt).toBe(true);
      expect(playChoice.choices.map((c) => c.inGameType)).toEqual(["Fortress", "Site"]);
      expect(playChoice.choices.some((c) => c.inGameType.toLowerCase() === "city")).toBe(false);

      // 3. In play: retains City + chosen inGameType, strictly rejects the unchosen type
      const asFortress = CardFactory.createCard(normSychar, "p1", "sychar_in_play_fort", ZONES.TERRITORY);
      asFortress.inGameType = "Fortress";
      expect(SideAttributeEvaluator.resolveEffectiveCardTypes(asFortress)).toEqual(["Fortress", "City"]);
      expect(TargetSelectionService.matchesFilter(asFortress, { target_type: "fortress" }, { candidateZone: ZONES.TERRITORY })).toBe(true);
      expect(TargetSelectionService.matchesFilter(asFortress, { target_type: "city" }, { candidateZone: ZONES.TERRITORY })).toBe(true);
      expect(TargetSelectionService.matchesFilter(asFortress, { target_type: "site" }, { candidateZone: ZONES.TERRITORY })).toBe(false);

      const asSite = CardFactory.createCard(normSychar, "p1", "sychar_in_play_site", ZONES.TERRITORY);
      asSite.inGameType = "Site";
      expect(SideAttributeEvaluator.resolveEffectiveCardTypes(asSite)).toEqual(["Site", "City"]);
      expect(TargetSelectionService.matchesFilter(asSite, { target_type: "site" }, { candidateZone: ZONES.TERRITORY })).toBe(true);
      expect(TargetSelectionService.matchesFilter(asSite, { target_type: "city" }, { candidateZone: ZONES.TERRITORY })).toBe(true);
      expect(TargetSelectionService.matchesFilter(asSite, { target_type: "fortress" }, { candidateZone: ZONES.TERRITORY })).toBe(false);
    });
  });
});

const { DeckValidator } = require("../../shared/DeckValidator");

function makeVanillaCard(id, type = "Hero", brigade = "Blue", name = null) {
  return {
    id,
    Name: name || `Card ${id}`,
    Type: [type],
    Brigade: brigade ? [brigade] : [],
    SpecialAbility: "",
    StarAbility: "",
    Legality: "Rotation",
  };
}

function makeSpecialCard(id, name, type = "Hero", brigade = ["Blue"], overrides = {}) {
  return {
    id,
    Name: name,
    Type: [type],
    Brigade: Array.isArray(brigade) ? brigade : [brigade],
    SpecialAbility: "Draw 1 card.",
    StarAbility: "",
    Legality: "Rotation",
    ...overrides,
  };
}

function buildValidBaseDeck(totalCards = 50, lostSouls = 7) {
  const main = [];
  for (let i = 0; i < lostSouls; i++) {
    main.push(makeVanillaCard(`ls_${i}`, "Lost Soul", "", `Lost Soul (Blank ${i})`));
  }
  for (let i = lostSouls; i < totalCards; i++) {
    main.push(makeVanillaCard(`hero_${i}`, "Hero", "Blue", `Unique Hero ${i}`));
  }
  return main;
}

describe("DeckValidator (Official Type I Deck Building Rules)", () => {
  test("accepts a valid 50-card Type I deck with exact 7 Lost Souls (including { card, quantity } input)", () => {
    const main = buildValidBaseDeck(50, 7);
    const res = DeckValidator.validate(main, [], "type_1");
    expect(res.isValid).toBe(true);
    expect(res.deckSize.isValid).toBe(true);
    expect(res.reserveSize.isValid).toBe(true);
    expect(res.dominants.isValid).toBe(true);
    expect(res.lostSouls.isValid).toBe(true);
    expect(res.lostSouls.current).toBe(7);
    expect(res.lostSouls.required).toBe(7);
    expect(DeckValidator.getRuleViolationMessages(res)).toEqual([]);

    // Also verify DeckEntry `{ card, quantity }` normalization (used by Deck Editor)
    const entryDeck = [
      { card: makeVanillaCard("ls_entry", "Lost Soul", "", "Lost Soul"), quantity: 7 },
      ...Array.from({ length: 43 }, (_, i) => ({
        card: makeVanillaCard(`entry_h_${i}`, "Hero", "Blue", `Entry Hero ${i}`),
        quantity: 1,
      })),
    ];
    expect(DeckValidator.validate(entryDeck, [], "type_1").isValid).toBe(true);
  });

  test("rejects decks below minimum size (< 50) or above maximum size (> 154)", () => {
    const tooSmall = buildValidBaseDeck(40, 7);
    const resSmall = DeckValidator.validate(tooSmall, [], "type_1");
    expect(resSmall.isValid).toBe(false);
    expect(resSmall.deckSize.isValid).toBe(false);

    const tooLarge = buildValidBaseDeck(155, 22);
    const resLarge = DeckValidator.validate(tooLarge, [], "type_1");
    expect(resLarge.isValid).toBe(false);
    expect(resLarge.deckSize.isValid).toBe(false);
  });

  test("enforces exact Lost Soul counts across deck sizes (50-56 => 7, 57-63 => 8, 148-154 => 21)", () => {
    // 50 cards with 6 Lost Souls (too few) or 8 Lost Souls (too many) must fail
    const tooFewLs = buildValidBaseDeck(50, 6);
    const resTooFew = DeckValidator.validate(tooFewLs, [], "type_1");
    expect(resTooFew.isValid).toBe(false);
    expect(resTooFew.lostSouls.isValid).toBe(false);

    const tooManyLs = buildValidBaseDeck(50, 8);
    const resTooMany = DeckValidator.validate(tooManyLs, [], "type_1");
    expect(resTooMany.isValid).toBe(false);
    expect(resTooMany.lostSouls.isValid).toBe(false);
    expect(DeckValidator.getRuleViolationMessages(resTooMany).join(" ")).toMatch(/exactly 7/i);

    // 56 cards with 7 Lost Souls is valid
    expect(DeckValidator.validate(buildValidBaseDeck(56, 7), [], "type_1").isValid).toBe(true);
    // 57 cards with 7 Lost Souls fails; with 8 Lost Souls passes
    expect(DeckValidator.validate(buildValidBaseDeck(57, 7), [], "type_1").isValid).toBe(false);
    expect(DeckValidator.validate(buildValidBaseDeck(57, 8), [], "type_1").isValid).toBe(true);
    // 154 cards with 21 Lost Souls passes
    expect(DeckValidator.validate(buildValidBaseDeck(154, 21), [], "type_1").isValid).toBe(true);
  });

  test("does not count Hopper Lost Soul towards the Type I Lost Soul requirement", () => {
    const main = buildValidBaseDeck(50, 6);
    main[49] = {
      id: "ls_hopper",
      Name: "Lost Soul (Hopper)",
      Type: ["Lost Soul"],
      Brigade: [],
      SpecialAbility: "This card does not count towards Lost Soul deck building requirements.",
    };
    const res = DeckValidator.validate(main, [], "type_1");
    expect(res.isValid).toBe(false);
    expect(res.lostSouls.current).toBe(6);
  });

  test("enforces Sites + Cities <= Lost Souls and Dominants <= Lost Souls across Main + Reserve", () => {
    const main = buildValidBaseDeck(50, 7);
    for (let i = 0; i < 7; i++) {
      main[7 + i] = makeVanillaCard(`site_${i}`, "Site", "", `Site ${i}`);
    }
    expect(DeckValidator.validate(main, [], "type_1").isValid).toBe(true);

    // 8th City in Reserve pushes Sites+Cities to 8 (> 7 Lost Souls)
    const reserveWithCity = [makeVanillaCard("city_8", "City", "", "Babylon City")];
    const resSites = DeckValidator.validate(main, reserveWithCity, "type_1");
    expect(resSites.isValid).toBe(false);
    expect(resSites.sitesAndCities.isValid).toBe(false);

    // 8 Dominants in Main exceeds 7 Lost Souls
    const mainDoms = buildValidBaseDeck(50, 7);
    for (let i = 0; i < 8; i++) {
      mainDoms[7 + i] = makeSpecialCard(`dom_${i}`, `Dominant ${i}`, "Dominant", []);
    }
    const resDoms = DeckValidator.validate(mainDoms, [], "type_1");
    expect(resDoms.isValid).toBe(false);
    expect(resDoms.dominants.isValid).toBe(false);
  });

  test("enforces copy limits across Main + Reserve (1 multi-brigade/dominant/SA-per-50, 3 vanilla single-brigade)", () => {
    // 2 copies of a Special Ability card across versions in 50-card deck => invalid
    const mainDupSa = buildValidBaseDeck(50, 7);
    mainDupSa[7] = makeSpecialCard("m1", "Moses (LoC)", "Hero", ["Blue"]);
    mainDupSa[8] = makeSpecialCard("m2", "Moses (Promo)", "Hero", ["Blue"]);
    const resSa = DeckValidator.validate(mainDupSa, [], "type_1");
    expect(resSa.isValid).toBe(false);
    expect(resSa.copyLimits.isValid).toBe(false);

    // 2 copies of the same Special Ability card in 100-card deck (14 LS) => allowed (2 per 100)
    const main100 = buildValidBaseDeck(100, 14);
    main100[14] = makeSpecialCard("m1", "Moses (LoC)", "Hero", ["Blue"]);
    main100[15] = makeSpecialCard("m2", "Moses (Promo)", "Hero", ["Blue"]);
    expect(DeckValidator.validate(main100, [], "type_1").isValid).toBe(true);

    // 2 copies of a Multi-Brigade card in 100-card deck => STILL max 1!
    const mainMulti = buildValidBaseDeck(100, 14);
    mainMulti[14] = makeSpecialCard("mb1", "Multi Hero (A)", "Hero", ["Blue", "Silver"]);
    mainMulti[15] = makeSpecialCard("mb2", "Multi Hero (B)", "Hero", ["Blue", "Silver"]);
    expect(DeckValidator.validate(mainMulti, [], "type_1").isValid).toBe(false);

    // 3 copies of Vanilla single-brigade Hero => valid; 4th copy in Reserve => invalid!
    const mainVanilla3 = buildValidBaseDeck(50, 7);
    mainVanilla3[7] = makeVanillaCard("v1", "Hero", "Blue", "Soldier");
    mainVanilla3[8] = makeVanillaCard("v2", "Hero", "Blue", "Soldier");
    mainVanilla3[9] = makeVanillaCard("v3", "Hero", "Blue", "Soldier");
    expect(DeckValidator.validate(mainVanilla3, [], "type_1").isValid).toBe(true);

    const resVanilla4 = DeckValidator.validate(
      mainVanilla3,
      [makeVanillaCard("v4", "Hero", "Blue", "Soldier")],
      "type_1",
    );
    expect(resVanilla4.isValid).toBe(false);
    expect(resVanilla4.copyLimits.isValid).toBe(false);
  });

  test("rejects Banned cards, Dominants/Lost Souls in Reserve, and Reserve > 10", () => {
    const mainBanned = buildValidBaseDeck(50, 7);
    mainBanned[10] = makeSpecialCard("b1", "Banned Card", "Hero", ["Blue"], { Legality: "Banned" });
    const resBanned = DeckValidator.validate(mainBanned, [], "type_1");
    expect(resBanned.isValid).toBe(false);
    expect(resBanned.bannedCards.isValid).toBe(false);

    const mainOk = buildValidBaseDeck(50, 7);
    const reserveDom = [makeSpecialCard("rdom", "Son of God", "Dominant", [])];
    const resDom = DeckValidator.validate(mainOk, reserveDom, "type_1");
    expect(resDom.isValid).toBe(false);
    expect(resDom.reserveSize.isValid).toBe(false);
    expect(resDom.reserveSize.hasDisallowedTypes).toBe(true);

    const reserveLs = [makeVanillaCard("rls", "Lost Soul", "", "Lost Soul (Reserve)")];
    const resLs = DeckValidator.validate(mainOk, reserveLs, "type_1");
    expect(resLs.isValid).toBe(false);
    expect(resLs.reserveSize.isValid).toBe(false);
    expect(resLs.reserveSize.hasDisallowedTypes).toBe(true);

    const reserve11 = Array.from({ length: 11 }, (_, i) =>
      makeVanillaCard(`res_${i}`, "Hero", "Red", `Reserve Hero ${i}`),
    );
    expect(DeckValidator.validate(mainOk, reserve11, "type_1").isValid).toBe(false);
  });
});

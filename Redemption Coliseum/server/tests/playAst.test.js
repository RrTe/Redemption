// server/tests/playAst.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { AstEffectRunner } = require("../src/ast/AstEffectRunner");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { AbilityResolver } = require("../src/ast/AbilityResolver");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const { PhasePlayTracker } = require("../src/services/PhasePlayTracker");
const {
  AST_ACTIONS,
  AST_ACTIVATION_MODES,
  AST_SELECTION_MODES,
  AST_SCOPES,
  AST_ZONE_OWNERS,
} = require("../../shared/astConstants");
const { PHASES } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");

describe("AST Play Handler (REG v11.1.0)", () => {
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
    state.currentPhase = PHASES.BATTLE;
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
    room.abilityResolver = new AbilityResolver(room);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("Plays Hero from Hand into Battle, recalculates battle numbers, records play, and triggers battle-entry ability", () => {
    const source = createCard({
      id: "src_1",
      Name: "Source Hero",
      Type: "Hero",
      Alignment: "Good",
      Brigade: "Gold",
      Strength: "5",
      Toughness: "5",
      IsCharacter: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const heroInHand = createCard({
      id: "h_hand",
      templateId: "tpl_battle_hero",
      Name: "Battle Hero",
      Type: "Hero",
      Alignment: "Good",
      Brigade: "Gold",
      Strength: "6",
      Toughness: "7",
      IsCharacter: true,
      SpecialAbility: "Draw 1.",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.HAND,
    });
    const drawCard = createCard({
      id: "d_top",
      Name: "Top Card",
      Type: "Enhancement",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.DECK,
    });
    [source, heroInHand, drawCard].forEach((c) => room.cardLookup.set(c.id, c));
    state.battlefield.push(source);
    p1.hand.push(heroInHand);
    p1.deck.push(drawCard);

    jest.spyOn(AbilityLookup, "hasLogic").mockImplementation((tid) => tid === "tpl_battle_hero");
    jest.spyOn(AbilityLookup, "hasModeledAbilities").mockImplementation((tid) => tid === "tpl_battle_hero");
    jest.spyOn(AbilityLookup, "resolveAbilities").mockImplementation((tid) => {
      if (tid !== "tpl_battle_hero") return [];
      return [
        {
          ability_id: "ab_hero_draw",
          activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
          trigger_event: "on_enters_battle",
          is_optional: false,
          conditions: [],
          effects: [{ step: 1, action: AST_ACTIONS.DRAW, target: { count: { fixed_value: 1 } } }],
        },
      ];
    });

    const res = AstEffectRunner.runAbility(
      {
        ability_id: "ab_play_hero",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.PLAY,
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.HAND],
              target_type: "hero",
              count: { fixed_value: 1 },
            },
            destination: "battle",
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id } }
    );

    expect(res.handled).toBe(true);
    expect(state.battlefield.map((c) => c.id)).toContain("h_hand");
    expect(state.battle.rescuerStrength).toBe(11);
    expect(PhasePlayTracker.getLastPlayedIds(room)).toContain("h_hand");
    expect(p1.hand.map((c) => c.id)).toContain("d_top");
  });

  test("Enhancement play into Battle enforces matching brigade and alignment", () => {
    const goldHero = createCard({
      id: "hero_gold",
      Name: "Gold Hero",
      Type: "Hero",
      Alignment: "Good",
      Brigade: "Gold",
      Strength: "5",
      Toughness: "5",
      IsCharacter: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const wrongBrigadeEnh = createCard({
      id: "enh_red",
      Name: "Red Enhancement",
      Type: "GE",
      Alignment: "Good",
      Brigade: "Red",
      Strength: "2",
      Toughness: "2",
      IsEnhancement: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.HAND,
    });
    const matchingEnh = createCard({
      id: "enh_gold",
      Name: "Gold Enhancement",
      Type: "GE",
      Alignment: "Good",
      Brigade: "Gold",
      Strength: "3",
      Toughness: "4",
      IsEnhancement: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.HAND,
    });
    [goldHero, wrongBrigadeEnh, matchingEnh].forEach((c) => room.cardLookup.set(c.id, c));
    state.battlefield.push(goldHero);
    p1.hand.push(wrongBrigadeEnh, matchingEnh);

    const res = AstEffectRunner.runAbility(
      {
        ability_id: "ab_play_enh",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.PLAY,
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.HAND],
              target_type: "enhancement",
              count: { fixed_value: 1 },
            },
            destination: "battle",
          },
        ],
      },
      { room, player: p1, card: goldHero, item: { cardId: goldHero.id } }
    );

    expect(res.handled).toBe(true);
    expect(res.snapshots[0].playedCards.map((c) => c.cardId)).toEqual(["enh_gold"]);
    expect(state.battlefield.map((c) => c.id)).toContain("enh_gold");
    expect(wrongBrigadeEnh.zone).toBe(ZONES.HAND);
    expect(state.battle.rescuerStrength).toBe(8);
  });

  test("Enhancement play outside Battle validates Territory character/brigade or Territory-class", () => {
    state.currentPhase = PHASES.PREPARATION;
    const source = createCard({
      id: "src_prep",
      Name: "Blue Hero",
      Type: "Hero",
      Alignment: "Good",
      Brigade: "Blue",
      IsCharacter: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.TERRITORY,
    });
    const mismatchEnh = createCard({
      id: "enh_purple",
      Name: "Purple Enh",
      Type: "GE",
      Alignment: "Good",
      Brigade: "Purple",
      IsEnhancement: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.HAND,
    });
    const territoryClassEnh = createCard({
      id: "enh_terr",
      Name: "Territory Enh",
      Type: "GE",
      Alignment: "Good",
      Brigade: "Blue",
      Class: "Territory",
      IsEnhancement: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.HAND,
    });
    const wrongBrigadeTcEnh = createCard({
      id: "enh_terr_purple",
      Name: "Wrong Brigade Territory Enh",
      Type: "GE",
      Alignment: "Good",
      Brigade: "Purple",
      Class: "Territory",
      IsEnhancement: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.HAND,
    });
    [source, mismatchEnh, territoryClassEnh, wrongBrigadeTcEnh].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p1.hand.push(mismatchEnh, territoryClassEnh, wrongBrigadeTcEnh);

    const res = AstEffectRunner.runAbility(
      {
        ability_id: "ab_play_terr_enh",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.PLAY,
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.HAND],
              target_type: "enhancement",
              count: { fixed_value: 2 },
            },
            destination: "territory",
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id } }
    );

    expect(res.handled).toBe(true);
    expect(res.snapshots[0].playedCards.map((c) => c.cardId)).toEqual(["enh_terr"]);
    expect(territoryClassEnh.zone).toBe(ZONES.TERRITORY);
    expect(mismatchEnh.zone).toBe(ZONES.HAND);
    expect(wrongBrigadeTcEnh.zone).toBe(ZONES.HAND);
  });

  test("Plays Character from Deck into Territory, shuffles Deck, and triggers immediate Territory AST ability", () => {
    state.currentPhase = PHASES.PREPARATION;
    const source = createCard({ id: "src_1", Name: "Caller", Type: "Artifact", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.TERRITORY });
    const d1 = createCard({ id: "d1", Name: "Filler", Type: "Enhancement", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const deckHero = createCard({
      id: "d_hero",
      templateId: "tpl_terr_hero",
      Name: "Territory Hero",
      Type: "Hero",
      Alignment: "Good",
      IsCharacter: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.DECK,
    });
    const d2 = createCard({ id: "d2", Name: "Top Draw", Type: "Enhancement", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    [source, d1, deckHero, d2].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p1.deck.push(d1, deckHero, d2);

    jest.spyOn(AbilityLookup, "hasLogic").mockImplementation((tid) => tid === "tpl_terr_hero");
    jest.spyOn(AbilityLookup, "resolveAbilities").mockImplementation((tid) => {
      if (tid !== "tpl_terr_hero") return [];
      return [
        {
          ability_id: "ab_terr_draw",
          activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
          trigger_event: "on_put_in_territory",
          is_optional: false,
          conditions: [],
          effects: [{ step: 1, action: AST_ACTIONS.DRAW, target: { count: { fixed_value: 1 } } }],
        },
      ];
    });

    const shuffleSpy = jest.spyOn(require("../src/services/cardService"), "shuffle");
    const res = AstEffectRunner.runAbility(
      {
        ability_id: "ab_play_from_deck",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.PLAY,
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.DECK],
              target_type: "hero",
              count: { fixed_value: 1 },
            },
            destination: "territory",
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id } }
    );

    expect(res.handled).toBe(true);
    expect(room.cardLookup.get("d_hero").zone).toBe(ZONES.TERRITORY);
    expect(shuffleSpy).toHaveBeenCalledTimes(1);
    expect(res.snapshots[0].deckOrderSnapshots[0].previousCardIds).toEqual(["d1", "d_hero", "d2"]);
    expect(p1.hand).toHaveLength(1);
  });

  test("Plays Lost Soul to Land of Bondage and Dominant to Territory triggering onDominantPlayed", () => {
    const source = createCard({ id: "src_1", Name: "Source", Type: "Hero", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.TERRITORY });
    const lostSoul = createCard({ id: "ls_1", Name: "Lost Soul", Type: "Lost Soul", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    const dominant = createCard({ id: "dom_1", templateId: "tpl_dom", Name: "Good Dominant", Type: "Dominant", Alignment: "Good", SpecialAbility: "Test", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.HAND });
    [source, lostSoul, dominant].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p1.deck.push(lostSoul);
    p1.hand.push(dominant);

    const domSpy = jest.spyOn(require("../src/services/BattleTriggerService").BattleTriggerService, "onDominantPlayed");

    const lsRes = AstEffectRunner.runAbility(
      {
        ability_id: "ab_play_ls",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.PLAY,
            target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.DECK], target_type: "lost_soul" },
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id } }
    );
    expect(lsRes.handled).toBe(true);
    expect(room.cardLookup.get("ls_1").zone).toBe(ZONES.LAND_OF_BONDAGE);

    const domRes = AstEffectRunner.runAbility(
      {
        ability_id: "ab_play_dom",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.PLAY,
            target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.HAND], target_type: "dominant", count: { fixed_value: 1 } },
            destination: "battle",
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id } }
    );
    expect(domRes.handled).toBe(true);
    expect(room.cardLookup.get("dom_1").zone).toBe(ZONES.TERRITORY);
    expect(domSpy).toHaveBeenCalledTimes(1);
  });

  test("Round-1 Reserve block prevents playing from Reserve in Round 1 and paired search -> play + Undo work cleanly", () => {
    const source = createCard({
      id: "src_1",
      Name: "Battle Leader",
      Type: "Hero",
      Alignment: "Good",
      Strength: "5",
      Toughness: "5",
      IsCharacter: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const resHero = createCard({
      id: "res_hero",
      Name: "Reserve Hero",
      Type: "Hero",
      Alignment: "Good",
      Strength: "4",
      Toughness: "4",
      IsCharacter: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.RESERVE,
    });
    const deckHero = createCard({
      id: "deck_hero",
      Name: "Deck Hero",
      Type: "Hero",
      Alignment: "Good",
      Strength: "6",
      Toughness: "6",
      IsCharacter: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.DECK,
    });
    const deckFiller = createCard({ id: "deck_f", Name: "Filler", Type: "Enhancement", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.DECK });
    [source, resHero, deckHero, deckFiller].forEach((c) => room.cardLookup.set(c.id, c));
    state.battlefield.push(source);
    p1.reserve.push(resHero);
    p1.deck.push(deckFiller, deckHero);

    state.round = 1;
    const r1Res = AstEffectRunner.runAbility(
      {
        ability_id: "ab_play_reserve",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.PLAY,
            target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.RESERVE_PILE], target_type: "hero", count: { fixed_value: 1 } },
            destination: "battle",
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id } }
    );
    expect(r1Res.snapshots[0].movedCards).toHaveLength(0);
    expect(resHero.zone).toBe(ZONES.RESERVE);

    state.round = 2;
    const pairedRes = AstEffectRunner.runAbility(
      {
        ability_id: "ab_search_play",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.SEARCH,
            creates_context_scope: true,
            target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.DECK], target_type: "hero", count: { fixed_value: 1 } },
          },
          {
            step: 2,
            action: AST_ACTIONS.PLAY,
            target: { selection_mode: AST_SELECTION_MODES.CHAINED_TARGET, zone_owner: AST_ZONE_OWNERS.CONTROLLER, scope: [AST_SCOPES.CONTEXT_SCOPE], target_type: "hero", ref_step: 1 },
            destination: "battle",
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id } }
    );

    expect(pairedRes.handled).toBe(true);
    expect(state.battlefield.map((c) => c.id)).toContain("deck_hero");
    expect(state.battle.rescuerStrength).toBe(11);
    expect(PhasePlayTracker.getLastPlayedIds(room)).toContain("deck_hero");

    for (let i = pairedRes.snapshots.length - 1; i >= 0; i--) {
      EffectMutationReverser.revertSnapshot(room, pairedRes.snapshots[i], p1, { isUndo: true });
    }
    require("../src/services/BattleService").BattleService.recalculate(room);

    expect(room.cardLookup.get("deck_hero").zone).toBe(ZONES.DECK);
    expect(p1.deck.map((c) => c.id)).toEqual(["deck_f", "deck_hero"]);
    expect(PhasePlayTracker.getLastPlayedIds(room)).not.toContain("deck_hero");
    expect(state.battle.rescuerStrength).toBe(5);
  });

  test("rejects playing the sourceCard itself via manual play selection while still allowing distinct copies", () => {
    const ec = createCard({
      id: "ec_host",
      Name: "Host EC",
      Type: "Evil Character",
      Alignment: "Evil",
      Brigade: "Black",
      IsCharacter: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.TERRITORY,
    });
    const maskA = createCard({
      id: "mask_a",
      Name: "Mask of Arrogance (Roots)",
      Type: "Evil Enhancement",
      Alignment: "Evil",
      Brigade: "Black",
      Class: "Territory",
      IsEnhancement: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.HAND,
    });
    const maskB = createCard({
      id: "mask_b",
      Name: "Mask of Arrogance (Roots)",
      Type: "Evil Enhancement",
      Alignment: "Evil",
      Brigade: "Black",
      Class: "Territory",
      IsEnhancement: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.HAND,
    });
    [ec, maskA, maskB].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(ec);
    p1.hand.push(maskA, maskB);

    const playEffect = {
      step: 1,
      action: AST_ACTIONS.PLAY,
      destination: "territory",
      target: {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        zone_owner: AST_ZONE_OWNERS.CONTROLLER,
        scope: [AST_SCOPES.HAND],
        target_type: "evil_enhancement",
        count: { fixed_value: 1 },
      },
    };

    const { TargetSelectionService } = require("../src/ast/TargetSelectionService");
    const eligible = TargetSelectionService.resolveEligibleTargets(room, p1, playEffect.target, {
      room,
      sourceCard: maskA,
      actionType: AST_ACTIONS.PLAY,
      effect: playEffect,
    });
    expect(eligible.eligibleCardIds).toEqual(["mask_b"]);
    expect(eligible.eligibleCardIds).not.toContain("mask_a");

    const selfAttempt = AstEffectRunner.runAbility(
      { ability_id: "ab_self_play_guard", effects: [playEffect] },
      { room, player: p1, card: maskA, item: { cardId: maskA.id }, options: { targetCardIds: ["mask_a"] } }
    );
    expect(selfAttempt.snapshots[0].movedCards).toHaveLength(0);
    expect(room.cardLookup.get("mask_a").zone).toBe(ZONES.HAND);
  });

  test("Plays Lost Soul and Evil Character from opponent deck into opponent zones when destination_owner is 'opponent', with Undo and Reapply", () => {
    state.currentPhase = PHASES.PREPARATION;
    const source = createCard({
      id: "src_dp",
      Name: "David's Prayer [K]",
      Type: "Good Enhancement",
      Alignment: "Good",
      Class: "Territory",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.TERRITORY,
    });
    const oppFillerTop = createCard({
      id: "opp_top",
      Name: "Opponent Filler Top",
      Type: "Hero",
      Alignment: "Good",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.DECK,
    });
    const oppLs = createCard({
      id: "opp_ls",
      Name: "Opponent Lost Soul",
      Type: "Lost Soul",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.DECK,
    });
    const oppEc = createCard({
      id: "opp_ec",
      Name: "Opponent Evil Character",
      Type: "Evil Character",
      Alignment: "Evil",
      IsCharacter: true,
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.DECK,
    });
    const oppFillerBot = createCard({
      id: "opp_bot",
      Name: "Opponent Filler Bottom",
      Type: "Enhancement",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.DECK,
    });
    [source, oppFillerTop, oppLs, oppEc, oppFillerBot].forEach((c) => room.cardLookup.set(c.id, c));
    p1.territory.push(source);
    p2.deck.push(oppFillerTop, oppLs, oppEc, oppFillerBot);

    const res = AstEffectRunner.runAbility(
      {
        ability_id: "davids_prayer_play_lost_soul_and_evil_character",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.PLAY,
            destination: "in_play",
            destination_owner: AST_ZONE_OWNERS.OPPONENT,
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.OPPONENT,
              scope: [AST_SCOPES.DECK],
              target_type: "lost_soul",
              count: { fixed_value: 1 },
            },
          },
          {
            step: 2,
            action: AST_ACTIONS.PLAY,
            destination: "in_play",
            destination_owner: AST_ZONE_OWNERS.OPPONENT,
            dependency: "if_you_do",
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.OPPONENT,
              scope: [AST_SCOPES.DECK],
              target_type: "evil_character",
              alignment: "evil",
              count: { fixed_value: 1 },
            },
          },
        ],
      },
      { room, player: p1, card: source, item: { cardId: source.id } }
    );

    expect(res.handled).toBe(true);
    expect(p1.territory.map((c) => c.id)).toEqual(["src_dp"]);
    expect(p2[ZONES.LAND_OF_BONDAGE].map((c) => c.id)).toEqual(["opp_ls"]);
    expect(p2.territory.map((c) => c.id)).toEqual(["opp_ec"]);
    expect(room.cardLookup.get("opp_ec").controllerId).toBe("p2");
    expect(room.cardLookup.get("opp_ls").controllerId).toBe("p2");

    // Undo restores both cards back to p2.deck in exact original order
    for (let i = res.snapshots.length - 1; i >= 0; i--) {
      EffectMutationReverser.revertSnapshot(room, res.snapshots[i], p1, { isUndo: true });
    }
    expect(p2.territory).toHaveLength(0);
    expect(p2[ZONES.LAND_OF_BONDAGE]).toHaveLength(0);
    expect(p2.deck.map((c) => c.id)).toEqual(["opp_top", "opp_ls", "opp_ec", "opp_bot"]);
    expect(room.cardLookup.get("opp_ec").controllerId).toBe("p2");

    // Reapply moves both cards back into opponent zones with opponent controllerId
    const { EffectMutationReapplier } = require("../src/ast/EffectMutationReapplier");
    for (let i = 0; i < res.snapshots.length; i++) {
      EffectMutationReapplier.reapplySnapshot(room, res.snapshots[i], p1);
    }
    expect(p1.territory.map((c) => c.id)).toEqual(["src_dp"]);
    expect(p2[ZONES.LAND_OF_BONDAGE].map((c) => c.id)).toEqual(["opp_ls"]);
    expect(p2.territory.map((c) => c.id)).toEqual(["opp_ec"]);
    expect(room.cardLookup.get("opp_ec").controllerId).toBe("p2");
  });

  test("Sets inGameType='Fortress' automatically when Sychar (GoC) is played via The Resurrection (target_type: 'fortress')", () => {
    const { partitionTerritoryBoardCards } = require("../../shared/rules/BoardZoneProjection");
    const { cardDatabase } = require("../src/data/cardDatabase");
    const { CardFactory } = require("../src/factories/CardFactory");

    const sycharDef = cardDatabase.find((c) => String(c.id) === "-1350670986");
    expect(sycharDef).toBeDefined();

    const sychar = CardFactory.createCard(sycharDef, "p1", "sychar_1", ZONES.DECK, "p1");
    const resurrection = createCard({
      id: "res_1",
      templateId: "246634138",
      Name: "The Resurrection (GoC)",
      Type: "GE",
      Alignment: "Good",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    p1.deck.push(sychar);
    state.battlefield.push(resurrection);
    room.cardLookup.set(sychar.id, sychar);
    room.cardLookup.set(resurrection.id, resurrection);

    const res = AstEffectRunner.runAbility(
      {
        ability_id: "resurrection_play_fortress_and_hero",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.PLAY,
            destination: "in_play",
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.DECK, AST_SCOPES.DISCARD_PILE],
              target_type: "fortress",
              alignment: "good",
              is_gospel: true,
              count: { fixed_value: 1 },
            },
          },
        ],
      },
      {
        room,
        player: p1,
        card: resurrection,
        item: { id: "it_res", cardId: resurrection.id, controllerId: "p1" },
        options: { targetCardIds: [sychar.id] },
      }
    );

    expect(res.handled).toBe(true);
    expect(p1.territory.map((c) => c.id)).toContain(sychar.id);
    const playedSychar = p1.territory.find((c) => c.id === sychar.id);
    expect(playedSychar.inGameType).toBe("Fortress");
    expect(playedSychar.zone).toBe(ZONES.TERRITORY);

    const projection = partitionTerritoryBoardCards(p1);
    expect(projection.fortresses.map((c) => c.id)).toContain(sychar.id);
    expect(projection.unmanagedCards.map((c) => c.id)).not.toContain(sychar.id);
  });

  test("Prompts for inGameType when a multi-side card (Sychar) is played without a specific target_type and applies chosen type", () => {
    const { AST_MESSAGES } = require("../../shared/astConstants");
    const { ChronicleItem } = require("../src/state/EffectChronicleState");
    const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
    const { cardDatabase } = require("../src/data/cardDatabase");
    const { CardFactory } = require("../src/factories/CardFactory");

    const sycharDef = cardDatabase.find((c) => String(c.id) === "-1350670986");
    const sychar = CardFactory.createCard(sycharDef, "p1", "sychar_prompt", ZONES.DECK, "p1");
    const source = createCard({
      id: "src_generic_play",
      templateId: "tpl_generic_play",
      Name: "Generic Play Source",
      Type: "Hero",
      Alignment: "Good",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.TERRITORY,
    });
    p1.deck.push(sychar);
    p1.territory.push(source);
    room.cardLookup.set(sychar.id, sychar);
    room.cardLookup.set(source.id, source);

    const genericAbility = {
      ability_id: "ab_play_any_card",
      activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
      is_optional: false,
      conditions: [],
      effects: [
        {
          step: 1,
          action: AST_ACTIONS.PLAY,
          destination: "in_play",
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: AST_ZONE_OWNERS.CONTROLLER,
            scope: [AST_SCOPES.DECK],
            target_type: "card",
            count: { fixed_value: 1 },
          },
        },
      ],
    };
    jest.spyOn(AbilityLookup, "hasLogic").mockImplementation((tid) => tid === "tpl_generic_play");
    jest.spyOn(AbilityLookup, "resolveAbilities").mockImplementation((tid) =>
      tid === "tpl_generic_play" ? [genericAbility] : []
    );

    const item = new ChronicleItem({
      id: "it_prompt_sychar",
      cardId: source.id,
      templateId: source.templateId,
      abilityId: "ab_play_any_card",
      controllerId: "p1",
      title: source.Name,
    });
    state.effectChronicle.items.push(item);
    state.effectChronicle.isResolving = true;
    state.effectChronicle.priorityPlayerId = "p1";

    const firstRes = room.abilityResolver.resolve(item, { targetCardIds: [sychar.id] });
    expect(firstRes.awaitingConfirmation).toBe(true);
    expect(item._pendingPlayTypeSelection).toBeDefined();
    expect(room.clients[0].send).toHaveBeenCalledWith(
      AST_MESSAGES.REQUEST_OPTIONAL_ABILITY,
      expect.objectContaining({
        itemId: item.id,
        cardId: sychar.id,
        action: "choose",
        allowDecline: false,
        choices: expect.arrayContaining([
          expect.objectContaining({ abilityId: "play_type:Fortress|Neutral", label: "Fortress" }),
          expect.objectContaining({ abilityId: "play_type:Site|Neutral", label: "Site" }),
        ]),
      })
    );

    const respondCmd = new RespondOptionalAbilityCommand(room, room.clients[0]);
    respondCmd.execute({
      itemId: item.id,
      accepted: true,
      chosenAbilityId: "play_type:Site|Neutral",
    });

    const played = p1.territory.find((c) => c.id === sychar.id);
    expect(played).toBeDefined();
    expect(played.inGameType).toBe("Site");
    expect(played.zone).toBe(ZONES.TERRITORY);
  });

  test("Routes multi-side Artifact/Fortress card to Artifact zone when effect requires target_type 'artifact'", () => {
    const dualArtFort = createCard({
      id: "dual_art_fort",
      Name: "Dual Shrine",
      Type: "Artifact/Fortress",
      Alignment: "Good",
      sides: [
        { Type: "Artifact", Alignment: "Good" },
        { Type: "Fortress", Alignment: "Good" },
      ],
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.DECK,
    });
    const source = createCard({
      id: "src_art_play",
      Name: "Artifact Caller",
      Type: "Hero",
      Alignment: "Good",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.TERRITORY,
    });
    p1.deck.push(dualArtFort);
    p1.territory.push(source);
    room.cardLookup.set(dualArtFort.id, dualArtFort);
    room.cardLookup.set(source.id, source);

    const res = AstEffectRunner.runAbility(
      {
        ability_id: "ab_play_art",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.PLAY,
            destination: "in_play",
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.DECK],
              target_type: "artifact",
              count: { fixed_value: 1 },
            },
          },
        ],
      },
      {
        room,
        player: p1,
        card: source,
        item: { id: "it_art", cardId: source.id, controllerId: "p1" },
        options: { targetCardIds: [dualArtFort.id] },
      }
    );

    expect(res.handled).toBe(true);
    const placed = p1.artifact.find((c) => c.id === dualArtFort.id);
    expect(placed).toBeDefined();
    expect(placed.inGameType).toBe("Artifact");
    expect(placed.zone).toBe(ZONES.ARTIFACT);
  });
});

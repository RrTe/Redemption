// server/tests/boardAndZoneHandlersAst.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { AstEffectRunner } = require("../src/ast/AstEffectRunner");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { AbilityResolver } = require("../src/ast/AbilityResolver");
const { TargetSelectionService } = require("../src/ast/TargetSelectionService");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const { EffectMutationReapplier } = require("../src/ast/EffectMutationReapplier");
const { EffectLabelFormatter } = require("../src/ast/EffectLabelFormatter");
const { BattleService } = require("../src/services/BattleService");
const { BattleTriggerService } = require("../src/services/BattleTriggerService");
const { EffectChronicleService } = require("../src/services/EffectChronicleService");
const { SpecialInitiativeService } = require("../src/services/SpecialInitiativeService");
const { ResolveChronicleCommand } = require("../src/commands/ResolveChronicleCommand");
const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
const { MoveCardCommand } = require("../src/commands/MoveCardCommand");
const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
const { UpdateCardStateCommand } = require("../src/commands/UpdateCardStateCommand");
const { UndoManager } = require("../src/managers/UndoManager");
const { AST_ACTIONS, AST_MESSAGES, AST_SELECTION_MODES, AST_SCOPES } = require("../../shared/astConstants");
const { CHRONICLE_ACTIONS } = require("../../shared/effectChronicleConstants");
const { PHASES } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");
const { MAX_HAND_SIZE } = require("../../shared/card-constants");

describe("Paket 1 AST Zone & Board Handlers", () => {
  let room;
  let state;
  let p1;
  let p2;
  let client1;
  let client2;

  const createCard = (props) => {
    const card = new Card();
    Object.assign(card, props);
    return card;
  };

  const addToZone = (player, zone, props) => {
    const card = createCard({
      controllerId: player.sessionId,
      originalOwnerId: player.sessionId,
      zone,
      ...props,
    });
    if (zone === ZONES.BATTLEFIELD) {
      state.battlefield.push(card);
    } else {
      player[zone].push(card);
    }
    room.cardLookup.set(card.id, card);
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

    client1 = { sessionId: "p1", send: jest.fn() };
    client2 = { sessionId: "p2", send: jest.fn() };

    room = {
      state,
      clients: [client1, client2],
      cardLookup: new Map(),
      broadcast: jest.fn(),
      broadcastGameLog: jest.fn(),
      chatHistory: [],
    };
    room.abilityResolver = new AbilityResolver(room);
  });

  test("registers all 6 Paket 1 actions in AstEffectRunner", () => {
    expect(AstEffectRunner.isActionSupported(AST_ACTIONS.WITHDRAW)).toBe(true);
    expect(AstEffectRunner.isActionSupported(AST_ACTIONS.SHUFFLE)).toBe(true);
    expect(AstEffectRunner.isActionSupported(AST_ACTIONS.CAPTURE)).toBe(true);
    expect(AstEffectRunner.isActionSupported(AST_ACTIONS.RESERVE)).toBe(true);
    expect(AstEffectRunner.isActionSupported(AST_ACTIONS.SET_ASIDE)).toBe(true);
    expect(AstEffectRunner.isActionSupported(AST_ACTIONS.EXCHANGE)).toBe(true);
  });

  describe("1. Withdraw (AST_ACTIONS.WITHDRAW)", () => {
    test("3752659 Abandonment (EC) withdraws Heroes in battle to originalOwnerId territory, clears banding, and recalculates battle", () => {
      const hero1 = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "h1",
        Name: "Attacking Hero 1",
        Type: "Hero",
        Alignment: "Good",
        Strength: "6",
        Toughness: "6",
        IsCharacter: true,
        isBanded: true,
        bandedTo: "h2",
        controllerId: "p1", // temporary control by attacker p1
        originalOwnerId: "p2",
      });
      const hero2 = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "h2",
        Name: "Attacking Hero 2",
        Type: "Hero",
        Alignment: "Good",
        Strength: "4",
        Toughness: "4",
        IsCharacter: true,
        controllerId: "p1",
        originalOwnerId: "p1",
      });
      const territoryHero = addToZone(p1, ZONES.TERRITORY, {
        id: "h_terr",
        Name: "Territory Hero",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
      });
      const ec = addToZone(p2, ZONES.BATTLEFIELD, {
        id: "ec_ab",
        templateId: "3752659",
        Name: "Abandonment (EC)",
        Type: "Evil Character",
        Alignment: "Evil",
        Strength: "5",
        Toughness: "5",
        IsCharacter: true,
      });
      BattleService.recalculate(room);
      expect(state.battle.rescuerStrength).toBe(10);

      const ab = AbilityLookup.resolveAbilities("3752659", { card: ec })[0];
      const res = AstEffectRunner.runAbility(ab, {
        room,
        player: p2,
        item: { cardId: ec.id },
      });

      // Triggers Special Initiative because all p1's Heroes are targeted
      expect(res.awaitingSpecialInitiative).toBe(true);
      expect(state.battle.specialInitiativePlayerId).toBe("p1");

      // Declining Special Initiative completes withdraw
      const finalRes = AstEffectRunner.runAbility(ab, {
        room,
        player: p2,
        item: { cardId: ec.id },
        options: { specialInitiativeDeclined: true },
      });

      expect(finalRes.handled).toBe(true);
      expect(p2.territory.some((c) => c.id === "h1")).toBe(true);
      expect(p1.territory.some((c) => c.id === "h2")).toBe(true);
      expect(state.battlefield.some((c) => c.id === "h1" || c.id === "h2")).toBe(false);
      expect(room.cardLookup.get("h1").isBanded).toBe(false);
      expect(room.cardLookup.get("h1").bandedTo).toBe("");
      expect(room.cardLookup.get("h1").controllerId).toBe("p2");
      expect(state.battle.rescuerStrength).toBe(0);
      expect(territoryHero.zone).toBe(ZONES.TERRITORY);

      // Chronicle Undo returns withdrawn Heroes back to battlefield with banding restored
      EffectMutationReverser.revertSnapshots(room, finalRes.snapshots, p2);
      expect(state.battlefield.some((c) => c.id === "h1")).toBe(true);
      expect(state.battlefield.some((c) => c.id === "h2")).toBe(true);
      expect(room.cardLookup.get("h1").isBanded).toBe(true);
      expect(room.cardLookup.get("h1").bandedTo).toBe("h2");
      expect(room.cardLookup.get("h1").controllerId).toBe("p1");
    });

    test("excludes territory characters from withdraw eligibility and respects protection", () => {
      const terrHero = addToZone(p1, ZONES.TERRITORY, {
        id: "h_t",
        Name: "Safe Hero",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
      });
      const protectedHero = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "h_prot",
        Name: "Protected Hero",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        isProtected: true,
        _protection: { actions: ["withdraw"] },
      });
      const src = addToZone(p2, ZONES.BATTLEFIELD, {
        id: "ec_src",
        Name: "Evil Source",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
      });

      const eligible = TargetSelectionService.resolveEligibleTargets(
        room,
        p2,
        { scope: [AST_SCOPES.IN_PLAY], target_type: "hero", zone_owner: "opponent" },
        { sourceCard: src, actionType: AST_ACTIONS.WITHDRAW }
      );
      expect(eligible.eligibleCardIds).toEqual([]);
      expect(terrHero.zone).toBe(ZONES.TERRITORY);
      expect(protectedHero.zone).toBe(ZONES.BATTLEFIELD);
    });
  });

  describe("2. Shuffle (AST_ACTIONS.SHUFFLE)", () => {
    test("488630912 Japheth's Wife shuffles selected deck and Chronicle Undo restores exact deck order", () => {
      const d1 = addToZone(p1, ZONES.DECK, { id: "d1", Name: "Card 1" });
      const d2 = addToZone(p1, ZONES.DECK, { id: "d2", Name: "Card 2" });
      const d3 = addToZone(p1, ZONES.DECK, { id: "d3", Name: "Card 3" });
      const d4 = addToZone(p1, ZONES.DECK, { id: "d4", Name: "Card 4" });
      const wife = addToZone(p1, ZONES.TERRITORY, {
        id: "wife_1",
        templateId: "488630912",
        Name: "Japheth's Wife",
        Type: "Hero",
        Alignment: "Good",
      });

      const ab = AbilityLookup.resolveAbilities("488630912", { card: wife })[0];
      EffectChronicleService.enqueueCards(room, [{ card: wife, abilityId: ab.ability_id }], "p1", "PLAY");

      // Execute optional -> accept -> automatic_all controller deck shuffle executes immediately
      const item = state.effectChronicle.items[0];
      const execCmd = new ResolveChronicleCommand(room, client1);
      execCmd.execute({
        action: CHRONICLE_ACTIONS.EXECUTE,
        itemId: item.id,
        accepted: true,
      });

      expect(p1.deck.map((c) => c.id).sort()).toEqual([d1.id, d2.id, d3.id, d4.id].sort());

      // Chronicle Undo via ResolveChronicleCommand.undo() restores exact pre-shuffle order
      execCmd.undo();
      expect(p1.deck.map((c) => c.id)).toEqual(["d1", "d2", "d3", "d4"]);
    });

    test("moves battle card into owner deck, shuffles, checks Special Initiative & Protection, and Undo restores both card & deck order", () => {
      addToZone(p2, ZONES.DECK, { id: "p2_d1", Name: "Deck 1" });
      addToZone(p2, ZONES.DECK, { id: "p2_d2", Name: "Deck 2" });
      addToZone(p2, ZONES.DECK, { id: "p2_d3", Name: "Deck 3" });
      const ec = addToZone(p2, ZONES.BATTLEFIELD, {
        id: "ec_shuf",
        Name: "Target Evil",
        Type: "Evil Character",
        Alignment: "Evil",
        Strength: "5",
        Toughness: "5",
        IsCharacter: true,
      });
      const protEc = addToZone(p2, ZONES.TERRITORY, {
        id: "ec_prot",
        Name: "Protected Evil",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
        isProtected: true,
        _protection: { actions: ["shuffle"] },
      });
      const hero = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "h_src",
        Name: "Hero Source",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
      });
      BattleService.recalculate(room);

      const ability = {
        ability_id: "ab_shuffle_ec",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.SHUFFLE,
            target: {
              selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
              zone_owner: "opponent",
              scope: [AST_SCOPES.IN_PLAY],
              target_type: "evil_character",
            },
          },
        ],
      };

      const siRes = AstEffectRunner.runAbility(ability, { room, player: p1, item: { cardId: hero.id } });
      expect(siRes.awaitingSpecialInitiative).toBe(true);
      expect(state.battle.specialInitiativePlayerId).toBe("p2");

      const doneRes = AstEffectRunner.runAbility(ability, {
        room,
        player: p1,
        item: { cardId: hero.id },
        options: { specialInitiativeDeclined: true },
      });
      expect(doneRes.handled).toBe(true);
      expect(p2.deck.length).toBe(4);
      expect(p2.deck.some((c) => c.id === ec.id)).toBe(true);
      expect(protEc.zone).toBe(ZONES.TERRITORY);
      expect(state.battle.blockerStrength).toBe(0);

      EffectMutationReverser.revertSnapshots(room, doneRes.snapshots, p1);
      expect(state.battlefield.some((c) => c.id === ec.id)).toBe(true);
      expect(p2.deck.map((c) => c.id)).toEqual(["p2_d1", "p2_d2", "p2_d3"]);
    });
  });

  describe("3. Capture (AST_ACTIONS.CAPTURE)", () => {
    test("1661313121 Hosea captures opponent EC into capturing player's Land of Bondage, discards equipped weapon, checks Enhancement protection inheritance, SI, and Undo", () => {
      const hosea = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "hosea_1",
        templateId: "1661313121",
        Name: "Hosea (FooF)",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Teal",
        Strength: "5",
        Toughness: "5",
        IsCharacter: true,
      });
      const weapon = addToZone(p2, ZONES.BATTLEFIELD, {
        id: "wpn_1",
        Name: "Enemy Spear",
        Type: "Evil Enhancement",
        Alignment: "Evil",
        IsEnhancement: true,
        attachedTo: "ec_cap",
      });
      const ecCap = addToZone(p2, ZONES.BATTLEFIELD, {
        id: "ec_cap",
        Name: "Assyrian Captain",
        Type: "Evil Character",
        Alignment: "Evil",
        Testament: "OT",
        Identifier: "Human",
        SpecialAbility: "May band to an Evil Character.",
        Strength: "7",
        Toughness: "7",
        IsCharacter: true,
        ORDIR: ["O.T. Evil Character", "Human"],
      });
      BattleService.recalculate(room);

      // Protection with Enhancement inheritance: protect ecCap from Good Heroes (and Enhancements used by Good Heroes)
      const enhSrc = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "ge_cap",
        Name: "Righteous Capture",
        Type: "Good Enhancement",
        Alignment: "Good",
        Brigade: "Teal",
        IsEnhancement: true,
      });
      ecCap.isProtected = true;
      ecCap._protection = {
        actions: ["capture"],
        card_sources: [{ target_type: "hero", alignment: "good" }],
      };
      const blockedEligible = TargetSelectionService.resolveEligibleTargets(
        room,
        p1,
        { scope: [AST_SCOPES.BATTLE], target_type: "evil_character", zone_owner: "opponent" },
        { room, sourceCard: enhSrc, actorCard: hosea, actionType: AST_ACTIONS.CAPTURE }
      );
      expect(blockedEligible.eligibleCardIds).toEqual([]);

      // Remove protection -> test real Hosea capture + SI + REG 1153 attached discard + Undo
      ecCap.isProtected = false;
      ecCap._protection = null;

      const hoseaAb = AbilityLookup.resolveAbilities("1661313121", { card: hosea })[0];
      const siRes = AstEffectRunner.runAbility(hoseaAb, {
        room,
        player: p1,
        item: { cardId: hosea.id },
        options: { targetCardIds: [ecCap.id] },
      });
      expect(siRes.awaitingSpecialInitiative).toBe(true);
      expect(state.battle.specialInitiativePlayerId).toBe("p2");

      const capRes = AstEffectRunner.runAbility(hoseaAb, {
        room,
        player: p1,
        item: { cardId: hosea.id },
        options: { targetCardIds: [ecCap.id], specialInitiativeDeclined: true },
      });
      expect(capRes.handled).toBe(true);

      // Captured into CAPTURING player's (p1) Land of Bondage, NOT originalOwnerId (p2)
      expect(p1.land_of_bondage.some((c) => c.id === "ec_cap")).toBe(true);
      expect(p2.land_of_bondage.length).toBe(0);
      const movedCap = room.cardLookup.get("ec_cap");
      expect(movedCap.controllerId).toBe("p1");
      expect(movedCap.isCaptured).toBe(true);
      // Equipped weapon discarded to owner's discard pile per REG 1153
      expect(p2.discard.some((c) => c.id === weapon.id)).toBe(true);
      expect(state.battle.blockerStrength).toBe(0);

      // Chronicle Undo returns captured character to battlefield and re-attaches weapon
      EffectMutationReverser.revertSnapshots(room, capRes.snapshots, p1);
      expect(state.battlefield.some((c) => c.id === "ec_cap")).toBe(true);
      expect(state.battlefield.some((c) => c.id === "wpn_1")).toBe(true);
      expect(room.cardLookup.get("ec_cap").controllerId).toBe("p2");
      expect(room.cardLookup.get("ec_cap").isCaptured).toBe(false);
      expect(room.cardLookup.get("wpn_1").attachedTo).toBe("ec_cap");
    });
  });

  describe("4. Reserve (AST_ACTIONS.RESERVE)", () => {
    test("765735812 moves top deck card to owner's Reserve even in Round 1 and supports Chronicle Undo", () => {
      state.round = 1; // Round 1 rule only blocks removing FROM Reserve, not putting INTO Reserve
      const topCard = addToZone(p1, ZONES.DECK, { id: "deck_top", Name: "Top Card" });
      addToZone(p1, ZONES.DECK, { id: "deck_2", Name: "Second Card" });
      const src = addToZone(p1, ZONES.TERRITORY, {
        id: "src_res",
        templateId: "765735812",
        Name: "Reserve Card",
      });

      const ab = AbilityLookup.resolveAbilities("765735812", { card: src })[0];
      const res = AstEffectRunner.runAbility(ab, {
        room,
        player: p1,
        item: { cardId: src.id },
      });

      expect(res.handled).toBe(true);
      expect(p1.reserve.some((c) => c.id === topCard.id)).toBe(true);
      expect(p1.deck.map((c) => c.id)).toEqual(["deck_2"]);

      EffectMutationReverser.revertSnapshots(room, res.snapshots, p1);
      expect(p1.deck.map((c) => c.id)).toEqual(["deck_top", "deck_2"]);
      expect(p1.reserve.length).toBe(0);
    });

    test("triggers Special Initiative when reserving opponent character from battle", () => {
      const ec = addToZone(p2, ZONES.BATTLEFIELD, {
        id: "ec_res_si",
        Name: "Blocker",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
      });
      const ability = {
        ability_id: "ab_res_battle",
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.RESERVE,
            target: {
              selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
              zone_owner: "opponent",
              scope: [AST_SCOPES.BATTLE],
              target_type: "evil_character",
            },
          },
        ],
      };

      const siRes = AstEffectRunner.runAbility(ability, { room, player: p1, item: { cardId: "h_src" } });
      expect(siRes.awaitingSpecialInitiative).toBe(true);
      expect(ec.zone).toBe(ZONES.BATTLEFIELD);
    });
  });

  describe("5. Set-Aside (AST_ACTIONS.SET_ASIDE)", () => {
    test("500594520 Sarah (CoW) sets aside opponent female to owner's territory with setaside counter, recalculates battle, triggers SI, and Undo restores", () => {
      const sarah = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "sarah_1",
        templateId: "500594520",
        Name: "Sarah (CoW)",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
      });
      const delilah = addToZone(p2, ZONES.BATTLEFIELD, {
        id: "del_1",
        Name: "Delilah",
        Type: "Evil Character",
        Alignment: "Evil",
        Gender: "Female",
        Strength: "4",
        Toughness: "5",
        IsCharacter: true,
      });
      BattleService.recalculate(room);

      const saAb = AbilityLookup.resolveAbilities("500594520", { card: sarah })
        .find((a) => a.effects?.some((e) => e.action === AST_ACTIONS.SET_ASIDE));

      const siRes = AstEffectRunner.runAbility(saAb, {
        room,
        player: p1,
        item: { cardId: sarah.id },
        options: { targetCardIds: [delilah.id] },
      });
      expect(siRes.awaitingSpecialInitiative).toBe(true);

      const doneRes = AstEffectRunner.runAbility(saAb, {
        room,
        player: p1,
        item: { cardId: sarah.id },
        options: { targetCardIds: [delilah.id], specialInitiativeDeclined: true },
      });
      expect(doneRes.handled).toBe(true);
      expect(p2.territory.some((c) => c.id === "del_1")).toBe(true);
      expect(p2.set_aside.length).toBe(0);
      const movedDel = room.cardLookup.get("del_1");
      expect(movedDel.isSetAside).toBe(true);
      expect(movedDel.setAsideRounds).toBe(1);
      expect(movedDel.counters.get("setaside")).toBe(1);
      expect(movedDel.zone).toBe(ZONES.TERRITORY);
      expect(state.battle.blockerStrength).toBe(0);

      EffectMutationReverser.revertSnapshots(room, doneRes.snapshots, p1);
      expect(state.battlefield.some((c) => c.id === "del_1")).toBe(true);
      expect(p2.territory.length).toBe(0);
      expect(p2.set_aside.length).toBe(0);
      const revertedDel = room.cardLookup.get("del_1");
      expect(revertedDel.isSetAside).toBe(false);
      expect(revertedDel.setAsideRounds).toBe(0);
      expect(revertedDel.counters.has("setaside")).toBe(false);
    });

    test("in-territory set-aside keeps Hero visible in territory with setaside counter, updates logical territory/set_aside filtering, and reverts on Undo", () => {
      const shame = addToZone(p1, ZONES.LAND_OF_BONDAGE, {
        id: "shame_1",
        templateId: "-1634379550",
        Name: "Lost Soul \"Shame\" [Jeremiah 3:25 - LR]",
        Type: "Lost Soul",
      });
      const heroInTerr = addToZone(p2, ZONES.TERRITORY, {
        id: "hero_sa_terr",
        Name: "Caleb",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
      });

      const shameAb = AbilityLookup.resolveAbilities("-1634379550", { card: shame })
        .find((a) => a.effects?.some((e) => e.action === AST_ACTIONS.SET_ASIDE));

      const res = AstEffectRunner.runAbility(shameAb, {
        room,
        player: p1,
        item: { cardId: shame.id },
        options: { targetCardIds: [heroInTerr.id] },
      });
      expect(res.handled).toBe(true);
      expect(p2.territory.some((c) => c.id === heroInTerr.id)).toBe(true);
      expect(heroInTerr.isSetAside).toBe(true);
      expect(heroInTerr.setAsideRounds).toBe(1);
      expect(heroInTerr.counters.get("setaside")).toBe(1);

      // Logical REG targeting: excluded from normal territory / in_play scans, found in set_aside scans
      const normalTerrEligible = TargetSelectionService.resolveEligibleTargets(
        room,
        p1,
        { scope: [AST_SCOPES.TERRITORY], target_type: "hero", zone_owner: "opponent" },
        { room, sourceCard: shame, actionType: AST_ACTIONS.DISCARD }
      );
      expect(normalTerrEligible.eligibleCardIds).toEqual([]);

      const setAsideEligible = TargetSelectionService.resolveEligibleTargets(
        room,
        p1,
        { scope: [AST_SCOPES.SET_ASIDE], target_type: "hero", zone_owner: "opponent" },
        { room, sourceCard: shame, actionType: AST_ACTIONS.DISCARD }
      );
      expect(setAsideEligible.eligibleCardIds).toEqual([heroInTerr.id]);

      // Undo reverts in-territory flags and counter cleanly
      EffectMutationReverser.revertSnapshots(room, res.snapshots, p1);
      expect(p2.territory.some((c) => c.id === heroInTerr.id)).toBe(true);
      expect(heroInTerr.isSetAside).toBe(false);
      expect(heroInTerr.setAsideRounds).toBe(0);
      expect(heroInTerr.counters.has("setaside")).toBe(false);
    });

    test("UpdateCardStateCommand synchronizes counters.setaside with isSetAside and setAsideRounds and reverts cleanly on Undo", () => {
      const hero = addToZone(p1, ZONES.TERRITORY, {
        id: "hero_radial_sa",
        Name: "Gideon",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
      });

      const cmd = new UpdateCardStateCommand(room, client1);
      cmd.execute({
        cardId: hero.id,
        updates: { counters: { setaside: 2 } },
      });

      expect(hero.counters.get("setaside")).toBe(2);
      expect(hero.isSetAside).toBe(true);
      expect(hero.setAsideRounds).toBe(2);

      cmd.undo();
      expect(hero.counters.get("setaside")).toBe(0);
      expect(hero.isSetAside).toBe(false);
      expect(hero.setAsideRounds).toBe(0);
    });

    test("UpdateCardStateCommand & ConvertHandler persist inGameBrigade with full Undo/Reapply support", () => {
      const { GOOD_BRIGADES, EVIL_BRIGADES } = require("../../shared/card-constants");
      const { EffectMutationReapplier } = require("../src/ast/EffectMutationReapplier");
      expect(GOOD_BRIGADES).toHaveLength(9);
      expect(EVIL_BRIGADES).toHaveLength(7);

      const ec = addToZone(p1, ZONES.TERRITORY, {
        id: "ec_manual_convert",
        Name: "Philistine Soldier",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Brown",
        IsCharacter: true,
      });

      const cmd = new UpdateCardStateCommand(room, client1);
      cmd.execute({
        cardId: ec.id,
        updates: {
          inGameAlignment: "Good",
          inGameType: "Hero",
          inGameBrigade: "Teal",
        },
      });
      expect(ec.inGameAlignment).toBe("Good");
      expect(ec.inGameType).toBe("Hero");
      expect(ec.inGameBrigade).toBe("Teal");
      expect(
        state.effectChronicle.history.some(
          (h) => h.cardId === ec.id && h.actionType === AST_ACTIONS.CONVERT && h.resultSummary.includes("Teal")
        )
      ).toBe(true);

      cmd.undo();
      expect(ec.inGameAlignment).toBe("");
      expect(ec.inGameType).toBe("");
      expect(ec.inGameBrigade).toBe("");
      expect(state.effectChronicle.history.some((h) => h.cardId === ec.id)).toBe(false);

      const astRes = AstEffectRunner.runSingleEffect(
        {
          step: 1,
          action: AST_ACTIONS.CONVERT,
          effect_type: "instant",
          duration: "instant",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF,
            zone_owner: "controller",
            scope: [AST_SCOPES.IN_PLAY],
            target_type: "evil character",
          },
        },
        { room, player: p1, item: { cardId: ec.id }, options: { targetBrigade: "Blue" } }
      );
      expect(astRes.handled).toBe(true);
      expect(ec.inGameAlignment).toBe("Good");
      expect(ec.inGameType).toBe("Hero");
      expect(ec.inGameBrigade).toBe("Blue");

      EffectMutationReverser.revertSnapshots(room, [astRes.snapshot], p1);
      expect(ec.inGameAlignment).toBe("");
      expect(ec.inGameType).toBe("");
      expect(ec.inGameBrigade).toBe("");

      EffectMutationReapplier.reapplySnapshot(room, astRes.snapshot, p1);
      expect(ec.inGameAlignment).toBe("Good");
      expect(ec.inGameType).toBe("Hero");
      expect(ec.inGameBrigade).toBe("Blue");
    });
  });

  describe("6. Exchange (AST_ACTIONS.EXCHANGE)", () => {
    test("354189150 Wizard (PC) 2-step hand <-> discard exchange works at MAX_HAND_SIZE and Undo restores exact indices", () => {
      const wizard = addToZone(p2, ZONES.BATTLEFIELD, {
        id: "wiz_1",
        templateId: "354189150",
        Name: "Wizard (PC)",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
      });
      // Fill p2 hand to MAX_HAND_SIZE (8)
      for (let i = 0; i < MAX_HAND_SIZE; i++) {
        addToZone(p2, ZONES.HAND, {
          id: `hand_${i}`,
          Name: `Hand Card ${i}`,
          Type: "Evil Character",
          Alignment: "Evil",
        });
      }
      addToZone(p2, ZONES.DISCARD, { id: "disc_0", Name: "Other Discard", Type: "Hero" });
      const targetEnh = addToZone(p2, ZONES.DISCARD, {
        id: "disc_enh",
        Name: "Pale Green Enh",
        Type: "EE",
        Alignment: "Evil",
        Brigade: "Pale Green",
        IsEnhancement: true,
      });

      const ab = AbilityLookup.resolveAbilities("354189150", { card: wizard })[0];
      EffectChronicleService.enqueueCards(room, [{ card: wizard, abilityId: ab.ability_id }], "p2", "PLAY");
      const item = state.effectChronicle.items[0];

      // Accept optional -> prompts step 1 (hand)
      new ResolveChronicleCommand(room, client2).execute({
        action: CHRONICLE_ACTIONS.EXECUTE,
        itemId: item.id,
        accepted: true,
      });
      // Pick hand_3 -> stages and prompts step 2 (discard)
      new SelectTargetCommand(room, client2).execute({
        itemId: item.id,
        selectedCardIds: ["hand_3"],
      });
      expect(p2.hand.length).toBe(MAX_HAND_SIZE);
      expect(p2.discard.length).toBe(2);

      // Pick disc_enh -> executes atomic swap without hitting MAX_HAND_SIZE limit
      const resolveCmd = new SelectTargetCommand(room, client2);
      resolveCmd.execute({
        itemId: item.id,
        selectedCardIds: [targetEnh.id],
      });

      expect(p2.hand.length).toBe(MAX_HAND_SIZE);
      expect(p2.hand.some((c) => c.id === "disc_enh")).toBe(true);
      expect(p2.hand.some((c) => c.id === "hand_3")).toBe(false);
      expect(p2.discard.some((c) => c.id === "hand_3")).toBe(true);
      expect(p2.discard.some((c) => c.id === "disc_enh")).toBe(false);

      // Undo restores both cards back to exact original zones & indices
      resolveCmd.undo();
      expect(p2.hand.map((c) => c.id)).toEqual(
        Array.from({ length: MAX_HAND_SIZE }, (_, i) => `hand_${i}`)
      );
      expect(p2.discard.map((c) => c.id)).toEqual(["disc_0", "disc_enh"]);
    });

    test("138924241 The Deceiver 1-step self-exchange swaps self with Reserve EC and Undo restores", () => {
      const deceiver = addToZone(p2, ZONES.TERRITORY, {
        id: "dec_1",
        templateId: "138924241",
        Name: "The Deceiver (RoJ AB)",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
      });
      const resEc = addToZone(p2, ZONES.RESERVE, {
        id: "res_ec",
        Name: "Human Raider",
        Type: "Evil Character",
        Alignment: "Evil",
        Identifier: "Human",
        IsCharacter: true,
        ORDIR: ["Evil Character", "Human"],
      });

      const ab = AbilityLookup.resolveAbilities("138924241", { card: deceiver })
        .find((a) => a.ability_id.endsWith("__scope_reserve_pile"));
      const res = AstEffectRunner.runAbility(ab, {
        room,
        player: p2,
        item: { cardId: deceiver.id },
        options: { targetCardIds: [resEc.id] },
      });

      expect(res.handled).toBe(true);
      expect(p2.reserve.some((c) => c.id === "dec_1")).toBe(true);
      expect(p2.territory.some((c) => c.id === "res_ec")).toBe(true);

      EffectMutationReverser.revertSnapshots(room, res.snapshots, p2);
      expect(p2.territory.some((c) => c.id === "dec_1")).toBe(true);
      expect(p2.reserve.some((c) => c.id === "res_ec")).toBe(true);
    });

    test("485268651 King Osnappar 1-step 2-target swaps Lost Souls between players and switches control", () => {
      const ls1 = addToZone(p1, ZONES.LAND_OF_BONDAGE, {
        id: "ls_1",
        Name: "Lost Soul A",
        Type: "Lost Soul",
        isLostSoul: true,
      });
      const ls2 = addToZone(p2, ZONES.LAND_OF_BONDAGE, {
        id: "ls_2",
        Name: "Lost Soul B",
        Type: "Lost Soul",
        isLostSoul: true,
      });
      const osnappar = addToZone(p2, ZONES.TERRITORY, {
        id: "osn_1",
        templateId: "485268651",
        Name: "King Osnappar [RR2]",
        Type: "Evil Character",
        Alignment: "Evil",
      });

      const ab = AbilityLookup.resolveAbilities("485268651", { card: osnappar })[0];
      const res = AstEffectRunner.runAbility(ab, {
        room,
        player: p2,
        item: { cardId: osnappar.id },
        options: { targetCardIds: [ls1.id, ls2.id] },
      });

      expect(res.handled).toBe(true);
      expect(p2.land_of_bondage.some((c) => c.id === "ls_1")).toBe(true);
      expect(p1.land_of_bondage.some((c) => c.id === "ls_2")).toBe(true);
      expect(room.cardLookup.get("ls_1").controllerId).toBe("p2");
      expect(room.cardLookup.get("ls_2").controllerId).toBe("p1");

      EffectMutationReverser.revertSnapshots(room, res.snapshots, p2);
      expect(p1.land_of_bondage.some((c) => c.id === "ls_1")).toBe(true);
      expect(p2.land_of_bondage.some((c) => c.id === "ls_2")).toBe(true);
    });

    test("triggers Special Initiative when exchanging opponent's last character in battle and resumes cleanly on pass", () => {
      const heroInBattle = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "h_battle",
        Name: "Battle Hero",
        Type: "Hero",
        Alignment: "Good",
        Strength: "6",
        Toughness: "6",
        IsCharacter: true,
      });
      const heroInTerr = addToZone(p1, ZONES.TERRITORY, {
        id: "h_terr",
        Name: "Territory Hero",
        Type: "Hero",
        Alignment: "Good",
        Strength: "3",
        Toughness: "4",
        IsCharacter: true,
      });
      addToZone(p1, ZONES.TERRITORY, {
        id: "h_terr_2",
        Name: "Territory Hero 2",
        Type: "Hero",
        Alignment: "Good",
        Strength: "2",
        Toughness: "2",
        IsCharacter: true,
      });
      const ec = addToZone(p2, ZONES.BATTLEFIELD, {
        id: "ec_swap",
        Name: "Swapper",
        Type: "Evil Character",
        Alignment: "Evil",
        Strength: "5",
        Toughness: "5",
        IsCharacter: true,
      });
      BattleService.recalculate(room);

      const customSwapId = "custom_battle_swap_test";
      AbilityLookup._loadData();
      AbilityLookup._cardsLogic[customSwapId] = {
        card_id: customSwapId,
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_swap_battle",
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.EXCHANGE,
                    target: {
                      selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
                      zone_owner: "opponent",
                      scope: [AST_SCOPES.BATTLE],
                      target_type: "hero",
                      count: { fixed_value: 1 },
                      can_cancel: true,
                    },
                  },
                  {
                    step: 2,
                    action: AST_ACTIONS.EXCHANGE,
                    target: {
                      selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
                      zone_owner: "opponent",
                      scope: [AST_SCOPES.TERRITORY],
                      target_type: "hero",
                      count: { fixed_value: 1 },
                    },
                  },
                ],
              },
            ],
          },
        },
      };
      ec.templateId = customSwapId;

      try {
        EffectChronicleService.enqueueCards(room, [{ card: ec, abilityId: "ab_swap_battle" }], "p2", "PLAY");
        const item = state.effectChronicle.items[0];
        new ResolveChronicleCommand(room, client2).execute({ action: CHRONICLE_ACTIONS.EXECUTE, itemId: item.id });
        new SelectTargetCommand(room, client2).execute({ itemId: item.id, selectedCardIds: [heroInBattle.id] });
        new SelectTargetCommand(room, client2).execute({ itemId: item.id, selectedCardIds: [heroInTerr.id] });

        expect(state.battle.specialInitiativePlayerId).toBe("p1");
        expect(state.battlefield.some((c) => c.id === "h_battle")).toBe(true);

        // Pass Special Initiative -> swap executes and BattleService recalculates
        SpecialInitiativeService.resolveSpecialInitiativePass(room, p1);
        expect(state.battle.specialInitiativePlayerId).toBe("");
        expect(p1.territory.some((c) => c.id === "h_battle")).toBe(true);
        expect(state.battlefield.some((c) => c.id === "h_terr")).toBe(true);
        expect(state.battle.rescuerStrength).toBe(3);
      } finally {
        delete AbilityLookup._cardsLogic[customSwapId];
      }
    });

    test("8771296 Defrauders exchanges an Evil card in hand with an Evil convert enhancement in discard (2-step exchange) and reverts cleanly", () => {
      const defrauders = addToZone(p2, ZONES.BATTLEFIELD, {
        id: "def_1",
        templateId: "8771296",
        Name: "Defrauders",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
      });
      const evilInHand = addToZone(p2, ZONES.HAND, {
        id: "evil_hand",
        Name: "Evil Card",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
      });
      const enh = addToZone(p2, ZONES.DISCARD, {
        id: "enh_conv",
        Name: "Convert Enh",
        Type: "EE",
        Alignment: "Evil",
        IsEnhancement: true,
        SpecialAbility: "Convert a Hero.",
      });

      const ab = AbilityLookup.resolveAbilities("8771296", { card: defrauders })
        .find((a) => a.effects?.some((e) => e.action === AST_ACTIONS.EXCHANGE));
      const res = AstEffectRunner.runAbility(ab, {
        room,
        player: p2,
        item: { cardId: defrauders.id },
        options: { targetCardIds: [evilInHand.id, enh.id] },
      });

      expect(res.handled).toBe(true);
      expect(defrauders.zone).toBe(ZONES.BATTLEFIELD);
      expect(evilInHand.zone).toBe(ZONES.DISCARD);
      expect(enh.zone).toBe(ZONES.HAND);
      expect(p2.discard.some((c) => c.id === evilInHand.id)).toBe(true);
      expect(p2.hand.some((c) => c.id === enh.id)).toBe(true);

      EffectMutationReverser.revertSnapshots(room, res.snapshots, p2);
      expect(p2.hand.some((c) => c.id === evilInHand.id)).toBe(true);
      expect(p2.discard.some((c) => c.id === enh.id)).toBe(true);
    });

    test("-1303806539 The Israelite Foremen [L] offers separate Reserve vs Discard choice options in Round 2+, triggers Priests battle-entry, and undoes cleanly", () => {
      const foremen = addToZone(p1, ZONES.TERRITORY, {
        id: "foremen_1",
        templateId: "-1303806539",
        Name: "The Israelite Foremen [L]",
        Type: "Hero",
        Alignment: "Good",
        Reference: "Exodus 5:14",
        Strength: "8",
        Toughness: "11",
        IsCharacter: true,
      });
      const reserveHero = addToZone(p1, ZONES.RESERVE, {
        id: "moses_res",
        Name: "Moses",
        Type: "Hero",
        Alignment: "Good",
        Reference: "Exodus 3:10",
        Strength: "10",
        Toughness: "10",
        IsCharacter: true,
      });
      const priests = addToZone(p1, ZONES.DISCARD, {
        id: "priests_1",
        templateId: "-1216565237",
        Name: "Ordained Priests [L]",
        Type: "Hero",
        Alignment: "Good",
        Reference: "Exodus 28:1",
        Strength: "11",
        Toughness: "9",
        IsCharacter: true,
      });

      new MoveCardCommand(room, client1).execute({
        from: ZONES.TERRITORY,
        to: ZONES.BATTLEFIELD,
        cardId: foremen.id,
      });

      // Multi-pile 2-step exchange expands into a single Choice prompt (Reserve vs Discard), never combining piles
      expect(state.effectChronicle.items.length).toBe(1);
      expect(client1.send).toHaveBeenCalledWith(
        AST_MESSAGES.REQUEST_OPTIONAL_ABILITY,
        expect.objectContaining({
          action: "choose",
          allowDecline: true,
          choices: [
            expect.objectContaining({
              abilityId: "israelite_foremen_l_exchange__scope_reserve_pile",
              label: "Exchange this card with good Exodus hero from reserve",
              disabled: false,
            }),
            expect.objectContaining({
              abilityId: "israelite_foremen_l_exchange__scope_discard_pile",
              label: "Exchange this card with good Exodus hero from discard",
              disabled: false,
            }),
          ],
        })
      );

      // Choose Discard option -> stages Step 0 and prompts Step 1 with ONLY Discard cards (no Reserve union!)
      client1.send.mockClear();
      const respCmd = new RespondOptionalAbilityCommand(room, client1);
      respCmd.execute({
        itemId: state.effectChronicle.items[0].id,
        accepted: true,
        chosenAbilityId: "israelite_foremen_l_exchange__scope_discard_pile",
      });
      expect(client1.send).toHaveBeenCalledWith(
        AST_MESSAGES.REQUEST_TARGET_SELECTION,
        expect.objectContaining({
          canCancel: true,
          targetZone: ZONES.DISCARD,
          searchedPiles: ["p1:discard"],
          eligibleCardIds: [priests.id],
          pileCards: [expect.objectContaining({ id: priests.id, Name: "Ordained Priests [L]" })],
        })
      );
      const sentReq = client1.send.mock.calls.find(
        ([msg]) => msg === AST_MESSAGES.REQUEST_TARGET_SELECTION
      )[1];
      expect(sentReq.pileCards.some((c) => c.id === reserveHero.id)).toBe(false);

      // Select Ordained Priests (passing sent abilityId just like TargetingManager.ts) -> swaps Foremen to discard, Priests to battlefield, and triggers Priests battle-entry choice
      client1.send.mockClear();
      const selCmd = new SelectTargetCommand(room, client1);
      selCmd.execute({
        abilityId: sentReq.abilityId,
        itemId: sentReq.itemId,
        selectedCardIds: [priests.id],
      });

      expect(p1.discard.map((c) => c.id)).toEqual([foremen.id]);
      expect(p1.reserve.map((c) => c.id)).toEqual([reserveHero.id]);
      expect(state.battlefield.map((c) => c.id)).toEqual([priests.id]);
      expect(state.battle.rescuerStrength).toBe(11);
      expect(state.effectChronicle.items.some((it) => it.cardId === priests.id)).toBe(true);
      expect(client1.send).toHaveBeenCalledWith(
        AST_MESSAGES.REQUEST_OPTIONAL_ABILITY,
        expect.objectContaining({
          cardId: priests.id,
          action: "choose",
        })
      );

      // Undo SelectTargetCommand -> removes Priests' chronicle item, swaps cards back, and re-prompts with ONLY Discard pileCards
      client1.send.mockClear();
      selCmd.undo();

      expect(state.battlefield.map((c) => c.id)).toEqual([foremen.id]);
      expect(p1.discard.map((c) => c.id)).toEqual([priests.id]);
      expect(state.battle.rescuerStrength).toBe(8);
      expect(state.effectChronicle.items.some((it) => it.cardId === priests.id)).toBe(false);
      expect(client1.send).toHaveBeenCalledWith(
        AST_MESSAGES.REQUEST_TARGET_SELECTION,
        expect.objectContaining({
          canCancel: true,
          searchedPiles: ["p1:discard"],
          eligibleCardIds: [priests.id],
          pileCards: [expect.objectContaining({ id: priests.id, Name: "Ordained Priests [L]" })],
        })
      );

      // Undo RespondOptionalAbilityCommand -> restores single Choice prompt (Reserve vs Discard)
      client1.send.mockClear();
      respCmd.undo();
      expect(state.effectChronicle.items.length).toBe(1);
      expect(client1.send).toHaveBeenCalledWith(
        AST_MESSAGES.REQUEST_OPTIONAL_ABILITY,
        expect.objectContaining({
          action: "choose",
        })
      );
    });

    test("-1303806539 The Israelite Foremen [L] disables Reserve option with (Round 1) while keeping Discard option enabled in Round 1", () => {
      state.round = 1;
      const foremen = addToZone(p1, ZONES.TERRITORY, {
        id: "foremen_r1",
        templateId: "-1303806539",
        Name: "The Israelite Foremen [L]",
        Type: "Hero",
        Alignment: "Good",
        Reference: "Exodus 5:14",
        Strength: "8",
        Toughness: "11",
        IsCharacter: true,
      });
      addToZone(p1, ZONES.RESERVE, {
        id: "moses_r1",
        Name: "Moses",
        Type: "Hero",
        Alignment: "Good",
        Reference: "Exodus 3:10",
        IsCharacter: true,
      });
      addToZone(p1, ZONES.DISCARD, {
        id: "priests_r1",
        templateId: "-1216565237",
        Name: "Ordained Priests [L]",
        Type: "Hero",
        Alignment: "Good",
        Reference: "Exodus 28:1",
        IsCharacter: true,
      });

      new MoveCardCommand(room, client1).execute({
        from: ZONES.TERRITORY,
        to: ZONES.BATTLEFIELD,
        cardId: foremen.id,
      });

      expect(client1.send).toHaveBeenCalledWith(
        AST_MESSAGES.REQUEST_OPTIONAL_ABILITY,
        expect.objectContaining({
          action: "choose",
          choices: [
            expect.objectContaining({
              abilityId: "israelite_foremen_l_exchange__scope_reserve_pile",
              label: "Exchange this card with good Exodus hero from reserve (Round 1)",
              disabled: true,
            }),
            expect.objectContaining({
              abilityId: "israelite_foremen_l_exchange__scope_discard_pile",
              label: "Exchange this card with good Exodus hero from discard",
              disabled: false,
            }),
          ],
        })
      );
    });

    test("does NOT expand automatic_all multi-pile protect/immune abilities into choice groups", () => {
      const jacob = addToZone(p1, ZONES.TERRITORY, {
        id: "jacob_1",
        templateId: "685450880",
        Name: "Jacob (Israel)",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
      });
      const resolved = AbilityLookup.resolveAbilities("685450880", { card: jacob });
      expect(resolved.some((a) => a.ability_id === "protect_hand_deck_from_opponents")).toBe(true);
      expect(
        resolved.some((a) => String(a.ability_id || "").startsWith("protect_hand_deck_from_opponents__scope_"))
      ).toBe(false);
    });

    test("Multi-Undo batch (pop(2) across Draw 1 and Foremen <-> Priests Exchange) suppresses intermediate Ordained Priests prompt and reprompts Discard selection once", () => {
      room.undoManager = new UndoManager(room);
      const deckCard = addToZone(p1, ZONES.DECK, {
        id: "deck_draw_1",
        Name: "Drawn Card",
        Type: "Hero",
        Alignment: "Good",
      });
      const foremen = addToZone(p1, ZONES.TERRITORY, {
        id: "foremen_mu",
        templateId: "-1303806539",
        Name: "The Israelite Foremen [L]",
        Type: "Hero",
        Alignment: "Good",
        Reference: "Exodus 5:14",
        Strength: "8",
        Toughness: "11",
        IsCharacter: true,
      });
      const priests = addToZone(p1, ZONES.DISCARD, {
        id: "priests_mu",
        templateId: "-1216565237",
        Name: "Ordained Priests [L]",
        Type: "Hero",
        Alignment: "Good",
        Reference: "Exodus 28:1",
        Strength: "11",
        Toughness: "9",
        IsCharacter: true,
      });

      const moveCmd = new MoveCardCommand(room, client1);
      moveCmd.execute({ from: ZONES.TERRITORY, to: ZONES.BATTLEFIELD, cardId: foremen.id });
      room.undoManager.push(moveCmd);

      const chooseDiscardCmd = new RespondOptionalAbilityCommand(room, client1);
      chooseDiscardCmd.execute({
        itemId: state.effectChronicle.items[0].id,
        accepted: true,
        chosenAbilityId: "israelite_foremen_l_exchange__scope_discard_pile",
      });
      room.undoManager.push(chooseDiscardCmd);

      const targetReq = client1.send.mock.calls.filter(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION).pop()[1];
      const exchangeCmd = new SelectTargetCommand(room, client1);
      exchangeCmd.execute({
        abilityId: targetReq.abilityId,
        itemId: targetReq.itemId,
        selectedCardIds: [priests.id],
      });
      room.undoManager.push(exchangeCmd);

      const priestsItem = state.effectChronicle.items.find((it) => it.cardId === priests.id);
      const priestsDrawCmd = new RespondOptionalAbilityCommand(room, client1);
      priestsDrawCmd.execute({
        itemId: priestsItem.id,
        accepted: true,
        chosenAbilityId: "draw_one_card",
      });
      room.undoManager.push(priestsDrawCmd);

      expect(p1.hand.some((c) => c.id === deckCard.id)).toBe(true);
      expect(state.battlefield.map((c) => c.id)).toEqual([priests.id]);

      // Batch Undo #1 (2 actions): Ordained Priests Draw 1 + Foremen <-> Priests exchange
      client1.send.mockClear();
      const undone1 = room.undoManager.pop(2);
      expect(undone1).toBe(2);

      // Critical: NEVER emit intermediate Ordained Priests optional/choice dialog during batch undo
      const optCallsAfterBatch1 = client1.send.mock.calls.filter(([m]) => m === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
      expect(optCallsAfterBatch1).toEqual([]);

      // Emit Foremen Discard target selection ONCE
      const targetCallsAfterBatch1 = client1.send.mock.calls.filter(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      expect(targetCallsAfterBatch1.length).toBe(1);
      expect(targetCallsAfterBatch1[0][1]).toEqual(
        expect.objectContaining({
          searchedPiles: ["p1:discard"],
          eligibleCardIds: [priests.id],
        })
      );

      expect(p1.deck.map((c) => c.id)).toEqual([deckCard.id]);
      expect(p1.hand.length).toBe(0);
      expect(state.battlefield.map((c) => c.id)).toEqual([foremen.id]);
      expect(p1.discard.map((c) => c.id)).toEqual([priests.id]);
      expect(state.effectChronicle.items.some((it) => it.cardId === priests.id)).toBe(false);

      // Batch Undo #2 (2 actions): Foremen choice + Foremen MoveCardCommand -> clean empty chronicle, no extra prompts
      client1.send.mockClear();
      const undone2 = room.undoManager.pop(2);
      expect(undone2).toBe(2);
      expect(client1.send.mock.calls.filter(([m]) => m === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY)).toEqual([]);
      expect(client1.send.mock.calls.filter(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION)).toEqual([]);
      expect(p1.territory.map((c) => c.id)).toEqual([foremen.id]);
      expect(state.battlefield.length).toBe(0);
    });

    test("2116000464 Abishai [K] 1-step self-exchange swaps with David's Spies [K] in Reserve and undoes cleanly", () => {
      const abishai = addToZone(p1, ZONES.TERRITORY, {
        id: "abishai_k_1",
        templateId: "2116000464",
        Name: "Abishai [K]",
        Type: "Hero",
        Alignment: "Good",
        Reference: "I Samuel 26:6",
        Strength: "6",
        Toughness: "5",
        SpecialAbility: "You may exchange this card with a I Samuel Hero from Reserve or discard pile.",
        IsCharacter: true,
      });
      const spies = addToZone(p1, ZONES.RESERVE, {
        id: "davids_spies_1",
        templateId: "-1793757620",
        Name: "David's Spies [K]",
        Type: "Hero",
        Alignment: "Good",
        Reference: "I Samuel 26:4",
        Strength: "1",
        Toughness: "2",
        SpecialAbility: "You may look at the top 3 cards of deck: Take up to 1 and underdeck the rest.",
        IsCharacter: true,
      });

      new MoveCardCommand(room, client1).execute({
        from: ZONES.TERRITORY,
        to: ZONES.BATTLEFIELD,
        cardId: abishai.id,
      });

      expect(state.effectChronicle.items.length).toBe(1);
      expect(client1.send).toHaveBeenCalledWith(
        AST_MESSAGES.REQUEST_OPTIONAL_ABILITY,
        expect.objectContaining({
          action: "choose",
          choices: [
            expect.objectContaining({ abilityId: "exchange_with_reserve", disabled: false }),
            expect.objectContaining({
              abilityId: "exchange_with_discard",
              label: "Exchange good hero from discard (No valid targets)",
              disabled: true,
            }),
          ],
        })
      );

      client1.send.mockClear();
      new RespondOptionalAbilityCommand(room, client1).execute({
        itemId: state.effectChronicle.items[0].id,
        accepted: true,
        chosenAbilityId: "exchange_with_reserve",
      });

      const targetReq = client1.send.mock.calls.find(
        ([msg]) => msg === AST_MESSAGES.REQUEST_TARGET_SELECTION
      )?.[1];
      expect(targetReq).toEqual(
        expect.objectContaining({
          abilityId: "exchange_with_reserve",
          searchedPiles: ["p1:reserve"],
          eligibleCardIds: [spies.id],
        })
      );

      client1.send.mockClear();
      const selCmd = new SelectTargetCommand(room, client1);
      selCmd.execute({
        abilityId: targetReq.abilityId,
        itemId: targetReq.itemId,
        selectedCardIds: [spies.id],
      });

      expect(p1.reserve.map((c) => c.id)).toEqual([abishai.id]);
      expect(state.battlefield.map((c) => c.id)).toEqual([spies.id]);
      expect(state.battle.rescuerStrength).toBe(1);

      selCmd.undo();
      expect(state.battlefield.map((c) => c.id)).toEqual([abishai.id]);
      expect(p1.reserve.map((c) => c.id)).toEqual([spies.id]);
      expect(state.battle.rescuerStrength).toBe(6);
    });
  });

  describe("7. Label & Optional Prompt Formatting", () => {
    test("formats clean labels and preserves expected optional prompt text", () => {
      expect(EffectLabelFormatter.formatSingleEffectLabel({ action: AST_ACTIONS.WITHDRAW, target: { target_type: "hero" } })).toBe("Withdraw hero");
      expect(EffectLabelFormatter.formatSingleEffectLabel({ action: AST_ACTIONS.CAPTURE, target: { alignment: "good", target_type: "hero" } })).toBe("Capture good hero");
      expect(EffectLabelFormatter.formatOptionalPromptText({ action: AST_ACTIONS.CAPTURE, target: { alignment: "good", target_type: "hero" } }, {})).toBe("Capture good hero?");
      expect(EffectLabelFormatter.formatSingleEffectLabel({ action: AST_ACTIONS.SHUFFLE, target: { scope: ["deck"], zone_owner: "opponent" } })).toBe("Shuffle opponent's deck");
      expect(EffectLabelFormatter.formatSingleEffectLabel({ action: AST_ACTIONS.SET_ASIDE, target: { target_type: "hero" } })).toBe("Set aside hero");
      expect(EffectLabelFormatter.formatSingleEffectLabel({ action: AST_ACTIONS.EXCHANGE, target: { target_type: "card", scope: ["hand"] } })).toBe("Exchange card");
      expect(EffectLabelFormatter.formatSingleEffectLabel({ action: AST_ACTIONS.ADD_TO_BATTLE, target: { target_type: "evil_character", alignment: "evil", testament: "OT", is_human: true, scope: ["deck"] } })).toBe("Add O.T. human evil character from deck to battle");
      expect(EffectLabelFormatter.formatOptionalPromptText({ action: AST_ACTIONS.ADD_TO_BATTLE, target: { target_type: "evil_character", alignment: "evil", scope: ["territory"] } }, {})).toBe("Add evil character to battle?");
    });
  });

  describe("8. Add to Battle, Ability Costs & Self-Capture", () => {
    test("-420719843 The Amalekites' Slave (Roots) displays cost -> add-to-battle prompt, self-captures to opponent LoB, adds EC with isBanded: false, and double Undo restores cleanly", () => {
      addToZone(p1, ZONES.BATTLEFIELD, {
        id: "hero_atk_1",
        Name: "Israelite Hero",
        Type: "Hero",
        Alignment: "Good",
        Strength: "7",
        Toughness: "7",
        IsCharacter: true,
      });

      const slave = addToZone(p2, ZONES.TERRITORY, {
        id: "slave_1",
        templateId: "-420719843",
        Name: "The Amalekites' Slave (Roots)",
        Type: "Evil Character",
        Alignment: "Evil",
        Testament: "OT",
        Strength: "4",
        Toughness: "4",
        IsCharacter: true,
        IsHuman: true,
      });

      const addedEc = addToZone(p2, ZONES.DECK, {
        id: "ec_deck_ot_human",
        Name: "Philistine Soldier",
        Type: "Evil Character",
        Alignment: "Evil",
        Testament: "OT",
        Strength: "6",
        Toughness: "5",
        IsCharacter: true,
        IsHuman: true,
        ORDIR: ["O.T. Evil Character", "Human"],
      });

      const moveCmd = new MoveCardCommand(room, client2);
      moveCmd.execute({
        from: ZONES.TERRITORY,
        to: ZONES.BATTLEFIELD,
        cardId: slave.id,
      });

      expect(state.effectChronicle.items.length).toBe(2);
      expect(client2.send).toHaveBeenCalledWith(
        AST_MESSAGES.REQUEST_OPTIONAL_ABILITY,
        expect.objectContaining({
          cardId: slave.id,
          promptText: "Capture this card -> Add O.T. human evil character from deck to battle?",
          choices: [
            expect.objectContaining({
              abilityId: "amalekites_slave_roots_capture_to_add",
              label: "Capture this card -> Add O.T. human evil character from deck to battle",
              disabled: false,
            }),
          ],
        })
      );

      // Accept cost + add to battle -> Slave self-captures to p1.land_of_bondage and prompts deck target
      client2.send.mockClear();
      const respCmd = new RespondOptionalAbilityCommand(room, client2);
      respCmd.execute({
        itemId: state.effectChronicle.items[0].id,
        accepted: true,
      });

      expect(p1.land_of_bondage.map((c) => c.id)).toEqual([slave.id]);
      expect(p2.land_of_bondage.length).toBe(0);
      const capturedSlave = room.cardLookup.get(slave.id);
      expect(capturedSlave.isCaptured).toBe(true);
      expect(capturedSlave.controllerId).toBe("p1");

      const targetReq = client2.send.mock.calls.find(
        ([msg]) => msg === AST_MESSAGES.REQUEST_TARGET_SELECTION
      )?.[1];
      expect(targetReq).toEqual(
        expect.objectContaining({
          searchedPiles: ["p2:deck"],
          eligibleCardIds: [addedEc.id],
        })
      );

      // Complete add to battle -> addedEc enters battle WITHOUT Banding flags
      client2.send.mockClear();
      const selCmd = new SelectTargetCommand(room, client2);
      selCmd.execute({
        abilityId: targetReq.abilityId,
        itemId: targetReq.itemId,
        selectedCardIds: [addedEc.id],
      });

      const liveAdded = room.cardLookup.get(addedEc.id);
      expect(state.battlefield.map((c) => c.id)).toEqual(["hero_atk_1", addedEc.id]);
      expect(liveAdded.isBanded).toBe(false);
      expect(liveAdded.bandedTo).toBe("");
      expect(state.battle.blockerStrength).toBe(6);
      expect(room.broadcastGameLog).toHaveBeenCalledWith(
        expect.stringContaining("adds ")
      );

      // Double Undo: first undo returns addedEc to deck, second undo restores Slave from p1.land_of_bondage to battlefield
      selCmd.undo();
      expect(p2.deck.map((c) => c.id)).toEqual([addedEc.id]);
      expect(state.battlefield.map((c) => c.id)).toEqual(["hero_atk_1"]);

      respCmd.undo();
      const restoredSlave = room.cardLookup.get(slave.id);
      expect(p1.land_of_bondage.length).toBe(0);
      expect(state.battlefield.map((c) => c.id)).toEqual(["hero_atk_1", slave.id]);
      expect(restoredSlave.isCaptured).toBe(false);
      expect(restoredSlave.controllerId).toBe("p2");
    });

    test("band protection does NOT block add_to_battle, while add_to_battle protection blocks it", () => {
      const src = addToZone(p2, ZONES.BATTLEFIELD, {
        id: "src_atb",
        Name: "Caller",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
      });
      const bandProtected = addToZone(p2, ZONES.TERRITORY, {
        id: "ec_prot_band",
        Name: "No Band EC",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
        isProtected: true,
        _protection: { actions: ["band"] },
      });
      const atbProtected = addToZone(p2, ZONES.TERRITORY, {
        id: "ec_prot_atb",
        Name: "No ATB EC",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
        isProtected: true,
        _protection: { actions: [AST_ACTIONS.ADD_TO_BATTLE] },
      });

      const eligible = TargetSelectionService.resolveEligibleTargets(
        room,
        p2,
        {
          selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
          zone_owner: "controller",
          scope: [AST_SCOPES.TERRITORY],
          target_type: "evil_character",
        },
        { room, sourceCard: src, actionType: AST_ACTIONS.ADD_TO_BATTLE }
      );
      expect(eligible.eligibleCardIds).toEqual([bandProtected.id]);
      expect(eligible.eligibleCardIds).not.toContain(atbProtected.id);
    });

    test("aborts without paying self-capture cost when effect has no valid targets and marks unsupported-cost abilities unsupported", () => {
      addToZone(p1, ZONES.BATTLEFIELD, {
        id: "hero_atk_no_tgt",
        Name: "Israelite Hero",
        Type: "Hero",
        Alignment: "Good",
        Strength: "7",
        Toughness: "7",
        IsCharacter: true,
      });
      const slave = addToZone(p2, ZONES.TERRITORY, {
        id: "slave_no_tgt",
        templateId: "-420719843",
        Name: "The Amalekites' Slave (Roots)",
        Type: "Evil Character",
        Alignment: "Evil",
        Strength: "4",
        Toughness: "4",
        IsCharacter: true,
        IsHuman: true,
      });

      new MoveCardCommand(room, client2).execute({
        from: ZONES.TERRITORY,
        to: ZONES.BATTLEFIELD,
        cardId: slave.id,
      });

      expect(p1.land_of_bondage.length).toBe(0);
      expect(state.battlefield.map((c) => c.id)).toEqual(["hero_atk_no_tgt", slave.id]);
      expect(client2.send).toHaveBeenCalledWith(
        "gameToast",
        expect.objectContaining({
          message: expect.stringContaining("No valid targets"),
        })
      );

      expect(
        BattleTriggerService._isSupportedAstAbility({
          costs: [{ action: "unsupported_cost_action" }],
          effects: [{ action: AST_ACTIONS.DRAW }],
        })
      ).toBe(false);
    });

    test("adds a character from hand (REG default ['hand', 'territory'] without explicit scope) during PHASES.BATTLE when battlefield sides are temporarily empty, and recalculates battle", () => {
      state.currentPhase = PHASES.BATTLE;
      state.activePlayer = p1.sessionId;
      state.battle.rescueAttemptOccurred = true;
      state.effectChronicle.isResolving = true;

      const sourceEnh = addToZone(p2, ZONES.BATTLEFIELD, {
        id: "enh_pv",
        Name: "Perplexing Vision",
        Type: "EE",
        Alignment: "Evil",
        Brigade: "Pale Green",
        IsEnhancement: true,
      });
      const handEc = addToZone(p2, ZONES.HAND, {
        id: "ec_hand_mag",
        Name: "Chaldean Magician",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Pale Green",
        Strength: "6",
        Toughness: "5",
        IsCharacter: true,
      });

      const res = AstEffectRunner.runSingleEffect(
        {
          step: 1,
          action: AST_ACTIONS.ADD_TO_BATTLE,
          effect_type: "instant",
          duration: "instant",
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: "controller",
            target_type: "character",
            alignment: "evil",
          },
          destination: "battle",
        },
        {
          room,
          player: p2,
          item: { cardId: sourceEnh.id },
          options: { targetCardIds: [handEc.id] },
        }
      );

      expect(res.handled).toBe(true);
      expect(handEc.zone).toBe(ZONES.BATTLEFIELD);
      expect(handEc.isBanded).toBe(false);
      expect(state.battle.blockOccurred).toBe(true);
      expect(state.battle.blockerStrength).toBe(6);
      expect(state.battle.blockerToughness).toBe(5);
    });
  });

  describe("ExchangeHandler destination: 'in_play' vs 'territory'", () => {
    test("163645209 Jeiel (destination: 'in_play') dynamically swaps against battlefield when in battle and territory when in territory, excluding self", () => {
      const jeiel = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "jeiel_bf",
        templateId: "163645209",
        Name: "Jeiel, the Gatekeeper [RR2]",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        Strength: "5",
        Toughness: "5",
        IsCharacter: true,
        ORDIR: ["Musician"],
      });
      const deckMusician = addToZone(p1, ZONES.DECK, {
        id: "deck_mus",
        Name: "Asaph",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        Identifier: "Musician",
        Strength: "6",
        Toughness: "6",
        IsCharacter: true,
      });
      const jeielAb = AbilityLookup.resolveAbilities("163645209", { card: jeiel })[0];
      const exchangeStep = jeielAb.effects.find((e) => e.action === AST_ACTIONS.EXCHANGE);
      expect(exchangeStep.destination).toBe(AST_SCOPES.IN_PLAY);

      // 1. Source in BATTLEFIELD -> swaps dynamically with battlefield
      const resBattle = AstEffectRunner.runSingleEffect(exchangeStep, {
        room,
        player: p1,
        item: { cardId: jeiel.id },
        options: { targetCardIds: [deckMusician.id] },
      });
      expect(resBattle.handled).toBe(true);
      expect(state.battlefield.some((c) => c.id === deckMusician.id)).toBe(true);
      expect(p1.deck.some((c) => c.id === jeiel.id)).toBe(true);

      // Roll back and test source in TERRITORY -> swaps dynamically with territory (and excludes Jeiel himself from eligible targets)
      EffectMutationReverser.revertSnapshots(room, [resBattle.snapshot], p1);
      const liveJeiel = room.cardLookup.get(jeiel.id);
      state.battlefield.splice(0, state.battlefield.length);
      liveJeiel.zone = ZONES.TERRITORY;
      p1.territory.push(liveJeiel);

      const eligibleInTerr = TargetSelectionService.resolveEligibleTargets(room, p1, exchangeStep.target, {
        room,
        sourceCard: liveJeiel,
        actionType: AST_ACTIONS.EXCHANGE,
        effect: exchangeStep,
      });
      expect(eligibleInTerr.eligibleCardIds).toContain(deckMusician.id);
      expect(eligibleInTerr.eligibleCardIds).not.toContain(liveJeiel.id);

      const resTerr = AstEffectRunner.runSingleEffect(exchangeStep, {
        room,
        player: p1,
        item: { cardId: liveJeiel.id },
        options: { targetCardIds: [deckMusician.id] },
      });
      expect(resTerr.handled).toBe(true);
      expect(p1.territory.some((c) => c.id === deckMusician.id)).toBe(true);
      expect(p1.deck.some((c) => c.id === liveJeiel.id)).toBe(true);

      // Territory-only destination ("territory") still rejects battlefield self-exchange
      const terrOnlyStep = { ...exchangeStep, destination: AST_SCOPES.TERRITORY };
      const jeielInDeck = room.cardLookup.get(liveJeiel.id);
      p1.deck.splice(0, p1.deck.length);
      jeielInDeck.zone = ZONES.BATTLEFIELD;
      state.battlefield.push(jeielInDeck);
      const handMusician = addToZone(p1, ZONES.HAND, {
        id: "hand_mus",
        Name: "Heman",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        Identifier: "Musician",
        IsCharacter: true,
      });
      const resRejected = AstEffectRunner.runSingleEffect(terrOnlyStep, {
        room,
        player: p1,
        item: { cardId: jeielInDeck.id },
        options: { targetCardIds: [handMusician.id] },
      });
      expect(resRejected.handled).toBe(false);
    });

    test("Exchanging a card from deck into territory flips it face-up and triggers territory-entry abilities (e.g. Return to Curse -> Abomination of Desolation)", () => {
      const { ActionType } = require("../../shared/actions");
      const { AST_ACTIVATION_MODES, AST_TRIGGER_EVENTS } = require("../../shared/astConstants");
      const { TriggeredEffectService } = require("../src/services/TriggeredEffectService");

      const returnToCurse = addToZone(p1, ZONES.TERRITORY, {
        id: "rtc_1",
        templateId: "-382119014",
        Name: "Return to Curse",
        Type: "Curse",
        Alignment: "Evil",
        inGameType: "Curse",
        inGameAlignment: "Evil",
      });
      const greekEc = addToZone(p1, ZONES.TERRITORY, {
        id: "greek_ec_1",
        Name: "Greek Soldier",
        Type: "Evil Character",
        Alignment: "Evil",
        Identifier: "Greek",
        IsCharacter: true,
      });
      const abomination = addToZone(p1, ZONES.DECK, {
        id: "abom_1",
        templateId: "-427472019",
        Name: "Abomination of Desolation",
        Type: "Artifact",
        Identifier: "Idol",
        ORDIR: ["Idol"],
        Alignment: "Evil",
        Testament: "OT",
        isFaceDown: true,
        isFaceUp: false,
      });

      const rtcAbilities = AbilityLookup.resolveAbilities("-382119014", {
        card: returnToCurse,
        inGameType: "Curse",
        inGameAlignment: "Evil",
      });
      const exchangeAb = rtcAbilities.find((a) => a.ability_id === "return_to_curse_exchange");
      expect(exchangeAb).toBeDefined();

      const emitSpy = jest.spyOn(TriggeredEffectService, "emitEvent");
      const res = AstEffectRunner.runAbility(exchangeAb, {
        room,
        player: p1,
        item: { cardId: returnToCurse.id, actionType: ActionType.ACTIVATE_ABILITY },
        options: { accepted: true, targetCardIds: [abomination.id] },
      });

      expect(res.handled).toBe(true);
      const movedAbom = room.cardLookup.get(abomination.id);
      expect(movedAbom.zone).toBe(ZONES.TERRITORY);
      expect(movedAbom.isFaceUp).toBe(true);
      expect(movedAbom.isFaceDown).toBe(false);
      expect(p1.deck.some((c) => c.id === returnToCurse.id)).toBe(true);

      // Verify territory entry events (on_play / on_put_in_play / on_put_in_territory) fired for the Artifact
      expect(emitSpy).toHaveBeenCalledWith(
        room,
        AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY,
        expect.objectContaining({ subjectCards: expect.arrayContaining([expect.objectContaining({ id: abomination.id })]) })
      );
      // Immediate ability on Abomination (abomination_place_territory_if_greek) was queued/activated
      const loggedStr = room.broadcastGameLog.mock.calls.flat().join(" ");
      const queuedOrExecuted =
        state.effectChronicle.items.some((i) => i.cardId === abomination.id && i.abilityId === "abomination_place_territory_if_greek") ||
        state.effectChronicle.history.some((h) => h.cardId === abomination.id && h.abilityId === "abomination_place_territory_if_greek") ||
        loggedStr.includes("Abomination of Desolation");
      expect(queuedOrExecuted).toBe(true);
      emitSpy.mockRestore();

      // Swapping two cards already in territory must NOT re-trigger territory entry
      const terrArtifactA = addToZone(p1, ZONES.TERRITORY, {
        id: "terr_art_a",
        Name: "Territory A",
        Type: "Artifact",
      });
      const terrArtifactB = addToZone(p2, ZONES.TERRITORY, {
        id: "terr_art_b",
        Name: "Territory B",
        Type: "Artifact",
      });
      const emitSpy2 = jest.spyOn(TriggeredEffectService, "emitEvent");
      const terrSwapRes = AstEffectRunner.runSingleEffect(
        {
          step: 1,
          action: AST_ACTIONS.EXCHANGE,
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: "opponent",
            scope: [AST_SCOPES.TERRITORY],
            target_type: "artifact",
            count: { fixed_value: 1 },
          },
          destination: AST_SCOPES.TERRITORY,
        },
        {
          room,
          player: p1,
          item: { cardId: terrArtifactA.id },
          options: { targetCardIds: [terrArtifactB.id] },
        }
      );
      expect(terrSwapRes.handled).toBe(true);
      expect(emitSpy2).not.toHaveBeenCalledWith(room, AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY, expect.anything());
      emitSpy2.mockRestore();
      expect(greekEc.zone).toBe(ZONES.TERRITORY);
    });
  });

  describe("CONVERT Action Handler (REG Convert)", () => {
    it("converts human Evil Character in battle to Hero and returns it to permanent owner's territory (Family Bond pattern)", () => {
      const hero = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "hero_fb",
        Name: "Israelite Hero",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        Strength: "5",
        Toughness: "5",
      });
      const humanEc = addToZone(p2, ZONES.BATTLEFIELD, {
        id: "ec_human",
        Name: "Human Raider",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
        Identifier: "Human",
        Strength: "6",
        Toughness: "6",
      });
      const demonEc = addToZone(p2, ZONES.BATTLEFIELD, {
        id: "ec_demon",
        Name: "Demon Spirit",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
        Identifier: "Demon",
        Strength: "4",
        Toughness: "4",
      });
      const sourceGe = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "ge_fb",
        Name: "Family Bond",
        Type: "GE",
        Alignment: "Good",
        IsEnhancement: true,
      });

      const convertRes = AstEffectRunner.runSingleEffect(
        {
          step: 2,
          action: AST_ACTIONS.CONVERT,
          effect_type: "instant",
          duration: "instant",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "either",
            scope: [AST_SCOPES.BATTLE],
            target_type: "evil_character",
            alignment: "evil",
            is_human: true,
          },
          destination: "in_play",
        },
        {
          room,
          player: p1,
          item: { cardId: sourceGe.id },
        }
      );

      expect(convertRes.handled).toBe(true);
      expect(convertRes.snapshot.convertChanges).toHaveLength(1);
      const movedHumanEc = room.cardLookup.get(humanEc.id);
      expect(movedHumanEc.zone).toBe(ZONES.TERRITORY);
      expect(movedHumanEc.controllerId).toBe("p2");
      expect(movedHumanEc.inGameAlignment).toBe("Good");
      expect(movedHumanEc.inGameType).toBe("Hero");
      // Non-human EC remains in battle to be handled by step 3 (discard)
      expect(room.cardLookup.get(demonEc.id).zone).toBe(ZONES.BATTLEFIELD);
      expect(room.cardLookup.get(hero.id).zone).toBe(ZONES.BATTLEFIELD);
    });

    it("returns success with empty convertChanges when no eligible targets exist", () => {
      const sourceCard = addToZone(p1, ZONES.TERRITORY, {
        id: "src_noop",
        Name: "Source",
        Type: "Hero",
        Alignment: "Good",
      });
      const res = AstEffectRunner.runSingleEffect(
        {
          step: 1,
          action: AST_ACTIONS.CONVERT,
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "opponent",
            scope: [AST_SCOPES.BATTLE],
            target_type: "evil_character",
            is_human: true,
          },
        },
        { room, player: p1, item: { cardId: sourceCard.id } }
      );
      expect(res.handled).toBe(true);
      expect(res.snapshot.convertChanges).toEqual([]);
    });

    it("converts a character in territory in-place and restores alignment/type on Undo", () => {
      const oppEc = addToZone(p2, ZONES.TERRITORY, {
        id: "ec_terr",
        Name: "Territory Human EC",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
        Identifier: "Human",
      });
      const source = addToZone(p1, ZONES.TERRITORY, {
        id: "src_terr",
        Name: "Converter",
        Type: "Hero",
        Alignment: "Good",
      });

      const res = AstEffectRunner.runSingleEffect(
        {
          step: 1,
          action: AST_ACTIONS.CONVERT,
          target: {
            selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
            zone_owner: "opponent",
            scope: [AST_SCOPES.TERRITORY],
            target_type: "evil_character",
            count: { fixed_value: 1 },
          },
          destination: "territory",
        },
        {
          room,
          player: p1,
          item: { cardId: source.id },
          options: { targetCardIds: [oppEc.id] },
        }
      );

      expect(res.handled).toBe(true);
      expect(oppEc.zone).toBe(ZONES.TERRITORY);
      expect(oppEc.inGameAlignment).toBe("Good");
      expect(oppEc.inGameType).toBe("Hero");

      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1);
      expect(oppEc.inGameAlignment).toBe("");
      expect(oppEc.inGameType).toBe("");
    });

    it("swaps active identity when converting self to meek on a dual-sided card", () => {
      const dualHero = addToZone(p1, ZONES.TERRITORY, {
        id: "dual_mary",
        Name: "Mary, Holy Virgin",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        isFlipped: false,
        sides: [
          { Name: "Mary, Holy Virgin", Type: "Hero", Alignment: "Good", IsMeek: false },
          { Name: "Mary, Meek", Type: "Hero", Alignment: "Good", IsMeek: true },
        ],
      });

      const res = AstEffectRunner.runSingleEffect(
        {
          step: 1,
          action: AST_ACTIONS.CONVERT,
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF,
            zone_owner: "controller",
            scope: [AST_SCOPES.IN_PLAY],
            is_meek: true,
          },
        },
        { room, player: p1, item: { cardId: dualHero.id } }
      );

      expect(res.handled).toBe(true);
      expect(dualHero.isFlipped).toBe(true);
      expect(res.snapshot.convertChanges).toHaveLength(1);
    });

    it("flips dual-sided meek character (1216723836 David) to bottom meek side in battle without changing alignment/type or leaving battle, and supports Undo/Reapply", () => {
      state.currentPhase = PHASES.BATTLE;
      state.activePlayer = p1.sessionId;
      state.battle.rescueAttemptOccurred = true;

      const david = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "david_loc",
        templateId: "1216723836",
        Name: "David, Heart After God (LoC)",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        Strength: "10",
        Toughness: "3",
        IsCharacter: true,
        isFlipped: false,
      });

      const res = AstEffectRunner.runSingleEffect(
        {
          step: 1,
          action: AST_ACTIONS.CONVERT,
          effect_type: "instant",
          duration: "instant",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF,
            zone_owner: "controller",
            scope: [AST_SCOPES.IN_PLAY, AST_SCOPES.SET_ASIDE],
            target_type: "hero",
            alignment: "good",
          },
        },
        { room, player: p1, item: { cardId: david.id } }
      );

      expect(res.handled).toBe(true);
      expect(res.snapshot.convertChanges).toHaveLength(1);
      expect(res.snapshot.movedCards).toEqual([]);
      expect(david.zone).toBe(ZONES.BATTLEFIELD);
      expect(david.isFlipped).toBe(true);
      expect(david.inGameType).toBe("");
      expect(david.inGameAlignment).toBe("");

      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1);
      expect(david.isFlipped).toBe(false);
      expect(david.zone).toBe(ZONES.BATTLEFIELD);

      EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
      expect(david.isFlipped).toBe(true);
      expect(david.zone).toBe(ZONES.BATTLEFIELD);
    });

    test("discards orphaned battle enhancements and records history when dual-sided Hero flips to/from meek (James, the Fisherman)", () => {
      const { ProtectionService } = require("../../shared/rules/ProtectionService");
      const james = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "h_james",
        templateId: "1824055066",
        Name: "James, the Fisherman (GoC)",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Purple/Clay",
        Strength: "10",
        Toughness: "9",
        IsCharacter: true,
        isFlipped: false,
        sides: [
          { Name: "James, the Fisherman (GoC)", Type: "Hero", Alignment: "Good", Brigade: ["Purple"], IsMeek: false },
          { Name: "James, Son of Thunder (GoC)", Type: "Hero", Alignment: "Good", Brigade: ["Clay"], IsMeek: true },
        ],
      });
      const purpleEnh = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "ge_purple",
        Name: "Purple Battle Enh",
        Type: "GE",
        Alignment: "Good",
        Brigade: "Purple",
        IsEnhancement: true,
        IsCharacter: false,
      });
      const clayEnh = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "ge_clay",
        Name: "Clay Battle Enh",
        Type: "GE",
        Alignment: "Good",
        Brigade: "Clay",
        IsEnhancement: true,
        IsCharacter: false,
      });

      // Before meek flip: James is Purple -> uses purpleEnh, not clayEnh
      expect(ProtectionService._resolveUsingCharacters(purpleEnh, { room }).map((c) => c.id)).toEqual(["h_james"]);
      expect(ProtectionService._resolveUsingCharacters(clayEnh, { room })).toEqual([]);

      // Convert James to meek via AST ConvertHandler -> purpleEnh is now orphaned and discarded
      const res = AstEffectRunner.runSingleEffect(
        {
          step: 1,
          action: AST_ACTIONS.CONVERT,
          effect_type: "instant",
          duration: "instant",
          is_meek: true,
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF,
            zone_owner: "controller",
            scope: [AST_SCOPES.IN_PLAY],
            target_type: "hero",
            alignment: "good",
          },
        },
        { room, player: p1, item: { cardId: james.id } }
      );
      expect(res.handled).toBe(true);
      expect(james.isFlipped).toBe(true);
      expect(purpleEnh.zone).toBe(ZONES.DISCARD);
      expect(clayEnh.zone).toBe(ZONES.BATTLEFIELD);
      expect(ProtectionService._resolveUsingCharacters(clayEnh, { room }).map((c) => c.id)).toEqual(["h_james"]);

      // Manual flip back via UpdateCardStateCommand -> clayEnh is now orphaned and discarded, and Chronicle history records the flip
      const flipCmd = new UpdateCardStateCommand(room, client1);
      flipCmd.execute({ cardId: james.id, updates: { isFlipped: false } });
      expect(james.isFlipped).toBe(false);
      expect(clayEnh.zone).toBe(ZONES.DISCARD);
      expect(state.effectChronicle.history.some((h) => h.cardId === james.id && h.actionType === AST_ACTIONS.CONVERT)).toBe(true);
    });
  });

  describe("Lost Soul Targeting — Instant vs. Ongoing & Dual Negate Nature (REG p. 13 & p. 58)", () => {
    it("allows ongoing negate (Lost Soul Disoriented) and instant negate to target a Lost Soul with an ability, while rejecting vanilla LS for instant effects", () => {
      const { SpecialTargetingRules } = require("../src/ast/SpecialTargetingRules");
      const { TargetSelectionService } = require("../src/ast/TargetSelectionService");

      const source = addToZone(p1, ZONES.LAND_OF_BONDAGE, {
        id: "ls_disoriented",
        Name: "Lost Soul \"Disoriented\"",
        Type: "Lost Soul",
        Alignment: "Neutral",
        isLostSoul: true,
        SpecialAbility: "Negate a card.",
      });
      const lsWithAbility = addToZone(p2, ZONES.LAND_OF_BONDAGE, {
        id: "ls_ability",
        Name: "Lost Soul (Ability)",
        Type: "Lost Soul",
        Alignment: "Neutral",
        isLostSoul: true,
        SpecialAbility: "On draw, do something.",
      });
      const lsVanilla = addToZone(p2, ZONES.LAND_OF_BONDAGE, {
        id: "ls_vanilla",
        Name: "Lost Soul (Vanilla)",
        Type: "Lost Soul",
        Alignment: "Neutral",
        isLostSoul: true,
        SpecialAbility: "",
      });

      const targetDef = {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        zone_owner: "opponent",
        scope: [AST_SCOPES.IN_PLAY, AST_SCOPES.SET_ASIDE],
        target_type: "card",
        count: { fixed_value: 1 },
      };

      // 1. Ongoing negate includes LAND_OF_BONDAGE and accepts Lost Souls
      const ongoingRes = TargetSelectionService.resolveEligibleTargets(room, p1, targetDef, {
        room,
        sourceCard: source,
        actionType: AST_ACTIONS.NEGATE,
        effect: { action: AST_ACTIONS.NEGATE, effect_type: "ongoing" },
      });
      expect(ongoingRes.eligibleCardIds).toContain(lsWithAbility.id);
      expect(ongoingRes.eligibleCardIds).toContain(lsVanilla.id);

      // 2. Instant negate allows Lost Soul WITH ability (dual targeting nature), rejects vanilla LS
      const instantNegateRes = TargetSelectionService.resolveEligibleTargets(room, p1, targetDef, {
        room,
        sourceCard: source,
        actionType: AST_ACTIONS.NEGATE,
        effect: { action: AST_ACTIONS.NEGATE, effect_type: "instant" },
      });
      expect(instantNegateRes.eligibleCardIds).toContain(lsWithAbility.id);
      expect(instantNegateRes.eligibleCardIds).not.toContain(lsVanilla.id);

      // 3. Instant non-negate (discard) still blocks printed Lost Soul when not explicitly targeted
      expect(
        SpecialTargetingRules.passesSpecialInstantTargetGuards(lsWithAbility, targetDef, {
          actionType: AST_ACTIONS.DISCARD,
          effect: { action: AST_ACTIONS.DISCARD, effect_type: "instant" },
          cardHasAbility: true,
        })
      ).toBe(false);
    });
  });

  describe("Equip Host Selection & Self-Exchange Completion (Joshua's Officiators & Darius' Satraps)", () => {
    it("prompts manual bearer choice among legal matching Warriors (incl. self) on equip, auto-equips single bearer, and supports Undo (Joshua's Officiators -964595716)", () => {
      const { EffectChronicleService } = require("../src/services/EffectChronicleService");
      const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
      const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
      const { ActionType } = require("../../shared/actions");
      const { AST_MESSAGES } = require("../../shared/astConstants");

      const officiators = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "hero_officiators",
        templateId: "-964595716",
        Name: "Joshua's Officiators",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Gold",
        Class: "Warrior",
        IsCharacter: true,
      });
      const joshua = addToZone(p1, ZONES.TERRITORY, {
        id: "hero_joshua",
        templateId: "-546615752",
        Name: "Joshua, the Commander",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Gold",
        Class: "Warrior",
        IsCharacter: true,
      });
      // Illegal bearers: wrong brigade, non-warrior, and already-equipped warrior
      addToZone(p1, ZONES.TERRITORY, {
        id: "hero_red_warrior",
        Name: "Red Warrior",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Red",
        Class: "Warrior",
        IsCharacter: true,
      });
      addToZone(p1, ZONES.TERRITORY, {
        id: "hero_gold_nonwarrior",
        Name: "Gold Priest",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Gold",
        Class: "",
        IsCharacter: true,
      });
      const busyWarrior = addToZone(p1, ZONES.TERRITORY, {
        id: "hero_busy_warrior",
        Name: "Busy Gold Warrior",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Gold",
        Class: "Warrior",
        IsCharacter: true,
      });
      addToZone(p1, ZONES.TERRITORY, {
        id: "existing_wpn",
        Name: "Existing Spear",
        Type: "GE",
        Alignment: "Good",
        Brigade: "Gold",
        Class: "Weapon",
        IsEnhancement: true,
        attachedTo: busyWarrior.id,
      });

      const sword = addToZone(p1, ZONES.DECK, {
        id: "wpn_joshuas_sword",
        templateId: "869231736",
        Name: "Joshua's Sword",
        Type: "GE",
        Alignment: "Good",
        Brigade: "Gold",
        Class: "Weapon",
        IsEnhancement: true,
      });
      const filler = addToZone(p1, ZONES.DECK, {
        id: "deck_filler_eq",
        Name: "Filler Card",
        Type: "Hero",
        Alignment: "Good",
      });

      EffectChronicleService.enqueueCards(
        room,
        [{ card: officiators, abilityId: "joshuas_officiators_equip_weapon", isOptional: true }],
        "p1",
        ActionType.RESCUE_ATTEMPT,
        { autoExecute: true }
      );
      const itemId = state.effectChronicle.items[0].id;
      new RespondOptionalAbilityCommand(room, client1).execute({ itemId, accepted: true });

      // Step 1: Select Joshua's Sword from deck -> Step 2 prompts legal bearer selection (officiators + joshua only)
      client1.send.mockClear();
      const pickWeaponCmd = new SelectTargetCommand(room, client1);
      pickWeaponCmd.execute({
        itemId,
        abilityId: "joshuas_officiators_equip_weapon",
        selectedCardIds: [sword.id],
      });
      const hostPrompt = client1.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      expect(hostPrompt).toBeTruthy();
      expect(hostPrompt[1].eligibleCardIds).toEqual([officiators.id, joshua.id]);

      // Step 2: Choose Joshua, the Commander in Territory -> sword equips to Joshua in Territory
      const pickHostCmd = new SelectTargetCommand(room, client1);
      pickHostCmd.execute({
        itemId,
        abilityId: "joshuas_officiators_equip_weapon",
        selectedCardIds: [joshua.id],
      });
      const liveSword = room.cardLookup.get(sword.id);
      expect(liveSword.zone).toBe(ZONES.TERRITORY);
      expect(liveSword.attachedTo).toBe(joshua.id);
      expect(state.effectChronicle.items).toHaveLength(0);

      // Undo reverses equip, restores deck order, and re-prompts bearer selection
      client1.send.mockClear();
      pickHostCmd.undo();
      const revertedSword = room.cardLookup.get(sword.id);
      expect(revertedSword.zone).toBe(ZONES.DECK);
      expect(revertedSword.attachedTo).toBeNull();
      expect(p1.deck.map((c) => c.id)).toEqual([sword.id, filler.id]);
      const reprompt = client1.send.mock.calls.find(([m]) => m === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      expect(reprompt).toBeTruthy();
      expect(reprompt[1].eligibleCardIds).toEqual([officiators.id, joshua.id]);

      // Choose self (Joshua's Officiators in Battle) -> sword equips to officiators in Battle
      const pickSelfCmd = new SelectTargetCommand(room, client1);
      pickSelfCmd.execute({
        itemId,
        abilityId: "joshuas_officiators_equip_weapon",
        selectedCardIds: [officiators.id],
      });
      const battleSword = room.cardLookup.get(sword.id);
      expect(battleSword.zone).toBe(ZONES.BATTLEFIELD);
      expect(battleSword.attachedTo).toBe(officiators.id);
    });

    it("completes single-step self-exchange with destination 'deck' via SelectTargetCommand (even without message.abilityId) and supports Undo (Darius' Satraps 2109698016)", () => {
      const { EffectChronicleService } = require("../src/services/EffectChronicleService");
      const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
      const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
      const { ActionType } = require("../../shared/actions");

      // P2 attacks with a Hero; P1 defends with Darius' Satraps
      state.activePlayer = "p2";
      state.currentPhase = PHASES.BATTLE;
      state.battle.rescueAttemptOccurred = true;
      state.battle.blockOccurred = true;
      addToZone(p2, ZONES.BATTLEFIELD, {
        id: "hero_attacker_p2",
        Name: "Attacking Hero",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
      });

      const satraps = addToZone(p1, ZONES.BATTLEFIELD, {
        id: "ec_satraps",
        templateId: "2109698016",
        Name: "Darius' Satraps",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Brown",
        Identifier: "Persian",
        IsCharacter: true,
      });
      const persianDeck = addToZone(p1, ZONES.DECK, {
        id: "ec_persian_deck",
        Name: "Persian Officer",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Brown",
        Identifier: "Persian",
        IsCharacter: true,
        isFaceDown: true,
      });
      const deckOther = addToZone(p1, ZONES.DECK, {
        id: "deck_other_satraps",
        Name: "Other Deck Card",
        Type: "Hero",
        Alignment: "Good",
      });

      EffectChronicleService.enqueueCards(
        room,
        [{ card: satraps, abilityId: "darius_satraps_exchange", isOptional: true }],
        "p1",
        ActionType.BLOCK_RESCUE,
        { autoExecute: true }
      );
      const itemId = state.effectChronicle.items[0].id;
      new RespondOptionalAbilityCommand(room, client1).execute({ itemId, accepted: true });

      // Omit message.abilityId to also verify item.abilityId fallback on multi-ability cards
      const selectCmd = new SelectTargetCommand(room, client1);
      selectCmd.execute({ itemId, selectedCardIds: [persianDeck.id] });

      expect(state.battlefield.some((c) => c.id === persianDeck.id)).toBe(true);
      expect(state.battlefield.some((c) => c.id === satraps.id)).toBe(false);
      expect(p1.deck.some((c) => c.id === satraps.id)).toBe(true);
      expect(p1.deck.some((c) => c.id === persianDeck.id)).toBe(false);
      expect(state.effectChronicle.items).toHaveLength(0);

      // Undo restores Darius' Satraps to battlefield and exact prior deck order
      selectCmd.undo();
      expect(state.battlefield.some((c) => c.id === satraps.id)).toBe(true);
      expect(p1.deck.map((c) => c.id)).toEqual([persianDeck.id, deckOther.id]);
    });
  });
});

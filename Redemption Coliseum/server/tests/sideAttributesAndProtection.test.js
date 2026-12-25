// server/tests/sideAttributesAndProtection.test.js
const { cardDatabase } = require("../src/data/cardDatabase");
const cardsRaw = require("../../shared/cards_extended_with_ordir_fuzzy.json");
const cardsLogic = require("../../shared/cards_logic.json");
const astConstants = require("../../shared/ast_constants.json");
const { normalizeCard } = require("../../shared/utils");
const { CardRepository } = require("../../shared/CardRepository");
const { CardFactory } = require("../src/factories/CardFactory");
const { isCharacterSideType } = require("../../shared/cardHierarchy");
const { SideAttributeEvaluator } = require("../../shared/rules/SideAttributeEvaluator");
const { ProtectionService } = require("../../shared/rules/ProtectionService");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { TargetSelectionService } = require("../src/ast/TargetSelectionService");
const { ConditionEvaluator } = require("../src/ast/ConditionEvaluator");
const { AbilityResolver } = require("../src/ast/AbilityResolver");
const { BattleCharacterClassifier } = require("../src/services/BattleCharacterClassifier");
const { ImmunityHandler } = require("../src/ast/handlers/ImmunityHandler");
const { ZoneTransferHandler } = require("../src/ast/handlers/ZoneTransferHandler");
const { BattleCalculator } = require("../../shared/BattleCalculator");
const { BATTLE_STATE_REASON } = require("../../shared/battleConstants");
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../shared/astConstants");
const { PHASES } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");

const findRaw = (id) => cardsRaw.cards.find((c) => c.Id === id);

const buildRoom = ({ p1Hand = [], p1Territory = [], p2Hand = [], p2Territory = [], battlefield = [] } = {}) => {
  const all = [...p1Hand, ...p1Territory, ...p2Hand, ...p2Territory, ...battlefield];
  return {
    state: {
      currentPhase: "battle",
      players: new Map([
        ["p1", { sessionId: "p1", name: "P1", hand: p1Hand, territory: p1Territory, discardPile: [], deck: [], reserve: [] }],
        ["p2", { sessionId: "p2", name: "P2", hand: p2Hand, territory: p2Territory, discardPile: [], deck: [], reserve: [] }],
      ]),
      battlefield,
    },
    cardLookup: new Map(all.map((c) => [c.id, c])),
  };
};

describe("Side Attributes (IsGeneric, IsHuman, Classes) & Conditional Protection Clauses", () => {
  beforeAll(() => {
    if (!CardRepository.isInitialized) CardRepository.initialize(cardDatabase);
  });

  describe("1. Dataset Contracts & Normalization", () => {
    test("IsGeneric and IsHuman appear strictly on character sides and never in non-characters", () => {
      for (const raw of cardsRaw.cards) {
        const sides = raw.CardSides || {};
        for (const s of Object.values(sides)) {
          if (!s || typeof s !== "object" || !s.Type) continue;
          if (isCharacterSideType(s.Type)) {
            if (s.IsGeneric !== undefined) expect(typeof s.IsGeneric).toBe("boolean");
            if (s.IsHuman !== undefined) expect(typeof s.IsHuman).toBe("boolean");
          } else {
            expect(s.IsGeneric).toBeUndefined();
            expect(s.IsHuman).toBeUndefined();
          }
          if (Array.isArray(s.Classes)) {
            const allowedSideClasses = [...astConstants.card_classes, "Star", "Cloud"];
            s.Classes.forEach((cls) => expect(allowedSideClasses).toContain(cls));
          }
        }
      }
    });

    test("cards_logic.json removes bare generic/unique/human tokens from TargetSelector.identifiers", () => {
      const forbidden = new Set(["generic", "unique", "human", "humans", "non-human", "non-humans"]);
      const walk = (n) => {
        if (!n || typeof n !== "object") return;
        if ("selection_mode" in n && Array.isArray(n.identifiers)) {
          for (const id of n.identifiers) {
            expect(forbidden.has(String(id).trim().toLowerCase())).toBe(false);
          }
        }
        if ("selection_mode" in n && Array.isArray(n.classes)) {
          n.classes.forEach((cls) => expect(astConstants.card_classes).toContain(cls));
        }
        Object.values(n).forEach(walk);
      };
      Object.values(cardsLogic).forEach(walk);
    });

    test("normalizeCard & Colyseus Card.clone() preserve IsGeneric, IsHuman, and canonical Classes", () => {
      const daughters = normalizeCard(findRaw("1974135304"));
      const miriam = normalizeCard(findRaw("149684389"));
      const goliath = normalizeCard(findRaw("1723646083"));
      const evilReleased = normalizeCard(findRaw("-679664345"));

      expect(daughters.IsGeneric).toBe(true);
      expect(daughters.IsHuman).toBe(true);
      expect(miriam.IsGeneric).toBe(false);
      expect(goliath.IsHuman).toBe(true);
      expect(evilReleased.IsGeneric).toBeNull();
      expect(evilReleased.IsHuman).toBeNull();
      expect(evilReleased.Class).toEqual(["Territory"]);

      const cloned = CardFactory.createCard(daughters, "p1", "c_daughters", ZONES.HAND).clone();
      expect(SideAttributeEvaluator.resolveIsGeneric(cloned)).toBe(true);
      expect(SideAttributeEvaluator.resolveIsHuman(cloned)).toBe(true);
      expect(AbilityLookup.getSideIsGeneric("1974135304")).toBe(true);
    });
  });

  describe("2. IsGeneric, IsHuman & Classes Filtering", () => {
    test("Jethro bands to generic Daughters of Midian and rejects non-generic Miriam", () => {
      const jethro = CardFactory.createCard(CardRepository.getById("446819577"), "p1", "c_jethro", ZONES.BATTLEFIELD);
      const daughters = CardFactory.createCard(CardRepository.getById("1974135304"), "p1", "c_daughters", ZONES.HAND);
      const miriam = CardFactory.createCard(CardRepository.getById("149684389"), "p1", "c_miriam", ZONES.HAND);
      const room = buildRoom({ p1Hand: [daughters, miriam], battlefield: [jethro] });

      const jethroBandTarget = AbilityLookup.resolveAbilities("446819577")[0].effects[0].target;
      const eligible = TargetSelectionService.resolveEligibleTargets(room, room.state.players.get("p1"), jethroBandTarget, {
        sourceCard: jethro,
        actionType: "band",
      });
      expect(eligible.eligibleCardIds).toEqual(["c_daughters"]);
    });

    test("Plot to Kill unique Pharisee or Sadducee check matches unique Pharisee (is_generic: false) and rejects generic", () => {
      const uniquePharisee = { id: "u_ph", Name: "Nicodemus", Type: "Evil Character", Alignment: "Evil", IsGeneric: false, ORDIR: ["Pharisee"], zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      const genericPharisee = { id: "g_ph", Name: "Pharisees", Type: "Evil Character", Alignment: "Evil", IsGeneric: true, ORDIR: ["Pharisee"], zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      const cond = cardsLogic["-1278294591"].sides.top.abilities[1].conditions[0].selector;

      expect(TargetSelectionService.matchesFilter(uniquePharisee, cond)).toBe(true);
      expect(TargetSelectionService.matchesFilter(genericPharisee, cond)).toBe(false);
    });

    test("evaluates IsHuman (true/false), non-character null exclusion, and 'except a human'", () => {
      const greatMultitude = CardFactory.createCard(CardRepository.getById("-1496373749"), "p1", "c_gm", ZONES.TERRITORY);
      const angel = { id: "c_ang", Name: "Captain", Type: "Hero", Alignment: "Good", IsHuman: false, zone: ZONES.TERRITORY };
      const enh = CardFactory.createCard(CardRepository.getById("-679664345"), "p1", "c_enh", ZONES.HAND);

      expect(SideAttributeEvaluator.resolveIsHuman(greatMultitude)).toBe(true);
      expect(SideAttributeEvaluator.matchesIsHuman(greatMultitude, true)).toBe(true);
      expect(SideAttributeEvaluator.matchesIsHuman(angel, false)).toBe(true);
      expect(SideAttributeEvaluator.matchesIsHuman(enh, true)).toBe(false);
      expect(SideAttributeEvaluator.matchesIsHuman(enh, false)).toBe(false);

      expect(TargetSelectionService.matchesFilter(greatMultitude, { target_type: "character", identifiers: ["except a human"] })).toBe(false);
      expect(TargetSelectionService.matchesFilter(angel, { target_type: "character", identifiers: ["except a human"] })).toBe(true);
    });

    test("evaluates canonical Classes, Buckler disjunctive Warrior/Weapon selector, and non-warrior/non-weapon identifiers", () => {
      const warrior = { id: "w1", Name: "Warrior Hero", Type: "Hero", Alignment: "Good", Class: ["Warrior-Class"], zone: ZONES.TERRITORY };
      const weapon = { id: "w2", Name: "Sword", Type: "GE", Alignment: "Good", Class: ["Illustrated Weapon"], zone: ZONES.TERRITORY };
      const nonClass = { id: "w3", Name: "Priest", Type: "Hero", Alignment: "Good", Class: [], zone: ZONES.TERRITORY };

      const bucklerTarget = cardsLogic["133156924"].sides.top.abilities[0].effects[0].target;
      expect(TargetSelectionService.matchesFilter(warrior, bucklerTarget)).toBe(true);
      expect(TargetSelectionService.matchesFilter(weapon, bucklerTarget)).toBe(true);
      expect(TargetSelectionService.matchesFilter(nonClass, bucklerTarget)).toBe(false);

      expect(TargetSelectionService.matchesFilter(warrior, { target_type: "hero", identifiers: ["non-warrior"] })).toBe(false);
      expect(TargetSelectionService.matchesFilter(nonClass, { target_type: "hero", identifiers: ["non-warrior"] })).toBe(true);
      expect(TargetSelectionService.matchesFilter(weapon, { target_type: "enhancement", identifiers: ["non-weapon"] })).toBe(false);
      expect(ProtectionService.matchesSource(warrior, { classes: ["Warrior"] })).toBe(true);
    });
  });

  describe("3. Conditional Protection Clauses & Static Modifier Filtering", () => {
    test("AbilityLookup and BattleCharacterClassifier exclude passive modifier-only static abilities from execution", () => {
      const plotAbilities = AbilityLookup.resolveAbilities("-1278294591");
      expect(plotAbilities.map((a) => a.ability_id)).toEqual(["ab_1_negate_and_discard"]);

      const allIncludingPassive = AbilityLookup.resolveAbilities("-1278294591", { includePassiveModifiers: true });
      const passive = allIncludingPassive.find((a) => a.ability_id === "ab_2_cannot_be_prevented");
      expect(AbilityLookup.isPassiveModifierAbility(passive)).toBe(true);
      expect(BattleCharacterClassifier.isAbilityTriggeredOnBattleEntry(passive, "PLAY_EVIL_ENHANCEMENT")).toBe(false);
    });

    test("evaluates conditional protection across zone_check (==1 / >=1 / ==0), count_comparison, hand_advantage, and by <Source>", () => {
      // 1. if used by <Actor> (== 1): Belshazzar's Banquet (80403388) cannot be prevented if used by a Babylonian
      const banquet = { id: "b1", templateId: "80403388", zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      const babylonian = { id: "bab1", Name: "King", Type: "Evil Character", Alignment: "Evil", ORDIR: ["Babylonian"], zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      const babylonian2 = { id: "bab2", Name: "Guard", Type: "Evil Character", Alignment: "Evil", ORDIR: ["Babylonian"], zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      expect(AbilityLookup.isSideProtectedFrom("80403388", "cannot_be_prevented", { room: buildRoom({ battlefield: [babylonian, babylonian2] }), card: banquet })).toBe(true);
      expect(AbilityLookup.isSideProtectedFrom("80403388", "cannot_be_prevented", { room: buildRoom({ battlefield: [] }), card: banquet })).toBe(false);

      // 2. unless <Entity> is in play (== 0): Gomer (PoC) (1304409445) unless Hosea (758137417) is in play
      const gomer = { id: "gom1", templateId: "1304409445", zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      const hosea = { id: "hos1", templateId: "758137417", Name: "Hosea", Type: "Hero", Alignment: "Good", zone: ZONES.TERRITORY, controllerId: "p1" };
      expect(AbilityLookup.isSideProtectedFrom("1304409445", "cannot_be_negated", { room: buildRoom({ battlefield: [gomer] }), card: gomer })).toBe(true);
      expect(AbilityLookup.isSideProtectedFrom("1304409445", "cannot_be_negated", { room: buildRoom({ p1Territory: [hosea], battlefield: [gomer] }), card: gomer })).toBe(false);

      // 3. count_comparison: Abandonment (EC) (3752659) if > 1 good Hero in battle
      const aband = { id: "ab1", templateId: "3752659", zone: ZONES.BATTLEFIELD, controllerId: "p2" };
      const h1 = { id: "h1", Type: "Hero", Alignment: "Good", zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      const h2 = { id: "h2", Type: "Hero", Alignment: "Good", zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      expect(AbilityLookup.isSideProtectedFrom("3752659", "cannot_be_negated", { room: buildRoom({ battlefield: [aband, h1] }), card: aband })).toBe(false);
      expect(AbilityLookup.isSideProtectedFrom("3752659", "cannot_be_negated", { room: buildRoom({ battlefield: [aband, h1, h2] }), card: aband })).toBe(true);

      // 4. hand_advantage: Outsiders (-1899569338) if opponent has more cards in hand than controller
      const out = { id: "o1", templateId: "-1899569338", zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      const rMoreOpp = buildRoom({ p1Hand: [{}], p2Hand: [{}, {}] });
      const rEqual = buildRoom({ p1Hand: [{}], p2Hand: [{}] });
      expect(AbilityLookup.isSideProtectedFrom("-1899569338", "cannot_be_negated", { room: rMoreOpp, card: out })).toBe(true);
      expect(AbilityLookup.isSideProtectedFrom("-1899569338", "cannot_be_negated", { room: rEqual, card: out })).toBe(false);

      // 5. by <Source> combined with site in play: Corrupted (557919552) cannot be prevented by a good card if an occupied site is in play
      const corr = { id: "co1", templateId: "557919552", zone: ZONES.BATTLEFIELD, controllerId: "p2" };
      const goodSrc = { id: "gs1", Type: "GE", Alignment: "Good", zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      const evilSrc = { id: "es1", Type: "EE", Alignment: "Evil", zone: ZONES.BATTLEFIELD, controllerId: "p2" };
      const occSite = { id: "si1", Type: "Site", ORDIR: ["Occupied"], zone: ZONES.TERRITORY, controllerId: "p2" };
      expect(AbilityLookup.isSideProtectedFrom("557919552", "cannot_be_prevented", { room: buildRoom({ p2Territory: [occSite], battlefield: [corr] }), card: corr, sourceCard: goodSrc })).toBe(true);
      expect(AbilityLookup.isSideProtectedFrom("557919552", "cannot_be_prevented", { room: buildRoom({ p2Territory: [occSite], battlefield: [corr] }), card: corr, sourceCard: evilSrc })).toBe(false);
    });

    test("AbilityResolver formats is_generic, is_human, and classes cleanly without syntactic 'or' noise", () => {
      const resolver = new AbilityResolver(buildRoom());
      const jethroTarget = cardsLogic["446819577"].sides.top.abilities[0].effects[0].target;
      const bucklerTarget = cardsLogic["133156924"].sides.top.abilities[0].effects[0].target;
      expect(resolver._formatBandActionText(jethroTarget, { fixed_value: 1 }, false)).toBe("Band to a generic Exodus female hero");
      expect(resolver._formatBandActionText(bucklerTarget, { fixed_value: 1 }, false)).toBe("Band to a warrior or weapon");
    });
  });

  describe("4. Protection Inheritance on Enhancements (REG v11.1.0 lines 1799–1801)", () => {
    const applyRamsesProtection = (room, ramsesCard) => {
      const protectEffect = AbilityLookup.resolveAbilities("-422285470")[0].effects[0];
      return ImmunityHandler.execute({
        room,
        player: room.state.players.get(ramsesCard.controllerId),
        effect: protectEffect,
        item: { cardId: ramsesCard.id, controllerId: ramsesCard.controllerId },
      });
    };

    test("Pharaoh, Ramses II [K] cannot be targeted/bounced by Counsel for the King [K] when used by a lone Hero, but can with 2 Heroes", () => {
      const ramses = CardFactory.createCard(CardRepository.getById("-422285470"), "p2", "c_ramses", ZONES.BATTLEFIELD);
      const counsel = CardFactory.createCard(CardRepository.getById("-265232813"), "p1", "c_counsel", ZONES.BATTLEFIELD);
      const hero1 = CardFactory.createCard(CardRepository.getById("1974135304"), "p1", "c_hero1", ZONES.BATTLEFIELD);
      hero1.Brigade = "Green";

      const room1 = buildRoom({ battlefield: [hero1, counsel, ramses] });
      room1.state.activePlayer = "p1";
      applyRamsesProtection(room1, ramses);

      const p1 = room1.state.players.get("p1");
      const p2 = room1.state.players.get("p2");
      const bounceEffect = AbilityLookup.resolveAbilities("-265232813")[0].effects[1];

      expect(ProtectionService.isProtected(ramses, counsel, AST_ACTIONS.BOUNCE, { room: room1 })).toBe(true);
      const eligibleLone = TargetSelectionService.resolveEligibleTargets(room1, p1, bounceEffect.target, {
        room: room1,
        sourceCard: counsel,
        actionType: AST_ACTIONS.BOUNCE,
      });
      expect(eligibleLone.eligibleCardIds).toEqual([]);

      const bounceResLone = ZoneTransferHandler.execute({
        room: room1,
        player: p1,
        effect: bounceEffect,
        item: { cardId: counsel.id, controllerId: "p1" },
        options: { specialInitiativeDeclined: true },
      });
      expect(bounceResLone.snapshot.movedCards).toEqual([]);
      expect(ramses.zone).toBe(ZONES.BATTLEFIELD);
      expect(p2.hand).toHaveLength(0);

      // Adding a second Hero removes "lone" status -> Counsel for the King can now target and bounce Ramses
      const hero2 = CardFactory.createCard(CardRepository.getById("149684389"), "p1", "c_hero2", ZONES.BATTLEFIELD);
      hero2.Brigade = "Purple";
      room1.state.battlefield.push(hero2);
      room1.cardLookup.set(hero2.id, hero2);

      expect(ProtectionService.isProtected(ramses, counsel, AST_ACTIONS.BOUNCE, { room: room1 })).toBe(false);
      const eligibleTwo = TargetSelectionService.resolveEligibleTargets(room1, p1, bounceEffect.target, {
        room: room1,
        sourceCard: counsel,
        actionType: AST_ACTIONS.BOUNCE,
      });
      expect(eligibleTwo.eligibleCardIds).toEqual(["c_ramses"]);

      const bounceResTwo = ZoneTransferHandler.execute({
        room: room1,
        player: p1,
        effect: bounceEffect,
        item: { cardId: counsel.id, controllerId: "p1" },
        options: { targetCardIds: ["c_ramses"], specialInitiativeDeclined: true },
      });
      expect(bounceResTwo.snapshot.movedCards).toHaveLength(1);
      expect(ramses.zone).toBe(ZONES.HAND);
      expect(p2.hand.map((c) => c.id)).toContain("c_ramses");
    });

    test("Attached Enhancement (attachedTo) and explicit actorCard evaluate protection strictly against the bearer", () => {
      const target = {
        id: "ec_prot",
        Name: "Protected EC",
        Type: "Evil Character",
        Alignment: "Evil",
        controllerId: "p2",
        isProtected: true,
        _protection: {
          card_sources: [{ target_type: "hero", alignment: "good", brigades: ["green"] }],
        },
      };
      const greenHero = { id: "h_green", Name: "Green Hero", Type: "Hero", Alignment: "Good", Brigade: "Green", IsCharacter: true, zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      const silverHero = { id: "h_silver", Name: "Silver Hero", Type: "Hero", Alignment: "Good", Brigade: "Silver", IsCharacter: true, zone: ZONES.BATTLEFIELD, controllerId: "p1" };

      const attachedToGreen = { id: "e_1", Name: "Attached GE", Type: "GE", Alignment: "Good", Brigade: "Green/Silver", IsEnhancement: true, attachedTo: "h_green", zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      const attachedToSilver = { id: "e_2", Name: "Attached GE 2", Type: "GE", Alignment: "Good", Brigade: "Green/Silver", IsEnhancement: true, attachedTo: "h_silver", zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      const unattachedGE = { id: "e_3", Name: "Unattached GE", Type: "GE", Alignment: "Good", Brigade: "Green/Silver", IsEnhancement: true, zone: ZONES.BATTLEFIELD, controllerId: "p1" };

      const room = buildRoom({ battlefield: [target, greenHero, silverHero, attachedToGreen, attachedToSilver, unattachedGE] });

      expect(ProtectionService.isProtected(target, attachedToGreen, AST_ACTIONS.DISCARD, { room })).toBe(true);
      expect(ProtectionService.isProtected(target, attachedToSilver, AST_ACTIONS.DISCARD, { room })).toBe(false);
      expect(ProtectionService.isProtected(target, unattachedGE, AST_ACTIONS.DISCARD, { room, actorCard: greenHero })).toBe(true);
      expect(ProtectionService.isProtected(target, unattachedGE, AST_ACTIONS.DISCARD, { room, actorCard: silverHero })).toBe(false);
    });

    test("Unattached Enhancement in battle checks brigade-matching characters and preserves direct Enhancement / no-room semantics", () => {
      const targetProtGreenHero = {
        id: "ec_prot_g",
        Name: "Protected EC",
        Type: "Evil Character",
        Alignment: "Evil",
        controllerId: "p2",
        isProtected: true,
        _protection: {
          card_sources: [{ target_type: "hero", alignment: "good", brigades: ["green"] }],
        },
      };
      const greenHero = { id: "h_g", Name: "Green Hero", Type: "Hero", Alignment: "Good", Brigade: "Green", IsCharacter: true, zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      const purpleHero = { id: "h_p", Name: "Purple Hero", Type: "Hero", Alignment: "Good", Brigade: "Purple", IsCharacter: true, zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      const silverHero = { id: "h_s", Name: "Silver Hero", Type: "Hero", Alignment: "Good", Brigade: "Silver", IsCharacter: true, zone: ZONES.BATTLEFIELD, controllerId: "p1" };

      const greenEnh = { id: "enh_g", Name: "Green GE", Type: "GE", Alignment: "Good", Brigade: "Green", IsEnhancement: true, zone: ZONES.BATTLEFIELD, controllerId: "p1" };
      const dualEnh = { id: "enh_gp", Name: "Counsel for the King [K]", Type: "GE", Alignment: "Good", Brigade: "Green/Purple", IsEnhancement: true, zone: ZONES.BATTLEFIELD, controllerId: "p1" };

      // Single-brigade Green Enhancement can only be used by Green Hero -> blocked even with Silver Hero in battle
      const roomGreenAndSilver = buildRoom({ battlefield: [targetProtGreenHero, greenHero, silverHero, greenEnh, dualEnh] });
      expect(ProtectionService.isProtected(targetProtGreenHero, greenEnh, AST_ACTIONS.BOUNCE, { room: roomGreenAndSilver })).toBe(true);
      // Dual-brigade Green/Purple Enhancement only matches Green Hero here -> blocked when only Green + Silver are in battle
      expect(ProtectionService.isProtected(targetProtGreenHero, dualEnh, AST_ACTIONS.BOUNCE, { room: roomGreenAndSilver })).toBe(true);

      // With Green Hero + Purple Hero in battle, Purple Hero is NOT protected-from -> dualEnh is NOT blocked
      const roomGreenAndPurple = buildRoom({ battlefield: [targetProtGreenHero, greenHero, purpleHero, dualEnh] });
      expect(ProtectionService.isProtected(targetProtGreenHero, dualEnh, AST_ACTIONS.BOUNCE, { room: roomGreenAndPurple })).toBe(false);

      // Without room context, character-only protection does not block an unattached Enhancement
      expect(ProtectionService.isProtected(targetProtGreenHero, greenEnh, AST_ACTIONS.BOUNCE)).toBe(false);

      // Regression guard: direct protection against Enhancements still works without room context
      const targetProtEnh = {
        id: "ec_prot_enh",
        Name: "Enhancement Protected EC",
        Type: "Evil Character",
        Alignment: "Evil",
        controllerId: "p2",
        isProtected: true,
        _protection: {
          card_sources: [{ target_type: "enhancement", alignment: "good" }],
        },
      };
      expect(ProtectionService.isProtected(targetProtEnh, greenEnh, AST_ACTIONS.BOUNCE)).toBe(true);
    });

    test("BattleCalculator treats strength of lone Hero and its Enhancement as 0 against Ramses II [K], but counts both with 2 Heroes", () => {
      const ramses = CardFactory.createCard(CardRepository.getById("-422285470"), "p2", "c_ramses", ZONES.BATTLEFIELD);
      const counsel = CardFactory.createCard(CardRepository.getById("-265232813"), "p1", "c_counsel", ZONES.BATTLEFIELD);
      const hero1 = {
        id: "h1",
        Name: "Lone Green Hero",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Green",
        Strength: "8",
        Toughness: "8",
        IsCharacter: true,
        zone: ZONES.BATTLEFIELD,
        controllerId: "p1",
      };
      const room = buildRoom({ battlefield: [hero1, counsel, ramses] });
      applyRamsesProtection(room, ramses);

      const loneEval = BattleCalculator.evaluateBattle({
        battlefield: [hero1, counsel, ramses],
        activePlayerId: "p1",
        defenderPlayerId: "p2",
        lastBattleCardPlayerId: "p1",
        currentPhase: PHASES.BATTLE,
      });
      // Ramses (12/12) vs hero1 (8/8) + counsel (2/2): rescuer strength is zeroed -> blocker wins numbers -> attacker gets initiative
      expect(loneEval.stateReason).toBe(BATTLE_STATE_REASON.LOSING_NUMBERS);
      expect(loneEval.initiativePlayerId).toBe("p1");

      const hero2 = {
        id: "h2",
        Name: "Second Purple Hero",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "Purple",
        Strength: "2",
        Toughness: "2",
        IsCharacter: true,
        zone: ZONES.BATTLEFIELD,
        controllerId: "p1",
      };
      const twoHeroEval = BattleCalculator.evaluateBattle({
        battlefield: [hero1, hero2, counsel, ramses],
        activePlayerId: "p1",
        defenderPlayerId: "p2",
        lastBattleCardPlayerId: "p1",
        currentPhase: PHASES.BATTLE,
      });
      // Now 8 + 2 + 2 = 12 >= 12 (Ramses defeated) and 12 >= 12 (Heroes defeated) -> mutual destruction
      expect(twoHeroEval.stateReason).toBe(BATTLE_STATE_REASON.MUTUAL_DESTRUCTION);
    });

    test("Ongoing ImmunityHandler protection with While condition deactivates immediately when condition is unmet", () => {
      const { ImmunityHandler } = require("../src/ast/handlers/ImmunityHandler");
      const { AST_EFFECT_TYPES, AST_SELECTION_MODES } = require("../../shared/astConstants");

      const protectedHero = {
        id: "h_prot_while",
        Name: "Guarded Hero",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        zone: ZONES.BATTLEFIELD,
        controllerId: "p1",
        ownerId: "p1",
      };
      const guardian = {
        id: "h_guard",
        Name: "Priest Guardian",
        Type: "Hero",
        Alignment: "Good",
        Identifier: "Priest",
        IsCharacter: true,
        zone: ZONES.TERRITORY,
        controllerId: "p1",
        ownerId: "p1",
      };
      const oppEvil = {
        id: "ec_harm",
        Name: "Evil Attacker",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
        zone: ZONES.BATTLEFIELD,
        controllerId: "p2",
        ownerId: "p2",
      };

      const p1 = { sessionId: "p1", name: "P1", territory: [guardian], hand: [], deck: [], discard: [], reserve: [], banish: [], setAside: [], landOfBondage: [], landOfRedemption: [] };
      const p2 = { sessionId: "p2", name: "P2", territory: [], hand: [], deck: [], discard: [], reserve: [], banish: [], setAside: [], landOfBondage: [], landOfRedemption: [] };
      const room = buildRoom({ battlefield: [protectedHero, oppEvil] });
      room.state.players = new Map([["p1", p1], ["p2", p2]]);
      room.cardLookup = new Map([
        [protectedHero.id, protectedHero],
        [guardian.id, guardian],
        [oppEvil.id, oppEvil],
      ]);

      const protAbility = {
        ability_id: "prot_while_priest",
        conditions: [
          {
            condition_type: "zone_check",
            selector: {
              selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
              zone_owner: "controller",
              scope: ["in_play"],
              identifiers: ["Priest"],
            },
            operator: ">=",
            value: 1,
          },
        ],
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.PROTECT,
            effect_type: AST_EFFECT_TYPES.ONGOING,
            duration: "permanent",
            protection_filter: { all_cards: true },
            target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF },
          },
        ],
      };

      const res = ImmunityHandler.execute({
        room,
        player: p1,
        ability: protAbility,
        effect: protAbility.effects[0],
        item: { id: "it_prot_while", cardId: protectedHero.id },
      });
      expect(res.success).toBe(true);
      expect(ProtectionService.isProtected(protectedHero, oppEvil, AST_ACTIONS.DISCARD, { room })).toBe(true);

      // Remove guardian from play -> While condition fails -> protection ceases immediately
      p1.territory = [];
      guardian.zone = ZONES.DISCARD;
      p1.discard.push(guardian);
      expect(ProtectionService.isProtected(protectedHero, oppEvil, AST_ACTIONS.DISCARD, { room })).toBe(false);
    });

    test("ProtectionService.isZoneProtected, TargetSelectionService, and DiscardHandler (manual_opponent) respect card_sources without actions restriction", () => {
      const { DiscardHandler } = require("../src/ast/handlers/DiscardHandler");

      const storehouse = CardFactory.createCard(CardRepository.getById("-1318222643"), "p1", "c_storehouse", ZONES.TERRITORY);
      const p1EvilInHand = {
        id: "ec_hand_1",
        Name: "Evil In Hand",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
        zone: ZONES.HAND,
        controllerId: "p1",
        ownerId: "p1",
      };
      const jobsFaith = CardFactory.createCard(CardRepository.getById("-2001332253"), "p2", "c_jobs_faith", ZONES.BATTLEFIELD);

      const p1 = { sessionId: "p1", name: "P1", territory: [storehouse], hand: [p1EvilInHand], deck: [], discard: [], reserve: [], banish: [], setAside: [], landOfBondage: [], landOfRedemption: [] };
      const p2 = { sessionId: "p2", name: "P2", territory: [], hand: [], deck: [], discard: [], reserve: [], banish: [], setAside: [], landOfBondage: [], landOfRedemption: [] };
      const room = buildRoom({ p1Territory: [storehouse], p1Hand: [p1EvilInHand], battlefield: [jobsFaith] });
      room.state.players = new Map([["p1", p1], ["p2", p2]]);
      room.cardLookup = new Map([
        [storehouse.id, storehouse],
        [p1EvilInHand.id, p1EvilInHand],
        [jobsFaith.id, jobsFaith],
      ]);

      const storehouseProtectEffect = cardsLogic["-1318222643"].sides.top.abilities[0].effects[0];
      const protRes = ImmunityHandler.execute({
        room,
        player: p1,
        ability: cardsLogic["-1318222643"].sides.top.abilities[0],
        effect: storehouseProtectEffect,
        item: { id: "it_sh", cardId: storehouse.id },
      });
      expect(protRes.success).toBe(true);
      expect(storehouse._zoneProtection).toBeTruthy();
      expect(storehouse.isProtected).toBe(false);

      // card_sources without actions[] (from_harm: false) blocks all opponent actions on protected zones
      expect(ProtectionService.isZoneProtected(room, p1, ZONES.HAND, jobsFaith, AST_ACTIONS.DISCARD)).toBe(true);
      expect(ProtectionService.isZoneProtected(room, p1, ZONES.DECK, jobsFaith, AST_ACTIONS.SEARCH)).toBe(true);
      expect(ProtectionService.isZoneProtected(room, p1, ZONES.RESERVE, jobsFaith, AST_ACTIONS.LOOK)).toBe(true);

      // Job's Faith manual_opponent discard against P1's protected hand yields 0 eligible targets
      const jobsFaithDiscardEffect = cardsLogic["-2001332253"].sides.top.abilities[1].effects[0];
      const eligible = TargetSelectionService.resolveEligibleTargets(room, p2, jobsFaithDiscardEffect.target, {
        room,
        sourceCard: jobsFaith,
        actionType: AST_ACTIONS.DISCARD,
      });
      expect(eligible.eligibleCardIds).toEqual([]);

      const discardRes = DiscardHandler.execute({
        room,
        player: p2,
        effect: jobsFaithDiscardEffect,
        item: { id: "it_jf", cardId: jobsFaith.id },
        options: { targetCardIds: [p1EvilInHand.id] },
      });
      expect(discardRes.success).toBe(true);
      expect(discardRes.snapshot.discardedCards).toEqual([]);
      expect(p1.hand).toHaveLength(1);
    });

    test("individual card._protection with scope ['in_play', 'set_aside'] does NOT protect the rest of battlefield or territory", () => {
      const protectedHero = {
        id: "h_prot",
        Name: "Abram, the Blameless (Roots)",
        Type: "Hero",
        Alignment: "Good",
        zone: ZONES.BATTLEFIELD,
        controllerId: "p1",
        ownerId: "p1",
        isImmune: true,
        isProtected: true,
        _protection: {
          scope: ["in_play", "set_aside"],
          card_sources: [{ target_type: "character", alignment: "evil", is_human: true, testament: "OT" }],
        },
      };
      const otherHero = {
        id: "h_other",
        Name: "Unprotected Hero",
        Type: "Hero",
        Alignment: "Good",
        zone: ZONES.BATTLEFIELD,
        controllerId: "p1",
        ownerId: "p1",
      };
      const goodTerritoryCard = {
        id: "terr_good",
        Name: "Good Fortress",
        Type: "Fortress",
        Alignment: "Good",
        zone: ZONES.TERRITORY,
        controllerId: "p1",
        ownerId: "p1",
      };
      const oppEvilOtHuman = {
        id: "ec_ot",
        Name: "Evil O.T. Human",
        Type: "Evil Character",
        Alignment: "Evil",
        Testament: "OT",
        ORDIR: ["Human", "OT Character"],
        zone: ZONES.BATTLEFIELD,
        controllerId: "p2",
        ownerId: "p2",
      };
      const oppEvilEnh = {
        id: "ee_1",
        Name: "Allowed to Be Trampled",
        Type: "Evil Enhancement",
        Alignment: "Evil",
        zone: ZONES.BATTLEFIELD,
        controllerId: "p2",
        ownerId: "p2",
      };

      const p1 = { sessionId: "p1", name: "P1", territory: [goodTerritoryCard], hand: [], deck: [], discard: [], reserve: [], banish: [], setAside: [], landOfBondage: [], landOfRedemption: [], artifact: [] };
      const p2 = { sessionId: "p2", name: "P2", territory: [], hand: [], deck: [], discard: [], reserve: [], banish: [], setAside: [], landOfBondage: [], landOfRedemption: [], artifact: [] };
      const room = buildRoom({ p1Territory: [goodTerritoryCard], battlefield: [protectedHero, otherHero, oppEvilOtHuman, oppEvilEnh] });
      room.state.players = new Map([["p1", p1], ["p2", p2]]);
      room.cardLookup = new Map([
        [protectedHero.id, protectedHero],
        [otherHero.id, otherHero],
        [goodTerritoryCard.id, goodTerritoryCard],
        [oppEvilOtHuman.id, oppEvilOtHuman],
        [oppEvilEnh.id, oppEvilEnh],
      ]);

      expect(ProtectionService.isProtected(protectedHero, oppEvilEnh, AST_ACTIONS.DISCARD, { room })).toBe(true);
      expect(ProtectionService.isZoneProtected(room, p1, ZONES.BATTLEFIELD, oppEvilEnh, AST_ACTIONS.DISCARD, { room })).toBe(false);
      expect(ProtectionService.isZoneProtected(room, p1, ZONES.TERRITORY, oppEvilEnh, AST_ACTIONS.DISCARD, { room })).toBe(false);

      const heroesEligible = TargetSelectionService.resolveEligibleTargets(
        room,
        p2,
        { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "opponent", scope: ["battle"], target_type: "hero", alignment: "good" },
        { room, sourceCard: oppEvilEnh, actionType: AST_ACTIONS.DISCARD }
      );
      expect(heroesEligible.eligibleCardIds).toEqual([otherHero.id]);

      const fortressEligible = TargetSelectionService.resolveEligibleTargets(
        room,
        p2,
        { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, zone_owner: "opponent", scope: ["in_play", "set_aside"], target_type: "fortress", alignment: "good" },
        { room, sourceCard: oppEvilEnh, actionType: AST_ACTIONS.DISCARD }
      );
      expect(fortressEligible.eligibleCardIds).toEqual([goodTerritoryCard.id]);
    });
  });

  describe("Generic Source/Action Protection & skipProtection Audit", () => {
    test("Protect from evil cards does not block controller's own Good band or Good Enhancement, while blocking Evil sources", () => {
      const protectedHero = {
        id: "hero_prot_evil",
        Name: "Protected Hero",
        Type: "Hero",
        Alignment: "Good",
        zone: ZONES.TERRITORY,
        controllerId: "p1",
        ownerId: "p1",
        isProtected: true,
        _protection: {
          alignments: ["evil"],
          actions: [],
          card_sources: [],
        },
      };
      const ownGoodLeader = {
        id: "hero_leader",
        Name: "Good Leader",
        Type: "Hero",
        Alignment: "Good",
        zone: ZONES.BATTLEFIELD,
        controllerId: "p1",
        ownerId: "p1",
      };
      const ownGoodEnh = {
        id: "ge_own",
        Name: "Good Banding Enh",
        Type: "Good Enhancement",
        Alignment: "Good",
        zone: ZONES.BATTLEFIELD,
        controllerId: "p1",
        ownerId: "p1",
      };
      const oppEvilChar = {
        id: "ec_opp",
        Name: "Evil Attacker",
        Type: "Evil Character",
        Alignment: "Evil",
        zone: ZONES.BATTLEFIELD,
        controllerId: "p2",
        ownerId: "p2",
      };

      const room = buildRoom({ p1Territory: [protectedHero], battlefield: [ownGoodLeader, ownGoodEnh, oppEvilChar] });

      expect(ProtectionService.isProtected(protectedHero, ownGoodLeader, AST_ACTIONS.BAND, { room })).toBe(false);
      expect(ProtectionService.isProtected(protectedHero, ownGoodEnh, AST_ACTIONS.BAND, { room, actorCard: ownGoodLeader })).toBe(false);
      expect(ProtectionService.isProtected(protectedHero, oppEvilChar, AST_ACTIONS.DISCARD, { room })).toBe(true);

      const bandEligible = TargetSelectionService.resolveEligibleTargets(
        room,
        room.state.players.get("p1"),
        { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, zone_owner: "controller", scope: ["territory"], target_type: "hero" },
        { room, sourceCard: ownGoodLeader, actionType: AST_ACTIONS.BAND }
      );
      expect(bandEligible.eligibleCardIds).toEqual([protectedHero.id]);
    });

    test("Symmetric/unrestricted ban ('Heroes may not band') blocks own band and ImmunityHandler does not leak target alignment", () => {
      const def = ImmunityHandler._buildProtectionDef({
        action: AST_ACTIONS.PROTECT,
        target: { target_type: "hero", alignment: "good", zone_owner: "both" },
        protection_filter: { actions: [AST_ACTIONS.BAND], card_sources: [], from_harm: false },
      });
      expect(def.alignments).toEqual([]);
      expect(def.actions).toEqual([AST_ACTIONS.BAND]);

      const restrictedHero = {
        id: "hero_no_band",
        Name: "Restricted Hero",
        Type: "Hero",
        Alignment: "Good",
        zone: ZONES.TERRITORY,
        controllerId: "p1",
        ownerId: "p1",
        isProtected: true,
        _protection: def,
      };
      const ownGoodLeader = {
        id: "hero_leader_2",
        Name: "Good Leader 2",
        Type: "Hero",
        Alignment: "Good",
        zone: ZONES.BATTLEFIELD,
        controllerId: "p1",
        ownerId: "p1",
      };
      const oppEvilChar = {
        id: "ec_opp_2",
        Name: "Evil Card",
        Type: "Evil Character",
        Alignment: "Evil",
        zone: ZONES.BATTLEFIELD,
        controllerId: "p2",
        ownerId: "p2",
      };
      const room = buildRoom({ p1Territory: [restrictedHero], battlefield: [ownGoodLeader, oppEvilChar] });

      // Symmetric ban blocks controller's own band, but does NOT block unrelated actions like discard
      expect(ProtectionService.isProtected(restrictedHero, ownGoodLeader, AST_ACTIONS.BAND, { room })).toBe(true);
      expect(ProtectionService.isProtected(restrictedHero, oppEvilChar, AST_ACTIONS.DISCARD, { room })).toBe(false);

      const bandEligible = TargetSelectionService.resolveEligibleTargets(
        room,
        room.state.players.get("p1"),
        { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, zone_owner: "controller", scope: ["territory"], target_type: "hero" },
        { room, sourceCard: ownGoodLeader, actionType: AST_ACTIONS.BAND }
      );
      expect(bandEligible.eligibleCardIds).toEqual([]);
    });

    test("ConditionEvaluator (zone_check/count_comparison) and look/reveal see protected cards unless explicitly protected from look/reveal", () => {
      const immuneHero = {
        id: "hero_immune_info",
        Name: "Immune Hero",
        Type: "Hero",
        Alignment: "Good",
        zone: ZONES.HAND,
        controllerId: "p1",
        ownerId: "p1",
        isImmune: true,
        isProtected: true,
        _protection: { all_cards: true },
      };
      const explicitLookProtectedHero = {
        id: "hero_no_look",
        Name: "Hidden Hero",
        Type: "Hero",
        Alignment: "Good",
        zone: ZONES.HAND,
        controllerId: "p1",
        ownerId: "p1",
        isProtected: true,
        _protection: {
          actions: [AST_ACTIONS.LOOK, AST_ACTIONS.REVEAL],
          card_sources: [{ zone_owner: "opponent", target_type: "card" }],
        },
      };
      const oppSource = {
        id: "opp_src_info",
        Name: "Evil Spy",
        Type: "Evil Character",
        Alignment: "Evil",
        zone: ZONES.BATTLEFIELD,
        controllerId: "p2",
        ownerId: "p2",
      };
      const room = buildRoom({ p1Hand: [immuneHero, explicitLookProtectedHero], battlefield: [oppSource] });
      const p2 = room.state.players.get("p2");

      // ConditionEvaluator zone_check & count_comparison see all protected cards
      const zoneCond = ConditionEvaluator.evaluate(
        [{ type: "zone_check", selector: { scope: ["hand"], zone_owner: "opponent", target_type: "hero" }, operator: ">=", value: 2 }],
        { room, player: p2, card: oppSource }
      );
      expect(zoneCond.valid).toBe(true);

      const countCond = ConditionEvaluator.evaluate(
        [{ type: "count_comparison", selector: { scope: ["hand"], zone_owner: "opponent", target_type: "hero" }, operator: "==", value: 2 }],
        { room, player: p2, card: oppSource }
      );
      expect(countCond.valid).toBe(true);

      // look and reveal see general immuneHero, but respect explicit look/reveal protection on explicitLookProtectedHero
      const lookEligible = TargetSelectionService.resolveEligibleTargets(
        room,
        p2,
        { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: ["hand"], zone_owner: "opponent", target_type: "hero" },
        { room, sourceCard: oppSource, actionType: AST_ACTIONS.LOOK }
      );
      expect(lookEligible.eligibleCardIds).toEqual([immuneHero.id]);

      const revealEligible = TargetSelectionService.resolveEligibleTargets(
        room,
        p2,
        { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: ["hand"], zone_owner: "opponent", target_type: "hero" },
        { room, sourceCard: oppSource, actionType: AST_ACTIONS.REVEAL }
      );
      expect(revealEligible.eligibleCardIds).toEqual([immuneHero.id]);
    });

    test("ProtectionStatusService keeps isProtected false in territory when protection only applies to battle-only sources (lone Heroes)", () => {
      const { ProtectionStatusService } = require("../src/services/ProtectionStatusService");
      const goliath = {
        id: "ec_goliath_fb",
        Name: "Goliath, Fear Bringer (1st Print - L)",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
        zone: ZONES.TERRITORY,
        controllerId: "p2",
        ownerId: "p2",
        isImmune: true,
        isProtected: true,
        _protection: {
          duration: "permanent",
          scope: ["in_play", "set_aside"],
          card_sources: [
            {
              target_type: "hero",
              alignment: "good",
              zone_owner: "both",
              scope: ["in_play", "set_aside"],
              state_filters: ["lone"],
            },
          ],
        },
      };
      const hero1 = { id: "h_lone_1", Name: "David", Type: "Hero", Alignment: "Good", IsCharacter: true, zone: ZONES.BATTLEFIELD, controllerId: "p1", ownerId: "p1" };
      const hero2 = { id: "h_lone_2", Name: "Jonathan", Type: "Hero", Alignment: "Good", IsCharacter: true, zone: ZONES.BATTLEFIELD, controllerId: "p1", ownerId: "p1" };

      // 1. In territory during Preparation phase (no battle) -> isProtected must be false
      const prepRoom = buildRoom({ p2Territory: [goliath] });
      prepRoom.state.currentPhase = PHASES.PREP;
      ProtectionStatusService.sync(prepRoom);
      expect(goliath.isProtected).toBe(false);

      // 2. In battle with 1 lone Hero -> isProtected becomes true
      goliath.zone = ZONES.BATTLEFIELD;
      const battleLoneRoom = buildRoom({ battlefield: [goliath, hero1] });
      battleLoneRoom.state.currentPhase = PHASES.BATTLE;
      ProtectionStatusService.sync(battleLoneRoom);
      expect(goliath.isProtected).toBe(true);

      // 3. Second Hero bands in (Heroes are no longer lone) -> isProtected becomes false
      battleLoneRoom.state.battlefield.push(hero2);
      battleLoneRoom.cardLookup.set(hero2.id, hero2);
      ProtectionStatusService.sync(battleLoneRoom);
      expect(goliath.isProtected).toBe(false);
    });

    test("Static protection aura enforces zone_owner, scope (off in battle, back on in territory), exclude_self, and Undo/Reapply (The Trusted Politicians 887105616)", () => {
      const { ProtectionStatusService } = require("../src/services/ProtectionStatusService");
      const { BattleService } = require("../src/services/BattleService");
      const { BattleState } = require("../src/state/BattleState");
      const { Card } = require("../src/state/Card");
      const { AbilityExecutionLedger } = require("../src/services/AbilityExecutionLedger");
      const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
      const { EffectMutationReapplier } = require("../src/ast/EffectMutationReapplier");
      const { AbilityLookup } = require("../src/ast/AbilityLookup");

      const ability = AbilityLookup.getCardLogic("887105616").sides.top.abilities[0];
      const effect = ability.effects[0];
      const mkCard = (props) => Object.assign(new Card(), props);

      const politicians = mkCard({
        id: "ec_politicians",
        templateId: "887105616",
        Name: "The Trusted Politicians",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Brown",
        IsCharacter: true,
        zone: ZONES.TERRITORY,
        controllerId: "p1",
        ownerId: "p1",
        originalOwnerId: "p1",
        isProtected: false,
      });
      const ownEc = mkCard({
        id: "ec_own_ally",
        Name: "Own Evil Ally",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Brown",
        IsCharacter: true,
        zone: ZONES.TERRITORY,
        controllerId: "p1",
        ownerId: "p1",
        originalOwnerId: "p1",
        isProtected: false,
      });
      const ownHandEvil = mkCard({
        id: "ee_own_hand",
        Name: "Own Hand Evil",
        Type: "EE",
        Alignment: "Evil",
        zone: ZONES.HAND,
        controllerId: "p1",
        ownerId: "p1",
        originalOwnerId: "p1",
        isProtected: false,
      });
      const oppEc = mkCard({
        id: "ec_opp_terr",
        Name: "Opponent Evil",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
        zone: ZONES.TERRITORY,
        controllerId: "p2",
        ownerId: "p2",
        originalOwnerId: "p2",
        isProtected: false,
      });
      const oppGoodSrc = mkCard({
        id: "hero_opp_src",
        Name: "Opponent Good Hero",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        zone: ZONES.BATTLEFIELD,
        controllerId: "p2",
        ownerId: "p2",
        originalOwnerId: "p2",
      });

      const room = buildRoom({
        p1Territory: [politicians, ownEc],
        p1Hand: [ownHandEvil],
        p2Territory: [oppEc],
        battlefield: [oppGoodSrc],
      });
      const p1 = room.state.players.get("p1");
      const p2 = room.state.players.get("p2");

      const res = ImmunityHandler.execute({
        room,
        player: p1,
        card: politicians,
        ability,
        effect,
        item: { id: "it_pol", cardId: politicians.id },
      });
      expect(res.success).toBe(true);
      AbilityExecutionLedger.recordExecution(room, {
        chronicleItemId: "it_pol",
        cardId: politicians.id,
        abilityId: ability.ability_id,
        ability,
        controllerId: p1.sessionId,
        snapshots: [res.snapshot],
      });
      ProtectionStatusService.sync(room);

      // Own evil card in territory IS protected; self (exclude_self) and opponent EC (zone_owner: controller) are NOT
      expect(ownEc.isProtected).toBe(true);
      expect(ProtectionService.isProtected(ownEc, oppGoodSrc, AST_ACTIONS.DISCARD, { room })).toBe(true);
      expect(politicians.isProtected).toBe(false);
      expect(ProtectionService.isProtected(politicians, oppGoodSrc, AST_ACTIONS.DISCARD, { room })).toBe(false);
      expect(oppEc.isProtected).toBe(false);
      expect(ProtectionService.isProtected(oppEc, oppGoodSrc, AST_ACTIONS.DISCARD, { room })).toBe(false);
      expect(ProtectionService.isProtected(ownHandEvil, oppGoodSrc, AST_ACTIONS.DISCARD, { room })).toBe(true);
      expect(ProtectionService.explainZoneProtection(room, p1, ZONES.TERRITORY, oppGoodSrc, AST_ACTIONS.DISCARD).protected).toBe(false);
      expect(ProtectionService.explainZoneProtection(room, p1, ZONES.HAND, oppGoodSrc, AST_ACTIONS.DISCARD).protected).toBe(true);
      expect(ProtectionService.explainZoneProtection(room, p2, ZONES.HAND, oppGoodSrc, AST_ACTIONS.DISCARD).protected).toBe(false);

      // Moving own EC from Territory to Battle disables territory-scoped protection
      p1.territory.splice(p1.territory.indexOf(ownEc), 1);
      ownEc.zone = ZONES.BATTLEFIELD;
      room.state.battlefield.push(ownEc);
      ProtectionStatusService.sync(room);
      expect(ownEc.isProtected).toBe(false);
      expect(ProtectionService.isProtected(ownEc, oppGoodSrc, AST_ACTIONS.DISCARD, { room })).toBe(false);

      // BattleService.reset returns surviving EC from Battle back to Territory and re-enables protection
      room.state.battle = new BattleState();
      BattleService.reset(room);
      const returnedOwnEc = room.cardLookup.get(ownEc.id);
      const returnedOppHero = room.cardLookup.get(oppGoodSrc.id);
      expect(returnedOwnEc.zone).toBe(ZONES.TERRITORY);
      expect(returnedOwnEc.isProtected).toBe(true);
      expect(ProtectionService.isProtected(returnedOwnEc, returnedOppHero, AST_ACTIONS.DISCARD, { room })).toBe(true);

      // Undo clears protection; Reapply restores it
      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      const rec = room.state._abilityExecutionLedger.entries[0];
      rec.steps.forEach((s) => { s.reverted = true; });
      ProtectionStatusService.sync(room);
      expect(returnedOwnEc.isProtected).toBe(false);
      expect(politicians._zoneProtection).toBeNull();

      rec.steps.forEach((s) => { s.reverted = false; });
      EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
      expect(returnedOwnEc.isProtected).toBe(true);
      expect(politicians.isProtected).toBe(false);
    });

    test("Timed immediate protection ('this_turn') survives source leaving play, expires on turn end, and supports Undo/Reapply (The Woman of Thebez [II] 1370339344)", () => {
      const { ProtectionStatusService } = require("../src/services/ProtectionStatusService");
      const { AbilityExecutionLedger } = require("../src/services/AbilityExecutionLedger");
      const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
      const { EffectMutationReapplier } = require("../src/ast/EffectMutationReapplier");
      const { AbilityLookup } = require("../src/ast/AbilityLookup");

      const ability = AbilityLookup.getCardLogic("1370339344").sides.top.abilities[0];
      const protectEffect = ability.effects[0];

      const woman = {
        id: "ec_woman",
        templateId: "1370339344",
        Name: "The Woman of Thebez [II]",
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
        zone: ZONES.BATTLEFIELD,
        controllerId: "p1",
        ownerId: "p1",
      };
      const ownLs = {
        id: "ls_own",
        Name: "Lost Soul",
        Type: "Lost Soul",
        Alignment: "Neutral",
        isLostSoul: true,
        zone: ZONES.LAND_OF_BONDAGE,
        controllerId: "p1",
        ownerId: "p1",
        isProtected: false,
      };
      const oppLs = {
        id: "ls_opp",
        Name: "Opponent Lost Soul",
        Type: "Lost Soul",
        Alignment: "Neutral",
        isLostSoul: true,
        zone: ZONES.LAND_OF_BONDAGE,
        controllerId: "p2",
        ownerId: "p2",
        isProtected: false,
      };
      const oppHero = {
        id: "h_rescuer",
        Name: "Rescuing Hero",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        zone: ZONES.BATTLEFIELD,
        controllerId: "p2",
        ownerId: "p2",
      };

      const room = buildRoom({ battlefield: [woman, oppHero] });
      const p1 = room.state.players.get("p1");
      const p2 = room.state.players.get("p2");
      p1[ZONES.LAND_OF_BONDAGE] = [ownLs];
      p2[ZONES.LAND_OF_BONDAGE] = [oppLs];
      p1[ZONES.DISCARD] = p1[ZONES.DISCARD] || [];
      p2[ZONES.DISCARD] = p2[ZONES.DISCARD] || [];
      room.cardLookup.set(ownLs.id, ownLs);
      room.cardLookup.set(oppLs.id, oppLs);

      const res = ImmunityHandler.execute({
        room,
        player: p1,
        card: woman,
        ability,
        effect: protectEffect,
        item: { id: "it_woman", cardId: woman.id },
      });
      expect(res.success).toBe(true);
      AbilityExecutionLedger.recordExecution(room, {
        chronicleItemId: "it_woman",
        cardId: woman.id,
        abilityId: ability.ability_id,
        ability,
        controllerId: p1.sessionId,
        snapshots: [res.snapshot],
      });
      ProtectionStatusService.sync(room);

      expect(ownLs.isProtected).toBe(true);
      expect(oppLs.isProtected).toBe(true);
      expect(ProtectionService.isProtected(ownLs, oppHero, AST_ACTIONS.RESCUE, { room })).toBe(true);

      // Source leaves play mid-turn -> 'this_turn' immediate protection remains active until turn end
      room.state.battlefield.splice(room.state.battlefield.indexOf(woman), 1);
      woman.zone = ZONES.DISCARD;
      p1.discard.push(woman);
      ProtectionStatusService.sync(room);
      expect(ownLs.isProtected).toBe(true);
      expect(ProtectionService.isProtected(ownLs, oppHero, AST_ACTIONS.RESCUE, { room })).toBe(true);

      // Undo reverts protection; Reapply restores it
      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      const rec = room.state._abilityExecutionLedger.entries[0];
      rec.steps.forEach((s) => { s.reverted = true; });
      ProtectionStatusService.sync(room);
      expect(ownLs.isProtected).toBe(false);
      expect(oppLs.isProtected).toBe(false);

      rec.steps.forEach((s) => { s.reverted = false; });
      EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
      expect(ownLs.isProtected).toBe(true);
      expect(oppLs.isProtected).toBe(true);

      // End of turn cleanly expires 'this_turn' protection
      ProtectionStatusService.onTurnEnd(room);
      expect(ownLs.isProtected).toBe(false);
      expect(oppLs.isProtected).toBe(false);
      expect(ownLs._protection).toBeNull();
      expect(ProtectionService.isProtected(ownLs, oppHero, AST_ACTIONS.RESCUE, { room })).toBe(false);
    });
  });
});

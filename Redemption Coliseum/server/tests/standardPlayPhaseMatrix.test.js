// server/tests/standardPlayPhaseMatrix.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { ChronicleItem } = require("../src/state/EffectChronicleState");
const { moveCard } = require("../src/services/cardService");
const { MoveCardCommand } = require("../src/commands/MoveCardCommand");
const { PlayLegalityHelper } = require("../src/ast/PlayLegalityHelper");
const { TerritoryPlayTriggerService } = require("../src/services/TerritoryPlayTriggerService");
const { MoveValidator } = require("../../shared/rules/MoveValidator");
const { PLAY_RULE_ERRORS } = require("../../shared/rules/MovementRules");
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");
const { CARD_TYPES, ALIGNMENTS } = require("../../shared/card-constants");

const ALL_PHASES = [
  PHASES.DRAW,
  PHASES.UPKEEP,
  PHASES.PREP,
  PHASES.BATTLE,
  PHASES.DISCARD,
];

function createFixture({ phase = PHASES.PREP, activePlayer = "p1", isArenaMode = false } = {}) {
  const state = new RoomState();
  state.currentPhase = phase;
  state.activePlayer = activePlayer;
  state.isArenaMode = isArenaMode;
  state.round = 2;

  const p1 = Object.assign(new PlayerState(), { sessionId: "p1", name: "Alice" });
  const p2 = Object.assign(new PlayerState(), { sessionId: "p2", name: "Bob" });
  state.players.set("p1", p1);
  state.players.set("p2", p2);

  const cardLookup = new Map();
  const toasts = [];
  const failed = [];
  const makeClient = (sessionId) => ({
    sessionId,
    send: (type, payload) => {
      if (type === "gameToast") toasts.push(payload);
      if (type === "cardMoveFailed") failed.push(payload);
    },
  });

  const room = {
    state,
    cardLookup,
    clients: [makeClient("p1"), makeClient("p2")],
    broadcastGameLog: jest.fn(),
    broadcast: jest.fn(),
  };

  function addCard(owner, zone, props) {
    const card = Object.assign(new Card(), {
      controllerId: owner.sessionId,
      originalOwnerId: owner.sessionId,
      zone,
      ...props,
    });
    cardLookup.set(card.id, card);
    if (zone === ZONES.BATTLEFIELD) {
      state.battlefield.push(card);
    } else {
      owner[zone].push(card);
    }
    return card;
  }

  return { state, p1, p2, cardLookup, room, makeClient, toasts, failed, addCard };
}

function makeCardSpecs() {
  return {
    hero: {
      id: "c_hero",
      Name: "David",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
      Brigade: "Gold",
      Class: "Warrior",
      IsCharacter: true,
    },
    ec: {
      id: "c_ec",
      Name: "Goliath",
      Type: CARD_TYPES.EC,
      Alignment: ALIGNMENTS.EVIL,
      Brigade: "Black",
      Class: "Warrior",
      IsCharacter: true,
    },
    artifact: {
      id: "c_art",
      Name: "Ark of the Covenant",
      Type: CARD_TYPES.ARTIFACT,
      Alignment: ALIGNMENTS.GOOD,
    },
    covenant: {
      id: "c_cov",
      Name: "Abrahamic Covenant",
      Type: "Covenant",
      Alignment: ALIGNMENTS.GOOD,
      Brigade: "Gold",
      IsEnhancement: true,
    },
    curse: {
      id: "c_curse",
      Name: "Curse of Ham",
      Type: "Curse",
      Alignment: ALIGNMENTS.EVIL,
      Brigade: "Black",
      IsEnhancement: true,
    },
    fortress: {
      id: "c_fort",
      Name: "Jerusalem Tower",
      Type: CARD_TYPES.FORTRESS,
      Alignment: ALIGNMENTS.GOOD,
    },
    site: {
      id: "c_site",
      Name: "Babylon",
      Type: CARD_TYPES.SITE,
      Alignment: ALIGNMENTS.EVIL,
      Brigade: "Black",
    },
    tcEnh: {
      id: "c_tc_enh",
      Name: "Gathering of Israel",
      Type: CARD_TYPES.GE,
      Alignment: ALIGNMENTS.GOOD,
      Brigade: "Gold",
      Class: "Territory",
      IsEnhancement: true,
    },
    weaponEnh: {
      id: "c_wpn_enh",
      Name: "David's Sling",
      Type: CARD_TYPES.GE,
      Alignment: ALIGNMENTS.GOOD,
      Brigade: "Gold",
      Class: "Weapon",
      IsEnhancement: true,
    },
    normalEnh: {
      id: "c_norm_enh",
      Name: "Faithful Charge",
      Type: CARD_TYPES.GE,
      Alignment: ALIGNMENTS.GOOD,
      Brigade: "Gold",
      IsEnhancement: true,
    },
    evilEnh: {
      id: "c_evil_enh",
      Name: "Dark Ambush",
      Type: CARD_TYPES.EE,
      Alignment: ALIGNMENTS.EVIL,
      Brigade: "Black",
      IsEnhancement: true,
    },
    dominant: {
      id: "c_dom",
      Name: "Son of God",
      Type: CARD_TYPES.DOMINANT,
      Alignment: ALIGNMENTS.GOOD,
    },
    lostSoul: {
      id: "c_ls",
      Name: "Lost Soul",
      Type: CARD_TYPES.LOST_SOUL,
    },
  };
}

describe("Standard-Mode Hand Play Phase Matrix (REG v11.1.0 & 5th Ed. Rulebook)", () => {
  describe("1. Draw & Upkeep Phases — strict lock except Dominants & Lost Souls", () => {
    const lockedTypes = [
      ["Hero", "hero", ZONES.TERRITORY],
      ["Evil Character", "ec", ZONES.TERRITORY],
      ["Artifact", "artifact", ZONES.ARTIFACT],
      ["Covenant", "covenant", ZONES.ARTIFACT],
      ["Curse", "curse", ZONES.ARTIFACT],
      ["Fortress", "fortress", ZONES.TERRITORY],
      ["Site (territory)", "site", ZONES.TERRITORY],
      ["Site (land_of_bondage)", "site", ZONES.LAND_OF_BONDAGE],
      ["Territory-Class Enhancement", "tcEnh", ZONES.TERRITORY],
      ["Weapon-Class Enhancement", "weaponEnh", ZONES.TERRITORY],
      ["Normal Enhancement (territory)", "normalEnh", ZONES.TERRITORY],
      ["Normal Enhancement (battlefield)", "normalEnh", ZONES.BATTLEFIELD],
    ];

    for (const phase of [PHASES.DRAW, PHASES.UPKEEP]) {
      test.each(lockedTypes)(
        `blocks %s in ${phase} phase with DRAW_UPKEEP_RESTRICTED error`,
        (_label, specKey, toZone) => {
          const { state, p1, cardLookup, addCard } = createFixture({ phase, activePlayer: "p1" });
          const specs = makeCardSpecs();
          // Seed matching Warrior so TC/Weapon would pass if phase were open
          addCard(p1, ZONES.TERRITORY, {
            id: "seed_warrior",
            Name: "Joshua",
            Type: CARD_TYPES.HERO,
            Alignment: ALIGNMENTS.GOOD,
            Brigade: "Gold",
            Class: "Warrior",
            IsCharacter: true,
          });
          const card = addCard(p1, ZONES.HAND, specs[specKey]);
          const res = moveCard(p1, state, cardLookup, ZONES.HAND, toZone, card.id, 1, null, "", "", {
            actingPlayerId: "p1",
          });
          expect(res.movedCards).toHaveLength(0);
          expect(res.error).toBe(PLAY_RULE_ERRORS.DRAW_UPKEEP_RESTRICTED);
        }
      );

      test(`allows Dominant (to territory) and Lost Soul (to own land_of_bondage) in ${phase} phase`, () => {
        const { state, p1, cardLookup, addCard } = createFixture({ phase, activePlayer: "p1" });
        const specs = makeCardSpecs();
        const dom = addCard(p1, ZONES.HAND, specs.dominant);
        const ls = addCard(p1, ZONES.HAND, specs.lostSoul);

        const domRes = moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, dom.id, 1, null, "", "", {
          actingPlayerId: "p1",
        });
        expect(domRes.movedCards).toHaveLength(1);
        expect(dom.zone).toBe(ZONES.TERRITORY);

        const lsRes = moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.LAND_OF_BONDAGE, ls.id, 1, null, "", "", {
          actingPlayerId: "p1",
        });
        expect(lsRes.movedCards).toHaveLength(1);
        expect(ls.zone).toBe(ZONES.LAND_OF_BONDAGE);
      });
    }
  });

  describe("2. Preparation & Discard Phases (own turn vs opponent turn)", () => {
    for (const phase of [PHASES.PREP, PHASES.DISCARD]) {
      test(`allows valid destination plays during own ${phase} phase`, () => {
        const { state, p1, cardLookup, addCard } = createFixture({ phase, activePlayer: "p1" });
        const specs = makeCardSpecs();
        const hero = addCard(p1, ZONES.HAND, specs.hero);
        const ec = addCard(p1, ZONES.HAND, specs.ec);
        const artifact = addCard(p1, ZONES.HAND, specs.artifact);
        const covenant = addCard(p1, ZONES.HAND, specs.covenant);
        const curse = addCard(p1, ZONES.HAND, specs.curse);
        const fortress = addCard(p1, ZONES.HAND, specs.fortress);
        const site = addCard(p1, ZONES.HAND, specs.site);
        const tcEnh = addCard(p1, ZONES.HAND, specs.tcEnh);
        const weaponEnh = addCard(p1, ZONES.HAND, specs.weaponEnh);

        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, hero.id).movedCards).toHaveLength(1);
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, ec.id).movedCards).toHaveLength(1);
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, fortress.id).movedCards).toHaveLength(1);
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, site.id).movedCards).toHaveLength(1);

        // Artifacts, Covenants, Curses preserve player's orientation (face-up by default; face-down if toggled in hand)
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.ARTIFACT, artifact.id).movedCards).toHaveLength(1);
        expect(artifact.isFaceDown).toBe(false);
        expect(artifact.isFaceUp).toBe(true);
        covenant.isFaceDown = true;
        covenant.isFaceUp = false;
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.ARTIFACT, covenant.id).movedCards).toHaveLength(1);
        expect(covenant.isFaceDown).toBe(true);
        expect(covenant.isFaceUp).toBe(false);
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.ARTIFACT, curse.id).movedCards).toHaveLength(1);
        expect(curse.isFaceDown).toBe(false);
        expect(curse.isFaceUp).toBe(true);

        // TC Enh & Weapon Enh allowed with matching Gold Warrior Hero in territory
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, tcEnh.id).movedCards).toHaveLength(1);
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, weaponEnh.id).movedCards).toHaveLength(1);
      });

      test(`blocks invalid destinations and normal Enhancements in own ${phase} phase`, () => {
        const { state, p1, cardLookup, addCard } = createFixture({ phase, activePlayer: "p1" });
        const specs = makeCardSpecs();
        const hero = addCard(p1, ZONES.HAND, specs.hero);
        const artifact = addCard(p1, ZONES.HAND, specs.artifact);
        const covenant = addCard(p1, ZONES.HAND, specs.covenant);
        const curse = addCard(p1, ZONES.HAND, specs.curse);
        const site = addCard(p1, ZONES.HAND, specs.site);
        const fortress = addCard(p1, ZONES.HAND, specs.fortress);
        const normalEnh = addCard(p1, ZONES.HAND, specs.normalEnh);
        const dominant = addCard(p1, ZONES.HAND, specs.dominant);

        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.ARTIFACT, hero.id).error).toBe(
          PLAY_RULE_ERRORS.ONLY_ARTIFACTS_IN_ARTIFACT_PILE
        );
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.ARTIFACT, fortress.id).error).toBe(
          PLAY_RULE_ERRORS.ONLY_ARTIFACTS_IN_ARTIFACT_PILE
        );
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.ARTIFACT, dominant.id).error).toBe(
          PLAY_RULE_ERRORS.ONLY_ARTIFACTS_IN_ARTIFACT_PILE
        );
        // Artifacts, Covenants, Curses dropped onto own Territory redirect cleanly to Artifact pile
        const movedArtifact = moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, artifact.id);
        expect(movedArtifact.movedCards).toHaveLength(1);
        expect(artifact.zone).toBe(ZONES.ARTIFACT);
        expect(artifact.isFaceDown).toBe(false);
        expect(artifact.isFaceUp).toBe(true);
        covenant.isFaceDown = true;
        covenant.isFaceUp = false;
        const movedCov = moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, covenant.id);
        expect(movedCov.movedCards).toHaveLength(1);
        expect(covenant.zone).toBe(ZONES.ARTIFACT);
        expect(covenant.isFaceDown).toBe(true);
        expect(covenant.isFaceUp).toBe(false);
        const movedCurse = moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, curse.id);
        expect(movedCurse.movedCards).toHaveLength(1);
        expect(curse.zone).toBe(ZONES.ARTIFACT);
        expect(curse.isFaceDown).toBe(false);
        expect(curse.isFaceUp).toBe(true);
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.LAND_OF_BONDAGE, site.id).error).toBe(
          PLAY_RULE_ERRORS.SITE_TERRITORY_ONLY
        );
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, normalEnh.id).error).toBe(
          PLAY_RULE_ERRORS.ENHANCEMENT_BATTLE_ONLY
        );
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, normalEnh.id).error).toBe(
          PLAY_RULE_ERRORS.ONLY_IN_BATTLE
        );
      });

      test(`enforces Warrior requirement for Weapon-Class Enh and matching char + 1/turn for TC Enh in ${phase}`, () => {
        const { state, p1, cardLookup, addCard } = createFixture({ phase, activePlayer: "p1" });
        const specs = makeCardSpecs();
        const nonWarriorHero = addCard(p1, ZONES.TERRITORY, {
          id: "h_non_war",
          Name: "Moses",
          Type: CARD_TYPES.HERO,
          Alignment: ALIGNMENTS.GOOD,
          Brigade: "Gold",
          Class: "",
          IsCharacter: true,
        });
        expect(nonWarriorHero.zone).toBe(ZONES.TERRITORY);

        const weaponEnh = addCard(p1, ZONES.HAND, specs.weaponEnh);
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, weaponEnh.id).error).toBe(
          PLAY_RULE_ERRORS.WEAPON_ENH_REQUIRES_WARRIOR
        );

        const tcEnh1 = addCard(p1, ZONES.HAND, { ...specs.tcEnh, id: "tc_1" });
        const tcEnh2 = addCard(p1, ZONES.HAND, { ...specs.tcEnh, id: "tc_2" });
        const warrior = addCard(p1, ZONES.TERRITORY, {
          id: "h_war",
          Name: "Joshua",
          Type: CARD_TYPES.HERO,
          Alignment: ALIGNMENTS.GOOD,
          Brigade: "Gold",
          Class: "Warrior",
          IsCharacter: true,
        });
        expect(warrior.zone).toBe(ZONES.TERRITORY);

        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, weaponEnh.id).movedCards).toHaveLength(1);
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, tcEnh1.id).movedCards).toHaveLength(1);
        state._turnPlayedTerritoryEnhancements = { p1: 1 };
        expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, tcEnh2.id).error).toBe(
          PLAY_RULE_ERRORS.TERRITORY_ENH_LIMIT
        );
      });

      test(`blocks non-Dominant/non-Lost-Soul plays during opponent's ${phase} phase`, () => {
        const { state, p2, cardLookup, addCard } = createFixture({ phase, activePlayer: "p1" });
        const specs = makeCardSpecs();
        const hero = addCard(p2, ZONES.HAND, specs.hero);
        const artifact = addCard(p2, ZONES.HAND, specs.artifact);
        const fortress = addCard(p2, ZONES.HAND, specs.fortress);
        const site = addCard(p2, ZONES.HAND, specs.site);

        expect(moveCard(p2, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, hero.id).error).toBe(
          PLAY_RULE_ERRORS.PREP_DISCARD_ONLY
        );
        expect(moveCard(p2, state, cardLookup, ZONES.HAND, ZONES.ARTIFACT, artifact.id).error).toBe(
          PLAY_RULE_ERRORS.PREP_DISCARD_ONLY
        );
        expect(moveCard(p2, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, fortress.id).error).toBe(
          PLAY_RULE_ERRORS.PREP_DISCARD_ONLY
        );
        expect(moveCard(p2, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, site.id).error).toBe(
          PLAY_RULE_ERRORS.PREP_DISCARD_ONLY
        );
      });
    }

    test("Weapon-Class Enhancement does NOT trigger territory play activation (activates only on battle entry)", () => {
      const weaponCard = Object.assign(new Card(), {
        id: "wpn_no_act",
        Name: "David's Sling",
        Type: CARD_TYPES.GE,
        Alignment: ALIGNMENTS.GOOD,
        Brigade: "Gold",
        Class: "Weapon",
        IsEnhancement: true,
        zone: ZONES.TERRITORY,
      });
      const perms = TerritoryPlayTriggerService._getActivationPermissions(weaponCard, { toZone: ZONES.TERRITORY });
      expect(perms.immediate).toBe(false);
      expect(perms.onPlay).toBe(false);
      expect(perms.onPutInPlay).toBe(false);
      expect(perms.onPlayed).toBe(false);

      const tcCard = Object.assign(new Card(), {
        id: "tc_act",
        Name: "Gathering",
        Type: CARD_TYPES.GE,
        Alignment: ALIGNMENTS.GOOD,
        Brigade: "Gold",
        Class: "Territory",
        IsEnhancement: true,
        zone: ZONES.TERRITORY,
      });
      const tcPerms = TerritoryPlayTriggerService._getActivationPermissions(tcCard, { toZone: ZONES.TERRITORY });
      expect(tcPerms.immediate).toBe(true);
      expect(tcPerms.onPlay).toBe(true);
    });
  });

  describe("3. Battle Phase — permanents locked, Enhancements (incl. Covenant/Curse/TC/Weapon) allowed with Initiative", () => {
    test("blocks Artifacts, Fortresses, Sites from hand in Battle Phase (to territory, artifact, or battlefield)", () => {
      const { state, p1, cardLookup, addCard } = createFixture({ phase: PHASES.BATTLE, activePlayer: "p1" });
      const specs = makeCardSpecs();
      const artifact = addCard(p1, ZONES.HAND, specs.artifact);
      const fortress = addCard(p1, ZONES.HAND, specs.fortress);
      const site = addCard(p1, ZONES.HAND, specs.site);

      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.ARTIFACT, artifact.id).error).toBe(
        PLAY_RULE_ERRORS.BATTLE_PERMANENT_BLOCKED
      );
      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, artifact.id).error).toBe(
        PLAY_RULE_ERRORS.BATTLE_PERMANENT_BLOCKED
      );
      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, artifact.id).error).toBe(
        PLAY_RULE_ERRORS.BATTLE_PERMANENT_BLOCKED
      );
      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, fortress.id).error).toBe(
        PLAY_RULE_ERRORS.BATTLE_PERMANENT_BLOCKED
      );
      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, fortress.id).error).toBe(
        PLAY_RULE_ERRORS.BATTLE_PERMANENT_BLOCKED
      );
      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, site.id).error).toBe(
        PLAY_RULE_ERRORS.BATTLE_PERMANENT_BLOCKED
      );
      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, site.id).error).toBe(
        PLAY_RULE_ERRORS.BATTLE_PERMANENT_BLOCKED
      );
    });

    test("blocks Covenants/Curses to Artifact/Territory during Battle, allows them as Enhancements on Battlefield with Initiative", () => {
      const { state, p1, p2, cardLookup, addCard } = createFixture({ phase: PHASES.BATTLE, activePlayer: "p1" });
      const specs = makeCardSpecs();
      addCard(p1, ZONES.BATTLEFIELD, { ...specs.hero, id: "bf_hero" });
      addCard(p2, ZONES.BATTLEFIELD, { ...specs.ec, id: "bf_ec" });

      const cov = addCard(p1, ZONES.HAND, specs.covenant);
      const curse = addCard(p2, ZONES.HAND, specs.curse);

      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.ARTIFACT, cov.id).error).toBe(
        PLAY_RULE_ERRORS.PREP_DISCARD_ONLY
      );
      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, cov.id).error).toBe(
        PLAY_RULE_ERRORS.PREP_DISCARD_ONLY
      );

      state.battle.initiativePlayerId = "p1";
      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, cov.id).movedCards).toHaveLength(1);

      state.battle.initiativePlayerId = "p2";
      expect(moveCard(p2, state, cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, curse.id).movedCards).toHaveLength(1);
    });

    test("allows Territory-Class & Weapon-Class Enhancements as regular Enhancements in Battle (REG L4768)", () => {
      const { state, p1, p2, cardLookup, addCard } = createFixture({ phase: PHASES.BATTLE, activePlayer: "p1" });
      const specs = makeCardSpecs();
      addCard(p1, ZONES.BATTLEFIELD, { ...specs.hero, id: "bf_hero" });
      addCard(p2, ZONES.BATTLEFIELD, { ...specs.ec, id: "bf_ec" });
      state.battle.initiativePlayerId = "p1";

      const tcEnh = addCard(p1, ZONES.HAND, specs.tcEnh);
      const wpnEnh = addCard(p1, ZONES.HAND, specs.weaponEnh);

      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, tcEnh.id).error).toBe(
        PLAY_RULE_ERRORS.PREP_DISCARD_ONLY
      );
      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, tcEnh.id).movedCards).toHaveLength(1);
      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, wpnEnh.id).movedCards).toHaveLength(1);
    });

    test("enforces attacker/defender roles for Heroes & Evil Characters in Battle", () => {
      const { state, p1, p2, cardLookup, addCard } = createFixture({ phase: PHASES.BATTLE, activePlayer: "p1" });
      const specs = makeCardSpecs();
      const ecAttacker = addCard(p1, ZONES.HAND, { ...specs.ec, id: "ec_p1" });
      const heroDefender = addCard(p2, ZONES.HAND, { ...specs.hero, id: "h_p2" });
      const heroAttacker = addCard(p1, ZONES.HAND, { ...specs.hero, id: "h_p1" });
      const ecDefender = addCard(p2, ZONES.HAND, { ...specs.ec, id: "ec_p2" });

      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, ecAttacker.id).error).toBe(
        "Evil cards cannot attack!"
      );
      expect(moveCard(p2, state, cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, heroDefender.id).error).toBe(
        "Good cards cannot block!"
      );
      expect(moveCard(p2, state, cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, ecDefender.id).error).toBe(
        "No Hero in battle to block!"
      );
      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, heroAttacker.id).movedCards).toHaveLength(1);
      expect(moveCard(p2, state, cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, ecDefender.id).movedCards).toHaveLength(1);
    });
  });

  describe("4. Dominant Rules — all 5 phases, either turn, blocked while Chronicle active", () => {
    test.each(ALL_PHASES)("Dominant is playable on BOTH own and opponent's turn in %s phase when idle", (phase) => {
      const own = createFixture({ phase, activePlayer: "p1" });
      const opp = createFixture({ phase, activePlayer: "p1" });
      const specs = makeCardSpecs();

      const domOwn = own.addCard(own.p1, ZONES.HAND, specs.dominant);
      expect(moveCard(own.p1, own.state, own.cardLookup, ZONES.HAND, ZONES.TERRITORY, domOwn.id).movedCards).toHaveLength(1);

      const domOpp = opp.addCard(opp.p2, ZONES.HAND, { ...specs.dominant, id: "c_dom_p2" });
      expect(moveCard(opp.p2, opp.state, opp.cardLookup, ZONES.HAND, ZONES.TERRITORY, domOpp.id).movedCards).toHaveLength(1);
    });

    test.each(ALL_PHASES)("Dominant is blocked in %s phase while Chronicle has pending or resolving ability", (phase) => {
      const { state, p1, cardLookup, addCard } = createFixture({ phase, activePlayer: "p1" });
      const specs = makeCardSpecs();
      const dom = addCard(p1, ZONES.HAND, specs.dominant);

      state.effectChronicle.items.push(
        new ChronicleItem({ id: "pending_1", cardId: "other", controllerId: "p1", isOptional: false })
      );
      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, dom.id).error).toBe(
        "Abilities must resolve first!"
      );

      state.effectChronicle.items.length = 0;
      state.effectChronicle.isResolving = true;
      expect(moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.TERRITORY, dom.id).error).toBe(
        "Abilities must resolve first!"
      );
    });

    test("MoveCardCommand redirects Dominant dropped on Battlefield to Territory in idle Battle", () => {
      const { room, p1, makeClient, addCard } = createFixture({ phase: PHASES.BATTLE, activePlayer: "p1" });
      const dom = addCard(p1, ZONES.HAND, makeCardSpecs().dominant);
      const cmd = new MoveCardCommand(room, makeClient("p1"));
      cmd.execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: dom.id });
      expect(room.cardLookup.get(dom.id).zone).toBe(ZONES.TERRITORY);
    });
  });

  describe("5. Lost Soul, PlayLegalityHelper & Arena Bypass", () => {
    test.each(ALL_PHASES)("Lost Soul may move from hand to own Land of Bondage in %s phase even when Chronicle is busy", (phase) => {
      const { state, p1, cardLookup, addCard } = createFixture({ phase, activePlayer: "p1" });
      const ls = addCard(p1, ZONES.HAND, makeCardSpecs().lostSoul);
      state.effectChronicle.isResolving = true;
      const res = moveCard(p1, state, cardLookup, ZONES.HAND, ZONES.LAND_OF_BONDAGE, ls.id, 1, null, "", "", {
        actingPlayerId: "p1",
      });
      expect(res.movedCards).toHaveLength(1);
      expect(ls.zone).toBe(ZONES.LAND_OF_BONDAGE);
    });

    test("PlayLegalityHelper enforces matrix when isManualPlay=true while leaving effect plays open", () => {
      const { room, p1, addCard } = createFixture({ phase: PHASES.DRAW, activePlayer: "p1" });
      const hero = addCard(p1, ZONES.HAND, makeCardSpecs().hero);

      expect(
        PlayLegalityHelper.validatePlayLegality(hero, ZONES.TERRITORY, room, p1, {
          fromZone: ZONES.HAND,
          isManualPlay: true,
        })
      ).toEqual({ valid: false, reason: PLAY_RULE_ERRORS.DRAW_UPKEEP_RESTRICTED });

      expect(
        PlayLegalityHelper.validatePlayLegality(hero, ZONES.TERRITORY, room, p1, {
          fromZone: ZONES.HAND,
          isManualPlay: false,
        }).valid
      ).toBe(true);
    });

    test("MoveValidator bypasses phase locks in Arena Mode", () => {
      const { state, p1, addCard } = createFixture({ phase: PHASES.DRAW, activePlayer: "p2", isArenaMode: true });
      const artifact = addCard(p1, ZONES.HAND, makeCardSpecs().artifact);
      expect(
        MoveValidator.validate({
          card: artifact,
          state,
          cardControllerId: "p1",
          targetPlayerId: "p1",
          fromZone: ZONES.HAND,
          toZone: ZONES.TERRITORY,
          options: { actingPlayerId: "p1" },
        }).valid
      ).toBe(true);
    });

    test("UpdateCardStateCommand allows own face-down flip in hand, territory, and artifact anytime with Undo", () => {
      const { UpdateCardStateCommand } = require("../src/commands/UpdateCardStateCommand");
      const { room, p1, p2, makeClient, addCard } = createFixture({ phase: PHASES.BATTLE, activePlayer: "p2" });
      const handCard = addCard(p1, ZONES.HAND, { ...makeCardSpecs().artifact, id: "flip_hand", isFaceUp: true, isFaceDown: false });
      const terrCard = addCard(p1, ZONES.TERRITORY, { ...makeCardSpecs().hero, id: "flip_terr", isFaceUp: true, isFaceDown: false });
      const artCard = addCard(p1, ZONES.ARTIFACT, { ...makeCardSpecs().covenant, id: "flip_art", isFaceUp: true, isFaceDown: false });
      const oppCard = addCard(p2, ZONES.TERRITORY, { ...makeCardSpecs().hero, id: "flip_opp", isFaceUp: true, isFaceDown: false });
      const c1 = makeClient("p1");

      for (const card of [handCard, terrCard, artCard]) {
        const cmd = new UpdateCardStateCommand(room, c1);
        cmd.execute({ cardId: card.id, updates: { isFaceDown: true } });
        expect(cmd.canUndo).toBe(true);
        expect(card.isFaceDown).toBe(true);
        if (card.zone === ZONES.ARTIFACT) {
          expect(card.isFaceUp).toBe(false);
        }
        cmd.undo();
        expect(card.isFaceDown).toBe(false);
        if (card.zone === ZONES.ARTIFACT) {
          expect(card.isFaceUp).toBe(true);
        }
      }

      // Opponent card toggle must remain blocked in Standard Mode
      const oppCmd = new UpdateCardStateCommand(room, c1);
      oppCmd.execute({ cardId: oppCard.id, updates: { isFaceDown: true } });
      expect(oppCmd.canUndo).toBe(false);
      expect(oppCard.isFaceDown).toBe(false);
    });

    test.each([PHASES.PREP, PHASES.DISCARD])(
      "MoveCardCommand redirects Artifact and Covenant/Curse drops from hand to own Territory into ZONES.ARTIFACT in %s",
      (phase) => {
        const { room, p1, makeClient, addCard } = createFixture({ phase, activePlayer: "p1" });
        const specs = makeCardSpecs();
        const artifact = addCard(p1, ZONES.HAND, { ...specs.artifact, id: `art_${phase}`, isFaceUp: true, isFaceDown: false });
        const covenant = addCard(p1, ZONES.HAND, { ...specs.covenant, id: `cov_${phase}`, isFaceUp: false, isFaceDown: true });
        const c1 = makeClient("p1");

        const cmdArt = new MoveCardCommand(room, c1);
        cmdArt.execute({
          from: ZONES.HAND,
          to: ZONES.TERRITORY,
          cardId: artifact.id,
          coords: { targetPlayerId: "p1" },
        });
        expect(cmdArt.canUndo).toBe(true);
        expect(artifact.zone).toBe(ZONES.ARTIFACT);
        expect(artifact.isFaceUp).toBe(true);
        expect(artifact.isFaceDown).toBe(false);

        const cmdCov = new MoveCardCommand(room, c1);
        cmdCov.execute({
          from: ZONES.HAND,
          to: ZONES.TERRITORY,
          cardId: covenant.id,
          coords: { targetPlayerId: "p1" },
        });
        expect(cmdCov.canUndo).toBe(true);
        expect(covenant.zone).toBe(ZONES.ARTIFACT);
        expect(covenant.isFaceUp).toBe(false);
        expect(covenant.isFaceDown).toBe(true);
      }
    );

    test("MoveCardCommand redirects Artifact drop from hand to own Territory in Arena Mode", () => {
      const { room, p1, makeClient, addCard } = createFixture({ phase: PHASES.BATTLE, activePlayer: "p2", isArenaMode: true });
      const artifact = addCard(p1, ZONES.HAND, { ...makeCardSpecs().artifact, id: "art_arena" });
      const c1 = makeClient("p1");

      const cmd = new MoveCardCommand(room, c1);
      cmd.execute({
        from: ZONES.HAND,
        to: ZONES.TERRITORY,
        cardId: artifact.id,
        coords: { targetPlayerId: "p1" },
      });
      expect(cmd.canUndo).toBe(true);
      expect(artifact.zone).toBe(ZONES.ARTIFACT);
    });

    test("PlayLegalityHelper redirects manual Artifact/Covenant hand-to-territory check to ZONES.ARTIFACT", () => {
      const { PlayLegalityHelper } = require("../src/ast/PlayLegalityHelper");
      const { room, p1, addCard } = createFixture({ phase: PHASES.PREP, activePlayer: "p1" });
      const covenant = addCard(p1, ZONES.HAND, { ...makeCardSpecs().covenant, id: "cov_legal" });
      const res = PlayLegalityHelper.validatePlayLegality(covenant, ZONES.TERRITORY, room, p1, {
        fromZone: ZONES.HAND,
        isManualPlay: true,
        targetPlayerId: "p1",
      });
      expect(res.valid).toBe(true);
    });

    test("MoveCardCommand blocks manual deck-to-hand draw in Standard Mode in all phases, allows in Arena Mode", () => {
      for (const phase of ALL_PHASES) {
        const { room, p1, makeClient, toasts, addCard } = createFixture({ phase, activePlayer: "p1", round: 2 });
        addCard(p1, ZONES.DECK, { ...makeCardSpecs().hero, id: `deck_${phase}` });
        const c1 = makeClient("p1");
        const cmd = new MoveCardCommand(room, c1);
        cmd.execute({ from: ZONES.DECK, to: ZONES.HAND, index: 0 });
        expect(cmd.canUndo).toBe(false);
        expect(p1[ZONES.HAND]).toHaveLength(0);
        expect(p1[ZONES.DECK]).toHaveLength(1);
        expect(toasts).toContainEqual(
          expect.objectContaining({
            message: PLAY_RULE_ERRORS.MANUAL_DRAW_ARENA_ONLY,
            type: "warning",
          })
        );
      }

      const arena = createFixture({ phase: PHASES.PREP, activePlayer: "p1", round: 1, isArenaMode: true });
      arena.addCard(arena.p1, ZONES.DECK, { ...makeCardSpecs().hero, id: "deck_arena" });
      const arenaClient = arena.makeClient("p1");
      const arenaCmd = new MoveCardCommand(arena.room, arenaClient);
      arenaCmd.execute({ from: ZONES.DECK, to: ZONES.HAND, index: 0 });
      expect(arenaCmd.canUndo).toBe(true);
      expect(arena.p1[ZONES.HAND]).toHaveLength(1);
      expect(arena.p1[ZONES.DECK]).toHaveLength(0);
    });
  });

  describe("6. Sites Entering Battle from Territory (REG v11.1.0 Sites)", () => {
    test("allows attacking player with a Hero in battle to move an unoccupied Site from territory to battlefield, returns it on BattleService.reset, and supports Undo", () => {
      const { BattleService } = require("../src/services/BattleService");
      const { room, state, p1, p2, makeClient, addCard } = createFixture({ phase: PHASES.BATTLE, activePlayer: "p1" });
      const c1 = makeClient("p1");
      const site = addCard(p1, ZONES.TERRITORY, {
        id: "site_eote",
        Name: "The Ends of the Earth",
        Type: CARD_TYPES.SITE,
        Alignment: ALIGNMENTS.NEUTRAL,
        Brigade: "Multi",
      });

      // Blocked without a Hero in battle
      const blockedCmd = new MoveCardCommand(room, c1);
      blockedCmd.execute({ from: ZONES.TERRITORY, to: ZONES.BATTLEFIELD, cardId: site.id });
      expect(site.zone).toBe(ZONES.TERRITORY);
      expect(blockedCmd.canUndo).toBe(false);

      // Blocked when occupied by an attached Lost Soul
      const hero = addCard(p1, ZONES.BATTLEFIELD, { ...makeCardSpecs().hero, id: "h_site_att" });
      const ls = addCard(p2, ZONES.LAND_OF_BONDAGE, { ...makeCardSpecs().lostSoul, id: "ls_occ", attachedTo: site.id });
      const occCmd = new MoveCardCommand(room, c1);
      occCmd.execute({ from: ZONES.TERRITORY, to: ZONES.BATTLEFIELD, cardId: site.id });
      expect(site.zone).toBe(ZONES.TERRITORY);
      expect(occCmd.canUndo).toBe(false);

      // Unoccupy site -> allowed even without explicit initiative because attacker controls a Hero in battle
      ls.attachedTo = null;
      state.battle.initiativePlayerId = "";
      const enterCmd = new MoveCardCommand(room, c1);
      enterCmd.execute({ from: ZONES.TERRITORY, to: ZONES.BATTLEFIELD, cardId: site.id });
      expect(enterCmd.canUndo).toBe(true);
      expect(site.zone).toBe(ZONES.BATTLEFIELD);
      expect(hero.zone).toBe(ZONES.BATTLEFIELD);

      // Undo returns Site to territory
      enterCmd.undo();
      expect(room.cardLookup.get(site.id).zone).toBe(ZONES.TERRITORY);

      // Re-enter and end battle via BattleService.reset -> Site returns to territory (NOT discard)
      const enterAgainCmd = new MoveCardCommand(room, c1);
      enterAgainCmd.execute({ from: ZONES.TERRITORY, to: ZONES.BATTLEFIELD, cardId: site.id });
      expect(room.cardLookup.get(site.id).zone).toBe(ZONES.BATTLEFIELD);
      BattleService.reset(room);
      expect(room.cardLookup.get(site.id).zone).toBe(ZONES.TERRITORY);
      expect(p1[ZONES.TERRITORY].map((c) => c.id)).toContain(site.id);
      expect(p1[ZONES.DISCARD].map((c) => c.id)).not.toContain(site.id);
    });

    test("REG Site activation: Non-Rainbow Sites activate in Territory; Rainbow Sites (Multi/Rainbow) activate only on Battle entry and support Undo", () => {
      const { AbilityLookup } = require("../src/ast/AbilityLookup");
      const { AbilityResolver } = require("../src/ast/AbilityResolver");
      const { BattleService } = require("../src/services/BattleService");
      const { BattleCharacterClassifier } = require("../src/services/BattleCharacterClassifier");
      const { AST_ACTIONS, AST_ACTIVATION_MODES, AST_SCOPES, AST_ZONE_OWNERS } = require("../../shared/astConstants");

      const map = AbilityLookup._loadData();
      const nonRainbowTpl = "test_non_rainbow_site_draw";
      const rainbowTpl = "test_rainbow_site_draw";
      const makeDrawSiteLogic = (id, abId) => ({
        card_id: id,
        name: id,
        sides: {
          top: {
            type: CARD_TYPES.SITE,
            abilities: [
              {
                ability_id: abId,
                is_star: false,
                activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
                is_optional: false,
                conditions: [],
                costs: [],
                effects: [
                  {
                    step: 1,
                    action: AST_ACTIONS.DRAW,
                    effect_type: "instant",
                    duration: "instant",
                    count: 1,
                    target: {
                      selection_mode: "automatic_next",
                      target_type: "deck",
                      scope: [AST_SCOPES.DECK],
                      zone_owner: AST_ZONE_OWNERS.CONTROLLER,
                    },
                  },
                ],
              },
            ],
          },
        },
      });
      map[nonRainbowTpl] = makeDrawSiteLogic(nonRainbowTpl, "nr_draw");
      map[rainbowTpl] = makeDrawSiteLogic(rainbowTpl, "rb_draw");

      try {
        const { room, state, p1, makeClient, addCard } = createFixture({ phase: PHASES.PREP, activePlayer: "p1" });
        room.abilityResolver = new AbilityResolver(room);
        const c1 = makeClient("p1");

        // Seed deck cards for immediate draw verification
        addCard(p1, ZONES.DECK, { ...makeCardSpecs().hero, id: "d_site_1" });
        addCard(p1, ZONES.DECK, { ...makeCardSpecs().hero, id: "d_site_2" });
        addCard(p1, ZONES.DECK, { ...makeCardSpecs().hero, id: "d_site_3" });

        // 1. Non-Rainbow Site activates immediately upon hand -> territory
        const nonRainbowSite = addCard(p1, ZONES.HAND, {
          id: "site_non_rainbow",
          Name: "Babylon",
          Type: CARD_TYPES.SITE,
          Alignment: ALIGNMENTS.EVIL,
          Brigade: "Black",
          templateId: nonRainbowTpl,
        });
        expect(BattleCharacterClassifier.isRainbowSite(nonRainbowSite)).toBe(false);
        const playNrCmd = new MoveCardCommand(room, c1);
        playNrCmd.execute({ from: ZONES.HAND, to: ZONES.TERRITORY, cardId: nonRainbowSite.id });
        expect(room.cardLookup.get(nonRainbowSite.id).zone).toBe(ZONES.TERRITORY);
        expect(p1[ZONES.HAND]).toHaveLength(1);

        // 2. Rainbow Site (Brigade: "Multi", matching carddata.json for The Ends of the Earth (RoJ))
        // must NOT activate upon hand -> territory
        const rainbowSite = addCard(p1, ZONES.HAND, {
          id: "site_rainbow_multi",
          Name: "The Ends of the Earth (RoJ)",
          Type: CARD_TYPES.SITE,
          Alignment: ALIGNMENTS.NEUTRAL,
          Brigade: "Multi",
          templateId: rainbowTpl,
        });
        const realEndsOfEarth = {
          Name: "The Ends of the Earth (RoJ)",
          Type: CARD_TYPES.SITE,
          Brigade: "Multi",
          templateId: "1600921170",
        };
        const dualMultiSite = {
          Name: "New Jerusalem Bride of Christ (RoJ)",
          Type: CARD_TYPES.SITE,
          Brigade: "Multi (Multi)",
        };
        const literalRainbowSite = {
          Name: "Synthetic Rainbow Site",
          Type: CARD_TYPES.SITE,
          Brigade: "Rainbow",
        };
        expect(BattleCharacterClassifier.isRainbowSite(rainbowSite)).toBe(true);
        expect(BattleCharacterClassifier.isRainbowSite(realEndsOfEarth)).toBe(true);
        expect(BattleCharacterClassifier.isRainbowSite(dualMultiSite)).toBe(true);
        expect(BattleCharacterClassifier.isRainbowSite(literalRainbowSite)).toBe(true);

        const playRbCmd = new MoveCardCommand(room, c1);
        playRbCmd.execute({ from: ZONES.HAND, to: ZONES.TERRITORY, cardId: rainbowSite.id });
        expect(room.cardLookup.get(rainbowSite.id).zone).toBe(ZONES.TERRITORY);
        expect(p1[ZONES.HAND]).toHaveLength(1); // Did NOT fire in Territory!

        // 3. Moving the unoccupied Rainbow Site into Battle (with Hero in battle) DOES activate it
        state.currentPhase = PHASES.BATTLE;
        addCard(p1, ZONES.BATTLEFIELD, { ...makeCardSpecs().hero, id: "h_for_rainbow" });
        const enterNrCmd = new MoveCardCommand(room, c1);
        enterNrCmd.execute({ from: ZONES.TERRITORY, to: ZONES.BATTLEFIELD, cardId: nonRainbowSite.id });
        expect(p1[ZONES.HAND]).toHaveLength(1); // Non-Rainbow immediate ability does NOT re-fire on battle entry

        const enterRbCmd = new MoveCardCommand(room, c1);
        enterRbCmd.execute({ from: ZONES.TERRITORY, to: ZONES.BATTLEFIELD, cardId: rainbowSite.id });
        expect(room.cardLookup.get(rainbowSite.id).zone).toBe(ZONES.BATTLEFIELD);
        expect(p1[ZONES.HAND]).toHaveLength(2); // Rainbow Site fired upon entering battle!

        // 4. Undo reverts both the Rainbow Site battle entry and its drawn card
        enterRbCmd.undo();
        expect(room.cardLookup.get(rainbowSite.id).zone).toBe(ZONES.TERRITORY);
        expect(p1[ZONES.HAND]).toHaveLength(1);

        // 5. Re-enter and reset battle -> Rainbow Site returns to Territory (not Discard)
        const reenterRbCmd = new MoveCardCommand(room, c1);
        reenterRbCmd.execute({ from: ZONES.TERRITORY, to: ZONES.BATTLEFIELD, cardId: rainbowSite.id });
        expect(p1[ZONES.HAND]).toHaveLength(2);
        BattleService.reset(room);
        expect(room.cardLookup.get(rainbowSite.id).zone).toBe(ZONES.TERRITORY);
        expect(p1[ZONES.TERRITORY].map((c) => c.id)).toContain(rainbowSite.id);
        expect(p1[ZONES.DISCARD].map((c) => c.id)).not.toContain(rainbowSite.id);
      } finally {
        delete map[nonRainbowTpl];
        delete map[rainbowTpl];
      }
    });
  });

  describe("7. Legal Card Attaching (Weapon -> Warrior or explicit Place on)", () => {
    test("blocks illegal attaching of arbitrary cards in Standard Mode while allowing Weapon -> matching Warrior and Place on abilities", () => {
      const { room, p1, makeClient, toasts, addCard } = createFixture({ phase: PHASES.PREP, activePlayer: "p1" });
      const c1 = makeClient("p1");

      const nonWarriorHero = addCard(p1, ZONES.TERRITORY, {
        id: "h_plain",
        Name: "Plain Hero",
        Type: CARD_TYPES.HERO,
        Alignment: ALIGNMENTS.GOOD,
        Brigade: "Gold",
        Class: "",
        IsCharacter: true,
      });
      const warriorHero = addCard(p1, ZONES.TERRITORY, {
        id: "h_warrior",
        Name: "Joshua",
        Type: CARD_TYPES.HERO,
        Alignment: ALIGNMENTS.GOOD,
        Brigade: "Gold",
        Class: "Warrior",
        IsCharacter: true,
      });
      const randomHero = addCard(p1, ZONES.TERRITORY, {
        id: "h_other",
        Name: "David",
        Type: CARD_TYPES.HERO,
        Alignment: ALIGNMENTS.GOOD,
        Brigade: "Gold",
        IsCharacter: true,
      });
      const weaponEnh = addCard(p1, ZONES.HAND, {
        id: "wpn_1",
        Name: "Sword of Joshua",
        Type: CARD_TYPES.GE,
        Alignment: ALIGNMENTS.GOOD,
        Brigade: "Gold",
        Class: "Weapon",
        IsEnhancement: true,
      });
      const placeOnCard = addCard(p1, ZONES.TERRITORY, {
        id: "enh_place_on",
        Name: "Blessing of Peace",
        Type: CARD_TYPES.GE,
        Alignment: ALIGNMENTS.GOOD,
        Brigade: "Gold",
        IsEnhancement: true,
        SpecialAbility: "Place on a Hero: that Hero is protected.",
      });

      // 1. Illegal: Hero cannot attach to another Hero
      const illegalHeroCmd = new MoveCardCommand(room, c1);
      illegalHeroCmd.execute({
        from: ZONES.TERRITORY,
        to: ZONES.TERRITORY,
        cardId: randomHero.id,
        coords: { attachTo: warriorHero.id },
      });
      expect(illegalHeroCmd.canUndo).toBe(false);
      expect(randomHero.attachedTo).toBeNull();
      expect(toasts).toContainEqual(
        expect.objectContaining({ message: PLAY_RULE_ERRORS.ILLEGAL_ATTACH, type: "warning" })
      );

      // 2. Illegal: Weapon Enhancement cannot attach to a non-Warrior Hero
      const illegalWpnCmd = new MoveCardCommand(room, c1);
      illegalWpnCmd.execute({
        from: ZONES.HAND,
        to: ZONES.TERRITORY,
        cardId: weaponEnh.id,
        coords: { attachTo: nonWarriorHero.id },
      });
      expect(illegalWpnCmd.canUndo).toBe(false);
      expect(weaponEnh.zone).toBe(ZONES.HAND);
      expect(weaponEnh.attachedTo).toBeNull();

      // 3. Legal: Weapon Enhancement attaches to matching Warrior Hero
      const legalWpnCmd = new MoveCardCommand(room, c1);
      legalWpnCmd.execute({
        from: ZONES.HAND,
        to: ZONES.TERRITORY,
        cardId: weaponEnh.id,
        coords: { attachTo: warriorHero.id },
      });
      expect(legalWpnCmd.canUndo).toBe(true);
      expect(room.cardLookup.get(weaponEnh.id).attachedTo).toBe(warriorHero.id);

      // 4. Legal: Card with explicit "Place on" ability attaches to target Hero
      const legalPlaceCmd = new MoveCardCommand(room, c1);
      legalPlaceCmd.execute({
        from: ZONES.TERRITORY,
        to: ZONES.TERRITORY,
        cardId: placeOnCard.id,
        coords: { attachTo: nonWarriorHero.id },
      });
      expect(legalPlaceCmd.canUndo).toBe(true);
      expect(room.cardLookup.get(placeOnCard.id).attachedTo).toBe(nonWarriorHero.id);
    });
  });
});

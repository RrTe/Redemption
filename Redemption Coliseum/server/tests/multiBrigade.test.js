// server/tests/multiBrigade.test.js
const { CombatClassifier } = require("../../shared/rules/CombatClassifier");
const { MovementRules } = require("../../shared/rules/MovementRules");
const { PlayLegalityHelper } = require("../src/ast/PlayLegalityHelper");
const { TargetSelectionService } = require("../src/ast/TargetSelectionService");
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { PHASES } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");

describe("Multi Brigade Matching (Good & Evil Alignments)", () => {
  const makeCard = (props) => Object.assign(new Card(), props);

  test("Evil Multi character (Foreign Wives 1871219067) represents all Evil brigades and matches any Evil Territory-Class Enhancement", () => {
    const foreignWives = makeCard({
      id: "fw_1",
      templateId: "1871219067",
      Name: "Foreign Wives",
      Type: "Evil Character",
      Alignment: "Evil",
      Brigade: "Multi",
      IsCharacter: true,
      controllerId: "p1",
      zone: ZONES.TERRITORY,
    });

    const evilBrigades = ["Black", "Brown", "Crimson", "Gold", "Gray", "Orange", "Pale Green"];
    const goodOnlyBrigades = ["Blue", "Clay", "Green", "Purple", "Red", "Silver", "Teal", "White"];

    for (const brigade of evilBrigades) {
      const evilEnh = makeCard({
        id: `ee_${brigade}`,
        Name: `${brigade} Territory Enh`,
        Type: "Evil Enhancement",
        Alignment: "Evil",
        Brigade: brigade,
        Class: "Territory",
        IsEnhancement: true,
        controllerId: "p1",
        zone: ZONES.HAND,
      });

      expect(CombatClassifier.canEnhancementMatchCharacter(evilEnh, foreignWives)).toBe(true);
      expect(CombatClassifier.matchesBrigades(foreignWives, [brigade])).toBe(true);

      const state = new RoomState();
      state.currentPhase = PHASES.PREPARATION;
      state.activePlayer = "p1";
      const p1 = Object.assign(new PlayerState(), { sessionId: "p1", name: "P1" });
      p1.territory.push(foreignWives);
      p1.hand.push(evilEnh);
      state.players.set("p1", p1);

      expect(MovementRules.findMatchingTerritoryCharacter(evilEnh, p1)).toBe(foreignWives);
      const legality = PlayLegalityHelper.validatePlayLegality(
        evilEnh,
        ZONES.TERRITORY,
        { state },
        p1,
        { fromZone: ZONES.HAND },
      );
      expect(legality.valid).toBe(true);
      expect(legality.hostCharacter).toBe(foreignWives);
    }

    for (const brigade of goodOnlyBrigades) {
      const goodEnh = makeCard({
        id: `ge_${brigade}`,
        Name: `${brigade} Good Enh`,
        Type: "Good Enhancement",
        Alignment: "Good",
        Brigade: brigade,
        Class: "Territory",
        IsEnhancement: true,
      });
      expect(CombatClassifier.canEnhancementMatchCharacter(goodEnh, foreignWives)).toBe(false);
      expect(CombatClassifier.matchesBrigades(foreignWives, [brigade])).toBe(false);
    }
  });

  test("Good Multi character represents all Good brigades and does not match Evil-only brigades", () => {
    const multiHero = makeCard({
      id: "mh_1",
      Name: "Multi Hero",
      Type: "Hero",
      Alignment: "Good",
      Brigade: "Multi",
      IsCharacter: true,
      controllerId: "p1",
      zone: ZONES.TERRITORY,
    });

    const goodBrigades = ["Blue", "Clay", "Gold", "Green", "Purple", "Red", "Silver", "Teal", "White"];
    const evilOnlyBrigades = ["Black", "Brown", "Crimson", "Gray", "Orange", "Pale Green"];

    for (const brigade of goodBrigades) {
      const goodEnh = makeCard({
        id: `ge_${brigade}`,
        Name: `${brigade} Hero Enh`,
        Type: "Good Enhancement",
        Alignment: "Good",
        Brigade: brigade,
        IsEnhancement: true,
      });
      expect(CombatClassifier.canEnhancementMatchCharacter(goodEnh, multiHero)).toBe(true);
      expect(CombatClassifier.matchesBrigades(multiHero, [brigade])).toBe(true);
    }

    for (const brigade of evilOnlyBrigades) {
      const evilEnh = makeCard({
        id: `ee_${brigade}`,
        Name: `${brigade} Evil Enh`,
        Type: "Evil Enhancement",
        Alignment: "Evil",
        Brigade: brigade,
        IsEnhancement: true,
      });
      expect(CombatClassifier.canEnhancementMatchCharacter(evilEnh, multiHero)).toBe(false);
      expect(CombatClassifier.matchesBrigades(multiHero, [brigade])).toBe(false);
    }
  });

  test("TargetSelectionService brigades filter matches Multi cards by alignment without regressing normal single-brigade cards", () => {
    const state = new RoomState();
    const p1 = Object.assign(new PlayerState(), { sessionId: "p1", name: "P1" });
    const fw = makeCard({
      id: "fw_t",
      Name: "Foreign Wives",
      Type: "Evil Character",
      Alignment: "Evil",
      Brigade: "Multi",
      IsCharacter: true,
      controllerId: "p1",
      zone: ZONES.TERRITORY,
    });
    const redHero = makeCard({
      id: "rh_t",
      Name: "Red Hero",
      Type: "Hero",
      Alignment: "Good",
      Brigade: "Red",
      IsCharacter: true,
      controllerId: "p1",
      zone: ZONES.TERRITORY,
    });
    const blackEc = makeCard({
      id: "bec_t",
      Name: "Black EC",
      Type: "Evil Character",
      Alignment: "Evil",
      Brigade: "Black",
      IsCharacter: true,
      controllerId: "p1",
      zone: ZONES.TERRITORY,
    });
    p1.territory.push(fw, redHero, blackEc);
    state.players.set("p1", p1);
    const room = { state, cardLookup: new Map([["fw_t", fw], ["rh_t", redHero], ["bec_t", blackEc]]) };

    const crimsonTargets = TargetSelectionService.resolveEligibleTargets(room, p1, {
      selection_mode: "manual_controller",
      zone_owner: "controller",
      scope: ["in_play"],
      brigades: ["Crimson"],
    });
    expect(crimsonTargets.eligibleCardIds).toEqual(["fw_t"]);

    const redTargets = TargetSelectionService.resolveEligibleTargets(room, p1, {
      selection_mode: "manual_controller",
      zone_owner: "controller",
      scope: ["in_play"],
      brigades: ["Red"],
    });
    expect(redTargets.eligibleCardIds).toEqual(["rh_t"]);
  });
});

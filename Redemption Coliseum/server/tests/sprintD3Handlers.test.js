// server/tests/sprintD3Handlers.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { AstEffectRunner } = require("../src/ast/AstEffectRunner");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const { EffectMutationReapplier } = require("../src/ast/EffectMutationReapplier");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { SiteAccessHandler } = require("../src/ast/handlers/SiteAccessHandler");
const { UseOtherEnhancementsHandler } = require("../src/ast/handlers/UseOtherEnhancementsHandler");
const { TauntHandler } = require("../src/ast/handlers/TauntHandler");
const { CopyHandler } = require("../src/ast/handlers/CopyHandler");
const { BattleCalculator } = require("../../shared/BattleCalculator");
const { CombatClassifier } = require("../../shared/rules/CombatClassifier");
const { AST_ACTIONS, AST_SELECTION_MODES, AST_TARGET_PHASES } = require("../../shared/astConstants");
const { PHASES } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");

describe("Sprint D3: remaining 14 AST actions + Undo/Reapply", () => {
  let room;
  let state;
  let p1;
  let p2;

  const createCard = (props = {}) => {
    const card = new Card();
    Object.assign(card, {
      id: props.id || `card_${Math.random().toString(36).slice(2, 8)}`,
      Name: props.Name || "Test Card",
      Type: props.Type || "Hero",
      Alignment: props.Alignment || "Good",
      Brigade: props.Brigade || "Blue",
      Strength: props.Strength ?? "5",
      Toughness: props.Toughness ?? "5",
      zone: props.zone || ZONES.TERRITORY,
      ownerId: props.ownerId || "p1",
      originalOwnerId: props.originalOwnerId || props.ownerId || "p1",
      controllerId: props.controllerId || props.ownerId || "p1",
      isFaceUp: props.isFaceUp !== undefined ? props.isFaceUp : true,
      isFaceDown: props.isFaceDown !== undefined ? props.isFaceDown : false,
      ...props,
    });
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
    state.round = 1;

    room = {
      state,
      clients: [
        { sessionId: "p1", send: jest.fn() },
        { sessionId: "p2", send: jest.fn() },
      ],
      cardLookup: new Map(),
      broadcast: jest.fn(),
      broadcastGameLog: jest.fn(),
    };
    state._roomRef = room;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("all 14 actions are registered in AstEffectRunner", () => {
    const actions = [
      AST_ACTIONS.SITE_ACCESS,
      AST_ACTIONS.USE_OTHER_ENHANCEMENTS,
      AST_ACTIONS.TAUNT,
      AST_ACTIONS.SIDE_BATTLE,
      AST_ACTIONS.REPEAT,
      AST_ACTIONS.COPY,
      AST_ACTIONS.ACTIVATE_AN_ABILITY,
      AST_ACTIONS.REDIRECT,
      AST_ACTIONS.EQUIP,
      AST_ACTIONS.TOSS,
      AST_ACTIONS.HOLD,
      AST_ACTIONS.TRANSFER,
      AST_ACTIONS.DEACTIVATE,
      AST_ACTIONS.BEGIN_A_NEW_PHASE,
    ];
    for (const action of actions) {
      expect(AstEffectRunner.isActionSupported(action)).toBe(true);
    }
  });

  test("site access grants access, expires by duration, and supports Undo/Reapply", () => {
    const hero = createCard({ id: "h1", Name: "Hero 1", zone: ZONES.BATTLEFIELD, ownerId: "p1" });
    state.battlefield.push(hero);

    const res = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.SITE_ACCESS,
        duration: "until_end_of_battle",
        target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF },
      },
      { room, player: p1, card: hero, item: { id: "it1", cardId: hero.id } }
    );
    expect(res.handled).toBe(true);
    expect(hero.hasSiteAccess).toBe(true);
    expect(BattleCalculator.hasSiteAccess(hero, state)).toBe(true);

    EffectMutationReverser.revertSnapshot(room, res.snapshot, p1);
    expect(hero.hasSiteAccess).toBe(false);
    expect(BattleCalculator.hasSiteAccess(hero, state)).toBe(false);

    EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
    expect(hero.hasSiteAccess).toBe(true);

    SiteAccessHandler.expireSiteAccess(room, ["until_end_of_battle"]);
    expect(hero.hasSiteAccess).toBe(false);
  });

  test("use other enhancements permits off-brigade same-alignment only, expires, and supports Undo/Reapply", () => {
    const hero = createCard({ id: "h1", Brigade: "Blue", Type: "Hero", Alignment: "Good", zone: ZONES.BATTLEFIELD });
    const redGoodEnh = createCard({ id: "ge1", Brigade: "Red", Type: "GE", Alignment: "Good", IsEnhancement: true, zone: ZONES.HAND });
    const redEvilEnh = createCard({ id: "ee1", Brigade: "Red", Type: "EE", Alignment: "Evil", IsEnhancement: true, zone: ZONES.HAND });
    state.battlefield.push(hero);

    expect(CombatClassifier.canEnhancementMatchCharacter(redGoodEnh, hero)).toBe(false);

    const res = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.USE_OTHER_ENHANCEMENTS,
        duration: "until_end_of_phase",
        brigades: ["Red"],
        target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF },
      },
      { room, player: p1, card: hero, item: { id: "it1", cardId: hero.id } }
    );
    expect(res.handled).toBe(true);
    expect(CombatClassifier.canEnhancementMatchCharacter(redGoodEnh, hero)).toBe(true);
    // REG forbids crossing alignment even when granted brigade matches
    expect(CombatClassifier.canEnhancementMatchCharacter(redEvilEnh, hero)).toBe(false);

    EffectMutationReverser.revertSnapshot(room, res.snapshot, p1);
    expect(CombatClassifier.canEnhancementMatchCharacter(redGoodEnh, hero)).toBe(false);

    EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
    expect(CombatClassifier.canEnhancementMatchCharacter(redGoodEnh, hero)).toBe(true);

    UseOtherEnhancementsHandler.expireEffects(room, ["until_end_of_phase"]);
    expect(CombatClassifier.canEnhancementMatchCharacter(redGoodEnh, hero)).toBe(false);
  });

  test("taunt pulls opponent EC into battle, marks isTaunted, expires, and supports Undo/Reapply", () => {
    const src = createCard({ id: "src", zone: ZONES.BATTLEFIELD, ownerId: "p1" });
    const ec = createCard({
      id: "ec1",
      Name: "Opponent EC",
      Type: "EC",
      Alignment: "Evil",
      zone: ZONES.TERRITORY,
      ownerId: "p2",
      controllerId: "p2",
    });
    state.battlefield.push(src);
    p2.territory.push(ec);

    const res = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.TAUNT,
        duration: "until_end_of_battle",
        destination: "battle",
        target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, zone_owner: "opponent", scope: ["territory"] },
      },
      {
        room,
        player: p1,
        card: src,
        item: { id: "it1", cardId: src.id },
        options: { targetCardIds: ["ec1"] },
      }
    );
    expect(res.handled).toBe(true);
    const liveEc = room.cardLookup.get("ec1");
    expect(liveEc.zone).toBe(ZONES.BATTLEFIELD);
    expect(liveEc.isTaunted).toBe(true);

    EffectMutationReverser.revertSnapshot(room, res.snapshot, p1);
    const revertedEc = room.cardLookup.get("ec1");
    expect(revertedEc.zone).toBe(ZONES.TERRITORY);
    expect(revertedEc.isTaunted).toBe(false);

    EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
    const reappliedEc = room.cardLookup.get("ec1");
    expect(reappliedEc.zone).toBe(ZONES.BATTLEFIELD);
    expect(reappliedEc.isTaunted).toBe(true);

    TauntHandler.expireTauntEffects(room, ["until_end_of_battle"]);
    expect(reappliedEc.isTaunted).toBe(false);
  });

  test("side battle resolves loser, discards defeated card, and supports Undo/Reapply", () => {
    const hero = createCard({ id: "h1", Name: "Strong Hero", Strength: "8", Toughness: "8", zone: ZONES.BATTLEFIELD, ownerId: "p1" });
    const ec = createCard({ id: "ec1", Name: "Weak EC", Type: "EC", Alignment: "Evil", Strength: "2", Toughness: "2", zone: ZONES.BATTLEFIELD, ownerId: "p2", controllerId: "p2" });
    state.battlefield.push(hero, ec);

    const res = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.SIDE_BATTLE,
        target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: ["battle"] },
      },
      {
        room,
        player: p1,
        card: hero,
        item: { id: "it1", cardId: hero.id },
        options: { targetCardIds: ["h1", "ec1"] },
      }
    );
    expect(res.handled).toBe(true);
    expect(res.snapshot.sideBattleLoserIds).toEqual(["ec1"]);
    expect(room.cardLookup.get("ec1").zone).toBe(ZONES.DISCARD);
    expect(room.cardLookup.get("ec1").sideBattleLoser).toBe(true);

    EffectMutationReverser.revertSnapshot(room, res.snapshot, p1);
    expect(room.cardLookup.get("ec1").zone).toBe(ZONES.BATTLEFIELD);
    expect(room.cardLookup.get("ec1").sideBattleLoser).toBe(false);

    EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
    expect(room.cardLookup.get("ec1").zone).toBe(ZONES.DISCARD);
    expect(room.cardLookup.get("ec1").sideBattleLoser).toBe(true);
  });

  test("repeat re-runs preceding effect with loop guard and supports Undo/Reapply", () => {
    const hero = createCard({ id: "h1", zone: ZONES.BATTLEFIELD, ownerId: "p1" });
    state.battlefield.push(hero);

    const modEffect = {
      step: 1,
      action: AST_ACTIONS.MODIFY_STATS,
      strength_mod: 2,
      toughness_mod: 2,
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF },
    };
    const repeatEffect = {
      step: 2,
      action: AST_ACTIONS.REPEAT,
      times: 2,
    };

    const runRes = AstEffectRunner.runAbility(
      { ability_id: "ab_rep", effects: [modEffect, repeatEffect] },
      { room, player: p1, card: hero, item: { id: "it1", cardId: hero.id } }
    );
    expect(runRes.handled).toBe(true);
    // 1 initial + 2 repeats = +6/+6
    expect(hero.counters.get("strength_mod")).toBe(6);

    // Reverse repeat step only (should drop from 6 to 2)
    const repeatSnap = runRes.snapshots[1];
    EffectMutationReverser.revertSnapshot(room, repeatSnap, p1);
    expect(hero.counters.get("strength_mod")).toBe(2);

    EffectMutationReapplier.reapplySnapshot(room, repeatSnap, p1);
    expect(hero.counters.get("strength_mod")).toBe(6);

    // Loop guard prevents nested repeat
    const nested = AstEffectRunner.runSingleEffect(repeatEffect, {
      room,
      player: p1,
      card: hero,
      item: { id: "it1", cardId: hero.id },
      sortedEffects: [modEffect, repeatEffect],
      effectIndex: 1,
      options: { _repeatDepth: 1 },
    });
    expect(nested.snapshot.skippedDueToLoopGuard).toBe(true);
  });

  test("copy copies ability & attributes, activates copied ability, and supports Undo/Reapply", () => {
    const src = createCard({ id: "src", templateId: "tpl_src", Strength: "2", Toughness: "2", Brigade: "Blue", zone: ZONES.BATTLEFIELD });
    const target = createCard({ id: "tgt", templateId: "tpl_tgt", Strength: "7", Toughness: "6", Brigade: "Gold", zone: ZONES.BATTLEFIELD });
    state.battlefield.push(src, target);

    jest.spyOn(AbilityLookup, "resolveAbilities").mockImplementation((tplId) => {
      if (tplId === "tpl_tgt") {
        return [
          {
            ability_id: "copied_ab",
            effects: [
              {
                step: 1,
                action: AST_ACTIONS.MODIFY_STATS,
                strength_mod: 3,
                toughness_mod: 3,
                target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF },
              },
            ],
          },
        ];
      }
      return [];
    });

    const res = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.COPY,
        copy_attributes: true,
        duration: "until_end_of_phase",
        target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: ["battle"] },
      },
      {
        room,
        player: p1,
        card: src,
        item: { id: "it1", cardId: src.id },
        options: { targetCardIds: ["tgt"] },
      }
    );
    expect(res.handled).toBe(true);
    expect(src.Strength).toBe("7");
    expect(src.inGameBrigade).toBe("Gold");
    expect(src.counters.get("strength_mod")).toBe(3);

    EffectMutationReverser.revertSnapshot(room, res.snapshot, p1);
    expect(src.Strength).toBe("2");
    expect(src._copiedAbilities).toBeUndefined();
    expect(src.counters.get("strength_mod") || 0).toBe(0);

    EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
    expect(src.Strength).toBe("7");
    expect(src._copiedAbilities).toHaveLength(1);
    expect(src.counters.get("strength_mod")).toBe(3);

    CopyHandler.expireCopyEffects(room, ["until_end_of_phase"]);
    expect(src._copiedAbilities).toBeUndefined();
  });

  test("activate an ability invokes target card ability and supports Undo/Reapply", () => {
    const src = createCard({ id: "src", templateId: "tpl_src", zone: ZONES.BATTLEFIELD });
    const ally = createCard({ id: "ally", templateId: "tpl_ally", zone: ZONES.BATTLEFIELD });
    state.battlefield.push(src, ally);

    jest.spyOn(AbilityLookup, "resolveAbilities").mockImplementation((tplId) => {
      if (tplId === "tpl_ally") {
        return [
          {
            ability_id: "ally_buff",
            effects: [
              {
                step: 1,
                action: AST_ACTIONS.MODIFY_STATS,
                strength_mod: 4,
                toughness_mod: 4,
                target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF },
              },
            ],
          },
        ];
      }
      return [];
    });

    const res = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.ACTIVATE_AN_ABILITY,
        target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: ["battle"] },
      },
      {
        room,
        player: p1,
        card: src,
        item: { id: "it1", cardId: src.id },
        options: { targetCardIds: ["ally"] },
      }
    );
    expect(res.handled).toBe(true);
    expect(ally.counters.get("strength_mod")).toBe(4);

    EffectMutationReverser.revertSnapshot(room, res.snapshot, p1);
    expect(ally.counters.get("strength_mod") || 0).toBe(0);

    EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
    expect(ally.counters.get("strength_mod")).toBe(4);
  });

  test("redirect transfers strength/toughness in battle and supports Undo/Reapply", () => {
    const src = createCard({ id: "src", Strength: "2", Toughness: "2", zone: ZONES.BATTLEFIELD });
    const enh = createCard({ id: "enh", Type: "GE", Strength: "4", Toughness: "3", zone: ZONES.BATTLEFIELD });
    state.battlefield.push(src, enh);

    const res = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.REDIRECT,
        target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: ["battle"] },
      },
      {
        room,
        player: p1,
        card: src,
        item: { id: "it1", cardId: src.id },
        options: { targetCardIds: ["enh"] },
      }
    );
    expect(res.handled).toBe(true);
    expect(BattleCalculator.getCardStats(enh)).toEqual({ strength: 0, toughness: 0 });
    expect(BattleCalculator.getCardStats(src)).toEqual({ strength: 6, toughness: 5 });

    EffectMutationReverser.revertSnapshot(room, res.snapshot, p1);
    expect(BattleCalculator.getCardStats(enh)).toEqual({ strength: 4, toughness: 3 });
    expect(BattleCalculator.getCardStats(src)).toEqual({ strength: 2, toughness: 2 });

    EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
    expect(BattleCalculator.getCardStats(enh)).toEqual({ strength: 0, toughness: 0 });
    expect(BattleCalculator.getCardStats(src)).toEqual({ strength: 6, toughness: 5 });
  });

  test("equip attaches weapon from hand to host in territory and supports Undo/Reapply", () => {
    const hero = createCard({ id: "hero", Name: "Warrior", zone: ZONES.TERRITORY, ownerId: "p1" });
    const weapon = createCard({ id: "wpn", Name: "Sword", Type: "GE", Class: "Weapon", zone: ZONES.HAND, ownerId: "p1" });
    p1.territory.push(hero);
    p1.hand.push(weapon);

    const res = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.EQUIP,
        target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, target_type: "enhancement", scope: ["hand"] },
      },
      {
        room,
        player: p1,
        card: hero,
        item: { id: "it1", cardId: hero.id },
        options: { targetCardIds: ["wpn"] },
      }
    );
    expect(res.handled).toBe(true);
    const liveWpn = room.cardLookup.get("wpn");
    expect(liveWpn.zone).toBe(ZONES.TERRITORY);
    expect(liveWpn.attachedTo).toBe("hero");

    EffectMutationReverser.revertSnapshot(room, res.snapshot, p1);
    const revWpn = room.cardLookup.get("wpn");
    expect(revWpn.zone).toBe(ZONES.HAND);
    expect(revWpn.attachedTo).toBeNull();

    EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
    const reWpn = room.cardLookup.get("wpn");
    expect(reWpn.zone).toBe(ZONES.TERRITORY);
    expect(reWpn.attachedTo).toBe("hero");
  });

  test("toss discards enhancement and decreases opposing character by X/X with Undo/Reapply", () => {
    const hero = createCard({ id: "h1", zone: ZONES.BATTLEFIELD, ownerId: "p1" });
    const enh = createCard({ id: "e1", Type: "GE", Strength: "4", Toughness: "2", zone: ZONES.BATTLEFIELD, ownerId: "p1" });
    const ec = createCard({ id: "ec1", Type: "EC", Alignment: "Evil", Strength: "6", Toughness: "6", zone: ZONES.BATTLEFIELD, ownerId: "p2", controllerId: "p2" });
    state.battlefield.push(hero, enh, ec);

    const res = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.TOSS,
        target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: ["battle"] },
      },
      {
        room,
        player: p1,
        card: hero,
        item: { id: "it1", cardId: hero.id },
        options: { targetCardIds: ["e1"] },
      }
    );
    expect(res.handled).toBe(true);
    expect(room.cardLookup.get("e1").zone).toBe(ZONES.DISCARD);
    expect(BattleCalculator.getCardStats(ec)).toEqual({ strength: 2, toughness: 2 });

    EffectMutationReverser.revertSnapshot(room, res.snapshot, p1);
    expect(room.cardLookup.get("e1").zone).toBe(ZONES.BATTLEFIELD);
    expect(BattleCalculator.getCardStats(ec)).toEqual({ strength: 6, toughness: 6 });

    EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
    expect(room.cardLookup.get("e1").zone).toBe(ZONES.DISCARD);
    expect(BattleCalculator.getCardStats(ec)).toEqual({ strength: 2, toughness: 2 });
  });

  test("hold binds card under holder with heldBy/attachedTo and supports Undo/Reapply", () => {
    const fortress = createCard({ id: "ft1", Name: "Fortress", Type: "Fortress", zone: ZONES.TERRITORY, ownerId: "p1" });
    const demon = createCard({ id: "dm1", Name: "Demon", Type: "EC", Alignment: "Evil", zone: ZONES.HAND, ownerId: "p1" });
    p1.territory.push(fortress);
    p1.hand.push(demon);

    const res = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.HOLD,
        destination: "in_play",
        face_down: true,
        target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: ["hand"] },
      },
      {
        room,
        player: p1,
        card: fortress,
        item: { id: "it1", cardId: fortress.id },
        options: { targetCardIds: ["dm1"] },
      }
    );
    expect(res.handled).toBe(true);
    const liveDm = room.cardLookup.get("dm1");
    expect(liveDm.zone).toBe(ZONES.TERRITORY);
    expect(liveDm.heldBy).toBe("ft1");
    expect(liveDm.attachedTo).toBe("ft1");
    expect(liveDm.isHeld).toBe(true);
    expect(liveDm.isFaceDown).toBe(true);

    EffectMutationReverser.revertSnapshot(room, res.snapshot, p1);
    const revDm = room.cardLookup.get("dm1");
    expect(revDm.zone).toBe(ZONES.HAND);
    expect(revDm.heldBy).toBeNull();
    expect(revDm.attachedTo).toBeNull();
    expect(revDm.isHeld).toBe(false);

    EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
    const reDm = room.cardLookup.get("dm1");
    expect(reDm.zone).toBe(ZONES.TERRITORY);
    expect(reDm.heldBy).toBe("ft1");
    expect(reDm.isHeld).toBe(true);
  });

  test("transfer moves captured character to opponent LoB, transfers control, and supports Undo/Reapply", () => {
    const src = createCard({ id: "src", zone: ZONES.TERRITORY, ownerId: "p1" });
    const captured = createCard({
      id: "cap1",
      Name: "Captured Hero",
      isCaptured: true,
      zone: ZONES.LAND_OF_BONDAGE,
      ownerId: "p1",
      controllerId: "p1",
    });
    p1.territory.push(src);
    p1.land_of_bondage.push(captured);

    const res = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.TRANSFER,
        target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: ["land_of_bondage"], state_filters: ["captured"] },
      },
      {
        room,
        player: p1,
        card: src,
        item: { id: "it1", cardId: src.id },
        options: { targetCardIds: ["cap1"] },
      }
    );
    expect(res.handled).toBe(true);
    const liveCap = room.cardLookup.get("cap1");
    expect(liveCap.controllerId).toBe("p2");
    expect(p2.land_of_bondage.some((c) => c.id === "cap1")).toBe(true);

    EffectMutationReverser.revertSnapshot(room, res.snapshot, p1);
    const revCap = room.cardLookup.get("cap1");
    expect(revCap.controllerId).toBe("p1");
    expect(p1.land_of_bondage.some((c) => c.id === "cap1")).toBe(true);

    EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
    const reCap = room.cardLookup.get("cap1");
    expect(reCap.controllerId).toBe("p2");
    expect(p2.land_of_bondage.some((c) => c.id === "cap1")).toBe(true);
  });

  test("deactivate flips active artifact face-down and supports Undo/Reapply", () => {
    const src = createCard({ id: "src", zone: ZONES.TERRITORY, ownerId: "p1" });
    const art = createCard({
      id: "art1",
      Name: "Ark",
      Type: "Artifact",
      zone: ZONES.ARTIFACT,
      ownerId: "p2",
      controllerId: "p2",
      isFaceUp: true,
      isFaceDown: false,
    });
    p1.territory.push(src);
    p2.artifact.push(art);

    const res = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.DEACTIVATE,
        target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, target_type: "artifact", zone_owner: "either", scope: ["in_play"] },
      },
      {
        room,
        player: p1,
        card: src,
        item: { id: "it1", cardId: src.id },
        options: { targetCardIds: ["art1"] },
      }
    );
    expect(res.handled).toBe(true);
    expect(art.isFaceUp).toBe(false);
    expect(art.isFaceDown).toBe(true);

    EffectMutationReverser.revertSnapshot(room, res.snapshot, p1);
    expect(art.isFaceUp).toBe(true);
    expect(art.isFaceDown).toBe(false);

    EffectMutationReapplier.reapplySnapshot(room, res.snapshot, p1);
    expect(art.isFaceUp).toBe(false);
    expect(art.isFaceDown).toBe(true);
  });

  test("begin a new phase switches immediately when battlefield empty, queues when occupied, and supports Undo/Reapply", () => {
    state.currentPhase = PHASES.PREP;

    const immediate = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.BEGIN_A_NEW_PHASE,
        target_phase: AST_TARGET_PHASES.BATTLE_PHASE,
        battle_restriction: "rescue_attempt",
      },
      { room, player: p1, item: { id: "it1" } }
    );
    expect(immediate.handled).toBe(true);
    expect(state.currentPhase).toBe(PHASES.BATTLE);
    expect(state._battleRestriction).toBe("rescue_attempt");

    EffectMutationReverser.revertSnapshot(room, immediate.snapshot, p1);
    expect(state.currentPhase).toBe(PHASES.PREP);
    expect(state._battleRestriction).toBe("");

    EffectMutationReapplier.reapplySnapshot(room, immediate.snapshot, p1);
    expect(state.currentPhase).toBe(PHASES.BATTLE);

    // Occupied battlefield -> queues pendingBeginNewPhase per REG
    state.battlefield.push(createCard({ id: "h1", zone: ZONES.BATTLEFIELD }));
    const queued = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.BEGIN_A_NEW_PHASE,
        target_phase: AST_TARGET_PHASES.BATTLE_PHASE,
      },
      { room, player: p1, item: { id: "it2" } }
    );
    expect(queued.handled).toBe(true);
    expect(state._pendingBeginNewPhase).toBeTruthy();
    expect(state._pendingBeginNewPhase.targetPhase).toBe(PHASES.BATTLE);

    EffectMutationReverser.revertSnapshot(room, queued.snapshot, p1);
    expect(state._pendingBeginNewPhase).toBeNull();
  });
});

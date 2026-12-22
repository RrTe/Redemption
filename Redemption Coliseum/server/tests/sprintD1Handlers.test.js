// server/tests/sprintD1Handlers.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { AstEffectRunner } = require("../src/ast/AstEffectRunner");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const { PreventService } = require("../src/services/PreventService");
const { ProtectionStatusService } = require("../src/services/ProtectionStatusService");
const { NegateStatusService } = require("../src/services/NegateStatusService");
const { GainHandler } = require("../src/ast/handlers/GainHandler");
const { AbilityExecutionLedger, EXECUTION_STATUS } = require("../src/services/AbilityExecutionLedger");
const {
  AbilityModifierService,
  ABILITY_MODIFIER_TYPES,
} = require("../../shared/rules/AbilityModifierService");
const { ProtectionService } = require("../../shared/rules/ProtectionService");
const { AST_ACTIONS, AST_EFFECT_TYPES, AST_SELECTION_MODES } = require("../../shared/astConstants");
const { PHASES } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");

describe("Sprint D1: ignore -> withdraw, gain, prevent, and isProtected sync", () => {
  let room;
  let state;
  let p1;
  let p2;

  const createCard = (props) => {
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
      chatHistory: [],
    };
  });

  describe("1. ignore alias -> BoardTransferHandler (withdraw) & cannot_be_ignored", () => {
    test("AST_ACTIONS.IGNORE is registered and withdraws opponent blocking character to territory with undo", () => {
      expect(AstEffectRunner.isActionSupported(AST_ACTIONS.IGNORE)).toBe(true);

      const hero = createCard({ id: "h1", Name: "Strong Hero", zone: ZONES.BATTLEFIELD, ownerId: "p1" });
      const ec = createCard({
        id: "ec1",
        Name: "Blocking EC",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Black",
        zone: ZONES.BATTLEFIELD,
        ownerId: "p2",
        isBanded: true,
        bandedTo: "other",
      });
      state.battlefield.push(hero, ec);

      const res = AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.IGNORE,
          effect_type: AST_EFFECT_TYPES.INSTANT,
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "opponent",
            scope: ["battle"],
            target_type: "evil_character",
          },
        },
        { room, player: p1, card: hero, item: { cardId: hero.id, abilityId: "ab_ign" }, options: { specialInitiativeDeclined: true } }
      );

      expect(res.handled).toBe(true);
      expect(res.snapshot?.movedCards).toHaveLength(1);
      const movedEc = room.cardLookup.get("ec1");
      expect(movedEc.zone).toBe(ZONES.TERRITORY);
      expect(movedEc.isBanded).toBe(false);
      expect(movedEc.bandedTo).toBe("");

      // Undo restores EC back to battlefield
      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      expect(room.cardLookup.get("ec1").zone).toBe(ZONES.BATTLEFIELD);
    });

    test("cannot_be_ignored protects target from both ignore and withdraw", () => {
      const hero = createCard({ id: "h1", Name: "Attacker", zone: ZONES.BATTLEFIELD, ownerId: "p1" });
      const ec = createCard({
        id: "ec1",
        Name: "Persian Guard",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Brown",
        zone: ZONES.BATTLEFIELD,
        ownerId: "p2",
        modifiers: [{ modifier_type: "cannot_be_ignored", applies_to: "this_card" }],
      });
      state.battlefield.push(hero, ec);

      expect(ProtectionService.isProtected(ec, hero, AST_ACTIONS.IGNORE, { room })).toBe(true);
      expect(ProtectionService.isProtected(ec, hero, AST_ACTIONS.WITHDRAW, { room })).toBe(true);

      const ignRes = AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.IGNORE,
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "opponent",
            scope: ["battle"],
            target_type: "evil_character",
          },
        },
        { room, player: p1, card: hero, item: { cardId: hero.id } }
      );

      expect(ignRes.handled).toBe(true);
      expect(ignRes.snapshot?.movedCards).toHaveLength(0);
      expect(room.cardLookup.get("ec1").zone).toBe(ZONES.BATTLEFIELD);
    });

    test("Protection from withdraw also blocks ignore (REG p. 32 / p. 90)", () => {
      const hero = createCard({ id: "h1", Name: "Attacker", zone: ZONES.BATTLEFIELD, ownerId: "p1" });
      const ec = createCard({
        id: "ec1",
        Name: "Shielded EC",
        Type: "Evil Character",
        Alignment: "Evil",
        zone: ZONES.BATTLEFIELD,
        ownerId: "p2",
        isProtected: true,
        _protection: { actions: ["withdraw"] },
      });
      expect(ProtectionService.isProtected(ec, hero, AST_ACTIONS.IGNORE, { room })).toBe(true);
    });
  });

  describe("2. GainHandler (modifiers, stats, brigade/class/alignment/ability, duration, undo)", () => {
    test("Grants stat mod counters and cleanly reverts on undo", () => {
      const hero = createCard({ id: "h1", Name: "David", zone: ZONES.BATTLEFIELD, ownerId: "p1" });
      state.battlefield.push(hero);

      const res = AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.GAIN,
          effect_type: AST_EFFECT_TYPES.ONGOING,
          duration: "until_end_of_battle",
          strength_mod: 2,
          toughness_mod: 3,
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF,
            zone_owner: "controller",
            scope: ["in_play"],
            target_type: "hero",
          },
        },
        { room, player: p1, card: hero, item: { cardId: hero.id } }
      );

      expect(res.handled).toBe(true);
      expect(hero.counters.get("strength_mod")).toBe(2);
      expect(hero.counters.get("toughness_mod")).toBe(3);

      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      expect(hero.counters.get("strength_mod") || 0).toBe(0);
      expect(hero.counters.get("toughness_mod") || 0).toBe(0);
    });

    test("Grants cannot_be_ignored and cannot_be_prevented modifiers, syncs isProtected, expires, and undoes", () => {
      const src = createCard({ id: "s1", Name: "Haman's Gallows", Type: "Artifact", zone: ZONES.TERRITORY, ownerId: "p1" });
      const target = createCard({ id: "c1", Name: "Persian", Type: "Evil Character", Alignment: "Evil", zone: ZONES.TERRITORY, ownerId: "p1" });
      p1.territory.push(src, target);

      const res = AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.GAIN,
          effect_type: AST_EFFECT_TYPES.ONGOING,
          duration: "this_turn",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "controller",
            scope: ["territory"],
            target_type: "evil_character",
          },
        },
        {
          room,
          player: p1,
          card: src,
          item: { cardId: src.id },
          ability: {
            modifiers: [
              { modifier_type: "cannot_be_ignored", applies_to: "target_cards" },
              { modifier_type: "cannot_be_prevented", applies_to: "all_abilities" },
            ],
          },
        }
      );

      expect(res.handled).toBe(true);
      expect(AbilityModifierService.hasModifier(target, null, ABILITY_MODIFIER_TYPES.CANNOT_BE_IGNORED)).toBe(true);
      expect(AbilityModifierService.hasModifier(target, null, ABILITY_MODIFIER_TYPES.CANNOT_BE_PREVENTED)).toBe(true);
      expect(target.isProtected).toBe(true);

      // Undo reverts modifiers & isProtected
      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      expect(AbilityModifierService.hasModifier(target, null, ABILITY_MODIFIER_TYPES.CANNOT_BE_IGNORED)).toBe(false);
      expect(target.isProtected).toBe(false);

      // Re-apply via execute and verify turn-end expiry
      AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.GAIN,
          effect_type: AST_EFFECT_TYPES.ONGOING,
          duration: "this_turn",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "controller",
            scope: ["territory"],
            target_type: "evil_character",
          },
        },
        {
          room,
          player: p1,
          card: src,
          item: { cardId: src.id },
          ability: { modifiers: [{ modifier_type: "cannot_be_ignored", applies_to: "target_cards" }] },
        }
      );
      expect(target.isProtected).toBe(true);
      GainHandler.expireGrantedModifiers(room, ["this_turn"]);
      expect(target.isProtected).toBe(false);
    });

    test("Grants brigade, class, alignment, and trait payload and cleanly undoes", () => {
      const hero = createCard({
        id: "h1",
        Name: "Converted EC",
        Type: "Hero",
        Brigade: "Red",
        Class: "",
        zone: ZONES.TERRITORY,
        ownerId: "p1",
      });
      p1.territory.push(hero);

      const res = AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.GAIN,
          duration: "permanent",
          granted_brigade: "Clay",
          granted_class: "Warrior",
          granted_alignment: "Good",
          granted_ability: "First Strike",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF,
            zone_owner: "controller",
            scope: ["in_play"],
          },
        },
        { room, player: p1, card: hero, item: { cardId: hero.id } }
      );

      expect(res.handled).toBe(true);
      expect(hero.inGameBrigade).toContain("Clay");
      expect(hero.Class).toContain("Warrior");
      expect(hero.inGameAlignment).toBe("Good");
      expect(hero._grantedEffects).toHaveLength(1);

      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      expect(hero.inGameBrigade).toBe("");
      expect(hero.Class).toBe("");
      expect(hero.inGameAlignment).toBe("");
      expect(hero._grantedEffects).toBeUndefined();
    });
  });

  describe("3. PreventHandler & PreventService (REG p. 77 & cannot_be_prevented)", () => {
    test("Prevents opponent enhancement ability with count=1, consumes after 1st block, and undo restores it", () => {
      const src = createCard({ id: "p_src", Name: "Arioch", Type: "Evil Character", Alignment: "Evil", zone: ZONES.BATTLEFIELD, ownerId: "p1" });
      const enh = createCard({ id: "e1", Name: "Opp Enh", Type: "GE", IsEnhancement: true, Alignment: "Good", zone: ZONES.BATTLEFIELD, ownerId: "p2" });
      const deckCard = createCard({ id: "d1", Name: "Deck Card", zone: ZONES.DECK, ownerId: "p2" });
      state.battlefield.push(src, enh);
      p2.deck.push(deckCard);

      const regRes = AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.PREVENT,
          effect_type: AST_EFFECT_TYPES.ONGOING,
          duration: "until_end_of_battle",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_NEXT,
            zone_owner: "opponent",
            scope: ["battle"],
            target_type: "enhancement",
            count: { fixed_value: 1 },
          },
        },
        { room, player: p1, card: src, item: { cardId: src.id, abilityId: "ab_prv" } }
      );

      expect(regRes.handled).toBe(true);
      expect(regRes.snapshot?.preventionEntryId).toBeTruthy();
      expect(PreventService.getActivePreventions(room)).toHaveLength(1);

      const drawAbility = {
        ability_id: "draw_ab",
        effects: [{ step: 1, action: AST_ACTIONS.DRAW, count: { fixed_value: 1 }, target: { zone_owner: "controller" } }],
      };

      // 1st attempt is prevented and consumes the single-use prevent
      const first = AstEffectRunner.runAbility(drawAbility, { room, player: p2, card: enh, item: { cardId: enh.id } });
      expect(first.preventedByOngoing).toBe(true);
      expect(p2.deck.length).toBe(1);
      expect(PreventService.getActivePreventions(room)).toHaveLength(0);

      // 2nd attempt succeeds because prevent limit=1 was reached
      const second = AstEffectRunner.runAbility(drawAbility, { room, player: p2, card: enh, item: { cardId: enh.id } });
      expect(second.preventedByOngoing).toBeUndefined();
      expect(p2.deck.length).toBe(0);

      // Undo of registration removes any registered entry cleanly
      const regRes2 = AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.PREVENT,
          duration: "until_end_of_phase",
          target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "opponent", scope: ["battle"], target_type: "enhancement" },
        },
        { room, player: p1, card: src, item: { cardId: src.id } }
      );
      expect(PreventService.getActivePreventions(room)).toHaveLength(1);
      EffectMutationReverser.revertSnapshot(room, regRes2.snapshot, p1, { isUndo: true });
      expect(PreventService.getActivePreventions(room)).toHaveLength(0);
    });

    test("Action-specific prevent blocks only matching effect step (discard) while allowing draw", () => {
      const src = createCard({ id: "p_src", Name: "Holy of Holies", Type: "Fortress", zone: ZONES.TERRITORY, ownerId: "p1" });
      const oppChar = createCard({ id: "oc1", Name: "Opp Char", Type: "Evil Character", Alignment: "Evil", zone: ZONES.BATTLEFIELD, ownerId: "p2" });
      const victim = createCard({ id: "v1", Name: "Victim Hero", Type: "Hero", Alignment: "Good", zone: ZONES.TERRITORY, ownerId: "p1" });
      const deckCard = createCard({ id: "d1", Name: "Deck Card", zone: ZONES.DECK, ownerId: "p2" });
      p1.territory.push(src, victim);
      state.battlefield.push(oppChar);
      p2.deck.push(deckCard);

      AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.PREVENT,
          duration: "this_turn",
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            zone_owner: "opponent",
            scope: ["in_play"],
            target_type: "character",
            ability_target_actions: ["discard"],
          },
        },
        { room, player: p1, card: src, item: { cardId: src.id } }
      );

      const multiAbility = {
        ability_id: "multi_ab",
        effects: [
          { step: 1, action: AST_ACTIONS.DISCARD, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "opponent", scope: ["territory"], target_type: "hero" } },
          { step: 2, action: AST_ACTIONS.DRAW, count: { fixed_value: 1 }, target: { zone_owner: "controller" } },
        ],
      };

      const res = AstEffectRunner.runAbility(multiAbility, { room, player: p2, card: oppChar, item: { cardId: oppChar.id } });
      expect(res.handled).toBe(true);
      expect(room.cardLookup.get("v1").zone).toBe(ZONES.TERRITORY); // discard prevented
      expect(p2.deck.length).toBe(0); // draw still executed
    });

    test("cannot_be_prevented and regardless bypass active prevent rules", () => {
      const src = createCard({ id: "p_src", Name: "Blocker", zone: ZONES.TERRITORY, ownerId: "p1" });
      const cbpCard = createCard({
        id: "cbp1",
        Name: "Unpreventable Hero",
        Type: "Hero",
        Alignment: "Good",
        zone: ZONES.BATTLEFIELD,
        ownerId: "p2",
        modifiers: [{ modifier_type: "cannot_be_prevented", applies_to: "all_abilities" }],
      });
      const regCard = createCard({
        id: "reg1",
        Name: "Regardless Hero",
        Type: "Hero",
        Alignment: "Good",
        zone: ZONES.BATTLEFIELD,
        ownerId: "p2",
      });
      const d1 = createCard({ id: "d1", Name: "D1", zone: ZONES.DECK, ownerId: "p2" });
      const d2 = createCard({ id: "d2", Name: "D2", zone: ZONES.DECK, ownerId: "p2" });
      p1.territory.push(src);
      state.battlefield.push(cbpCard, regCard);
      p2.deck.push(d1, d2);

      AstEffectRunner.runSingleEffect(
        {
          action: AST_ACTIONS.PREVENT,
          duration: "permanent",
          target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "opponent", scope: ["in_play"], target_type: "character" },
        },
        { room, player: p1, card: src, item: { cardId: src.id } }
      );

      const abCbp = {
        ability_id: "ab_cbp",
        effects: [{ step: 1, action: AST_ACTIONS.DRAW, count: { fixed_value: 1 }, target: { zone_owner: "controller" } }],
      };
      const cbpRes = AstEffectRunner.runAbility(abCbp, { room, player: p2, card: cbpCard, item: { cardId: cbpCard.id } });
      expect(cbpRes.preventedByOngoing).toBeUndefined();

      const abReg = {
        ability_id: "ab_reg",
        modifiers: [{ modifier_type: "regardless" }],
        effects: [{ step: 1, action: AST_ACTIONS.DRAW, count: { fixed_value: 1 }, target: { zone_owner: "controller" } }],
      };
      const regRes = AstEffectRunner.runAbility(abReg, { room, player: p2, card: regCard, item: { cardId: regCard.id } });
      expect(regRes.preventedByOngoing).toBeUndefined();
      expect(p2.deck.length).toBe(0);

      // Phase/battle/turn expiry cleanup
      PreventService.onTurnEnd(room);
      expect(PreventService.getActivePreventions(room)).toHaveLength(1); // permanent stays
      PreventService.removeById(room, PreventService.getActivePreventions(room)[0].id);
      expect(PreventService.getActivePreventions(room)).toHaveLength(0);
    });
  });

  describe("4. ProtectionStatusService isProtected synchronization", () => {
    test("Syncs isProtected for dynamic protection aura and clears when aura stops", () => {
      const auraSrc = createCard({ id: "a1", Name: "Fortress Aura", Type: "Fortress", zone: ZONES.TERRITORY, ownerId: "p1" });
      const ally = createCard({ id: "ally1", Name: "Ally Hero", Type: "Hero", Alignment: "Good", zone: ZONES.BATTLEFIELD, ownerId: "p1" });
      p1.territory.push(auraSrc);
      state.battlefield.push(ally);

      const store = AbilityExecutionLedger.ensureStore(room);
      store.entries.push({
        execId: "exec_aura_1",
        cardId: auraSrc.id,
        isOngoing: true,
        status: EXECUTION_STATUS.ACTIVE,
        steps: [
          {
            action: AST_ACTIONS.SET_IMMUNITY,
            reverted: false,
            snapshot: {
              action: AST_ACTIONS.SET_IMMUNITY,
              isDynamicAura: true,
              protectionDef: {
                actions: ["discard"],
                matchesTarget: (_r, c) => c.id === ally.id,
              },
            },
          },
        ],
      });

      ProtectionStatusService.sync(room);
      expect(ally.isProtected).toBe(true);

      // When aura becomes negated/inactive, NegateStatusService.sync clears isProtected
      store.entries[0].status = EXECUTION_STATUS.NEGATED;
      NegateStatusService.sync(room);
      expect(ally.isProtected).toBe(false);
    });
  });
});

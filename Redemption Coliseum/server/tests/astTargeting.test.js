// server/tests/astTargeting.test.js
const { TargetSelectionService } = require("../src/ast/TargetSelectionService");
const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
const { ResolveChronicleCommand } = require("../src/commands/ResolveChronicleCommand");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { AbilityResolver } = require("../src/ast/AbilityResolver");
const { EffectChronicleService } = require("../src/services/EffectChronicleService");
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { ZONES } = require("../../shared/zones");
const { AST_ACTIONS, AST_SELECTION_MODES, AST_SCOPES, AST_ZONE_OWNERS } = require("../../shared/astConstants");
const { CHRONICLE_ACTIONS } = require("../../shared/effectChronicleConstants");
const { AstEffectRunner } = require("../src/ast/AstEffectRunner");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const { AdvantageEvaluator } = require("../src/ast/AdvantageEvaluator");
const { ProtectionService } = require("../../shared/rules/ProtectionService");
const { StateFilterEvaluator } = require("../../shared/rules/StateFilterEvaluator");
const { MoveCardCommand } = require("../src/commands/MoveCardCommand");
const { PhaseTransitionService } = require("../src/services/PhaseTransitionService");
const { moveCard } = require("../src/services/cardService");
const { MAX_HAND_SIZE } = require("../../shared/card-constants");
const { PHASES } = require("../../shared/phases");

describe("AST Interactive Targeting - Phase 2", () => {
  let room;
  let state;
  let player1;
  let player2;
  let client1;

  beforeEach(() => {
    state = new RoomState();
    player1 = new PlayerState();
    player1.sessionId = "p1";
    player1.name = "Player 1";

    player2 = new PlayerState();
    player2.sessionId = "p2";
    player2.name = "Player 2";

    state.players.set("p1", player1);
    state.players.set("p2", player2);

    client1 = { sessionId: "p1", send: jest.fn() };

    room = {
      state,
      clients: [client1],
      cardLookup: new Map(),
      broadcastGameLog: jest.fn(),
      broadcast: jest.fn(),
    };

    room.abilityResolver = new AbilityResolver(room);
  });

  function createTestCard(id, templateId, name, zone, ownerId, extra = {}) {
    const card = new Card();
    card.id = id;
    card.templateId = templateId;
    card.Name = name;
    card.zone = zone;
    card.controllerId = ownerId;
    card.originalOwnerId = ownerId;
    Object.assign(card, extra);
    room.cardLookup.set(id, card);
    if (zone === ZONES.BATTLEFIELD) {
      state.battlefield.push(card);
    } else {
      const p = state.players.get(ownerId);
      if (p && p[zone]) p[zone].push(card);
    }
    return card;
  }

  describe("1. TargetSelectionService.resolveEligibleTargets", () => {
    test("filters evil characters in opponent territory", () => {
      createTestCard("c_good1", "101", "Hero 1", ZONES.TERRITORY, "p1", { Alignment: "Good", IsCharacter: true });
      const evilOpponent = createTestCard("c_evil1", "201", "Demon 1", ZONES.TERRITORY, "p2", { Alignment: "Evil", IsCharacter: true });
      createTestCard("c_evilSelf", "202", "Demon 2", ZONES.TERRITORY, "p1", { Alignment: "Evil", IsCharacter: true });

      const targetDef = {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        scope: AST_SCOPES.IN_PLAY,
        zone_owner: AST_ZONE_OWNERS.OPPONENT,
        target_type: "character",
        alignment: "evil",
        count: { fixed_value: 1 },
      };

      const result = TargetSelectionService.resolveEligibleTargets(room, player1, targetDef);
      expect(result.targetType).toBe("card");
      expect(result.eligibleCardIds).toEqual([evilOpponent.id]);
      expect(result.requiresSelection).toBe(true);
      expect(result.minTargets).toBe(1);
    });

    test("generates eligible piles for deck targeting across players", () => {
      const targetDef = {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        scope: AST_SCOPES.DECK,
        zone_owner: AST_ZONE_OWNERS.EITHER,
        target_type: "deck",
        count: { fixed_value: 1 },
      };

      const result = TargetSelectionService.resolveEligibleTargets(room, player1, targetDef);
      expect(result.targetType).toBe("pile");
      expect(result.eligiblePiles.length).toBe(2);
      expect(result.eligiblePiles[0].id).toBe("p1:deck");
      expect(result.eligiblePiles[1].id).toBe("p2:deck");
      expect(result.requiresSelection).toBe(true);
    });

    test("correctly recognizes Amminadab target_type 'top card' in scope 'deck' as pile targeting", () => {
      const amminadabTargetDef = {
        selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        zone_owner: AST_ZONE_OWNERS.EITHER,
        scope: "deck",
        target_type: "top card",
        count: { fixed_value: 1 },
      };

      const result = TargetSelectionService.resolveEligibleTargets(room, player1, amminadabTargetDef);
      expect(result.targetType).toBe("pile");
      expect(result.eligiblePiles.length).toBe(2);
      expect(result.requiresSelection).toBe(true);
      expect(result.promptText).toBe("Select a target deck to discard from");
    });
  });

  describe("2. TargetSelectionService.validateSelection", () => {
    test("validates legitimate and rejects fraudulent card targets", () => {
      const eligible = {
        targetType: "card",
        eligibleCardIds: ["c1", "c2"],
        minTargets: 1,
        maxTargets: 1,
      };

      expect(TargetSelectionService.validateSelection({ selectedCardIds: ["c1"] }, eligible).valid).toBe(true);
      expect(TargetSelectionService.validateSelection({ selectedCardIds: ["c_hacker"] }, eligible).valid).toBe(false);
      expect(TargetSelectionService.validateSelection({ selectedCardIds: ["c1", "c2"] }, eligible).valid).toBe(false);
      expect(TargetSelectionService.validateSelection({ selectedCardIds: [] }, eligible).valid).toBe(false);
    });

    test("validates legitimate and rejects invalid pile targets", () => {
      const eligible = {
        targetType: "pile",
        eligiblePiles: [{ id: "p1:deck" }, { id: "p2:deck" }],
        minTargets: 1,
        maxTargets: 1,
      };

      expect(TargetSelectionService.validateSelection({ selectedPileId: "p2:deck" }, eligible).valid).toBe(true);
      expect(TargetSelectionService.validateSelection({ selectedPileId: "p3:deck" }, eligible).valid).toBe(false);
      expect(TargetSelectionService.validateSelection({}, eligible).valid).toBe(false);
    });
  });

  describe("3. SelectTargetCommand Execution & Undo Reversal", () => {
    test("executes targeted card discard and reverses cleanly via undo", () => {
      const edict = createTestCard("c_edict", "-2097085070", "Samuel's Edict", ZONES.TERRITORY, "p1");
      const evil = createTestCard("e1", "201", "Evil Character", ZONES.TERRITORY, "p2", {
        Alignment: "Evil",
        IsCharacter: true,
      });

      EffectChronicleService.enqueueCards(room, [edict], "p1", "ACTIVATE_ABILITY");
      expect(state.effectChronicle.items.length).toBe(1);

      const cmd = new SelectTargetCommand(room, client1);
      cmd.execute({
        itemId: state.effectChronicle.items[0].id,
        selectedCardIds: [evil.id],
      });

      expect(player2.territory.length).toBe(0);
      expect(player2.discard.length).toBe(1);
      expect(player2.discard[0].id).toBe(evil.id);
      expect(state.effectChronicle.items.length).toBe(0);
      expect(cmd.canUndo).toBe(true);

      // Rollback via Undo
      cmd.undo();
      expect(player2.discard.length).toBe(0);
      expect(player2.territory.length).toBe(1);
      expect(player2.territory[0].id).toBe(evil.id);
      expect(state.effectChronicle.items.length).toBe(1);
    });

    test("executes targeted pile discard and reverses cleanly via undo", () => {
      const topDeck = createTestCard("d_opp", "301", "Opponent Top Card", ZONES.DECK, "p2");
      const edict = createTestCard("c_source", "-2097085070", "Source Ability", ZONES.TERRITORY, "p1");

      EffectChronicleService.enqueueCards(room, [edict], "p1", "ACTIVATE_ABILITY");

      const cmd = new SelectTargetCommand(room, client1);
      cmd.execute({
        itemId: state.effectChronicle.items[0].id,
        selectedPileId: "p2:deck",
      });

      expect(player2.deck.length).toBe(0);
      expect(player2.discard.length).toBe(1);
      expect(player2.discard[0].id).toBe(topDeck.id);
      expect(cmd.canUndo).toBe(true);

      // Rollback pile discard via Undo
      cmd.undo();
      expect(player2.discard.length).toBe(0);
      expect(player2.deck.length).toBe(1);
      expect(player2.deck[0].id).toBe(topDeck.id);
    });

    test("ResolveChronicleCommand does not enable undo when targeting is awaiting", () => {
      createTestCard("e2", "201", "Evil Character", ZONES.TERRITORY, "p2", {
        Alignment: "Evil",
        IsCharacter: true,
      });
      createTestCard("e3", "202", "Evil Character 2", ZONES.TERRITORY, "p2", {
        Alignment: "Evil",
        IsCharacter: true,
      });
      const edict = createTestCard("c_src2", "-2097085070", "Source Ability", ZONES.TERRITORY, "p1");
      EffectChronicleService.enqueueCards(room, [edict], "p1", "ACTIVATE_ABILITY");

      const resolveCmd = new ResolveChronicleCommand(room, client1);
      resolveCmd.execute({
        action: CHRONICLE_ACTIONS.EXECUTE,
        itemId: state.effectChronicle.items[0].id,
      });

      expect(resolveCmd.canUndo).toBe(false);
      expect(state.effectChronicle.items.length).toBe(1);
    });

    test("undo prevents duplicate items in effect chronicle", () => {
      createTestCard("d_top", "302", "Top Card", ZONES.DECK, "p2");
      const edict = createTestCard("c_src3", "-2097085070", "Source Ability", ZONES.TERRITORY, "p1");
      EffectChronicleService.enqueueCards(room, [edict], "p1", "ACTIVATE_ABILITY");

      const cmd = new SelectTargetCommand(room, client1);
      cmd.execute({
        itemId: state.effectChronicle.items[0].id,
        selectedPileId: "p2:deck",
      });
      expect(state.effectChronicle.items.length).toBe(0);

      cmd.undo();
      expect(state.effectChronicle.items.length).toBe(1);

      // Multiple undo invocations must never create duplicate chronicle items
      cmd.undo();
      expect(state.effectChronicle.items.length).toBe(1);
    });
  });

  describe("4. Checkpoint 1: Fast-Path vs Fallback (target_card_ids & uncompiled titles)", () => {
    test("Fast-Path: matches directly via target_card_ids in O(1)", () => {
      const card = createTestCard("c_samuel", "-1028904492", "Samuel, the Anointer [K]", ZONES.TERRITORY, "p1", {
        Alignment: "Good",
        IsCharacter: true,
      });

      const targetDef = {
        target_card_ids: ["-1028904492"],
        card_titles: ["Different Title"], // Bypassed by fast-path
      };

      expect(TargetSelectionService.matchesFilter(card, targetDef)).toBe(true);

      const targetDefOther = {
        target_card_ids: ["999999"],
      };
      expect(TargetSelectionService.matchesFilter(card, targetDefOther)).toBe(false);
    });

    test("Fallback: uncompiled category title matches card via ORDIR and Identifier", () => {
      const card = createTestCard("c_phicol", "12345", "Commander Phicol (LoC)", ZONES.TERRITORY, "p2", {
        Alignment: "Evil",
        IsCharacter: true,
        ORDIR: ["Genesis Card", "Philistine"],
        Identifier: "Philistine",
      });

      const targetDef = {
        target_card_ids: [],
        card_titles: ["Genesis Philistine"],
      };

      expect(TargetSelectionService.matchesFilter(card, targetDef)).toBe(true);

      const nonGenesisPhilistine = createTestCard("c_goliath", "54321", "Goliath", ZONES.TERRITORY, "p2", {
        Alignment: "Evil",
        IsCharacter: true,
        ORDIR: ["I Samuel Card", "Philistine"],
        Identifier: "Philistine Giant",
      });

      expect(TargetSelectionService.matchesFilter(nonGenesisPhilistine, targetDef)).toBe(false);
    });
  });

  describe("5. Mandatory Effect Auto-Targeting Architecture", () => {
    test("Mandatory discard ability with exactly 1 eligible target automatically resolves without client targeting prompt", () => {
      AbilityLookup._loadData()["mandatory_single_discard"] = {
        card_id: "mandatory_single_discard",
        card_name: "Slain by Levites Prototype",
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_discard_single",
                activation_mode: "immediate",
                is_optional: false,
                effects: [
                  {
                    action: "discard",
                    target: {
                      selection_mode: "manual_controller",
                      zone_owner: "either",
                      scope: ["in_play"],
                      target_type: "card",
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

      const sourceCard = createTestCard("c_source_enh", "mandatory_single_discard", "Slain by Levites Prototype", ZONES.TERRITORY, "p1", {
        Alignment: "Good",
        IsEnhancement: true,
      });

      // Exactly ONE evil card in play
      const evilTarget = createTestCard("c_evil_single", "t_ec_1", "Single Evil Character", ZONES.TERRITORY, "p2", {
        Alignment: "Evil",
        IsCharacter: true,
      });

      const item = {
        id: "item_test_auto",
        cardId: sourceCard.id,
        controllerId: "p1",
        title: sourceCard.Name,
        actionType: "activate",
        abilityId: "ab_discard_single",
      };

      const res = room.abilityResolver.resolve(item, {});

      // Must be handled automatically without sending REQUEST_TARGET_SELECTION!
      expect(client1.send).not.toHaveBeenCalledWith(
        "requestTargetSelection",
        expect.anything()
      );
      expect(res.handled).toBe(true);
      expect(res.awaitingTargetSelection).toBeFalsy();
      expect(evilTarget.zone).toBe(ZONES.DISCARD);
    });

    test("Mandatory discard ability with multiple eligible targets prompts for manual selection", () => {
      AbilityLookup._loadData()["mandatory_multi_discard"] = {
        card_id: "mandatory_multi_discard",
        card_name: "Multi Target Discard",
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_discard_multi",
                activation_mode: "immediate",
                is_optional: false,
                effects: [
                  {
                    action: "discard",
                    target: {
                      selection_mode: "manual_controller",
                      zone_owner: "either",
                      scope: ["in_play"],
                      target_type: "card",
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

      const sourceCard = createTestCard("c_source_multi", "mandatory_multi_discard", "Multi Target Discard", ZONES.TERRITORY, "p1", {
        Alignment: "Good",
        IsEnhancement: true,
      });

      // TWO evil cards in play
      createTestCard("c_evil_1", "t_ec_1", "Evil 1", ZONES.TERRITORY, "p2", { Alignment: "Evil", IsCharacter: true });
      createTestCard("c_evil_2", "t_ec_2", "Evil 2", ZONES.TERRITORY, "p2", { Alignment: "Evil", IsCharacter: true });

      const item = {
        id: "item_test_multi",
        cardId: sourceCard.id,
        controllerId: "p1",
        title: sourceCard.Name,
        actionType: "activate",
        abilityId: "ab_discard_multi",
      };

      const res = room.abilityResolver.resolve(item, {});

      // Must pause and send REQUEST_TARGET_SELECTION to the client!
      expect(client1.send).toHaveBeenCalledWith(
        "requestTargetSelection",
        expect.objectContaining({
          abilityId: "ab_discard_multi",
          eligibleCardIds: expect.arrayContaining(["c_evil_1", "c_evil_2"]),
          minTargets: 1,
          maxTargets: 1,
        })
      );
      expect(res.awaitingTargetSelection).toBe(true);
    });

    test("Optional ability or 'up to 1' count with 1 eligible target prompts for client decision", () => {
      AbilityLookup._loadData()["optional_up_to_discard"] = {
        card_id: "optional_up_to_discard",
        card_name: "Up To Discard",
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_discard_up_to",
                activation_mode: "immediate",
                is_optional: false,
                effects: [
                  {
                    action: "discard",
                    target: {
                      selection_mode: "manual_controller",
                      zone_owner: "either",
                      scope: ["in_play"],
                      target_type: "card",
                      alignment: "evil",
                      count: { min_value: 0, max_value: 1, fixed_value: null },
                    },
                  },
                ],
              },
            ],
          },
        },
      };

      const sourceCard = createTestCard("c_source_upto", "optional_up_to_discard", "Up To Discard", ZONES.TERRITORY, "p1", {
        Alignment: "Good",
        IsEnhancement: true,
      });

      // Exactly 1 evil card in play
      createTestCard("c_evil_upto_1", "t_ec_1", "Evil 1", ZONES.TERRITORY, "p2", { Alignment: "Evil", IsCharacter: true });

      const item = {
        id: "item_test_upto",
        cardId: sourceCard.id,
        controllerId: "p1",
        title: sourceCard.Name,
        actionType: "activate",
        abilityId: "ab_discard_up_to",
      };

      const res = room.abilityResolver.resolve(item, {});

      // Because count allows 0 (up to 1, canCancel: true), client MUST be asked!
      expect(client1.send).toHaveBeenCalledWith(
        "requestTargetSelection",
        expect.objectContaining({
          abilityId: "ab_discard_up_to",
          canCancel: true,
          minTargets: 0,
          maxTargets: 1,
        })
      );
      expect(res.awaitingTargetSelection).toBe(true);
    });

    test("Up-to-N banding ability with 1 eligible candidate requests client targeting and does not auto-band", () => {
      AbilityLookup._loadData()["pillar_of_fire_upto_test"] = {
        card_id: "pillar_of_fire_upto_test",
        card_name: "Pillar of Fire Prototype",
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_pillar_band",
                activation_mode: "immediate",
                is_optional: true,
                effects: [
                  {
                    action: "band",
                    target: {
                      selection_mode: "manual_controller",
                      zone_owner: "controller",
                      scope: ["in_play", "hand"],
                      target_type: "hero",
                      alignment: "good",
                      references: ["Exodus"],
                      count: { min_value: 0, max_value: 3 },
                    },
                  },
                ],
              },
            ],
          },
        },
      };

      const pillarCard = createTestCard("c_pillar", "pillar_of_fire_upto_test", "Pillar of Fire", ZONES.BATTLEFIELD, "p1", {
        Alignment: "Good",
        IsEnhancement: true,
      });

      // Exactly 1 Exodus Hero in hand
      const exoHero = createTestCard("c_exo_1", "t_exo_1", "Moses", ZONES.HAND, "p1", {
        Alignment: "Good",
        IsCharacter: true,
        Reference: "Exodus",
      });

      const item = {
        id: "item_pillar_upto",
        cardId: pillarCard.id,
        controllerId: "p1",
        title: pillarCard.Name,
        actionType: "activate",
        abilityId: "ab_pillar_band",
        isOptional: true,
      };

      // Player accepted the optional ability prompt
      const res = room.abilityResolver.resolve(item, { accepted: true });

      // Because it's "up to 3" (canCancel: true, minTargets: 0), it MUST request target selection from player!
      expect(client1.send).toHaveBeenCalledWith(
        "requestTargetSelection",
        expect.objectContaining({
          abilityId: "ab_pillar_band",
          canCancel: true,
          minTargets: 0,
          maxTargets: 1, // Clamped to available eligible targets
          eligibleCardIds: [exoHero.id],
        })
      );
      expect(res.awaitingTargetSelection).toBe(true);
      expect(exoHero.zone).toBe(ZONES.HAND); // Still in hand, not automatically banded!
    });

    test("Fixed 1-target banding ability automatically bands the single eligible candidate once accepted", () => {
      AbilityLookup._loadData()["fixed_band_test"] = {
        card_id: "fixed_band_test",
        card_name: "Fixed Band Hero",
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ab_fixed_band",
                activation_mode: "immediate",
                is_optional: true,
                effects: [
                  {
                    action: "band",
                    target: {
                      selection_mode: "manual_controller",
                      zone_owner: "controller",
                      scope: ["territory"],
                      target_type: "hero",
                      alignment: "good",
                      identifiers: ["Priest"],
                      count: { fixed_value: 1 },
                    },
                  },
                ],
              },
            ],
          },
        },
      };

      const leader = createTestCard("c_leader", "fixed_band_test", "Fixed Band Leader", ZONES.BATTLEFIELD, "p1", {
        Alignment: "Good",
        IsCharacter: true,
      });

      state.currentPhase = "battle";
      state.activePlayer = "p1";

      // Exactly 1 Priest in territory
      const priest = createTestCard("c_priest", "t_priest", "Aaron", ZONES.TERRITORY, "p1", {
        Alignment: "Good",
        IsCharacter: true,
        Identifier: "Priest",
      });

      const item = {
        id: "item_fixed_band",
        cardId: leader.id,
        controllerId: "p1",
        title: leader.Name,
        actionType: "activate",
        abilityId: "ab_fixed_band",
        isOptional: true,
      };

      // Player accepted the optional prompt
      const res = room.abilityResolver.resolve(item, { accepted: true });

      // Fixed 1-target band automatically targets and brings Aaron into battle!
      expect(client1.send).not.toHaveBeenCalledWith("requestTargetSelection", expect.anything());
      expect(res.handled).toBe(true);
      expect(priest.zone).toBe(ZONES.BATTLEFIELD);
    });
  });

  describe("8. REG v11.1.0 Targeting Compliance", () => {
    function createBoardCard(id, name, zone, ownerId, extra = {}) {
      const card = new Card();
      card.id = id;
      card.templateId = extra.templateId || id;
      card.Name = name;
      card.zone = zone;
      card.ownerId = ownerId;
      card.originalOwnerId = ownerId;
      card.controllerId = ownerId;
      Object.assign(card, extra);
      room.cardLookup.set(id, card);
      if (zone === ZONES.BATTLEFIELD) {
        state.battlefield.push(card);
      } else {
        const p = state.players.get(ownerId);
        if (p && p[zone]) p[zone].push(card);
      }
      return card;
    }

    test("Set-aside cards in territory are included for All Other Effects in_play, excluded from territory/band/set-aside/play_advantage/zoneProtection, and cleared on zone exit", () => {
      const saHero = createBoardCard("h_sa", "Enoch", ZONES.TERRITORY, "p2", {
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        isSetAside: true,
        setAsideRounds: 2,
      });
      saHero.counters.set("setaside", 2);
      saHero._zoneProtection = { all_cards: true, scope: ["deck"] };

      const src = createBoardCard("ec_src", "Babylon", ZONES.BATTLEFIELD, "p1", {
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
      });

      // StateFilterEvaluator recognizes logical set_aside in territory
      expect(StateFilterEvaluator.matchesSingleState(saHero, "set_aside")).toBe(true);

      // ProtectionService ignores set-aside cards as active zone protectors (REG 2704)
      expect(ProtectionService.isZoneProtected(room, player2, ZONES.DECK, src, AST_ACTIONS.DISCARD)).toBe(false);

      // AdvantageEvaluator play_advantage excludes logical set-aside cards in territory
      expect(AdvantageEvaluator.countPlayerCards(room, player2, { includeOutOfPlayBoard: false })).toBe(0);
      expect(AdvantageEvaluator.countPlayerCards(room, player2, { includeOutOfPlayBoard: true })).toBe(1);

      // All Other Effects* with playing-surface scope ["in_play", "set_aside"] (or omitted scope) include logical set-aside cards,
      // while explicit ["in_play"] excludes set-aside cards per REG v11.1.0 lines 406-408 & 476-480
      for (const action of [AST_ACTIONS.DISCARD, AST_ACTIONS.BOUNCE, AST_ACTIONS.SHUFFLE, AST_ACTIONS.CAPTURE, AST_ACTIONS.MODIFY_STATS]) {
        const eligiblePlayingSurface = TargetSelectionService.resolveEligibleTargets(
          room,
          player1,
          { scope: [AST_SCOPES.IN_PLAY, AST_SCOPES.SET_ASIDE], zone_owner: "opponent", target_type: "hero" },
          { room, sourceCard: src, actionType: action }
        );
        expect(eligiblePlayingSurface.eligibleCardIds).toEqual([saHero.id]);

        const eligibleDefaultFallback = TargetSelectionService.resolveEligibleTargets(
          room,
          player1,
          { zone_owner: "opponent", target_type: "hero" },
          { room, sourceCard: src, actionType: action }
        );
        expect(eligibleDefaultFallback.eligibleCardIds).toEqual([saHero.id]);

        const eligibleExplicitInPlay = TargetSelectionService.resolveEligibleTargets(
          room,
          player1,
          { scope: [AST_SCOPES.IN_PLAY], zone_owner: "opponent", target_type: "hero" },
          { room, sourceCard: src, actionType: action }
        );
        expect(eligibleExplicitInPlay.eligibleCardIds).toEqual([]);
      }

      // Explicit territory scope, Band, Add to Battle, and Set-Aside exclude logical set-aside cards
      const terrOnly = TargetSelectionService.resolveEligibleTargets(
        room,
        player1,
        { scope: [AST_SCOPES.TERRITORY], zone_owner: "opponent", target_type: "hero" },
        { room, sourceCard: src, actionType: AST_ACTIONS.DISCARD }
      );
      expect(terrOnly.eligibleCardIds).toEqual([]);

      const saAgain = TargetSelectionService.resolveEligibleTargets(
        room,
        player1,
        { scope: [AST_SCOPES.IN_PLAY], zone_owner: "opponent", target_type: "hero" },
        { room, sourceCard: src, actionType: AST_ACTIONS.SET_ASIDE }
      );
      expect(saAgain.eligibleCardIds).toEqual([]);

      const bandSelf = createBoardCard("h_sa_own", "Gideon", ZONES.TERRITORY, "p1", {
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        isSetAside: true,
        setAsideRounds: 1,
      });
      bandSelf.counters.set("setaside", 1);
      const { BandHandler } = require("../src/ast/handlers/BandHandler");
      const bandEligible = BandHandler._resolveEligibleCandidates(room, player1, { target_type: "hero" }, src);
      expect(bandEligible.eligibleCardIds).not.toContain(bandSelf.id);

      // Moving a set-aside card out of set-aside clears both isSetAside and setAsideRounds
      moveCard(player2, state, room.cardLookup, ZONES.TERRITORY, ZONES.DISCARD, saHero.id, 1, {}, "", "", { isAbilityAction: true });
      const movedSa = room.cardLookup.get(saHero.id);
      expect(movedSa.isSetAside).toBe(false);
      expect(movedSa.setAsideRounds).toBe(0);
    });

    test("REG 505-513 enforces special instant-effect target guards for Lost Souls, Captured Characters, and Face-Down / Inactive Artifacts", () => {
      const src = createBoardCard("h_src", "David", ZONES.BATTLEFIELD, "p1", {
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
      });
      const normalEc = createBoardCard("ec_norm", "Philistine", ZONES.TERRITORY, "p2", {
        Type: "Evil Character",
        Alignment: "Evil",
        IsCharacter: true,
      });
      const printedLs = createBoardCard("ls_lob", "Lost Soul", ZONES.LAND_OF_BONDAGE, "p2", {
        Type: "Lost Soul",
        isLostSoul: true,
      });
      const capHuman = createBoardCard("cap_hum", "Captured Prophet", ZONES.LAND_OF_BONDAGE, "p2", {
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        IsHuman: true,
        isCaptured: true,
      });
      const capAngel = createBoardCard("cap_ang", "Captured Cherub", ZONES.LAND_OF_BONDAGE, "p2", {
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        IsHuman: false,
        isCaptured: true,
      });
      const faceDownCard = createBoardCard("fd_art", "Hidden Covenant", ZONES.TERRITORY, "p2", {
        Type: "Artifact",
        isFaceDown: true,
      });

      // Generic "card" excludes Lost Souls, Captured Characters, and Face-down cards
      const generic = TargetSelectionService.resolveEligibleTargets(
        room,
        player1,
        { scope: [AST_SCOPES.IN_PLAY, AST_SCOPES.LAND_OF_BONDAGE], zone_owner: "opponent", target_type: "card" },
        { room, sourceCard: src, actionType: AST_ACTIONS.DISCARD }
      );
      expect(generic.eligibleCardIds).toEqual([normalEc.id]);

      // Explicitly targeting Lost Souls matches printed Lost Souls + captured humans (in in_play!), rejects captured non-human
      const lsTargets = TargetSelectionService.resolveEligibleTargets(
        room,
        player1,
        { scope: [AST_SCOPES.IN_PLAY], zone_owner: "opponent", target_type: "lost_soul" },
        { room, sourceCard: src, actionType: AST_ACTIONS.BOUNCE }
      );
      expect(lsTargets.eligibleCardIds).toEqual(expect.arrayContaining([printedLs.id, capHuman.id]));
      expect(lsTargets.eligibleCardIds).not.toContain(capAngel.id);

      // Explicitly targeting captured matches both captured human and non-human, excluding printed Lost Soul
      const capTargets = TargetSelectionService.resolveEligibleTargets(
        room,
        player1,
        { scope: [AST_SCOPES.IN_PLAY], zone_owner: "opponent", target_type: "character", state_filters: ["captured"] },
        { room, sourceCard: src, actionType: AST_ACTIONS.DISCARD }
      );
      expect(capTargets.eligibleCardIds).toEqual(expect.arrayContaining([capHuman.id, capAngel.id]));
      expect(capTargets.eligibleCardIds).not.toContain(printedLs.id);

      // Face-down card blocked unless face_down/inactive/artifact_pile OR automatic_all of type "artifact"
      const faceDownAllowed = TargetSelectionService.resolveEligibleTargets(
        room,
        player1,
        { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: [AST_SCOPES.IN_PLAY], zone_owner: "opponent", target_type: "artifact" },
        { room, sourceCard: src, actionType: AST_ACTIONS.DISCARD }
      );
      expect(faceDownAllowed.eligibleCardIds).toEqual([faceDownCard.id]);

      const faceDownSingleBlocked = TargetSelectionService.resolveEligibleTargets(
        room,
        player1,
        { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.IN_PLAY], zone_owner: "opponent", target_type: "artifact" },
        { room, sourceCard: src, actionType: AST_ACTIONS.DISCARD }
      );
      expect(faceDownSingleBlocked.eligibleCardIds).toEqual([]);
    });

    test("REG 515-530 attached followers move with host on Band/Withdraw/Set-Aside/Discard/Shuffle/Bounce (incl. Hand-Limit Overflow) & occupied Site leaves Lost Soul in play with Undo", () => {
      state.currentPhase = PHASES.BATTLE;
      state.activePlayer = "p1";

      // 1. Band + Withdraw with attached weapon
      const leader = createBoardCard("h_lead", "Joshua", ZONES.BATTLEFIELD, "p1", { Type: "Hero", Alignment: "Good", IsCharacter: true });
      const ally = createBoardCard("h_ally", "Caleb", ZONES.TERRITORY, "p1", { Type: "Hero", Alignment: "Good", IsCharacter: true });
      const spear = createBoardCard("wpn_sp", "Javelin", ZONES.TERRITORY, "p1", { Type: "GE", Alignment: "Good", Class: "Weapon", IsEnhancement: true, attachedTo: ally.id });

      const bandRes = AstEffectRunner.runSingleEffect(
        { action: AST_ACTIONS.BAND, target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, zone_owner: "controller", scope: ["territory"], target_type: "hero", count: { fixed_value: 1 } } },
        { room, player: player1, item: { cardId: leader.id }, options: { targetCardIds: [ally.id] } }
      );
      expect(bandRes.handled).toBe(true);
      expect(room.cardLookup.get(spear.id).zone).toBe(ZONES.BATTLEFIELD);
      expect(room.cardLookup.get(spear.id).attachedTo).toBe(ally.id);

      const withdrawRes = AstEffectRunner.runSingleEffect(
        { action: AST_ACTIONS.WITHDRAW, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: "controller", scope: ["battle"], target_type: "hero" } },
        { room, player: player1, item: { cardId: leader.id } }
      );
      expect(withdrawRes.handled).toBe(true);
      expect(room.cardLookup.get(ally.id).zone).toBe(ZONES.TERRITORY);
      expect(room.cardLookup.get(spear.id).zone).toBe(ZONES.TERRITORY);
      expect(room.cardLookup.get(spear.id).attachedTo).toBe(ally.id);

      EffectMutationReverser.revertSnapshot(room, withdrawRes.snapshot, player1);
      expect(room.cardLookup.get(spear.id).zone).toBe(ZONES.BATTLEFIELD);

      // 2. Bounce with full hand overflows attached Artifact to ZONES.ARTIFACT face-down, Character to TERRITORY, Enhancement to DISCARD
      for (let i = 0; i < MAX_HAND_SIZE; i++) {
        createBoardCard(`fill_${i}`, `Filler ${i}`, ZONES.HAND, "p1", { Type: "Hero" });
      }
      const hostChar = createBoardCard("h_host", "Solomon", ZONES.TERRITORY, "p1", { Type: "Hero", Alignment: "Good", IsCharacter: true });
      const attArt = createBoardCard("att_art", "Ark of the Covenant", ZONES.TERRITORY, "p1", { Type: "Artifact", Alignment: "Good", attachedTo: hostChar.id });
      const attEnh = createBoardCard("att_enh", "Golden Shield", ZONES.TERRITORY, "p1", { Type: "GE", Alignment: "Good", Class: "Weapon", attachedTo: hostChar.id });

      const bounceRes = AstEffectRunner.runSingleEffect(
        { action: AST_ACTIONS.BOUNCE, target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, zone_owner: "controller", scope: ["territory"], target_type: "hero" } },
        { room, player: player1, item: { cardId: leader.id }, options: { targetCardIds: [hostChar.id] } }
      );
      expect(bounceRes.handled).toBe(true);
      expect(room.cardLookup.get(hostChar.id).zone).toBe(ZONES.TERRITORY); // Hero overflow -> Territory
      expect(room.cardLookup.get(attArt.id).zone).toBe(ZONES.ARTIFACT); // Artifact overflow -> Artifact Pile face down
      expect(room.cardLookup.get(attArt.id).isFaceDown).toBe(true);
      expect(room.cardLookup.get(attEnh.id).zone).toBe(ZONES.DISCARD); // Enhancement overflow -> Discard
      expect(room.cardLookup.get(attArt.id).attachedTo).toBeNull();

      EffectMutationReverser.revertSnapshot(room, bounceRes.snapshot, player1);
      expect(room.cardLookup.get(attArt.id).zone).toBe(ZONES.TERRITORY);
      expect(room.cardLookup.get(attArt.id).attachedTo).toBe(hostChar.id);
      expect(room.cardLookup.get(attEnh.id).zone).toBe(ZONES.TERRITORY);
      expect(room.cardLookup.get(attEnh.id).attachedTo).toBe(hostChar.id);

      // 3. Occupied Site discarded leaves Lost Soul in play with attachedTo = null and restores on Undo
      const site = createBoardCard("site_1", "Babylon", ZONES.TERRITORY, "p2", { Type: "Site", Alignment: "Evil" });
      const siteLs = createBoardCard("ls_site", "Lost Soul in Site", ZONES.LAND_OF_BONDAGE, "p2", { Type: "Lost Soul", isLostSoul: true, attachedTo: site.id });
      const siteDiscard = AstEffectRunner.runSingleEffect(
        { action: AST_ACTIONS.DISCARD, target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, zone_owner: "opponent", scope: ["territory"], target_type: "site" } },
        { room, player: player1, item: { cardId: leader.id }, options: { targetCardIds: [site.id] } }
      );
      expect(room.cardLookup.get(site.id).zone).toBe(ZONES.DISCARD);
      expect(room.cardLookup.get(siteLs.id).zone).toBe(ZONES.LAND_OF_BONDAGE);
      expect(room.cardLookup.get(siteLs.id).attachedTo).toBeNull();

      EffectMutationReverser.revertSnapshot(room, siteDiscard.snapshot, player1);
      expect(room.cardLookup.get(site.id).zone).toBe(ZONES.TERRITORY);
      expect(room.cardLookup.get(siteLs.id).attachedTo).toBe(site.id);

      // 4. Shuffle host also shuffles attached weapon into owner deck
      createBoardCard("p1_deck_a", "Deck Card", ZONES.DECK, "p1", { Type: "Hero" });
      const shufRes = AstEffectRunner.runSingleEffect(
        { action: AST_ACTIONS.SHUFFLE, target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, zone_owner: "controller", scope: ["territory"], target_type: "hero" } },
        { room, player: player1, item: { cardId: leader.id }, options: { targetCardIds: [hostChar.id] } }
      );
      expect(room.cardLookup.get(hostChar.id).zone).toBe(ZONES.DECK);
      expect(room.cardLookup.get(attEnh.id).zone).toBe(ZONES.DECK);
      expect(player1.deck.length).toBe(4); // p1_deck_a + hostChar + attArt + attEnh
      EffectMutationReverser.revertSnapshot(room, shufRes.snapshot, player1);
      expect(player1.deck.map((c) => c.id)).toEqual(["p1_deck_a"]);
      expect(room.cardLookup.get(attEnh.id).attachedTo).toBe(hostChar.id);
    });

    test("REG 426-427 automatic_self validates target_type and REG 499-503 handles deck-removal in-play exception, reveal log, multi-card mill, and duplicate rejection", () => {
      const convertedHero = createBoardCard("self_conv", "Converted Character", ZONES.TERRITORY, "p1", {
        Type: "Hero",
        inGameType: "Evil Character",
        inGameAlignment: "Evil",
      });

      const abThisHero = {
        ability_id: "self_hero_only",
        effects: [{ action: AST_ACTIONS.DISCARD, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF, target_type: "hero" } }],
      };
      const abThisCard = {
        ability_id: "self_any_card",
        effects: [{ action: AST_ACTIONS.DISCARD, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF, target_type: "card" } }],
      };

      expect(room.abilityResolver._evaluateAbilityViability(abThisHero, player1, convertedHero).viable).toBe(false);
      expect(room.abilityResolver._evaluateAbilityViability(abThisCard, player1, convertedHero).viable).toBe(true);

      // Multi-card deck discard (top 2) + reveal log
      const top1 = createBoardCard("dk_1", "Card One", ZONES.DECK, "p2", { Type: "Hero" });
      const top2 = createBoardCard("dk_2", "Card Two", ZONES.DECK, "p2", { Type: "Evil Character" });
      createBoardCard("dk_3", "Card Three", ZONES.DECK, "p2", { Type: "Artifact" });
      const millRes = AstEffectRunner.runSingleEffect(
        { action: AST_ACTIONS.DISCARD, target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: ["deck"], target_type: "deck", count: { fixed_value: 2 } } },
        { room, player: player1, item: { cardId: "self_conv" }, options: { targetPileId: "p2:deck" } }
      );
      expect(millRes.handled).toBe(true);
      expect(player2.discard.map((c) => c.id)).toEqual([top1.id, top2.id]);
      expect(millRes.logEntry).toContain("reveals and moves");

      // REG 500: Deck Lost Soul moved to in-play location enters play (territory redirects to Land of Bondage, battlefield stays in play)
      const deckLs = createBoardCard("dk_ls", "Deck Lost Soul", ZONES.DECK, "p2", { Type: "Lost Soul", isLostSoul: true });
      AstEffectRunner.runSingleEffect(
        { action: AST_ACTIONS.TAKE, destination: "territory", target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: ["deck"], target_type: "lost_soul" } },
        { room, player: player2, item: { cardId: "self_conv" }, options: { targetCardIds: [deckLs.id] } }
      );
      expect(room.cardLookup.get(deckLs.id).zone).toBe(ZONES.LAND_OF_BONDAGE);

      // Duplicate ID rejection in validateSelection
      expect(
        TargetSelectionService.validateSelection(
          { selectedCardIds: ["c1", "c1"] },
          { targetType: "card", eligibleCardIds: ["c1", "c2"], minTargets: 2, maxTargets: 2 }
        )
      ).toEqual({ valid: false, reason: "DUPLICATE_TARGET_ID" });
    });

    test("REG 495-497 sequential re-validation skips target moved out of play and REG 486-493 tracks last_played / next_played across zones & phase reset", () => {
      state.currentPhase = PHASES.BATTLE;
      state.activePlayer = "p1";

      const targetEc = createBoardCard("seq_ec", "Target EC", ZONES.BATTLEFIELD, "p2", {
        Type: "Evil Character",
        Alignment: "Evil",
        Strength: "4",
        Toughness: "4",
        IsCharacter: true,
      });
      const sourceHero = createBoardCard("seq_h", "Sequential Hero", ZONES.HAND, "p1", {
        Type: "Hero",
        Alignment: "Good",
        Strength: "5",
        Toughness: "5",
        IsCharacter: true,
      });

      // Play Sequential Hero via MoveCardCommand -> records in PhasePlayTracker
      new MoveCardCommand(room, client1).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: sourceHero.id });

      const multiStepAb = {
        ability_id: "seq_ab",
        effects: [
          { step: 1, action: AST_ACTIONS.DISCARD, target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, zone_owner: "opponent", scope: ["battle"], target_type: "evil_character" } },
          { step: 2, action: AST_ACTIONS.MODIFY_STATS, strength_mod: -3, toughness_mod: -3, target: { selection_mode: AST_SELECTION_MODES.CHAINED_TARGET, scope: ["in_play"] } },
        ],
      };
      const stepRes = AstEffectRunner.runAbility(multiStepAb, {
        room,
        player: player1,
        item: { cardId: sourceHero.id },
        options: { targetCardIds: [targetEc.id], specialInitiativeDeclined: true },
      });
      expect(stepRes.handled).toBe(true);
      // Step 1 moved targetEc to Discard -> Step 2 (in_play) MUST do nothing (counters remain 0)
      expect(room.cardLookup.get(targetEc.id).zone).toBe(ZONES.DISCARD);
      expect(room.cardLookup.get(targetEc.id).counters.get("strength_mod") || 0).toBe(0);

      // REG 486-493: Next played Enhancement (even after being discarded) and Last played Character before it
      state.battle.initiativePlayerId = "p1";
      const nextEnh = createBoardCard("seq_enh", "Battle Prayer", ZONES.HAND, "p1", {
        Type: "GE",
        Alignment: "Good",
        IsEnhancement: true,
      });
      const enhMove = new MoveCardCommand(room, client1);
      enhMove.execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: nextEnh.id });
      moveCard(player1, state, room.cardLookup, ZONES.BATTLEFIELD, ZONES.DISCARD, nextEnh.id, 1, {}, "", "", { isAbilityAction: true });

      const nextRes = TargetSelectionService.resolveEligibleTargets(
        room,
        player1,
        { scope: [AST_SCOPES.ANY], zone_owner: "controller", state_filters: ["next_played"] },
        { room, sourceCard: sourceHero }
      );
      expect(nextRes.eligibleCardIds).toEqual([nextEnh.id]);

      const lastRes = TargetSelectionService.resolveEligibleTargets(
        room,
        player1,
        { scope: [AST_SCOPES.ANY], zone_owner: "controller", target_type: "hero", state_filters: ["last_played"] },
        { room, sourceCard: nextEnh }
      );
      expect(lastRes.eligibleCardIds).toEqual([sourceHero.id]);

      // Undo removes enh play entry
      enhMove.undo();
      const afterUndoNext = TargetSelectionService.resolveEligibleTargets(
        room,
        player1,
        { scope: [AST_SCOPES.ANY], zone_owner: "controller", state_filters: ["next_played"] },
        { room, sourceCard: sourceHero }
      );
      expect(afterUndoNext.eligibleCardIds).toEqual([]);

      // Phase transition resets phase play tracking
      room.phaseService = {
        advancePhase: jest.fn((st) => {
          st.currentPhase = PHASES.DISCARD;
          return { movedCards: [] };
        }),
      };
      PhaseTransitionService.executePhaseAdvance(room, state, player1);
      const afterPhaseReset = TargetSelectionService.resolveEligibleTargets(
        room,
        player1,
        { scope: [AST_SCOPES.ANY], zone_owner: "controller", state_filters: ["last_played"] },
        { room, sourceCard: nextEnh }
      );
      expect(afterPhaseReset.eligibleCardIds).toEqual([]);
    });

    test("REG v11.1.0 targeting pass: automatic_self identity, either+automatic_all private piles, used_by self, and vanilla Meek Lost Soul", () => {
      const { BattleTriggerService } = require("../src/services/BattleTriggerService");
      const { ProtectionService } = require("../../shared/rules/ProtectionService");
      const { SideAttributeEvaluator } = require("../../shared/rules/SideAttributeEvaluator");

      // 1. automatic_self with empty card_titles/target_card_ids only matches sourceCard itself
      const abelTerr = createBoardCard("c_abel", "Abel (Pi)", ZONES.TERRITORY, "p1", {
        templateId: "-202604392",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
      });
      const otherHeroBf = createBoardCard("c_other_hero", "David", ZONES.BATTLEFIELD, "p1", {
        templateId: "101",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
      });
      const selfBattleSelector = {
        selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF,
        zone_owner: AST_ZONE_OWNERS.CONTROLLER,
        scope: [AST_SCOPES.BATTLE],
        target_type: "hero",
        card_titles: [],
        target_card_ids: [],
      };
      expect(
        TargetSelectionService.resolveEligibleTargets(room, player1, selfBattleSelector, {
          room,
          sourceCard: abelTerr,
          actionType: "condition_check",
        }).eligibleCardIds
      ).toEqual([]);
      expect(
        TargetSelectionService.resolveEligibleTargets(room, player1, selfBattleSelector, {
          room,
          sourceCard: otherHeroBf,
          actionType: "condition_check",
        }).eligibleCardIds
      ).toEqual([otherHeroBf.id]);
      // trigger_subject with automatic_self rejects another card of the same type
      expect(
        BattleTriggerService.matchesTriggerParticipants(
          { trigger_subject: selfBattleSelector },
          { room, player: player1, card: abelTerr, subjectCard: otherHeroBf }
        )
      ).toBe(false);

      // 2. zone_owner: "either" + automatic_all on private pile prompts single player pile choice and affects ONLY chosen pile
      const p1EvilDisc = createBoardCard("p1_ed", "Own Evil Discard", ZONES.DISCARD, "p1", {
        templateId: "201",
        Type: "Evil Character",
        Alignment: "Evil",
      });
      const p2EvilDisc = createBoardCard("p2_ed", "Opp Evil Discard", ZONES.DISCARD, "p2", {
        templateId: "202",
        Type: "Evil Character",
        Alignment: "Evil",
      });
      const p2GoodDisc = createBoardCard("p2_gd", "Opp Good Discard", ZONES.DISCARD, "p2", {
        templateId: "102",
        Type: "Hero",
        Alignment: "Good",
      });
      const banishEvilDiscardTarget = {
        selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
        zone_owner: AST_ZONE_OWNERS.EITHER,
        scope: [AST_SCOPES.DISCARD_PILE],
        alignment: "evil",
      };
      const eitherEligible = TargetSelectionService.resolveEligibleTargets(
        room,
        player1,
        banishEvilDiscardTarget,
        { room, sourceCard: abelTerr, actionType: AST_ACTIONS.BANISH }
      );
      expect(eitherEligible.targetType).toBe("pile");
      expect(eitherEligible.requiresSelection).toBe(true);
      expect(eitherEligible.eligiblePiles.map((p) => p.id)).toEqual(["p1:discard", "p2:discard"]);

      const banishRes = AstEffectRunner.runSingleEffect(
        { action: AST_ACTIONS.BANISH, destination: "banish_pile", target: banishEvilDiscardTarget },
        { room, player: player1, item: { cardId: abelTerr.id }, options: { targetPileId: "p2:discard" } }
      );
      expect(banishRes.handled).toBe(true);
      // Only opponent's evil discard card banished; opponent's good discard and controller's evil discard untouched
      expect(room.cardLookup.get(p2EvilDisc.id).zone).toBe(ZONES.BANISH);
      expect(room.cardLookup.get(p2GoodDisc.id).zone).toBe(ZONES.DISCARD);
      expect(room.cardLookup.get(p1EvilDisc.id).zone).toBe(ZONES.DISCARD);

      // 3. Whole-deck shuffle (488630912 Japheth's Wife): automatic_all + either + scope: ["deck"]
      createBoardCard("j_d1", "Deck A", ZONES.DECK, "p1", { templateId: "301" });
      createBoardCard("j_d2", "Deck B", ZONES.DECK, "p2", { templateId: "302" });
      const japhethAbility = AbilityLookup.getCardLogic("488630912").sides.top.abilities[0];
      const deckEligible = TargetSelectionService.resolveEligibleTargets(
        room,
        player1,
        japhethAbility.effects[0].target,
        { room, sourceCard: abelTerr, actionType: AST_ACTIONS.SHUFFLE }
      );
      expect(deckEligible.targetType).toBe("pile");
      expect(deckEligible.eligiblePiles.map((p) => p.id)).toEqual(["p1:deck", "p2:deck"]);
      const shufRes = AstEffectRunner.runSingleEffect(japhethAbility.effects[0], {
        room,
        player: player1,
        item: { cardId: abelTerr.id },
        options: { targetPileId: "p2:deck" },
      });
      expect(shufRes.handled).toBe(true);
      expect(shufRes.snapshot.deckOrderSnapshots.map((s) => s.playerId)).toEqual(["p2"]);

      // 4. used_by: "self" recognizes unattached battle Enhancement matching source character (761540493 The Rabshakeh)
      const rabshakeh = createBoardCard("c_rab", "The Rabshakeh", ZONES.BATTLEFIELD, "p2", {
        templateId: "761540493",
        Type: "Evil Character",
        Alignment: "Evil",
        Brigade: "Crimson",
        IsCharacter: true,
      });
      const unattachedWeapon = createBoardCard("c_wpn", "Assyrian Spear", ZONES.BATTLEFIELD, "p2", {
        templateId: "401",
        Type: "EE",
        Alignment: "Evil",
        Brigade: "Crimson",
        Class: "Weapon",
        IsEnhancement: true,
      });
      expect(
        TargetSelectionService.matchesFilter(
          unattachedWeapon,
          { target_type: "enhancement", classes: ["Weapon"], used_by: "self" },
          { room, actingPlayer: player2, sourceCard: rabshakeh, candidateZone: ZONES.BATTLEFIELD }
        )
      ).toBe(true);
      expect(
        ProtectionService._matchesUsedBy(unattachedWeapon, "self", rabshakeh, { room })
      ).toBe(true);

      // 5. Vanilla Meek Lost Soul (1231901545) skips ACTIVATE_ABILITY on draw and tabletop fallback
      player1.deck.splice(0, player1.deck.length);
      const meekSoul = createBoardCard("ls_meek", 'Lost Soul "Meek" [Revelation 3:17]', ZONES.DECK, "p1", {
        templateId: "1231901545",
        Type: "Lost Soul",
        IsMeek: true,
        SpecialAbility: "Meek (has no special ability)",
      });
      expect(SideAttributeEvaluator.hasNoExecutableSpecialAbility(meekSoul)).toBe(true);
      // Put a non-soul underneath so replacement draw terminates
      createBoardCard("non_soul_rep", "Replacement Hero", ZONES.DECK, "p1", { templateId: "105", Type: "Hero" });
      const drawRes = moveCard(player1, state, room.cardLookup, ZONES.DECK, ZONES.HAND, 0, 1);
      const divertedMeek = drawRes.divertedCards.find((c) => c.id === meekSoul.id);
      expect(divertedMeek).toBeDefined();
      expect(divertedMeek.availableActions.length).toBe(0);
    });

    test("Multi-zone manual_controller (territory + hand) prompts all valid targets across both zones without auto-selecting when >= 2 targets exist", () => {
      const { BattleTriggerService } = require("../src/services/BattleTriggerService");
      const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
      const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
      const { AST_MESSAGES } = require("../../shared/astConstants");

      state.currentPhase = PHASES.BATTLE;
      state.activePlayer = "p1";

      const p1Sent = [];
      client1.send = jest.fn((msgType, payload) => p1Sent.push({ msgType, payload }));

      const ethan = createBoardCard("c_ethan", "Ethan, Son of Kishi [RR2]", ZONES.BATTLEFIELD, "p1", {
        templateId: "-1937617470",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        Testament: "OT",
        Identifier: "Musician",
        ORDIR: ["Musician", "OT Hero"],
        IsCharacter: true,
      });
      const handMusician = createBoardCard("c_mus_hand", "Asaph (Hand)", ZONES.HAND, "p1", {
        templateId: "mock_mus_hand",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        Testament: "OT",
        Identifier: "Musician",
        ORDIR: ["Musician", "OT Hero"],
        IsCharacter: true,
      });
      const terrMusician = createBoardCard("c_mus_terr", "Heman (Territory)", ZONES.TERRITORY, "p1", {
        templateId: "mock_mus_terr",
        Type: "Hero",
        Alignment: "Good",
        Brigade: "White",
        Testament: "OT",
        Identifier: "Musician",
        ORDIR: ["Musician", "OT Hero"],
        IsCharacter: true,
      });

      // 1. Direct TargetSelectionService check with scope: ["territory", "hand"]
      const eligible = TargetSelectionService.resolveEligibleTargets(
        room,
        player1,
        {
          selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
          zone_owner: AST_ZONE_OWNERS.CONTROLLER,
          scope: ["territory", "hand"],
          target_type: "hero",
          brigades: ["White"],
          alignment: "good",
          testament: "OT",
          identifiers: ["Musician"],
          count: { fixed_value: 1 },
        },
        { room, sourceCard: ethan, actionType: AST_ACTIONS.BAND }
      );
      expect(eligible.requiresSelection).toBe(true);
      expect(eligible.eligibleCardIds).toEqual(expect.arrayContaining([handMusician.id, terrMusician.id]));
      expect(eligible.eligibleCardIds).toHaveLength(2);

      // 2. End-to-end Ethan battle entry flow: accepting band ability MUST prompt with BOTH targets (no silent hand auto-pick)
      BattleTriggerService.handleCardBattleEntry(room, player1, ethan, {
        from: ZONES.TERRITORY,
        to: ZONES.BATTLEFIELD,
      });

      const optPrompt = p1Sent.find((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
      expect(optPrompt).toBeDefined();
      expect(optPrompt.payload.abilityId).toBe("ethan_band_musician");

      new RespondOptionalAbilityCommand(room, client1).execute({
        itemId: optPrompt.payload.itemId,
        accepted: true,
      });

      const targetPrompt = p1Sent.find((m) => m.msgType === AST_MESSAGES.REQUEST_TARGET_SELECTION);
      expect(targetPrompt).toBeDefined();
      expect(targetPrompt.payload.eligibleCardIds).toEqual(expect.arrayContaining([handMusician.id, terrMusician.id]));
      expect(targetPrompt.payload.eligibleCardIds).toHaveLength(2);
      // Neither card should have been silently auto-banded yet
      expect(state.battlefield.some((c) => c.id === handMusician.id)).toBe(false);
      expect(state.battlefield.some((c) => c.id === terrMusician.id)).toBe(false);

      // 3. Player manually selects the Territory Musician -> bands Territory Musician, Hand Musician stays in hand
      new SelectTargetCommand(room, client1).execute({
        itemId: targetPrompt.payload.itemId,
        abilityId: targetPrompt.payload.abilityId,
        selectedCardIds: [terrMusician.id],
      });

      expect(state.battlefield.some((c) => c.id === terrMusician.id)).toBe(true);
      expect(player1.hand.some((c) => c.id === handMusician.id)).toBe(true);
    });

    test("SelectTargetCommand re-prompts client with retryReason and rejectedCardIds on CARD_NOT_ELIGIBLE", () => {
      const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
      const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
      const { EffectChronicleService } = require("../src/services/EffectChronicleService");
      const { ActionType } = require("../../shared/actions");
      const { AST_MESSAGES } = require("../../shared/astConstants");

      state.currentPhase = PHASES.BATTLE;
      state.activePlayer = "p1";
      const p1Sent = [];
      client1.send = jest.fn((msgType, payload) => p1Sent.push({ msgType, payload }));

      const ethan = createBoardCard("ethan_reprompt", "Ethan", ZONES.BATTLEFIELD, "p1", {
        templateId: "ethan_reprompt_tid",
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
      });
      const handMusician = createBoardCard("mus_hand_reprompt", "Musician In Hand", ZONES.HAND, "p1", {
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        Identifier: "Musician",
      });
      const terrMusician = createBoardCard("mus_terr_reprompt", "Musician In Territory", ZONES.TERRITORY, "p1", {
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
        Identifier: "Musician",
      });
      const ineligibleCard = createBoardCard("inelig_card", "Non-Musician Hero", ZONES.TERRITORY, "p1", {
        Type: "Hero",
        Alignment: "Good",
        IsCharacter: true,
      });

      AbilityLookup._loadData()["ethan_reprompt_tid"] = {
        card_id: "ethan_reprompt_tid",
        card_name: "Ethan",
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ethan_band_musician",
                activation_mode: "immediate",
                is_optional: true,
                effects: [
                  {
                    action: AST_ACTIONS.BAND,
                    target: {
                      selection_mode: "manual_controller",
                      scope: [AST_SCOPES.HAND, AST_SCOPES.TERRITORY],
                      zone_owner: "self",
                      target_type: "hero",
                      identifiers: ["Musician"],
                      count: { fixed_value: 1 },
                    },
                  },
                ],
              },
            ],
          },
        },
      };

      try {
        EffectChronicleService.enqueueCards(room, [ethan], "p1", ActionType.RESCUE_ATTEMPT, {
          abilityId: "ethan_band_musician",
          autoExecute: true,
        });

        const optPrompt = p1Sent.find((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
        expect(optPrompt).toBeDefined();
        new RespondOptionalAbilityCommand(room, client1).execute({
          itemId: optPrompt.payload.itemId,
          accepted: true,
        });

        p1Sent.length = 0;

        // Submit ineligible target -> must re-prompt instead of silently returning
        new SelectTargetCommand(room, client1).execute({
          itemId: optPrompt.payload.itemId,
          abilityId: "ethan_band_musician",
          selectedCardIds: [ineligibleCard.id],
        });

        const reprompt = p1Sent.find((m) => m.msgType === AST_MESSAGES.REQUEST_TARGET_SELECTION);
        expect(reprompt).toBeDefined();
        expect(reprompt.payload.retryReason).toContain("CARD_NOT_ELIGIBLE");
        expect(reprompt.payload.rejectedCardIds).toEqual([ineligibleCard.id]);
        expect(reprompt.payload.eligibleCardIds).toEqual(expect.arrayContaining([handMusician.id, terrMusician.id]));
        expect(state.effectChronicle.items.length).toBe(1);

        // Follow-up valid target resolves cleanly
        new SelectTargetCommand(room, client1).execute({
          itemId: optPrompt.payload.itemId,
          abilityId: "ethan_band_musician",
          selectedCardIds: [handMusician.id],
        });

        expect(state.battlefield.some((c) => c.id === handMusician.id)).toBe(true);
        expect(state.effectChronicle.items.length).toBe(0);
      } finally {
        delete AbilityLookup._loadData()["ethan_reprompt_tid"];
      }
    });
  });
});

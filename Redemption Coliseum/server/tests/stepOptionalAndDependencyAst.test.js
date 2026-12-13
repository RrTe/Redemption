// server/tests/stepOptionalAndDependencyAst.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { AbilityResolver } = require("../src/ast/AbilityResolver");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { StepDependencyHelper } = require("../src/ast/StepDependencyHelper");
const { BattleTriggerService } = require("../src/services/BattleTriggerService");
const { EffectChronicleService } = require("../src/services/EffectChronicleService");
const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
const { ZONES } = require("../../shared/zones");
const { ActionType } = require("../../shared/actions");
const {
  AST_MESSAGES,
  AST_DEPENDENCIES,
  AST_OPTIONAL_ACTORS,
  AST_ACTIONS,
  AST_SELECTION_MODES,
  AST_ZONE_OWNERS,
} = require("../../shared/astConstants");

describe("Step-Level Optionality (is_optional / optional_by) and Dependencies (otherwise / if_you_do)", () => {
  let room;
  let state;
  let player1;
  let player2;
  let client1;
  let client2;
  let p1Messages;
  let p2Messages;

  beforeEach(() => {
    state = new RoomState();

    player1 = new PlayerState();
    player1.sessionId = "p1";
    player1.name = "Rescuer";

    player2 = new PlayerState();
    player2.sessionId = "p2";
    player2.name = "Defender";

    state.players.set("p1", player1);
    state.players.set("p2", player2);
    state.activePlayer = "p1";

    p1Messages = [];
    p2Messages = [];

    client1 = {
      sessionId: "p1",
      send: jest.fn((msgType, payload) => p1Messages.push({ msgType, payload })),
    };
    client2 = {
      sessionId: "p2",
      send: jest.fn((msgType, payload) => p2Messages.push({ msgType, payload })),
    };

    room = {
      roomId: "test-step-opt-room",
      state,
      clients: [client1, client2],
      cardLookup: new Map(),
      broadcastGameLog: jest.fn(),
      broadcast: jest.fn(),
    };
    room.abilityResolver = new AbilityResolver(room);
  });

  function createCard(id, templateId, name, zone, ownerId, extra = {}) {
    const card = new Card();
    card.id = id;
    card.templateId = templateId;
    card.Name = name;
    card.ImageFile = `${templateId}_img`;
    card.zone = zone;
    card.ownerId = ownerId;
    card.originalOwnerId = ownerId;
    card.controllerId = ownerId;
    card.Type = extra.Type || "Hero";
    card.Alignment = extra.Alignment || "Good";
    card.inGameType = extra.inGameType || card.Type;
    card.inGameAlignment = extra.inGameAlignment || card.Alignment;
    card.IsCharacter = extra.IsCharacter !== undefined ? extra.IsCharacter : true;
    card.Strength = extra.Strength || "5";
    card.Toughness = extra.Toughness || "5";
    card.SpecialAbility = extra.SpecialAbility || "";
    room.cardLookup.set(id, card);
    const p = state.players.get(ownerId);
    if (p && p[zone]) p[zone].push(card);
    return card;
  }

  function enqueueAbilitySteps(card, abilityId, controllerId = "p1", actionType = ActionType.RESCUE_ATTEMPT) {
    const abilities = AbilityLookup.resolveAbilities(card.templateId, { card });
    const ab = abilities.find((a) => a.ability_id === abilityId) || abilities[0];
    const sorted = AbilityLookup.getOrderedAbilitySteps(ab);
    const groupId = `grp_test_${card.id}_${abilityId}`;
    const descriptors = sorted.map((step, idx) => ({
      card,
      abilityId: ab.ability_id,
      effectStepIndex: idx,
      isOptional: idx === 0 ? Boolean(ab.is_optional || step.is_optional) : Boolean(step.is_optional),
      abilityGroupId: groupId,
    }));
    EffectChronicleService.enqueueCards(room, descriptors, controllerId, actionType, {
      autoExecute: true,
      autoExecuteSupported: true,
    });
  }

  test("1. Simeon, the Vengeful (1879251674): opponent declines step 1 -> controller prompted for otherwise step 2", () => {
    const simeon = createCard("sim_1", "1879251674", "Simeon, the Vengeful", ZONES.BATTLEFIELD, "p1", {
      Type: "Hero",
      Alignment: "Good",
      SpecialAbility:
        "Opponent may underdeck an evil card from hand. If they do not, you may underdeck an evil card in their territory. May band to Levi.",
    });
    const oppHandEvil = createCard("ec_hand", "9001", "Evil Hand Card", ZONES.HAND, "p2", {
      Type: "Evil Character",
      Alignment: "Evil",
    });
    const oppTerrEvil = createCard("ec_terr", "9002", "Evil Territory Card", ZONES.TERRITORY, "p2", {
      Type: "Evil Character",
      Alignment: "Evil",
    });
    createCard("opp_deck_1", "9003", "Top Deck Card", ZONES.DECK, "p2");

    enqueueAbilitySteps(simeon, "simeon_vengeful_underdeck_choice", "p1");

    // Step 1 must prompt OPPONENT (p2), NOT controller (p1)
    expect(state.effectChronicle.priorityPlayerId).toBe("p2");
    const oppOptPrompts = p2Messages.filter((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(oppOptPrompts).toHaveLength(1);
    expect(oppOptPrompts[0].payload.allowDecline).toBe(true);
    expect(p1Messages.filter((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY)).toHaveLength(0);

    // Opponent declines step 1
    const declineCmd = new RespondOptionalAbilityCommand(room, client2);
    declineCmd.execute({ itemId: oppOptPrompts[0].payload.itemId, accepted: false });

    // Opponent's hand card stays in hand; step 2 (otherwise) prompts controller (p1)
    expect(player2.hand.map((c) => c.id)).toContain(oppHandEvil.id);
    expect(state.effectChronicle.priorityPlayerId).toBe("p1");
    const ctrlOptPrompts = p1Messages.filter((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(ctrlOptPrompts).toHaveLength(1);
    expect(ctrlOptPrompts[0].payload.allowDecline).toBe(true);

    // Controller accepts step 2 -> target selection opens with canCancel: true (no auto-target despite 1 card)
    const acceptStep2Cmd = new RespondOptionalAbilityCommand(room, client1);
    acceptStep2Cmd.execute({ itemId: ctrlOptPrompts[0].payload.itemId, accepted: true });

    const ctrlTargetPrompts = p1Messages.filter((m) => m.msgType === AST_MESSAGES.REQUEST_TARGET_SELECTION);
    expect(ctrlTargetPrompts).toHaveLength(1);
    expect(ctrlTargetPrompts[0].payload.canCancel).toBe(true);
    expect(ctrlTargetPrompts[0].payload.eligibleCardIds).toEqual([oppTerrEvil.id]);

    // Controller selects opponent's territory evil card -> underdecked to bottom of p2 deck
    const selectCmd = new SelectTargetCommand(room, client1);
    selectCmd.execute({
      itemId: ctrlTargetPrompts[0].payload.itemId,
      abilityId: "simeon_vengeful_underdeck_choice",
      selectedCardIds: [oppTerrEvil.id],
    });

    expect(player2.territory).toHaveLength(0);
    expect(player2.deck[player2.deck.length - 1].id).toBe(oppTerrEvil.id);
    expect(state.effectChronicle.items).toHaveLength(0);
  });

  test("2. Simeon, the Vengeful (1879251674): opponent accepts and underdecks from hand -> otherwise step 2 is skipped", () => {
    const simeon = createCard("sim_1", "1879251674", "Simeon, the Vengeful", ZONES.BATTLEFIELD, "p1");
    const oppHandEvil = createCard("ec_hand", "9001", "Evil Hand Card", ZONES.HAND, "p2", {
      Type: "Evil Character",
      Alignment: "Evil",
    });
    const oppTerrEvil = createCard("ec_terr", "9002", "Evil Territory Card", ZONES.TERRITORY, "p2", {
      Type: "Evil Character",
      Alignment: "Evil",
    });
    createCard("opp_deck_1", "9003", "Top Deck Card", ZONES.DECK, "p2");

    enqueueAbilitySteps(simeon, "simeon_vengeful_underdeck_choice", "p1");

    const oppPrompt = p2Messages.find((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(oppPrompt).toBeDefined();

    // Opponent accepts optional prompt -> gets target selection with canCancel: true
    new RespondOptionalAbilityCommand(room, client2).execute({
      itemId: oppPrompt.payload.itemId,
      accepted: true,
    });

    const oppTargetPrompt = p2Messages.find((m) => m.msgType === AST_MESSAGES.REQUEST_TARGET_SELECTION);
    expect(oppTargetPrompt).toBeDefined();
    expect(oppTargetPrompt.payload.canCancel).toBe(true);
    expect(oppTargetPrompt.payload.eligibleCardIds).toEqual([oppHandEvil.id]);

    // Opponent confirms selection -> card underdecked, step 2 (otherwise) skipped without prompting p1
    const selectCmd = new SelectTargetCommand(room, client2);
    selectCmd.execute({
      itemId: oppTargetPrompt.payload.itemId,
      abilityId: "simeon_vengeful_underdeck_choice",
      selectedCardIds: [oppHandEvil.id],
    });

    expect(player2.hand).toHaveLength(0);
    expect(player2.deck[player2.deck.length - 1].id).toBe(oppHandEvil.id);
    expect(player2.territory.map((c) => c.id)).toEqual([oppTerrEvil.id]);
    expect(p1Messages.filter((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY)).toHaveLength(0);
    expect(p1Messages.filter((m) => m.msgType === AST_MESSAGES.REQUEST_TARGET_SELECTION)).toHaveLength(0);
    expect(state.effectChronicle.items).toHaveLength(0);

    // Undo restores opponent's hand card and re-opens step 1 cleanly
    selectCmd.undo();
    expect(player2.hand.map((c) => c.id)).toContain(oppHandEvil.id);
    expect(state.effectChronicle.items.length).toBeGreaterThanOrEqual(1);
  });

  test("3. Simeon, the Vengeful (1879251674): opponent cancels target selection -> otherwise step 2 triggers", () => {
    const simeon = createCard("sim_1", "1879251674", "Simeon, the Vengeful", ZONES.BATTLEFIELD, "p1");
    createCard("ec_hand", "9001", "Evil Hand Card", ZONES.HAND, "p2", {
      Type: "Evil Character",
      Alignment: "Evil",
    });
    createCard("ec_terr", "9002", "Evil Territory Card", ZONES.TERRITORY, "p2", {
      Type: "Evil Character",
      Alignment: "Evil",
    });

    enqueueAbilitySteps(simeon, "simeon_vengeful_underdeck_choice", "p1");
    const oppPrompt = p2Messages.find((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);

    new RespondOptionalAbilityCommand(room, client2).execute({
      itemId: oppPrompt.payload.itemId,
      accepted: true,
    });
    const oppTargetPrompt = p2Messages.find((m) => m.msgType === AST_MESSAGES.REQUEST_TARGET_SELECTION);

    // Opponent clicks Cancel on targeting HUD
    new SelectTargetCommand(room, client2).execute({
      itemId: oppTargetPrompt.payload.itemId,
      abilityId: "simeon_vengeful_underdeck_choice",
      cancelled: true,
    });

    // Step 2 (otherwise) triggers for controller p1
    expect(state.effectChronicle.priorityPlayerId).toBe("p1");
    const ctrlPrompts = p1Messages.filter((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(ctrlPrompts).toHaveLength(1);
  });

  test("4. Simeon, the Vengeful (1879251674): opponent has no evil cards in hand -> otherwise step 2 triggers immediately", () => {
    const simeon = createCard("sim_1", "1879251674", "Simeon, the Vengeful", ZONES.BATTLEFIELD, "p1");
    createCard("ec_terr", "9002", "Evil Territory Card", ZONES.TERRITORY, "p2", {
      Type: "Evil Character",
      Alignment: "Evil",
    });

    enqueueAbilitySteps(simeon, "simeon_vengeful_underdeck_choice", "p1");

    // Opponent has no evil cards in hand -> never prompted; controller immediately prompted for step 2
    expect(p2Messages.filter((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY)).toHaveLength(0);
    const ctrlPrompts = p1Messages.filter((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(ctrlPrompts).toHaveLength(1);
  });

  test("5. Non-manual opponent optional step + if_you_do + otherwise (Plague of Boils pattern)", () => {
    AbilityLookup._loadData()["mock_plague_branch"] = {
      card_id: "mock_plague_branch",
      card_name: "Mock Plague Branch",
      sides: {
        shared: {
          abilities: [
            {
              ability_id: "plague_branch",
              activation_mode: "immediate",
              is_optional: false,
              conditions: [],
              costs: [],
              effects: [
                {
                  step: 1,
                  action: AST_ACTIONS.DISCARD,
                  target: {
                    selection_mode: AST_SELECTION_MODES.AUTOMATIC_NEXT,
                    zone_owner: AST_ZONE_OWNERS.OPPONENT,
                    scope: ["deck"],
                    count: { fixed_value: 2 },
                  },
                  is_optional: true,
                  optional_by: AST_OPTIONAL_ACTORS.OPPONENT,
                  dependency: AST_DEPENDENCIES.ALWAYS,
                },
                {
                  step: 2,
                  action: AST_ACTIONS.DRAW,
                  target: {
                    selection_mode: AST_SELECTION_MODES.AUTOMATIC_NEXT,
                    zone_owner: AST_ZONE_OWNERS.CONTROLLER,
                    scope: ["deck"],
                    count: { fixed_value: 1 },
                  },
                  is_optional: true,
                  optional_by: AST_OPTIONAL_ACTORS.CONTROLLER,
                  dependency: AST_DEPENDENCIES.IF_YOU_DO,
                },
                {
                  step: 3,
                  action: AST_ACTIONS.DRAW,
                  target: {
                    selection_mode: AST_SELECTION_MODES.AUTOMATIC_NEXT,
                    zone_owner: AST_ZONE_OWNERS.CONTROLLER,
                    scope: ["deck"],
                    count: { fixed_value: 2 },
                  },
                  is_optional: false,
                  dependency: AST_DEPENDENCIES.OTHERWISE,
                },
              ],
            },
          ],
        },
      },
    };

    // Case A: Opponent accepts step 1 (discards 2), Controller declines step 2 -> step 3 (otherwise) MUST STILL BE SKIPPED
    const cardA = createCard("mp_a", "mock_plague_branch", "Mock Plague Branch", ZONES.BATTLEFIELD, "p1", {
      SpecialAbility: "Opponent may discard 2. If they do, you may draw 1. Otherwise, draw 2.",
    });
    createCard("p2_d1", "10", "P2 D1", ZONES.DECK, "p2");
    createCard("p2_d2", "11", "P2 D2", ZONES.DECK, "p2");
    createCard("p1_d1", "20", "P1 D1", ZONES.DECK, "p1");
    createCard("p1_d2", "21", "P1 D2", ZONES.DECK, "p1");

    const flags = BattleTriggerService._resolveAbilityFlags(
      cardA,
      AbilityLookup._loadData()["mock_plague_branch"].sides.shared.abilities[0]
    );
    expect(flags.isOptional).toBe(false);

    enqueueAbilitySteps(cardA, "plague_branch", "p1");
    const oppPromptA = p2Messages.find((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(oppPromptA).toBeDefined();

    // Opponent accepts step 1 -> discards 2 from p2 deck, then step 2 prompts p1
    new RespondOptionalAbilityCommand(room, client2).execute({
      itemId: oppPromptA.payload.itemId,
      accepted: true,
    });
    expect(player2.discard).toHaveLength(2);

    const ctrlPromptA = p1Messages.find((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(ctrlPromptA).toBeDefined();

    // Controller declines step 2 -> step 3 (otherwise anchored to step 1) MUST NOT run
    new RespondOptionalAbilityCommand(room, client1).execute({
      itemId: ctrlPromptA.payload.itemId,
      accepted: false,
    });
    expect(player1.hand).toHaveLength(0);
    expect(state.effectChronicle.items).toHaveLength(0);

    // Case B: Opponent declines step 1 -> step 2 (if_you_do) skipped, step 3 (otherwise) draws 2 for p1
    p1Messages.length = 0;
    p2Messages.length = 0;
    createCard("p2_d3", "12", "P2 D3", ZONES.DECK, "p2");
    enqueueAbilitySteps(cardA, "plague_branch", "p1");

    const oppPromptB = p2Messages.find((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    new RespondOptionalAbilityCommand(room, client2).execute({
      itemId: oppPromptB.payload.itemId,
      accepted: false,
    });

    expect(p1Messages.filter((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY)).toHaveLength(0);
    expect(player1.hand).toHaveLength(2);
    expect(state.effectChronicle.items).toHaveLength(0);
  });

  test("6. optional_by: 'both' prompts controller then opponent and executes only for accepting player(s)", () => {
    AbilityLookup._loadData()["mock_both_draw"] = {
      card_id: "mock_both_draw",
      card_name: "Mock Both Draw",
      sides: {
        shared: {
          abilities: [
            {
              ability_id: "both_draw",
              activation_mode: "immediate",
              is_optional: false,
              conditions: [],
              costs: [],
              effects: [
                {
                  step: 1,
                  action: AST_ACTIONS.DRAW,
                  target: {
                    selection_mode: AST_SELECTION_MODES.AUTOMATIC_NEXT,
                    zone_owner: AST_ZONE_OWNERS.BOTH,
                    scope: ["deck"],
                    count: { fixed_value: 1 },
                  },
                  is_optional: true,
                  optional_by: AST_OPTIONAL_ACTORS.BOTH,
                  dependency: AST_DEPENDENCIES.ALWAYS,
                },
              ],
            },
          ],
        },
      },
    };

    const card = createCard("mbd_1", "mock_both_draw", "Mock Both Draw", ZONES.BATTLEFIELD, "p1");
    createCard("p1_deck_1", "30", "P1 Card", ZONES.DECK, "p1");
    createCard("p2_deck_1", "31", "P2 Card", ZONES.DECK, "p2");

    enqueueAbilitySteps(card, "both_draw", "p1");

    // Controller prompted first
    expect(state.effectChronicle.priorityPlayerId).toBe("p1");
    const p1Prompt = p1Messages.find((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(p1Prompt).toBeDefined();
    expect(p2Messages.filter((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY)).toHaveLength(0);

    // Controller accepts -> Opponent prompted next
    new RespondOptionalAbilityCommand(room, client1).execute({
      itemId: p1Prompt.payload.itemId,
      accepted: true,
    });
    expect(state.effectChronicle.priorityPlayerId).toBe("p2");
    const p2Prompt = p2Messages.find((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(p2Prompt).toBeDefined();

    // Opponent declines -> ONLY Controller draws 1
    new RespondOptionalAbilityCommand(room, client2).execute({
      itemId: p2Prompt.payload.itemId,
      accepted: false,
    });
    expect(player1.hand).toHaveLength(1);
    expect(player2.hand).toHaveLength(0);
    expect(state.effectChronicle.items).toHaveLength(0);
  });

  test("7. StepDependencyHelper resolves branch anchors accurately across multi-step patterns", () => {
    // Struggle Against Saul: 1:always(opt:opp) -> 2:otherwise -> 3:otherwise
    const saul = [
      { dependency: "always", is_optional: true },
      { dependency: "otherwise", is_optional: true },
      { dependency: "otherwise", is_optional: true },
    ];
    expect(StepDependencyHelper.findOtherwiseAnchorStepIndex(saul, 1)).toBe(0);
    expect(StepDependencyHelper.findOtherwiseAnchorStepIndex(saul, 2)).toBe(0);

    // Hired Sword: 1:always -> 2:always(opt:opp) -> 3:if_previous_successful -> 4:otherwise
    const hiredSword = [
      { dependency: "always", is_optional: false },
      { dependency: "always", is_optional: true },
      { dependency: "if_previous_successful", is_optional: false },
      { dependency: "otherwise", is_optional: true },
    ];
    expect(StepDependencyHelper.findOtherwiseAnchorStepIndex(hiredSword, 3)).toBe(1);

    // Inspection: 1:always -> 2:if_previous_successful(opt:ctrl) -> 3:if_you_do -> 4:otherwise
    const inspection = [
      { dependency: "always", is_optional: false },
      { dependency: "if_previous_successful", is_optional: true },
      { dependency: "if_you_do", is_optional: false },
      { dependency: "otherwise", is_optional: false },
    ];
    expect(StepDependencyHelper.findOtherwiseAnchorStepIndex(inspection, 3)).toBe(1);
  });

  test("8. Grumbled Lost Soul (1159293444): SubmitDrawSequenceCommand enqueues cost underdeck + if_previous_successful automatic_next draw", () => {
    const { SubmitDrawSequenceCommand } = require("../src/commands/SubmitDrawSequenceCommand");
    const { DRAW_STEPS } = require("../../shared/phases");

    const grumbled = createCard(
      "ls_grumbled",
      "1159293444",
      'Lost Soul "Grumbled" [Exodus 15:24 - K]',
      ZONES.LAND_OF_BONDAGE,
      "p1",
      { Type: "Lost Soul", isLostSoul: true }
    );
    const handA = createCard("p1_h1", "101", "Hand Card A", ZONES.HAND, "p1");
    createCard("p1_h2", "102", "Hand Card B", ZONES.HAND, "p1");
    const deckTop = createCard("p1_d1", "103", "Deck Top Card", ZONES.DECK, "p1");
    createCard("p1_d2", "104", "Deck Second Card", ZONES.DECK, "p1");

    state.drawStep = DRAW_STEPS.ACTIVE_LOST_SOULS;
    state.priorityPlayerId = "p1";

    new SubmitDrawSequenceCommand(room, client1).execute({
      step: DRAW_STEPS.ACTIVE_LOST_SOULS,
      orderedCardIds: [grumbled.id],
    });

    // Both cost step (underdeck) and dependent effect step (draw) must be enqueued
    expect(state.effectChronicle.items).toHaveLength(2);
    expect(state.effectChronicle.items[0].effectStepIndex).toBe(0);
    expect(state.effectChronicle.items[1].effectStepIndex).toBe(1);

    const optPrompt = p1Messages.find((m) => m.msgType === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(optPrompt).toBeDefined();

    // Accept optional Lost Soul ability -> prompts for manual hand card to underdeck
    new RespondOptionalAbilityCommand(room, client1).execute({
      itemId: optPrompt.payload.itemId,
      accepted: true,
    });

    const targetPrompt = p1Messages.find((m) => m.msgType === AST_MESSAGES.REQUEST_TARGET_SELECTION);
    expect(targetPrompt).toBeDefined();
    expect(targetPrompt.payload.eligibleCardIds).toContain(handA.id);

    // Select handA -> underdecks handA to bottom of deck AND immediately auto-executes step 2 (draw 1)
    new SelectTargetCommand(room, client1).execute({
      itemId: targetPrompt.payload.itemId,
      abilityId: targetPrompt.payload.abilityId,
      selectedCardIds: [handA.id],
    });

    expect(player1.deck[player1.deck.length - 1].id).toBe(handA.id);
    expect(player1.hand.some((c) => c.id === deckTop.id)).toBe(true);
    expect(player1.hand.some((c) => c.id === handA.id)).toBe(false);
    expect(state.effectChronicle.items).toHaveLength(0);
  });
});

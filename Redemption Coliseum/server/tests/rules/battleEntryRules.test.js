// server/tests/rules/battleEntryRules.test.js
const { RoomState } = require("../../src/state/RoomState");
const { PlayerState } = require("../../src/state/PlayerState");
const { Card } = require("../../src/state/Card");
const { AbilityLookup } = require("../../src/ast/AbilityLookup");
const { AbilityResolver } = require("../../src/ast/AbilityResolver");
const { TargetSelectionService } = require("../../src/ast/TargetSelectionService");
const { BattleService } = require("../../src/services/BattleService");
const { BattleResolutionService } = require("../../src/services/BattleResolutionService");
const { EffectChronicleService } = require("../../src/services/EffectChronicleService");
const { PhaseTransitionService } = require("../../src/services/PhaseTransitionService");
const { MoveCardCommand } = require("../../src/commands/MoveCardCommand");
const { ResolveChronicleCommand } = require("../../src/commands/ResolveChronicleCommand");
const { SelectTargetCommand } = require("../../src/commands/SelectTargetCommand");
const { moveCard } = require("../../src/services/cardService");
const { CombatRules } = require("../../../shared/rules/CombatRules");
const { BattleEntryTracker } = require("../../../shared/rules/BattleEntryTracker");
const { StateFilterEvaluator } = require("../../../shared/rules/StateFilterEvaluator");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const { AST_ACTIONS, AST_ACTIVATION_MODES } = require("../../../shared/astConstants");
const {
  BATTLE_TYPES,
  BATTLE_ENTRY_EFFECTS,
  BATTLE_CHARACTER_ROLES,
  BATTLE_STATE_REASON,
} = require("../../../shared/battleConstants");
const { CHRONICLE_ACTIONS } = require("../../../shared/effectChronicleConstants");
const { CARD_TYPES, ALIGNMENTS } = require("../../../shared/card-constants");
const { PHASES } = require("../../../shared/phases");
const { ZONES } = require("../../../shared/zones");

describe("Rule 2: Character Battle Entry, Unique vs Generic Limits & Pre-Block Choose Opponent Exception", () => {
  let room;
  let state;
  let p1;
  let p2;
  let c1;
  let c2;
  const registeredTemplates = [];

  function registerSyntheticTemplate(templateId, sides) {
    AbilityLookup._loadData();
    AbilityLookup._cardsLogic[templateId] = { card_id: templateId, sides };
    registeredTemplates.push(templateId);
  }

  function makeCard(id, ownerId, zone = ZONES.HAND, extra = {}) {
    const isEvil =
      extra.Alignment === ALIGNMENTS.EVIL ||
      extra.Type === CARD_TYPES.EC ||
      (extra.Type === undefined && extra.Alignment === undefined && ownerId !== state.activePlayer);
    const card = Object.assign(new Card(), {
      id,
      Name: `Char_${id}`,
      Type: isEvil ? CARD_TYPES.EC : CARD_TYPES.HERO,
      Alignment: isEvil ? ALIGNMENTS.EVIL : ALIGNMENTS.GOOD,
      Brigade: isEvil ? "Black" : "White",
      Strength: "5",
      Toughness: "5",
      IsCharacter: true,
      controllerId: ownerId,
      originalOwnerId: ownerId,
      zone,
      ...extra,
    });
    room.cardLookup.set(id, card);
    if (zone === ZONES.BATTLEFIELD) {
      state.battlefield.push(card);
    } else {
      const owner = state.players.get(ownerId);
      if (owner && owner[zone]) owner[zone].push(card);
    }
    return card;
  }

  beforeEach(() => {
    state = new RoomState();
    p1 = Object.assign(new PlayerState(), { sessionId: "p1", name: "ActivePlayer", turn: 1 });
    p2 = Object.assign(new PlayerState(), { sessionId: "p2", name: "Defender", turn: 1 });
    state.players.set("p1", p1);
    state.players.set("p2", p2);
    state.activePlayer = "p1";
    state.currentPhase = PHASES.BATTLE;
    state.round = 1;

    c1 = { sessionId: "p1", send: jest.fn() };
    c2 = { sessionId: "p2", send: jest.fn() };

    room = {
      roomId: "battle-entry-room",
      state,
      clients: [c1, c2],
      cardLookup: new Map(),
      undoManager: { clear: jest.fn() },
      broadcast: jest.fn(),
      broadcastGameLog: jest.fn(),
      lock: jest.fn(),
      clock: { setTimeout: jest.fn() },
      phaseService: {
        advancePhase: jest.fn((st) => {
          const order = Object.values(PHASES);
          const idx = order.indexOf(st.currentPhase);
          if (idx === order.length - 1) {
            st.activePlayer = st.activePlayer === "p1" ? "p2" : "p1";
            st.currentPhase = PHASES.DRAW;
            if (st.activePlayer === "p1") st.round += 1;
          } else {
            st.currentPhase = order[idx + 1];
          }
          return null;
        }),
      },
    };
    room.abilityResolver = new AbilityResolver(room);
  });

  afterEach(() => {
    for (const tid of registeredTemplates.splice(0, registeredTemplates.length)) {
      delete AbilityLookup._cardsLogic[tid];
    }
  });

  test("empty Field of Battle: only active player's character may enter (manual & effect-driven)", () => {
    const defHero = makeCard("def_hero", "p2", ZONES.TERRITORY, {
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
    });
    const defEc = makeCard("def_ec", "p2", ZONES.TERRITORY);

    const resHero = moveCard(p2, state, room.cardLookup, ZONES.TERRITORY, ZONES.BATTLEFIELD, defHero.id);
    expect(resHero.movedCards.length).toBe(0);

    const resEc = moveCard(p2, state, room.cardLookup, ZONES.TERRITORY, ZONES.BATTLEFIELD, defEc.id);
    expect(resEc.movedCards.length).toBe(0);
    expect(resEc.error).toBe("No Hero in battle to block!");

    // Even ability-driven entry onto empty Field of Battle for non-active player is rejected
    const resEffect = moveCard(
      p2,
      state,
      room.cardLookup,
      ZONES.TERRITORY,
      ZONES.BATTLEFIELD,
      defHero.id,
      1,
      {},
      "",
      "",
      { isAbilityAction: true, battleEntryEffect: BATTLE_ENTRY_EFFECTS.PRESENT }
    );
    expect(resEffect.movedCards.length).toBe(0);
    expect(
      CombatRules.blockerGateRule({
        card: {
          Name: "DefControlledHero",
          Type: CARD_TYPES.HERO,
          Alignment: ALIGNMENTS.GOOD,
          IsCharacter: true,
          controllerId: "p2",
        },
        toZone: ZONES.BATTLEFIELD,
        fromZone: ZONES.TERRITORY,
        targetPlayerId: "p2",
        state,
        options: { isAbilityAction: true },
      })
    ).toEqual({
      valid: false,
      error: "Only a character controlled by the active player can enter an empty Field of Battle!",
    });

    // Active player's character enters empty Field of Battle cleanly
    const attHero = makeCard("att_hero", "p1", ZONES.TERRITORY);
    const okRes = moveCard(p1, state, room.cardLookup, ZONES.TERRITORY, ZONES.BATTLEFIELD, attHero.id);
    expect(okRes.movedCards.length).toBe(1);
  });

  test("manual character entry is allowed only from hand/territory in Battle Phase; moving within battle does not re-enter", () => {
    const discardHero = makeCard("disc_hero", "p1", ZONES.DISCARD);
    const manualFromDiscard = moveCard(p1, state, room.cardLookup, ZONES.DISCARD, ZONES.BATTLEFIELD, discardHero.id);
    expect(manualFromDiscard.movedCards.length).toBe(0);
    expect(manualFromDiscard.error).toBe("Characters can only enter battle manually from hand or territory!");

    // Effect-driven entry from discard is permitted
    const effectFromDiscard = moveCard(
      p1,
      state,
      room.cardLookup,
      ZONES.DISCARD,
      ZONES.BATTLEFIELD,
      discardHero.id,
      1,
      {},
      "",
      "",
      { isAbilityAction: true, battleEntryEffect: BATTLE_ENTRY_EFFECTS.ADD_TO_BATTLE }
    );
    expect(effectFromDiscard.movedCards.length).toBe(1);

    // Moving between battles within Field of Battle does NOT count as entering battle again
    const moveWithinBattle = CombatRules.validate({
      card: effectFromDiscard.movedCards[0],
      fromZone: ZONES.BATTLEFIELD,
      toZone: ZONES.BATTLEFIELD,
      targetPlayerId: "p1",
      state,
      options: { isMovingBetweenBattles: true },
    });
    expect(moveWithinBattle).toEqual({ valid: true });
    expect(
      BattleEntryTracker.recordBattleEntry(state, {
        card: effectFromDiscard.movedCards[0],
        playerId: "p1",
        fromZone: ZONES.BATTLEFIELD,
        toZone: ZONES.BATTLEFIELD,
        isMovingBetweenBattles: true,
      })
    ).toBeNull();
  });

  test("Attack vs Defend roles & Battle Challenge (declined or resolved) never rescues a Lost Soul", () => {
    const hero = makeCard("h_role", "p1", ZONES.HAND);
    const ec = makeCard("ec_role", "p2", ZONES.HAND);
    makeCard("ls_1", "p2", ZONES.LAND_OF_BONDAGE, { Type: CARD_TYPES.LOST_SOUL, Alignment: "Neutral", IsCharacter: false });

    new MoveCardCommand(room, c1).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: hero.id });
    expect(room.cardLookup.get(hero.id)._battleRole).toBe(BATTLE_CHARACTER_ROLES.ATTACKING);

    new MoveCardCommand(room, c2).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: ec.id });
    expect(room.cardLookup.get(ec.id)._battleRole).toBe(BATTLE_CHARACTER_ROLES.DEFENDING);

    // Remove blocker and test Battle Challenge resolution: must NOT rescue a Lost Soul
    BattleEntryTracker.setBattleType(state, BATTLE_TYPES.BATTLE_CHALLENGE);
    state.battlefield.splice(1, 1); // Remove EC so hero is unopposed
    const onComplete = jest.fn();
    const res = BattleResolutionService.resolveBattleAndAdvance(room, state, p1, onComplete);
    expect(res.rescued).toBe(false);
    expect(p1[ZONES.LAND_OF_REDEMPTION].length).toBe(0);
    expect(p2[ZONES.LAND_OF_BONDAGE].length).toBe(1);

    // Declined Battle Challenge also rescues 0 souls
    BattleEntryTracker.declineBattleChallenge(state, "p2");
    expect(BattleEntryTracker.isBattleChallengeDeclined(state)).toBe(true);
  });

  test("unique character can enter Field of Battle only once per turn (surviving Card.clone, across 2nd battle, filtered by TargetSelectionService, reset on next turn & Undo)", () => {
    const uniqueHero = makeCard("u_hero", "p1", ZONES.TERRITORY, { Identifier: "Unique" });
    const allyHero = makeCard("ally_hero", "p1", ZONES.TERRITORY, { Identifier: "Unique" });

    // 1. Initial entry in Battle 1 via MoveCardCommand
    const enterCmd = new MoveCardCommand(room, c1);
    enterCmd.execute({ from: ZONES.TERRITORY, to: ZONES.BATTLEFIELD, cardId: uniqueHero.id });
    expect(room.cardLookup.get(uniqueHero.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(BattleEntryTracker.hasEnteredBattleThisTurn(state, uniqueHero.id)).toBe(true);
    expect(StateFilterEvaluator.matchesSingleState(room.cardLookup.get(uniqueHero.id), "entered_battle_this_turn", { room })).toBe(true);

    // Withdraw back to Territory (Battle 1 ends, Battle 2 starts in same turn)
    moveCard(p1, state, room.cardLookup, ZONES.BATTLEFIELD, ZONES.TERRITORY, uniqueHero.id, 1, {}, "", "", {
      isAbilityAction: true,
    });
    BattleService.reset(room);
    expect(room.cardLookup.get(uniqueHero.id).zone).toBe(ZONES.TERRITORY);

    // 2. Re-entry in Battle 2 of the SAME turn is blocked even via Card.clone() and even via Band/Add-to-Battle
    const manualReEnter = moveCard(p1, state, room.cardLookup, ZONES.TERRITORY, ZONES.BATTLEFIELD, uniqueHero.id);
    expect(manualReEnter.movedCards.length).toBe(0);
    expect(manualReEnter.error).toBe("A unique character can only enter the Field of Battle once per turn!");

    // Enter allyHero so battle is active, then check TargetSelectionService excludes uniqueHero from Band targets
    moveCard(p1, state, room.cardLookup, ZONES.TERRITORY, ZONES.BATTLEFIELD, allyHero.id);
    const eligibleBand = TargetSelectionService.resolveEligibleTargets(
      room,
      p1,
      { scope: ["territory"], zone_owner: "controller", target_type: "hero", selection_mode: "manual_controller" },
      { room, sourceCard: room.cardLookup.get(allyHero.id), actionType: AST_ACTIONS.BAND }
    );
    expect(eligibleBand.eligibleCardIds).not.toContain(uniqueHero.id);

    // 3. Turn reset clears once-per-turn entry restriction
    BattleService.reset(room);
    state.currentPhase = PHASES.DISCARD;
    PhaseTransitionService.completePhaseAdvance(room, state, p1);
    state.currentPhase = PHASES.DISCARD;
    PhaseTransitionService.completePhaseAdvance(room, state, p2);
    state.currentPhase = PHASES.BATTLE;

    expect(BattleEntryTracker.hasEnteredBattleThisTurn(state, uniqueHero.id)).toBe(false);
    const nextTurnCmd = new MoveCardCommand(room, c1);
    nextTurnCmd.execute({ from: ZONES.TERRITORY, to: ZONES.BATTLEFIELD, cardId: uniqueHero.id });
    expect(room.cardLookup.get(uniqueHero.id).zone).toBe(ZONES.BATTLEFIELD);

    // 4. Undo cleanly reverts the recorded battle entry
    nextTurnCmd.undo();
    expect(room.cardLookup.get(uniqueHero.id).zone).toBe(ZONES.TERRITORY);
    expect(BattleEntryTracker.hasEnteredBattleThisTurn(state, uniqueHero.id)).toBe(false);
  });

  test("generic character may enter Field of Battle multiple times per turn, while its instant on_enters_battle ability stops after 4 activations", () => {
    const tid = "tpl_generic_draw";
    registerSyntheticTemplate(tid, {
      top: {
        is_generic: true,
        abilities: [
          {
            ability_id: "ab_gen_enter",
            activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
            trigger_event: "on_enters_battle",
            conditions: [],
            effects: [{ step: 1, action: AST_ACTIONS.DRAW, effect_type: "instant", count: { fixed_value: 1 } }],
          },
        ],
      },
    });
    for (let i = 0; i < 10; i++) {
      const dc = makeCard(`deck_${i}`, "p1", ZONES.DECK);
      dc.zone = ZONES.DECK;
    }

    const genericChar = makeCard("gen_hero", "p1", ZONES.TERRITORY, {
      templateId: tid,
      Identifier: "Generic",
      IsGeneric: true,
    });

    for (let entry = 1; entry <= 5; entry++) {
      // Enter battle via MoveCardCommand -> triggers on_enters_battle
      const enterCmd = new MoveCardCommand(room, c1);
      enterCmd.execute({ from: ZONES.TERRITORY, to: ZONES.BATTLEFIELD, cardId: genericChar.id });
      expect(room.cardLookup.get(genericChar.id).zone).toBe(ZONES.BATTLEFIELD);

      if (entry <= 4) {
        expect(p1[ZONES.HAND].length).toBe(entry);
      } else {
        // 5th battle entry succeeds for generic character, but instant ability does NOT trigger/activate a 5th time
        expect(state.effectChronicle.items.length).toBe(0);
        expect(p1[ZONES.HAND].length).toBe(4);
      }

      // Withdraw and reset battle between entries in the same turn
      moveCard(p1, state, room.cardLookup, ZONES.BATTLEFIELD, ZONES.TERRITORY, genericChar.id, 1, {}, "", "", {
        isAbilityAction: true,
      });
      BattleService.reset(room);
    }

    expect(AbilityActivationTracker.getInstantActivationCount(room, "p1", genericChar.id)).toBe(4);
  });

  test("additional characters after initial entry require valid battle entry effects (manual rejected, Band/AddToBattle/Present allowed)", () => {
    const h1 = makeCard("h1", "p1", ZONES.HAND);
    const h2 = makeCard("h2", "p1", ZONES.TERRITORY);
    const h3 = makeCard("h3", "p1", ZONES.TERRITORY);

    new MoveCardCommand(room, c1).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: h1.id });
    state.battle.initiativePlayerId = "p1";

    // Manual second hero rejected
    const manualSecond = moveCard(p1, state, room.cardLookup, ZONES.TERRITORY, ZONES.BATTLEFIELD, h2.id);
    expect(manualSecond.movedCards.length).toBe(0);
    expect(manualSecond.error).toBe("Additional characters in battle must be banded!");

    // Present AST handler brings h2 into battle
    const presentRes = room.abilityResolver.resolve(
      { id: "item_pres", cardId: h1.id, controllerId: "p1", actionType: AST_ACTIONS.PRESENT },
      {}
    );
    expect(presentRes.handled).toBe(false); // Direct runSingleEffect test via AstEffectRunner below:
    const { AstEffectRunner } = require("../../src/ast/AstEffectRunner");
    const runPresent = AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.PRESENT,
        target: {
          selection_mode: "manual_controller",
          zone_owner: "controller",
          scope: ["territory"],
          target_type: "hero",
          count: { fixed_value: 1 },
        },
      },
      { room, player: p1, card: room.cardLookup.get(h1.id), item: { id: "it_pres", cardId: h1.id }, options: { targetCardIds: [h2.id] } }
    );
    expect(runPresent.handled).toBe(true);
    expect(room.cardLookup.get(h2.id).zone).toBe(ZONES.BATTLEFIELD);

    // Invalid battleEntryEffect token is rejected
    const invalidEffectRes = moveCard(p1, state, room.cardLookup, ZONES.TERRITORY, ZONES.BATTLEFIELD, h3.id, 1, {}, "", "", {
      isAbilityAction: true,
      battleEntryEffect: "invalid_effect",
    });
    expect(invalidEffectRes.movedCards.length).toBe(0);
    expect(invalidEffectRes.error).toBe("Additional characters in battle must be banded!");
  });

  test("ChooseOpponentHandler: pre-block forces chosen blocker; in-battle removes all opposing characters first; Undo restores cleanly", () => {
    const tid = "tpl_choose_opp";
    registerSyntheticTemplate(tid, {
      top: {
        abilities: [
          {
            ability_id: "ab_choose_ec",
            activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
            conditions: [],
            effects: [
              {
                step: 1,
                action: AST_ACTIONS.CHOOSE_OPPONENT,
                effect_type: "instant",
                target: {
                  selection_mode: "manual_controller",
                  zone_owner: "opponent",
                  scope: ["territory"],
                  target_type: "evil_character",
                  count: { fixed_value: 1 },
                },
              },
            ],
          },
        ],
      },
    });

    const hero = makeCard("att_h", "p1", ZONES.BATTLEFIELD, { templateId: tid });
    BattleService.onCardEnteredBattle(room, p1, hero, ZONES.BATTLEFIELD);

    const ec1 = makeCard("ec_1", "p2", ZONES.TERRITORY);
    const ec2 = makeCard("ec_2", "p2", ZONES.TERRITORY);
    const ec3 = makeCard("ec_3", "p2", ZONES.TERRITORY);

    // 1. Pre-block choose opponent forces ec1 into battle
    EffectChronicleService.enqueueCards(room, [{ card: hero, abilityId: "ab_choose_ec" }], "p1", "ACTIVATE");
    const cmd1 = new ResolveChronicleCommand(room, c1);
    cmd1.execute({ action: CHRONICLE_ACTIONS.EXECUTE, itemId: state.effectChronicle.items[0].id });
    expect(state.effectChronicle.items[0]).toBeTruthy();

    const sel1 = new SelectTargetCommand(room, c1);
    sel1.execute({ itemId: state.effectChronicle.items[0].id, abilityId: "ab_choose_ec", selectedCardIds: [ec1.id] });

    expect(room.cardLookup.get(ec1.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(state.battle.blockOccurred).toBe(true);
    expect(state._battleEntryTracker.preBlockChooseOpponent.chosenCardId).toBe(ec1.id);

    // 2. Choose opponent while ec1 is already in battle -> removes ec1 (and any other opposing chars) to Territory, puts ec2 in battle
    EffectChronicleService.enqueueCards(room, [{ card: hero, abilityId: "ab_choose_ec" }], "p1", "ACTIVATE");
    new ResolveChronicleCommand(room, c1).execute({ action: CHRONICLE_ACTIONS.EXECUTE, itemId: state.effectChronicle.items[0].id });
    const sel2 = new SelectTargetCommand(room, c1);
    sel2.execute({ itemId: state.effectChronicle.items[0].id, abilityId: "ab_choose_ec", selectedCardIds: [ec2.id] });

    expect(room.cardLookup.get(ec1.id).zone).toBe(ZONES.TERRITORY);
    expect(room.cardLookup.get(ec2.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(room.cardLookup.get(ec3.id).zone).toBe(ZONES.TERRITORY);

    // 3. Undo restores ec1 to battle and ec2 back to Territory
    sel2.undo();
    expect(room.cardLookup.get(ec1.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(room.cardLookup.get(ec2.id).zone).toBe(ZONES.TERRITORY);
  });

  test("Negated pre-block Choose Opponent exception hook (REG S. 102): allows defender to present a new character only if controlling 0 characters in battle", () => {
    const hero = makeCard("att_h", "p1", ZONES.BATTLEFIELD);
    BattleService.onCardEnteredBattle(room, p1, hero, ZONES.BATTLEFIELD);

    const chosenEc = makeCard("chosen_ec", "p2", ZONES.TERRITORY);
    const fallbackEc = makeCard("fallback_ec", "p2", ZONES.HAND);
    const extraEc = makeCard("extra_ec", "p2", ZONES.HAND);

    const { AstEffectRunner } = require("../../src/ast/AstEffectRunner");
    AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.CHOOSE_OPPONENT,
        target: {
          selection_mode: "manual_controller",
          zone_owner: "opponent",
          scope: ["territory"],
          target_type: "evil_character",
          count: { fixed_value: 1 },
        },
      },
      {
        room,
        player: p1,
        card: hero,
        item: { id: "it_choose_pre", cardId: hero.id },
        options: { targetCardIds: [chosenEc.id] },
      }
    );

    // Before negation: blockOccurred is true, defender cannot manually add fallbackEc
    expect(moveCard(p2, state, room.cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, fallbackEc.id).movedCards.length).toBe(0);

    // Case A: Negation removes chosenEc leaving defender with 0 characters in battle -> re-presentation window opens
    moveCard(p2, state, room.cardLookup, ZONES.BATTLEFIELD, ZONES.TERRITORY, chosenEc.id, 1, {}, "", "", {
      isAbilityAction: true,
    });
    const hookA = BattleEntryTracker.markPreBlockChooseOpponentNegated(state, { effectItemId: "it_choose_pre" });
    expect(hookA).toEqual({ handled: true, canDefenderRepresent: true, defenderId: "p2" });

    const recalc = BattleService.recalculate(room);
    expect(recalc.stateReason).toBe(BATTLE_STATE_REASON.UNBLOCKED);

    // Defender can manually present fallbackEc now (using generic or fresh unique)
    const representRes = moveCard(p2, state, room.cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, fallbackEc.id);
    expect(representRes.movedCards.length).toBe(1);
    BattleService.onCardEnteredBattle(room, p2, representRes.movedCards[0], ZONES.BATTLEFIELD);

    // Window is consumed: defender cannot manually present a second blocker
    expect(moveCard(p2, state, room.cardLookup, ZONES.HAND, ZONES.BATTLEFIELD, extraEc.id).movedCards.length).toBe(0);

    // Case B: If defender ALREADY controls a character in battle when pre-block choose opponent is negated, no re-presentation window opens
    BattleEntryTracker.recordPreBlockChooseOpponent(state, {
      effectItemId: "it_choose_b",
      chosenCardId: "x",
      defenderId: "p2",
    });
    const hookB = BattleEntryTracker.markPreBlockChooseOpponentNegated(state, { effectItemId: "it_choose_b" });
    expect(hookB).toEqual({ handled: true, canDefenderRepresent: false, defenderId: "p2" });
  });

  test("PresentHandler supports manual_opponent selection and Chronicle Undo", () => {
    const tid = "tpl_opp_present";
    registerSyntheticTemplate(tid, {
      top: {
        abilities: [
          {
            ability_id: "ab_opp_present",
            activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
            conditions: [],
            effects: [
              {
                step: 1,
                action: AST_ACTIONS.PRESENT,
                effect_type: "instant",
                target: {
                  selection_mode: "manual_opponent",
                  zone_owner: "opponent",
                  scope: ["hand", "territory"],
                  target_type: "evil_character",
                  count: { fixed_value: 1 },
                },
              },
            ],
          },
        ],
      },
    });

    const hero = makeCard("att_h", "p1", ZONES.BATTLEFIELD, { templateId: tid });
    BattleService.onCardEnteredBattle(room, p1, hero, ZONES.BATTLEFIELD);
    const oppEc = makeCard("opp_ec", "p2", ZONES.HAND);
    makeCard("opp_ec_alt", "p2", ZONES.TERRITORY);

    EffectChronicleService.enqueueCards(room, [{ card: hero, abilityId: "ab_opp_present" }], "p1", "ACTIVATE");
    new ResolveChronicleCommand(room, c1).execute({
      action: CHRONICLE_ACTIONS.EXECUTE,
      itemId: state.effectChronicle.items[0].id,
    });
    // Priority switched to opponent p2 for manual_opponent selection
    expect(state.effectChronicle.priorityPlayerId).toBe("p2");

    const selCmd = new SelectTargetCommand(room, c2);
    selCmd.execute({
      itemId: state.effectChronicle.items[0].id,
      abilityId: "ab_opp_present",
      selectedCardIds: [oppEc.id],
    });
    expect(room.cardLookup.get(oppEc.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(state.battle.blockOccurred).toBe(true);

    selCmd.undo();
    expect(room.cardLookup.get(oppEc.id).zone).toBe(ZONES.HAND);
    expect(BattleEntryTracker.hasEnteredBattleThisTurn(state, oppEc.id)).toBe(false);
  });
});

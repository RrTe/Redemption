// server/tests/triggeredEffects.test.js
const fs = require("fs");
const path = require("path");
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { AbilityResolver } = require("../src/ast/AbilityResolver");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { AstEffectRunner } = require("../src/ast/AstEffectRunner");
const { EffectChronicleService } = require("../src/services/EffectChronicleService");
const { TriggeredEffectService } = require("../src/services/TriggeredEffectService");
const { ChronicleRollbackService } = require("../src/services/ChronicleRollbackService");
const { BattleService } = require("../src/services/BattleService");
const { BattleResolutionService } = require("../src/services/BattleResolutionService");
const { AbilityExecutionLedger, EXECUTION_STATUS } = require("../src/services/AbilityExecutionLedger");
const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
const { AST_ACTIONS, AST_ACTIVATION_MODES, AST_TRIGGER_EVENTS, AST_SELECTION_MODES, AST_SCOPES, AST_ZONE_OWNERS } = require("../../shared/astConstants");
const { CARD_TYPES, ALIGNMENTS } = require("../../shared/card-constants");
const { PHASES } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");

const makeDrawAbility = (abilityId, triggerEvent, opts = {}) => ({
  ability_id: abilityId,
  is_star: false,
  activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
  is_optional: Boolean(opts.isOptional),
  is_preventable: true,
  is_interruptible: true,
  is_negatable: true,
  trigger_event: triggerEvent,
  trigger_subject: opts.triggerSubject || null,
  trigger_source: opts.triggerSource || null,
  conditions: opts.conditions || [],
  costs: [],
  modifiers: opts.modifiers || [],
  effects: [
    {
      action: AST_ACTIONS.DRAW,
      count: opts.count || 1,
      target: { target_type: "deck", scope: AST_SCOPES.DECK, zone_owner: AST_ZONE_OWNERS.CONTROLLER },
    },
  ],
});

describe("Triggered Effects — Slice 1 (Dispatcher, Queue, Priority, Rollback) & Slice 2 (Battle Reactions)", () => {
  const registeredTemplates = [];
  let room;
  let state;
  let p1;
  let p2;
  let c1;
  let c2;

  const registerTemplate = (templateId, cardType, abilities) => {
    const map = AbilityLookup._loadData();
    map[templateId] = {
      card_id: templateId,
      name: templateId,
      sides: { shared: { type: cardType, abilities } },
    };
    registeredTemplates.push(templateId);
  };

  const makeCard = (props) => {
    const card = new Card();
    Object.assign(card, { Strength: "5", Toughness: "5", Alignment: ALIGNMENTS.GOOD, originalOwnerId: props.controllerId || "", ...props });
    room.cardLookup.set(card.id, card);
    const owner = state.players.get(card.controllerId);
    if (card.zone === ZONES.BATTLEFIELD) state.battlefield.push(card);
    else if (owner && owner[card.zone]) owner[card.zone].push(card);
    return card;
  };

  const seedDeck = (player, prefix, count = 5) => {
    for (let i = 1; i <= count; i++) {
      makeCard({ id: `${prefix}_deck_${i}`, Name: `${prefix} Deck ${i}`, Type: CARD_TYPES.HERO, controllerId: player.sessionId, originalOwnerId: player.sessionId, zone: ZONES.DECK });
    }
  };

  afterAll(() => {
    const map = AbilityLookup._loadData();
    for (const id of registeredTemplates) delete map[id];
  });

  beforeEach(() => {
    state = new RoomState();
    p1 = Object.assign(new PlayerState(), { sessionId: "p1", name: "ActivePlayer", turn: 1 });
    p2 = Object.assign(new PlayerState(), { sessionId: "p2", name: "InactivePlayer", turn: 1 });
    state.players.set("p1", p1);
    state.players.set("p2", p2);
    state.activePlayer = "p1";
    state.currentPhase = PHASES.BATTLE;

    c1 = { sessionId: "p1", send: jest.fn() };
    c2 = { sessionId: "p2", send: jest.fn() };
    room = {
      roomId: "trig-test-room",
      state,
      clients: [c1, c2],
      cardLookup: new Map(),
      undoManager: { clear: jest.fn() },
      phaseService: { advancePhase: jest.fn() },
      broadcast: jest.fn(),
      broadcastGameLog: jest.fn(),
    };
    room.abilityResolver = new AbilityResolver(room);
    seedDeck(p1, "p1", 8);
    seedDeck(p2, "p2", 6);
  });

  test("AST_TRIGGER_EVENTS matches shared/ast_constants.json trigger_events", () => {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, "../../shared/ast_constants.json"), "utf8"));
    expect(Object.values(AST_TRIGGER_EVENTS).sort()).toEqual([...raw.trigger_events].sort());
  });

  test("Pending Queue defers triggers while Chronicle resolves and flushes in REG Action Priority order", () => {
    registerTemplate("tpl_p1_opt", CARD_TYPES.ARTIFACT, [makeDrawAbility("a1", AST_TRIGGER_EVENTS.AFTER_BATTLE, { isOptional: true })]);
    registerTemplate("tpl_p1_mand", CARD_TYPES.ARTIFACT, [makeDrawAbility("a2", AST_TRIGGER_EVENTS.AFTER_BATTLE, { isOptional: false })]);
    registerTemplate("tpl_p2_mand", CARD_TYPES.ARTIFACT, [makeDrawAbility("a3", AST_TRIGGER_EVENTS.AFTER_BATTLE, { isOptional: false })]);

    const p1Opt = makeCard({ id: "c_p1_opt", Name: "P1 Opt", templateId: "tpl_p1_opt", controllerId: "p1", zone: ZONES.TERRITORY });
    const p1Mand = makeCard({ id: "c_p1_mand", Name: "P1 Mand", templateId: "tpl_p1_mand", controllerId: "p1", zone: ZONES.TERRITORY });
    const p2Mand = makeCard({ id: "c_p2_mand", Name: "P2 Mand", templateId: "tpl_p2_mand", controllerId: "p2", zone: ZONES.TERRITORY });

    // Simulate active Chronicle item blocking immediate trigger activation
    const blockerCard = makeCard({ id: "blocker_item", Name: "Active Item", controllerId: "p1", zone: ZONES.TERRITORY });
    EffectChronicleService.enqueueCards(room, [{ card: blockerCard, isOptional: true }], "p1", "ACTIVATE_ABILITY", { autoExecute: false });

    const res = TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.AFTER_BATTLE);
    expect(res).toEqual({ queued: 3, flushed: 0, deferred: true });
    expect(room._pendingTriggeredEffects.map((d) => d.card.id)).toEqual([p1Mand.id, p1Opt.id, p2Mand.id]);

    // Finish active Chronicle -> pending queue flushes: p1Mand auto-executes (1 draw), pauses on p1Opt for confirmation!
    EffectChronicleService.passItem(room, c1, state.effectChronicle.items[0].id);
    expect(p1.hand.length).toBe(1);
    expect(state.effectChronicle.items[0].cardId).toBe(p1Opt.id);
    expect(state.effectChronicle.priorityPlayerId).toBe("p1");

    // Confirm p1Opt -> p1 draws second card, then p2Mand auto-executes -> p2 draws 1 card
    new RespondOptionalAbilityCommand(room, c1).execute({ itemId: state.effectChronicle.items[0].id, accepted: true });
    expect(p1.hand.length).toBe(2);
    expect(p2.hand.length).toBe(1);
    expect(state.effectChronicle.items.length).toBe(0);
  });

  test("Recurring triggered abilities stay ACTIVE in AbilityExecutionLedger and respect 4x/turn cap", () => {
    registerTemplate("tpl_recur", CARD_TYPES.ARTIFACT, [makeDrawAbility("rec1", AST_TRIGGER_EVENTS.ON_SEARCH)]);
    makeCard({ id: "c_recur", Name: "Recur Watcher", templateId: "tpl_recur", controllerId: "p1", zone: ZONES.TERRITORY });

    for (let i = 0; i < 5; i++) {
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_SEARCH);
    }
    // REG L3155: max 4 instant activations per card per turn
    expect(p1.hand.length).toBe(4);

    const ledgerEntries = (AbilityExecutionLedger.ensureStore(room)?.entries || []).filter((r) => r.cardId === "c_recur");
    expect(ledgerEntries.length).toBe(4);
    expect(ledgerEntries.every((r) => r.status === EXECUTION_STATUS.ACTIVE)).toBe(true);
  });

  test("Battle reactions: on_blocked single-use cap, on_attacked, on_harmed, on_zero_toughness & on_removed_from_battle", () => {
    registerTemplate("tpl_hero_blocked", CARD_TYPES.HERO, [makeDrawAbility("hb1", AST_TRIGGER_EVENTS.ON_BLOCKED)]);
    registerTemplate("tpl_ec_attacked", CARD_TYPES.EC, [makeDrawAbility("ea1", AST_TRIGGER_EVENTS.ON_ATTACKED)]);
    registerTemplate("tpl_watcher_harmed", CARD_TYPES.ARTIFACT, [
      makeDrawAbility("wh1", AST_TRIGGER_EVENTS.ON_HARMED, { triggerSubject: { target_type: "hero", zone_owner: AST_ZONE_OWNERS.CONTROLLER } }),
    ]);
    registerTemplate("tpl_hero_zt", CARD_TYPES.HERO, [makeDrawAbility("zt1", AST_TRIGGER_EVENTS.ON_ZERO_TOUGHNESS)]);
    registerTemplate("tpl_hero_rem", CARD_TYPES.HERO, [makeDrawAbility("rem1", AST_TRIGGER_EVENTS.ON_REMOVED_FROM_BATTLE)]);

    const hero = makeCard({ id: "h1", Name: "David", Type: CARD_TYPES.HERO, templateId: "tpl_hero_blocked", controllerId: "p1", zone: ZONES.TERRITORY });
    const watcher = makeCard({ id: "w1", Name: "Harmed Watcher", templateId: "tpl_watcher_harmed", controllerId: "p1", zone: ZONES.TERRITORY });
    const ec1 = makeCard({ id: "ec1", Name: "Goliath", Type: CARD_TYPES.EC, Alignment: ALIGNMENTS.EVIL, templateId: "tpl_ec_attacked", controllerId: "p2", zone: ZONES.TERRITORY });
    const ec2 = makeCard({ id: "ec2", Name: "Philistine", Type: CARD_TYPES.EC, Alignment: ALIGNMENTS.EVIL, controllerId: "p2", zone: ZONES.TERRITORY });

    // Move hero into battle -> triggers on_attacked on p2's EC in Territory
    p1.territory.splice(p1.territory.indexOf(hero), 1);
    hero.zone = ZONES.BATTLEFIELD;
    state.battlefield.push(hero);
    BattleService.onCardEnteredBattle(room, p1, hero, ZONES.BATTLEFIELD);
    expect(p2.hand.length).toBe(1);

    // Block with ec1 -> triggers on_blocked once on hero
    p2.territory.splice(p2.territory.indexOf(ec1), 1);
    ec1.zone = ZONES.BATTLEFIELD;
    state.battlefield.push(ec1);
    BattleService.onCardEnteredBattle(room, p2, ec1, ZONES.BATTLEFIELD);
    expect(p1.hand.length).toBe(1);

    // Second blocker ec2 in same battle -> single-use cap prevents second on_blocked trigger
    p2.territory.splice(p2.territory.indexOf(ec2), 1);
    ec2.zone = ZONES.BATTLEFIELD;
    state.battlefield.push(ec2);
    BattleService.onCardEnteredBattle(room, p2, ec2, ZONES.BATTLEFIELD);
    expect(p1.hand.length).toBe(1);

    // Harm hero via opponent discard (keep ally in battle so Special Initiative does not pause) -> triggers watcher's on_harmed
    makeCard({ id: "h_ally", Name: "Ally", Type: CARD_TYPES.HERO, controllerId: "p1", zone: ZONES.BATTLEFIELD });
    const p2Source = makeCard({ id: "p2_src", Name: "P2 Source", controllerId: "p2", zone: ZONES.BATTLEFIELD });
    AstEffectRunner.runSingleEffect({
      action: AST_ACTIONS.DISCARD,
      count: 1,
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, target_type: "hero", scope: AST_SCOPES.BATTLE, zone_owner: AST_ZONE_OWNERS.OPPONENT },
    }, { room, player: p2, item: { cardId: p2Source.id }, sourceCard: p2Source, options: { targetCardIds: [hero.id] } });
    expect(p1.hand.length).toBe(2);

    // Zero toughness on a territory hero (no Special Initiative) -> triggers on_zero_toughness AND watcher's on_harmed
    const hero2 = makeCard({ id: "h2", Name: "Fragile Hero", Type: CARD_TYPES.HERO, Toughness: "2", templateId: "tpl_hero_zt", controllerId: "p1", zone: ZONES.TERRITORY });
    AstEffectRunner.runSingleEffect({
      action: AST_ACTIONS.MODIFY_STATS,
      strength_mod: 0,
      toughness_mod: -2,
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, target_type: "hero", scope: AST_SCOPES.TERRITORY, zone_owner: AST_ZONE_OWNERS.OPPONENT },
    }, { room, player: p2, item: { cardId: p2Source.id }, sourceCard: p2Source, options: { targetCardIds: [hero2.id] } });
    expect(hero2.zone).toBe(ZONES.DISCARD);
    expect(p1.hand.length).toBe(4);

    expect(watcher.zone).toBe(ZONES.TERRITORY);

    // Removing a battle hero via Discard triggers on_removed_from_battle AND watcher's on_harmed
    const hero3 = makeCard({ id: "h3", Name: "Banished Hero", Type: CARD_TYPES.HERO, templateId: "tpl_hero_rem", controllerId: "p1", zone: ZONES.BATTLEFIELD });
    AstEffectRunner.runSingleEffect({
      action: AST_ACTIONS.DISCARD,
      count: 1,
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, target_type: "hero", scope: AST_SCOPES.BATTLE, zone_owner: AST_ZONE_OWNERS.OPPONENT },
    }, { room, player: p2, item: { cardId: p2Source.id }, sourceCard: p2Source, options: { targetCardIds: [hero3.id] } });
    expect(p1.hand.length).toBe(6);
  });

  test("BattleResolutionService emits after_battle, on_defeated, on_rescued & on_successful_rescue after cleanup and holds phase advance", () => {
    registerTemplate("tpl_after_battle_opt", CARD_TYPES.ARTIFACT, [makeDrawAbility("ab1", AST_TRIGGER_EVENTS.AFTER_BATTLE, { isOptional: true })]);
    registerTemplate("tpl_on_defeated", CARD_TYPES.EC, [makeDrawAbility("od1", AST_TRIGGER_EVENTS.ON_DEFEATED)]);
    registerTemplate("tpl_on_rescued_watch", CARD_TYPES.ARTIFACT, [
      makeDrawAbility("or1", AST_TRIGGER_EVENTS.ON_RESCUED, { triggerSubject: { target_type: "lost_soul" } }),
    ]);
    registerTemplate("tpl_on_succ_rescue", CARD_TYPES.ARTIFACT, [makeDrawAbility("sr1", AST_TRIGGER_EVENTS.ON_SUCCESSFUL_RESCUE)]);
    registerTemplate("tpl_on_win_battle", CARD_TYPES.ARTIFACT, [makeDrawAbility("wb1", AST_TRIGGER_EVENTS.ON_WIN_BATTLE)]);

    makeCard({ id: "art_ab", Name: "After Battle Art", templateId: "tpl_after_battle_opt", controllerId: "p1", zone: ZONES.TERRITORY });
    makeCard({ id: "art_or", Name: "Rescued Watch", templateId: "tpl_on_rescued_watch", controllerId: "p1", zone: ZONES.TERRITORY });
    makeCard({ id: "art_sr", Name: "Succ Rescue Art", templateId: "tpl_on_succ_rescue", controllerId: "p1", zone: ZONES.TERRITORY });
    makeCard({ id: "art_wb", Name: "Win Battle Art", templateId: "tpl_on_win_battle", controllerId: "p1", zone: ZONES.TERRITORY });

    const hero = makeCard({ id: "h_win", Name: "Strong Hero", Type: CARD_TYPES.HERO, Strength: "8", Toughness: "8", controllerId: "p1", originalOwnerId: "p1", zone: ZONES.BATTLEFIELD });
    const ec = makeCard({ id: "ec_lose", Name: "Weak EC", Type: CARD_TYPES.EC, Alignment: ALIGNMENTS.EVIL, Strength: "2", Toughness: "2", templateId: "tpl_on_defeated", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.BATTLEFIELD });
    const ls1 = makeCard({ id: "ls1", Name: "Lost Soul 1", Type: CARD_TYPES.LOST_SOUL, Alignment: ALIGNMENTS.NEUTRAL, controllerId: "p2", originalOwnerId: "p2", zone: ZONES.LAND_OF_BONDAGE });
    const ls2 = makeCard({ id: "ls2", Name: "Lost Soul 2", Type: CARD_TYPES.LOST_SOUL, Alignment: ALIGNMENTS.NEUTRAL, controllerId: "p2", originalOwnerId: "p2", zone: ZONES.LAND_OF_BONDAGE });

    state.battle.rescueAttemptOccurred = true;
    state.battle.blockOccurred = true;
    const onAdvance = jest.fn();

    // Defender has 2 souls -> pauses for Defender's Choice BEFORE emitting resolution triggers
    const pauseRes = BattleResolutionService.resolveBattleAndAdvance(room, state, p1, onAdvance);
    expect(pauseRes.paused).toBe(true);
    expect(hero.zone).toBe(ZONES.TERRITORY);
    expect(ec.zone).toBe(ZONES.DISCARD);
    expect(onAdvance).not.toHaveBeenCalled();

    // Defender chooses ls1 -> triggers fire: mandatory p1 (on_rescued + on_successful_rescue = 2 draws), pauses on optional p1 (after_battle), then p2 (on_defeated)
    BattleResolutionService.completePendingRescueSelection(room, c2, {
      itemId: room._pendingBattleResolution.itemId,
      selectedCardIds: [ls1.id],
    });
    expect(ls1.zone).toBe(ZONES.LAND_OF_REDEMPTION);
    expect(ls2.zone).toBe(ZONES.LAND_OF_BONDAGE);
    expect(p1.hand.length).toBe(3);
    expect(room.phaseService.advancePhase).not.toHaveBeenCalled();
    expect(state.effectChronicle.items[0].cardId).toBe("art_ab");

    // Accept optional after_battle trigger -> p1 draws 4th, then p2's mandatory on_defeated executes -> phase advance runs
    new RespondOptionalAbilityCommand(room, c1).execute({ itemId: state.effectChronicle.items[0].id, accepted: true });
    expect(p1.hand.length).toBe(4);
    expect(p2.hand.length).toBe(1);
    expect(room.phaseService.advancePhase).toHaveBeenCalledTimes(1);
  });

  test("ChronicleRollbackService reverts pending triggers and single-use battle trigger keys on Undo", () => {
    registerTemplate("tpl_undo_blocked", CARD_TYPES.HERO, [makeDrawAbility("ub1", AST_TRIGGER_EVENTS.ON_BLOCKED)]);
    const hero = makeCard({ id: "h_u", Name: "Undo Hero", Type: CARD_TYPES.HERO, templateId: "tpl_undo_blocked", controllerId: "p1", zone: ZONES.BATTLEFIELD });

    // Hold Chronicle busy so emitEvent records ENQUEUE_PENDING + RECORD_BATTLE_SINGLE_USE inside tx
    const busyCard = makeCard({ id: "busy", Name: "Busy", controllerId: "p1", zone: ZONES.TERRITORY });
    EffectChronicleService.enqueueCards(room, [{ card: busyCard, isOptional: true }], "p1", "ACTIVATE_ABILITY", { autoExecute: false });

    const tx = ChronicleRollbackService.beginTransaction(room, { command: "TestUndo" });
    TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_BLOCKED, { subjectCard: hero });
    ChronicleRollbackService.endTransaction(room, tx);

    expect(room._pendingTriggeredEffects.length).toBe(1);
    expect(room._battleSingleTriggerKeys.size).toBe(1);

    ChronicleRollbackService.rollbackTransaction(room, tx, p1);
    expect(room._pendingTriggeredEffects.length).toBe(0);
    expect(room._battleSingleTriggerKeys.size).toBe(0);
  });
});

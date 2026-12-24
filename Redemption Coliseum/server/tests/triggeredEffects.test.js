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
const { PhaseTransitionService } = require("../src/services/PhaseTransitionService");
const { DrawPhaseStepService } = require("../src/services/DrawPhaseStepService");
const MatchService = require("../src/services/MatchService");
const phaseService = require("../src/services/phaseService");
const { MoveCardCommand } = require("../src/commands/MoveCardCommand");
const { AbilityExecutionLedger, EXECUTION_STATUS } = require("../src/services/AbilityExecutionLedger");
const { RespondOptionalAbilityCommand } = require("../src/commands/RespondOptionalAbilityCommand");
const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
const { NegateSuppressionService } = require("../src/services/NegateSuppressionService");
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
  effects: opts.effects || [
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

  test("Slice 3: Phase entry triggers & after_draw_phase fire for active player only", () => {
    room.phaseService = phaseService;
    state.activePlayer = "p2";
    room.phaseService = phaseService;
    state.currentPhase = PHASES.DISCARD;
    seedDeck(p1, "p1_extra", 8);

    const events = [
      AST_TRIGGER_EVENTS.ON_TURN_START,
      AST_TRIGGER_EVENTS.DRAW_PHASE,
      AST_TRIGGER_EVENTS.AFTER_DRAW_PHASE,
      AST_TRIGGER_EVENTS.UPKEEP,
      AST_TRIGGER_EVENTS.PREPARATION_PHASE,
      AST_TRIGGER_EVENTS.DISCARD_PHASE,
    ];
    events.forEach((ev, i) => {
      registerTemplate(`tpl_ph_${i}`, CARD_TYPES.ARTIFACT, [makeDrawAbility(`ph_${i}`, ev)]);
      makeCard({ id: `art_ph_${i}`, Name: `Phase Art ${i}`, templateId: `tpl_ph_${i}`, controllerId: "p1", zone: ZONES.TERRITORY });
    });
    makeCard({ id: "art_p2_upk", Name: "P2 Upkeep", templateId: "tpl_ph_3", controllerId: "p2", zone: ZONES.TERRITORY });

    // P2 Discard -> P1 Draw (3 phase draw + on_turn_start + draw_phase + after_draw_phase = 6)
    PhaseTransitionService.completePhaseAdvance(room, state, p2);
    expect(state.activePlayer).toBe("p1");
    expect(state.currentPhase).toBe(PHASES.DRAW);
    expect(p1.hand.length).toBe(6);

    // Upkeep (+1 for p1 only; p2 upkeep art stays silent)
    PhaseTransitionService.completePhaseAdvance(room, state, p1);
    expect(state.currentPhase).toBe(PHASES.UPKEEP);
    expect(p1.hand.length).toBe(7);
    expect(p2.hand.length).toBe(0);

    // Preparation (+1), Battle (+0), Discard (+1)
    PhaseTransitionService.completePhaseAdvance(room, state, p1);
    expect(p1.hand.length).toBe(8);
    PhaseTransitionService.completePhaseAdvance(room, state, p1);
    PhaseTransitionService.completePhaseAdvance(room, state, p1);
    expect(state.currentPhase).toBe(PHASES.DISCARD);
    expect(p1.hand.length).toBe(9);
  });

  test("Slice 3: MatchService.handleUpkeepPhase returns due setAside cards and emits on_return_from_set_aside", () => {
    registerTemplate("tpl_sa_due", CARD_TYPES.HERO, [makeDrawAbility("sa1", AST_TRIGGER_EVENTS.ON_RETURN_FROM_SET_ASIDE)]);
    registerTemplate("tpl_sa_wait", CARD_TYPES.HERO, [makeDrawAbility("sa2", AST_TRIGGER_EVENTS.ON_RETURN_FROM_SET_ASIDE)]);

    const dueHero = makeCard({ id: "sa_due", Name: "Due Hero", templateId: "tpl_sa_due", controllerId: "p1", zone: ZONES.SET_ASIDE, isSetAside: true, setAsideRounds: 1 });
    dueHero.counters.set("setaside", 1);
    const waitHero = makeCard({ id: "sa_wait", Name: "Wait Hero", templateId: "tpl_sa_wait", controllerId: "p1", zone: ZONES.SET_ASIDE, isSetAside: true, setAsideRounds: 2 });
    waitHero.counters.set("setaside", 2);

    const returned = MatchService.handleUpkeepPhase(room);
    expect(returned.map((c) => c.id)).toEqual([dueHero.id]);
    expect(dueHero.zone).toBe(ZONES.TERRITORY);
    expect(dueHero.isSetAside).toBe(false);
    expect(dueHero.setAsideRounds).toBe(0);
    expect(waitHero.zone).toBe(ZONES.SET_ASIDE);
    expect(waitHero.setAsideRounds).toBe(1);
    expect(p1.hand.length).toBe(1);
  });

  test("Slice 3: end_of_turn holds phase advance until optional trigger resolves", () => {
    room.phaseService = phaseService;
    state.activePlayer = "p1";
    room.phaseService = phaseService;
    state.currentPhase = PHASES.DISCARD;
    registerTemplate("tpl_eot", CARD_TYPES.ARTIFACT, [makeDrawAbility("eot1", AST_TRIGGER_EVENTS.END_OF_TURN, { isOptional: true })]);
    makeCard({ id: "art_eot", Name: "EOT Art", templateId: "tpl_eot", controllerId: "p1", zone: ZONES.TERRITORY });

    PhaseTransitionService.executePhaseAdvance(room, state, p1);
    expect(state.currentPhase).toBe(PHASES.DISCARD);
    expect(state.activePlayer).toBe("p1");
    expect(state.effectChronicle.items.length).toBe(1);

    new RespondOptionalAbilityCommand(room, c1).execute({ itemId: state.effectChronicle.items[0].id, accepted: true });
    expect(state.activePlayer).toBe("p2");
    expect(state.currentPhase).toBe(PHASES.DRAW);
    expect(p1.hand.length).toBe(1);
  });

  test("Slice 4: Territory play unification (MoveCardCommand + PlayHandler) with Undo", () => {
    state.currentPhase = PHASES.PREP;
    registerTemplate("tpl_self_terr", CARD_TYPES.FORTRESS, [makeDrawAbility("st1", AST_TRIGGER_EVENTS.ON_PUT_IN_TERRITORY)]);
    registerTemplate("tpl_other_play", CARD_TYPES.FORTRESS, [makeDrawAbility("op1", AST_TRIGGER_EVENTS.ON_PLAY)]);
    registerTemplate("tpl_watch_played", CARD_TYPES.FORTRESS, [
      makeDrawAbility("wp1", AST_TRIGGER_EVENTS.ON_PLAYED, { triggerSubject: { target_type: "fortress", zone_owner: AST_ZONE_OWNERS.CONTROLLER } }),
    ]);
    registerTemplate("tpl_put_in_play", CARD_TYPES.FORTRESS, [makeDrawAbility("pip1", AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY)]);

    makeCard({ id: "art_other", Name: "Other Unwatched", Type: CARD_TYPES.FORTRESS, templateId: "tpl_other_play", controllerId: "p1", zone: ZONES.TERRITORY });
    const watcher = makeCard({ id: "art_watch", Name: "Play Watcher", Type: CARD_TYPES.FORTRESS, templateId: "tpl_watch_played", controllerId: "p1", zone: ZONES.TERRITORY });
    const artHand = makeCard({ id: "art_hand", Name: "Hand Fort", Type: CARD_TYPES.FORTRESS, templateId: "tpl_self_terr", controllerId: "p1", zone: ZONES.HAND });

    const cmd = new MoveCardCommand(room, c1);
    cmd.execute({ from: ZONES.HAND, to: ZONES.TERRITORY, cardId: artHand.id });
    expect(artHand.zone).toBe(ZONES.TERRITORY);
    expect(p1.hand.length).toBe(2); // self on_put_in_territory + watcher on_played (NOT art_other)

    cmd.undo();
    expect(room.cardLookup.get(artHand.id).zone).toBe(ZONES.HAND);
    expect(p1.hand.length).toBe(1);

    // PlayHandler path to Territory triggers on_put_in_play + watcher on_played
    const artHand2 = makeCard({ id: "art_hand2", Name: "Hand Fort 2", Type: CARD_TYPES.FORTRESS, templateId: "tpl_put_in_play", controllerId: "p1", zone: ZONES.HAND });
    AstEffectRunner.runSingleEffect({
      action: AST_ACTIONS.PLAY,
      destination: "territory",
      target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, target_type: "fortress", scope: AST_SCOPES.HAND, zone_owner: AST_ZONE_OWNERS.CONTROLLER },
    }, { room, player: p1, item: { cardId: watcher.id }, options: { targetCardIds: [artHand2.id] } });
    expect(artHand2.zone).toBe(ZONES.TERRITORY);
    expect(p1.hand.length).toBe(3); // artHand remains + 2 triggers
  });

  test("Slice 4 Regression: Characters, Enhancements, and Rainbow Sites do NOT activate immediate/play triggers in Territory; Fortresses, Non-Rainbow Sites, Territory-Class, Set-Aside Enh, and on_put_in_territory DO", () => {
    const makeImmediateDraw = (id) => ({
      ability_id: id,
      is_star: false,
      activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
      is_optional: false,
      conditions: [],
      costs: [],
      effects: [{ action: AST_ACTIONS.DRAW, count: 1, target: { target_type: "deck", scope: AST_SCOPES.DECK, zone_owner: AST_ZONE_OWNERS.CONTROLLER } }],
    });

    registerTemplate("tpl_reg_hero", CARD_TYPES.HERO, [
      makeImmediateDraw("rh_imm"),
      makeDrawAbility("rh_onplay", AST_TRIGGER_EVENTS.ON_PLAY),
      makeDrawAbility("rh_pip", AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY),
      makeDrawAbility("rh_played", AST_TRIGGER_EVENTS.ON_PLAYED),
    ]);
    registerTemplate("tpl_reg_ec", CARD_TYPES.EC, [makeImmediateDraw("rec_imm"), makeDrawAbility("rec_pip", AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY)]);
    registerTemplate("tpl_reg_enh", CARD_TYPES.GE, [makeImmediateDraw("ren_imm"), makeDrawAbility("ren_onplay", AST_TRIGGER_EVENTS.ON_PLAY)]);
    registerTemplate("tpl_reg_rainbow_site", CARD_TYPES.SITE, [makeImmediateDraw("rrs_imm"), makeDrawAbility("rrs_pip", AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY)]);
    registerTemplate("tpl_reg_fortress", CARD_TYPES.FORTRESS, [makeImmediateDraw("rft_imm"), makeDrawAbility("rft_pip", AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY)]);
    registerTemplate("tpl_reg_site", CARD_TYPES.SITE, [makeDrawAbility("rst_onplay", AST_TRIGGER_EVENTS.ON_PLAY)]);
    registerTemplate("tpl_reg_terr_hero", CARD_TYPES.HERO, [makeImmediateDraw("rth_imm")]);
    registerTemplate("tpl_reg_sa_enh", CARD_TYPES.GE, [makeImmediateDraw("rsae_imm")]);
    registerTemplate("tpl_reg_hero_terr_trig", CARD_TYPES.HERO, [makeDrawAbility("rht_terr", AST_TRIGGER_EVENTS.ON_PUT_IN_TERRITORY)]);

    // 1. Normal Hero, EC, Enhancement, Rainbow Site in Territory -> 0 draws
    const regHero = makeCard({ id: "reg_h", Name: "Normal Hero", Type: CARD_TYPES.HERO, templateId: "tpl_reg_hero", controllerId: "p1", zone: ZONES.HAND });
    const regEc = makeCard({ id: "reg_ec", Name: "Normal EC", Type: CARD_TYPES.EC, Alignment: ALIGNMENTS.EVIL, templateId: "tpl_reg_ec", controllerId: "p1", zone: ZONES.HAND });
    const regEnh = makeCard({ id: "reg_enh", Name: "Normal Enh", Type: CARD_TYPES.GE, templateId: "tpl_reg_enh", controllerId: "p1", zone: ZONES.HAND });
    const rainbowSite = makeCard({ id: "reg_rsite", Name: "Rainbow Site", Type: CARD_TYPES.SITE, Brigade: "Rainbow", templateId: "tpl_reg_rainbow_site", controllerId: "p1", zone: ZONES.HAND });

    state.currentPhase = PHASES.PREP;
    new MoveCardCommand(room, c1).execute({ from: ZONES.HAND, to: ZONES.TERRITORY, cardId: regHero.id });
    new MoveCardCommand(room, c1).execute({ from: ZONES.HAND, to: ZONES.TERRITORY, cardId: regEc.id });
    const { moveCard: directMove } = require("../src/services/cardService");
    directMove(p1, state, room.cardLookup, ZONES.HAND, ZONES.TERRITORY, regEnh.id, 1, null, "", "", { isAbilityAction: true });
    new MoveCardCommand(room, c1).execute({ from: ZONES.HAND, to: ZONES.TERRITORY, cardId: rainbowSite.id });
    expect(p1.hand.length).toBe(0);

    // 2. Fortress & Non-Rainbow Site in Territory -> activate
    const fortress = makeCard({ id: "reg_fort", Name: "Stronghold", Type: CARD_TYPES.FORTRESS, templateId: "tpl_reg_fortress", controllerId: "p1", zone: ZONES.HAND });
    new MoveCardCommand(room, c1).execute({ from: ZONES.HAND, to: ZONES.TERRITORY, cardId: fortress.id });
    expect(p1.hand.length).toBe(2); // immediate + on_put_in_play

    const goldSite = makeCard({ id: "reg_gsite", Name: "Gold Site", Type: CARD_TYPES.SITE, Brigade: "Gold", templateId: "tpl_reg_site", controllerId: "p1", zone: ZONES.HAND });
    new MoveCardCommand(room, c1).execute({ from: ZONES.HAND, to: ZONES.TERRITORY, cardId: goldSite.id });
    expect(p1.hand.length).toBe(3); // on_play

    // 3. Territory-Class Hero in Territory & Set-Aside Enhancement in Set-Aside -> activate immediate
    const terrHero = makeCard({ id: "reg_th", Name: "Terr Hero", Type: CARD_TYPES.HERO, Class: "Territory", templateId: "tpl_reg_terr_hero", controllerId: "p1", zone: ZONES.HAND });
    new MoveCardCommand(room, c1).execute({ from: ZONES.HAND, to: ZONES.TERRITORY, cardId: terrHero.id });
    expect(p1.hand.length).toBe(4);

    const saEnh = makeCard({ id: "reg_sae", Name: "SetAside Enh", Type: CARD_TYPES.GE, templateId: "tpl_reg_sa_enh", controllerId: "p1", zone: ZONES.HAND });
    new MoveCardCommand(room, c1).execute({ from: ZONES.HAND, to: ZONES.SET_ASIDE, cardId: saEnh.id });
    expect(p1.hand.length).toBe(5);

    // 4. Explicit on_put_in_territory on a normal Hero -> activates
    const terrTrigHero = makeCard({ id: "reg_hth", Name: "Terr Trig Hero", Type: CARD_TYPES.HERO, templateId: "tpl_reg_hero_terr_trig", controllerId: "p1", zone: ZONES.HAND });
    new MoveCardCommand(room, c1).execute({ from: ZONES.HAND, to: ZONES.TERRITORY, cardId: terrTrigHero.id });
    expect(p1.hand.length).toBe(6);
  });

  test("Slice 4: Action watchers (Draw, Discard, Search, Capture & Site entry)", () => {
    const buffSelf = (id, ev, subj = null) => makeDrawAbility(id, ev, {
      triggerSubject: subj,
      effects: [{ action: AST_ACTIONS.MODIFY_STATS, strength_mod: 1, toughness_mod: 1, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF, target_type: "hero" } }],
    });
    registerTemplate("tpl_w_draw", CARD_TYPES.HERO, [buffSelf("wd1", AST_TRIGGER_EVENTS.ON_DRAW)]);
    registerTemplate("tpl_c_drawn", CARD_TYPES.HERO, [buffSelf("cd1", AST_TRIGGER_EVENTS.ON_DRAWN)]);
    registerTemplate("tpl_w_disc", CARD_TYPES.ARTIFACT, [makeDrawAbility("wdi1", AST_TRIGGER_EVENTS.ON_DISCARD)]);
    registerTemplate("tpl_c_discd", CARD_TYPES.HERO, [makeDrawAbility("cdi1", AST_TRIGGER_EVENTS.ON_DISCARDED)]);
    registerTemplate("tpl_w_search", CARD_TYPES.ARTIFACT, [makeDrawAbility("ws1", AST_TRIGGER_EVENTS.ON_SEARCH)]);
    registerTemplate("tpl_c_cap", CARD_TYPES.HERO, [makeDrawAbility("cc1", AST_TRIGGER_EVENTS.ON_CAPTURED)]);
    registerTemplate("tpl_w_site", CARD_TYPES.ARTIFACT, [makeDrawAbility("wsi1", AST_TRIGGER_EVENTS.ON_ENTERS_SITE)]);

    const drawWatcher = makeCard({ id: "h_wd", Name: "Draw Buff Hero", Type: CARD_TYPES.HERO, Strength: "5", templateId: "tpl_w_draw", controllerId: "p1", zone: ZONES.TERRITORY });
    const drawnHero = makeCard({ id: "h_cd", Name: "Drawn Hero", Type: CARD_TYPES.HERO, Strength: "4", templateId: "tpl_c_drawn", controllerId: "p1", zone: ZONES.DECK });
    p1.deck.splice(p1.deck.indexOf(drawnHero), 1);
    p1.deck.unshift(drawnHero);

    const drawSource = makeCard({ id: "h_wd_src", Name: "Draw Source", Type: CARD_TYPES.ARTIFACT, controllerId: "p1", zone: ZONES.TERRITORY });
    AstEffectRunner.runSingleEffect({ action: AST_ACTIONS.DRAW, count: 1, target: { scope: AST_SCOPES.DECK, zone_owner: AST_ZONE_OWNERS.CONTROLLER } }, { room, player: p1, item: { cardId: drawSource.id } });
    const movedDrawnHero = room.cardLookup.get(drawnHero.id);
    expect(movedDrawnHero.zone).toBe(ZONES.HAND);
    expect(drawWatcher.counters.get("strength_mod")).toBe(1);
    expect(movedDrawnHero.counters.get("strength_mod")).toBe(1);

    // Discard watcher + on_discarded self
    const discWatcher = makeCard({ id: "a_wd", Name: "Discard Watch", templateId: "tpl_w_disc", controllerId: "p1", zone: ZONES.TERRITORY });
    const discCard = makeCard({ id: "h_disc", Name: "Discarded Hero", Type: CARD_TYPES.HERO, templateId: "tpl_c_discd", controllerId: "p1", zone: ZONES.HAND });
    AstEffectRunner.runSingleEffect({ action: AST_ACTIONS.DISCARD, count: 1, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, scope: AST_SCOPES.HAND, zone_owner: AST_ZONE_OWNERS.CONTROLLER } }, { room, player: p1, item: { cardId: drawSource.id }, options: { targetCardIds: [discCard.id] } });
    expect(p1.hand.length).toBe(3); // drawnHero + 2 discard triggers

    // Fail-search still emits on_search
    makeCard({ id: "a_ws", Name: "Search Watch", templateId: "tpl_w_search", controllerId: "p1", zone: ZONES.TERRITORY });
    AstEffectRunner.runSingleEffect({ action: AST_ACTIONS.SEARCH, count: 1, target: { scope: AST_SCOPES.DECK, zone_owner: AST_ZONE_OWNERS.CONTROLLER } }, { room, player: p1, item: { cardId: discWatcher.id }, options: { failSearch: true } });
    expect(p1.hand.length).toBe(4);

    // Capture into Site -> emits on_captured (p2 hero) and on_enters_site (p1 watcher)
    makeCard({ id: "site_p1", Name: "Prison", Type: CARD_TYPES.SITE, controllerId: "p1", zone: ZONES.TERRITORY });
    makeCard({ id: "a_wsite", Name: "Site Watch", templateId: "tpl_w_site", controllerId: "p1", zone: ZONES.TERRITORY });
    const p2Hero = makeCard({ id: "h_cap", Name: "Captive", Type: CARD_TYPES.HERO, templateId: "tpl_c_cap", controllerId: "p2", originalOwnerId: "p2", zone: ZONES.TERRITORY });
    AstEffectRunner.runSingleEffect({ action: AST_ACTIONS.CAPTURE, count: 1, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, target_type: "hero", scope: AST_SCOPES.TERRITORY, zone_owner: AST_ZONE_OWNERS.OPPONENT } }, { room, player: p1, item: { cardId: discWatcher.id }, options: { targetCardIds: [p2Hero.id] } });
    const capturedHero = room.cardLookup.get(p2Hero.id);
    expect(capturedHero.zone).toBe(ZONES.LAND_OF_BONDAGE);
    expect(capturedHero.controllerId).toBe("p1"); // REG L1152: control transfers to capturer
    expect(p1.hand.length).toBe(6); // +1 on_captured +1 on_enters_site
  });

  test("Slice 5: would_be_discarded + instead replaces discard immediately without entering pending queue (self, watcher, partial mass)", () => {
    registerTemplate("tpl_s5_self_wd", CARD_TYPES.HERO, [{
      ability_id: "ab_s5_self_wd",
      activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
      is_optional: false,
      trigger_event: AST_TRIGGER_EVENTS.WOULD_BE_DISCARDED,
      modifiers: [{ modifier_type: "instead" }],
      effects: [{ action: AST_ACTIONS.WITHDRAW, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF, target_type: "hero" } }],
    }]);
    registerTemplate("tpl_s5_blue_watch", CARD_TYPES.ARTIFACT, [{
      ability_id: "ab_s5_blue_watch",
      activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
      is_optional: false,
      trigger_event: AST_TRIGGER_EVENTS.WOULD_BE_DISCARDED,
      trigger_subject: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: AST_ZONE_OWNERS.CONTROLLER, target_type: "hero", brigades: ["blue"], scope: [AST_SCOPES.BATTLE] },
      modifiers: [{ modifier_type: "instead" }],
      effects: [{ action: AST_ACTIONS.WITHDRAW, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, target_type: "hero" } }],
    }]);

    // 1. Self-replacement in battle: withdrawn to territory instead of discarded, nothing queued in _pendingTriggeredEffects
    const selfHero = makeCard({ id: "h_s5_self", Name: "Tabitha Clone", Type: CARD_TYPES.HERO, Brigade: "Purple", templateId: "tpl_s5_self_wd", controllerId: "p1", zone: ZONES.BATTLEFIELD });
    const discRes = AstEffectRunner.runSingleEffect(
      { action: AST_ACTIONS.DISCARD, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, target_type: "hero", scope: AST_SCOPES.BATTLE, zone_owner: AST_ZONE_OWNERS.CONTROLLER } },
      { room, player: p1, item: { cardId: selfHero.id }, options: { targetCardIds: [selfHero.id] } }
    );
    expect(discRes.handled).toBe(true);
    expect(selfHero.zone).toBe(ZONES.TERRITORY);
    expect(p1.discard.length).toBe(0);
    expect(room._pendingTriggeredEffects || []).toHaveLength(0);

    // 2. Partial mass-discard replacement (REG L771-774): Blue Hero withdrawn, Red Hero discarded
    makeCard({ id: "a_s5_blue", Name: "Blue Watcher", Type: CARD_TYPES.ARTIFACT, templateId: "tpl_s5_blue_watch", controllerId: "p1", zone: ZONES.TERRITORY });
    const blueHero = makeCard({ id: "h_s5_blue", Name: "Blue Hero", Type: CARD_TYPES.HERO, Brigade: "Blue", controllerId: "p1", zone: ZONES.BATTLEFIELD });
    const redHero = makeCard({ id: "h_s5_red", Name: "Red Hero", Type: CARD_TYPES.HERO, Brigade: "Red", controllerId: "p1", zone: ZONES.BATTLEFIELD });
    AstEffectRunner.runSingleEffect(
      { action: AST_ACTIONS.DISCARD, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, target_type: "hero", scope: AST_SCOPES.BATTLE, zone_owner: AST_ZONE_OWNERS.CONTROLLER } },
      { room, player: p1, item: { cardId: redHero.id }, options: { targetCardIds: [blueHero.id, redHero.id] } }
    );
    expect(blueHero.zone).toBe(ZONES.TERRITORY);
    expect(redHero.zone).toBe(ZONES.DISCARD);
  });

  test("Slice 5: would_be_banished, would_be_harmed, and would_be_defeated + instead replace before execution", () => {
    registerTemplate("tpl_s5_banish", CARD_TYPES.HERO, [{
      ability_id: "ab_s5_banish",
      activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
      is_optional: false,
      trigger_event: AST_TRIGGER_EVENTS.WOULD_BE_BANISHED,
      modifiers: [{ modifier_type: "instead" }],
      effects: [{ action: AST_ACTIONS.UNDERDECK, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF, target_type: "hero" } }],
    }]);
    registerTemplate("tpl_s5_harm", CARD_TYPES.HERO, [{
      ability_id: "ab_s5_harm",
      activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
      is_optional: false,
      trigger_event: AST_TRIGGER_EVENTS.WOULD_BE_HARMED,
      modifiers: [{ modifier_type: "instead" }],
      effects: [{ action: AST_ACTIONS.TOPDECK, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF, target_type: "hero" } }],
    }]);
    registerTemplate("tpl_s5_defeat", CARD_TYPES.HERO, [{
      ability_id: "ab_s5_defeat",
      activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
      is_optional: false,
      trigger_event: AST_TRIGGER_EVENTS.WOULD_BE_DEFEATED,
      modifiers: [{ modifier_type: "instead" }],
      effects: [{ action: AST_ACTIONS.RESERVE, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF, target_type: "hero" } }],
    }]);

    const hBan = makeCard({ id: "h_s5_ban", Name: "Banish Hero", Type: CARD_TYPES.HERO, templateId: "tpl_s5_banish", controllerId: "p1", zone: ZONES.TERRITORY });
    AstEffectRunner.runSingleEffect(
      { action: AST_ACTIONS.BANISH, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, target_type: "hero", scope: AST_SCOPES.TERRITORY, zone_owner: AST_ZONE_OWNERS.OPPONENT } },
      { room, player: p2, item: { cardId: "src_ban" }, options: { targetCardIds: [hBan.id] } }
    );
    expect(hBan.zone).toBe(ZONES.DECK);
    expect(p1.deck[p1.deck.length - 1].id).toBe(hBan.id);

    const hHarm = makeCard({ id: "h_s5_harm", Name: "Harm Hero", Type: CARD_TYPES.HERO, Strength: "5", Toughness: "5", templateId: "tpl_s5_harm", controllerId: "p1", zone: ZONES.TERRITORY });
    AstEffectRunner.runSingleEffect(
      { action: AST_ACTIONS.MODIFY_STATS, strength_mod: -2, toughness_mod: -2, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, target_type: "hero", scope: AST_SCOPES.TERRITORY, zone_owner: AST_ZONE_OWNERS.OPPONENT } },
      { room, player: p2, item: { cardId: "src_harm" }, options: { targetCardIds: [hHarm.id] } }
    );
    expect(hHarm.zone).toBe(ZONES.DECK);
    expect(p1.deck[0].id).toBe(hHarm.id);
    expect(hHarm.counters.get("toughness_mod") || 0).toBe(0);

    const hDef = makeCard({ id: "h_s5_def", Name: "Defeat Hero", Type: CARD_TYPES.HERO, Strength: "3", Toughness: "3", templateId: "tpl_s5_defeat", controllerId: "p1", zone: ZONES.TERRITORY });
    AstEffectRunner.runSingleEffect(
      { action: AST_ACTIONS.MODIFY_STATS, strength_mod: -3, toughness_mod: -3, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, target_type: "hero", scope: AST_SCOPES.TERRITORY, zone_owner: AST_ZONE_OWNERS.OPPONENT } },
      { room, player: p2, item: { cardId: "src_def" }, options: { targetCardIds: [hDef.id] } }
    );
    expect(hDef.zone).toBe(ZONES.RESERVE);
  });

  test("Slice 5: fallback to original effect when instead is blocked by protection, suppressed, or declined, plus Chronicle Undo", () => {
    registerTemplate("tpl_s5_prot_watch", CARD_TYPES.ARTIFACT, [{
      ability_id: "ab_s5_prot_watch",
      activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
      is_optional: false,
      trigger_event: AST_TRIGGER_EVENTS.WOULD_BE_DISCARDED,
      trigger_subject: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: AST_ZONE_OWNERS.CONTROLLER, target_type: "hero", scope: [AST_SCOPES.BATTLE] },
      modifiers: [{ modifier_type: "instead" }],
      effects: [{ action: AST_ACTIONS.WITHDRAW, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, target_type: "hero" } }],
    }]);
    registerTemplate("tpl_s5_opt_self", CARD_TYPES.HERO, [{
      ability_id: "ab_s5_opt_self",
      activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
      is_optional: true,
      trigger_event: AST_TRIGGER_EVENTS.WOULD_BE_DISCARDED,
      modifiers: [{ modifier_type: "instead" }],
      effects: [{ action: AST_ACTIONS.WITHDRAW, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_SELF, target_type: "hero" } }],
    }]);
    registerTemplate("tpl_s5_p2_disc", CARD_TYPES.EVIL_CHARACTER, [{
      ability_id: "ab_s5_p2_disc",
      activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
      is_optional: false,
      effects: [{ action: AST_ACTIONS.DISCARD, target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, zone_owner: AST_ZONE_OWNERS.OPPONENT, scope: AST_SCOPES.BATTLE, target_type: "hero", count: { fixed_value: 1 } } }],
    }]);

    // (1) Protected from withdraw -> fallback to original discard (REG L775-780)
    const watcher = makeCard({ id: "a_s5_pw", Name: "Prot Watch", Type: CARD_TYPES.ARTIFACT, templateId: "tpl_s5_prot_watch", controllerId: "p1", zone: ZONES.TERRITORY });
    const protHero = makeCard({
      id: "h_s5_pw", Name: "No Withdraw Hero", Type: CARD_TYPES.HERO, controllerId: "p1", zone: ZONES.BATTLEFIELD,
      isProtected: true, _protection: { actions: [AST_ACTIONS.WITHDRAW] },
    });
    AstEffectRunner.runSingleEffect(
      { action: AST_ACTIONS.DISCARD, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, target_type: "hero", scope: AST_SCOPES.BATTLE, zone_owner: AST_ZONE_OWNERS.CONTROLLER } },
      { room, player: p1, item: { cardId: protHero.id }, options: { targetCardIds: [protHero.id] } }
    );
    expect(protHero.zone).toBe(ZONES.DISCARD);

    // (2) Suppressed by ongoing negate -> fallback to original discard (REG L781)
    const unsupHero = makeCard({ id: "h_s5_sup", Name: "Saved Hero", Type: CARD_TYPES.HERO, controllerId: "p1", zone: ZONES.BATTLEFIELD });
    NegateSuppressionService.registerSuppression(room, {
      sourceCardId: "neg_src",
      controllerId: "p2",
      targetCardIds: [watcher.id],
      effect: {
        action: AST_ACTIONS.NEGATE,
        duration: "permanent",
        target: { selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER, scope: [AST_SCOPES.TERRITORY] },
      },
    });
    AstEffectRunner.runSingleEffect(
      { action: AST_ACTIONS.DISCARD, target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, target_type: "hero", scope: AST_SCOPES.BATTLE, zone_owner: AST_ZONE_OWNERS.CONTROLLER } },
      { room, player: p1, item: { cardId: unsupHero.id }, options: { targetCardIds: [unsupHero.id] } }
    );
    expect(room.cardLookup.get(unsupHero.id).zone).toBe(ZONES.DISCARD);
    NegateSuppressionService.onPhaseEnd(room);
    watcher.zone = ZONES.DISCARD;
    p1.territory.splice(p1.territory.indexOf(watcher), 1);

    // (3) Optional instead via Chronicle: accept + undo, then decline -> falls back to original discard
    const optHero = makeCard({ id: "h_s5_opt", Name: "Opt Hero", Type: CARD_TYPES.HERO, templateId: "tpl_s5_opt_self", controllerId: "p1", zone: ZONES.BATTLEFIELD });
    makeCard({ id: "h_s5_extra", Name: "Extra Ally", Type: CARD_TYPES.HERO, controllerId: "p1", zone: ZONES.BATTLEFIELD });
    const ecDisc = makeCard({ id: "ec_s5_disc", Name: "EC Discarder", Type: CARD_TYPES.EVIL_CHARACTER, Alignment: ALIGNMENTS.EVIL, templateId: "tpl_s5_p2_disc", controllerId: "p2", zone: ZONES.BATTLEFIELD });

    EffectChronicleService.enqueueCards(room, [ecDisc], "p2", "BLOCK_RESCUE", { abilityId: "ab_s5_p2_disc", autoExecute: true, autoExecuteSupported: true });
    const itemId = state.effectChronicle.items[0].id;
    new SelectTargetCommand(room, c2).execute({ itemId, abilityId: "ab_s5_p2_disc", selectedCardIds: [optHero.id] });

    // Paused for p1's optional replacement confirmation
    expect(state.effectChronicle.items.length).toBe(1);
    expect(state.effectChronicle.priorityPlayerId).toBe("p1");
    expect(room.cardLookup.get(optHero.id).zone).toBe(ZONES.BATTLEFIELD);

    // Accept optional replacement -> withdraws optHero instead of discarding
    const respAccept = new RespondOptionalAbilityCommand(room, c1);
    respAccept.execute({ itemId, accepted: true });
    expect(room.cardLookup.get(optHero.id).zone).toBe(ZONES.TERRITORY);
    expect(p1.discard.length).toBe(2); // protHero + unsupHero only
    expect(state.effectChronicle.items.length).toBe(0);

    // Undo replacement -> optHero back in battlefield, replacement prompt re-opened
    respAccept.undo();
    expect(room.cardLookup.get(optHero.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(state.effectChronicle.items.length).toBe(1);
    expect(state.effectChronicle.items[0]._pendingReplacement).toBeDefined();

    // Decline optional replacement -> original discard runs
    new RespondOptionalAbilityCommand(room, c1).execute({ itemId, accepted: false });
    expect(room.cardLookup.get(optHero.id).zone).toBe(ZONES.DISCARD);
    expect(state.effectChronicle.items.length).toBe(0);
  });

  test("Regression: Battle-entry via MoveCardCommand/BattleTriggerService does not crash on _handlers, and Fortress on_put_in_play triggers in Territory", () => {
    registerTemplate("tpl_reg_battle_hero", CARD_TYPES.HERO, [{
      id: "ab_reg_battle_draw",
      activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
      is_optional: false,
      effects: [{ action: AST_ACTIONS.DRAW, amount: 1 }],
    }]);
    registerTemplate("tpl_reg_fortress_pip", CARD_TYPES.FORTRESS, [{
      id: "ab_reg_fortress_pip",
      activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
      trigger_event: AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY,
      is_optional: false,
      effects: [{ action: AST_ACTIONS.DRAW, amount: 1 }],
    }]);

    makeCard({ id: "d1", Name: "Deck1", Type: CARD_TYPES.HERO, controllerId: "p1", zone: ZONES.DECK });
    makeCard({ id: "d2", Name: "Deck2", Type: CARD_TYPES.HERO, controllerId: "p1", zone: ZONES.DECK });

    const hero = makeCard({
      id: "h_reg_battle",
      Name: "Battle Entry Hero",
      Type: CARD_TYPES.HERO,
      templateId: "tpl_reg_battle_hero",
      controllerId: "p1",
      zone: ZONES.TERRITORY,
    });
    const fortress = makeCard({
      id: "f_reg_pip",
      Name: "Musicians' Chambers",
      Type: CARD_TYPES.FORTRESS,
      templateId: "tpl_reg_fortress_pip",
      controllerId: "p1",
      zone: ZONES.HAND,
    });

    // (a) Battle entry via MoveCardCommand -> BattleTriggerService.onCardEnteredBattlefield
    state.phase = "BATTLE";
    expect(() =>
      new MoveCardCommand(room, c1).execute({
        cardId: hero.id,
        from: ZONES.TERRITORY,
        to: ZONES.BATTLEFIELD,
      })
    ).not.toThrow();
    expect(hero.zone).toBe(ZONES.BATTLEFIELD);

    // (b) Fortress with on_put_in_play played into Territory
    const handBeforeFortress = p1.hand.length;
    state.currentPhase = PHASES.PREP;
    state.phase = "PREPARATION";
    new MoveCardCommand(room, c1).execute({
      cardId: fortress.id,
      from: ZONES.HAND,
      to: ZONES.TERRITORY,
    });
    expect(fortress.zone).toBe(ZONES.TERRITORY);
    expect(p1.hand.length).toBe(handBeforeFortress); // -1 played + 1 drawn from on_put_in_play
  });

  test("Causal on_draw trigger_source: triggers on opponent special ability, ignores own draw, excluded source, and Draw Phase draws", () => {
    room.phaseService = phaseService;
    seedDeck(p1, "ts_p1", 8);
    seedDeck(p2, "ts_p2", 8);

    // P1 controls a Priest-of-Zeus-style watcher: triggers when opponent draws via non-Artifact in-play special ability
    registerTemplate("tpl_causal_draw_watcher", CARD_TYPES.EC, [
      makeDrawAbility("ab_causal_watch", AST_TRIGGER_EVENTS.ON_DRAW, {
        triggerSubject: {
          selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
          zone_owner: AST_ZONE_OWNERS.OPPONENT,
          scope: [AST_SCOPES.DECK],
          target_type: "card",
        },
        triggerSource: {
          selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
          zone_owner: AST_ZONE_OWNERS.OPPONENT,
          scope: [AST_SCOPES.IN_PLAY],
          targets_abilities: true,
          ability_target_actions: [AST_ACTIONS.DRAW],
          exclude: { target_type: "artifact" },
        },
      }),
    ]);

    // P1 also controls an any_of trigger_source watcher (matches Hero in_play OR Enhancement in hand)
    registerTemplate("tpl_anyof_draw_watcher", CARD_TYPES.ARTIFACT, [
      makeDrawAbility("ab_anyof_watch", AST_TRIGGER_EVENTS.ON_DRAW, {
        triggerSource: {
          selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
          zone_owner: AST_ZONE_OWNERS.OPPONENT,
          scope: [AST_SCOPES.IN_PLAY, AST_SCOPES.HAND],
          targets_abilities: true,
          any_of: [
            { scope: [AST_SCOPES.IN_PLAY], target_type: "hero" },
            { scope: [AST_SCOPES.HAND], target_type: "enhancement" },
          ],
        },
      }),
    ]);

    const drawAbilityDef = (id) => ({
      ability_id: id,
      activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
      is_optional: false,
      effects: [{ action: AST_ACTIONS.DRAW, count: 1, target: { scope: AST_SCOPES.DECK, zone_owner: AST_ZONE_OWNERS.CONTROLLER } }],
    });

    registerTemplate("tpl_p1_hero_draw", CARD_TYPES.HERO, [drawAbilityDef("ab_p1_draw")]);
    registerTemplate("tpl_p2_art_draw", CARD_TYPES.ARTIFACT, [drawAbilityDef("ab_p2_art_draw")]);
    registerTemplate("tpl_p2_hero_draw", CARD_TYPES.HERO, [drawAbilityDef("ab_p2_hero_draw")]);

    makeCard({ id: "w_causal", Name: "Causal Watcher", Type: CARD_TYPES.EC, Alignment: ALIGNMENTS.EVIL, templateId: "tpl_causal_draw_watcher", controllerId: "p1", zone: ZONES.TERRITORY });
    makeCard({ id: "w_anyof", Name: "AnyOf Watcher", Type: CARD_TYPES.ARTIFACT, templateId: "tpl_anyof_draw_watcher", controllerId: "p1", zone: ZONES.TERRITORY });
    const p1Hero = makeCard({ id: "src_p1_hero", Name: "P1 Drawer", Type: CARD_TYPES.HERO, templateId: "tpl_p1_hero_draw", controllerId: "p1", zone: ZONES.TERRITORY });
    const p2Art = makeCard({ id: "src_p2_art", Name: "P2 Artifact Drawer", Type: CARD_TYPES.ARTIFACT, templateId: "tpl_p2_art_draw", controllerId: "p2", zone: ZONES.TERRITORY });
    const p2Hero = makeCard({ id: "src_p2_hero", Name: "P2 Hero Drawer", Type: CARD_TYPES.HERO, templateId: "tpl_p2_hero_draw", controllerId: "p2", zone: ZONES.TERRITORY });

    // 1. Regular Draw-Phase draw (p1 -> p2's Draw Phase): triggerSourceCard is null -> neither watcher triggers
    state.activePlayer = "p1";
    room.phaseService = phaseService;
    state.currentPhase = PHASES.DISCARD;
    PhaseTransitionService.completePhaseAdvance(room, state, p1);
    expect(state.activePlayer).toBe("p2");
    expect(state.currentPhase).toBe(PHASES.DRAW);
    expect(p2.hand.length).toBe(3); // 3 from Draw Phase
    expect(p1.hand.length).toBe(0); // watchers did NOT trigger

    // 2. Own draw special ability (p1's Hero draws): zone_owner: "opponent" -> watchers do NOT trigger
    AstEffectRunner.runAbility(drawAbilityDef("ab_p1_draw"), { room, player: p1, card: p1Hero, item: { cardId: p1Hero.id, controllerId: "p1" } });
    expect(p1.hand.length).toBe(1); // only the 1 card drawn by p1Hero

    // 3. Opponent Artifact draw ability: excluded by `exclude: { target_type: "artifact" }` and not Hero/Enhancement
    AstEffectRunner.runAbility(drawAbilityDef("ab_p2_art_draw"), { room, player: p2, card: p2Art, item: { cardId: p2Art.id, controllerId: "p2" } });
    expect(p2.hand.length).toBe(4);
    expect(p1.hand.length).toBe(1); // still 1

    // 4. Opponent Hero special ability draw: satisfies both watchers -> p1 draws 2 (1 per watcher)
    AstEffectRunner.runAbility(drawAbilityDef("ab_p2_hero_draw"), { room, player: p2, card: p2Hero, item: { cardId: p2Hero.id, controllerId: "p2" } });
    expect(p2.hand.length).toBe(5);
    expect(p1.hand.length).toBe(3); // +1 from w_causal, +1 from w_anyof
  });

  test("Static ongoing protection activates on territory entry and cleans up when leaving play or negated", () => {
    const { ProtectionService } = require("../../shared/rules/ProtectionService");
    const { TargetSelectionService } = require("../src/ast/TargetSelectionService");
    const { NegateHandler } = require("../src/ast/handlers/NegateHandler");

    state.currentPhase = PHASES.PREPARATION;
    const storehouse = makeCard({
      id: "sh_promo",
      templateId: "-1318222643",
      Name: "Storehouse (Promo)",
      Type: CARD_TYPES.FORTRESS,
      Alignment: ALIGNMENTS.GOOD,
      controllerId: "p1",
      zone: ZONES.HAND,
    });
    const p1Evil = makeCard({
      id: "p1_evil_card",
      Name: "Evil Card",
      Type: CARD_TYPES.EC,
      Alignment: ALIGNMENTS.EVIL,
      controllerId: "p1",
      zone: ZONES.HAND,
    });
    const jobsFaith = makeCard({
      id: "jf_opp",
      templateId: "-2001332253",
      Name: "Job's Faith (Roots)",
      Type: CARD_TYPES.GE,
      Alignment: ALIGNMENTS.GOOD,
      controllerId: "p2",
      zone: ZONES.BATTLEFIELD,
    });

    // 1. Playing Storehouse (Promo) into Territory activates its static protection
    new MoveCardCommand(room, c1).execute({ from: ZONES.HAND, to: ZONES.TERRITORY, cardId: storehouse.id });
    const activeStorehouse = room.cardLookup.get(storehouse.id);
    expect(activeStorehouse.zone).toBe(ZONES.TERRITORY);
    expect(activeStorehouse._zoneProtection).toBeTruthy();
    expect(ProtectionService.isZoneProtected(room, p1, ZONES.HAND, jobsFaith, AST_ACTIONS.DISCARD)).toBe(true);

    const jfDiscardTarget = AbilityLookup.resolveAbilities("-2001332253")[1].effects[0].target;
    const blockedEligible = TargetSelectionService.resolveEligibleTargets(room, p2, jfDiscardTarget, {
      room,
      sourceCard: jobsFaith,
      actionType: AST_ACTIONS.DISCARD,
    });
    expect(blockedEligible.eligibleCardIds).toEqual([]);

    // 2. Moving Storehouse out of Territory to Discard (effect-driven removal) cleans up static protection
    const { moveCard } = require("../src/services/cardService");
    moveCard(p1, state, room.cardLookup, ZONES.TERRITORY, ZONES.DISCARD, activeStorehouse.id, 1, null, "", "", { isAbilityAction: true });
    expect(ProtectionService.isZoneProtected(room, p1, ZONES.HAND, jobsFaith, AST_ACTIONS.DISCARD)).toBe(false);

    const openEligible = TargetSelectionService.resolveEligibleTargets(room, p2, jfDiscardTarget, {
      room,
      sourceCard: jobsFaith,
      actionType: AST_ACTIONS.DISCARD,
    });
    expect(openEligible.eligibleCardIds).toEqual([p1Evil.id]);

    // 3. Re-entering Territory (effect-driven play) re-activates static protection, and NegateHandler cleanly removes it
    AstEffectRunner.runSingleEffect(
      {
        action: AST_ACTIONS.PLAY,
        destination: "territory",
        target: {
          selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
          scope: [ZONES.DISCARD],
          zone_owner: AST_ZONE_OWNERS.CONTROLLER,
        },
      },
      { room, player: p1, item: { cardId: "resurrect_src" }, options: { targetCardIds: [activeStorehouse.id] } }
    );
    expect(ProtectionService.isZoneProtected(room, p1, ZONES.HAND, jobsFaith, AST_ACTIONS.DISCARD)).toBe(true);

    const negSource = makeCard({ id: "neg_src", Name: "Negate Source", Type: CARD_TYPES.EC, Alignment: ALIGNMENTS.EVIL, controllerId: "p2", zone: ZONES.BATTLEFIELD });
    NegateHandler.execute({
      room,
      player: p2,
      item: { cardId: negSource.id },
      effect: {
        action: AST_ACTIONS.NEGATE,
        target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, target_card_ids: [activeStorehouse.id], scope: [AST_SCOPES.IN_PLAY], zone_owner: AST_ZONE_OWNERS.OPPONENT },
      },
      options: { targetCardIds: [activeStorehouse.id] },
    });
    expect(ProtectionService.isZoneProtected(room, p1, ZONES.HAND, jobsFaith, AST_ACTIONS.DISCARD)).toBe(false);
  });

  test("Regression: Artifacts and cards in non-play zones (hand, deck, reserve, discard, banish) never activate triggers, static, or entry abilities", () => {
    const { StaticAbilityService } = require("../src/services/StaticAbilityService");
    const { TerritoryPlayTriggerService } = require("../src/services/TerritoryPlayTriggerService");
    const { DrawHandler } = require("../src/ast/handlers/DrawHandler");

    registerTemplate("tpl_art_hand_draw", CARD_TYPES.ARTIFACT, [
      makeDrawAbility("ahd_on_draw", AST_TRIGGER_EVENTS.ON_DRAW),
      makeDrawAbility("ahd_draw_phase", AST_TRIGGER_EVENTS.DRAW_PHASE),
      {
        ability_id: "ahd_static",
        activation_mode: AST_ACTIVATION_MODES.STATIC,
        effects: [{ action: AST_ACTIONS.DRAW, count: 1 }],
      },
      {
        ability_id: "ahd_imm",
        activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
        effects: [{ action: AST_ACTIONS.DRAW, count: 1 }],
      },
    ]);

    const artDeck = makeCard({
      id: "art_in_deck",
      Name: "Drawn Artifact",
      Type: CARD_TYPES.ARTIFACT,
      templateId: "tpl_art_hand_draw",
      controllerId: "p1",
      zone: ZONES.DECK,
    });
    p1.deck.splice(p1.deck.indexOf(artDeck), 1);
    p1.deck.unshift(artDeck);

    // 1. Drawing the Artifact into hand via DrawHandler must NOT trigger its on_draw ability
    DrawHandler.execute({
      room,
      player: p1,
      item: { cardId: "src" },
      effect: { action: AST_ACTIONS.DRAW, count: 1, target: { zone_owner: AST_ZONE_OWNERS.CONTROLLER } },
    });
    expect(room.cardLookup.get(artDeck.id).zone).toBe(ZONES.HAND);
    expect(p1.hand.length).toBe(1);
    expect(state.effectChronicle.items.length).toBe(0);

    // 2. PhaseTransitionService Draw Phase draw into hand must NOT trigger draw_phase/on_draw on hand cards
    const artPhase = makeCard({
      id: "art_phase_draw",
      Name: "Phase Drawn Artifact",
      Type: CARD_TYPES.ARTIFACT,
      templateId: "tpl_art_hand_draw",
      controllerId: "p1",
      zone: ZONES.DECK,
    });
    p1.deck.splice(p1.deck.indexOf(artPhase), 1);
    p1.deck.unshift(artPhase);
    room.phaseService = phaseService;
    state.currentPhase = PHASES.DISCARD;
    state.activePlayer = "p2";
    PhaseTransitionService.completePhaseAdvance(room, state, p2);
    expect(state.currentPhase).toBe(PHASES.DRAW);
    expect(state.effectChronicle.items.length).toBe(0);

    // 3. StaticAbilityService & TerritoryPlayTriggerService ignore non-play zones
    for (const nonPlayZone of [ZONES.HAND, ZONES.DECK, ZONES.RESERVE, ZONES.DISCARD, ZONES.BANISH]) {
      const zCard = makeCard({
        id: `art_${nonPlayZone}`,
        Name: `Art ${nonPlayZone}`,
        Type: CARD_TYPES.ARTIFACT,
        templateId: "tpl_art_hand_draw",
        controllerId: "p1",
        zone: nonPlayZone,
      });
      expect(StaticAbilityService.collectStaticEntries(room, p1, [zCard])).toEqual([]);
      const res = TerritoryPlayTriggerService.emitTerritoryPlayTriggers(room, p1, [zCard], { toZone: nonPlayZone });
      expect(res.queued).toBe(0);
    }
  });

  test("Regression: game-rule draws (Draw Phase & Lost Soul replacement) never trigger on_draw, while card-effect draws do once", () => {
    const { DrawHandler } = require("../src/ast/handlers/DrawHandler");
    room.phaseService = phaseService;

    // Music-Leader / Abomination-style watcher: triggers on opponent draw without trigger_source
    registerTemplate("tpl_opp_draw_watcher", CARD_TYPES.HERO, [
      makeDrawAbility("ab_opp_draw_watch", AST_TRIGGER_EVENTS.ON_DRAW, {
        triggerSubject: {
          selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
          zone_owner: AST_ZONE_OWNERS.OPPONENT,
          scope: [AST_SCOPES.DECK],
          target_type: "card",
        },
      }),
    ]);

    makeCard({
      id: "music_leader_watcher",
      Name: "Music Leader Watcher",
      Type: CARD_TYPES.HERO,
      templateId: "tpl_opp_draw_watcher",
      controllerId: "p1",
      zone: ZONES.TERRITORY,
    });

    // Put a Lost Soul on top of p2's deck so Draw Phase also performs a Lost Soul replacement draw
    const lsPhase = makeCard({
      id: "ls_phase_top",
      Name: "Lost Soul Phase",
      Type: CARD_TYPES.LOST_SOUL,
      Alignment: ALIGNMENTS.EVIL,
      isLostSoul: true,
      controllerId: "p2",
      zone: ZONES.DECK,
    });
    p2.deck.splice(p2.deck.indexOf(lsPhase), 1);
    p2.deck.unshift(lsPhase);

    // 1. Regular Draw Phase (3 cards + 1 Lost Soul replacement) must NOT trigger on_draw
    state.activePlayer = "p1";
    state.currentPhase = PHASES.DISCARD;
    PhaseTransitionService.completePhaseAdvance(room, state, p1);
    expect(state.activePlayer).toBe("p2");
    expect(state.currentPhase).toBe(PHASES.DRAW);
    expect(p2.hand.length).toBe(3);
    expect(p1.hand.length).toBe(0);

    // Complete any draw step sequence if active
    if (DrawPhaseStepService.isSequenceActive(room)) {
      DrawPhaseStepService._completeSequence(room);
    }

    // 2. Card-effect draw of 1 card hitting a Lost Soul + 1 game-rule replacement card:
    // on_draw triggers ONCE for the card-effect draw, NOT twice for the replacement draw.
    seedDeck(p2, "p2_extra", 4);
    const lsCardEffect = makeCard({
      id: "ls_effect_top",
      Name: "Lost Soul Effect",
      Type: CARD_TYPES.LOST_SOUL,
      Alignment: ALIGNMENTS.EVIL,
      SpecialAbility: "None",
      isLostSoul: true,
      controllerId: "p2",
      zone: ZONES.DECK,
    });
    p2.deck.splice(p2.deck.indexOf(lsCardEffect), 1);
    p2.deck.unshift(lsCardEffect);

    const p2Drawer = makeCard({
      id: "p2_drawer",
      Name: "P2 Card Drawer",
      Type: CARD_TYPES.EC,
      Alignment: ALIGNMENTS.EVIL,
      controllerId: "p2",
      zone: ZONES.TERRITORY,
    });

    DrawHandler.execute({
      room,
      player: p2,
      card: p2Drawer,
      item: { cardId: p2Drawer.id, controllerId: "p2" },
      effect: { action: AST_ACTIONS.DRAW, count: 1, target: { zone_owner: AST_ZONE_OWNERS.CONTROLLER } },
    });

    // p2 drew 1 Lost Soul (diverted) + 1 replacement card into hand (3 + 1 = 4)
    expect(p2.hand.length).toBe(4);
    // p1's watcher triggered exactly once (1 card drawn, not 2)
    expect(p1.hand.length).toBe(1);
  });

  test("Regression: conditional follow-up immediate ability evaluates live after earlier band ability on same card", () => {
    state.currentPhase = PHASES.BATTLE;
    state.battle.initiativePlayerId = "p1";

    registerTemplate("tpl_banner_like", CARD_TYPES.GE, [
      {
        ability_id: "interrupt_battle",
        activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
        is_optional: false,
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.INTERRUPT,
            target: { selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL, zone_owner: AST_ZONE_OWNERS.BOTH, scope: [AST_SCOPES.BATTLE] },
          },
        ],
      },
      {
        ability_id: "hero_band_to_human",
        activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
        is_optional: true,
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.BAND,
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.TERRITORY],
              target_type: "hero",
              is_human: true,
              count: { fixed_value: 1 },
            },
          },
        ],
      },
      {
        ability_id: "conditional_discard_evil",
        activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
        is_optional: true,
        conditions: [
          {
            condition_type: "zone_check",
            selector: {
              selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.BATTLE],
              target_type: "character",
              gender: "male",
              is_human: true,
            },
            operator: ">=",
            value: 1,
          },
          {
            condition_type: "zone_check",
            selector: {
              selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.BATTLE],
              target_type: "character",
              gender: "female",
              is_human: true,
            },
            operator: ">=",
            value: 1,
          },
        ],
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.DISCARD,
            target: {
              selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
              zone_owner: AST_ZONE_OWNERS.OPPONENT,
              scope: [AST_SCOPES.IN_PLAY],
              alignment: "evil",
              count: { fixed_value: 1 },
            },
          },
        ],
      },
    ]);

    makeCard({
      id: "male_hero_bf",
      Name: "Gideon",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
      IsCharacter: true,
      Gender: "Male",
      IsHuman: true,
      controllerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const femaleHero = makeCard({
      id: "female_hero_terr",
      Name: "Jephthah's Daughter",
      Type: CARD_TYPES.HERO,
      Alignment: ALIGNMENTS.GOOD,
      IsCharacter: true,
      Gender: "Female",
      IsHuman: true,
      controllerId: "p1",
      zone: ZONES.TERRITORY,
    });
    const evilTarget = makeCard({
      id: "evil_target_p2",
      Name: "Evil Target",
      Type: CARD_TYPES.EC,
      Alignment: ALIGNMENTS.EVIL,
      IsCharacter: true,
      controllerId: "p2",
      zone: ZONES.TERRITORY,
    });
    const banner = makeCard({
      id: "banner_hand",
      Name: "Banner of Love",
      Type: CARD_TYPES.GE,
      Alignment: ALIGNMENTS.GOOD,
      IsEnhancement: true,
      templateId: "tpl_banner_like",
      controllerId: "p1",
      zone: ZONES.HAND,
    });

    // Play Banner into battle: interrupt runs immediately, then optional band prompts
    new MoveCardCommand(room, c1).execute({ from: ZONES.HAND, to: ZONES.BATTLEFIELD, cardId: banner.id });
    expect(state.effectChronicle.items[0]?.abilityId).toBe("hero_band_to_human");

    // Accept band and select female human hero -> moves to BATTLEFIELD
    const bandItemId = state.effectChronicle.items[0].id;
    new RespondOptionalAbilityCommand(room, c1).execute({ itemId: bandItemId, accepted: true });
    new SelectTargetCommand(room, c1).execute({
      itemId: bandItemId,
      abilityId: "hero_band_to_human",
      selectedCardIds: [femaleHero.id],
    });
    expect(room.cardLookup.get(femaleHero.id).zone).toBe(ZONES.BATTLEFIELD);

    // Follow-up conditional_discard_evil must now be active (NOT discarded prematurely)
    expect(state.effectChronicle.items[0]?.abilityId).toBe("conditional_discard_evil");
    const discardItemId = state.effectChronicle.items[0].id;
    new RespondOptionalAbilityCommand(room, c1).execute({ itemId: discardItemId, accepted: true });
    new SelectTargetCommand(room, c1).execute({
      itemId: discardItemId,
      abilityId: "conditional_discard_evil",
      selectedCardIds: [evilTarget.id],
    });
    expect(room.cardLookup.get(evilTarget.id).zone).toBe(ZONES.DISCARD);
  });

  test("Regression: Normal Hero without Territory class does NOT activate static ability in Territory, only on Battlefield entry", () => {
    const { StaticAbilityService } = require("../src/services/StaticAbilityService");
    const { ProtectionService } = require("../../shared/rules/ProtectionService");

    state.currentPhase = PHASES.PREPARATION;
    registerTemplate("tpl_terr_hero_static", CARD_TYPES.HERO, [
      {
        ability_id: "terr_static_protect",
        is_star: false,
        activation_mode: AST_ACTIVATION_MODES.STATIC,
        is_optional: false,
        conditions: [],
        costs: [],
        effects: [
          {
            step: 1,
            action: AST_ACTIONS.PROTECT,
            effect_type: "ongoing",
            duration: "while_in_play",
            target: {
              selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
              zone_owner: AST_ZONE_OWNERS.CONTROLLER,
              scope: [AST_SCOPES.IN_PLAY],
              target_type: "lost_soul",
            },
          },
        ],
      },
    ]);

    const ls = makeCard({
      id: "ls_p1",
      Name: "Lost Soul",
      Type: CARD_TYPES.LOST_SOUL,
      Alignment: ALIGNMENTS.EVIL,
      isLostSoul: true,
      controllerId: "p1",
      zone: ZONES.TERRITORY,
    });
    const evilSource = makeCard({
      id: "ec_p2",
      Name: "Evil Card",
      Type: CARD_TYPES.EC,
      Alignment: ALIGNMENTS.EVIL,
      IsCharacter: true,
      controllerId: "p2",
      zone: ZONES.TERRITORY,
    });
    const normalHero = makeCard({
      id: "hannah_normal",
      Name: "Hannah",
      Type: CARD_TYPES.HERO,
      IsCharacter: true,
      templateId: "1138085385",
      controllerId: "p1",
      zone: ZONES.HAND,
    });

    // 1. Playing normal Hero into Territory must NOT activate static protection
    new MoveCardCommand(room, c1).execute({ from: ZONES.HAND, to: ZONES.TERRITORY, cardId: normalHero.id });
    expect(StaticAbilityService.hasActiveStaticAbility(room, normalHero.id, "protect_lost_souls")).toBe(false);
    expect(state.effectChronicle.items.length).toBe(0);
    expect(ProtectionService.isProtected(ls, evilSource, AST_ACTIONS.DISCARD, { room })).toBe(false);

    // 2. Entering Battlefield DOES activate static protection
    state.currentPhase = PHASES.BATTLE;
    new MoveCardCommand(room, c1).execute({ from: ZONES.TERRITORY, to: ZONES.BATTLEFIELD, cardId: normalHero.id });
    expect(StaticAbilityService.hasActiveStaticAbility(room, normalHero.id, "protect_lost_souls")).toBe(true);
    expect(ProtectionService.isProtected(ls, evilSource, AST_ACTIONS.DISCARD, { room })).toBe(true);

    // 3. Contrast: Territory-class Hero DOES activate static protection upon entering Territory
    state.currentPhase = PHASES.PREPARATION;
    const terrHero = makeCard({
      id: "terr_hero_static",
      Name: "Territory Protector",
      Type: CARD_TYPES.HERO,
      Class: "Territory",
      IsCharacter: true,
      templateId: "tpl_terr_hero_static",
      controllerId: "p1",
      zone: ZONES.HAND,
    });
    new MoveCardCommand(room, c1).execute({ from: ZONES.HAND, to: ZONES.TERRITORY, cardId: terrHero.id });
    expect(StaticAbilityService.hasActiveStaticAbility(room, terrHero.id, "terr_static_protect")).toBe(true);
  });

  test("Lost Soul 'on_rescued' routes optional prompt and effect to the Lost Soul owner/previous LoB controller (with Undo) while watchers keep their own controller", () => {
    const { AST_MESSAGES } = require("../../shared/astConstants");
    const { RescueHandler } = require("../src/ast/handlers/RescueHandler");

    // Watcher controlled by p1 reacting to on_rescued must STILL belong to p1
    registerTemplate("tpl_rescuer_watcher", CARD_TYPES.HERO, [
      makeDrawAbility("rw_draw", AST_TRIGGER_EVENTS.ON_RESCUED, {
        isOptional: false,
        triggerSubject: { target_type: "lost_soul" },
      }),
    ]);

    const watcher = makeCard({
      id: "hero_watcher_p1",
      Name: "Rescuer Watcher",
      Type: CARD_TYPES.HERO,
      IsCharacter: true,
      templateId: "tpl_rescuer_watcher",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.TERRITORY,
    });
    const lsFatBattle = makeCard({
      id: "ls_fat_battle",
      Name: 'Lost Soul "Fat" [I Samuel 2:29 - L]',
      Type: CARD_TYPES.LOST_SOUL,
      Alignment: ALIGNMENTS.NEUTRAL,
      isLostSoul: true,
      templateId: "1895807742",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.LAND_OF_BONDAGE,
    });
    const heroInBattle = makeCard({
      id: "hero_rescuer_p1",
      Name: "David",
      Type: CARD_TYPES.HERO,
      IsCharacter: true,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    state.battle.rescueAttemptOccurred = true;
    state.battle.blockOccurred = false;

    const p1HandBefore = p1.hand.length;
    const p2HandBefore = p2.hand.length;

    // 1. Battle Resolution rescue: p1 rescues p2's Lost Soul "Fat"
    const advanceFn = jest.fn();
    BattleResolutionService.resolveBattleAndAdvance(room, state, p1, advanceFn);

    expect(lsFatBattle.zone).toBe(ZONES.LAND_OF_REDEMPTION);
    expect(lsFatBattle.controllerId).toBe("p1"); // Moved into rescuer's LoR

    // Watcher belonging to p1 auto-resolved for p1
    expect(p1.hand.length).toBe(p1HandBefore + 1);
    expect(p2.hand.length).toBe(p2HandBefore);
    expect(watcher.controllerId).toBe("p1");

    // Lost Soul "Fat"'s optional prompt MUST go to p2 (owner / previous LoB controller), NOT p1!
    const pendingItem = state.effectChronicle.items[0];
    expect(pendingItem).toBeDefined();
    expect(pendingItem.cardId).toBe(lsFatBattle.id);
    expect(pendingItem.controllerId).toBe("p2");
    expect(state.effectChronicle.priorityPlayerId).toBe("p2");

    const p1OptPrompts = c1.send.mock.calls.filter(([msg]) => msg === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    const p2OptPrompts = c2.send.mock.calls.filter(([msg]) => msg === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY);
    expect(p1OptPrompts).toHaveLength(0);
    expect(p2OptPrompts).toHaveLength(1);
    expect(p2OptPrompts[0][1].itemId).toBe(pendingItem.id);

    // Accepting by p2 gives the draw to p2 (NOT p1)
    const acceptCmd = new RespondOptionalAbilityCommand(room, c2);
    acceptCmd.execute({ itemId: pendingItem.id, accepted: true });
    expect(p2.hand.length).toBe(p2HandBefore + 1);
    expect(p1.hand.length).toBe(p1HandBefore + 1);
    expect(advanceFn).toHaveBeenCalledTimes(1);

    // Undo reverts p2's drawn card and restores the optional item owned by p2
    expect(acceptCmd.canUndo).toBe(true);
    acceptCmd.undo();
    expect(p2.hand.length).toBe(p2HandBefore);
    expect(state.effectChronicle.items[0]?.cardId).toBe(lsFatBattle.id);
    expect(state.effectChronicle.items[0]?.controllerId).toBe("p2");
    expect(state.effectChronicle.priorityPlayerId).toBe("p2");

    // Decline clears the pending item cleanly
    new RespondOptionalAbilityCommand(room, c2).execute({ itemId: state.effectChronicle.items[0].id, accepted: false });
    expect(p2.hand.length).toBe(p2HandBefore);

    // 2. Direct RescueHandler rescue (e.g. Son of God): same owner/previous LoB controller routing
    const lsFatDirect = makeCard({
      id: "ls_fat_direct",
      Name: 'Lost Soul "Fat" [I Samuel 2:29 - L]',
      Type: CARD_TYPES.LOST_SOUL,
      Alignment: ALIGNMENTS.NEUTRAL,
      isLostSoul: true,
      templateId: "1895807742",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.LAND_OF_BONDAGE,
    });
    const sogCard = makeCard({
      id: "sog_p1",
      Name: "Son of God [K]",
      Type: CARD_TYPES.DOMINANT,
      Alignment: ALIGNMENTS.GOOD,
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.TERRITORY,
    });
    c1.send.mockClear();
    c2.send.mockClear();
    const p1HandBeforeDirect = p1.hand.length;
    const p2HandBeforeDirect = p2.hand.length;

    const rescueRes = RescueHandler.execute({
      room,
      player: p1,
      item: { id: "sog_item", cardId: sogCard.id },
      effect: {
        action: AST_ACTIONS.RESCUE,
        count: 1,
        target: {
          selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
          zone_owner: AST_ZONE_OWNERS.OPPONENT,
          scope: [AST_SCOPES.LAND_OF_BONDAGE],
          target_type: "lost_soul",
        },
      },
      options: { targetCardIds: [lsFatDirect.id] },
    });
    expect(rescueRes.success).toBe(true);
    expect(lsFatDirect.zone).toBe(ZONES.LAND_OF_REDEMPTION);
    expect(state.effectChronicle.items[0]?.cardId).toBe(lsFatDirect.id);
    expect(state.effectChronicle.items[0]?.controllerId).toBe("p2");
    expect(c1.send.mock.calls.filter(([msg]) => msg === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY)).toHaveLength(0);
    expect(c2.send.mock.calls.filter(([msg]) => msg === AST_MESSAGES.REQUEST_OPTIONAL_ABILITY)).toHaveLength(1);

    // Accepting by p2 draws 1 for p2; p1 gets only the watcher draw (+1)
    new RespondOptionalAbilityCommand(room, c2).execute({ itemId: state.effectChronicle.items[0].id, accepted: true });
    expect(p2.hand.length).toBe(p2HandBeforeDirect + 1);
    expect(p1.hand.length).toBe(p1HandBeforeDirect + 1);
    expect(heroInBattle.zone).toBe(ZONES.TERRITORY);
  });
});

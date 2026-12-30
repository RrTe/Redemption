// server/tests/territoryPlayTriggers.test.js
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { AbilityLookup } = require("../src/ast/AbilityLookup");
const { ConditionEvaluator } = require("../src/ast/ConditionEvaluator");
const { TerritoryPlayTriggerService } = require("../src/services/TerritoryPlayTriggerService");
const { AST_ACTIONS, AST_ACTIVATION_MODES, AST_SCOPES, AST_ZONE_OWNERS } = require("../../shared/astConstants");
const { CARD_TYPES } = require("../../shared/card-constants");
const { ZONES } = require("../../shared/zones");

describe("TerritoryPlayTriggerService & ConditionEvaluator — Private Zone Condition Regression", () => {
  const registeredTemplates = [];
  let room;
  let state;
  let p1;
  let p2;

  const registerTemplate = (templateId, logic) => {
    const map = AbilityLookup._loadData();
    map[templateId] = logic;
    registeredTemplates.push(templateId);
  };

  const createCard = (props) => Object.assign(new Card(), props);

  const addToZone = (player, zone, props) => {
    const card = createCard({
      controllerId: player.sessionId,
      originalOwnerId: player.sessionId,
      zone,
      ...props,
    });
    if (zone === ZONES.BATTLEFIELD) {
      state.battlefield.push(card);
    } else {
      player[zone].push(card);
    }
    room.cardLookup.set(card.id, card);
    return card;
  };

  beforeEach(() => {
    state = new RoomState();
    p1 = Object.assign(new PlayerState(), { sessionId: "p1", name: "Player 1" });
    p2 = Object.assign(new PlayerState(), { sessionId: "p2", name: "Player 2" });
    state.players.set(p1.sessionId, p1);
    state.players.set(p2.sessionId, p2);
    state.activePlayer = p1.sessionId;

    room = {
      state,
      cardLookup: new Map(),
      clients: [],
      broadcast: jest.fn(),
    };
  });

  afterEach(() => {
    const map = AbilityLookup._loadData();
    while (registeredTemplates.length > 0) {
      delete map[registeredTemplates.pop()];
    }
  });

  it("evaluates a Fortress with a deck/reserve immediate condition via TerritoryPlayTriggerService without TypeError", () => {
    const davidsTentId = "test_davids_tent_k";
    registerTemplate(davidsTentId, {
      id: davidsTentId,
      name: "David's Tent [K]",
      sides: {
        shared: {
          type: CARD_TYPES.FORTRESS,
          abilities: [
            {
              ability_id: "ab_davids_tent_reserve",
              activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
              is_optional: false,
              conditions: [
                {
                  condition_type: "zone_check",
                  operator: ">=",
                  value: 1,
                  selector: {
                    target_type: "hero",
                    scope: [AST_SCOPES.DECK, AST_SCOPES.RESERVE_PILE],
                    zone_owner: AST_ZONE_OWNERS.EITHER,
                  },
                },
              ],
              costs: [],
              modifiers: [],
              effects: [
                {
                  action: AST_ACTIONS.DRAW,
                  count: 1,
                  target: {
                    target_type: "deck",
                    scope: AST_SCOPES.DECK,
                    zone_owner: AST_ZONE_OWNERS.CONTROLLER,
                  },
                },
              ],
            },
          ],
        },
      },
    });

    addToZone(p1, ZONES.RESERVE, {
      id: "hero_res_1",
      templateId: "hero_res_tpl",
      Name: "David",
      Type: CARD_TYPES.HERO,
      inGameType: CARD_TYPES.HERO,
    });

    const fortress = addToZone(p1, ZONES.TERRITORY, {
      id: "fortress_1",
      templateId: davidsTentId,
      Name: "David's Tent [K]",
      Type: CARD_TYPES.FORTRESS,
      inGameType: CARD_TYPES.FORTRESS,
      isFaceDown: false,
      isFaceUp: true,
    });

    const result = TerritoryPlayTriggerService.emitTerritoryPlayTriggers(room, p1, [fortress], {
      toZone: ZONES.TERRITORY,
    });

    expect(result.queued).toBe(1);
  });

  it("handles circular require order (TargetSelectionService loaded before ConditionEvaluator) without crashing", () => {
    jest.isolateModules(() => {
      // Simulate loading TargetSelectionService first, which triggers PlayLegalityHelper -> RestrictService -> ConditionEvaluator
      require("../src/ast/TargetSelectionService");
      const { AbilityLookup: IsoAbilityLookup } = require("../src/ast/AbilityLookup");
      const { TerritoryPlayTriggerService: IsoTriggerService } = require("../src/services/TerritoryPlayTriggerService");
      const { RoomState: IsoRoomState } = require("../src/state/RoomState");
      const { PlayerState: IsoPlayerState } = require("../src/state/PlayerState");
      const { Card: IsoCard } = require("../src/state/Card");

      const isoState = new IsoRoomState();
      const isoP1 = Object.assign(new IsoPlayerState(), { sessionId: "p1", name: "Player 1" });
      isoState.players.set(isoP1.sessionId, isoP1);
      const isoRoom = { state: isoState, cardLookup: new Map(), clients: [], broadcast: jest.fn() };

      const tplId = "iso_davids_tent_k";
      IsoAbilityLookup._loadData()[tplId] = {
        id: tplId,
        name: "David's Tent [K]",
        sides: {
          shared: {
            type: CARD_TYPES.FORTRESS,
            abilities: [
              {
                ability_id: "ab_iso_tent",
                activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
                conditions: [
                  {
                    condition_type: "zone_check",
                    operator: ">=",
                    value: 1,
                    selector: {
                      target_type: "card",
                      scope: [AST_SCOPES.DECK, AST_SCOPES.RESERVE_PILE],
                      zone_owner: AST_ZONE_OWNERS.CONTROLLER,
                    },
                  },
                ],
                effects: [{ action: AST_ACTIONS.DRAW, count: 1 }],
              },
            ],
          },
        },
      };

      const deckCard = Object.assign(new IsoCard(), {
        id: "deck_1",
        controllerId: isoP1.sessionId,
        originalOwnerId: isoP1.sessionId,
        zone: ZONES.DECK,
        Type: CARD_TYPES.HERO,
        inGameType: CARD_TYPES.HERO,
      });
      isoP1.deck.push(deckCard);
      isoRoom.cardLookup.set(deckCard.id, deckCard);

      const fortress = Object.assign(new IsoCard(), {
        id: "iso_fortress",
        templateId: tplId,
        controllerId: isoP1.sessionId,
        originalOwnerId: isoP1.sessionId,
        zone: ZONES.TERRITORY,
        Type: CARD_TYPES.FORTRESS,
        inGameType: CARD_TYPES.FORTRESS,
        isFaceDown: false,
        isFaceUp: true,
      });
      isoP1.territory.push(fortress);
      isoRoom.cardLookup.set(fortress.id, fortress);

      const res = IsoTriggerService.emitTerritoryPlayTriggers(isoRoom, isoP1, [fortress], {
        toZone: ZONES.TERRITORY,
      });
      expect(res.queued).toBe(1);
    });
  });

  it("supports static, instance, and detached evaluate calls for private-zone conditions", () => {
    addToZone(p1, ZONES.DECK, {
      id: "deck_card_1",
      Type: CARD_TYPES.HERO,
      inGameType: CARD_TYPES.HERO,
    });

    const conditions = [
      {
        condition_type: "zone_check",
        operator: ">=",
        value: 1,
        selector: {
          target_type: "hero",
          scope: [AST_SCOPES.DECK],
          zone_owner: AST_ZONE_OWNERS.CONTROLLER,
        },
      },
    ];

    expect(ConditionEvaluator.evaluate(conditions, { room, player: p1 }).valid).toBe(true);
    expect(new ConditionEvaluator().evaluate(conditions, { room, player: p1 }).valid).toBe(true);
    const { evaluate } = ConditionEvaluator;
    expect(evaluate(conditions, { room, player: p1 }).valid).toBe(true);
  });

  it("blocks recursive self-triggering in TriggeredEffectService for non-self-scoped events (on_draw / on_search)", () => {
    const { TriggeredEffectService } = require("../src/services/TriggeredEffectService");
    const { AST_TRIGGER_EVENTS } = require("../../shared/astConstants");

    const harpTpl = "test_davids_harp_k";
    registerTemplate(harpTpl, {
      card_id: harpTpl,
      card_name: "David's Harp [K]",
      sides: {
        top: {
          abilities: [
            {
              ability_id: "draw_on_opp_draw",
              activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
              is_optional: true,
              trigger_event: AST_TRIGGER_EVENTS.ON_DRAW,
              effects: [{ step: 1, action: AST_ACTIONS.DRAW, effect_type: "instant", duration: "instant" }],
            },
          ],
        },
      },
    });

    const harp = addToZone(p1, ZONES.TERRITORY, {
      id: "harp_1",
      templateId: harpTpl,
      Name: "David's Harp [K]",
      Type: CARD_TYPES.ARTIFACT,
      isFaceDown: false,
      isFaceUp: true,
    });
    const otherSource = addToZone(p2, ZONES.TERRITORY, {
      id: "opp_src_1",
      Name: "Opponent Drawer",
      Type: CARD_TYPES.HERO,
      isFaceDown: false,
      isFaceUp: true,
    });

    // Self-emitted on_draw from David's Harp must NOT re-trigger itself
    const selfRes = TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_DRAW, {
      triggerSourceCard: harp,
    });
    expect(selfRes.queued).toBe(0);

    // Same-event on_draw caused by a different card still triggers David's Harp
    const otherRes = TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_DRAW, {
      triggerSourceCard: otherSource,
    });
    expect(otherRes.queued).toBe(1);
  });

  it("emits ON_ATTACK in BattleService.onCardEnteredBattle so territory watchers trigger without double-triggering the attacker", () => {
    const { BattleService } = require("../src/services/BattleService");
    const { AST_TRIGGER_EVENTS } = require("../../shared/astConstants");

    const tentTpl = "test_davids_tent_on_attack";
    registerTemplate(tentTpl, {
      card_id: tentTpl,
      card_name: "David's Tent [K]",
      sides: {
        top: {
          abilities: [
            {
              ability_id: "draw_when_lone_isamuel_attacks",
              activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
              is_optional: true,
              trigger_event: AST_TRIGGER_EVENTS.ON_ATTACK,
              conditions: [
                {
                  condition_type: "zone_check",
                  operator: "==",
                  value: 1,
                  selector: {
                    selection_mode: "automatic_all",
                    zone_owner: AST_ZONE_OWNERS.CONTROLLER,
                    scope: [AST_SCOPES.BATTLE],
                    target_type: "hero",
                    alignment: "good",
                    references: ["I Samuel"],
                    state_filters: ["lone"],
                  },
                },
              ],
              effects: [{ step: 1, action: AST_ACTIONS.DRAW, effect_type: "instant", duration: "instant" }],
            },
          ],
        },
      },
    });
    const heroTpl = "test_isamuel_attacker";
    registerTemplate(heroTpl, {
      card_id: heroTpl,
      card_name: "David (I Samuel)",
      sides: {
        top: {
          abilities: [
            {
              ability_id: "hero_own_on_attack",
              activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
              is_optional: false,
              trigger_event: AST_TRIGGER_EVENTS.ON_ATTACK,
              effects: [{ step: 1, action: AST_ACTIONS.DRAW, effect_type: "instant", duration: "instant" }],
            },
          ],
        },
      },
    });

    const tent = addToZone(p1, ZONES.TERRITORY, {
      id: "tent_1",
      templateId: tentTpl,
      Name: "David's Tent [K]",
      Type: CARD_TYPES.FORTRESS,
      isFaceDown: false,
      isFaceUp: true,
    });
    const hero = addToZone(p1, ZONES.BATTLEFIELD, {
      id: "hero_isam_1",
      templateId: heroTpl,
      Name: "David",
      Type: CARD_TYPES.HERO,
      Alignment: "Good",
      Reference: "I Samuel 16:13",
      IsCharacter: true,
      isFaceDown: false,
      isFaceUp: true,
    });

    BattleService.onCardEnteredBattle(room, p1, hero, ZONES.BATTLEFIELD, { fromZone: ZONES.TERRITORY });

    const allRecorded = [
      ...state.effectChronicle.items,
      ...state.effectChronicle.history,
    ];
    expect(allRecorded.some((e) => e.cardId === tent.id && e.abilityId === "draw_when_lone_isamuel_attacks")).toBe(true);
    expect(allRecorded.some((e) => e.cardId === hero.id && e.abilityId === "hero_own_on_attack")).toBe(false);
  });

  it("auto-discards Dominants and Territory-class Enhancements on finishChronicle in Standard mode (with Undo) while preserving ongoing/placed cards and Arena mode", () => {
    const { EffectChronicleService } = require("../src/services/EffectChronicleService");
    const { ChronicleRollbackService } = require("../src/services/ChronicleRollbackService");
    const { AbilityExecutionLedger, EXECUTION_STATUS } = require("../src/services/AbilityExecutionLedger");

    // 1. Standard mode: Dominant in battlefield auto-discards and Undo restores it
    const dom = addToZone(p1, ZONES.BATTLEFIELD, {
      id: "dom_sog",
      Name: "Son of God",
      Type: "Dominant",
      Alignment: "Good",
      IsDominant: true,
    });
    const txDom = ChronicleRollbackService.beginTransaction(room, { command: "TestDominant" });
    EffectChronicleService.enqueueCards(room, [{ card: dom, abilityId: "dom_ab" }], p1.sessionId, "ACTIVATE_ABILITY");
    EffectChronicleService.executeItem(room, { sessionId: p1.sessionId }, state.effectChronicle.items[0].id);
    ChronicleRollbackService.endTransaction(room, txDom);

    expect(room.cardLookup.get(dom.id).zone).toBe(ZONES.DISCARD);
    expect(p1.discard.some((c) => c.id === dom.id)).toBe(true);

    ChronicleRollbackService.rollbackTransaction(room, txDom, p1);
    expect(room.cardLookup.get(dom.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(state.battlefield.some((c) => c.id === dom.id)).toBe(true);

    // 2. Standard mode: TC Enhancement in territory auto-discards and Undo restores it
    const tcEnh = addToZone(p1, ZONES.TERRITORY, {
      id: "tc_enh_1",
      Name: "TC Instant Enh",
      Type: "GE",
      Alignment: "Good",
      Class: "Territory",
      IsEnhancement: true,
      IsCharacter: false,
    });
    const txTc = ChronicleRollbackService.beginTransaction(room, { command: "TestTc" });
    EffectChronicleService.enqueueCards(room, [{ card: tcEnh, abilityId: "tc_ab" }], p1.sessionId, "PLAY_CARD");
    EffectChronicleService.executeItem(room, { sessionId: p1.sessionId }, state.effectChronicle.items[0].id);
    ChronicleRollbackService.endTransaction(room, txTc);

    expect(room.cardLookup.get(tcEnh.id).zone).toBe(ZONES.DISCARD);
    ChronicleRollbackService.rollbackTransaction(room, txTc, p1);
    expect(room.cardLookup.get(tcEnh.id).zone).toBe(ZONES.TERRITORY);

    // 3. TC Enhancement with an active ongoing ledger record stays in territory
    const ongoingTc = addToZone(p1, ZONES.TERRITORY, {
      id: "tc_ongoing_1",
      Name: "TC Ongoing Enh",
      Type: "GE",
      Alignment: "Good",
      Class: "Territory",
      IsEnhancement: true,
      IsCharacter: false,
    });
    AbilityExecutionLedger.recordExecution(room, {
      cardId: ongoingTc.id,
      controllerId: p1.sessionId,
      isOngoing: true,
      status: EXECUTION_STATUS.ACTIVE,
      snapshots: [{ action: AST_ACTIONS.NEGATE, cardId: ongoingTc.id }],
    });
    EffectChronicleService.enqueueCards(room, [{ card: ongoingTc, abilityId: "tc_ong_ab" }], p1.sessionId, "PLAY_CARD");
    EffectChronicleService.executeItem(room, { sessionId: p1.sessionId }, state.effectChronicle.items[0].id);
    expect(ongoingTc.zone).toBe(ZONES.TERRITORY);

    // 3b. TC Enhancement with timed `this_turn` ongoing negate (Teaching in Parables (GoC) -482711692) auto-discards
    const timedTc = addToZone(p1, ZONES.TERRITORY, {
      id: "tc_timed_parables",
      templateId: "-482711692",
      Name: "Teaching in Parables (GoC)",
      Type: "GE",
      Alignment: "Good",
      Class: "Territory, Star",
      IsEnhancement: true,
      IsCharacter: false,
    });
    AbilityExecutionLedger.recordExecution(room, {
      cardId: timedTc.id,
      controllerId: p1.sessionId,
      ability: {
        ability_id: "teaching_in_parables_negate",
        activation_mode: "immediate",
        effects: [{ step: 1, action: AST_ACTIONS.NEGATE, effect_type: "ongoing", duration: "this_turn" }],
      },
      snapshots: [{ action: AST_ACTIONS.NEGATE, cardId: timedTc.id }],
    });
    EffectChronicleService.enqueueCards(room, [{ card: timedTc, abilityId: "teaching_in_parables_negate" }], p1.sessionId, "PLAY_CARD");
    EffectChronicleService.executeItem(room, { sessionId: p1.sessionId }, state.effectChronicle.items[0].id);
    expect(room.cardLookup.get(timedTc.id).zone).toBe(ZONES.DISCARD);
    expect(p1.discard.some((c) => c.id === timedTc.id)).toBe(true);

    // 4. Arena mode keeps Dominant in play manually
    state.isArenaMode = true;
    const arenaDom = addToZone(p1, ZONES.TERRITORY, {
      id: "dom_arena",
      Name: "Arena Dominant",
      Type: "Dominant",
      Alignment: "Good",
      IsDominant: true,
    });
    EffectChronicleService.enqueueCards(room, [{ card: arenaDom, abilityId: "dom_ar_ab" }], p1.sessionId, "ACTIVATE_ABILITY");
    EffectChronicleService.executeItem(room, { sessionId: p1.sessionId }, state.effectChronicle.items[0].id);
    expect(arenaDom.zone).toBe(ZONES.TERRITORY);
  });

  test("discarding a Dominant from hand to discard in Discard Phase does NOT trigger onDominantPlayed immediate ability", () => {
    const { MoveCardCommand } = require("../src/commands/MoveCardCommand");
    const { BattleTriggerService } = require("../src/services/BattleTriggerService");
    const spy = jest.spyOn(BattleTriggerService, "onDominantPlayed");
    room.broadcastGameLog = jest.fn();
    state.currentPhase = "discard";
    state.activePlayer = p1.sessionId;
    const dom = addToZone(p1, ZONES.HAND, {
      id: "dom_discard_test",
      Name: "Son of God",
      Type: "Dominant",
      Alignment: "Good",
      SpecialAbility: "Negate and rescue a Lost Soul.",
    });
    const client = { sessionId: p1.sessionId, send: jest.fn() };
    const cmd = new MoveCardCommand(room, client);
    cmd.execute({ from: ZONES.HAND, to: ZONES.DISCARD, cardId: dom.id });

    expect(dom.zone).toBe(ZONES.DISCARD);
    expect(spy).not.toHaveBeenCalled();
    expect(state.effectChronicle.items).toHaveLength(0);
    spy.mockRestore();
  });

  it("auto-discards multi-step negate+chained_target Dominant (Son of God pattern) after Hook-4 suppression and restores cleanly on Undo", () => {
    const { AbilityResolver } = require("../src/ast/AbilityResolver");
    const { BattleTriggerService } = require("../src/services/BattleTriggerService");
    const { SelectTargetCommand } = require("../src/commands/SelectTargetCommand");
    const { NegateSuppressionService } = require("../src/services/NegateSuppressionService");
    const { AST_SELECTION_MODES, AST_DEPENDENCIES } = require("../../shared/astConstants");

    const domTpl = "test_sog_negate_rescue_tpl";
    registerTemplate(domTpl, {
      card_id: domTpl,
      card_name: "Test Rescue Dominant",
      sides: {
        top: {
          abilities: [
            {
              ability_id: "ab_negate_and_rescue",
              activation_mode: AST_ACTIVATION_MODES.IMMEDIATE,
              is_optional: false,
              conditions: [],
              costs: [],
              modifiers: [],
              effects: [
                {
                  step: 1,
                  action: AST_ACTIONS.NEGATE,
                  effect_type: "instant",
                  duration: "instant",
                  target: {
                    selection_mode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
                    zone_owner: AST_ZONE_OWNERS.OPPONENT,
                    scope: [AST_SCOPES.LAND_OF_BONDAGE],
                    target_type: "lost_soul",
                    count: { fixed_value: 1 },
                  },
                  creates_context_scope: true,
                  is_optional: false,
                  dependency: AST_DEPENDENCIES.ALWAYS,
                },
                {
                  step: 2,
                  action: AST_ACTIONS.RESCUE,
                  effect_type: "instant",
                  duration: "instant",
                  target: {
                    selection_mode: AST_SELECTION_MODES.CHAINED_TARGET,
                    zone_owner: AST_ZONE_OWNERS.OPPONENT,
                    scope: [AST_SCOPES.LAND_OF_BONDAGE],
                    target_type: "lost_soul",
                    ref_step: 1,
                  },
                  destination: ZONES.LAND_OF_REDEMPTION,
                  creates_context_scope: false,
                  is_optional: false,
                  dependency: AST_DEPENDENCIES.IF_PREVIOUS_SUCCESSFUL,
                },
              ],
            },
          ],
        },
      },
    });

    const lsTpl = "test_ability_lost_soul_tpl";
    registerTemplate(lsTpl, {
      card_id: lsTpl,
      card_name: "Test Ability Lost Soul",
      sides: {
        top: {
          abilities: [
            {
              ability_id: "ls_triggered_ab",
              activation_mode: AST_ACTIVATION_MODES.TRIGGERED,
              is_optional: false,
              trigger_event: "on_draw",
              effects: [{ step: 1, action: AST_ACTIONS.DRAW, effect_type: "instant", duration: "instant" }],
            },
          ],
        },
      },
    });

    room.broadcastGameLog = jest.fn();
    room.abilityResolver = new AbilityResolver(room);
    const client1 = { sessionId: p1.sessionId, send: jest.fn() };
    room.clients = [client1];

    const ls1 = addToZone(p2, ZONES.LAND_OF_BONDAGE, {
      id: "ls_ability_1",
      templateId: lsTpl,
      Name: "Test Ability Lost Soul",
      Type: "Lost Soul",
      Alignment: "Neutral",
    });
    // Second Lost Soul forces interactive manual_controller selection in step 1
    addToZone(p2, ZONES.LAND_OF_BONDAGE, {
      id: "ls_ability_2",
      templateId: lsTpl,
      Name: "Test Ability Lost Soul 2",
      Type: "Lost Soul",
      Alignment: "Neutral",
    });
    const dom = addToZone(p1, ZONES.BATTLEFIELD, {
      id: "dom_sog_chain",
      templateId: domTpl,
      Name: "Test Rescue Dominant",
      Type: "Dominant",
      Alignment: "Good",
      IsDominant: true,
    });

    const trigRes = BattleTriggerService.onDominantPlayed(room, p1, dom, { from: ZONES.HAND, to: ZONES.BATTLEFIELD });
    expect(trigRes.triggered).toBe(true);
    expect(state.effectChronicle.items.length).toBeGreaterThanOrEqual(1);

    const step0Item = state.effectChronicle.items[0];
    const cmd = new SelectTargetCommand(room, client1);
    cmd.execute({
      itemId: step0Item.id,
      abilityId: "ab_negate_and_rescue",
      selectedCardIds: [ls1.id],
    });

    // Hook 4 created an until_end_of_battle suppression (requiresSourceInPlay=false),
    // yet the Dominant must still be auto-discarded after step 2 rescues the Lost Soul.
    const activeSups = NegateSuppressionService.getActiveSuppressions(room);
    expect(activeSups.some((s) => s.sourceCardId === dom.id && !s.requiresSourceInPlay)).toBe(true);
    expect(room.cardLookup.get(ls1.id).zone).toBe(ZONES.LAND_OF_REDEMPTION);
    expect(p1.redeemedSouls).toBe(1);
    expect(room.cardLookup.get(dom.id).zone).toBe(ZONES.DISCARD);
    expect(p1.discard.some((c) => c.id === dom.id)).toBe(true);
    expect(state.battlefield.some((c) => c.id === dom.id)).toBe(false);

    // Undo restores Dominant back to battlefield, Lost Soul back to LOB, redeemedSouls to 0, and removes suppression.
    cmd.undo();
    expect(room.cardLookup.get(dom.id).zone).toBe(ZONES.BATTLEFIELD);
    expect(state.battlefield.some((c) => c.id === dom.id)).toBe(true);
    expect(room.cardLookup.get(ls1.id).zone).toBe(ZONES.LAND_OF_BONDAGE);
    expect(p1.redeemedSouls).toBe(0);
    expect(NegateSuppressionService.getActiveSuppressions(room)).toHaveLength(0);
  });

  it("keeps a Dominant with a permanent requiresSourceInPlay ongoing negate suppression in play", () => {
    const { EffectChronicleService } = require("../src/services/EffectChronicleService");
    const { NegateSuppressionService } = require("../src/services/NegateSuppressionService");

    const ongoingDom = addToZone(p1, ZONES.TERRITORY, {
      id: "dom_perm_neg",
      Name: "Permanent Negate Dominant",
      Type: "Dominant",
      Alignment: "Evil",
      IsDominant: true,
    });
    const sup = NegateSuppressionService.registerSuppression(room, {
      sourceCard: ongoingDom,
      controllerId: p1.sessionId,
      effect: {
        action: AST_ACTIONS.NEGATE,
        effect_type: "ongoing",
        duration: "permanent",
        target: { selection_mode: "automatic_all", zone_owner: "opponent", scope: ["in_play"] },
      },
    });
    expect(sup.requiresSourceInPlay).toBe(true);

    EffectChronicleService.enqueueCards(room, [{ card: ongoingDom, abilityId: "perm_ab" }], p1.sessionId, "ACTIVATE_ABILITY");
    EffectChronicleService.executeItem(room, { sessionId: p1.sessionId }, state.effectChronicle.items[0].id);

    expect(room.cardLookup.get(ongoingDom.id).zone).toBe(ZONES.TERRITORY);
  });
});

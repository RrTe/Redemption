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
});

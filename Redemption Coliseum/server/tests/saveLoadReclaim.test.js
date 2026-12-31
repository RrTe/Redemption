// server/tests/saveLoadReclaim.test.js
const crypto = require("crypto");
const { StateView, Encoder } = require("@colyseus/schema");
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { CardAction } = require("../../shared/actionSchema");
const GameStateService = require("../src/services/GameStateService");
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");

const SECRET_KEY =
  process.env.SAVE_GAME_SECRET || "RedemptionColiseum_SuperSecretKey_2026";

describe("GameStateService Save/Load & Multiplayer Arena Reclaim", () => {
  const buildCard = (id, name, ownerId, zone, extra = {}) => {
    const card = new Card();
    card.id = id;
    card.templateId = id;
    card.Name = name;
    card.originalOwnerId = ownerId;
    card.controllerId = ownerId;
    card.zone = zone;
    card.counters.set("generic", 2);
    const action = new CardAction();
    action.id = "play";
    action.label = "Play";
    card.availableActions.push(action);
    Object.assign(card, extra);
    return card;
  };

  test("restores a signed Arena save with cards in all zones and lets 2 clients reclaim without StateView.add errors", () => {
    // 1. Build a live Arena RoomState with cards across all zones (including land_of_bondage, reserve, artifact, battlefield)
    const originalState = new RoomState();
    originalState.isArenaMode = true;
    originalState.currentPhase = PHASES.BATTLE;
    originalState.round = 3;
    originalState.startingPlayerId = "old_p1";

    const p1 = new PlayerState();
    p1.sessionId = "old_p1";
    p1.name = "Alice";
    p1.deckName = "Deck A";
    p1.redeemedSouls = 2;
    p1.turn = 2;

    const p2 = new PlayerState();
    p2.sessionId = "old_p2";
    p2.name = "Bob";
    p2.deckName = "Deck B";
    p2.redeemedSouls = 1;
    p2.turn = 2;

    originalState.players.set("old_p1", p1);
    originalState.players.set("old_p2", p2);

    const playerZones = [
      ZONES.DECK,
      ZONES.HAND,
      ZONES.RESERVE,
      ZONES.TERRITORY,
      ZONES.ARTIFACT,
      ZONES.LAND_OF_BONDAGE,
      ZONES.LAND_OF_REDEMPTION,
      ZONES.DISCARD,
      ZONES.BANISH,
      ZONES.SET_ASIDE,
    ];

    playerZones.forEach((zone, idx) => {
      p1[zone].push(buildCard(`p1_${zone}_${idx}`, `P1 ${zone}`, "old_p1", zone));
      p2[zone].push(buildCard(`p2_${zone}_${idx}`, `P2 ${zone}`, "old_p2", zone));
    });

    originalState.battlefield.push(
      buildCard("bf_1", "Battle Hero", "old_p1", ZONES.BATTLEFIELD),
      buildCard("bf_2", "Battle EC", "old_p2", ZONES.BATTLEFIELD),
    );

    // 2. Serialize & sign exactly as GameRoom.onMessage("requestSaveGame") does
    const payload = {
      state: originalState.toJSON(),
      savedBySessionId: "old_p1",
      chatHistory: [{ sender: "Alice", text: "Saved!" }],
    };
    const signature = crypto
      .createHmac("sha256", SECRET_KEY)
      .update(JSON.stringify(payload))
      .digest("hex");
    const signedSave = { data: payload, signature };

    // 3. Create a fresh RoomState with real Colyseus Encoder + StateView instances
    const restoredState = new RoomState();
    const encoder = new Encoder(restoredState);
    const clientViews = new Map();
    restoredState._clientViews = clientViews;

    const room = {
      state: restoredState,
      clientViews,
      cardLookup: new Map(),
      oldToNewSessionIdMap: new Map(),
      savedPlayers: [],
      chatHistory: [],
    };

    expect(() => GameStateService.restoreState(room, signedSave)).not.toThrow();
    expect(room.state.isArenaMode).toBe(true);
    expect(room.savedPlayers).toHaveLength(2);
    expect(room.state.battlefield).toHaveLength(2);

    // 4. Reclaim both players with live StateView instances
    const c1 = { sessionId: "new_p1", view: new StateView() };
    const c2 = { sessionId: "new_p2", view: new StateView() };
    clientViews.set(c1.sessionId, c1.view);
    clientViews.set(c2.sessionId, c2.view);

    expect(() =>
      GameStateService.reclaimSavedPlayer(room, c1, { playerName: "Alice" }),
    ).not.toThrow();
    expect(() =>
      GameStateService.reclaimSavedPlayer(room, c2, { playerName: "Bob" }),
    ).not.toThrow();

    // 5. Verify Colyseus full-state encoding for both client views succeeds without throwing
    expect(() => encoder.encodeAll(c1.view)).not.toThrow();
    expect(() => encoder.encodeAll(c2.view)).not.toThrow();

    // 6. Verify all zones, ownership, counters, and Schema collections are intact
    const restoredP1 = room.state.players.get("new_p1");
    const restoredP2 = room.state.players.get("new_p2");
    expect(restoredP1).toBeDefined();
    expect(restoredP2).toBeDefined();

    for (const zone of playerZones) {
      expect(restoredP1[zone]).toHaveLength(1);
      expect(restoredP2[zone]).toHaveLength(1);
      const cardP1 = restoredP1[zone][0];
      expect(cardP1.originalOwnerId).toBe("new_p1");
      expect(cardP1.controllerId).toBe("new_p1");
      expect(cardP1.counters.get("generic")).toBe(2);
      expect(typeof cardP1.availableActions.push).toBe("function");
    }

    expect(room.state.battlefield[0].controllerId).toBe("new_p1");
    expect(room.state.battlefield[0].originalOwnerId).toBe("new_p1");
    expect(room.state.battlefield[1].controllerId).toBe("new_p2");
    expect(room.state.battlefield[1].originalOwnerId).toBe("new_p2");
  });
});

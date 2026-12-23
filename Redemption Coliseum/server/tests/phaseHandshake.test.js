const { NextPhaseCommand } = require("../src/commands/NextPhaseCommand");
const { TogglePhaseHandshakeCommand } = require("../src/commands/TogglePhaseHandshakeCommand");
const { RespondPhaseTransitionCommand } = require("../src/commands/RespondPhaseTransitionCommand");
const { PassInitiativeCommand } = require("../src/commands/PassInitiativeCommand");
const { MoveCardCommand } = require("../src/commands/MoveCardCommand");
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { PHASES } = require("../../shared/phases");
const { ZONES } = require("../../shared/zones");
const { BATTLE_STATE_REASON } = require("../../shared/battleConstants");

describe("Bilateral Phase Transition Handshake", () => {
  let room;
  let client1;
  let client2;
  let player1;
  let player2;

  beforeEach(() => {
    room = {
      roomId: "test-room",
      state: new RoomState(),
      clients: [],
      broadcast: jest.fn(),
      broadcastGameLog: jest.fn(),
      cardLookup: new Map(),
      undoManager: { clear: jest.fn(), getAvailableUndoCount: () => 0 },
      phaseService: {
        advancePhase: jest.fn((state, player) => {
          if (state.currentPhase === PHASES.PREP) {
            state.currentPhase = PHASES.BATTLE;
          } else if (state.currentPhase === PHASES.BATTLE) {
            state.currentPhase = PHASES.DISCARD;
          }
          return null;
        }),
      },
      pendingPhaseTransition: null,
    };

    client1 = {
      sessionId: "p1",
      send: jest.fn(),
    };

    client2 = {
      sessionId: "p2",
      send: jest.fn(),
    };

    player1 = new PlayerState();
    player1.sessionId = "p1";
    player1.name = "Player 1";
    player1.turn = 1;
    room.state.players.set("p1", player1);

    player2 = new PlayerState();
    player2.sessionId = "p2";
    player2.name = "Player 2";
    player2.turn = 1;
    room.state.players.set("p2", player2);

    room.state.activePlayer = "p1";
    room.state.currentPhase = PHASES.PREP;
  });

  test("Solo Mode: directly advances phase when no opponent client exists", () => {
    room.clients = [client1];

    const nextCmd = new NextPhaseCommand(room, client1);
    nextCmd.execute();

    expect(room.phaseService.advancePhase).toHaveBeenCalled();
    expect(room.state.currentPhase).toBe(PHASES.BATTLE);
    expect(client1.send).not.toHaveBeenCalledWith("phaseTransitionWaiting", expect.anything());
    expect(room.pendingPhaseTransition).toBeNull();
  });

  test("Multiplayer Default: directly advances phase when requireHandshake is false/omitted", () => {
    room.clients = [client1, client2];

    const nextCmd = new NextPhaseCommand(room, client1);
    nextCmd.execute();

    expect(room.phaseService.advancePhase).toHaveBeenCalled();
    expect(room.state.currentPhase).toBe(PHASES.BATTLE);
    expect(room.pendingPhaseTransition).toBeNull();
  });

  test("Opponent Preference: initiates handshake if opponent has toggle enabled even when active player passes no flag", () => {
    room.clients = [client1, client2];

    const toggleCmd = new TogglePhaseHandshakeCommand(room, client2);
    toggleCmd.execute({ enabled: true });

    const nextCmd = new NextPhaseCommand(room, client1);
    nextCmd.execute();

    expect(room.phaseService.advancePhase).not.toHaveBeenCalled();
    expect(client2.send).toHaveBeenCalledWith("phaseTransitionPrompt", expect.anything());
  });

  test("Multiplayer Handshake: initiates waiting and prompt when requireHandshake is true", () => {
    room.clients = [client1, client2];

    const nextCmd = new NextPhaseCommand(room, client1);
    nextCmd.execute({ requireHandshake: true });

    // Phase must NOT advance yet
    expect(room.phaseService.advancePhase).not.toHaveBeenCalled();
    expect(room.state.currentPhase).toBe(PHASES.PREP);

    // Requester receives waiting state
    expect(client1.send).toHaveBeenCalledWith("phaseTransitionWaiting", {
      fromPhase: PHASES.PREP,
      toPhase: PHASES.BATTLE,
    });

    // Opponent receives confirmation prompt
    expect(client2.send).toHaveBeenCalledWith("phaseTransitionPrompt", {
      requestingPlayerId: "p1",
      requestingPlayerName: "Player 1",
      fromPhase: PHASES.PREP,
      toPhase: PHASES.BATTLE,
    });

    expect(room.pendingPhaseTransition).toEqual(
      expect.objectContaining({
        requestingPlayerId: "p1",
        fromPhase: PHASES.PREP,
        toPhase: PHASES.BATTLE,
      }),
    );
  });

  test("Multiplayer Handshake: requester cannot resolve own prompt", () => {
    room.clients = [client1, client2];

    const nextCmd = new NextPhaseCommand(room, client1);
    nextCmd.execute({ requireHandshake: true });

    const respondCmd = new RespondPhaseTransitionCommand(room, client1); // Requester attempts to resolve
    respondCmd.execute({ accept: true });

    // Transition should still be pending and phase not advanced
    expect(room.phaseService.advancePhase).not.toHaveBeenCalled();
    expect(room.pendingPhaseTransition).not.toBeNull();
  });

  test("Opponent Declines ('Wait / React'): holds priority and closes dialogs without advancing phase", () => {
    room.clients = [client1, client2];

    const nextCmd = new NextPhaseCommand(room, client1);
    nextCmd.execute({ requireHandshake: true });

    const respondCmd = new RespondPhaseTransitionCommand(room, client2);
    respondCmd.execute({ accept: false });

    expect(room.phaseService.advancePhase).not.toHaveBeenCalled();
    expect(room.state.currentPhase).toBe(PHASES.PREP);
    expect(room.pendingPhaseTransition).toBeNull();

    expect(room.broadcast).toHaveBeenCalledWith("phaseTransitionResolved", {
      accepted: false,
      fromPhase: PHASES.PREP,
      toPhase: PHASES.BATTLE,
    });

    expect(room.broadcastGameLog).toHaveBeenCalledWith(
      expect.stringContaining("Player 2 holds priority to react."),
    );
    expect(client1.send).toHaveBeenCalledWith("gameToast", {
      message: "Opponent holds priority to react.",
      type: "info",
    });
  });

  test("Opponent Accepts ('Pass'): advances phase and broadcasts resolved", () => {
    room.clients = [client1, client2];

    const nextCmd = new NextPhaseCommand(room, client1);
    nextCmd.execute({ requireHandshake: true });

    const respondCmd = new RespondPhaseTransitionCommand(room, client2);
    respondCmd.execute({ accept: true });

    expect(room.phaseService.advancePhase).toHaveBeenCalled();
    expect(room.state.currentPhase).toBe(PHASES.BATTLE);
    expect(room.pendingPhaseTransition).toBeNull();

    expect(room.broadcast).toHaveBeenCalledWith("phaseTransitionResolved", {
      accepted: true,
      fromPhase: PHASES.PREP,
      toPhase: PHASES.BATTLE,
    });
  });

  test("Battle Phase End: always enforces handshake even when requireHandshake and preferences are false", () => {
    room.clients = [client1, client2];
    room.state.currentPhase = PHASES.BATTLE;

    const nextCmd = new NextPhaseCommand(room, client1);
    nextCmd.execute({ requireHandshake: false });

    expect(room.phaseService.advancePhase).not.toHaveBeenCalled();
    expect(room.state.currentPhase).toBe(PHASES.BATTLE);
    expect(client1.send).toHaveBeenCalledWith("phaseTransitionWaiting", {
      fromPhase: PHASES.BATTLE,
      toPhase: PHASES.DISCARD,
    });
    expect(client2.send).toHaveBeenCalledWith(
      "phaseTransitionPrompt",
      expect.objectContaining({
        requestingPlayerId: "p1",
        fromPhase: PHASES.BATTLE,
        toPhase: PHASES.DISCARD,
      }),
    );
  });

  test("Battle Phase End: blocks nextPhase when Special Initiative is active", () => {
    room.clients = [client1, client2];
    room.state.currentPhase = PHASES.BATTLE;
    room.state.battle.specialInitiativePlayerId = "p1";

    const nextCmd = new NextPhaseCommand(room, client1);
    nextCmd.execute();

    expect(room.phaseService.advancePhase).not.toHaveBeenCalled();
    expect(room.pendingPhaseTransition).toBeNull();
  });

  test("Battle Phase End: accepting handshake cleans up surviving characters and enhancements via BattleService.reset", () => {
    room.clients = [client1, client2];
    room.state.currentPhase = PHASES.BATTLE;

    const hero = Object.assign(new Card(), {
      id: "hero-1",
      Name: "Hero",
      Type: "Hero",
      Brigade: "White",
      Strength: "5",
      Toughness: "5",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });

    const enh = Object.assign(new Card(), {
      id: "enh-1",
      Name: "Enhancement",
      Type: "GE",
      Brigade: "White",
      Strength: "2",
      Toughness: "2",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });

    room.state.battlefield.push(hero, enh);
    room.cardLookup.set(hero.id, hero);
    room.cardLookup.set(enh.id, enh);

    const nextCmd = new NextPhaseCommand(room, client1);
    nextCmd.execute();

    expect(room.state.battlefield.length).toBe(2);

    const respondCmd = new RespondPhaseTransitionCommand(room, client2);
    respondCmd.execute({ accept: true });

    expect(room.state.currentPhase).toBe(PHASES.DISCARD);
    expect(room.state.battlefield.length).toBe(0);
    expect(player1.territory.map((c) => c.id)).toContain("hero-1");
    expect(player1.discard.map((c) => c.id)).toContain("enh-1");
  });

  test("Wait / React sets phaseHoldPlayerId and Pass releases it (auto-advancing held bot phase in bot match)", () => {
    room.clients = [client1, client2];
    room.state.isBotMatch = true;
    room.state.currentPhase = PHASES.BATTLE;

    new NextPhaseCommand(room, client1).execute();
    new RespondPhaseTransitionCommand(room, client2).execute({ accept: false });

    expect(room.state.phaseHoldPlayerId).toBe("p2");
    expect(room._heldPhaseTransition).toEqual({
      requestingPlayerId: "p1",
      fromPhase: PHASES.BATTLE,
      toPhase: PHASES.DISCARD,
    });
    expect(room.state.currentPhase).toBe(PHASES.BATTLE);

    const passCmd = new PassInitiativeCommand(room, client2);
    passCmd.execute();

    expect(room.state.phaseHoldPlayerId).toBe("");
    expect(room._heldPhaseTransition).toBeNull();
    expect(room.state.currentPhase).toBe(PHASES.DISCARD);
    expect(room.phaseService.advancePhase).toHaveBeenCalledTimes(1);
  });

  test("Wait / React priority hold: zone-change MoveCard clears hold (with undo), same-zone reposition keeps hold", () => {
    room.clients = [client1, client2];
    room.state.isBotMatch = true;
    room.state.currentPhase = PHASES.PREP;

    const handDom = Object.assign(new Card(), {
      id: "dom-1",
      Name: "Son of God",
      Type: "Dominant",
      Alignment: "Good",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.HAND,
    });
    const terrHero = Object.assign(new Card(), {
      id: "terr-1",
      Name: "Watcher",
      Type: "Hero",
      Alignment: "Good",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.TERRITORY,
      x: 100,
      y: 100,
    });
    player2.hand.push(handDom);
    player2.territory.push(terrHero);
    room.cardLookup.set(handDom.id, handDom);
    room.cardLookup.set(terrHero.id, terrHero);

    new NextPhaseCommand(room, client1).execute({ requireHandshake: true });
    new RespondPhaseTransitionCommand(room, client2).execute({ accept: false });
    expect(room.state.phaseHoldPlayerId).toBe("p2");

    // Repositioning inside Territory must NOT release priority hold
    new MoveCardCommand(room, client2).execute({
      cardId: "terr-1",
      from: ZONES.TERRITORY,
      to: ZONES.TERRITORY,
      x: 240,
      y: 120,
    });
    expect(room.state.phaseHoldPlayerId).toBe("p2");

    // Playing a card across zones releases priority hold and supports Undo
    const moveCmd = new MoveCardCommand(room, client2);
    moveCmd.execute({
      cardId: "dom-1",
      from: ZONES.HAND,
      to: ZONES.TERRITORY,
      x: 300,
      y: 120,
    });
    expect(room.state.phaseHoldPlayerId).toBe("");
    expect(room._heldPhaseTransition).toBeNull();

    moveCmd.undo();
    expect(room.state.phaseHoldPlayerId).toBe("p2");
  });

  test("Unblocked Battle Pass: defender pass initiates Battle Resolution (REG Rule C), attacker cannot pass block", () => {
    room.clients = [client1, client2];
    room.state.currentPhase = PHASES.BATTLE;
    room.state.battle.stateReason = BATTLE_STATE_REASON.UNBLOCKED;
    room.state.battle.rescueAttemptOccurred = true;
    room.state.battle.blockOccurred = false;
    room.state.battle.blockDeclined = false;
    room.state.battle.initiativePlayerId = "";

    // Attacker trying to pass unblocked block window is ignored
    new PassInitiativeCommand(room, client1).execute();
    expect(room.state.battle.blockDeclined).toBe(false);
    expect(room.state.currentPhase).toBe(PHASES.BATTLE);

    // Defender passes unblocked window -> initiates immediate Battle Resolution (non-undoable) & advances to Discard
    const defenderPass = new PassInitiativeCommand(room, client2);
    defenderPass.execute();
    expect(defenderPass.canUndo).toBe(false);
    expect(room.state.currentPhase).toBe(PHASES.DISCARD);
  });

  test("Battle Initiative Pass takes priority over a stale phaseHoldPlayerId and clears hold with undo support", () => {
    room.clients = [client1, client2];
    room.state.currentPhase = PHASES.BATTLE;

    const hero = Object.assign(new Card(), {
      id: "hero-hold",
      Name: "Hero",
      Type: "Hero",
      Brigade: "White",
      Strength: "5",
      Toughness: "5",
      controllerId: "p1",
      originalOwnerId: "p1",
      zone: ZONES.BATTLEFIELD,
    });
    const ec = Object.assign(new Card(), {
      id: "ec-hold",
      Name: "Evil Character",
      Type: "Evil Character",
      Alignment: "Evil",
      Brigade: "Black",
      Strength: "4",
      Toughness: "6",
      controllerId: "p2",
      originalOwnerId: "p2",
      zone: ZONES.BATTLEFIELD,
    });
    room.state.battlefield.push(hero, ec);
    room.cardLookup.set(hero.id, hero);
    room.cardLookup.set(ec.id, ec);

    // Simulate race: defender held battle phase transition while already holding Battle Initiative
    room.state.phaseHoldPlayerId = "p2";
    room._heldPhaseTransition = {
      requestingPlayerId: "p1",
      fromPhase: PHASES.BATTLE,
      toPhase: PHASES.DISCARD,
    };
    room.state.battle.blockOccurred = true;
    room.state.battle.lastCardPlayedPlayerId = "p1";
    room.state.battle.initiativePlayerId = "p2";
    room.state.battle.stateReason = BATTLE_STATE_REASON.STALEMATE;

    const passCmd = new PassInitiativeCommand(room, client2);
    passCmd.execute();

    // Must pass Battle Initiative to attacker AND clear stale phaseHoldPlayerId in one command
    expect(room.state.battle.initiativeOverridePlayerId).toBe("p1");
    expect(room.state.battle.initiativePlayerId).toBe("p1");
    expect(room.state.phaseHoldPlayerId).toBe("");
    expect(room._heldPhaseTransition).toBeNull();
    expect(passCmd.canUndo).toBe(true);

    passCmd.undo();
    expect(room.state.battle.initiativeOverridePlayerId).toBe("");
    expect(room.state.phaseHoldPlayerId).toBe("p2");
    expect(room._heldPhaseTransition).toEqual({
      requestingPlayerId: "p1",
      fromPhase: PHASES.BATTLE,
      toPhase: PHASES.DISCARD,
    });
  });
});

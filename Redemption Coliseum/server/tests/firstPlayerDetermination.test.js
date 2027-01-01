const MatchService = require("../src/services/MatchService");
const { FirstPlayerService } = require("../src/services/FirstPlayerService");
const { ChooseFirstPlayerCommand } = require("../src/commands/ChooseFirstPlayerCommand");
const { MoveCardCommand } = require("../src/commands/MoveCardCommand");
const { RoomState } = require("../src/state/RoomState");
const { PlayerState } = require("../src/state/PlayerState");
const { Card } = require("../src/state/Card");
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");
const {
  FIRST_PLAYER_METHODS,
  FIRST_PLAYER_CHOICES,
  classifyRarityDrawTier,
} = require("../../shared/firstPlayerConstants");

function createTestCard(id, name, overrides = {}) {
  const c = new Card();
  c.id = id;
  c.templateId = id;
  c.Name = name;
  c.Type = "Hero";
  c.Alignment = "Good";
  c.ImageFile = `${id}_img`;
  c.Rarity = "Common";
  c.zone = ZONES.DECK;
  Object.assign(c, overrides);
  return c;
}

function createInteractiveRoom(method = FIRST_PLAYER_METHODS.DICE, extraRoomProps = {}) {
  const state = new RoomState();
  const cardLookup = new Map();

  const client1 = { sessionId: "p1", send: jest.fn(), userData: { playerName: "Alice" } };
  const client2 = { sessionId: "p2", send: jest.fn(), userData: { playerName: "Bob" } };

  const player1 = new PlayerState();
  player1.sessionId = "p1";
  player1.name = "Alice";

  const player2 = new PlayerState();
  player2.sessionId = "p2";
  player2.name = "Bob";

  for (let i = 1; i <= 12; i++) {
    const c1 = createTestCard(`p1_c${i}`, `Hero A${i}`, {
      controllerId: "p1",
      originalOwnerId: "p1",
    });
    player1.deck.push(c1);
    cardLookup.set(c1.id, c1);

    const c2 = createTestCard(`p2_c${i}`, `Hero B${i}`, {
      controllerId: "p2",
      originalOwnerId: "p2",
    });
    player2.deck.push(c2);
    cardLookup.set(c2.id, c2);
  }

  state.players.set("p1", player1);
  state.players.set("p2", player2);

  const room = {
    roomId: "test-fp-room",
    clients: [client1, client2],
    maxClients: 2,
    readyClients: new Set(["p1", "p2"]),
    chatHistory: [],
    state,
    cardLookup,
    firstPlayerMethod: method,
    lock: jest.fn(),
    broadcastGameLog: jest.fn(),
    clock: { setTimeout: jest.fn() },
    ...extraRoomProps,
  };

  return { room, state, client1, client2, player1, player2, cardLookup };
}

describe("Starting Player Determination & Strict 4-Rarity Draw", () => {
  describe("Strict 4-Rarity Whitelist (classifyRarityDrawTier)", () => {
    test("admits ONLY Common, Uncommon, Rare, and Ultra Rare variants with valid artwork and !IsToken", () => {
      expect(classifyRarityDrawTier({ Rarity: "Common", ImageFile: "a" })).toEqual({
        key: "common",
        rank: 1,
      });
      expect(classifyRarityDrawTier({ Rarity: "Uncommon", ImageFile: "b" })).toEqual({
        key: "uncommon",
        rank: 2,
      });
      expect(classifyRarityDrawTier({ Rarity: "Rare", ImageFile: "c" })).toEqual({
        key: "rare",
        rank: 3,
      });
      expect(classifyRarityDrawTier({ Rarity: "Ultra Rare", ImageFile: "d" })).toEqual({
        key: "ultra_rare",
        rank: 4,
      });
      expect(classifyRarityDrawTier({ Rarity: "Ultra-Rare", ImageFile: "e" })).toEqual({
        key: "ultra_rare",
        rank: 4,
      });
      expect(classifyRarityDrawTier({ Rarity: "UltraRare", ImageFile: "f" })).toEqual({
        key: "ultra_rare",
        rank: 4,
      });

      // Strictly exclude EVERY non-whitelisted rarity / token / missing artwork
      const excludedSamples = [
        { Rarity: "Legacy Rare", ImageFile: "x" },
        { Rarity: "Promo", ImageFile: "x" },
        { Rarity: "Fixed", ImageFile: "x" },
        { Rarity: "Deck", ImageFile: "x" },
        { Rarity: "Starter", ImageFile: "x" },
        { Rarity: "National", ImageFile: "x" },
        { Rarity: "National, Winner", ImageFile: "x" },
        { Rarity: "Seasonal", ImageFile: "x" },
        { Rarity: "Regional", ImageFile: "x" },
        { Rarity: "State", ImageFile: "x" },
        { Rarity: "District", ImageFile: "x" },
        { Rarity: "Local", ImageFile: "x" },
        { Rarity: "Winner", ImageFile: "x" },
        { Rarity: "R", ImageFile: "x" },
        { Rarity: "Token", ImageFile: "x" },
        { Rarity: "", ImageFile: "x" },
        { Rarity: "Common", ImageFile: "x", IsToken: true },
        { Rarity: "Rare", ImageFile: "" },
      ];

      for (const sample of excludedSamples) {
        expect(classifyRarityDrawTier(sample)).toBeNull();
      }
    });

    test("builds 4-card Rarity Draw payload strictly from whitelisted pools with winner rank > loser rank", () => {
      const syntheticDb = [
        { id: "c1", Name: "Common Hero", Rarity: "Common", ImageFile: "img_c" },
        { id: "u1", Name: "Uncommon Hero", Rarity: "Uncommon", ImageFile: "img_u" },
        { id: "r1", Name: "Rare Hero", Rarity: "Rare", ImageFile: "img_r" },
        { id: "ur1", Name: "Ultra Hero", Rarity: "Ultra-Rare", ImageFile: "img_ur" },
        { id: "leg1", Name: "Legacy Card", Rarity: "Legacy Rare", ImageFile: "img_leg" },
        { id: "pro1", Name: "Promo Card", Rarity: "Promo", ImageFile: "img_pro" },
        { id: "fix1", Name: "Fixed Card", Rarity: "Fixed", ImageFile: "img_fix" },
      ];

      const roll = FirstPlayerService.generateRollPayload({
        playerIds: ["p1", "p2"],
        method: FIRST_PLAYER_METHODS.RARITY_DRAW,
        rng: () => 0.2,
        cards: syntheticDb,
      });

      expect(roll.method).toBe(FIRST_PLAYER_METHODS.RARITY_DRAW);
      expect(roll.winnerId).toBe("p1");
      expect(roll.loserId).toBe("p2");

      const winCard = roll.rarityDraw.drawnByPlayer.p1;
      const loseCard = roll.rarityDraw.drawnByPlayer.p2;
      expect(winCard.rarityRank).toBeGreaterThan(loseCard.rarityRank);
      expect(["c1", "u1", "r1", "ur1"]).toContain(winCard.id);
      expect(["c1", "u1", "r1", "ur1"]).toContain(loseCard.id);
      expect(winCard.id).not.toBe(loseCard.id);
    });
  });

  describe("Pre-Turn-1 Hand Inspection, Move Lock & Interactive Determination Flows", () => {
    test("Dice Roll resolves immediately with 8-card starting hands, blocks premature card plays, and starts Turn 1 with chosen player", () => {
      const { room, state, client1, client2, player1, player2 } = createInteractiveRoom(
        FIRST_PLAYER_METHODS.DICE,
      );

      MatchService.initializeGame(room, { interactiveFirstPlayer: true });

      // Both players already hold their 8-card starting hand for inspection
      expect(player1.hand.length).toBe(8);
      expect(player2.hand.length).toBe(8);
      expect(state.awaitingFirstPlayerChoice).toBe(true);
      expect(state.currentPhase).toBe("");
      expect(state.startingPlayerId).toBe("");

      const roll = JSON.parse(state.firstPlayerRollJson);
      expect(roll.method).toBe(FIRST_PLAYER_METHODS.DICE);
      expect(roll.stage).toBe("resolved");
      expect(roll.dice[roll.winnerId]).toBeGreaterThan(roll.dice[roll.loserId]);

      const rollWinnerId = state.firstPlayerRollWinnerId;
      const rollLoserId = rollWinnerId === "p1" ? "p2" : "p1";
      const winnerClient = rollWinnerId === "p1" ? client1 : client2;
      const loserClient = rollWinnerId === "p1" ? client2 : client1;
      const winnerPlayer = rollWinnerId === "p1" ? player1 : player2;

      // Playing a card from hand before starting player is decided must be rejected
      const prematureCard = winnerPlayer.hand[0];
      const moveCmd = new MoveCardCommand(room, winnerClient);
      moveCmd.execute({
        from: ZONES.HAND,
        to: ZONES.TERRITORY,
        cardId: prematureCard.id,
      });
      expect(winnerPlayer.hand.length).toBe(8);
      expect(winnerPlayer.territory.length).toBe(0);
      expect(winnerClient.send).toHaveBeenCalledWith(
        "cardMoveFailed",
        expect.objectContaining({ cardId: prematureCard.id }),
      );

      // Non-winner cannot hijack the turn-order choice
      const unauthorizedCmd = new ChooseFirstPlayerCommand(room, loserClient);
      unauthorizedCmd.execute({ action: "turn_order", choice: FIRST_PLAYER_CHOICES.FIRST });
      expect(state.awaitingFirstPlayerChoice).toBe(true);
      expect(state.startingPlayerId).toBe("");

      // Winner chooses "Go Second" -> opponent becomes startingPlayerId ("1st") in Turn 1 Draw Phase
      const validChoiceCmd = new ChooseFirstPlayerCommand(room, winnerClient);
      validChoiceCmd.execute({ action: "turn_order", choice: FIRST_PLAYER_CHOICES.SECOND });

      expect(state.awaitingFirstPlayerChoice).toBe(false);
      expect(state.startingPlayerId).toBe(rollLoserId);
      expect(state.activePlayer).toBe(rollLoserId);
      expect(state.currentPhase).toBe(PHASES.DRAW);
      expect(state.round).toBe(1);
      expect(state.matchStartedAt).toBeGreaterThan(0);
      expect(state.players.get(rollLoserId).turn).toBe(1);
    });

    test("Rarity Draw deals 4 secret face-down cards, enforces sequential distinct slot picks, and auto-picks remaining card for SP Bot", () => {
      const syntheticDb = [
        { id: "c1", Name: "Common Hero", Rarity: "Common", ImageFile: "img_c" },
        { id: "u1", Name: "Uncommon Hero", Rarity: "Uncommon", ImageFile: "img_u" },
        { id: "r1", Name: "Rare Hero", Rarity: "Rare", ImageFile: "img_r" },
        { id: "ur1", Name: "Ultra Hero", Rarity: "Ultra Rare", ImageFile: "img_ur" },
      ];

      // 1. Multiplayer sequential 4-card pick
      const { room, state, client1, client2 } = createInteractiveRoom(
        FIRST_PLAYER_METHODS.RARITY_DRAW,
      );
      FirstPlayerService.beginDetermination(room, {
        drawHandsFn: (r) => MatchService._drawAllStartingHands(r),
        rng: () => 0.1, // p1 picks first
        cards: syntheticDb,
      });

      const initialRoll = JSON.parse(state.firstPlayerRollJson);
      expect(initialRoll.stage).toBe("picking");
      expect(initialRoll.rarityDraw.totalSlots).toBe(4);
      expect(initialRoll.rarityDraw.activePickerId).toBe("p1");
      expect(initialRoll.rarityDraw.drawnByPlayer).toBeUndefined();
      expect(state.firstPlayerRollWinnerId).toBe("");

      // Non-active player ("p2") cannot pick out of turn
      new ChooseFirstPlayerCommand(room, client2).execute({ action: "pick", slotIndex: 1 });
      expect(JSON.parse(state.firstPlayerRollJson).rarityDraw.pickedSlotsByPlayer).toEqual({});

      // Active player ("p1") picks slot 2
      new ChooseFirstPlayerCommand(room, client1).execute({ action: "pick", slotIndex: 2 });
      const midRoll = JSON.parse(state.firstPlayerRollJson);
      expect(midRoll.stage).toBe("picking");
      expect(midRoll.rarityDraw.activePickerId).toBe("p2");
      expect(midRoll.rarityDraw.pickedSlotsByPlayer).toEqual({ p1: 2 });
      expect(midRoll.rarityDraw.drawnByPlayer).toBeUndefined();

      // Player 2 cannot pick already-taken slot 2
      new ChooseFirstPlayerCommand(room, client2).execute({ action: "pick", slotIndex: 2 });
      expect(JSON.parse(state.firstPlayerRollJson).stage).toBe("picking");

      // Player 2 picks remaining slot 0 -> resolves and reveals both cards
      new ChooseFirstPlayerCommand(room, client2).execute({ action: "pick", slotIndex: 0 });
      const resolvedRoll = JSON.parse(state.firstPlayerRollJson);
      expect(resolvedRoll.stage).toBe("resolved");
      expect(resolvedRoll.rarityDraw.pickedSlotsByPlayer).toEqual({ p1: 2, p2: 0 });
      const winCard = resolvedRoll.rarityDraw.drawnByPlayer[resolvedRoll.winnerId];
      const loseCard = resolvedRoll.rarityDraw.drawnByPlayer[resolvedRoll.loserId];
      expect(winCard.rarityRank).toBeGreaterThan(loseCard.rarityRank);

      // 2. Single-Player: human picks 1 card -> Bot immediately picks 1 of remaining 3 cards
      const sp = createInteractiveRoom(FIRST_PLAYER_METHODS.RARITY_DRAW, {
        isBotMatch: true,
        humanSessionId: "p1",
        botSessionId: "p2",
      });
      sp.state.isBotMatch = true;
      FirstPlayerService.beginDetermination(sp.room, {
        drawHandsFn: (r) => MatchService._drawAllStartingHands(r),
        rng: () => 0.9,
        cards: syntheticDb,
      });
      expect(JSON.parse(sp.state.firstPlayerRollJson).rarityDraw.activePickerId).toBe("p1");

      new ChooseFirstPlayerCommand(sp.room, sp.client1).execute({ action: "pick", slotIndex: 3 });
      const spResolved = JSON.parse(sp.state.firstPlayerRollJson);
      expect(spResolved.stage).toBe("resolved");
      expect(spResolved.rarityDraw.pickedSlotsByPlayer.p1).toBe(3);
      expect([0, 1, 2]).toContain(spResolved.rarityDraw.pickedSlotsByPlayer.p2);
    });

    test("Coin Flip enforces First-Come-First-Served in Multiplayer and human-first in Single Player", () => {
      // 1. Multiplayer First-Come-First-Served (client2 clicks "tails" first)
      const { room, state, client2 } = createInteractiveRoom(FIRST_PLAYER_METHODS.COIN);
      MatchService.initializeGame(room, { interactiveFirstPlayer: true });

      const pickingRoll = JSON.parse(state.firstPlayerRollJson);
      expect(pickingRoll.stage).toBe("picking");
      expect(pickingRoll.coin.assignedFaces).toEqual({});

      new ChooseFirstPlayerCommand(room, client2).execute({
        action: "pick",
        coinFace: "tails",
      });
      const resolvedRoll = JSON.parse(state.firstPlayerRollJson);
      expect(resolvedRoll.stage).toBe("resolved");
      expect(resolvedRoll.coin.assignedFaces).toEqual({
        p2: "tails",
        p1: "heads",
      });
      expect(["heads", "tails"]).toContain(resolvedRoll.coin.resultFace);
      const expectedWinner =
        resolvedRoll.coin.resultFace === "tails" ? "p2" : "p1";
      expect(resolvedRoll.winnerId).toBe(expectedWinner);

      // 2. Single-Player: Bot cannot steal coin pick; when Bot wins flip, human 'Continue' starts Turn 1
      const sp = createInteractiveRoom(FIRST_PLAYER_METHODS.COIN, {
        isBotMatch: true,
        humanSessionId: "p1",
        botSessionId: "p2",
      });
      sp.state.isBotMatch = true;
      FirstPlayerService.beginDetermination(sp.room, {
        drawHandsFn: (r) => MatchService._drawAllStartingHands(r),
      });

      // Bot trying to pick is ignored
      expect(
        FirstPlayerService.handleClientAction(
          sp.room,
          "p2",
          { action: "pick", coinFace: "heads" },
          { finalizeFn: (r, sid, div) => MatchService.finalizeStartingPlayer(r, sid, div) },
        ),
      ).toBe(false);

      // Human picks "heads", RNG=0.85 lands on "tails" -> Bot ("p2") wins
      FirstPlayerService.handleClientAction(
        sp.room,
        "p1",
        { action: "pick", coinFace: "heads" },
        {
          finalizeFn: (r, sid, div) => MatchService.finalizeStartingPlayer(r, sid, div),
          rng: () => 0.85,
        },
      );
      expect(sp.state.firstPlayerRollWinnerId).toBe("p2");
      expect(JSON.parse(sp.state.firstPlayerRollJson).botAutoChoice).toBe(
        FIRST_PLAYER_CHOICES.FIRST,
      );

      // Human clicks Continue -> resolves bot's choice ("first" => p2 starts Turn 1)
      new ChooseFirstPlayerCommand(sp.room, sp.client1).execute({
        action: "turn_order",
        choice: FIRST_PLAYER_CHOICES.FIRST,
      });
      expect(sp.state.awaitingFirstPlayerChoice).toBe(false);
      expect(sp.state.startingPlayerId).toBe("p2");
      expect(sp.state.activePlayer).toBe("p2");
      expect(sp.state.currentPhase).toBe(PHASES.DRAW);
    });

    test("Rock-Paper-Scissors keeps throws secret until both choose, rerolls on ties, and resolves decisive clash", () => {
      const { room, state, client1, client2 } = createInteractiveRoom(
        FIRST_PLAYER_METHODS.RPS,
      );
      MatchService.initializeGame(room, { interactiveFirstPlayer: true });

      expect(JSON.parse(state.firstPlayerRollJson).stage).toBe("picking");

      // Player 1 locks "rock" secretly -> throw is NOT leaked in RoomState JSON
      new ChooseFirstPlayerCommand(room, client1).execute({
        action: "pick",
        rpsThrow: "rock",
      });
      const afterP1Lock = JSON.parse(state.firstPlayerRollJson);
      expect(afterP1Lock.stage).toBe("picking");
      expect(afterP1Lock.rps).toBeUndefined();
      expect(afterP1Lock.rpsPicking.lockedPlayerIds).toEqual(["p1"]);

      // Player 2 also chooses "rock" -> TIE! Resets lockedPlayerIds and increments tieCount
      new ChooseFirstPlayerCommand(room, client2).execute({
        action: "pick",
        rpsThrow: "rock",
      });
      const afterTie = JSON.parse(state.firstPlayerRollJson);
      expect(afterTie.stage).toBe("picking");
      expect(afterTie.winnerId).toBe("");
      expect(afterTie.rpsPicking).toEqual({
        lockedPlayerIds: [],
        tieCount: 1,
        lastTieThrow: "rock",
      });

      // Next round: Player 1 chooses "scissors", Player 2 chooses "paper" -> Player 1 wins!
      new ChooseFirstPlayerCommand(room, client1).execute({
        action: "pick",
        rpsThrow: "scissors",
      });
      new ChooseFirstPlayerCommand(room, client2).execute({
        action: "pick",
        rpsThrow: "paper",
      });

      const resolved = JSON.parse(state.firstPlayerRollJson);
      expect(resolved.stage).toBe("resolved");
      expect(resolved.winnerId).toBe("p1");
      expect(resolved.loserId).toBe("p2");
      expect(resolved.rps).toEqual({ p1: "scissors", p2: "paper" });
      expect(resolved.rpsPicking.tieCount).toBe(1);
    });

    test("Automatic skips interactive overlay and starts Turn 1 immediately with random starting player", () => {
      const { room, state, player1, player2 } = createInteractiveRoom(
        FIRST_PLAYER_METHODS.AUTO,
      );

      MatchService.initializeGame(room, { interactiveFirstPlayer: true });

      expect(player1.hand.length).toBe(8);
      expect(player2.hand.length).toBe(8);
      expect(state.awaitingFirstPlayerChoice).toBe(false);
      expect(state.firstPlayerRollWinnerId).toBe("");
      expect(state.firstPlayerRollJson).toBe("");
      expect(["p1", "p2"]).toContain(state.startingPlayerId);
      expect(state.activePlayer).toBe(state.startingPlayerId);
      expect(state.currentPhase).toBe(PHASES.DRAW);
      expect(state.round).toBe(1);
      expect(state.matchStartedAt).toBeGreaterThan(0);
      expect(state.players.get(state.startingPlayerId).turn).toBe(1);

      // Direct FirstPlayerService.beginDetermination call with "auto" behaves identically
      const direct = createInteractiveRoom(FIRST_PLAYER_METHODS.AUTO);
      FirstPlayerService.beginDetermination(direct.room, {
        drawHandsFn: (r) => MatchService._drawAllStartingHands(r),
        finalizeFn: (r, sid, div) => MatchService.finalizeStartingPlayer(r, sid, div),
        rng: () => 0.9,
      });
      expect(direct.state.awaitingFirstPlayerChoice).toBe(false);
      expect(direct.state.startingPlayerId).toBe("p2");
      expect(direct.state.currentPhase).toBe(PHASES.DRAW);
      expect(direct.state.firstPlayerRollJson).toBe("");
    });

    test("snapshots gameOverSummaryJson with final scores, turns, duration, and starting player on endGame", () => {
      const { room, state, player1, player2 } = createInteractiveRoom();
      MatchService.finalizeStartingPlayer(room, "p1", []);
      state.matchStartedAt = Date.now() - 125000;
      player1.redeemedSouls = 5;
      player2.redeemedSouls = 3;
      player1.turn = 4;
      player2.turn = 3;

      MatchService.endGame(room, "p1", "p2", "souls");

      expect(state.winnerId).toBe("p1");
      expect(state.matchDurationMs).toBeGreaterThanOrEqual(124000);
      const summary = JSON.parse(state.gameOverSummaryJson);
      expect(summary.startingPlayerId).toBe("p1");
      expect(summary.startingPlayerName).toBe("Alice");
      expect(summary.totalTurns).toBe(7);
      expect(summary.players.p1.souls).toBe(5);
      expect(summary.players.p2.souls).toBe(3);
    });
  });

  describe("Multiplayer Standard & Arena First-Player Determination", () => {
    test("runs FirstPlayerService in Multiplayer Arena mode using host method and blocks moves until resolved", () => {
      const { room, state, client1, client2, player1, player2 } = createInteractiveRoom(
        FIRST_PLAYER_METHODS.COIN,
        { isBotMatch: false },
      );
      state.isArenaMode = true;
      room.readyClients = new Set();

      // Simulate both players becoming ready in Multiplayer Arena
      MatchService.handlePlayerReady(room, client1);
      expect(room.clock.setTimeout).not.toHaveBeenCalled();

      MatchService.handlePlayerReady(room, client2);
      expect(room.clock.setTimeout).toHaveBeenCalledTimes(1);
      const startCb = room.clock.setTimeout.mock.calls[0][0];
      startCb();

      // Both players receive hands and synchronized picking overlay state before Turn 1
      expect(player1.hand.length).toBe(8);
      expect(player2.hand.length).toBe(8);
      expect(state.awaitingFirstPlayerChoice).toBe(true);
      expect(state.currentPhase).toBe("");
      const roll = JSON.parse(state.firstPlayerRollJson);
      expect(roll.method).toBe(FIRST_PLAYER_METHODS.COIN);
      expect(roll.stage).toBe("picking");

      // Premature move in Arena mode is blocked while awaitingFirstPlayerChoice is true
      const premature = player1.hand[0];
      new MoveCardCommand(room, client1).execute({
        from: ZONES.HAND,
        to: ZONES.TERRITORY,
        cardId: premature.id,
      });
      expect(player1.territory.length).toBe(0);
      expect(client1.send).toHaveBeenCalledWith(
        "cardMoveFailed",
        expect.objectContaining({ cardId: premature.id }),
      );

      // Host picks Heads -> resolves -> winner chooses Go First -> Arena Turn 1 starts
      new ChooseFirstPlayerCommand(room, client1).execute({
        action: "pick",
        coinFace: "heads",
      });
      const resolved = JSON.parse(state.firstPlayerRollJson);
      expect(resolved.stage).toBe("resolved");
      const winnerClient = resolved.winnerId === "p1" ? client1 : client2;
      new ChooseFirstPlayerCommand(room, winnerClient).execute({
        action: "turn_order",
        choice: FIRST_PLAYER_CHOICES.FIRST,
      });

      expect(state.awaitingFirstPlayerChoice).toBe(false);
      expect(state.startingPlayerId).toBe(resolved.winnerId);
      expect(state.activePlayer).toBe(resolved.winnerId);
      expect(state.currentPhase).toBe(PHASES.DRAW);
      expect(state.drawStep).toBe("completed");
    });

    test("skips FirstPlayerService when scenarioId is present", () => {
      const { room, state, client1, client2 } = createInteractiveRoom(
        FIRST_PLAYER_METHODS.DICE,
        { scenarioId: "tutorial_battle_1" },
      );
      room.readyClients = new Set();

      MatchService.handlePlayerReady(room, client1);
      MatchService.handlePlayerReady(room, client2);
      const startCb = room.clock.setTimeout.mock.calls[0][0];
      startCb();

      expect(state.awaitingFirstPlayerChoice).toBe(false);
      expect(state.firstPlayerRollJson).toBe("");
      expect(state.currentPhase).toBe(PHASES.DRAW);
      expect(["p1", "p2"]).toContain(state.startingPlayerId);
    });
  });
});

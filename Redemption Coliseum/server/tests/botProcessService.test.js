const EventEmitter = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  BOT_DIFFICULTIES,
  BOT_DECK_IDS,
  DEFAULT_BOT_DECK_ID,
  BOT_DECK_FILES,
  BOT_SERVER_CONFIG,
} = require("../../shared/botConstants");
const { BotProcessService, botProcessService } = require("../src/services/BotProcessService");
const { BotDeckAuditService } = require("../src/services/BotDeckAuditService");
const { GameRoom } = require("../src/rooms/GameRoom");
const RoomLifecycleService = require("../src/services/RoomLifecycleService");

function createMockChild(autoExitOnKill = true) {
  const child = new EventEmitter();
  child.pid = Math.floor(Math.random() * 90000) + 1000;
  child.exitCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killCalls = [];
  child.kill = jest.fn((signal) => {
    child.killCalls.push(signal ?? "default");
    if (autoExitOnKill) {
      child.exitCode = 0;
      child.emit("exit", 0, signal || null);
    }
    return true;
  });
  return child;
}

describe("BotProcessService", () => {
  const silentLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };

  test("validates difficulty and deckId strictly against shared whitelists and blocks path traversal", () => {
    const service = new BotProcessService({ logger: silentLogger, maxConcurrentBots: 2 });

    const def = service.validateAndPrepare({});
    expect(def.difficulty).toBe(BOT_DIFFICULTIES.NORMAL);
    expect(def.deckId).toBe(DEFAULT_BOT_DECK_ID);
    expect(def.deckPath.endsWith(BOT_DECK_FILES[DEFAULT_BOT_DECK_ID])).toBe(true);

    const hardTactical = service.validateAndPrepare({
      botDifficulty: "HARD",
      botDeckId: BOT_DECK_IDS.TACTICAL,
    });
    expect(hardTactical.difficulty).toBe(BOT_DIFFICULTIES.HARD);
    expect(hardTactical.deckId).toBe(BOT_DECK_IDS.TACTICAL);
    expect(hardTactical.deckPath.endsWith("bot_tactical.json")).toBe(true);

    expect(() =>
      service.validateAndPrepare({ botDifficulty: "impossible" }),
    ).toThrow(/Invalid bot difficulty/i);

    expect(() =>
      service.validateAndPrepare({ botDeckId: "../../server/src/index.js" }),
    ).toThrow(/Invalid bot deck ID/i);

    expect(() =>
      service.validateAndPrepare({ botDeckId: "C:\\Windows\\System32\\cmd.exe" }),
    ).toThrow(/Invalid bot deck ID/i);
  });

  test("enforces MAX_CONCURRENT_BOTS limit, spawns against local loopback, and cleans up Windows-compatibly", async () => {
    const spawned = [];
    const spawnFn = jest.fn((cmd, args, opts) => {
      const child = createMockChild(true);
      spawned.push({ cmd, args, opts, child });
      return child;
    });

    const service = new BotProcessService({
      spawnFn,
      maxConcurrentBots: 1,
      shutdownTimeoutMs: 50,
      logger: silentLogger,
    });

    const prepared = service.validateAndPrepare({
      botDifficulty: BOT_DIFFICULTIES.HARD,
      botDeckId: BOT_DECK_IDS.STARTER,
    });
    service.spawnBotForRoom({
      roomId: "room_1",
      prepared,
      botToken: "secret_tok_1",
      port: 2567,
    });

    expect(service.getActiveCount()).toBe(1);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    const { args, opts } = spawned[0];
    expect(args).toContain("--url");
    expect(args).toContain(`ws://${BOT_SERVER_CONFIG.LOCAL_HOST}:2567`);
    expect(args).toContain("--mode");
    expect(args).toContain("join");
    expect(args).toContain("--room-id");
    expect(args).toContain("room_1");
    expect(args).toContain("--difficulty");
    expect(args).toContain("hard");
    expect(args).toContain("--exit-on-game-over");
    expect(opts.env[BOT_SERVER_CONFIG.AUTH_TOKEN_ENV_VAR]).toBe("secret_tok_1");

    // Second concurrent bot must be rejected
    expect(() => service.validateAndPrepare({})).toThrow(/Maximum concurrent bot matches/i);

    // Stop cleanly
    await service.stopBotForRoom("room_1");
    expect(spawned[0].child.kill).toHaveBeenCalledWith();
    expect(service.getActiveCount()).toBe(0);
  });

  test("falls back cleanly on shutdownAll when a child ignores initial kill without leaking processes", async () => {
    const stubbornChild = createMockChild(false);
    const spawnFn = jest.fn(() => stubbornChild);

    const service = new BotProcessService({
      spawnFn,
      maxConcurrentBots: 2,
      shutdownTimeoutMs: 30,
      logger: silentLogger,
    });

    const prepared = service.validateAndPrepare({ botDifficulty: BOT_DIFFICULTIES.EASY });
    service.spawnBotForRoom({ roomId: "room_stuck", prepared, port: 2567 });
    expect(service.getActiveCount()).toBe(1);

    await service.shutdownAll();
    expect(stubbornChild.killCalls).toEqual(["default", "SIGKILL"]);
    expect(service.getActiveCount()).toBe(0);
  });

  test("writes server-managed temp file for validated custom bot deck and deletes it on cleanup", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-bot-test-"));
    const spawnFn = jest.fn(() => createMockChild(true));
    const auditCustomDeckFn = jest.fn(() => ({
      valid: true,
      deckName: "My Valid Bot Deck",
      sanitizedDeck: { main: ["1", "2"], reserve: [] },
    }));

    const service = new BotProcessService({
      spawnFn,
      tempDeckDir: tempDir,
      auditCustomDeckFn,
      logger: silentLogger,
    });

    const prepared = service.validateAndPrepare({
      botDifficulty: BOT_DIFFICULTIES.NORMAL,
      botCustomDeck: { main: ["1", "2"], reserve: [], name: "My Valid Bot Deck" },
    });
    const entry = service.spawnBotForRoom({ roomId: "room_custom", prepared, port: 2567 });
    expect(entry.tempDeckPath).toBeTruthy();
    expect(fs.existsSync(entry.tempDeckPath)).toBe(true);

    await service.stopBotForRoom("room_custom");
    expect(fs.existsSync(entry.tempDeckPath)).toBe(false);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
});

describe("BotDeckAuditService", () => {
  test("accepts the curated bot_starter.json deck and rejects incompatible decks with concise missing effects", () => {
    const starterPath = path.resolve(__dirname, "../../bot/decks/bot_starter.json");
    const starterJson = JSON.parse(fs.readFileSync(starterPath, "utf8"));
    const ok = BotDeckAuditService.auditCustomBotDeck({
      name: "Starter",
      main: starterJson.deck.main,
      reserve: starterJson.deck.reserve,
    });
    expect(ok.valid).toBe(true);
    expect(ok.type1Violations).toEqual([]);
    expect(ok.missingActions).toEqual([]);

    // Inject a mock context where one action is unsupported to verify concise error reporting
    const fakeContext = {
      cardsLogic: {
        [starterJson.deck.main[10]]: {
          sides: {
            top: {
              abilities: [
                {
                  ability_id: "ab_fake",
                  effects: [{ action: "future_unimplemented_effect" }],
                },
              ],
            },
          },
        },
      },
      isActionSupported: (act) => act !== "future_unimplemented_effect",
      isPassiveModifierAbility: () => false,
      implementedConditions: new Set(),
      checkConditions: true,
    };

    const bad = BotDeckAuditService.auditCustomBotDeck(
      { name: "Broken Deck", main: starterJson.deck.main, reserve: [] },
      fakeContext,
    );
    expect(bad.valid).toBe(false);
    expect(bad.missingActions).toContain("future_unimplemented_effect");
  });
});

describe("GameRoom isBotMatch lifecycle", () => {
  let validateSpy;
  let spawnSpy;
  let stopSpy;

  beforeEach(() => {
    validateSpy = jest.spyOn(botProcessService, "validateAndPrepare").mockReturnValue({
      difficulty: BOT_DIFFICULTIES.HARD,
      deckId: BOT_DECK_IDS.STARTER,
      deckPath: "mock/bot_starter.json",
      sanitizedCustomDeck: null,
      botName: "Bot (Hard)",
    });
    spawnSpy = jest.spyOn(botProcessService, "spawnBotForRoom").mockReturnValue({});
    stopSpy = jest.spyOn(botProcessService, "stopBotForRoom").mockResolvedValue();
  });

  afterEach(() => {
    validateSpy.mockRestore();
    spawnSpy.mockRestore();
    stopSpy.mockRestore();
  });

  test("forces Standard mode, marks room private, spawns bot with roomId, and stops bot on dispose and human leave", async () => {
    const room = new GameRoom();
    room.roomId = "bot_room_42";
    room.setPrivate = jest.fn();
    room.setMetadata = jest.fn();
    room.onMessage = jest.fn();
    room.disconnect = jest.fn();
    room.lock = jest.fn();
    room.unlock = jest.fn();
    room.broadcast = jest.fn();

    // Even if client passes isArenaMode: true, bot match MUST enforce Standard mode (isArenaMode: false)
    room.onCreate({
      isBotMatch: true,
      isArenaMode: true,
      botDifficulty: BOT_DIFFICULTIES.HARD,
      roomName: "Solo Match",
    });

    expect(room.setPrivate).toHaveBeenCalledWith(true);
    expect(room.state.isArenaMode).toBe(false);
    expect(room.state.isBotMatch).toBe(true);
    expect(room.state.botDifficulty).toBe(BOT_DIFFICULTIES.HARD);
    expect(room.setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        isArenaMode: false,
        isBotMatch: true,
        botDifficulty: BOT_DIFFICULTIES.HARD,
      }),
    );
    expect(spawnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: "bot_room_42",
        botToken: expect.any(String),
      }),
    );

    // Simulate human joining and then leaving consented -> bot stops and room disconnects
    const humanClient = { sessionId: "human_1", send: jest.fn(), leave: jest.fn() };
    room.clients = [humanClient];
    room.onJoin(humanClient, { playerName: "Alice", deck: { main: [], reserve: [] } });
    expect(room.humanSessionId).toBe("human_1");

    await RoomLifecycleService.handleLeave(room, humanClient, true);
    expect(stopSpy).toHaveBeenCalledWith("bot_room_42");
    expect(room.disconnect).toHaveBeenCalled();

    stopSpy.mockClear();
    room.onDispose();
    expect(stopSpy).toHaveBeenCalledWith("bot_room_42");
  });
});

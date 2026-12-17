import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
  BOT_MESSAGES,
  DEFAULT_CONFIG,
  ROOM_MODES,
  ROOM_NAMES,
  SPECIAL_INITIATIVE_KEY,
  parseCliConfig,
} from "../src/config.js";
import { loadDeckFromFile, normalizeDeckData } from "../src/deck/DeckLoader.js";
import { selectOpenStandardRoom } from "../src/transport/ColyseusTransport.js";
import { NETWORK_CONFIG } from "../../shared/networkConfig.js";
import {
  ROOM_NAMES as SHARED_ROOM_NAMES,
  CLIENT_MESSAGES as SHARED_CLIENT_MESSAGES,
  SERVER_MESSAGES as SHARED_SERVER_MESSAGES,
  SPECIAL_INITIATIVE_KEY as SHARED_SI_KEY,
} from "../../shared/protocolConstants.js";

test("loadDeckFromFile loads default bot_starter.json deck cleanly", () => {
  const loaded = loadDeckFromFile(DEFAULT_CONFIG.deckPath);
  assert.equal(loaded.deckName, "Bot Starter");
  assert.equal(loaded.deck.main.length, 50);
  assert.equal(loaded.deck.reserve.length, 0);
  assert.ok(loaded.deck.main.every((id) => typeof id === "string" && id.length > 0));
});

test("parseCliConfig allows overriding default deck path via --deck", () => {
  const customPath = "client/src/data/prebuilt-decks/Starter_K.json";
  const cfg = parseCliConfig(["--deck", customPath], {});
  assert.equal(cfg.deckPath, path.resolve(customPath));
});

test("normalizeDeckData supports flat deck format and rejects empty decks", () => {
  const flat = normalizeDeckData({
    name: "Custom Flat",
    main: [101, "202"],
    reserve: ["303"],
  });
  assert.equal(flat.deckName, "Custom Flat");
  assert.deepEqual(flat.deck, { main: ["101", "202"], reserve: ["303"] });

  assert.throws(() => normalizeDeckData({ main: [] }), /must not be empty/i);
  assert.throws(() => normalizeDeckData({}), /missing 'main'/i);
});

test("parseCliConfig parses CLI overrides and validates mode/delays", () => {
  const cfg = parseCliConfig(
    [
      "--url",
      "ws://127.0.0.1:2567",
      "--mode=create",
      "--name",
      "TestBot",
      "--delay",
      "150",
      "--log-level",
      "debug",
    ],
    {},
  );
  assert.equal(cfg.serverUrl, "ws://127.0.0.1:2567");
  assert.equal(cfg.roomMode, ROOM_MODES.CREATE);
  assert.equal(cfg.playerName, "TestBot");
  assert.equal(cfg.reactionDelayMs, 150);
  assert.equal(cfg.logLevel, "debug");

  assert.throws(() => parseCliConfig(["--mode", "invalid"], {}), /Invalid room mode/i);
  assert.throws(() => parseCliConfig(["--delay", "-5"], {}), /non-negative integer/i);
});

test("parseCliConfig parses --exit-on-game-over and BOT_EXIT_ON_GAME_OVER", () => {
  assert.equal(parseCliConfig([], {}).exitOnGameOver, false);
  assert.equal(parseCliConfig(["--exit-on-game-over"], {}).exitOnGameOver, true);
  assert.equal(parseCliConfig(["--exit-on-game-over=false"], {}).exitOnGameOver, false);
  assert.equal(parseCliConfig(["--exit-on-game-over", "--no-exit-on-game-over"], {}).exitOnGameOver, false);
  assert.equal(parseCliConfig([], { BOT_EXIT_ON_GAME_OVER: "1" }).exitOnGameOver, true);
  assert.equal(parseCliConfig([], { BOT_EXIT_ON_GAME_OVER: "true" }).exitOnGameOver, true);
  assert.equal(parseCliConfig(["--no-exit-on-game-over"], { BOT_EXIT_ON_GAME_OVER: "1" }).exitOnGameOver, false);
  assert.throws(
    () => parseCliConfig([], { BOT_EXIT_ON_GAME_OVER: "maybe" }),
    /Invalid boolean value/i,
  );
});

test("selectOpenStandardRoom ignores Arena rooms and full rooms", () => {
  const chosen = selectOpenStandardRoom([
    { roomId: "arena_1", clients: 1, maxClients: 2, metadata: { isArenaMode: true } },
    { roomId: "full_1", clients: 2, maxClients: 2, metadata: { isArenaMode: false } },
    { roomId: "std_1", clients: 1, maxClients: 2, metadata: { isArenaMode: false } },
  ]);
  assert.equal(chosen?.roomId, "std_1");
});

test("bot config reuses canonical protocol constants and server port from shared", () => {
  assert.equal(ROOM_NAMES, SHARED_ROOM_NAMES);
  assert.equal(SPECIAL_INITIATIVE_KEY, SHARED_SI_KEY);
  assert.equal(BOT_MESSAGES.NEXT_PHASE, SHARED_CLIENT_MESSAGES.NEXT_PHASE);
  assert.equal(
    BOT_MESSAGES.PHASE_TRANSITION_PROMPT,
    SHARED_SERVER_MESSAGES.PHASE_TRANSITION_PROMPT,
  );
  assert.equal(
    DEFAULT_CONFIG.serverUrl,
    `ws://localhost:${NETWORK_CONFIG.DEFAULT_SERVER_PORT}`,
  );
});

import test from "node:test";
import assert from "node:assert/strict";
import { BotRunner } from "../src/BotRunner.js";
import { DEFAULT_CONFIG } from "../src/config.js";

function createFakeTransport() {
  let handlers = null;
  let disconnectCalls = 0;
  let playerReadyCalls = 0;

  return {
    get disconnectCalls() {
      return disconnectCalls;
    },
    get playerReadyCalls() {
      return playerReadyCalls;
    },
    async connect(params) {
      handlers = params;
      return { roomId: "room_1", sessionId: "bot_1" };
    },
    sendPlayerReady() {
      playerReadyCalls += 1;
    },
    send() {},
    async disconnect() {
      disconnectCalls += 1;
    },
    emitStateChange(state) {
      handlers?.onStateChange?.(state);
    },
  };
}

test("BotRunner logs Match finished! exactly once across repeated winnerId state updates", async () => {
  const transport = createFakeTransport();
  const infoLogs = [];
  const gameOverEvents = [];
  const runner = new BotRunner(
    { ...DEFAULT_CONFIG, exitOnGameOver: false },
    {
      transport,
      astMetadataLookup: { getCardMeta: () => null, getAbilityMeta: () => null, getAbilitiesForCard: () => [], getStaticStatModifiers: () => [], getCardBattleProfile: () => ({ effects: [], actions: new Set(), staticStatMods: [] }), resolvePromptContext: () => ({}) },
      logger: {
        debug() {},
        info: (...args) => infoLogs.push(args.join(" ")),
        warn() {},
        error() {},
      },
      onGameOver: (info) => gameOverEvents.push(info),
    },
  );

  await runner.start();
  assert.equal(transport.playerReadyCalls, 1);

  transport.emitStateChange({ winnerId: "bot_1", gameOverReason: "souls" });
  transport.emitStateChange({ winnerId: "bot_1", gameOverReason: "souls" });
  transport.emitStateChange({ winnerId: "bot_1", gameOverReason: "souls" });

  const matchFinishedLogs = infoLogs.filter((line) => line.includes("Match finished!"));
  assert.equal(matchFinishedLogs.length, 1);
  assert.equal(gameOverEvents.length, 1);
  assert.deepEqual(gameOverEvents[0], { winnerId: "bot_1", reason: "souls" });
  assert.equal(transport.disconnectCalls, 0);
});

test("BotRunner disconnects cleanly once when exitOnGameOver is enabled", async () => {
  const transport = createFakeTransport();
  const gameOverEvents = [];
  const runner = new BotRunner(
    { ...DEFAULT_CONFIG, exitOnGameOver: true },
    {
      transport,
      astMetadataLookup: { getCardMeta: () => null, getAbilityMeta: () => null, getAbilitiesForCard: () => [], getStaticStatModifiers: () => [], getCardBattleProfile: () => ({ effects: [], actions: new Set(), staticStatMods: [] }), resolvePromptContext: () => ({}) },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      onGameOver: (info) => gameOverEvents.push(info),
    },
  );

  await runner.start();
  transport.emitStateChange({ winnerId: "opp_1", gameOverReason: "concede" });
  transport.emitStateChange({ winnerId: "opp_1", gameOverReason: "concede" });

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(transport.disconnectCalls, 1);
  assert.equal(gameOverEvents.length, 1);
  assert.deepEqual(gameOverEvents[0], { winnerId: "opp_1", reason: "concede" });
});

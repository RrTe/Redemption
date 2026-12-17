import test from "node:test";
import assert from "node:assert/strict";
import {
  formatServerRoomText,
  parseServerLog,
  stripAnsiCodes,
} from "../scripts/serverLogParser.js";
import { buildJsonReport, parseAnalyzerCliArgs } from "../scripts/analyzeBotLogs.js";

test("parseServerLog strips ANSI codes and extracts Human-vs-Human / Bot room stats, AST interrupt/negate metrics, and anomalies", () => {
  const sampleServerLog = [
    "\x1B[32m2026-12-07T06:29:38.934Z [info] [GameRoom] Room created! roomId: R_HUMAN, Mode: Standard (isArenaMode=false, isBotMatch=false)\x1B[39m",
    "2026-12-07T06:29:38.935Z [info] [GameRoom] Set lobby metadata for room R_HUMAN: name='Alice\\'s Game', isArenaMode=false, isBotMatch=false",
    "[Upstash Redis] Redis client was initialized without url or token. Failed to execute command.",
    "2026-12-07T06:29:39.076Z [info] [PlayerFactory] Created state for Alice (p1)",
    "2026-12-07T06:29:41.711Z [info] [PlayerFactory] Created state for Bob (p2)",
    "2026-12-07T06:29:42.525Z [info] Player p1 advanced to prep phase.",
    "2026-12-07T06:29:43.134Z [info] Player p1 advanced to battle phase.",
    "2026-12-07T06:29:43.259Z [info] [NextPhaseCommand] Phase handshake initiated by p1 (battle -> discard). Prompt sent to p2.",
    "2026-12-07T06:29:43.321Z [info] [RespondPhaseTransitionCommand] Handshake declined / held by p2 (battle -> discard).",
    "2026-12-07T06:29:43.400Z [info] [BattleTriggerService] Enqueueing 2 AST ability/abilities for 'Brought to Egypt' (ab1, ab2) for 'PLAY_GOOD_ENHANCEMENT'.",
    "2026-12-07T06:29:43.500Z [debug] [InterruptFrameService] Opened frame_2 with 14 suspended record(s), 3 pending item(s).",
    "2026-12-07T06:29:43.510Z [debug] [InterruptHandler] Interrupted 14 record(s), blocked 2, frame=frame_2.",
    "2026-12-07T06:29:43.520Z [debug] [NegateSuppressionService] Registered sup_1 (duration=this_turn, source=c1, condMet=true).",
    "2026-12-07T06:29:43.530Z [debug] [NegateHandler] Negated 1 record(s), blocked 0.",
    "2026-12-07T06:29:43.600Z [info] [SpecialInitiativeService] Special Initiative triggered: Opponent 'Alice' targeted for reserve on Levi of 'Bob'.",
    "2026-12-07T06:30:10.000Z [info] [Lifecycle] Player left: p1. Consented: true",
    "2026-12-07T06:30:10.100Z [info] Turn ended. New active player is p2. Turn: 3, Round: 2",
  ].join("\n");

  assert.equal(stripAnsiCodes("\x1B[32mhello\x1B[39m"), "hello");
  const parsed = parseServerLog(sampleServerLog, "server.log");

  assert.equal(parsed.roomCount, 1);
  assert.equal(parsed.benignRedisWarnings, 1);
  const room = parsed.rooms[0];
  assert.equal(room.roomId, "R_HUMAN");
  assert.equal(room.mode, "Standard");
  assert.equal(room.isBotMatch, false);
  assert.deepEqual(room.players, { p1: "Alice", p2: "Bob" });
  assert.equal(room.maxTurn, 3);
  assert.equal(room.maxRound, 2);
  assert.equal(room.phases.battle, 1);
  assert.equal(room.handshakes.initiated, 1);
  assert.equal(room.handshakes.declined, 1);
  assert.equal(room.ast.battleTriggers, 1);
  assert.equal(room.ast.interruptFrames.length, 1);
  assert.equal(room.ast.interruptFrames[0].suspendedRecords, 14);
  assert.equal(room.ast.totalInterruptedRecords, 14);
  assert.equal(room.ast.totalNegatedRecords, 1);
  assert.equal(room.ast.suppressionsRegistered, 1);
  assert.equal(room.ast.specialInitiativeTriggers.length, 1);
  assert.equal(room.diagnostics.idleGaps.length, 1);
  assert.equal(room.hasAnomaly, true);
  assert.ok(room.anomalies.some((a) => a.startsWith("CROSS_BATTLE_INTERRUPT_LEAK")));
  assert.ok(room.anomalies.some((a) => a.startsWith("LARGE_IDLE_GAP")));
  assert.ok(room.tailLines.length > 0);

  const text = formatServerRoomText(room);
  assert.match(text, /Server Engine Diagnostics \[R_HUMAN\]/);
  assert.match(text, /Alice \(p1\) vs\. Bob \(p2\)/);
  assert.match(text, /CROSS_BATTLE_INTERRUPT_LEAK/);
  assert.match(text, /\[GAP 26\.4s\]/);

  const json = buildJsonReport([], { mode: "compact", serverReport: parsed });
  assert.equal(json.schemaVersion, "4.0.0");
  assert.equal(json.serverReport.roomCount, 1);

  const cli = parseAnalyzerCliArgs(["--server-log", "server/logs/server.log", "--json"]);
  assert.ok(cli.serverLogPath.endsWith("server.log"));
  assert.equal(cli.asJson, true);
});

test("parseServerLog detects BotA/BotB and BotSeries rooms as isBotMatch=true", () => {
  const botLog = [
    "2026-12-16T18:51:00.000Z [info] [GameRoom] Room created! roomId: R_BOT1, Mode: Standard (isArenaMode=false, isBotMatch=false)",
    "2026-12-16T18:51:00.001Z [info] [GameRoom] Set lobby metadata for room R_BOT1: name='BotSeries #1', isArenaMode=false, isBotMatch=false",
    "2026-12-16T18:51:00.010Z [info] [PlayerFactory] Created state for BotA (hard) (pA)",
    "2026-12-16T18:51:00.020Z [info] [PlayerFactory] Created state for BotB (hard) (pB)",
    "2026-12-16T18:52:00.000Z [info] [GameRoom] Room created! roomId: R_HVB, Mode: Standard",
    "2026-12-16T18:52:00.010Z [info] [PlayerFactory] Created state for Alice (pH)",
    "2026-12-16T18:52:00.020Z [info] [PlayerFactory] Created state for Bot (Normal) (pBot)",
  ].join("\n");

  const parsed = parseServerLog(botLog, "server.log");
  assert.equal(parsed.roomCount, 2);
  assert.equal(parsed.rooms[0].roomId, "R_BOT1");
  assert.equal(parsed.rooms[0].isBotMatch, true);
  assert.equal(parsed.rooms[1].roomId, "R_HVB");
  assert.equal(parsed.rooms[1].isBotMatch, true);
});

import test from "node:test";
import assert from "node:assert/strict";
import { parseSingleBotLog } from "../scripts/logParser.js";
import {
  ANALYZER_SCHEMA_VERSION,
  aggregateMatchReports,
  aggregateSeriesSummary,
  buildJsonReport,
  formatMatchReportText,
  formatSeriesSummaryText,
  parseAnalyzerCliArgs,
} from "../scripts/analyzeBotLogs.js";

test("parseSingleBotLog separates blocks from phaseTransitionHolds, AST toasts from move rejections, and captures Slice-4 difficulty/control metrics", () => {
  const sampleLog = [
    "[2026-12-07T06:00:00.000Z] [INFO] [BotRunner] Loaded deck 'Bot Starter' (50 main, 0 reserve) from deck.json",
    "[2026-12-07T06:00:00.100Z] [INFO] [BotRunner] Connected as 'Bot Alpha' (difficulty=hard, sessionId=p1, roomId=R1). Sending playerReady...",
    "[2026-12-07T06:00:01.000Z] [INFO] [Bot] Holding battle phase transition to block (Block with Evil Character 'Ishbibenob (I)' from territory)",
    "[2026-12-07T06:00:01.050Z] [INFO] [Bot] Block with Evil Character 'Ishbibenob (I)' from territory (moveCard)",
    "[2026-12-07T06:00:01.060Z] [DEBUG] [GameToast] {",
    "  message: 'Ishbibenob (I): No valid targets.',",
    "  type: 'warning'",
    "}",
    "[2026-12-07T06:00:01.070Z] [DEBUG] [GameToast] { message: 'You hold priority to react.', type: 'info' }",
    "[2026-12-07T06:00:02.000Z] [INFO] [Bot] Play Enhancement 'Striking Herod' in Battle Initiative [delta=+3, score=350, effect=interrupt+discard] (moveCard)",
    "[2026-12-07T06:00:02.100Z] [INFO] [Bot] Counter Special Initiative with 'Taunting the Lord' [score=130, reason=negate] (moveCard)",
    "[2026-12-07T06:00:02.200Z] [INFO] [Bot] Optional choice 'Roman Whip': ACCEPT [action=choose, chosen=roman_whip_opponent_discard]",
    "[2026-12-07T06:00:02.300Z] [INFO] [Bot] Optional optional 'Risky Card': DECLINE [action=interrupt]",
    "[2026-12-07T06:00:02.400Z] [INFO] [Bot] Target selection 'battle_resolution_rescue': targets=[Lost Soul] [action=rescue]",
    "[2026-12-07T06:00:02.500Z] [INFO] [Bot] Target selection 'ab_cancel': CANCELLED [action=discard]",
    "[2026-12-07T06:00:03.000Z] [WARN] [Bot] Move rejected (hand:territory:c99): Territory full!. Blocking for current phase.",
    "[2026-12-07T06:00:04.000Z] [INFO] [BotRunner] Match finished! winnerId='p1', reason='souls'",
  ].join("\n");

  const rep = parseSingleBotLog(sampleLog, "bot_alpha.log");
  assert.equal(rep.meta.difficulty, "hard");
  assert.equal(rep.meta.sessionId, "p1");
  assert.equal(rep.meta.roomId, "R1");
  assert.equal(rep.meta.deckMainCount, 50);
  assert.equal(rep.meta.deckReserveCount, 0);
  assert.equal(rep.actions.blocks, 1, "Must NOT double-count phaseTransitionHold as a block");
  assert.equal(rep.actions.phaseTransitionHolds, 1);
  assert.equal(rep.slice3.enhancements.regular.length, 1);
  assert.equal(rep.slice3.enhancements.regular[0].delta, "+3");
  assert.equal(rep.slice3.enhancements.specialInitiative.length, 1);
  assert.equal(rep.slice3.enhancements.specialInitiative[0].reason, "negate");
  assert.equal(rep.slice4.controlPlays.regularInterrupt, 1);
  assert.equal(rep.slice4.controlPlays.siNegate, 1);
  assert.equal(rep.slice4.optionalByAction.interrupt.declined, 1);
  assert.equal(rep.slice3.optionalAbilities.accepted, 1);
  assert.equal(rep.slice3.optionalAbilities.declined, 1);
  assert.equal(rep.slice3.optionalAbilities.choicesSelected, 1);
  assert.equal(rep.slice3.targetSelections.total, 2);
  assert.equal(rep.slice3.targetSelections.cancelled, 1);
  assert.equal(rep.slice3.targetSelections.battleRescueCount, 1);
  assert.equal(rep.diagnostics.noValidTargetToasts.length, 1);
  assert.equal(rep.diagnostics.infoToastsCount, 1);
  assert.equal(rep.diagnostics.moveRejections.length, 1);
  assert.equal(rep.diagnostics.moveRejections[0].isLegacyNoValidTargets, false);
});

test("aggregateMatchReports separates all 4 battle outcomes cleanly and switches between compact and verbose output", () => {
  const logA = [
    "[2026-12-07T06:00:00.000Z] [INFO] [BotRunner] Loaded deck 'Bot Starter' (50 main, 0 reserve) from deck.json",
    "[2026-12-07T06:00:00.100Z] [INFO] [BotRunner] Connected as 'Bot Alpha' (difficulty=normal, sessionId=p1, roomId=R2). Sending playerReady...",
    "[2026-12-07T06:00:01.000Z] [DEBUG] [GameLog] { type: 'gameLog', text: 'Game started! Bot Alpha is the starting player.' }",
    "[2026-12-07T06:00:02.000Z] [DEBUG] [GameLog] { type: 'gameLog', text: 'Bot Alpha moves {{1|Hero A}} from their Territory to Battlefield.' }",
    "[2026-12-07T06:00:02.100Z] [DEBUG] [GameLog] { type: 'gameLog', text: 'Bot Beta moves {{2|EC A}} from their Territory to Battlefield.' }",
    "[2026-12-07T06:00:02.150Z] [INFO] [Bot] Play Enhancement 'Valor' in Battle Initiative [delta=+2, score=210, effect=modify_stats] (moveCard)",
    "[2026-12-07T06:00:02.200Z] [DEBUG] [GameLog] { type: 'gameLog', text: 'Heroes win the battle (1 discarded, 1 returned to territory).' }",
    "[2026-12-07T06:00:02.250Z] [DEBUG] [GameLog] { type: 'gameLog', text: 'Bot Alpha rescues {{9|Lost Soul A}} to their Land of Redemption.' }",
    "[2026-12-07T06:00:03.000Z] [DEBUG] [GameLog] { type: 'gameLog', text: 'Bot Beta moves {{3|Hero B}} from their Territory to Battlefield.' }",
    "[2026-12-07T06:00:03.100Z] [DEBUG] [GameLog] { type: 'gameLog', text: 'Bot Alpha moves {{4|EC B}} from their Territory to Battlefield.' }",
    "[2026-12-07T06:00:03.200Z] [DEBUG] [GameLog] { type: 'gameLog', text: 'Battle ends in Mutual Destruction (2 discarded, 0 returned to territory).' }",
    "[2026-12-07T06:00:03.250Z] [DEBUG] [GameLog] { type: 'gameLog', text: 'Bot Beta rescues {{10|Lost Soul B}} to their Land of Redemption.' }",
    "[2026-12-07T06:00:04.000Z] [DEBUG] [GameLog] { type: 'gameLog', text: 'Bot Alpha moves {{5|Hero C}} from their Territory to Battlefield.' }",
    "[2026-12-07T06:00:04.100Z] [DEBUG] [GameLog] { type: 'gameLog', text: 'Bot Beta moves {{6|EC C}} from their Territory to Battlefield.' }",
    "[2026-12-07T06:00:04.200Z] [DEBUG] [GameLog] { type: 'gameLog', text: 'Evil Characters win the battle (1 discarded, 1 returned to territory).' }",
    "[2026-12-07T06:00:05.000Z] [DEBUG] [GameLog] { type: 'gameLog', text: 'Bot Beta moves {{7|Hero D}} from their Territory to Battlefield.' }",
    "[2026-12-07T06:00:05.100Z] [DEBUG] [GameLog] { type: 'gameLog', text: 'Bot Alpha moves {{8|EC D}} from their Territory to Battlefield.' }",
    "[2026-12-07T06:00:05.200Z] [DEBUG] [GameLog] { type: 'gameLog', text: 'Battle ends in a Stalemate (0 discarded, 2 returned to territory).' }",
    "[2026-12-07T06:00:06.000Z] [INFO] [BotRunner] Match finished! winnerId='p1', reason='souls'",
  ].join("\n");

  const repA = parseSingleBotLog(logA, "a.log");
  const match = aggregateMatchReports([repA]);
  assert.equal(match.status, "FINISHED");
  assert.equal(match.hasAnomaly, false);
  assert.equal(match.battleSummary.totalBattles, 4);
  assert.equal(match.battleSummary.rescueSuccess.total, 2);
  assert.equal(match.battleSummary.rescueSuccess.heroesWin, 1);
  assert.equal(match.battleSummary.rescueSuccess.mutualDestruction, 1);
  assert.equal(match.battleSummary.blockSuccess.total, 2);
  assert.equal(match.battleSummary.blockSuccess.evilWins, 1);
  assert.equal(match.battleSummary.blockSuccess.stalemate, 1);
  assert.equal(match.hangTail.length, 0);

  const compactText = formatMatchReportText(match, { verbose: false });
  assert.match(compactText, /Rescue erfolgreich: 2 \(Heroes win: 1, Mutual Destruction: 1\)/);
  assert.match(compactText, /Block erfolgreich \(kein Rescue\): 2 \(Evil wins: 1, Stalemate: 1\)/);
  assert.match(compactText, /-- Slice 4 Metrics/);
  assert.doesNotMatch(compactText, /\[RegEnh\]/, "compact mode omits per-enhancement lines on clean finish");
  assert.doesNotMatch(compactText, /#1 Bot Alpha: Hero A/, "compact mode omits per-battle list on clean finish");

  const verboseText = formatMatchReportText(match, { verbose: true });
  assert.match(verboseText, /\[RegEnh\] Valor/);
  assert.match(verboseText, /#1 Bot Alpha: Hero A/);
});

test("aggregateSeriesSummary and buildJsonReport produce stable versioned skill schema across finished and hung matches", () => {
  const finished = aggregateMatchReports([
    parseSingleBotLog(
      [
        "[2026-12-07T06:00:00.000Z] [INFO] [BotRunner] Loaded deck 'Bot Starter' (50 main, 0 reserve) from s.json",
        "[2026-12-07T06:00:00.100Z] [INFO] [BotRunner] Connected as 'Bot Alpha' (difficulty=hard, sessionId=p1, roomId=R10). Sending playerReady...",
        "[2026-12-07T06:00:10.000Z] [INFO] [BotRunner] Match finished! winnerId='p1', reason='souls'",
        "[2026-12-07T06:00:12.000Z] [INFO] [Bot CLI] Shutting down (SIGINT)...",
      ].join("\n"),
      "a1.log",
    ),
  ]);
  const hung = aggregateMatchReports([
    parseSingleBotLog(
      [
        "[2026-12-07T06:01:00.000Z] [INFO] [BotRunner] Loaded deck 'Bot Tactical' (50 main, 0 reserve) from t.json",
        "[2026-12-07T06:01:00.100Z] [INFO] [BotRunner] Connected as 'Bot Beta' (difficulty=easy, sessionId=p2, roomId=R11). Sending playerReady...",
        "[2026-12-07T06:01:20.000Z] [INFO] [Bot CLI] Shutting down (SIGINT)...",
      ].join("\n"),
      "b1.log",
    ),
  ]);

  const series = aggregateSeriesSummary([finished, hung]);
  assert.equal(series.totalMatches, 2);
  assert.equal(series.finishedMatches, 1);
  assert.equal(series.hungOrAbortedMatches, 1);
  assert.equal(series.completionRatePct, 50);
  assert.equal(series.winRateByBot["Bot Alpha"].winRatePct, 100);
  assert.equal(series.winRateByDifficulty.hard.wins, 1);
  assert.equal(series.hangReasons.SIGINT, 1);

  const summaryText = formatSeriesSummaryText(series, [finished, hung]);
  assert.match(summaryText, /Completed: 1\/2 \(50%\)/);

  const jsonEnvelope = buildJsonReport([finished, hung], { mode: "summary" });
  assert.equal(jsonEnvelope.schemaVersion, ANALYZER_SCHEMA_VERSION);
  assert.equal(jsonEnvelope.mode, "summary");
  assert.equal(jsonEnvelope.matchCount, 2);
  assert.equal(jsonEnvelope.seriesSummary.finishedMatches, 1);
  assert.equal(jsonEnvelope.matches.length, 2);

  const cliOpts = parseAnalyzerCliArgs(["--summary", "--json"]);
  assert.equal(cliOpts.summaryOnly, true);
  assert.equal(cliOpts.showAll, true);
  assert.equal(cliOpts.asJson, true);
});

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseSingleBotLog } from "./logParser.js";
import { formatServerRoomText, parseServerLog } from "./serverLogParser.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LOGS_DIR = path.resolve(__dirname, "../logs");

export const ANALYZER_SCHEMA_VERSION = "4.0.0";

const OUTCOME_PATTERNS = [
  { re: /^Heroes win the battle/i, key: "heroesWin", category: "rescueSuccess", label: "Heroes win (Rescue)" },
  { re: /^Battle ends in Mutual Destruction/i, key: "mutualDestruction", category: "rescueSuccess", label: "Mutual Destruction (Rescue)" },
  { re: /^Evil Characters win the battle/i, key: "evilWins", category: "blockSuccess", label: "Evil wins (Blocked)" },
  { re: /^Battle ends in a Stalemate/i, key: "stalemate", category: "blockSuccess", label: "Stalemate (Blocked)" },
];

function formatCounts(map) {
  const entries = Object.entries(map || {});
  if (entries.length === 0) return "none";
  return entries
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k}:${v}`)
    .join(", ");
}

function reconstructBattlesAndTimeline(primaryLogs) {
  const battles = [];
  const outcomes = {
    rescueSuccess: { total: 0, heroesWin: 0, mutualDestruction: 0 },
    blockSuccess: { total: 0, evilWins: 0, stalemate: 0 },
    unresolved: 0,
  };
  const redeemedSoulsByPlayer = {};
  const optionalFromGameLog = { accepted: 0, declined: 0 };
  let activeBattle = null;
  let turns = 0;

  for (const entry of primaryLogs) {
    const t = entry.text;
    if (/^Game started!/.test(t)) turns = Math.max(turns, 1);
    if (/begins their turn|starts Turn|advanced to Draw Phase/i.test(t)) turns += 1;

    if (/chooses not to activate /.test(t)) optionalFromGameLog.declined += 1;
    else if (/ activates /.test(t)) optionalFromGameLog.accepted += 1;

    const moveBf = t.match(/^(.+?) moves (.+?) from their (Territory|Hand) to Battlefield\.$/);
    if (moveBf) {
      const [, player, card, fromZone] = moveBf;
      if (!activeBattle) {
        activeBattle = {
          index: battles.length + 1,
          attackerPlayer: player,
          attackerHero: card,
          attackerFrom: fromZone,
          blockerPlayer: "",
          blockerEc: "",
          enhancements: [],
          outcome: "",
          outcomeCategory: "",
          rescuedSoul: "",
        };
      } else if (!activeBattle.blockerPlayer && player !== activeBattle.attackerPlayer) {
        activeBattle.blockerPlayer = player;
        activeBattle.blockerEc = card;
      } else {
        activeBattle.enhancements.push(`${player}: ${card}`);
      }
      continue;
    }

    const siPlay = t.match(/^✨\s*(.+?) plays (.+?) in Special Initiative!$/);
    if (siPlay && activeBattle) {
      activeBattle.enhancements.push(`${siPlay[1]} [SI]: ${siPlay[2]}`);
      continue;
    }

    const rescueMatch = t.match(/^(.+?) rescues (.+?) to their Land of Redemption\.$/);
    if (rescueMatch) {
      const [, player, soul] = rescueMatch;
      redeemedSoulsByPlayer[player] = (redeemedSoulsByPlayer[player] || 0) + 1;
      const lastBattle = battles[battles.length - 1];
      if (lastBattle && !lastBattle.rescuedSoul) lastBattle.rescuedSoul = soul;
      continue;
    }

    for (const pat of OUTCOME_PATTERNS) {
      if (pat.re.test(t)) {
        outcomes[pat.category].total += 1;
        outcomes[pat.category][pat.key] += 1;
        if (activeBattle) {
          activeBattle.outcome = pat.label;
          activeBattle.outcomeCategory = pat.category;
          battles.push(activeBattle);
          activeBattle = null;
        } else {
          battles.push({
            index: battles.length + 1,
            attackerPlayer: "?",
            attackerHero: "?",
            blockerPlayer: "",
            blockerEc: "",
            enhancements: [],
            outcome: pat.label,
            outcomeCategory: pat.category,
            rescuedSoul: "",
          });
        }
        break;
      }
    }
  }

  if (activeBattle) {
    activeBattle.outcome = "UNRESOLVED (HANG)";
    activeBattle.outcomeCategory = "unresolved";
    battles.push(activeBattle);
    outcomes.unresolved += 1;
  }

  return { battles, outcomes, redeemedSoulsByPlayer, optionalFromGameLog, turns };
}

/**
 * Aggregates one or more parsed single-bot log reports belonging to the same match.
 *
 * @param {Array<object>} botReports Parsed reports from `parseSingleBotLog`.
 * @returns {object} Unified match summary object.
 */
export function aggregateMatchReports(botReports) {
  const sorted = [...botReports].sort((a, b) =>
    String(a.meta.playerName || a.meta.filePath).localeCompare(String(b.meta.playerName || b.meta.filePath)),
  );
  const primary = [...sorted].sort((a, b) => b.gameLogs.length - a.gameLogs.length)[0];
  const timeline = reconstructBattlesAndTimeline(primary?.gameLogs || []);

  const winnerReport = sorted.find((r) => r.meta.winnerId);
  const winnerId = winnerReport?.meta.winnerId || "";
  const winnerMs = winnerReport?.meta.winnerMs || 0;
  const gameOverReason = winnerReport?.meta.gameOverReason || "";
  const winnerBot = sorted.find((r) => r.meta.sessionId === winnerId);
  const anySigint = sorted.some((r) => r.meta.sigint);
  const sigintBeforeFinish = sorted.some(
    (r) => r.meta.sigint && (!winnerMs || (r.meta.sigintMs > 0 && r.meta.sigintMs < winnerMs)),
  );
  const isForfeitReason =
    gameOverReason === "Opponent left the match" ||
    gameOverReason === "Opponent disconnected (timeout)";
  const isNormalFinish = Boolean(winnerId) && !sigintBeforeFinish && !isForfeitReason;

  const startMs = Math.min(...sorted.map((r) => r.meta.startMs).filter(Boolean), Infinity);
  const endMs = Math.max(...sorted.map((r) => r.meta.endMs).filter(Boolean), 0);
  const durationSec = Number.isFinite(startMs) && endMs >= startMs
    ? Number(((endMs - startMs) / 1000).toFixed(1))
    : 0;

  const estimatedTurns =
    timeline.turns > 1
      ? timeline.turns
      : Math.max(
          1,
          sorted.reduce((sum, r) => sum + Math.floor(r.actions.nextPhases / 5), 0),
        );
  const estimatedRounds = Math.max(1, Math.ceil(estimatedTurns / 2));

  const perBot = {};
  const slice4Summary = {
    controlPlaysTotal: { regularInterrupt: 0, regularNegate: 0, siInterrupt: 0, siNegate: 0 },
    difficulties: {},
    decks: {},
    undoAcceptsTotal: 0,
  };

  for (const r of sorted) {
    const name = r.meta.playerName || path.basename(r.meta.filePath || "bot");
    const difficulty = r.meta.difficulty || "unknown";
    const deckName = r.meta.deckName || "unknown";
    const s4 = r.slice4 || {
      controlPlays: { regularInterrupt: 0, regularNegate: 0, siInterrupt: 0, siNegate: 0 },
      regEnhancementEffects: {},
      siReasons: {},
      optionalByAction: {},
    };

    slice4Summary.difficulties[name] = difficulty;
    slice4Summary.decks[name] = deckName;
    slice4Summary.undoAcceptsTotal += r.actions.undoAccepts || 0;
    for (const k of Object.keys(slice4Summary.controlPlaysTotal)) {
      slice4Summary.controlPlaysTotal[k] += s4.controlPlays[k] || 0;
    }

    perBot[name] = {
      sessionId: r.meta.sessionId,
      difficulty,
      deckName,
      deckMainCount: r.meta.deckMainCount || 0,
      deckReserveCount: r.meta.deckReserveCount || 0,
      disconnectCode: r.meta.disconnectCode ?? null,
      prepPlays: r.actions.prepPlays,
      attacks: r.actions.attacks,
      blocks: r.actions.blocks,
      phaseTransitionHolds: r.actions.phaseTransitionHolds,
      discards: r.actions.discards,
      drawActivations: r.actions.drawActivations,
      drawPasses: r.actions.drawPasses,
      passInitiatives: r.actions.passInitiatives,
      passSpecialInitiatives: r.actions.passSpecialInitiatives,
      tabletopChroniclePasses: r.actions.tabletopChroniclePasses,
      undoAccepts: r.actions.undoAccepts || 0,
      redeemedSouls: timeline.redeemedSoulsByPlayer[name] || 0,
      regularEnhancements: r.slice3.enhancements.regular,
      specialInitiativeEnhancements: r.slice3.enhancements.specialInitiative,
      optionalAbilities: r.slice3.optionalAbilities,
      targetSelections: r.slice3.targetSelections,
      slice4: s4,
    };
  }

  const allMoveRejections = sorted.flatMap((r) =>
    r.diagnostics.moveRejections.map((m) => ({ bot: r.meta.playerName || "?", ...m })),
  );
  const diagnostics = {
    gameErrors: sorted.flatMap((r) => r.diagnostics.gameErrors),
    genuineMoveRejections: allMoveRejections.filter((m) => !m.isLegacyNoValidTargets),
    legacyFalsePositiveRejections: allMoveRejections.filter((m) => m.isLegacyNoValidTargets),
    noValidTargetToastsCount: sorted.reduce((s, r) => s + r.diagnostics.noValidTargetToasts.length, 0),
    otherWarningToasts: sorted.flatMap((r) => r.diagnostics.otherWarningToasts),
    infoToastsCount: sorted.reduce((s, r) => s + r.diagnostics.infoToastsCount, 0),
  };

  const hasAnomaly =
    !isNormalFinish ||
    diagnostics.gameErrors.length > 0 ||
    diagnostics.genuineMoveRejections.length > 0 ||
    timeline.outcomes.unresolved > 0;

  return {
    roomId: primary?.meta.roomId || "unknown",
    status: isNormalFinish ? "FINISHED" : "HUNG_OR_ABORTED",
    hasAnomaly,
    winnerId,
    winnerName: winnerBot?.meta.playerName || winnerId || "none",
    winnerDifficulty: winnerBot?.meta.difficulty || "",
    winnerDeckName: winnerBot?.meta.deckName || "",
    gameOverReason: gameOverReason || (anySigint ? "SIGINT" : "none"),
    durationSec,
    estimatedTurns,
    estimatedRounds,
    files: sorted.map((r) => path.basename(r.meta.filePath || "")),
    battleSummary: {
      totalBattles: timeline.battles.length,
      ...timeline.outcomes,
    },
    battles: timeline.battles,
    perBot,
    slice4Summary,
    optionalFromGameLog: timeline.optionalFromGameLog,
    diagnostics,
    hangTail: isNormalFinish ? [] : (primary?.tailLines || []),
  };
}

/**
 * Aggregates series-level metrics across one or more match reports.
 *
 * @param {Array<object>} matches Aggregated match reports.
 * @returns {object} Series summary statistics for batch/skill consumption.
 */
export function aggregateSeriesSummary(matches) {
  const totalMatches = matches.length;
  const finishedMatches = matches.filter((m) => m.status === "FINISHED").length;
  const hungOrAbortedMatches = totalMatches - finishedMatches;
  const avgDurationSec = totalMatches > 0
    ? Number((matches.reduce((s, m) => s + m.durationSec, 0) / totalMatches).toFixed(1))
    : 0;
  const avgTurns = totalMatches > 0
    ? Number((matches.reduce((s, m) => s + m.estimatedTurns, 0) / totalMatches).toFixed(1))
    : 0;
  const avgRounds = totalMatches > 0
    ? Number((matches.reduce((s, m) => s + m.estimatedRounds, 0) / totalMatches).toFixed(1))
    : 0;

  const byBot = {};
  const byDifficulty = {};
  const byDeck = {};
  const hangReasons = {};
  let totalGameErrors = 0;
  let totalMoveRejections = 0;
  let totalBattles = 0;
  let totalUnresolvedBattles = 0;

  const touch = (bucket, key) => {
    if (!bucket[key]) bucket[key] = { played: 0, wins: 0, winRatePct: 0 };
    return bucket[key];
  };

  for (const m of matches) {
    totalGameErrors += m.diagnostics.gameErrors.length;
    totalMoveRejections += m.diagnostics.genuineMoveRejections.length;
    totalBattles += m.battleSummary.totalBattles;
    totalUnresolvedBattles += m.battleSummary.unresolved;

    if (m.status !== "FINISHED") {
      const reason = m.gameOverReason || "unknown";
      hangReasons[reason] = (hangReasons[reason] || 0) + 1;
    }

    for (const [botName, info] of Object.entries(m.perBot)) {
      const isWinner = m.status === "FINISHED" && m.winnerName === botName;
      const bStat = touch(byBot, botName);
      bStat.played += 1;
      if (isWinner) bStat.wins += 1;

      const dStat = touch(byDifficulty, info.difficulty || "unknown");
      dStat.played += 1;
      if (isWinner) dStat.wins += 1;

      const deckStat = touch(byDeck, info.deckName || "unknown");
      deckStat.played += 1;
      if (isWinner) deckStat.wins += 1;
    }
  }

  for (const bucket of [byBot, byDifficulty, byDeck]) {
    for (const entry of Object.values(bucket)) {
      entry.winRatePct = entry.played > 0 ? Math.round((entry.wins / entry.played) * 100) : 0;
    }
  }

  return {
    totalMatches,
    finishedMatches,
    hungOrAbortedMatches,
    completionRatePct: totalMatches > 0 ? Math.round((finishedMatches / totalMatches) * 100) : 0,
    avgDurationSec,
    avgTurns,
    avgRounds,
    totalBattles,
    totalUnresolvedBattles,
    totalGameErrors,
    totalMoveRejections,
    winRateByBot: byBot,
    winRateByDifficulty: byDifficulty,
    winRateByDeck: byDeck,
    hangReasons,
  };
}

/**
 * Formats a compact series summary across multiple matches.
 *
 * @param {object} series Output from `aggregateSeriesSummary`.
 * @param {Array<object>} matches Underlying match list.
 * @returns {string} Token-efficient series summary text.
 */
export function formatSeriesSummaryText(series, matches = []) {
  const lines = [
    `=== Bot Series Summary (${series.totalMatches} matches) ===`,
    `Completed: ${series.finishedMatches}/${series.totalMatches} (${series.completionRatePct}%) | Hung/Aborted: ${series.hungOrAbortedMatches} | Avg: ${series.avgDurationSec}s, ~${series.avgTurns} turns (~${series.avgRounds} rounds)`,
    `Totals: Battles=${series.totalBattles} (Unresolved=${series.totalUnresolvedBattles}) | gameErrors=${series.totalGameErrors} | MoveRejected=${series.totalMoveRejections}`,
  ];

  const botStr = Object.entries(series.winRateByBot)
    .map(([k, v]) => `${k}=${v.wins}/${v.played} (${v.winRatePct}%)`)
    .join(" | ");
  if (botStr) lines.push(`WinRate (Bot): ${botStr}`);

  const diffStr = Object.entries(series.winRateByDifficulty)
    .map(([k, v]) => `${k}=${v.wins}/${v.played} (${v.winRatePct}%)`)
    .join(" | ");
  if (diffStr) lines.push(`WinRate (Difficulty): ${diffStr}`);

  const deckStr = Object.entries(series.winRateByDeck)
    .map(([k, v]) => `${k}=${v.wins}/${v.played} (${v.winRatePct}%)`)
    .join(" | ");
  if (deckStr) lines.push(`WinRate (Deck): ${deckStr}`);

  if (Object.keys(series.hangReasons).length > 0) {
    lines.push(`Hang/Abort Reasons: ${formatCounts(series.hangReasons)}`);
  }

  if (matches.length > 0) {
    lines.push("-- Matches --");
    for (const m of matches) {
      lines.push(
        `  [${m.roomId}] ${m.status} | Winner=${m.winnerName} (${m.gameOverReason}) | ${m.durationSec}s | ~R${m.estimatedRounds} | Battles=${m.battleSummary.totalBattles} (Unres=${m.battleSummary.unresolved}) | Err=${m.diagnostics.gameErrors.length}, Rej=${m.diagnostics.genuineMoveRejections.length}`,
      );
    }
  }

  return lines.join("\n");
}

/**
 * Formats an aggregated match report into a compact (default) or verbose console summary.
 *
 * @param {object} match Match report from `aggregateMatchReports`.
 * @param {{ verbose?: boolean }} [options={}] Output verbosity controls.
 * @returns {string} Human-readable summary text.
 */
export function formatMatchReportText(match, options = {}) {
  const showDetails = Boolean(options.verbose || match.hasAnomaly);
  const lines = [];
  const statusTag = match.status === "FINISHED" ? "MATCH FINISHED" : "HUNG / ABORTED";
  lines.push(`=== Match [${match.roomId}] — ${statusTag} (${match.files.join(", ")}) ===`);
  lines.push(
    `Winner: ${match.winnerName} (${match.winnerId || "-"}) | Reason: ${match.gameOverReason} | Duration: ${match.durationSec}s | ~Turns: ${match.estimatedTurns} (~Rounds: ${match.estimatedRounds})`,
  );

  lines.push("");
  lines.push("-- Per-Bot Summary (Attacks -> Blocks, Zero Double-Count) --");
  for (const [name, b] of Object.entries(match.perBot)) {
    const profileTag = `${b.difficulty || "?"}/${b.deckName || "?"}`;
    lines.push(
      `  ${name} [${profileTag}] (${b.sessionId || "?"}): Prep=${b.prepPlays}, Atk=${b.attacks}, Blk=${b.blocks} (Holds=${b.phaseTransitionHolds}), Souls=${b.redeemedSouls}, Disc=${b.discards}, DrawAct=${b.drawActivations}/Pass=${b.drawPasses}, PassInit=${b.passInitiatives}, PassSI=${b.passSpecialInitiatives}${b.tabletopChroniclePasses ? `, TTPass=${b.tabletopChroniclePasses}` : ""}`,
    );
  }

  const bs = match.battleSummary;
  lines.push("");
  lines.push(`-- Battle Resolution (${bs.totalBattles} total) --`);
  lines.push(
    `  Rescue erfolgreich: ${bs.rescueSuccess.total} (Heroes win: ${bs.rescueSuccess.heroesWin}, Mutual Destruction: ${bs.rescueSuccess.mutualDestruction})`,
  );
  lines.push(
    `  Block erfolgreich (kein Rescue): ${bs.blockSuccess.total} (Evil wins: ${bs.blockSuccess.evilWins}, Stalemate: ${bs.blockSuccess.stalemate})${bs.unresolved ? ` | Unresolved: ${bs.unresolved}` : ""}`,
  );
  if (showDetails) {
    for (const battle of match.battles) {
      const blockerPart = battle.blockerEc ? `${battle.blockerPlayer}: ${battle.blockerEc}` : "(unblocked)";
      const enhPart = battle.enhancements.length > 0 ? ` | Enh: ${battle.enhancements.join("; ")}` : "";
      const soulPart = battle.rescuedSoul ? ` | Soul: ${battle.rescuedSoul}` : "";
      lines.push(
        `  #${battle.index} ${battle.attackerPlayer}: ${battle.attackerHero} vs. ${blockerPart} -> ${battle.outcome}${enhPart}${soulPart}`,
      );
    }
  }

  lines.push("");
  lines.push("-- Slice 3 Metrics (Enhancements, Optional Abilities, Target Selection) --");
  for (const [name, b] of Object.entries(match.perBot)) {
    const opt = b.optionalAbilities;
    const optTotal = opt.accepted + opt.declined;
    const optRate = optTotal > 0 ? `${Math.round((opt.accepted / optTotal) * 100)}%` : "n/a";
    const optText = optTotal > 0
      ? `Accept=${opt.accepted}/${optTotal} (${optRate}, Choices=${opt.choicesSelected})`
      : `LegacyPrompts=${opt.legacyResponded}`;
    const tgt = b.targetSelections;
    const actBreakdown = formatCounts(tgt.byAction);
    const regEff = formatCounts(b.slice4?.regEnhancementEffects);
    const siReason = formatCounts(b.slice4?.siReasons);
    lines.push(
      `  ${name}: Enh(Reg=${b.regularEnhancements.length} [${regEff}], SI=${b.specialInitiativeEnhancements.length} [${siReason}]) | Opt(${optText}) | Tgt=${tgt.total} (Cancel=${tgt.cancelled}, Rescue=${tgt.battleRescueCount}; ${actBreakdown})`,
    );
    if (showDetails) {
      for (const e of b.regularEnhancements) {
        lines.push(`    [RegEnh] ${e.card}${e.delta ? ` (delta=${e.delta}, score=${e.score}, eff=${e.effect})` : ""}`);
      }
      for (const e of b.specialInitiativeEnhancements) {
        lines.push(`    [SI-Enh] ${e.card}${e.reason ? ` (score=${e.score}, reason=${e.reason})` : ""}`);
      }
    }
  }
  if (match.optionalFromGameLog.accepted + match.optionalFromGameLog.declined > 0) {
    lines.push(
      `  GameLog Optional: Activated=${match.optionalFromGameLog.accepted}, Declined=${match.optionalFromGameLog.declined}`,
    );
  }

  lines.push("");
  lines.push("-- Slice 4 Metrics (Difficulty, Deck, Interrupt/Negate Control) --");
  for (const [name, b] of Object.entries(match.perBot)) {
    const cp = b.slice4?.controlPlays || { regularInterrupt: 0, regularNegate: 0, siInterrupt: 0, siNegate: 0 };
    const optInt = b.slice4?.optionalByAction?.interrupt;
    const optNeg = b.slice4?.optionalByAction?.negate;
    const optCtrlParts = [];
    if (optInt) optCtrlParts.push(`OptInt=${optInt.accepted}/${optInt.accepted + optInt.declined}`);
    if (optNeg) optCtrlParts.push(`OptNeg=${optNeg.accepted}/${optNeg.accepted + optNeg.declined}`);
    lines.push(
      `  ${name}: Diff=${b.difficulty} | Deck='${b.deckName}' (${b.deckMainCount}m/${b.deckReserveCount}r) | Ctrl(RegInt=${cp.regularInterrupt}, RegNeg=${cp.regularNegate}, SI-Int=${cp.siInterrupt}, SI-Neg=${cp.siNegate})${optCtrlParts.length ? ` | ${optCtrlParts.join(", ")}` : ""}${b.undoAccepts ? ` | Undo=${b.undoAccepts}` : ""}${b.disconnectCode !== null ? ` | DiscCode=${b.disconnectCode}` : ""}`,
    );
  }

  const d = match.diagnostics;
  lines.push("");
  lines.push("-- Diagnostics (Errors vs. Rejections vs. AST Toasts) --");
  lines.push(
    `  gameErrors=${d.gameErrors.length} | MoveRejected=${d.genuineMoveRejections.length}${d.legacyFalsePositiveRejections.length ? ` (LegacyNoTargetsFP=${d.legacyFalsePositiveRejections.length})` : ""} | NoValidTargetsToasts=${d.noValidTargetToastsCount} | OtherWarnToasts=${d.otherWarningToasts.length} | InfoToasts=${d.infoToastsCount}`,
  );
  for (const err of d.gameErrors.slice(0, 5)) lines.push(`  [ERR] ${err}`);
  for (const rej of d.genuineMoveRejections.slice(0, 5)) {
    lines.push(`  [REJ] ${rej.bot} (${rej.moveKey}): ${rej.reason}`);
  }
  if (showDetails && d.otherWarningToasts.length > 0) {
    for (const w of d.otherWarningToasts.slice(0, 5)) lines.push(`  [WARN-TOAST] ${w}`);
  }

  if (match.hangTail.length > 0) {
    lines.push("");
    lines.push(`-- Final ${match.hangTail.length} Relevant Lines Before Hang/Abort --`);
    for (const line of match.hangTail) lines.push(`  ${line}`);
  }

  return lines.join("\n");
}

/**
 * Builds the deterministic, versioned JSON envelope for skill & automation consumption.
 *
 * @param {Array<object>} matches Aggregated match reports.
 * @param {{ mode?: "compact" | "verbose" | "summary" }} [options={}] Output mode.
 * @returns {object} Stable JSON report schema.
 */
export function buildJsonReport(matches, options = {}) {
  const mode = options.mode || "compact";
  const seriesSummary = aggregateSeriesSummary(matches);
  const serializedMatches = mode === "summary"
    ? matches.map((m) => ({
        roomId: m.roomId,
        status: m.status,
        hasAnomaly: m.hasAnomaly,
        winnerName: m.winnerName,
        winnerDifficulty: m.winnerDifficulty,
        winnerDeckName: m.winnerDeckName,
        gameOverReason: m.gameOverReason,
        durationSec: m.durationSec,
        estimatedTurns: m.estimatedTurns,
        estimatedRounds: m.estimatedRounds,
        battleSummary: m.battleSummary,
        slice4Summary: m.slice4Summary,
        diagnosticsSummary: {
          gameErrors: m.diagnostics.gameErrors.length,
          genuineMoveRejections: m.diagnostics.genuineMoveRejections.length,
          noValidTargetToastsCount: m.diagnostics.noValidTargetToastsCount,
          otherWarningToasts: m.diagnostics.otherWarningToasts.length,
          infoToastsCount: m.diagnostics.infoToastsCount,
        },
      }))
    : matches;

  return {
    schemaVersion: ANALYZER_SCHEMA_VERSION,
    mode,
    matchCount: matches.length,
    seriesSummary,
    matches: serializedMatches,
    ...(options.serverReport ? { serverReport: options.serverReport } : {}),
  };
}

/**
 * Loads, parses, groups by `roomId`, and aggregates the given bot log files.
 *
 * @param {string[]} filePaths Paths to `.log` files.
 * @param {{ all?: boolean }} [options={}] When `all` is false and multiple rooms exist, returns latest room only.
 * @returns {Array<object>} Aggregated match reports.
 */
export function analyzeLogFiles(filePaths, options = {}) {
  const reports = filePaths.map((fp) => parseSingleBotLog(fs.readFileSync(fp, "utf8"), fp));
  const byRoom = new Map();
  for (const rep of reports) {
    const key = rep.meta.roomId || rep.meta.filePath || "unknown";
    if (!byRoom.has(key)) byRoom.set(key, []);
    byRoom.get(key).push(rep);
  }

  const matches = Array.from(byRoom.values())
    .map((group) => aggregateMatchReports(group))
    .sort((a, b) => {
      const aMax = Math.max(...(byRoom.get(a.roomId) || []).map((r) => r.meta.endMs));
      const bMax = Math.max(...(byRoom.get(b.roomId) || []).map((r) => r.meta.endMs));
      return bMax - aMax;
    });

  return options.all ? matches : matches.slice(0, 1);
}

/**
 * Parses CLI flags for `analyzeBotLogs.js`.
 *
 * @param {string[]} [argv=process.argv.slice(2)] Raw CLI arguments.
 * @returns {{ asJson: boolean, showAll: boolean, summaryOnly: boolean, verbose: boolean, help: boolean, files: string[] }}
 */
export function parseAnalyzerCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    asJson: false,
    showAll: false,
    summaryOnly: false,
    verbose: false,
    help: false,
    serverLogPath: "",
    files: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") opts.asJson = true;
    else if (arg === "--all") opts.showAll = true;
    else if (arg === "--summary") {
      opts.summaryOnly = true;
      opts.showAll = true;
    } else if (arg === "--verbose") opts.verbose = true;
    else if (arg === "--compact") opts.verbose = false;
    else if (arg === "--server-log") {
      const next = argv[++i];
      if (!next) throw new Error("Missing path after --server-log");
      opts.serverLogPath = path.resolve(next);
    } else if (arg.startsWith("--server-log=")) {
      opts.serverLogPath = path.resolve(arg.slice("--server-log=".length));
    } else if (arg === "-h" || arg === "--help") opts.help = true;
    else opts.files.push(path.resolve(arg));
  }
  return opts;
}

function main() {
  const opts = parseAnalyzerCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      "Usage: node scripts/analyzeBotLogs.js [file1.log ...] [--server-log <server.log>] [--compact|--verbose] [--all] [--summary] [--json]",
    );
    process.exit(0);
  }

  const resolveExistingPath = (rawPath) => {
    if (!rawPath) return "";
    if (fs.existsSync(rawPath)) return rawPath;
    const fromWorkspaceRoot = path.resolve(__dirname, "../..", path.relative(process.cwd(), rawPath));
    if (fs.existsSync(fromWorkspaceRoot)) return fromWorkspaceRoot;
    return rawPath;
  };

  const resolvedServerLogPath = resolveExistingPath(opts.serverLogPath);
  const serverReport = resolvedServerLogPath
    ? parseServerLog(fs.readFileSync(resolvedServerLogPath, "utf8"), resolvedServerLogPath)
    : null;

  const targetFiles = opts.files.length > 0
    ? opts.files
    : !serverReport && fs.existsSync(DEFAULT_LOGS_DIR)
      ? fs.readdirSync(DEFAULT_LOGS_DIR).filter((f) => f.endsWith(".log")).map((f) => path.join(DEFAULT_LOGS_DIR, f))
      : [];

  if (targetFiles.length === 0 && !serverReport) {
    console.error(`No .log files found in ${DEFAULT_LOGS_DIR}.`);
    process.exit(1);
  }

  const includeAll = opts.showAll || opts.files.length > 0;
  const matches = targetFiles.length > 0
    ? analyzeLogFiles(targetFiles, { all: includeAll })
    : [];
  const mode = opts.summaryOnly ? "summary" : opts.verbose ? "verbose" : "compact";

  if (opts.asJson) {
    console.log(JSON.stringify(buildJsonReport(matches, { mode, serverReport }), null, 2));
    return;
  }

  const chunks = [];
  if (matches.length > 0 && (opts.summaryOnly || matches.length > 1)) {
    chunks.push(formatSeriesSummaryText(aggregateSeriesSummary(matches), matches));
  }
  if (!opts.summaryOnly) {
    const serverByRoom = new Map((serverReport?.rooms || []).map((r) => [r.roomId, r]));
    const matchedServerIds = new Set();

    for (const m of matches) {
      let block = formatMatchReportText(m, { verbose: opts.verbose });
      const srv = serverByRoom.get(m.roomId);
      if (srv) {
        matchedServerIds.add(m.roomId);
        block += `\n\n${formatServerRoomText(srv, { verbose: opts.verbose })}`;
      }
      chunks.push(block);
    }

    if (serverReport) {
      const remaining = serverReport.rooms.filter((r) => !matchedServerIds.has(r.roomId));
      const toRender = opts.showAll || matches.length === 0 ? remaining : remaining.slice(-1);
      for (const srv of toRender) {
        chunks.push(formatServerRoomText(srv, { verbose: opts.verbose }));
      }
    }
  }
  console.log(chunks.join("\n\n"));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main();
}

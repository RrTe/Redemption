import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BotRunner } from "../src/BotRunner.js";
import {
  DEFAULT_CONFIG,
  LOG_LEVELS,
  ROOM_MODES,
  BOT_DIFFICULTIES,
  resolveDeckPath,
} from "../src/config.js";
import {
  BOT_DECK_FILES,
  DEFAULT_BOT_DECK_ID,
  DEFAULT_BOT_DIFFICULTY,
} from "../../shared/botConstants.js";
import { createBotLogger } from "../src/utils/logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DECKS_DIR = path.resolve(__dirname, "../decks");
const VALID_DIFFICULTIES = new Set(Object.values(BOT_DIFFICULTIES));

const SERIES_DEFAULTS = Object.freeze({
  matches: 5,
  serverUrl: DEFAULT_CONFIG.serverUrl,
  difficultyA: DEFAULT_BOT_DIFFICULTY,
  difficultyB: DEFAULT_BOT_DIFFICULTY,
  deckA: path.join(DECKS_DIR, BOT_DECK_FILES[DEFAULT_BOT_DECK_ID]),
  deckB: path.join(DECKS_DIR, BOT_DECK_FILES[DEFAULT_BOT_DECK_ID]),
  delayMs: 50,
  matchTimeoutMs: 120000,
  logLevel: LOG_LEVELS.WARN,
});

/**
 * Parses CLI options for `runBotSeries.js`.
 *
 * @param {string[]} [argv=process.argv.slice(2)] Raw CLI arguments.
 * @returns {object} Validated series runner configuration.
 */
export function parseSeriesArgs(argv = process.argv.slice(2)) {
  const cfg = { ...SERIES_DEFAULTS, help: false };
  const handlers = {
    "--matches": (v) => { cfg.matches = Math.max(1, Number.parseInt(v, 10) || 1); },
    "--url": (v) => { cfg.serverUrl = v; },
    "--difficulty-a": (v) => { cfg.difficultyA = String(v).trim().toLowerCase(); },
    "--difficulty-b": (v) => { cfg.difficultyB = String(v).trim().toLowerCase(); },
    "--deck-a": (v) => { cfg.deckA = resolveDeckPath(v); },
    "--deck-b": (v) => { cfg.deckB = resolveDeckPath(v); },
    "--delay": (v) => { cfg.delayMs = Math.max(0, Number.parseInt(v, 10) || 0); },
    "--timeout-ms": (v) => { cfg.matchTimeoutMs = Math.max(5000, Number.parseInt(v, 10) || 120000); },
    "--log-level": (v) => { cfg.logLevel = v; },
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      cfg.help = true;
      continue;
    }
    const eqIdx = token.indexOf("=");
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const handler = handlers[flag];
    if (!handler) {
      throw new Error(`Unknown argument '${token}'. Use --help for usage.`);
    }
    const value = eqIdx >= 0 ? token.slice(eqIdx + 1) : argv[++i];
    if (value === undefined) throw new Error(`Missing value for '${flag}'.`);
    handler(value);
  }

  if (!VALID_DIFFICULTIES.has(cfg.difficultyA) || !VALID_DIFFICULTIES.has(cfg.difficultyB)) {
    throw new Error(
      `Invalid difficulty: expected one of ${Array.from(VALID_DIFFICULTIES).join(", ")}.`,
    );
  }
  return cfg;
}

function formatBotDiagDetail(botA, botB) {
  const st = botA.router?.latestState || botB?.router?.latestState;
  if (!st) return "no_state";
  const rA = botA.router;
  const rB = botB?.router;
  const activeId = st.activePlayer || "";
  const activeRouter = activeId && rB?.sessionId === activeId ? rB : rA;
  const activePlayerState = activeRouter?.latestState?.players?.get?.(activeId);
  const handIds = activePlayerState?.hand
    ? Array.from(activePlayerState.hand).map((c) => `${c?.id || "?"}(${c?.Name || "?"})`).join(",")
    : "none";
  const chronicleLen = st.effectChronicle?.items?.length || 0;
  return [
    `round=${st.round || 0}`,
    `phase=${st.currentPhase || "?"}`,
    `active=${activeId || "?"}`,
    `chronicle=${chronicleLen}`,
    `fsmA=${rA?.currentFsmState || "?"}`,
    `fsmB=${rB?.currentFsmState || "?"}`,
    `inFlightA=${rA?.inFlightStateKey || "none"}`,
    `inFlightB=${rB?.inFlightStateKey || "none"}`,
    `astA=${Boolean(rA?.hasActiveAstPrompt)}`,
    `astB=${Boolean(rB?.hasActiveAstPrompt)}`,
    `activeHand=[${handIds}]`,
  ].join(", ");
}

async function runSingleMatch(matchIndex, cfg, logger) {
  const startedAt = Date.now();
  let resolveDone;
  const donePromise = new Promise((resolve) => { resolveDone = resolve; });
  let finished = false;
  let sessionA = "";
  let sessionB = "";

  const finish = (outcome) => {
    if (finished) return;
    finished = true;
    resolveDone(outcome);
  };

  const botA = new BotRunner(
    {
      ...DEFAULT_CONFIG,
      serverUrl: cfg.serverUrl,
      roomMode: ROOM_MODES.CREATE,
      playerName: `BotA (${cfg.difficultyA})`,
      roomName: `BotSeries #${matchIndex + 1}`,
      deckPath: cfg.deckA,
      difficulty: cfg.difficultyA,
      reactionDelayMs: cfg.delayMs,
      logLevel: cfg.logLevel,
      exitOnGameOver: true,
    },
    {
      logger,
      onGameOver: (info) => finish({ ...info, timedOut: false }),
    },
  );

  let botB = null;
  const timeoutTimer = setTimeout(() => {
    const detail = formatBotDiagDetail(botA, botB);
    finish({ winnerId: "", reason: `match_timeout (${detail})`, timedOut: true });
  }, cfg.matchTimeoutMs);

  try {
    const infoA = await botA.start();
    sessionA = infoA.sessionId;

    botB = new BotRunner(
      {
        ...DEFAULT_CONFIG,
        serverUrl: cfg.serverUrl,
        roomMode: ROOM_MODES.JOIN,
        roomId: infoA.roomId,
        playerName: `BotB (${cfg.difficultyB})`,
        deckPath: cfg.deckB,
        difficulty: cfg.difficultyB,
        reactionDelayMs: cfg.delayMs,
        logLevel: cfg.logLevel,
        exitOnGameOver: true,
      },
      {
        logger,
        onGameOver: (info) => finish({ ...info, timedOut: false }),
      },
    );

    const infoB = await botB.start();
    sessionB = infoB.sessionId;
    console.log(`[BotSeries] Match ${matchIndex + 1}/${cfg.matches} connected (room=${infoA.roomId}) — running...`);

    const onSigInt = () => {
      const detail = formatBotDiagDetail(botA, botB);
      finish({ winnerId: "", reason: `aborted_sigint (${detail})`, timedOut: false, aborted: true });
    };
    process.once("SIGINT", onSigInt);

    try {
      const outcome = await donePromise;
      const durationMs = Date.now() - startedAt;
      const winnerLabel = outcome.timedOut
        ? "timeout"
        : outcome.aborted
          ? "aborted"
          : outcome.winnerId === sessionA
            ? "A"
            : outcome.winnerId === sessionB
              ? "B"
              : "other";
      return {
        match: matchIndex + 1,
        winner: winnerLabel,
        reason: outcome.reason || "unknown",
        durationMs,
        aborted: Boolean(outcome.aborted),
      };
    } finally {
      process.removeListener("SIGINT", onSigInt);
    }
  } finally {
    clearTimeout(timeoutTimer);
    await Promise.allSettled([botA.stop(), botB?.stop()]);
  }
}

function printSummary(cfg, results) {
  const winsA = results.filter((r) => r.winner === "A").length;
  const winsB = results.filter((r) => r.winner === "B").length;
  const timeouts = results.filter((r) => r.winner === "timeout").length;
  const avgSec = results.length > 0
    ? (results.reduce((sum, r) => sum + r.durationMs, 0) / results.length / 1000).toFixed(1)
    : "0.0";

  console.log("\n=== Bot Series Summary ===");
  console.log(`Server:   ${cfg.serverUrl}`);
  console.log(`Bot A:    ${cfg.difficultyA} (${path.basename(cfg.deckA)}) -> ${winsA} wins`);
  console.log(`Bot B:    ${cfg.difficultyB} (${path.basename(cfg.deckB)}) -> ${winsB} wins`);
  console.log(`Timeouts: ${timeouts} / ${results.length}`);
  console.log(`Avg Time: ${avgSec}s`);
  for (const r of results) {
    console.log(`  Match #${r.match}: winner=${r.winner}, reason=${r.reason}, duration=${(r.durationMs / 1000).toFixed(1)}s`);
  }
}

async function main() {
  const cfg = parseSeriesArgs(process.argv.slice(2));
  if (cfg.help) {
    console.log(
      [
        "Usage: node scripts/runBotSeries.js [options]",
        "  --matches <N>                     Number of sequential matches (default: 5)",
        `  --url <ws-url>                    Server WebSocket URL (default: ${SERIES_DEFAULTS.serverUrl})`,
        "  --difficulty-a <easy|normal|hard> Bot A difficulty (default: normal)",
        "  --difficulty-b <easy|normal|hard> Bot B difficulty (default: normal)",
        `  --deck-a <deckId|path>            Bot A deck ID (${Object.keys(BOT_DECK_FILES).join("|")}) or JSON path (default: ${DEFAULT_BOT_DECK_ID})`,
        `  --deck-b <deckId|path>            Bot B deck ID (${Object.keys(BOT_DECK_FILES).join("|")}) or JSON path (default: ${DEFAULT_BOT_DECK_ID})`,
        "  --delay <ms>                      Reaction delay in ms (default: 50)",
        "  --timeout-ms <ms>                 Per-match timeout in ms (default: 120000)",
        "  --log-level <level>               debug|info|warn|error|silent (default: warn)",
      ].join("\n"),
    );
    return;
  }

  const logger = createBotLogger(cfg.logLevel);
  const results = [];
  for (let i = 0; i < cfg.matches; i++) {
    console.log(`[BotSeries] Starting match ${i + 1}/${cfg.matches} (${cfg.difficultyA} vs ${cfg.difficultyB})...`);
    const res = await runSingleMatch(i, cfg, logger);
    results.push(res);
    console.log(`[BotSeries] Match ${i + 1} finished: winner=${res.winner} (${res.reason}, ${(res.durationMs / 1000).toFixed(1)}s)`);
    if (res.aborted) break;
  }
  printSummary(cfg, results);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(`[BotSeries Error] ${err?.message || err}`);
    process.exit(1);
  });
}

const ANSI_RE = /\x1B\[[0-9;]*m/g;
const SERVER_LINE_RE = /^(\d{4}-\d{2}-\d{2}T[^\s]+)\s+\[(debug|info|warn|error)\]\s+(.*)$/i;
const TAG_RE = /^(\[[^\]]+\])\s*(.*)$/;

const HANG_GAP_THRESHOLD_MS = 15000;
const SUSPICIOUS_INTERRUPT_RECORDS = 6;
const MAX_TAIL_LINES = 15;
const BOT_PLAYER_NAME_RE = /^(?:Bot[A-Z0-9]*\s*\(|Redemption Bot\b|Bot\s*\()/i;
const BOT_ROOM_NAME_RE = /^BotSeries\b/i;

function isBotPlayerName(name) {
  return BOT_PLAYER_NAME_RE.test(String(name || "").trim());
}

/**
 * Removes ANSI terminal color escape sequences from raw console/log text.
 *
 * @param {string} text Raw text possibly containing ANSI color codes.
 * @returns {string} Plain text without escape sequences.
 */
export function stripAnsiCodes(text) {
  return String(text || "").replace(ANSI_RE, "");
}

function createRoomBucket(roomId) {
  return {
    roomId,
    roomName: "",
    mode: "Unknown",
    isArenaMode: false,
    isBotMatch: false,
    players: {},
    startTime: "",
    endTime: "",
    startMs: 0,
    endMs: 0,
    durationSec: 0,
    maxTurn: 0,
    maxRound: 0,
    phases: { draw: 0, upkeep: 0, prep: 0, battle: 0, discard: 0 },
    handshakes: { initiated: 0, accepted: 0, declined: 0 },
    commands: {},
    ast: {
      battleTriggers: 0,
      interruptFrames: [],
      totalInterruptedRecords: 0,
      totalBlockedInterrupts: 0,
      totalNegatedRecords: 0,
      totalBlockedNegates: 0,
      suppressionsRegistered: 0,
      specialInitiativeTriggers: [],
      specialInitiativePasses: 0,
      chroniclePurges: 0,
    },
    diagnostics: {
      errors: [],
      warnings: [],
      benignWarningsCount: 0,
      idleGaps: [],
    },
    anomalies: [],
    _timeline: [],
    _lastMs: 0,
    _lastCompactLine: "",
    _lastGapTail: [],
  };
}

function incrementMap(obj, key) {
  if (!key) return;
  obj[key] = (obj[key] || 0) + 1;
}

function formatShortLine(ts, level, tag, body) {
  const shortTs = ts ? ts.slice(11, 23) : "??:??:??.???";
  return `[${shortTs}] [${level.toUpperCase()}] ${tag ? `${tag} ` : ""}${body}`.trim();
}

function isRelevantTimelineTag(tag, level) {
  if (level === "error" || level === "warn") return true;
  return new Set([
    "[GameRoom]",
    "[MatchService]",
    "[BattleTriggerService]",
    "[EffectChronicleService]",
    "[InterruptFrameService]",
    "[InterruptHandler]",
    "[NegateHandler]",
    "[NegateSuppressionService]",
    "[SpecialInitiativeService]",
    "[PassInitiativeCommand]",
    "[NextPhaseCommand]",
    "[RespondPhaseTransitionCommand]",
    "[SelectTargetCommand]",
    "[RespondOptionalAbilityCommand]",
    "[ResolveChronicleCommand]",
    "[AbilityResolver]",
    "[SearchHandler]",
    "[PlayHandler]",
    "[LookHandler]",
    "[RevealHandler]",
    "[ChronicleHistoryService]",
    "[Lifecycle]",
  ]).has(tag);
}

/**
 * Parses a Winston server log (human, bot, or mixed matches) into per-room structured
 * diagnostics with automatic hang-gap and cross-battle interrupt anomaly detection.
 *
 * @param {string} rawText Raw server log contents (plain or ANSI-colored).
 * @param {string} [filePath=""] Optional source filename.
 * @returns {{
 *   filePath: string,
 *   roomCount: number,
 *   rooms: Array<object>,
 *   globalErrors: string[],
 *   benignRedisWarnings: number
 * }} Parsed server log summary.
 */
export function parseServerLog(rawText, filePath = "") {
  const cleaned = stripAnsiCodes(rawText);
  const lines = cleaned.split(/\r?\n/);

  const roomsById = new Map();
  const roomOrder = [];
  let currentRoom = null;
  const globalErrors = [];
  let benignRedisWarnings = 0;

  const ensureRoom = (roomId) => {
    const id = roomId || "unscoped";
    if (!roomsById.has(id)) {
      const bucket = createRoomBucket(id);
      roomsById.set(id, bucket);
      roomOrder.push(id);
    }
    return roomsById.get(id);
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (/^\[Upstash Redis\]/i.test(line)) {
      benignRedisWarnings += 1;
      continue;
    }

    const m = line.match(SERVER_LINE_RE);
    if (!m) {
      if (/(Error:|TypeError:|ReferenceError:|UnhandledPromiseRejection)/i.test(line)) {
        if (currentRoom) currentRoom.diagnostics.errors.push(line.slice(0, 220));
        else globalErrors.push(line.slice(0, 220));
      }
      continue;
    }

    const [, ts, rawLevel, rest] = m;
    const level = rawLevel.toLowerCase();
    const tsMs = Date.parse(ts) || 0;
    const tagMatch = rest.match(TAG_RE);
    const tag = tagMatch ? tagMatch[1] : "";
    const body = tagMatch ? tagMatch[2] : rest;

    // Detect room creation and switch active room scope
    if (tag === "[GameRoom]") {
      const createMatch = body.match(
        /^Room created!\s*roomId:\s*([^,\s]+)(?:,\s*Mode:\s*(\w+))?(?:.*isArenaMode=(true|false))?(?:.*isBotMatch=(true|false))?/,
      );
      if (createMatch) {
        const room = ensureRoom(createMatch[1]);
        if (createMatch[2]) room.mode = createMatch[2];
        if (createMatch[3]) room.isArenaMode = createMatch[3] === "true";
        if (createMatch[4]) room.isBotMatch = createMatch[4] === "true";
        currentRoom = room;
      }
      const metaMatch = body.match(/^Set lobby metadata for room (\S+):\s*name='([^']*)'/);
      if (metaMatch) {
        const room = ensureRoom(metaMatch[1]);
        room.roomName = metaMatch[2];
        if (BOT_ROOM_NAME_RE.test(room.roomName)) {
          room.isBotMatch = true;
        }
        currentRoom = room;
      }
    }

    const room = currentRoom || ensureRoom("unscoped");
    if (!room.startTime) {
      room.startTime = ts;
      room.startMs = tsMs;
    }

    // Track large idle gaps (potential hangs / freezes)
    if (room._lastMs > 0 && tsMs - room._lastMs >= HANG_GAP_THRESHOLD_MS) {
      const gapSec = Number(((tsMs - room._lastMs) / 1000).toFixed(1));
      room.diagnostics.idleGaps.push({
        gapSec,
        fromTime: new Date(room._lastMs).toISOString().slice(11, 23),
        toTime: ts.slice(11, 23),
        lastLineBeforeGap: room._lastCompactLine,
        firstLineAfterGap: formatShortLine(ts, level, tag, body),
      });
      room._lastGapTail = room._timeline.slice(-MAX_TAIL_LINES);
    }

    room.endTime = ts;
    room.endMs = tsMs;
    const compact = formatShortLine(ts, level, tag, body);
    room._lastMs = tsMs;
    room._lastCompactLine = compact;

    if (isRelevantTimelineTag(tag, level)) {
      room._timeline.push(compact);
    }

    if (level === "error") {
      room.diagnostics.errors.push(compact);
      continue;
    }
    if (level === "warn") {
      room.diagnostics.warnings.push(compact);
      continue;
    }

    if (tag === "[PlayerFactory]") {
      const pMatch = body.match(/^Created state for (.+?) \(([^)]+)\)$/);
      if (pMatch) {
        room.players[pMatch[2]] = pMatch[1];
        if (isBotPlayerName(pMatch[1])) {
          room.isBotMatch = true;
        }
      }
    } else if (tag === "[CommandDispatcher]") {
      const cmdMatch = body.match(/^Command '([^']+)'/);
      if (cmdMatch) incrementMap(room.commands, cmdMatch[1]);
    } else if (tag === "[BattleTriggerService]") {
      if (/^Enqueueing \d+ AST ability/.test(body)) room.ast.battleTriggers += 1;
    } else if (tag === "[InterruptFrameService]") {
      const frMatch = body.match(/^Opened (\S+) with (\d+) suspended record\(s\),\s*(\d+) pending item\(s\)/);
      if (frMatch) {
        room.ast.interruptFrames.push({
          frameId: frMatch[1],
          suspendedRecords: Number(frMatch[2]),
          pendingItems: Number(frMatch[3]),
          time: ts.slice(11, 23),
        });
      }
    } else if (tag === "[InterruptHandler]") {
      const intMatch = body.match(/^Interrupted (\d+) record\(s\),\s*blocked (\d+)/);
      if (intMatch) {
        room.ast.totalInterruptedRecords += Number(intMatch[1]);
        room.ast.totalBlockedInterrupts += Number(intMatch[2]);
      }
    } else if (tag === "[NegateHandler]") {
      const negMatch = body.match(/^Negated (\d+) record\(s\),\s*blocked (\d+)/);
      if (negMatch) {
        room.ast.totalNegatedRecords += Number(negMatch[1]);
        room.ast.totalBlockedNegates += Number(negMatch[2]);
      }
    } else if (tag === "[NegateSuppressionService]") {
      if (/^Registered /.test(body)) room.ast.suppressionsRegistered += 1;
    } else if (tag === "[SpecialInitiativeService]") {
      const siMatch = body.match(
        /^Special Initiative triggered:\s*Opponent '([^']+)' targeted for (\S+) on (.+?) of '([^']+)'/,
      );
      if (siMatch) {
        room.ast.specialInitiativeTriggers.push({
          sourcePlayer: siMatch[1],
          action: siMatch[2],
          targetCard: siMatch[3],
          targetPlayer: siMatch[4],
          time: ts.slice(11, 23),
        });
      }
    } else if (tag === "[PassInitiativeCommand]") {
      if (/passes Special Initiative/i.test(body)) room.ast.specialInitiativePasses += 1;
    } else if (tag === "[ChronicleHistoryService]") {
      if (/^Purging \d+ items/.test(body)) room.ast.chroniclePurges += 1;
    } else if (tag === "[NextPhaseCommand]") {
      if (/Phase handshake initiated/.test(body)) room.handshakes.initiated += 1;
    } else if (tag === "[RespondPhaseTransitionCommand]") {
      if (/Handshake accepted/.test(body)) room.handshakes.accepted += 1;
      else if (/Handshake declined/.test(body)) room.handshakes.declined += 1;
    } else if (!tag) {
      const phaseMatch = body.match(/^Player \S+ advanced to (\w+) phase\./);
      if (phaseMatch && room.phases[phaseMatch[1]] !== undefined) {
        room.phases[phaseMatch[1]] += 1;
      }
      const turnMatch = body.match(/^Turn ended\. New active player is \S+\. Turn:\s*(\d+),\s*Round:\s*(\d+)/);
      if (turnMatch) {
        room.maxTurn = Math.max(room.maxTurn, Number(turnMatch[1]));
        room.maxRound = Math.max(room.maxRound, Number(turnMatch[2]));
      }
    }
  }

  const rooms = roomOrder.map((id) => {
    const r = roomsById.get(id);
    if (r.startMs && r.endMs && r.endMs >= r.startMs) {
      r.durationSec = Number(((r.endMs - r.startMs) / 1000).toFixed(1));
    }

    const maxSuspended = r.ast.interruptFrames.reduce(
      (max, f) => Math.max(max, f.suspendedRecords),
      0,
    );
    if (maxSuspended >= SUSPICIOUS_INTERRUPT_RECORDS) {
      r.anomalies.push(
        `CROSS_BATTLE_INTERRUPT_LEAK (maxSuspended=${maxSuspended} in frame)`,
      );
    }
    if (r.diagnostics.idleGaps.length > 0) {
      const worst = r.diagnostics.idleGaps.reduce((a, b) => (b.gapSec > a.gapSec ? b : a));
      r.anomalies.push(`LARGE_IDLE_GAP (${worst.gapSec}s at ${worst.fromTime}->${worst.toTime})`);
    }
    if (r.diagnostics.errors.length > 0) {
      r.anomalies.push(`SERVER_ERRORS (${r.diagnostics.errors.length})`);
    }
    const blockedChronicleCount = r.diagnostics.warnings.filter((w) =>
      /Blocked nextPhase:.*pending in Effect Chronicle/i.test(w),
    ).length;
    if (blockedChronicleCount >= 4) {
      r.anomalies.push(`STUCK_CHRONICLE_NEXT_PHASE (${blockedChronicleCount}x)`);
    }

    const hasAnomaly = r.anomalies.length > 0;
    const tailLines =
      r._lastGapTail.length > 0 ? r._lastGapTail : r._timeline.slice(-MAX_TAIL_LINES);

    const { _timeline, _lastMs, _lastCompactLine, _lastGapTail, ...publicRoom } = r;
    return {
      ...publicRoom,
      hasAnomaly,
      tailLines,
    };
  });

  return {
    filePath,
    roomCount: rooms.length,
    rooms,
    globalErrors,
    benignRedisWarnings,
  };
}

/**
 * Formats a parsed server room report into a compact, token-efficient summary block.
 *
 * @param {object} room Single room summary from `parseServerLog`.
 * @param {{ verbose?: boolean }} [options={}] Formatting flags.
 * @returns {string} Compact text summary.
 */
export function formatServerRoomText(room, options = {}) {
  const showDetails = Boolean(options.verbose || room.hasAnomaly);
  const playerList = Object.entries(room.players)
    .map(([sid, name]) => `${name} (${sid})`)
    .join(" vs. ") || "none";
  const framesMax = room.ast.interruptFrames.reduce((m, f) => Math.max(m, f.suspendedRecords), 0);

  const lines = [
    `-- Server Engine Diagnostics [${room.roomId}] (${room.mode}, isBotMatch=${room.isBotMatch}) --`,
    `  Players: ${playerList} | Duration: ${room.durationSec}s | Turns: ${room.maxTurn} (Rounds: ${room.maxRound})`,
    `  Phases: draw=${room.phases.draw}, prep=${room.phases.prep}, battle=${room.phases.battle}, discard=${room.phases.discard} | Handshakes(init=${room.handshakes.initiated}, ok=${room.handshakes.accepted}, hold=${room.handshakes.declined})`,
    `  AST: Triggers=${room.ast.battleTriggers} | InterruptFrames=${room.ast.interruptFrames.length} (maxSusp=${framesMax}, int=${room.ast.totalInterruptedRecords}, blk=${room.ast.totalBlockedInterrupts}) | Negate(neg=${room.ast.totalNegatedRecords}, blk=${room.ast.totalBlockedNegates}, sup=${room.ast.suppressionsRegistered}) | SI(trig=${room.ast.specialInitiativeTriggers.length}, pass=${room.ast.specialInitiativePasses}) | Purges=${room.ast.chroniclePurges}`,
    `  Diagnostics: Errors=${room.diagnostics.errors.length} | Warnings=${room.diagnostics.warnings.length} | IdleGaps=${room.diagnostics.idleGaps.length}${room.anomalies.length ? ` | Anomalies: ${room.anomalies.join("; ")}` : ""}`,
  ];

  if (showDetails) {
    for (const gap of room.diagnostics.idleGaps.slice(0, 3)) {
      lines.push(`  [GAP ${gap.gapSec}s] ${gap.fromTime} -> ${gap.toTime} | Last: ${gap.lastLineBeforeGap}`);
    }
    for (const err of room.diagnostics.errors.slice(0, 5)) {
      lines.push(`  [SRV-ERR] ${err}`);
    }
    for (const warn of room.diagnostics.warnings.slice(0, 5)) {
      lines.push(`  [SRV-WARN] ${warn}`);
    }
    if (room.tailLines.length > 0) {
      lines.push(`  -- Server Tail (${room.tailLines.length} lines) --`);
      for (const tl of room.tailLines) lines.push(`    ${tl}`);
    }
  }

  return lines.join("\n");
}

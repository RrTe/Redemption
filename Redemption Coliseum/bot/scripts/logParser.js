const LOG_HEADER_RE = /^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\]\s+\[(DEBUG|INFO|WARN|ERROR)\]\s+(.*)$/;
const TAG_RE = /^(\[[^\]]+\])\s*(.*)$/;
const CARD_LINK_RE = /\{\{[^|}]+\|([^}]+)\}\}/g;

/**
 * Replaces server GameLog card link tokens `{{id|Card Name}}` with plain card names.
 *
 * @param {string} text Raw text string.
 * @returns {string} Cleaned text string.
 */
export function stripCardLinks(text) {
  return String(text || "").replace(CARD_LINK_RE, "$1");
}

function extractField(body, fieldName) {
  const single = body.match(new RegExp(`${fieldName}:\\s*'((?:\\\\'|[^'])*)'`));
  if (single) return single[1].replace(/\\'/g, "'");
  const dbl = body.match(new RegExp(`${fieldName}:\\s*"((?:\\\\"|[^"])*)"`));
  if (dbl) return dbl[1].replace(/\\"/g, '"');
  return "";
}

function incrementMap(obj, key) {
  if (!key) return;
  obj[key] = (obj[key] || 0) + 1;
}

/**
 * Parses raw bot log text into normalized multi-line log records.
 *
 * @param {string} rawText Raw `.log` file contents.
 * @returns {Array<object>} Structured log records.
 */
export function parseLogRecords(rawText) {
  const lines = String(rawText || "").split(/\r?\n/);
  const entries = [];
  let current = null;

  for (const line of lines) {
    const header = line.match(LOG_HEADER_RE);
    if (header) {
      if (current) entries.push(current);
      const [, timestamp, level, rest] = header;
      const tagMatch = rest.match(TAG_RE);
      current = {
        timestamp,
        timestampMs: Date.parse(timestamp) || 0,
        level,
        tag: tagMatch ? tagMatch[1] : "",
        parts: [tagMatch ? tagMatch[2] : rest],
      };
    } else if (current && line.trim()) {
      current.parts.push(line.trim());
    }
  }
  if (current) entries.push(current);

  return entries.map((entry) => {
    const body = entry.parts.join(" ").replace(/\s+/g, " ").trim();
    const text = entry.tag === "[GameLog]" ? stripCardLinks(extractField(body, "text")) : "";
    const toastMessage = entry.tag === "[GameToast]" ? stripCardLinks(extractField(body, "message")) : "";
    const toastType = entry.tag === "[GameToast]" ? extractField(body, "type") : "";
    return {
      timestamp: entry.timestamp,
      timestampMs: entry.timestampMs,
      level: entry.level,
      tag: entry.tag,
      body,
      text,
      toastMessage,
      toastType,
    };
  });
}

function parseOptionalLog(body, slice3, slice4) {
  const newFmt = body.match(
    /^Optional (optional|choice) '(.+?)': (ACCEPT|DECLINE) \[action=([^,\]]+)(?:,\s*chosen=([^\]]+))?\]$/,
  );
  if (newFmt) {
    const [, kind, card, decision, action, chosen] = newFmt;
    if (decision === "ACCEPT") slice3.optionalAbilities.accepted += 1;
    else slice3.optionalAbilities.declined += 1;
    if (kind === "choice" && chosen) slice3.optionalAbilities.choicesSelected += 1;
    slice3.optionalAbilities.items.push({ card, kind, decision, action, chosen: chosen || "" });

    const normAction = String(action || "unknown").toLowerCase();
    if (!slice4.optionalByAction[normAction]) {
      slice4.optionalByAction[normAction] = { accepted: 0, declined: 0 };
    }
    if (decision === "ACCEPT") slice4.optionalByAction[normAction].accepted += 1;
    else slice4.optionalByAction[normAction].declined += 1;
    return true;
  }
  const legacy = body.match(/^Responding to optional ability '(.+?)'$/);
  if (legacy) {
    slice3.optionalAbilities.legacyResponded += 1;
    slice3.optionalAbilities.items.push({
      card: legacy[1],
      kind: "legacy",
      decision: "UNKNOWN",
      action: "",
      chosen: "",
    });
    return true;
  }
  return false;
}

function parseTargetLog(body, slice3) {
  const newFmt = body.match(/^Target selection '(.+?)': (.+?) \[action=([^\]]+)\]$/);
  if (newFmt) {
    const [, abilityId, summary, action] = newFmt;
    slice3.targetSelections.total += 1;
    if (summary === "CANCELLED") slice3.targetSelections.cancelled += 1;
    if (abilityId === "battle_resolution_rescue") slice3.targetSelections.battleRescueCount += 1;
    incrementMap(slice3.targetSelections.byAction, action);
    slice3.targetSelections.items.push({ abilityId, summary, action });
    return true;
  }
  const legacy = body.match(/^Submitting target selection for '(.+?)'$/);
  if (legacy) {
    const abilityId = legacy[1];
    slice3.targetSelections.total += 1;
    if (abilityId === "battle_resolution_rescue") slice3.targetSelections.battleRescueCount += 1;
    incrementMap(slice3.targetSelections.byAction, "legacy");
    slice3.targetSelections.items.push({ abilityId, summary: "legacy", action: "legacy" });
    return true;
  }
  return false;
}

function formatCompactRecord(rec) {
  const timeShort = rec.timestamp.slice(11, 23);
  if (rec.tag === "[GameLog]" && rec.text) return `[${timeShort}] [GameLog] ${rec.text}`;
  if (rec.tag === "[GameToast]" && rec.toastMessage) {
    return `[${timeShort}] [Toast:${rec.toastType || "info"}] ${rec.toastMessage}`;
  }
  return `[${timeShort}] [${rec.level}] ${rec.tag} ${rec.body}`.trim();
}

/**
 * Parses a single bot log file into structured per-bot metrics, Slice-3/Slice-4 decisions,
 * diagnostics, and GameLog records.
 *
 * @param {string} rawText Raw log contents.
 * @param {string} [filePath=""] Source path for reporting.
 * @returns {object} Single-bot parsed report.
 */
export function parseSingleBotLog(rawText, filePath = "") {
  const records = parseLogRecords(rawText);
  const meta = {
    filePath,
    playerName: "",
    difficulty: "",
    sessionId: "",
    roomId: "",
    deckName: "",
    deckMainCount: 0,
    deckReserveCount: 0,
    startTime: records[0]?.timestamp || "",
    endTime: records[records.length - 1]?.timestamp || "",
    startMs: records[0]?.timestampMs || 0,
    endMs: records[records.length - 1]?.timestampMs || 0,
    durationSec: 0,
    winnerId: "",
    winnerMs: 0,
    gameOverReason: "",
    sigint: false,
    sigintMs: 0,
    disconnectCode: null,
  };

  const actions = {
    prepPlays: 0,
    attacks: 0,
    blocks: 0,
    phaseTransitionHolds: 0,
    phaseTransitionAccepts: 0,
    nextPhases: 0,
    discards: 0,
    drawPasses: 0,
    drawActivations: 0,
    passInitiatives: 0,
    passSpecialInitiatives: 0,
    tabletopChroniclePasses: 0,
    undoAccepts: 0,
  };

  const slice3 = {
    enhancements: { regular: [], specialInitiative: [] },
    optionalAbilities: { accepted: 0, declined: 0, choicesSelected: 0, legacyResponded: 0, items: [] },
    targetSelections: { total: 0, cancelled: 0, battleRescueCount: 0, byAction: {}, items: [] },
  };

  const slice4 = {
    controlPlays: {
      regularInterrupt: 0,
      regularNegate: 0,
      siInterrupt: 0,
      siNegate: 0,
    },
    regEnhancementEffects: {},
    siReasons: {},
    optionalByAction: {},
  };

  const diagnostics = {
    gameErrors: [],
    moveRejections: [],
    noValidTargetToasts: [],
    otherWarningToasts: [],
    infoToastsCount: 0,
  };

  const gameLogs = [];
  const relevantTimeline = [];

  for (const rec of records) {
    if (rec.tag === "[BotRunner]") {
      const deckMatch = rec.body.match(/^Loaded deck '(.+?)'(?:\s+\((\d+)\s+main,\s*(\d+)\s+reserve\))?/);
      if (deckMatch) {
        meta.deckName = deckMatch[1];
        if (deckMatch[2]) meta.deckMainCount = Number(deckMatch[2]);
        if (deckMatch[3]) meta.deckReserveCount = Number(deckMatch[3]);
      }
      const connMatch = rec.body.match(
        /^Connected as '(.+?)' \((?:difficulty=([^,]+),\s*)?sessionId=([^,]+),\s*roomId=([^)]+)\)/,
      );
      if (connMatch) {
        meta.playerName = connMatch[1];
        if (connMatch[2]) meta.difficulty = connMatch[2].trim();
        meta.sessionId = connMatch[3].trim();
        meta.roomId = connMatch[4].trim();
      }
      const finMatch = rec.body.match(/^Match finished!\s*winnerId='([^']*)',\s*reason='([^']*)'/);
      if (finMatch) {
        meta.winnerId = finMatch[1];
        meta.winnerMs = rec.timestampMs || 0;
        meta.gameOverReason = finMatch[2];
        relevantTimeline.push(formatCompactRecord(rec));
      }
      const leaveMatch = rec.body.match(/^Left room \(code=(\d+)\)/);
      if (leaveMatch) {
        meta.disconnectCode = Number(leaveMatch[1]);
        relevantTimeline.push(formatCompactRecord(rec));
      }
      if (rec.level === "ERROR") {
        diagnostics.gameErrors.push(formatCompactRecord(rec));
        relevantTimeline.push(formatCompactRecord(rec));
      }
    } else if (rec.tag === "[Bot CLI]") {
      if (rec.body.includes("SIGINT") || rec.body.includes("SIGTERM")) {
        meta.sigint = true;
        if (!meta.sigintMs) meta.sigintMs = rec.timestampMs || 0;
        relevantTimeline.push(formatCompactRecord(rec));
      }
      const closeMatch = rec.body.match(/Connection closed \(code=(\d+)\)/);
      if (closeMatch) {
        meta.disconnectCode = Number(closeMatch[1]);
      }
      if (rec.level === "ERROR") {
        diagnostics.gameErrors.push(formatCompactRecord(rec));
        relevantTimeline.push(formatCompactRecord(rec));
      }
    } else if (rec.tag === "[Server gameError]" || rec.level === "ERROR") {
      diagnostics.gameErrors.push(formatCompactRecord(rec));
      relevantTimeline.push(formatCompactRecord(rec));
    } else if (rec.tag === "[GameToast]") {
      if (rec.toastType === "warning") {
        if (/no valid targets\./i.test(rec.toastMessage)) {
          diagnostics.noValidTargetToasts.push(rec.toastMessage);
        } else {
          diagnostics.otherWarningToasts.push(rec.toastMessage);
        }
        relevantTimeline.push(formatCompactRecord(rec));
      } else {
        diagnostics.infoToastsCount += 1;
      }
    } else if (rec.tag === "[GameLog]" && rec.text) {
      gameLogs.push({ timestamp: rec.timestamp, timestampMs: rec.timestampMs, text: rec.text });
      relevantTimeline.push(formatCompactRecord(rec));
    } else if (rec.tag === "[Bot]") {
      if (rec.level === "WARN") {
        const rejMatch = rec.body.match(/^Move rejected \(([^)]+)\):\s*(.+?)\.\s*Blocking/);
        if (rejMatch) {
          const reason = rejMatch[2];
          diagnostics.moveRejections.push({
            moveKey: rejMatch[1],
            reason,
            isLegacyNoValidTargets: /no valid targets\./i.test(reason),
          });
        }
        relevantTimeline.push(formatCompactRecord(rec));
        continue;
      }

      relevantTimeline.push(formatCompactRecord(rec));
      const b = rec.body;
      if (/^Play '.+?' to Territory \(moveCard\)$/.test(b)) actions.prepPlays += 1;
      else if (/^Attack with Hero '.+?' from \S+ \(moveCard\)$/.test(b)) actions.attacks += 1;
      else if (/^Block with Evil Character '.+?' from \S+ \(moveCard\)$/.test(b)) actions.blocks += 1;
      else if (/^Holding battle phase transition to block \(/.test(b)) actions.phaseTransitionHolds += 1;
      else if (/^Accepting phase transition \(/.test(b)) actions.phaseTransitionAccepts += 1;
      else if (/^Advance own phase '.+?' \(nextPhase\)$/.test(b)) actions.nextPhases += 1;
      else if (/^Discard '.+?' to meet hand limit/.test(b)) actions.discards += 1;
      else if (/^Pass draw step '.+?' \(submitDrawSequence\)$/.test(b)) actions.drawPasses += 1;
      else if (/^Activate \d+ card\(s\) in draw step '.+?' \(submitDrawSequence\)$/.test(b)) actions.drawActivations += 1;
      else if (/^Pass battle initiative \(passInitiative\)$/.test(b)) actions.passInitiatives += 1;
      else if (/^Pass Special Initiative \(passInitiative\)$/.test(b)) actions.passSpecialInitiatives += 1;
      else if (/^Pass tabletop chronicle item '.+?' \(resolveChronicleItem\)$/.test(b)) actions.tabletopChroniclePasses += 1;
      else if (/^Accepting opponent undo request/.test(b)) actions.undoAccepts += 1;
      else {
        const regEnh = b.match(
          /^Play Enhancement '(.+?)' in Battle Initiative(?:\s+\[delta=([^,]+),\s*score=([^,]+),\s*effect=([^\]]+)\])?\s+\(moveCard\)$/,
        );
        if (regEnh) {
          const effectStr = regEnh[4] || "";
          slice3.enhancements.regular.push({
            card: regEnh[1],
            delta: regEnh[2] || "",
            score: regEnh[3] ? Number(regEnh[3]) : null,
            effect: effectStr,
            timestamp: rec.timestamp,
          });
          const tokens = effectStr.split("+").map((s) => s.trim().toLowerCase()).filter(Boolean);
          for (const tok of tokens) incrementMap(slice4.regEnhancementEffects, tok);
          if (tokens.includes("interrupt")) slice4.controlPlays.regularInterrupt += 1;
          if (tokens.includes("negate")) slice4.controlPlays.regularNegate += 1;
          continue;
        }
        const siEnh = b.match(
          /^Counter Special Initiative with '(.+?)'(?:\s+\[score=([^,]+),\s*reason=([^\]]+)\])?\s+\(moveCard\)$/,
        );
        if (siEnh) {
          const reasonStr = (siEnh[3] || "").trim().toLowerCase();
          slice3.enhancements.specialInitiative.push({
            card: siEnh[1],
            score: siEnh[2] ? Number(siEnh[2]) : null,
            reason: siEnh[3] || "",
            timestamp: rec.timestamp,
          });
          incrementMap(slice4.siReasons, reasonStr || "unknown");
          if (reasonStr === "interrupt") slice4.controlPlays.siInterrupt += 1;
          if (reasonStr === "negate") slice4.controlPlays.siNegate += 1;
          continue;
        }
        if (parseOptionalLog(b, slice3, slice4)) continue;
        parseTargetLog(b, slice3);
      }
    }
  }

  if (meta.startMs && meta.endMs && meta.endMs >= meta.startMs) {
    meta.durationSec = Number(((meta.endMs - meta.startMs) / 1000).toFixed(1));
  }

  return {
    meta,
    actions,
    slice3,
    slice4,
    diagnostics,
    gameLogs,
    tailLines: relevantTimeline.slice(-15),
  };
}

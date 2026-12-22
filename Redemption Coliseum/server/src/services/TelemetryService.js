// server/src/services/TelemetryService.js
const fs = require("fs");
const path = require("path");
const logger = require("../utils/logger");

const DEFAULT_TELEMETRY_DIR = path.resolve(__dirname, "../../logs/telemetry");
const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MB per match file
const MAX_RETAINED_FILES = 30;

/**
 * Writes ultra-compact, line-delimited JSON telemetry events per match
 * (`turn, phase, actor, action, cardId, targets, outcome`) with zero full-state dumps,
 * automatic file-size rotation, and bounded retention for bot training & tuning.
 */
class TelemetryService {
  static _activeDir = DEFAULT_TELEMETRY_DIR;

  /**
   * Resolves the telemetry file path for a given room ID.
   *
   * @param {string} roomId Match room identifier.
   * @returns {string} Absolute JSONL log file path.
   */
  static getFilePath(roomId) {
    const safeId = String(roomId || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
    return path.join(this._activeDir, `match-${safeId}.jsonl`);
  }

  /**
   * Formats a compact telemetry event object (single line, no full-state dumps).
   *
   * @param {object} event Raw event fields.
   * @returns {string} Compact JSON line.
   */
  static formatLine(event = {}) {
    const record = {
      t: event.t ?? Date.now(),
      turn: Number(event.turn ?? 0),
      phase: String(event.phase || ""),
      actor: String(event.actor || ""),
      action: String(event.action || ""),
      cardId: String(event.cardId || ""),
      targets: Array.isArray(event.targets)
        ? event.targets.map((x) => String(x || "")).filter(Boolean).slice(0, 12)
        : [],
      outcome: String(event.outcome || ""),
    };
    return JSON.stringify(record);
  }

  /**
   * Appends a single compact telemetry event for a match room.
   * Wrapped safely so logging errors never interrupt gameplay.
   *
   * @param {object} room Active GameRoom instance.
   * @param {object} event Event fields (`action`, `actor`, `cardId`, `targets`, `outcome`).
   * @returns {boolean} True when written successfully.
   */
  static recordEvent(room, event = {}) {
    try {
      const roomId = room?.roomId || event.roomId;
      if (!roomId || process.env.DISABLE_TELEMETRY === "1") return false;

      const state = room?.state;
      const activePlayer = state?.activePlayer ? state.players?.get?.(state.activePlayer) : null;
      const line = this.formatLine({
        turn: event.turn ?? activePlayer?.turn ?? state?.round ?? 0,
        phase: event.phase ?? state?.currentPhase ?? "",
        actor: event.actor ?? "",
        action: event.action ?? "",
        cardId: event.cardId ?? "",
        targets: event.targets ?? [],
        outcome: event.outcome ?? "",
      });

      fs.mkdirSync(this._activeDir, { recursive: true });
      const filePath = this.getFilePath(roomId);

      // Rotate if file exceeds max byte limit
      if (fs.existsSync(filePath)) {
        const stat = fs.statSync(filePath);
        if (stat.size >= MAX_FILE_BYTES) {
          const rotatedPath = filePath.replace(/\.jsonl$/, `.${Date.now()}.jsonl`);
          fs.renameSync(filePath, rotatedPath);
          this._pruneOldFiles();
        }
      }

      fs.appendFileSync(filePath, `${line}\n`, "utf8");
      this._pruneOldFiles();
      return true;
    } catch (err) {
      logger.debug(`[TelemetryService] Write skipped: ${err?.message || err}`);
      return false;
    }
  }

  /**
   * Overrides the output directory (primarily for isolated Jest tests).
   *
   * @param {string} dirPath Directory path or null to restore default.
   */
  static setDirectoryForTesting(dirPath) {
    this._activeDir = dirPath || DEFAULT_TELEMETRY_DIR;
  }

  /**
   * Removes oldest telemetry files when total count exceeds `MAX_RETAINED_FILES`.
   *
   * @private
   */
  static _pruneOldFiles() {
    try {
      if (!fs.existsSync(this._activeDir)) return;
      const entries = fs
        .readdirSync(this._activeDir)
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => {
          const full = path.join(this._activeDir, name);
          return { full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);

      for (let i = MAX_RETAINED_FILES; i < entries.length; i++) {
        fs.unlinkSync(entries[i].full);
      }
    } catch (_e) {}
  }
}

module.exports = {
  TelemetryService,
  MAX_FILE_BYTES,
  MAX_RETAINED_FILES,
};

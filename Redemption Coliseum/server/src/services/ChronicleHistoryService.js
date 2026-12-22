// server/src/services/ChronicleHistoryService.js
const { ChronicleItem, PhaseChronicleSnapshot } = require("../state/EffectChronicleState");
const { CHRONICLE_STATUS } = require("../../../shared/effectChronicleConstants");
const logger = require("../utils/logger");

const MAX_PHASE_ARCHIVE_SNAPSHOTS = 60;

function formatPhaseDisplayName(rawPhase) {
  const s = String(rawPhase || "").trim();
  if (!s) return "Phase";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Service managing Phase-Log history records for resolved and passed Chronicle items.
 * Enforces card-prefixed effect logging, per-phase archiving, and phase reset purges.
 */
class ChronicleHistoryService {
  /**
   * Synchronizes the current turn/phase metadata onto `room.state.effectChronicle`.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room
   */
  static syncPhaseMeta(room) {
    const state = room?.state;
    const chronicle = state?.effectChronicle;
    if (!chronicle) return;

    const activePlayer = state.activePlayer ? state.players?.get?.(state.activePlayer) : null;
    const turnOwnerName = activePlayer?.name || "";
    const priorityPlayer = chronicle.priorityPlayerId
      ? state.players?.get?.(chronicle.priorityPlayerId)
      : null;

    chronicle.turnNumber = Number(activePlayer?.turn || state.round || 1);
    chronicle.turnOwnerName = turnOwnerName;
    chronicle.phaseOwnerName = priorityPlayer?.name || turnOwnerName;
    chronicle.phaseName = formatPhaseDisplayName(state.currentPhase);
  }

  /**
   * Records a resolved or passed chronicle item into phase history.
   *
   * @param {import('../state/EffectChronicleState').EffectChronicleState} chronicle
   * @param {import('../state/EffectChronicleState').ChronicleItem} item
   * @param {string} [status]
   * @param {string} [resultSummary=""]
   * @returns {ChronicleItem | null} Recorded history item.
   */
  static recordHistory(chronicle, item, status = CHRONICLE_STATUS.COMPLETED, resultSummary = "") {
    if (!chronicle || !chronicle.history || !item) return null;

    const resolvedSummary =
      resultSummary ||
      (status === CHRONICLE_STATUS.PASSED ? "Passed" : "");

    const record = new ChronicleItem({
      id: item.id || `hist_${Date.now()}`,
      cardId: item.cardId || "",
      templateId: item.templateId || "",
      controllerId: item.controllerId || "",
      actionType: item.actionType || "",
      title: item.title || "Card",
      description: item.description || "",
      effectLabel: item.effectLabel || "",
      resultSummary: resolvedSummary,
      effectStepIndex: typeof item.effectStepIndex === "number" ? item.effectStepIndex : -1,
      status: status,
      order: chronicle.history.length + 1,
      abilityId: item.abilityId || "",
      isOptional: Boolean(item.isOptional),
    });

    chronicle.history.push(record);
    return record;
  }

  /**
   * Removes a history entry by item ID during Undo rollback and re-indexes orders.
   *
   * @param {import('../state/EffectChronicleState').EffectChronicleState} chronicle
   * @param {string} itemId
   * @returns {boolean} True if an entry was removed.
   */
  static removeHistoryById(chronicle, itemId) {
    if (!chronicle || !chronicle.history || !itemId) return false;
    let removed = false;
    for (let i = chronicle.history.length - 1; i >= 0; i--) {
      if (chronicle.history[i]?.id === itemId) {
        chronicle.history.splice(i, 1);
        removed = true;
        break;
      }
    }
    if (removed) {
      chronicle.history.forEach((rec, idx) => {
        rec.order = idx + 1;
      });
    }
    return removed;
  }

  /**
   * Archives the current phase's history snapshot and clears active phase history on phase transition.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room
   * @param {object} [metaOverride] Optional metadata captured before advancing phase.
   */
  static purgeHistory(room, metaOverride = null) {
    const chronicle = room?.state?.effectChronicle;
    if (chronicle && chronicle.history && chronicle.history.length > 0) {
      if (chronicle.phaseHistory) {
        const snapshot = new PhaseChronicleSnapshot({
          id: `phase_${Date.now()}_${chronicle.phaseHistory.length + 1}`,
          turnNumber: metaOverride?.turnNumber ?? chronicle.turnNumber ?? 1,
          turnOwnerName: metaOverride?.turnOwnerName ?? chronicle.turnOwnerName ?? "",
          phaseOwnerName: metaOverride?.phaseOwnerName ?? chronicle.phaseOwnerName ?? "",
          phaseName: metaOverride?.phaseName ?? chronicle.phaseName ?? "Phase",
        });
        chronicle.history.forEach((entry) => {
          snapshot.items.push(
            new ChronicleItem({
              id: entry.id || "",
              cardId: entry.cardId || "",
              templateId: entry.templateId || "",
              controllerId: entry.controllerId || "",
              actionType: entry.actionType || "",
              title: entry.title || "Card",
              description: entry.description || "",
              effectLabel: entry.effectLabel || "",
              resultSummary: entry.resultSummary || "",
              effectStepIndex: typeof entry.effectStepIndex === "number" ? entry.effectStepIndex : -1,
              status: entry.status || CHRONICLE_STATUS.COMPLETED,
              order: entry.order || 1,
              abilityId: entry.abilityId || "",
              isOptional: Boolean(entry.isOptional),
            })
          );
        });
        chronicle.phaseHistory.push(snapshot);
        if (chronicle.phaseHistory.length > MAX_PHASE_ARCHIVE_SNAPSHOTS) {
          chronicle.phaseHistory.splice(0, chronicle.phaseHistory.length - MAX_PHASE_ARCHIVE_SNAPSHOTS);
        }
      }
      logger.info(
        `[ChronicleHistoryService] Archiving & purging ${chronicle.history.length} items from phase history.`
      );
      chronicle.history.splice(0, chronicle.history.length);
    }
    if (room?._phaseResolvedEffects instanceof Map) {
      room._phaseResolvedEffects.clear();
    }
    if (room) {
      room._abilityGroupLastSnapshot = null;
      room._abilityGroupMovedAny = null;
      room._abilityGroupStepOutcomes = null;
    }
  }
}

module.exports = { ChronicleHistoryService };

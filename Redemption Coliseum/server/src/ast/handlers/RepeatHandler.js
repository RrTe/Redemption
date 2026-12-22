// server/src/ast/handlers/RepeatHandler.js
const { AST_ACTIONS } = require("../../../../shared/astConstants");
const { parseTargetCount } = require("../TargetCountResolver");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

// Safety cap preventing runaway loops on dynamic repeat counts.
const MAX_REPEAT_COUNT = 5;

/**
 * AST handler for `repeat` effects (REG v11.1.0 Repeat).
 * Repeats the preceding effect steps in the same special ability a locked number of times.
 * Enforces single-repeat-per-activation guard per REG to avoid infinite recursion.
 */
class RepeatHandler {
  /**
   * Executes a `repeat` AST effect step.
   *
   * @param {object} context Execution context from AstEffectRunner.
   * @returns {{
   *   success: boolean,
   *   snapshot: object|null,
   *   logEntry?: string,
   *   error?: string
   * }} Execution result.
   */
  static execute(context) {
    const {
      room,
      player,
      effect,
      item,
      sortedEffects = [],
      effectIndex = -1,
      options = {},
    } = context || {};
    if (!room?.state || !player || !effect) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const sourceCard = context.card || (item?.cardId ? room.cardLookup?.get?.(item.cardId) : null);

    // REG Repeat: "A repeat effect only activates once per activation of the special ability."
    const repeatDepth = Number(options._repeatDepth || 0);
    if (repeatDepth >= 1) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.REPEAT,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || sourceCard?.id || "",
          repeatCount: 0,
          repeatedSnapshots: [],
          skippedDueToLoopGuard: true,
        },
        logEntry: `${player.name}'s repeat effect skipped (already repeating).`,
      };
    }

    const priorSteps =
      Array.isArray(sortedEffects) && effectIndex > 0
        ? sortedEffects
            .slice(0, effectIndex)
            .filter((ef) => ef && ef.action !== AST_ACTIONS.REPEAT && !ef._isCostStep)
        : [];

    if (priorSteps.length === 0) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.REPEAT,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || sourceCard?.id || "",
          repeatCount: 0,
          repeatedSnapshots: [],
        },
        logEntry: `${player.name} has no preceding effect to repeat.`,
      };
    }

    // Lock repeat count before the first repetition (REG Repeat -> How to Play)
    const countInfo = parseTargetCount(effect.target || {}, effect.count ?? effect.times, {
      room,
      player,
      sourceCard,
      previousSnapshot: context.previousSnapshot || null,
      options,
    });
    const rawCount =
      typeof effect.times === "number" && effect.times > 0
        ? effect.times
        : typeof countInfo.maxCount === "number" && countInfo.maxCount > 0
          ? countInfo.maxCount
          : 1;
    const lockedCount = Math.min(MAX_REPEAT_COUNT, Math.max(1, Math.round(rawCount)));

    const { AstEffectRunner } = require("../AstEffectRunner");
    const repeatedSnapshots = [];
    const childLogs = [];

    for (let rep = 0; rep < lockedCount; rep++) {
      let prevSnap = context.previousSnapshot || null;
      for (let s = 0; s < priorSteps.length; s++) {
        const priorEffect = priorSteps[s];
        const res = AstEffectRunner.runSingleEffect(priorEffect, {
          ...context,
          sortedEffects: priorSteps,
          effectIndex: s,
          previousSnapshot: prevSnap,
          options: {
            ...options,
            _repeatDepth: repeatDepth + 1,
            // Pass through non-interactive mode on nested repeats if caller didn't pre-supply targets
            skipSuppressCheck: true,
          },
        });
        if (!res?.handled || res.awaitingTargetSelection || res.awaitingSpecialInitiative) {
          continue;
        }
        if (res.snapshot) {
          repeatedSnapshots.push(res.snapshot);
          prevSnap = res.snapshot;
        }
        if (res.logEntry) childLogs.push(res.logEntry);
      }
    }

    const logEntry = `${player.name} repeats ${formatCardLink(sourceCard, "card")}'s previous effect ${lockedCount} time(s).`;
    logger.info(`[RepeatHandler] ${logEntry} (${repeatedSnapshots.length} child snapshot(s))`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.REPEAT,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        repeatCount: lockedCount,
        repeatedSnapshots,
        childLogs,
      },
      logEntry,
    };
  }
}

module.exports = { RepeatHandler, MAX_REPEAT_COUNT };

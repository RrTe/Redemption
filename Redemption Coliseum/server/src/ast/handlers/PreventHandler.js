// server/src/ast/handlers/PreventHandler.js
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { PreventService } = require("../../services/PreventService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

/**
 * Handler for AST `action: "prevent"` effects (REG v11.1.0 p. 77).
 * Registers proactive ongoing prevention rules in `PreventService` that stop matching
 * abilities (or specified effect actions) from activating, respecting `cannot_be_prevented`
 * and `regardless` modifiers, with full Chronicle Undo rollback.
 */
class PreventHandler {
  /**
   * Executes a `prevent` AST effect step.
   *
   * @param {object} context Execution context.
   * @param {import('../../rooms/GameRoom').GameRoom} context.room Active game room.
   * @param {object} context.player Acting player.
   * @param {object} context.effect AST effect node.
   * @param {object} context.item Chronicle item.
   * @param {object} [context.ability] Parent AST ability node.
   * @param {object} [context.options] Optional execution options (`targetCardIds`, `selectedCardIds`).
   * @param {object} [context.previousSnapshot] Prior step snapshot for chaining.
   * @returns {{
   *   success: boolean,
   *   awaitingTargetSelection?: boolean,
   *   eligible?: object,
   *   snapshot?: object|null,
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
      ability = null,
      options = {},
      previousSnapshot = null,
    } = context;

    if (!room || !player || !effect) {
      return { success: false, snapshot: null, error: "Missing prevent context" };
    }

    const sourceCard = item?.cardId ? room.cardLookup?.get?.(item.cardId) : null;
    const targetDef = effect.target || {};
    const selectionMode = targetDef.selection_mode || AST_SELECTION_MODES.AUTOMATIC_ALL;

    let explicitTargetCardIds = null;

    if (
      selectionMode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
      selectionMode === AST_SELECTION_MODES.MANUAL_OPPONENT
    ) {
      const requestedIds = Array.isArray(options.selectedCardIds)
        ? options.selectedCardIds
        : (Array.isArray(options.targetCardIds) ? options.targetCardIds : null);

      if (!requestedIds) {
        const eligible = TargetSelectionService.resolveEligibleTargets(room, player, targetDef, {
          room,
          actingPlayer: player,
          sourceCard,
          ability,
          actionType: AST_ACTIONS.PREVENT,
          skipProtection: true,
          previousSnapshot,
        });
        if (eligible.eligibleCardIds.length === 0) {
          logger.info("[PreventHandler] No eligible targets for manual prevent selection.");
          return {
            success: true,
            snapshot: {
              action: AST_ACTIONS.PREVENT,
              timestamp: Date.now(),
              playerId: player.sessionId,
              cardId: item?.cardId || "",
              preventionEntryId: null,
              preventionEntry: null,
            },
            logEntry: `${player.name} activates prevent (no eligible targets).`,
          };
        }
        const countInfo = parseTargetCount(targetDef, effect.count);
        return {
          awaitingTargetSelection: true,
          eligible: {
            ...eligible,
            selectionMode,
            minCount: countInfo.minCount,
            maxCount: countInfo.maxCount,
            action: AST_ACTIONS.PREVENT,
          },
        };
      }

      explicitTargetCardIds = requestedIds;
    } else if (selectionMode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      explicitTargetCardIds = [sourceCard.id];
    } else if (selectionMode === AST_SELECTION_MODES.CHAINED_TARGET && previousSnapshot?.movedCards?.length > 0) {
      explicitTargetCardIds = previousSnapshot.movedCards.map((m) => m.cardId).filter(Boolean);
    }

    const entry = PreventService.registerPrevention(room, {
      effect,
      ability,
      player,
      sourceCard,
      sourceCardId: item?.cardId || sourceCard?.id || "",
      abilityId: item?.abilityId || ability?.ability_id || ability?.id || "",
      explicitTargetCardIds,
      previousSnapshot,
    });

    if (!entry) {
      return { success: false, snapshot: null, error: "Failed to register prevention" };
    }

    if (explicitTargetCardIds && explicitTargetCardIds.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: item?.cardId || "",
        targetCardIds: explicitTargetCardIds,
        action: AST_ACTIONS.PREVENT,
        durationMs: 600,
      });
    }

    const actionLabel = entry.preventedActions.length > 0
      ? entry.preventedActions.join("/")
      : "abilities";
    const sourceLabel = sourceCard ? formatCardLink(sourceCard) : player.name;
    const limitSuffix = entry.maxCount !== null ? ` (next ${entry.maxCount})` : "";

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.PREVENT,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || "",
        preventionEntryId: entry.id,
        preventionEntry: JSON.parse(JSON.stringify(entry)),
      },
      logEntry: `${sourceLabel} prevents ${actionLabel}${limitSuffix} (${entry.duration}).`,
    };
  }
}

module.exports = { PreventHandler };

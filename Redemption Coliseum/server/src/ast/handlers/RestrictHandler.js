// server/src/ast/handlers/RestrictHandler.js
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { RestrictService } = require("../../services/RestrictService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

/**
 * Handler for AST `action: "restrict"` effects (REG v11.1.0 p. 73).
 * Supports player/zone restrictions, card-type/attribute restrictions,
 * count limits, battle restrictions, and phase-skip restrictions.
 */
class RestrictHandler {
  /**
   * Executes a `restrict` AST effect step.
   *
   * @param {object} context Execution context.
   * @param {import('../../rooms/GameRoom').GameRoom} context.room Active game room.
   * @param {object} context.player Acting player.
   * @param {object} context.effect AST effect node.
   * @param {object} context.item Chronicle item.
   * @param {object} [context.ability] Parent AST ability.
   * @param {object} [context.options] Execution options (`selectedCardIds`).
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
      return { success: false, snapshot: null, error: "Missing restrict context" };
    }

    const sourceCard = item?.cardId ? room.cardLookup?.get?.(item.cardId) : null;
    const targetDef = effect.target || {};
    const selectionMode = targetDef.selection_mode || AST_SELECTION_MODES.AUTOMATIC_ALL;

    let explicitTargetCardIds = null;

    if (
      selectionMode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
      selectionMode === AST_SELECTION_MODES.MANUAL_OPPONENT
    ) {
      const eligible = TargetSelectionService.resolveEligibleTargets(room, player, targetDef, {
        sourceCard,
        item,
        actionType: AST_ACTIONS.RESTRICT,
        skipProtection: true,
        previousSnapshot,
      });

      const requestedIds = Array.isArray(options.selectedCardIds) ? options.selectedCardIds : null;
      if (!requestedIds) {
        if (eligible.cards.length === 0) {
          logger.info("[RestrictHandler] No eligible targets for manual restrict selection.");
          return {
            success: true,
            snapshot: {
              action: AST_ACTIONS.RESTRICT,
              timestamp: Date.now(),
              playerId: player.sessionId,
              cardId: item?.cardId || "",
              restrictionEntryId: null,
              restrictionEntry: null,
            },
            logEntry: `${player.name} activates restrict (no eligible targets).`,
          };
        }
        const countInfo = parseTargetCount(targetDef);
        return {
          awaitingTargetSelection: true,
          eligible: {
            ...eligible,
            selectionMode,
            minCount: countInfo.minCount,
            maxCount: countInfo.maxCount,
            action: AST_ACTIONS.RESTRICT,
          },
        };
      }

      explicitTargetCardIds = requestedIds;
    } else if (selectionMode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      explicitTargetCardIds = [sourceCard.id];
    } else if (selectionMode === AST_SELECTION_MODES.AUTOMATIC_NEXT) {
      const eligible = TargetSelectionService.resolveEligibleTargets(room, player, targetDef, {
        sourceCard,
        item,
        actionType: AST_ACTIONS.RESTRICT,
        skipProtection: true,
        previousSnapshot,
      });
      explicitTargetCardIds = eligible.cards.slice(0, 1).map((c) => c.id);
    }

    const entry = RestrictService.registerRestriction(room, {
      effect,
      ability,
      player,
      sourceCard,
      sourceCardId: item?.cardId || sourceCard?.id || "",
      abilityId: item?.abilityId || ability?.id || "",
      explicitTargetCardIds,
      previousSnapshot,
    });

    if (!entry) {
      return { success: false, snapshot: null, error: "Failed to register restriction" };
    }

    if (explicitTargetCardIds && explicitTargetCardIds.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: item?.cardId || "",
        targetCardIds: explicitTargetCardIds,
        action: AST_ACTIONS.RESTRICT,
        durationMs: 600,
      });
    }

    const actionLabel = entry.restrictedActions.length > 0
      ? entry.restrictedActions.join("/")
      : (entry.targetPhase || "action");
    const sourceLabel = sourceCard ? formatCardLink(sourceCard) : player.name;

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.RESTRICT,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || "",
        restrictionEntryId: entry.id,
        restrictionEntry: JSON.parse(JSON.stringify(entry)),
      },
      logEntry: `${sourceLabel} restricts ${actionLabel} (${entry.duration}).`,
    };
  }
}

module.exports = { RestrictHandler };

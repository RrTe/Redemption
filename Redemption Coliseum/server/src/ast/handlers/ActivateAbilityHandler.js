// server/src/ast/handlers/ActivateAbilityHandler.js
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { AbilityLookup } = require("../AbilityLookup");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

const MAX_ACTIVATE_DEPTH = 2;

/**
 * AST handler for `activate an ability` effects (REG v11.1.0 Activate).
 * Triggers a runnable special ability on the targeted card(s) with recursion guard
 * and captures all child snapshots for full Chronicle Undo / Reapply support.
 */
class ActivateAbilityHandler {
  /**
   * Executes an `activate an ability` AST effect step.
   *
   * @param {object} context Execution context from AstEffectRunner.
   * @returns {{
   *   success?: boolean,
   *   awaitingTargetSelection?: boolean,
   *   eligible?: object,
   *   snapshot?: object|null,
   *   logEntry?: string,
   *   error?: string
   * }} Execution result.
   */
  static execute(context) {
    const { room, player, effect, item, options = {}, previousSnapshot = null } = context || {};
    if (!room?.state || !player || !effect) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const sourceCard = context.card || (item?.cardId ? room.cardLookup?.get?.(item.cardId) : null);
    const depth = Number(options._activateDepth || 0);
    if (depth >= MAX_ACTIVATE_DEPTH) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.ACTIVATE_AN_ABILITY,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || sourceCard?.id || "",
          activatedCardIds: [],
          activatedSnapshots: [],
          skippedDueToLoopGuard: true,
        },
        logEntry: `${player.name}'s activate an ability stopped (max depth reached).`,
      };
    }

    const targetDef = effect.target || {};
    const resolved = this._resolveTargets(room, player, targetDef, sourceCard, options, previousSnapshot);
    if (resolved.awaitingTargetSelection) return resolved;

    if (resolved.length === 0) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.ACTIVATE_AN_ABILITY,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || sourceCard?.id || "",
          activatedCardIds: [],
          activatedSnapshots: [],
        },
        logEntry: `${player.name} finds no eligible card whose ability can be activated.`,
      };
    }

    const { AstEffectRunner } = require("../AstEffectRunner");
    const activatedCardIds = [];
    const activatedSnapshots = [];
    const logNames = [];

    for (const targetCard of resolved) {
      if (!targetCard) continue;
      const abilities = targetCard.templateId
        ? AbilityLookup.resolveAbilities(targetCard.templateId, {
            inGameType: targetCard.inGameType,
            inGameAlignment: targetCard.inGameAlignment,
            isStarCard: targetCard.IsStarCard,
            card: targetCard,
            includePassiveModifiers: false,
          })
        : [];
      const copied = Array.isArray(targetCard._copiedAbilities)
        ? targetCard._copiedAbilities.flatMap((c) => c?.abilities || [])
        : [];
      const candidates = [...(Array.isArray(abilities) ? abilities : []), ...copied].filter((ab) => {
        if (!ab || !Array.isArray(ab.effects) || ab.effects.length === 0) return false;
        // Avoid self-referential infinite activation of the exact same ability
        if (targetCard.id === sourceCard?.id && ab.ability_id && ab.ability_id === context.ability?.ability_id) {
          return false;
        }
        return true;
      });

      const chosen =
        (options.abilityId && candidates.find((ab) => ab.ability_id === options.abilityId)) ||
        candidates[0];
      if (!chosen) continue;

      const runRes = AstEffectRunner.runAbility(chosen, {
        ...context,
        card: targetCard,
        item: { ...(item || {}), cardId: targetCard.id },
        options: {
          ...options,
          targetCardIds: undefined,
          _activateDepth: depth + 1,
          skipSuppressionCheck: true,
        },
      });
      if (Array.isArray(runRes?.snapshots)) {
        activatedSnapshots.push(...runRes.snapshots);
      }
      activatedCardIds.push(targetCard.id);
      logNames.push(formatCardLink(targetCard));
    }

    if (sourceCard?.id && activatedCardIds.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: activatedCardIds,
        action: AST_ACTIONS.ACTIVATE_AN_ABILITY,
        durationMs: 500,
      });
    }

    const logEntry =
      activatedCardIds.length === 0
        ? `${player.name} finds no activatable ability on the target(s).`
        : `${player.name} activates the ability of ${logNames.join(", ")}.`;
    logger.info(`[ActivateAbilityHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.ACTIVATE_AN_ABILITY,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        activatedCardIds,
        activatedSnapshots,
      },
      logEntry,
    };
  }

  /** @private */
  static _resolveTargets(room, actingPlayer, targetDef, sourceCard, options, previousSnapshot) {
    const selectionMode = targetDef.selection_mode || AST_SELECTION_MODES.MANUAL_CONTROLLER;
    const isManual =
      selectionMode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
      selectionMode === AST_SELECTION_MODES.MANUAL_OPPONENT;

    if (selectionMode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      return [sourceCard];
    }

    if (Array.isArray(options.targetCardIds) && options.targetCardIds.length > 0) {
      return options.targetCardIds.map((id) => room.cardLookup?.get?.(id)).filter(Boolean);
    }

    if (selectionMode === AST_SELECTION_MODES.CHAINED_TARGET && previousSnapshot?.movedCards?.length > 0) {
      return previousSnapshot.movedCards
        .map((m) => room.cardLookup?.get?.(m.cardId))
        .filter(Boolean);
    }

    const eligible = TargetSelectionService.resolveEligibleTargets(room, actingPlayer, targetDef, {
      room,
      actingPlayer,
      sourceCard,
      actionType: AST_ACTIONS.ACTIVATE_AN_ABILITY,
      previousSnapshot,
    });
    const eligibleIds = eligible.eligibleCardIds || [];

    if (isManual && eligibleIds.length > 0) {
      const countInfo = parseTargetCount(targetDef, undefined, {
        room,
        player: actingPlayer,
        sourceCard,
        eligibleCount: eligibleIds.length,
        options,
      });
      return {
        awaitingTargetSelection: true,
        eligible: {
          ...eligible,
          selectionMode,
          minTargets: countInfo.minCount,
          maxTargets: countInfo.maxCount,
          minCount: countInfo.minCount,
          maxCount: countInfo.maxCount,
          action: AST_ACTIONS.ACTIVATE_AN_ABILITY,
        },
      };
    }

    const countInfo = parseTargetCount(targetDef, undefined, {
      room,
      player: actingPlayer,
      sourceCard,
      eligibleCount: eligibleIds.length,
      options,
    });
    const maxCount = countInfo.isAll ? eligibleIds.length : countInfo.maxCount;
    return eligibleIds
      .slice(0, Math.max(0, maxCount))
      .map((id) => room.cardLookup?.get?.(id))
      .filter(Boolean);
  }
}

module.exports = { ActivateAbilityHandler };

// server/src/ast/handlers/RedirectHandler.js
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { BattleCalculator } = require("../../../../shared/BattleCalculator");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

function addCounterDelta(card, key, delta) {
  if (!card || !card.counters || !delta) return null;
  const isMap = typeof card.counters.get === "function";
  const prev = Number(isMap ? card.counters.get(key) || 0 : card.counters[key] || 0);
  const next = prev + delta;
  if (isMap) card.counters.set(key, next);
  else card.counters[key] = next;
  return { prev, next };
}

/**
 * AST handler for `redirect` effects (REG v11.1.0 Redirect).
 * Supports both official modes:
 * 1. Ability redirect: transfers controller/target override on a pending Chronicle item.
 * 2. Strength/Toughness redirect: shifts effective strength/toughness from target battle
 *    card(s) onto the redirecting card via reversible counter modifications.
 */
class RedirectHandler {
  /**
   * Executes a `redirect` AST effect step.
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
    const targetDef = effect.target || {};
    const duration = String(effect.duration || "until_end_of_phase").toLowerCase().trim() || "until_end_of_phase";

    // Mode 1: Redirect pending/interrupted Chronicle ability
    const pendingItem = this._findPendingRedirectableItem(room, item, targetDef, options);
    if (pendingItem && (targetDef.targets_abilities || options.redirectMode === "ability")) {
      const prevRedirectedBy = pendingItem._redirectedByPlayerId || "";
      const prevRedirectedTargets = Array.isArray(pendingItem._redirectedTargetIds)
        ? [...pendingItem._redirectedTargetIds]
        : null;
      const nextRedirectedTargets = Array.isArray(options.redirectTargetCardIds)
        ? [...options.redirectTargetCardIds]
        : prevRedirectedTargets;

      pendingItem._redirectedByPlayerId = player.sessionId;
      if (nextRedirectedTargets) {
        pendingItem._redirectedTargetIds = nextRedirectedTargets;
      }

      const logEntry = `${player.name} redirects pending ability '${pendingItem.abilityId || pendingItem.id}'.`;
      logger.info(`[RedirectHandler] ${logEntry}`);

      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.REDIRECT,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || sourceCard?.id || "",
          duration,
          redirectRecord: {
            itemId: pendingItem.id,
            prevRedirectedBy,
            newRedirectedBy: player.sessionId,
            prevRedirectedTargets,
            newRedirectedTargets: nextRedirectedTargets ? [...nextRedirectedTargets] : null,
          },
        },
        logEntry,
      };
    }

    // Mode 2: Redirect strength/toughness between cards in battle
    const resolved = this._resolveTargets(room, player, targetDef, sourceCard, options, previousSnapshot);
    if (resolved.awaitingTargetSelection) return resolved;

    const modifications = [];
    const affectedIds = [];
    const receiverCard =
      (options.receiverCardId && room.cardLookup?.get?.(options.receiverCardId)) ||
      sourceCard ||
      null;

    for (const target of resolved) {
      if (!target || !receiverCard || target.id === receiverCard.id) continue;
      const stats = BattleCalculator.getCardStats(target);
      const sAmt = typeof effect.strength_mod === "number" ? Math.abs(effect.strength_mod) : stats.strength;
      const tAmt = typeof effect.toughness_mod === "number" ? Math.abs(effect.toughness_mod) : stats.toughness;
      if (sAmt === 0 && tAmt === 0) continue;

      const tStr = addCounterDelta(target, "strength_mod", -sAmt);
      const tTgh = addCounterDelta(target, "toughness_mod", -tAmt);
      modifications.push({
        cardId: target.id,
        strengthDelta: -sAmt,
        toughnessDelta: -tAmt,
        prevStrengthMod: tStr ? tStr.prev : 0,
        prevToughnessMod: tTgh ? tTgh.prev : 0,
      });

      const rStr = addCounterDelta(receiverCard, "strength_mod", sAmt);
      const rTgh = addCounterDelta(receiverCard, "toughness_mod", tAmt);
      modifications.push({
        cardId: receiverCard.id,
        strengthDelta: sAmt,
        toughnessDelta: tAmt,
        prevStrengthMod: rStr ? rStr.prev : 0,
        prevToughnessMod: rTgh ? rTgh.prev : 0,
      });

      affectedIds.push(target.id);
    }

    if (sourceCard?.id && affectedIds.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: affectedIds,
        action: AST_ACTIONS.REDIRECT,
        durationMs: 500,
      });
    }

    if (modifications.length > 0) {
      BattleService.recalculate(room);
    }

    const logEntry =
      affectedIds.length === 0
        ? `${player.name}'s redirect effect has no eligible targets.`
        : `${player.name} redirects stats from ${
            affectedIds.length === 1
              ? formatCardLink(room.cardLookup?.get?.(affectedIds[0]), "card")
              : `${affectedIds.length} card(s)`
          } to ${formatCardLink(receiverCard, "card")}.`;
    logger.info(`[RedirectHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.REDIRECT,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        duration,
        modifications,
      },
      logEntry,
    };
  }

  /** @private */
  static _findPendingRedirectableItem(room, currentItem, targetDef, options) {
    const items = room.state?.effectChronicle?.items;
    if (!items || items.length === 0) return null;
    if (options.targetItemId) {
      return items.find((it) => it && it.id === options.targetItemId) || null;
    }
    if (targetDef.targets_abilities) {
      return (
        items.find((it) => it && it.id !== currentItem?.id && (it.status === "interrupted" || it.status === "pending")) ||
        null
      );
    }
    return null;
  }

  /** @private */
  static _resolveTargets(room, actingPlayer, targetDef, sourceCard, options, previousSnapshot) {
    const selectionMode = targetDef.selection_mode || AST_SELECTION_MODES.MANUAL_CONTROLLER;
    const isManual =
      selectionMode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
      selectionMode === AST_SELECTION_MODES.MANUAL_OPPONENT;

    if (Array.isArray(options.targetCardIds) && options.targetCardIds.length > 0) {
      return options.targetCardIds.map((id) => room.cardLookup?.get?.(id)).filter(Boolean);
    }

    if (selectionMode === AST_SELECTION_MODES.CHAINED_TARGET && previousSnapshot?.movedCards?.length > 0) {
      return previousSnapshot.movedCards
        .map((m) => room.cardLookup?.get?.(m.cardId))
        .filter(Boolean);
    }

    const battleTargetDef = {
      ...targetDef,
      scope: Array.isArray(targetDef.scope) && targetDef.scope.length > 0 ? targetDef.scope : [ZONES.BATTLEFIELD],
    };
    const eligible = TargetSelectionService.resolveEligibleTargets(room, actingPlayer, battleTargetDef, {
      room,
      actingPlayer,
      sourceCard,
      actionType: AST_ACTIONS.REDIRECT,
      previousSnapshot,
    });
    const eligibleIds = (eligible.eligibleCardIds || []).filter((id) => id !== sourceCard?.id);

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
          eligibleCardIds: eligibleIds,
          selectionMode,
          minTargets: countInfo.minCount,
          maxTargets: countInfo.maxCount,
          minCount: countInfo.minCount,
          maxCount: countInfo.maxCount,
          action: AST_ACTIONS.REDIRECT,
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

module.exports = { RedirectHandler };

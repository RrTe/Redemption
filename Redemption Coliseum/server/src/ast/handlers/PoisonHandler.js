// server/src/ast/handlers/PoisonHandler.js
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { ZONES } = require("../../../../shared/zones");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const cardService = require("../../services/cardService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

function resolvePoisonCounterAmount(effect) {
  const raw =
    effect?.value ??
    effect?.amount ??
    effect?.turns ??
    effect?.duration_turns ??
    effect?.counters;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(0, Math.round(raw));
  }
  return 1;
}

function isProtectedFromPoison(room, sourceCard, targetCard, effect) {
  if (!targetCard) return true;
  if (targetCard.isProtected || targetCard.isImmune) return true;
  try {
    const check = ProtectionService.checkProtection(targetCard, {
      room,
      sourceCard,
      actionType: AST_ACTIONS.POISON,
      effect,
    });
    if (check && check.protected) return true;
  } catch (_e) {}
  return false;
}

/**
 * AST handler for `poison` effects (REG v11.1.0 p. 76-77).
 * Applies the specified number of poison counters to eligible targets;
 * if set to `0` on a non-protected target, immediately discards it.
 * During Upkeep (`MatchService.handleUpkeepPhase`), expiring the final poison counter
 * automatically discards the affected character unless protected/immune.
 */
class PoisonHandler {
  /**
   * Executes a `poison` AST effect step.
   *
   * @param {object} context Execution context from AstEffectRunner.
   * @returns {{
   *   success?: boolean,
   *   awaitingTargetSelection?: boolean,
   *   eligible?: object,
   *   snapshot?: object|null,
   *   logEntry?: string,
   *   error?: string
   * }}
   */
  static execute(context) {
    const { room, player, effect, item, options = {} } = context || {};
    if (!room?.state || !player || !effect) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const sourceCard = context.card || (item?.cardId ? room.cardLookup?.get?.(item.cardId) : null);
    const targetDef = effect.target || {};
    const selectionMode = targetDef.selection_mode || AST_SELECTION_MODES.AUTOMATIC_ALL;
    const isManual =
      selectionMode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
      selectionMode === AST_SELECTION_MODES.MANUAL_OPPONENT;

    let targets = [];
    if (Array.isArray(options.targetCardIds) && options.targetCardIds.length > 0) {
      targets = options.targetCardIds
        .map((id) => room.cardLookup?.get?.(id))
        .filter(Boolean);
    } else {
      const eligible = TargetSelectionService.resolveEligibleTargets(room, player, targetDef, {
        room,
        actingPlayer: player,
        sourceCard,
        actionType: AST_ACTIONS.POISON,
      });
      const eligibleIds = eligible.eligibleCardIds || [];
      if (isManual && eligibleIds.length > 0) {
        const countInfo = parseTargetCount(targetDef, undefined, {
          room,
          player,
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
            action: AST_ACTIONS.POISON,
          },
        };
      }
      const countInfo = parseTargetCount(targetDef, undefined, {
        room,
        player,
        sourceCard,
        eligibleCount: eligibleIds.length,
        options,
      });
      const limit = countInfo.isAll ? eligibleIds.length : countInfo.maxCount;
      targets = eligibleIds
        .slice(0, Math.max(0, limit))
        .map((id) => room.cardLookup?.get?.(id))
        .filter(Boolean);
    }

    const amount = resolvePoisonCounterAmount(effect);
    const poisonChanges = [];
    const movedCards = [];
    const affectedIds = [];
    let battlefieldAffected = false;

    for (const target of targets) {
      if (!target || isProtectedFromPoison(room, sourceCard, target, effect)) continue;
      if (!target.counters) continue;

      const prevVal = Number(target.counters.get?.("poison") || 0);
      const prevIsPoisoned = Boolean(target.isPoisoned);
      if (amount <= 0) {
        target.counters.delete("poison");
        target.isPoisoned = false;
        poisonChanges.push({ cardId: target.id, previousValue: prevVal, newValue: 0, prevIsPoisoned, newIsPoisoned: false });
        affectedIds.push(target.id);

        const fromZone = target.zone;
        const owner = room.state.players?.get?.(target.controllerId || target.originalOwnerId) || player;
        if (fromZone && fromZone !== ZONES.DISCARD && owner) {
          const moveRes = cardService.moveCard(
            owner,
            room.state,
            room.cardLookup,
            fromZone,
            ZONES.DISCARD,
            target.id,
            1,
            { targetPlayerId: target.originalOwnerId || owner.sessionId },
            "",
            "",
            { isAbilityAction: true },
          );
          if (moveRes?.movedCards?.length) {
            movedCards.push({
              cardId: target.id,
              fromZone,
              toZone: ZONES.DISCARD,
              ownerId: owner.sessionId,
              previousControllerId: target.controllerId,
            });
            if (fromZone === ZONES.BATTLEFIELD) battlefieldAffected = true;
          }
        }
      } else {
        target.counters.set("poison", amount);
        target.isPoisoned = true;
        poisonChanges.push({ cardId: target.id, previousValue: prevVal, newValue: amount, prevIsPoisoned, newIsPoisoned: true });
        affectedIds.push(target.id);
      }
    }

    if (sourceCard?.id && affectedIds.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: affectedIds,
        action: AST_ACTIONS.POISON,
        durationMs: 500,
      });
    }

    if (battlefieldAffected) {
      BattleService.recalculate(room);
    }

    const logEntry =
      affectedIds.length === 0
        ? `${player.name}'s poison effect has no eligible targets.`
        : amount <= 0
          ? `${player.name} poisons and discards ${affectedIds.length} card(s).`
          : `${player.name} places ${amount} poison counter(s) on ${
              affectedIds.length === 1
                ? formatCardLink(room.cardLookup?.get?.(affectedIds[0]), "card")
                : `${affectedIds.length} card(s)`
            }.`;
    logger.info(`[PoisonHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.POISON,
        playerId: player.sessionId,
        poisonChanges,
        movedCards,
      },
      logEntry,
    };
  }
}

module.exports = { PoisonHandler };

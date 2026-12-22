// server/src/ast/handlers/DiseaseHandler.js
const { AST_ACTIONS, AST_SELECTION_MODES, AST_TRIGGER_EVENTS } = require("../../../../shared/astConstants");
const { ZONES } = require("../../../../shared/zones");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
const cardService = require("../../services/cardService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

function resolveDiseaseCounterAmount(effect) {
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

function isProtectedFromDisease(room, sourceCard, targetCard, effect) {
  if (!targetCard) return true;
  if (targetCard.isProtected || targetCard.isImmune) return true;
  try {
    const check = ProtectionService.checkProtection(targetCard, {
      room,
      sourceCard,
      actionType: AST_ACTIONS.DISEASE,
      effect,
    });
    if (check && check.protected) return true;
  } catch (_e) {}
  return false;
}

/**
 * AST handler for `disease` effects (REG v11.1.0 p. 62-63 / Poison and Disease).
 * Applies disease counters and `isDiseased` state to eligible targets;
 * if set to `0` on a non-protected target, immediately discards it.
 * During Upkeep (`MatchService.handleUpkeepPhase`), expiring the final disease counter
 * automatically discards the affected character unless protected/immune.
 */
class DiseaseHandler {
  /**
   * Executes a `disease` AST effect step.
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
    const { room, player, effect, item, options = {}, previousSnapshot = null } = context || {};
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
    if (selectionMode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) targets = [sourceCard];
    } else if (Array.isArray(options.targetCardIds) && options.targetCardIds.length > 0) {
      targets = options.targetCardIds.map((id) => room.cardLookup?.get?.(id)).filter(Boolean);
    } else if (selectionMode === AST_SELECTION_MODES.CHAINED_TARGET && previousSnapshot?.movedCards?.length > 0) {
      targets = previousSnapshot.movedCards.map((m) => room.cardLookup?.get?.(m.cardId)).filter(Boolean);
    } else {
      const eligible = TargetSelectionService.resolveEligibleTargets(room, player, targetDef, {
        room,
        actingPlayer: player,
        sourceCard,
        actionType: AST_ACTIONS.DISEASE,
        previousSnapshot,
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
            action: AST_ACTIONS.DISEASE,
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
      const maxCount = countInfo.isAll ? eligibleIds.length : countInfo.maxCount;
      targets = eligibleIds
        .slice(0, Math.max(0, maxCount))
        .map((id) => room.cardLookup?.get?.(id))
        .filter(Boolean);
    }

    const amount = resolveDiseaseCounterAmount(effect);
    const diseaseChanges = [];
    const movedCards = [];
    const affectedIds = [];
    let battlefieldAffected = false;

    for (const target of targets) {
      if (!target || isProtectedFromDisease(room, sourceCard, target, effect)) continue;
      if (!target.counters) continue;

      const isMap = typeof target.counters.get === "function";
      const prevVal = Number(isMap ? target.counters.get("disease") || 0 : target.counters.disease || 0);
      const prevIsDiseased = Boolean(target.isDiseased);

      if (amount <= 0) {
        if (isMap) target.counters.delete("disease");
        else delete target.counters.disease;
        target.isDiseased = false;
        diseaseChanges.push({
          cardId: target.id,
          previousValue: prevVal,
          newValue: 0,
          prevIsDiseased,
          newIsDiseased: false,
        });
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
            { isAbilityAction: true }
          );
          if (moveRes?.movedCards?.length) {
            movedCards.push({
              cardId: target.id,
              name: target.Name,
              fromZone,
              toZone: ZONES.DISCARD,
              ownerId: owner.sessionId,
              previousControllerId: target.controllerId,
            });
            if (fromZone === ZONES.BATTLEFIELD) battlefieldAffected = true;
          }
        }
      } else {
        if (isMap) target.counters.set("disease", amount);
        else target.counters.disease = amount;
        target.isDiseased = true;
        diseaseChanges.push({
          cardId: target.id,
          previousValue: prevVal,
          newValue: amount,
          prevIsDiseased,
          newIsDiseased: true,
        });
        affectedIds.push(target.id);
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_DISEASED, {
          subjectCard: target,
          triggerSourceCard: sourceCard || null,
          extraSourceCards: [target],
        });
      }
    }

    if (sourceCard?.id && affectedIds.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: affectedIds,
        action: AST_ACTIONS.DISEASE,
        durationMs: 500,
      });
    }

    if (battlefieldAffected) {
      BattleService.recalculate(room);
    }

    const logEntry =
      affectedIds.length === 0
        ? `${player.name}'s disease effect has no eligible targets.`
        : amount <= 0
          ? `${player.name} diseases and discards ${affectedIds.length} card(s).`
          : `${player.name} places ${amount} disease counter(s) on ${
              affectedIds.length === 1
                ? formatCardLink(room.cardLookup?.get?.(affectedIds[0]), "card")
                : `${affectedIds.length} card(s)`
            }.`;
    logger.info(`[DiseaseHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.DISEASE,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        diseaseChanges,
        movedCards,
      },
      logEntry,
    };
  }
}

module.exports = { DiseaseHandler };

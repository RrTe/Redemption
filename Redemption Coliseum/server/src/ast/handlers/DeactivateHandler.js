// server/src/ast/handlers/DeactivateHandler.js
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SELECTION_MODES, AST_TRIGGER_EVENTS } = require("../../../../shared/astConstants");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { StaticAbilityService } = require("../../services/StaticAbilityService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

/**
 * AST handler for `deactivate` effects (REG v11.1.0 p. 36 / Activate).
 * Turns active face-up Artifacts/Covenants/Curses face-down in their owner's Artifact pile
 * and deactivates any active continuous static abilities on those cards.
 * Reuses `deactivatedArtifacts` snapshot field already handled by `EffectMutationReverser`.
 */
class DeactivateHandler {
  /**
   * Executes a `deactivate` AST effect step.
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
    const resolved = this._resolveTargets(room, player, targetDef, sourceCard, options, previousSnapshot);
    if (resolved.awaitingTargetSelection) return resolved;

    const deactivatedArtifacts = [];
    const movedCards = [];
    const affectedCards = [];

    for (const target of resolved) {
      if (!target) continue;
      if (
        sourceCard &&
        target.controllerId !== player.sessionId &&
        ProtectionService.isProtected(target, sourceCard, AST_ACTIONS.DEACTIVATE, { room, actorCard: sourceCard })
      ) {
        continue;
      }

      const prevIsFaceUp = Boolean(target.isFaceUp);
      const prevIsFaceDown = Boolean(target.isFaceDown);
      let liveCard = target;

      if (target.zone !== ZONES.ARTIFACT) {
        const ownerId = target.originalOwnerId || target.ownerId || target.controllerId || player.sessionId;
        const owner = room.state.players?.get?.(ownerId) || player;
        const fromZone = target.zone;
        const coll = getZoneCollection(owner, room.state, fromZone);
        const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === target.id) : -1;
        const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(target, fromZone, owner, fromIndex);

        const moveRes = moveCard(
          owner,
          room.state,
          room.cardLookup,
          fromZone,
          ZONES.ARTIFACT,
          target.id,
          1,
          { targetPlayerId: owner.sessionId },
          "",
          "",
          { isAbilityAction: true }
        );
        const moved = moveRes?.movedCards?.[0];
        if (moved) {
          liveCard = moved;
          movedCards.push({
            cardId: moved.id,
            name: moved.Name,
            fromZone,
            toZone: ZONES.ARTIFACT,
            ownerId: owner.sessionId,
            previousControllerId: target.controllerId || ownerId,
            fromIndex,
            cardSnapshot,
          });
        }
      }

      liveCard.isFaceUp = false;
      liveCard.isFaceDown = true;
      StaticAbilityService.deactivateForCard(room, liveCard);

      deactivatedArtifacts.push({
        cardId: liveCard.id,
        prevIsFaceUp,
        prevIsFaceDown,
        _reapplyIsFaceUp: false,
        _reapplyIsFaceDown: true,
      });
      affectedCards.push(liveCard);
    }

    if (sourceCard?.id && affectedCards.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: affectedCards.map((c) => c.id),
        action: AST_ACTIONS.DEACTIVATE,
        durationMs: 500,
      });
    }

    if (affectedCards.length > 0) {
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_DEACTIVATE, {
        subjectCards: affectedCards,
        sourceCard,
      });
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_DEACTIVATED, {
        subjectCards: affectedCards,
        sourceCard,
      });
    }

    const logEntry =
      affectedCards.length === 0
        ? `${player.name} finds no active Artifact to deactivate.`
        : `${player.name} deactivates ${
            affectedCards.length === 1
              ? formatCardLink(affectedCards[0])
              : `${affectedCards.length} Artifact(s)`
          }.`;
    logger.info(`[DeactivateHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.DEACTIVATE,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        deactivatedArtifacts,
        movedCards,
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
      actionType: AST_ACTIONS.DEACTIVATE,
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
          action: AST_ACTIONS.DEACTIVATE,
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

module.exports = { DeactivateHandler };

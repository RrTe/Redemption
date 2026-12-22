// server/src/ast/handlers/TransferHandler.js
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SCOPES, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

function resolveOpponentPlayer(room, actingPlayer) {
  if (!room?.state?.players || typeof room.state.players.forEach !== "function") return null;
  let opp = null;
  room.state.players.forEach((p, id) => {
    if (!opp && id !== actingPlayer?.sessionId) opp = p;
  });
  return opp;
}

function resolveTransferZone(effect) {
  const raw = String(effect?.destination || "").toLowerCase().trim();
  if (raw === AST_SCOPES.TERRITORY || raw === AST_SCOPES.IN_PLAY) return ZONES.TERRITORY;
  if (raw === AST_SCOPES.SET_ASIDE) return ZONES.SET_ASIDE;
  // REG Transfer: default destination is an opponent's Land of Bondage.
  return ZONES.LAND_OF_BONDAGE;
}

/**
 * AST handler for `transfer` effects (REG v11.1.0 Transfer).
 * Moves captured character(s) to an opponent's territory / Land of Bondage and transfers
 * permanent control to the receiving player. Also supports re-attaching an attached card
 * onto a new host card when `options.newHostCardId` is provided.
 */
class TransferHandler {
  /**
   * Executes a `transfer` AST effect step.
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

    const opponent =
      (options.recipientPlayerId && room.state.players?.get?.(options.recipientPlayerId)) ||
      resolveOpponentPlayer(room, player) ||
      player;
    const toZone = resolveTransferZone(effect);
    const newHostCard = options.newHostCardId ? room.cardLookup?.get?.(options.newHostCardId) : null;

    const movedCards = [];
    const attachmentChanges = [];
    const captureStateChanges = [];

    for (const target of resolved) {
      if (!target) continue;
      if (
        sourceCard &&
        target.controllerId !== player.sessionId &&
        ProtectionService.isProtected(target, sourceCard, AST_ACTIONS.TRANSFER, { room, actorCard: sourceCard })
      ) {
        continue;
      }

      // Attached-card transfer mode (re-hosting an Enhancement / Artifact / Lost Soul)
      if (newHostCard && !target.isCaptured && target.attachedTo) {
        const prevAttachedTo = target.attachedTo;
        target.attachedTo = newHostCard.id;
        attachmentChanges.push({
          cardId: target.id,
          prevAttachedTo,
          _reapplyAttachedTo: newHostCard.id,
        });
        continue;
      }

      // Official REG Transfer mode: move captured character to opponent's LoB/Territory and transfer control
      const fromZone = target.zone;
      const previousControllerId = target.controllerId || target.originalOwnerId || player.sessionId;
      const prevOwner = room.state.players?.get?.(previousControllerId) || player;
      const coll = getZoneCollection(prevOwner, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === target.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(target, fromZone, prevOwner, fromIndex);

      const moveRes = moveCard(
        opponent,
        room.state,
        room.cardLookup,
        fromZone,
        toZone,
        target.id,
        1,
        { targetPlayerId: opponent.sessionId },
        target.inGameType || "",
        target.inGameAlignment || "",
        { isAbilityAction: true }
      );
      const moved = moveRes?.movedCards?.[0] || moveRes?.divertedCards?.[0];
      if (!moved) continue;

      moved.controllerId = opponent.sessionId;
      if (toZone === ZONES.LAND_OF_BONDAGE) {
        const prevIsCaptured = Boolean(moved.isCaptured);
        moved.isCaptured = true;
        captureStateChanges.push({
          cardId: moved.id,
          prevIsCaptured,
          newIsCaptured: true,
        });
      }

      movedCards.push({
        cardId: moved.id,
        name: moved.Name,
        fromZone,
        toZone: moved.zone || toZone,
        ownerId: opponent.sessionId,
        previousControllerId,
        fromIndex,
        cardSnapshot,
      });
    }

    if (sourceCard?.id && (movedCards.length > 0 || attachmentChanges.length > 0)) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: [
          ...movedCards.map((m) => m.cardId),
          ...attachmentChanges.map((a) => a.cardId),
        ],
        action: AST_ACTIONS.TRANSFER,
        durationMs: 500,
      });
    }

    const logEntry =
      movedCards.length === 0 && attachmentChanges.length === 0
        ? `${player.name} finds no eligible targets to transfer.`
        : attachmentChanges.length > 0 && movedCards.length === 0
          ? `${player.name} transfers ${attachmentChanges.length} attached card(s) to ${formatCardLink(newHostCard)}.`
          : `${player.name} transfers ${movedCards.length} captured card(s) to ${opponent.name}'s ${toZone}.`;
    logger.info(`[TransferHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.TRANSFER,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        movedCards,
        attachmentChanges,
        captureStateChanges,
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
      actionType: AST_ACTIONS.TRANSFER,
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
          action: AST_ACTIONS.TRANSFER,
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

module.exports = { TransferHandler };

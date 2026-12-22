// server/src/ast/handlers/HoldHandler.js
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SCOPES, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

/**
 * AST handler for `hold` effects (REG v11.1.0 Hold).
 * Attaches/holds qualifying card(s) on or under the holding card via `heldBy` + `attachedTo`,
 * ensuring `AttachedCardService` and `ReleaseHandler` automatically free held cards
 * when the holding card leaves play or is targeted by a Release effect.
 */
class HoldHandler {
  /**
   * Executes a `hold` AST effect step.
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
    if (!sourceCard) {
      return { success: false, snapshot: null, error: "Missing holding source card" };
    }

    const targetDef = effect.target || {};
    const resolved = this._resolveTargets(room, player, targetDef, sourceCard, options, previousSnapshot);
    if (resolved.awaitingTargetSelection) return resolved;

    const holdFaceDown = Boolean(effect.face_down);
    const destScope = String(effect.destination || "").toLowerCase().trim();
    const targetZone =
      destScope === AST_SCOPES.TERRITORY
        ? ZONES.TERRITORY
        : destScope === AST_SCOPES.SET_ASIDE
          ? ZONES.SET_ASIDE
          : sourceCard.zone === ZONES.SET_ASIDE
            ? ZONES.SET_ASIDE
            : ZONES.TERRITORY;

    const movedCards = [];
    const holdChanges = [];
    let battlefieldAffected = false;

    for (const target of resolved) {
      if (!target || target.id === sourceCard.id) continue;
      if (
        target.controllerId !== player.sessionId &&
        ProtectionService.isProtected(target, sourceCard, AST_ACTIONS.HOLD, { room, actorCard: sourceCard })
      ) {
        continue;
      }

      const fromZone = target.zone;
      const prevCtrlId = target.controllerId || target.originalOwnerId || target.ownerId || player.sessionId;
      const prevCtrl = room.state.players?.get?.(prevCtrlId) || player;
      const coll = getZoneCollection(prevCtrl, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === target.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(target, fromZone, prevCtrl, fromIndex);

      let liveCard = target;
      if (fromZone !== targetZone && fromZone !== ZONES.TERRITORY) {
        const moveRes = moveCard(
          player,
          room.state,
          room.cardLookup,
          fromZone,
          targetZone,
          target.id,
          1,
          { targetPlayerId: player.sessionId },
          target.inGameType || "",
          target.inGameAlignment || "",
          { isAbilityAction: true, isAttachedFollow: true }
        );
        const moved = moveRes?.movedCards?.[0];
        if (moved) {
          liveCard = moved;
          if (fromZone === ZONES.BATTLEFIELD || targetZone === ZONES.BATTLEFIELD) {
            battlefieldAffected = true;
          }
          movedCards.push({
            cardId: moved.id,
            name: moved.Name,
            fromZone,
            toZone: targetZone,
            ownerId: player.sessionId,
            previousControllerId: prevCtrlId,
            fromIndex,
            cardSnapshot,
          });
        }
      }

      const prevHeldBy = liveCard.heldBy ?? null;
      const prevAttachedTo = liveCard.attachedTo ?? null;
      const prevIsHeld = Boolean(liveCard.isHeld);
      const prevIsFaceDown = Boolean(liveCard.isFaceDown);
      const prevIsFaceUp = liveCard.isFaceUp !== false;

      liveCard.heldBy = sourceCard.id;
      liveCard.attachedTo = sourceCard.id;
      liveCard.isHeld = true;
      if (holdFaceDown) {
        liveCard.isFaceDown = true;
        liveCard.isFaceUp = false;
      }

      holdChanges.push({
        cardId: liveCard.id,
        prevHeldBy,
        newHeldBy: sourceCard.id,
        prevAttachedTo,
        newAttachedTo: sourceCard.id,
        prevIsHeld,
        newIsHeld: true,
        prevIsFaceDown,
        newIsFaceDown: Boolean(liveCard.isFaceDown),
        prevIsFaceUp,
        newIsFaceUp: Boolean(liveCard.isFaceUp),
      });
    }

    if (holdChanges.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: holdChanges.map((h) => h.cardId),
        action: AST_ACTIONS.HOLD,
        durationMs: 500,
      });
    }

    if (battlefieldAffected) {
      BattleService.recalculate(room);
    }

    const logEntry =
      holdChanges.length === 0
        ? `${player.name}'s hold effect has no eligible targets.`
        : `${player.name}'s ${formatCardLink(sourceCard)} holds ${holdChanges.length} card(s).`;
    logger.info(`[HoldHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.HOLD,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard.id,
        movedCards,
        holdChanges,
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
      actionType: AST_ACTIONS.HOLD,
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
          action: AST_ACTIONS.HOLD,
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

module.exports = { HoldHandler };

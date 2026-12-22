// server/src/ast/handlers/TossHandler.js
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { BattleCalculator } = require("../../../../shared/BattleCalculator");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

function addCounterDelta(card, key, delta) {
  if (!card || !card.counters || !delta) return 0;
  const isMap = typeof card.counters.get === "function";
  const prev = Number(isMap ? card.counters.get(key) || 0 : card.counters[key] || 0);
  const next = prev + delta;
  if (isMap) card.counters.set(key, next);
  else card.counters[key] = next;
  return prev;
}

/**
 * AST handler for `toss` effects (REG v11.1.0 Toss).
 * Discards the targeted Enhancement(s) and decreases an opposing character in battle
 * by X/X where X is the face-value strength of the tossed Enhancement.
 * Negating/undoing returns tossed cards to their previous zones and reverts stat decreases.
 */
class TossHandler {
  /**
   * Executes a `toss` AST effect step.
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

    const movedCards = [];
    const modifications = [];
    let totalStrengthTossed = 0;

    for (const target of resolved) {
      if (!target) continue;
      if (
        sourceCard &&
        target.controllerId !== player.sessionId &&
        ProtectionService.isProtected(target, sourceCard, AST_ACTIONS.TOSS, { room, actorCard: sourceCard })
      ) {
        continue;
      }

      // REG Toss: X is the strength of the discarded Enhancement at face value.
      const faceStrength = BattleCalculator.parseStat(target.Strength);
      totalStrengthTossed += faceStrength;

      const fromZone = target.zone;
      const ownerId = target.originalOwnerId || target.ownerId || target.controllerId || player.sessionId;
      const owner = room.state.players?.get?.(ownerId) || player;
      const prevCtrlId = target.controllerId || ownerId;
      const prevCtrl = room.state.players?.get?.(prevCtrlId) || owner;
      const coll = getZoneCollection(prevCtrl, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === target.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(target, fromZone, prevCtrl, fromIndex);

      if (fromZone !== ZONES.DISCARD) {
        const moveRes = moveCard(
          owner,
          room.state,
          room.cardLookup,
          fromZone,
          ZONES.DISCARD,
          target.id,
          1,
          { targetPlayerId: owner.sessionId },
          "",
          "",
          { isAbilityAction: true }
        );
        const moved = moveRes?.movedCards?.[0] || moveRes?.divertedCards?.[0];
        if (moved) {
          movedCards.push({
            cardId: moved.id,
            name: moved.Name,
            fromZone,
            toZone: moved.zone || ZONES.DISCARD,
            ownerId: owner.sessionId,
            previousControllerId: prevCtrlId,
            fromIndex,
            cardSnapshot,
          });
        }
      }
    }

    // Apply -X/-X to the opposing battle character (explicitly specified or first opposing character)
    const decreaseTarget =
      (options.opposingCharacterId && room.cardLookup?.get?.(options.opposingCharacterId)) ||
      (room.state.battlefield || []).find(
        (c) =>
          c &&
          BattleCalculator.isCharacter(c) &&
          (c.controllerId || c.originalOwnerId) !== player.sessionId
      ) ||
      null;

    if (decreaseTarget && totalStrengthTossed !== 0) {
      const canAffect =
        !sourceCard ||
        !ProtectionService.isProtected(decreaseTarget, sourceCard, AST_ACTIONS.MODIFY_STATS, {
          room,
          actorCard: sourceCard,
        });
      if (canAffect) {
        const delta = -totalStrengthTossed;
        const prevStrMod = addCounterDelta(decreaseTarget, "strength_mod", delta);
        const prevTghMod = addCounterDelta(decreaseTarget, "toughness_mod", delta);
        modifications.push({
          cardId: decreaseTarget.id,
          strengthDelta: delta,
          toughnessDelta: delta,
          prevStrengthMod: prevStrMod,
          prevToughnessMod: prevTghMod,
        });
      }
    }

    if (sourceCard?.id && (movedCards.length > 0 || modifications.length > 0)) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: [
          ...movedCards.map((m) => m.cardId),
          ...modifications.map((m) => m.cardId),
        ],
        action: AST_ACTIONS.TOSS,
        durationMs: 500,
      });
    }

    if (movedCards.length > 0 || modifications.length > 0) {
      BattleService.recalculate(room);
    }

    const logEntry =
      movedCards.length === 0
        ? `${player.name}'s toss effect finds no eligible Enhancement.`
        : `${player.name} tosses ${movedCards.length} Enhancement(s)${
            decreaseTarget && totalStrengthTossed !== 0
              ? `, giving ${formatCardLink(decreaseTarget)} -${totalStrengthTossed}/-${totalStrengthTossed}`
              : ""
          }.`;
    logger.info(`[TossHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.TOSS,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        movedCards,
        modifications,
        tossedStrength: totalStrengthTossed,
      },
      logEntry,
    };
  }

  /** @private */
  static _resolveTargets(room, actingPlayer, targetDef, sourceCard, options, previousSnapshot) {
    const selectionMode = targetDef.selection_mode || AST_SELECTION_MODES.AUTOMATIC_ALL;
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
      actionType: AST_ACTIONS.TOSS,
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
          action: AST_ACTIONS.TOSS,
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

module.exports = { TossHandler };

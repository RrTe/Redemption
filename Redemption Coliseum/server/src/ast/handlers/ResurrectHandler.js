// server/src/ast/handlers/ResurrectHandler.js
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SCOPES, AST_SELECTION_MODES, AST_TRIGGER_EVENTS } = require("../../../../shared/astConstants");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

const DEST_MAP = {
  [AST_SCOPES.TERRITORY]: ZONES.TERRITORY,
  [AST_SCOPES.IN_PLAY]: ZONES.TERRITORY,
  [AST_SCOPES.BATTLE]: ZONES.BATTLEFIELD,
  battlefield: ZONES.BATTLEFIELD,
  [AST_SCOPES.HAND]: ZONES.HAND,
};

function resolveResurrectDestination(card, effect) {
  if (SpecialTargetingRules.isPrintedLostSoul(card)) return ZONES.LAND_OF_BONDAGE;
  const rawDest = String(effect?.destination || "").toLowerCase().trim();
  return DEST_MAP[rawDest] || ZONES.TERRITORY;
}

/**
 * AST handler for `resurrect` effects (REG v11.1.0 p. 74 / Resurrect).
 * Moves eligible card(s) from discard pile back into their owner's territory
 * (or directly into battle / hand if specified), emits play/territory triggers,
 * recalculates battle when needed, and records full Undo snapshots.
 */
class ResurrectHandler {
  /**
   * Executes a `resurrect` AST effect step.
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
    const resolved = this._resolveTargets(room, player, targetDef, sourceCard, options, previousSnapshot);
    if (resolved.awaitingTargetSelection) return resolved;

    const movedCards = [];
    const resurrectedCards = [];
    const logEntries = [];
    let battlefieldAffected = false;

    for (const { card, owner } of resolved) {
      if (!card) continue;
      if (
        sourceCard &&
        ProtectionService.isProtected(card, sourceCard, AST_ACTIONS.RESURRECT, { room, actorCard: sourceCard })
      ) {
        continue;
      }

      const fromZone = card.zone || ZONES.DISCARD;
      const toZone = resolveResurrectDestination(card, effect);
      const trueOwnerId = card.originalOwnerId || card.ownerId || owner?.sessionId || player.sessionId;
      const trueOwner = room.state.players?.get?.(trueOwnerId) || owner || player;
      const destPlayer = toZone === ZONES.BATTLEFIELD ? player : trueOwner;
      const previousControllerId = card.controllerId || owner?.sessionId || trueOwner.sessionId;
      const coll = getZoneCollection(owner || trueOwner, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === card.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(card, fromZone, owner || trueOwner, fromIndex);

      const moveRes = moveCard(
        destPlayer,
        room.state,
        room.cardLookup,
        fromZone,
        toZone,
        card.id,
        1,
        { targetPlayerId: destPlayer.sessionId },
        "",
        "",
        { isAbilityAction: true }
      );
      const moved = moveRes?.movedCards?.[0] || moveRes?.divertedCards?.[0];
      if (!moved) continue;

      moved.controllerId = destPlayer.sessionId;
      movedCards.push({
        cardId: card.id,
        name: card.Name,
        fromZone,
        toZone: moved.zone || toZone,
        ownerId: destPlayer.sessionId,
        previousControllerId,
        fromIndex,
        cardSnapshot,
      });
      resurrectedCards.push({ card: moved, toZone: moved.zone || toZone, fromZone });

      if (toZone === ZONES.BATTLEFIELD) {
        battlefieldAffected = true;
        BattleService.onCardEnteredBattle(room, destPlayer, moved, ZONES.BATTLEFIELD, {
          fromZone,
          viaEffect: AST_ACTIONS.RESURRECT,
        });
      }

      logEntries.push(`${player.name} resurrects ${formatCardLink(moved)} to ${toZone}.`);
    }

    if (resurrectedCards.length > 0 && sourceCard?.id) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: resurrectedCards.map((r) => r.card.id),
        action: AST_ACTIONS.RESURRECT,
        durationMs: 500,
      });
    }

    if (battlefieldAffected) {
      BattleService.recalculate(room);
    }

    for (const { card: resCard, toZone } of resurrectedCards) {
      const ctx = { subjectCard: resCard, triggerSourceCard: sourceCard || null, extraSourceCards: [resCard] };
      if (toZone === ZONES.BATTLEFIELD) {
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_PLAY, ctx);
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY, ctx);
      } else if (toZone === ZONES.TERRITORY) {
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_PUT_IN_TERRITORY, ctx);
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY, ctx);
      }
      TriggeredEffectService.emitEvent(room, "on_resurrect", ctx);
    }

    const logEntry = logEntries.join(" ") || `${player.name} finds no eligible targets to resurrect.`;
    logger.info(`[ResurrectHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.RESURRECT,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        movedCards,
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
      return options.targetCardIds
        .map((id) => room.cardLookup?.get?.(id))
        .filter(Boolean)
        .map((card) => ({
          card,
          owner: room.state.players?.get?.(card.controllerId || card.originalOwnerId) || actingPlayer,
        }));
    }

    if (selectionMode === AST_SELECTION_MODES.CHAINED_TARGET && previousSnapshot?.movedCards?.length > 0) {
      return previousSnapshot.movedCards
        .map((m) => room.cardLookup?.get?.(m.cardId))
        .filter(Boolean)
        .map((card) => ({
          card,
          owner: room.state.players?.get?.(card.controllerId || card.originalOwnerId) || actingPlayer,
        }));
    }

    const scopedTarget =
      Array.isArray(targetDef.scope) && targetDef.scope.length > 0
        ? targetDef
        : { ...targetDef, scope: [AST_SCOPES.DISCARD_PILE] };

    const eligible = TargetSelectionService.resolveEligibleTargets(room, actingPlayer, scopedTarget, {
      room,
      actingPlayer,
      sourceCard,
      actionType: AST_ACTIONS.RESURRECT,
      previousSnapshot,
    });
    const eligibleIds = eligible.eligibleCardIds || [];

    if (isManual && eligibleIds.length > 0) {
      const countInfo = parseTargetCount(scopedTarget, undefined, {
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
          action: AST_ACTIONS.RESURRECT,
        },
      };
    }

    const countInfo = parseTargetCount(scopedTarget, undefined, {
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
      .filter(Boolean)
      .map((card) => ({
        card,
        owner: room.state.players?.get?.(card.controllerId || card.originalOwnerId) || actingPlayer,
      }));
  }
}

module.exports = { ResurrectHandler };

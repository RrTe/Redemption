// server/src/ast/handlers/DrawHandler.js
const { moveCard } = require("../../services/cardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_TRIGGER_EVENTS, AST_ZONE_OWNERS } = require("../../../../shared/astConstants");
const { parseTargetCount } = require("../TargetCountResolver");
const { TargetSelectionService } = require("../TargetSelectionService");
const { LostSoulDrawService } = require("../../services/LostSoulDrawService");
const { RestrictService } = require("../../services/RestrictService");
const logger = require("../../utils/logger");

/**
 * Handler for executing DRAW ability primitives.
 * Interacts with cardService to handle drawing, hand limits, and Lost Soul diversion.
 */
class DrawHandler {
  /**
   * Executes a draw action effect.
   *
   * @param {object} context Execution context.
   * @param {import('../../rooms/GameRoom').GameRoom} context.room Active game room.
   * @param {object} context.player Acting player.
   * @param {object} context.effect AST effect object.
   * @param {object} context.item Chronicle item being executed.
   * @returns {{ success: boolean, snapshot: object, logEntry?: string, error?: string }} Execution result with mutation snapshot.
   */
  static execute(context) {
    const {
      room,
      player,
      effect,
      item,
      previousSnapshot = null,
      stepSnapshots = null,
      accumulatedSnapshots = null,
      options = {},
    } = context;

    if (!room || !player) {
      return {
        success: false,
        snapshot: null,
        error: "Missing room or player context",
      };
    }

    const sourceCard = context.card || (item?.cardId ? room.cardLookup?.get(item.cardId) : null) || null;
    const sourceAbility = context.ability || null;
    const sourceControllerId = sourceCard
      ? (sourceCard.controllerId || item?.controllerId || player?.sessionId || "")
      : "";
    const zoneOwner = effect?.target?.zone_owner || AST_ZONE_OWNERS.CONTROLLER;
    let targetPlayers = [player];
    if (zoneOwner === AST_ZONE_OWNERS.OPPONENT || zoneOwner === AST_ZONE_OWNERS.BOTH) {
      const scanned = TargetSelectionService._getPlayersToScan(room, player, zoneOwner, context);
      if (scanned.length > 0) {
        // Ensure acting player resolves first when both players draw
        targetPlayers = [...scanned].sort((a, b) =>
          a.sessionId === player.sessionId ? -1 : (b.sessionId === player.sessionId ? 1 : 0)
        );
      }
    }
    if (Array.isArray(options.optionalAcceptedPlayerIds)) {
      const allowed = new Set(options.optionalAcceptedPlayerIds);
      targetPlayers = targetPlayers.filter((p) => allowed.has(p.sessionId));
    }

    targetPlayers = targetPlayers.filter(
      (tp) =>
        !RestrictService.checkRestriction(room, {
          action: AST_ACTIONS.DRAW,
          playerId: tp.sessionId,
          fromZone: ZONES.DECK,
          toZone: ZONES.HAND,
        }).restricted
    );

    const destination = effect?.destination === "hand" ? ZONES.HAND : ZONES.HAND;
    const movedCardsList = [];
    const movedCardIds = [];
    const divertedCardIds = [];
    const activatedLostSoulIds = [];
    const drawnCards = [];
    const logEntries = [];

    for (const targetPlayer of targetPlayers) {
      const count = parseTargetCount(effect?.target, effect?.count, {
        room,
        player,
        targetPlayer,
        targetPlayerId: targetPlayer.sessionId,
        sourceCard,
        previousSnapshot,
        stepSnapshots,
        accumulatedSnapshots,
        options,
      }).finiteCount;

      if (!count || count <= 0) continue;

      logger.info(
        `[DrawHandler] Executing draw of ${count} card(s) for player '${targetPlayer.name}' (${targetPlayer.sessionId}).`
      );

      const result = moveCard(
        targetPlayer,
        room.state,
        room.cardLookup,
        ZONES.DECK,
        destination,
        0,
        count,
        null,
        "",
        "",
        { isAbilityAction: true }
      );

      const movedCards = result?.movedCards || [];
      const divertedCards = result?.divertedCards || [];

      if (divertedCards.length > 0) {
        const activationRes = LostSoulDrawService.activateDrawnLostSouls(room, targetPlayer, divertedCards);
        activatedLostSoulIds.push(...activationRes.activatedIds);
      }

      if (destination === ZONES.HAND && movedCards.length > 0 && room?.clients) {
        const client = room.clients.find((c) => c.sessionId === targetPlayer.sessionId);
        if (client && typeof client.send === "function") {
          client.send("cardsDrawn", {
            cardIds: movedCards.map((c) => c.id),
          });
        }
      }

      const drawOrder = Array.isArray(result?.drawOrder) && result.drawOrder.length > 0
        ? result.drawOrder
        : [
            ...movedCards.map((c) => ({ card: c, toZone: destination, isDiverted: false })),
            ...divertedCards.map((c) => ({ card: c, toZone: ZONES.LAND_OF_BONDAGE, isDiverted: true })),
          ];

      for (const entry of drawOrder) {
        if (entry.card && !entry.isReplacement) {
          drawnCards.push(entry.card);
          RestrictService.recordActionUsage(room, {
            action: AST_ACTIONS.DRAW,
            playerId: targetPlayer.sessionId,
            card: entry.card,
            fromZone: ZONES.DECK,
            toZone: destination,
          });
        }
        movedCardsList.push({
          cardId: entry.card.id,
          name: entry.card.Name,
          fromZone: ZONES.DECK,
          toZone: entry.toZone,
          ownerId: targetPlayer.sessionId,
          wasLostSoulDiversion: Boolean(entry.isDiverted),
          fromIndex: 0,
          cardSnapshot: MoveCardSnapshotHelper.createDeckSnapshot(entry.card, targetPlayer),
        });
      }
      movedCards.forEach((c) => movedCardIds.push(c.id));
      divertedCards.forEach((c) => divertedCardIds.push(c.id));
      if (result?.logEntry) logEntries.push(result.logEntry);
    }

    if (drawnCards.length > 0) {
      const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
      const trigCtx = {
        subjectCards: drawnCards,
        triggerSourceCard: sourceCard,
        triggerSourceAbility: sourceAbility,
        triggerSourceControllerId: sourceControllerId,
        excludeCardIds: activatedLostSoulIds,
      };
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_DRAW, trigCtx);
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_DRAWN, trigCtx);
    }

    const snapshot = {
      action: AST_ACTIONS.DRAW,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || "",
      movedCards: movedCardsList,
      movedCardIds,
      divertedCardIds,
      activatedLostSoulIds,
      fromZone: ZONES.DECK,
      toZone: destination,
      count: movedCardIds.length,
    };

    return {
      success: true,
      snapshot,
      logEntry: logEntries.join(" "),
    };
  }
}

module.exports = { DrawHandler };

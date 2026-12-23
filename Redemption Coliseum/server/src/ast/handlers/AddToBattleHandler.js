// server/src/ast/handlers/AddToBattleHandler.js
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { CARD_TYPES, ALIGNMENTS } = require("../../../../shared/card-constants");
const { AST_ACTIONS, AST_MESSAGES } = require("../../../../shared/astConstants");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { AttachedCardService } = require("../AttachedCardService");
const { BattleCharacterClassifier } = require("../../services/BattleCharacterClassifier");
const { BattleService } = require("../../services/BattleService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { PhasePlayTracker } = require("../../services/PhasePlayTracker");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

/**
 * Handler for executing ADD_TO_BATTLE ability primitives in accordance with
 * official Redemption REG v11.1.0 guidelines (page 27): moves targets into
 * battle under acting player control without setting Banding links or triggers.
 */
class AddToBattleHandler {
  /**
   * Executes an `add to battle` effect step.
   *
   * @param {object} context Execution context.
   * @returns {{ success: boolean, snapshot: object, logEntry?: string, error?: string, awaitingTargetSelection?: boolean, eligible?: object }}
   */
  static execute(context) {
    const { room, player, effect, item, options = {}, previousSnapshot = null } = context;
    if (!room || !player) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const sourceCard = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    const targetDef = effect?.target || {};
    const actorCard = options.actorCard || context.actorCard || null;

    const eligible = TargetSelectionService.resolveEligibleTargets(room, player, targetDef, {
      room,
      sourceCard,
      actorCard,
      actionType: AST_ACTIONS.ADD_TO_BATTLE,
      previousSnapshot,
      options,
    });

    const explicitIds = options.targetCardIds || [];
    if (explicitIds.length === 0 && eligible.requiresSelection) {
      const client = room.clients?.find((c) => c.sessionId === player.sessionId);
      if (client && typeof client.send === "function") {
        client.send(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
          abilityId: item?.abilityId || AST_ACTIONS.ADD_TO_BATTLE,
          itemId: item?.id || "",
          sourceCardId: sourceCard?.id || item?.cardId || "",
          promptText: targetDef.prompt_text || "Select card(s) to add to battle",
          targetType: "card",
          targetZone: eligible.targetZone,
          isPileTarget: Boolean(eligible.isPileTarget),
          searchedPiles: eligible.searchedPiles || [],
          eligibleCardIds: eligible.eligibleCardIds,
          eligiblePiles: eligible.eligiblePiles || [],
          minTargets: eligible.minTargets || 1,
          maxTargets: eligible.maxTargets || 1,
          canCancel: Boolean(targetDef.can_cancel),
        });
      }
      return {
        success: true,
        handled: true,
        awaitingTargetSelection: true,
        eligible,
      };
    }

    const { isAll, count } = parseTargetCount(targetDef, effect?.count, {
      room,
      player,
      sourceCard,
      eligibleCount: eligible.eligibleCardIds.length,
      previousSnapshot,
      options,
    });
    const targetIds = explicitIds.length > 0
      ? explicitIds
      : (isAll
          ? eligible.eligibleCardIds
          : eligible.eligibleCardIds.slice(0, Math.max(1, count || 1)));

    const targetCards = targetIds
      .map((id) => room.cardLookup?.get(id))
      .filter((c) => Boolean(c) && eligible.eligibleCardIds.includes(c.id));

    if (targetCards.length === 0) {
      logger.info("[AddToBattleHandler] No eligible target found to add to battle.");
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.ADD_TO_BATTLE,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          movedCards: [],
        },
        logEntry: `${player.name} attempts to add to battle, but no eligible target was found.`,
      };
    }

    const movedCards = [];
    const movedEntries = [];
    const battleEntryIds = [];
    const phasePlaySeqs = [];
    const logNames = [];

    for (const targetCard of targetCards) {
      const fromZone = targetCard.zone;
      if (fromZone === ZONES.BATTLEFIELD) continue;
      const previousControllerId = targetCard.controllerId || targetCard.ownerId || player.sessionId;
      const isTemporaryControl = previousControllerId !== player.sessionId;
      const prevOwner = room.state.players.get(previousControllerId) || player;
      const coll = getZoneCollection(prevOwner, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === targetCard.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(targetCard, fromZone, prevOwner, fromIndex);
      const attachedCards = AttachedCardService.collectAttachedCards(room, targetCard.id);

      let inGameType = targetCard.inGameType || "";
      let inGameAlignment = targetCard.inGameAlignment || "";
      if (
        !inGameType &&
        !inGameAlignment &&
        BattleCharacterClassifier.isHero(targetCard) &&
        BattleCharacterClassifier.isEvilCharacter(targetCard)
      ) {
        const isHeroSide = player.sessionId === room.state?.activePlayer;
        inGameType = isHeroSide ? CARD_TYPES.HERO : CARD_TYPES.EVIL_CHARACTER;
        inGameAlignment = isHeroSide ? ALIGNMENTS.GOOD : ALIGNMENTS.EVIL;
      }

      const moveResult = moveCard(
        player,
        room.state,
        room.cardLookup,
        fromZone,
        ZONES.BATTLEFIELD,
        targetCard.id,
        1,
        {},
        inGameType,
        inGameAlignment,
        { isAbilityAction: true, isBanded: false, battleEntryEffect: AST_ACTIONS.ADD_TO_BATTLE }
      );

      if (!moveResult?.movedCards || moveResult.movedCards.length === 0) {
        logger.warn(
          `[AddToBattleHandler] Failed to add '${targetCard.Name}' (${targetCard.id}) to battle: ${moveResult?.error || "move rejected"}.`
        );
        continue;
      }

      const actualCard = moveResult.movedCards[0];
      actualCard.isBanded = false;
      actualCard.bandedTo = "";
      if (isTemporaryControl) {
        actualCard.controllerId = player.sessionId;
      }

      const seq = PhasePlayTracker.recordCardPlayed(room, actualCard, player.sessionId, {
        fromZone,
        toZone: ZONES.BATTLEFIELD,
      });
      if (seq) phasePlaySeqs.push(seq);

      const entryRec = BattleService.recordCharacterEnteredBattle(
        room,
        player,
        actualCard,
        fromZone,
        ZONES.BATTLEFIELD,
        AST_ACTIONS.ADD_TO_BATTLE
      );
      if (entryRec?.entryId) battleEntryIds.push(entryRec.entryId);

      movedCards.push({ card: actualCard, fromZone });
      movedEntries.push({
        cardId: actualCard.id,
        name: actualCard.Name,
        fromZone,
        toZone: ZONES.BATTLEFIELD,
        ownerId: previousControllerId,
        previousControllerId,
        originalOwnerId: actualCard.originalOwnerId,
        fromIndex,
        cardSnapshot,
      });

      const followRes = AttachedCardService.handleMovedHost(room, actualCard, {
        toZone: ZONES.BATTLEFIELD,
        destPlayer: player,
        action: AST_ACTIONS.ADD_TO_BATTLE,
        attachedCards,
      });
      movedEntries.push(...followRes.movedDescriptors);
      logNames.push(formatCardLink(actualCard));
    }

    if (movedCards.length === 0) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.ADD_TO_BATTLE,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          movedCards: [],
        },
        logEntry: `${player.name} attempts to add to battle, but no card could enter battle.`,
      };
    }

    ActionTelegraphService.send(room, {
      sourceCardId: sourceCard?.id || item?.cardId,
      targetCardIds: movedCards.map((m) => m.card.id),
      action: AST_ACTIONS.ADD_TO_BATTLE,
      durationMs: 500,
    });

    for (const { card: actualCard, fromZone } of movedCards) {
      BattleService.onCardEnteredBattle(room, player, actualCard, ZONES.BATTLEFIELD, {
        fromZone,
        viaEffect: AST_ACTIONS.ADD_TO_BATTLE,
        entryAlreadyRecorded: true,
        deferTriggerEvents: true,
      });
    }

    const { BattleTriggerService } = require("../../services/BattleTriggerService");
    BattleTriggerService.onCardEnteredBattlefield(
      room,
      player,
      movedCards.map((m) => m.card),
      { from: movedCards[0].fromZone, to: ZONES.BATTLEFIELD }
    );

    const snapshot = {
      action: AST_ACTIONS.ADD_TO_BATTLE,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || "",
      movedCards: movedEntries,
    };
    if (battleEntryIds.length > 0) snapshot.battleEntryIds = battleEntryIds;
    if (phasePlaySeqs.length > 0) snapshot.phasePlaySeqs = phasePlaySeqs;

    return {
      success: true,
      snapshot,
      logEntry: `${player.name} adds ${logNames.join(", ")} to battle!`,
    };
  }
}

module.exports = { AddToBattleHandler };

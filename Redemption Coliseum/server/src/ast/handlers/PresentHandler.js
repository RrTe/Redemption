// server/src/ast/handlers/PresentHandler.js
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
 * Handler for `present` AST abilities per REG & 5th Edition Rulebook (S. 15-17):
 * moves a chosen character from hand or territory into the Field of Battle under
 * its controller's control.
 */
class PresentHandler {
  /**
   * Executes a `present` effect step.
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
      actionType: AST_ACTIONS.PRESENT,
      previousSnapshot,
      options,
    });

    const explicitIds = Array.isArray(options.targetCardIds) ? options.targetCardIds : [];
    if (explicitIds.length === 0 && eligible.requiresSelection) {
      const selectingId = eligible.selectingPlayerId || player.sessionId;
      if (room.state?.effectChronicle && selectingId !== player.sessionId) {
        room.state.effectChronicle.priorityPlayerId = selectingId;
      }
      const client = room.clients?.find((c) => c.sessionId === selectingId);
      if (client && typeof client.send === "function") {
        client.send(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
          abilityId: item?.abilityId || AST_ACTIONS.PRESENT,
          itemId: item?.id || "",
          sourceCardId: sourceCard?.id || item?.cardId || "",
          promptText: targetDef.prompt_text || "Select character(s) to present into battle",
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
      logger.info("[PresentHandler] No eligible character found to present.");
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.PRESENT,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          movedCards: [],
        },
        logEntry: `${player.name} attempts to present, but no eligible character was found.`,
      };
    }

    const movedEntries = [];
    const battleEntryIds = [];
    const phasePlaySeqs = [];
    const movedIntoBattle = [];
    const logNames = [];

    for (const targetCard of targetCards) {
      const fromZone = targetCard.zone;
      const prevCtrlId = targetCard.controllerId || targetCard.originalOwnerId || player.sessionId;
      const destPlayer = room.state.players?.get(prevCtrlId) || player;
      const coll = getZoneCollection(destPlayer, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === targetCard.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(targetCard, fromZone, destPlayer, fromIndex);
      const attachedCards = AttachedCardService.collectAttachedCards(room, targetCard.id);

      let inGameType = targetCard.inGameType || "";
      let inGameAlignment = targetCard.inGameAlignment || "";
      if (
        !inGameType &&
        !inGameAlignment &&
        BattleCharacterClassifier.isHero(targetCard) &&
        BattleCharacterClassifier.isEvilCharacter(targetCard)
      ) {
        const isAttacker = destPlayer.sessionId === room.state?.activePlayer;
        inGameType = isAttacker ? CARD_TYPES.HERO : CARD_TYPES.EVIL_CHARACTER;
        inGameAlignment = isAttacker ? ALIGNMENTS.GOOD : ALIGNMENTS.EVIL;
      }

      const moveResult = moveCard(
        destPlayer,
        room.state,
        room.cardLookup,
        fromZone,
        ZONES.BATTLEFIELD,
        targetCard.id,
        1,
        { targetPlayerId: destPlayer.sessionId },
        inGameType,
        inGameAlignment,
        { isAbilityAction: true, battleEntryEffect: AST_ACTIONS.PRESENT }
      );

      const actualCard = moveResult?.movedCards?.[0];
      if (!actualCard) {
        logger.warn(
          `[PresentHandler] Failed to present '${targetCard.Name}' into battle: ${moveResult?.error || "move rejected"}`
        );
        continue;
      }

      const seq = PhasePlayTracker.recordCardPlayed(room, actualCard, destPlayer.sessionId, {
        fromZone,
        toZone: ZONES.BATTLEFIELD,
      });
      if (seq) phasePlaySeqs.push(seq);

      const entryRec = BattleService.recordCharacterEnteredBattle(
        room,
        destPlayer,
        actualCard,
        fromZone,
        ZONES.BATTLEFIELD,
        AST_ACTIONS.PRESENT
      );
      if (entryRec?.entryId) {
        battleEntryIds.push(entryRec.entryId);
      }

      movedIntoBattle.push({ card: actualCard, owner: destPlayer, fromZone });
      movedEntries.push({
        cardId: actualCard.id,
        name: actualCard.Name,
        fromZone,
        toZone: ZONES.BATTLEFIELD,
        ownerId: destPlayer.sessionId,
        previousControllerId: prevCtrlId,
        fromIndex,
        cardSnapshot,
      });

      const followRes = AttachedCardService.handleMovedHost(room, actualCard, {
        toZone: ZONES.BATTLEFIELD,
        destPlayer,
        action: AST_ACTIONS.PRESENT,
        attachedCards,
      });
      movedEntries.push(...followRes.movedDescriptors);
      logNames.push(formatCardLink(actualCard));
    }

    if (movedIntoBattle.length === 0) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.PRESENT,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          movedCards: [],
        },
        logEntry: `${player.name} attempts to present, but no character could enter battle.`,
      };
    }

    ActionTelegraphService.send(room, {
      sourceCardId: sourceCard?.id || item?.cardId,
      targetCardIds: movedIntoBattle.map((m) => m.card.id),
      action: AST_ACTIONS.PRESENT,
      durationMs: 500,
    });

    const { BattleTriggerService } = require("../../services/BattleTriggerService");
    for (const entry of movedIntoBattle) {
      BattleService.onCardEnteredBattle(room, entry.owner, entry.card, ZONES.BATTLEFIELD, {
        fromZone: entry.fromZone,
        viaEffect: AST_ACTIONS.PRESENT,
        entryAlreadyRecorded: true,
        deferTriggerEvents: true,
      });
    }
    BattleTriggerService.onCardEnteredBattlefield(
      room,
      player,
      movedIntoBattle.map((m) => m.card),
      { from: movedIntoBattle[0].fromZone, to: ZONES.BATTLEFIELD }
    );

    const snapshot = {
      action: AST_ACTIONS.PRESENT,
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
      logEntry: `${player.name} presents ${logNames.join(", ")} into battle!`,
    };
  }
}

module.exports = { PresentHandler };

// server/src/ast/handlers/ChooseOpponentHandler.js
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { CARD_TYPES, ALIGNMENTS } = require("../../../../shared/card-constants");
const { AST_ACTIONS, AST_MESSAGES } = require("../../../../shared/astConstants");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { BattleEntryTracker } = require("../../../../shared/rules/BattleEntryTracker");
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
 * Handler for `choose opponent` AST abilities per REG S. 34 & S. 102:
 * - Pre-block (no opposing character in battle): forces opponent to block/use the chosen character.
 * - While opposing character(s) are in battle: removes all opposing characters from battle
 *   and puts the chosen character into battle.
 */
class ChooseOpponentHandler {
  /**
   * Executes a `choose opponent` effect step.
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
      actionType: AST_ACTIONS.CHOOSE_OPPONENT,
      previousSnapshot,
      options,
    });

    const explicitIds = Array.isArray(options.targetCardIds) ? options.targetCardIds : [];
    if (explicitIds.length === 0 && eligible.requiresSelection) {
      const selectingId = eligible.selectingPlayerId || player.sessionId;
      const client = room.clients?.find((c) => c.sessionId === selectingId);
      if (client && typeof client.send === "function") {
        client.send(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
          abilityId: item?.abilityId || AST_ACTIONS.CHOOSE_OPPONENT,
          itemId: item?.id || "",
          sourceCardId: sourceCard?.id || item?.cardId || "",
          promptText: targetDef.prompt_text || "Select an opponent character to enter battle",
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

    const { count } = parseTargetCount(targetDef, effect?.count, {
      room,
      player,
      sourceCard,
      eligibleCount: eligible.eligibleCardIds.length,
      previousSnapshot,
      options,
    });

    const targetIds = explicitIds.length > 0
      ? explicitIds
      : eligible.eligibleCardIds.slice(0, Math.max(1, count || 1));

    const targetCards = targetIds
      .map((id) => room.cardLookup?.get(id))
      .filter(
        (c) =>
          Boolean(c) &&
          eligible.eligibleCardIds.includes(c.id) &&
          (BattleCharacterClassifier.isHero(c) || BattleCharacterClassifier.isEvilCharacter(c))
      );

    if (targetCards.length === 0) {
      logger.info("[ChooseOpponentHandler] No eligible opponent character found.");
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.CHOOSE_OPPONENT,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          movedCards: [],
        },
        logEntry: `${player.name} attempts to choose an opponent, but no eligible character was found.`,
      };
    }

    const prevBattleEntryMeta = BattleEntryTracker.snapshotBattleMeta(room.state);
    const chosenTarget = targetCards[0];
    const targetOwnerId = chosenTarget.controllerId || chosenTarget.originalOwnerId || "";
    const targetOwner =
      (targetOwnerId && room.state.players?.get(targetOwnerId)) ||
      Array.from(room.state.players?.values() || []).find((p) => p.sessionId !== player.sessionId) ||
      player;

    const opposingCharsInBattle = Array.from(room.state?.battlefield || []).filter(
      (c) =>
        (c.controllerId || c.originalOwnerId) === targetOwner.sessionId &&
        (BattleCharacterClassifier.isHero(c) || BattleCharacterClassifier.isEvilCharacter(c))
    );

    const wasPreBlock =
      targetOwner.sessionId !== room.state?.activePlayer &&
      opposingCharsInBattle.length === 0 &&
      !room.state?.battle?.blockOccurred;

    const movedEntries = [];
    const removedCardIds = [];
    const battleEntryIds = [];
    const phasePlaySeqs = [];
    const movedIntoBattle = [];
    const logParts = [];

    // REG S. 34: If opposing character(s) are already in battle, remove them to Territory first
    for (const oppChar of opposingCharsInBattle) {
      if (
        sourceCard &&
        ProtectionService.isProtected(oppChar, sourceCard, AST_ACTIONS.CHOOSE_OPPONENT, {
          room,
          actorCard: sourceCard,
        })
      ) {
        continue;
      }

      const oppOwnerId = oppChar.originalOwnerId || oppChar.ownerId || targetOwner.sessionId;
      const oppOwner = room.state.players?.get(oppOwnerId) || targetOwner;
      const bfIndex = room.state.battlefield.findIndex((c) => c.id === oppChar.id);
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(oppChar, ZONES.BATTLEFIELD, oppOwner, bfIndex);
      const attachedCards = AttachedCardService.collectAttachedCards(room, oppChar.id);

      const removeRes = moveCard(
        oppOwner,
        room.state,
        room.cardLookup,
        ZONES.BATTLEFIELD,
        ZONES.TERRITORY,
        oppChar.id,
        1,
        { targetPlayerId: oppOwner.sessionId },
        "",
        "",
        { isAbilityAction: true }
      );
      const removed = removeRes?.movedCards?.[0];
      if (!removed) continue;

      removed.isBanded = false;
      removed.bandedTo = "";
      removedCardIds.push(removed.id);
      movedEntries.push({
        cardId: removed.id,
        name: removed.Name,
        fromZone: ZONES.BATTLEFIELD,
        toZone: ZONES.TERRITORY,
        ownerId: oppOwner.sessionId,
        previousControllerId: oppChar.controllerId || oppOwner.sessionId,
        fromIndex: bfIndex,
        cardSnapshot,
      });

      const followRes = AttachedCardService.handleMovedHost(room, removed, {
        toZone: ZONES.TERRITORY,
        destPlayer: oppOwner,
        action: AST_ACTIONS.WITHDRAW,
        attachedCards,
      });
      movedEntries.push(...followRes.movedDescriptors);
    }

    // Move chosen character(s) into Field of Battle
    for (const targetCard of targetCards) {
      const fromZone = targetCard.zone;
      const prevCtrlId = targetCard.controllerId || targetCard.originalOwnerId || targetOwner.sessionId;
      const destOwner = room.state.players?.get(prevCtrlId) || targetOwner;
      const coll = getZoneCollection(destOwner, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === targetCard.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(targetCard, fromZone, destOwner, fromIndex);
      const attachedCards = AttachedCardService.collectAttachedCards(room, targetCard.id);

      let inGameType = targetCard.inGameType || "";
      let inGameAlignment = targetCard.inGameAlignment || "";
      if (
        !inGameType &&
        !inGameAlignment &&
        BattleCharacterClassifier.isHero(targetCard) &&
        BattleCharacterClassifier.isEvilCharacter(targetCard)
      ) {
        const isAttacker = destOwner.sessionId === room.state?.activePlayer;
        inGameType = isAttacker ? CARD_TYPES.HERO : CARD_TYPES.EVIL_CHARACTER;
        inGameAlignment = isAttacker ? ALIGNMENTS.GOOD : ALIGNMENTS.EVIL;
      }

      const moveResult = moveCard(
        destOwner,
        room.state,
        room.cardLookup,
        fromZone,
        ZONES.BATTLEFIELD,
        targetCard.id,
        1,
        { targetPlayerId: destOwner.sessionId },
        inGameType,
        inGameAlignment,
        { isAbilityAction: true, battleEntryEffect: AST_ACTIONS.CHOOSE_OPPONENT }
      );

      const actualCard = moveResult?.movedCards?.[0];
      if (!actualCard) {
        logger.warn(
          `[ChooseOpponentHandler] Failed to move '${targetCard.Name}' into battle: ${moveResult?.error || "move rejected"}`
        );
        continue;
      }

      const seq = PhasePlayTracker.recordCardPlayed(room, actualCard, destOwner.sessionId, {
        fromZone,
        toZone: ZONES.BATTLEFIELD,
      });
      if (seq) phasePlaySeqs.push(seq);

      const entryRec = BattleService.recordCharacterEnteredBattle(
        room,
        destOwner,
        actualCard,
        fromZone,
        ZONES.BATTLEFIELD,
        AST_ACTIONS.CHOOSE_OPPONENT
      );
      if (entryRec?.entryId) {
        battleEntryIds.push(entryRec.entryId);
      }

      movedIntoBattle.push({ card: actualCard, owner: destOwner, fromZone });
      movedEntries.push({
        cardId: actualCard.id,
        name: actualCard.Name,
        fromZone,
        toZone: ZONES.BATTLEFIELD,
        ownerId: destOwner.sessionId,
        previousControllerId: prevCtrlId,
        fromIndex,
        cardSnapshot,
      });

      const followRes = AttachedCardService.handleMovedHost(room, actualCard, {
        toZone: ZONES.BATTLEFIELD,
        destPlayer: destOwner,
        action: AST_ACTIONS.CHOOSE_OPPONENT,
        attachedCards,
      });
      movedEntries.push(...followRes.movedDescriptors);
      logParts.push(formatCardLink(actualCard));
    }

    if (movedIntoBattle.length === 0) {
      if (removedCardIds.length > 0) {
        BattleService.recalculate(room);
      }
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.CHOOSE_OPPONENT,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          wasPreBlock,
          removedCardIds,
          movedCards: movedEntries,
          prevBattleEntryMeta,
        },
        logEntry: `${player.name} attempts to choose an opponent, but no character could enter battle.`,
      };
    }

    if (wasPreBlock) {
      BattleEntryTracker.recordPreBlockChooseOpponent(room.state, {
        effectItemId: item?.id || "",
        chosenCardId: movedIntoBattle[0].card.id,
        defenderId: movedIntoBattle[0].owner.sessionId,
      });
    }

    ActionTelegraphService.send(room, {
      sourceCardId: sourceCard?.id || item?.cardId,
      targetCardIds: movedIntoBattle.map((m) => m.card.id),
      action: AST_ACTIONS.CHOOSE_OPPONENT,
      durationMs: 500,
    });

    const { BattleTriggerService } = require("../../services/BattleTriggerService");
    for (const entry of movedIntoBattle) {
      BattleService.onCardEnteredBattle(room, entry.owner, entry.card, ZONES.BATTLEFIELD, {
        fromZone: entry.fromZone,
        viaEffect: AST_ACTIONS.CHOOSE_OPPONENT,
        entryAlreadyRecorded: true,
        deferTriggerEvents: true,
      });
    }
    BattleTriggerService.onCardEnteredBattlefield(
      room,
      targetOwner,
      movedIntoBattle.map((m) => m.card),
      { from: movedIntoBattle[0].fromZone, to: ZONES.BATTLEFIELD }
    );

    const snapshot = {
      action: AST_ACTIONS.CHOOSE_OPPONENT,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || "",
      wasPreBlock,
      chosenCardId: movedIntoBattle[0].card.id,
      removedCardIds,
      movedCards: movedEntries,
      prevBattleEntryMeta,
    };
    if (battleEntryIds.length > 0) snapshot.battleEntryIds = battleEntryIds;
    if (phasePlaySeqs.length > 0) snapshot.phasePlaySeqs = phasePlaySeqs;

    return {
      success: true,
      snapshot,
      logEntry: `${player.name} forces ${targetOwner.name || "opponent"} to put ${logParts.join(", ")} into battle.`,
    };
  }
}

module.exports = { ChooseOpponentHandler };

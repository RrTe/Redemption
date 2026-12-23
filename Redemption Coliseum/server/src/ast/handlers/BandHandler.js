// server/src/ast/handlers/BandHandler.js
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { PHASES } = require("../../../../shared/phases");
const { CARD_TYPES, ALIGNMENTS } = require("../../../../shared/card-constants");
const { AST_ACTIONS, AST_MESSAGES } = require("../../../../shared/astConstants");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { AttachedCardService } = require("../AttachedCardService");
const { BattleCharacterClassifier } = require("../../services/BattleCharacterClassifier");
const { PhasePlayTracker } = require("../../services/PhasePlayTracker");
const { BattleService } = require("../../services/BattleService");
const { RestrictService } = require("../../services/RestrictService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

/**
 * Handler for executing BAND and ADD_TO_BATTLE ability primitives in accordance
 * with official Redemption REG v11.0.0 guidelines (page 27, line 948ff).
 */
class BandHandler {
  /**
   * Executes a band action effect.
   *
   * @param {object} context Execution context.
   * @param {import('../../rooms/GameRoom').GameRoom} context.room Active game room.
   * @param {object} context.player Acting player.
   * @param {object} context.effect AST effect object.
   * @param {object} context.item Chronicle item being executed.
   * @param {object} [context.options] Optional parameters (e.g. explicit targetCardIds).
   * @returns {{ success: boolean, snapshot: object, logEntry?: string, error?: string, awaitingTargetSelection?: boolean, eligible?: object }}
   */
  static execute(context) {
    const { room, player, effect, item, options = {} } = context;

    if (!room || !player) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const leaderCard = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    let effectiveLeader = leaderCard;
    if (!effectiveLeader || (!BattleCharacterClassifier.isHero(effectiveLeader) && !BattleCharacterClassifier.isEvilCharacter(effectiveLeader))) {
      effectiveLeader = (room.state?.battlefield || []).find(
        (c) => c.controllerId === player.sessionId && (BattleCharacterClassifier.isHero(c) || BattleCharacterClassifier.isEvilCharacter(c))
      ) || leaderCard;
    }

    // REG Band rule: Band only moves characters into an active battle with a battle leader present.
    if (!this._canBandInActiveBattle(room, leaderCard, effectiveLeader)) {
      logger.info("[BandHandler] Banding blocked: no active battle or source character is not in battle.");
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.BAND,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          bandedCards: [],
        },
        logEntry: `${player.name} cannot band outside an active battle.`,
      };
    }

    const bandRestrict = RestrictService.checkRestriction(room, {
      action: AST_ACTIONS.BAND,
      playerId: player.sessionId,
      card: effectiveLeader,
    });
    if (bandRestrict.restricted) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.BAND,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          bandedCards: [],
        },
        logEntry: `${player.name} cannot band (${bandRestrict.reason}).`,
      };
    }

    const targetDef = effect?.target || {};

    // 1. Resolve eligible target candidates
    const eligible = this._resolveEligibleCandidates(room, player, targetDef, effectiveLeader, leaderCard, context.actorCard);

    // If selection is manual and no explicit targets submitted, request client selection
    const explicitIds = options.targetCardIds || [];
    if (!options.isReactivation && explicitIds.length === 0 && eligible.requiresSelection) {
      const client = room.clients?.find((c) => c.sessionId === player.sessionId);
      if (client && typeof client.send === "function") {
        client.send(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
          abilityId: item.abilityId || "band",
          itemId: item.id,
          sourceCardId: leaderCard?.id || item?.cardId,
          action: AST_ACTIONS.BAND,
          promptText: targetDef.prompt_text || "Select character(s) to band into battle",
          targetType: "card",
          eligibleCardIds: eligible.eligibleCardIds,
          eligiblePiles: [],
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

    const { isAll } = parseTargetCount(targetDef);
    const targetIds = explicitIds.length > 0
      ? explicitIds
      : (isAll ? eligible.eligibleCardIds : (eligible.eligibleCardIds[0] ? [eligible.eligibleCardIds[0]] : []));

    const targetCards = targetIds
      .map((id) => room.cardLookup?.get(id))
      .filter(Boolean);

    if (targetCards.length === 0) {
      logger.info("[BandHandler] No valid target character found to band.");
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.BAND,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          bandedCards: [],
        },
        logEntry: `${player.name} attempts to band, but no eligible character was found.`,
      };
    }

    const movedBandedCards = [];
    const bandedRecords = [];
    const movedCardEntries = [];
    const battleEntryIds = [];
    const phasePlaySeqs = [];
    const logNames = [];

    for (const targetCard of targetCards) {
      const fromZone = targetCard.zone;
      if (fromZone === ZONES.BATTLEFIELD) continue;
      const previousControllerId = targetCard.controllerId;
      const isAllyFromOpponent = previousControllerId !== player.sessionId;
      const prevOwner = room.state.players.get(previousControllerId) || player;
      const currentCollection = getZoneCollection(prevOwner, room.state, fromZone);
      const fromIndex = currentCollection?.findIndex
        ? currentCollection.findIndex((c) => c.id === targetCard.id)
        : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(targetCard, fromZone, prevOwner, fromIndex);
      const attachedCards = AttachedCardService.collectAttachedCards(room, targetCard.id);

      logger.info(
        `[BandHandler] Banding '${targetCard.Name}' (${targetCard.id}) with leader '${effectiveLeader?.Name || "leader"}' ` +
        `by player '${player.name}' (isAllyFromOpponent=${isAllyFromOpponent}).`
      );

      let inGameType = targetCard.inGameType || "";
      let inGameAlignment = targetCard.inGameAlignment || "";
      if (
        !inGameType &&
        !inGameAlignment &&
        BattleCharacterClassifier.isHero(targetCard) &&
        BattleCharacterClassifier.isEvilCharacter(targetCard)
      ) {
        const isHeroSide =
          (BattleCharacterClassifier.isHero(effectiveLeader) && !BattleCharacterClassifier.isEvilCharacter(effectiveLeader)) ||
          player.sessionId === room.state?.activePlayer;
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
        { isAbilityAction: true, isBanded: true, battleEntryEffect: AST_ACTIONS.BAND }
      );

      if (!moveResult?.movedCards || moveResult.movedCards.length === 0) {
        logger.warn(
          `[BandHandler] Failed to band '${targetCard.Name}' (${targetCard.id}) to battlefield: ${moveResult?.error || "move rejected"}.`
        );
        continue;
      }

      const actualCard = moveResult.movedCards[0];

      // Set Banding flags
      actualCard.isBanded = true;
      actualCard.bandedTo = effectiveLeader?.id || "";

      // REG lines 958-960: Temporary control if banding allied character of another player
      if (isAllyFromOpponent) {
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
        AST_ACTIONS.BAND
      );
      if (entryRec?.entryId) battleEntryIds.push(entryRec.entryId);

      movedBandedCards.push(actualCard);
      bandedRecords.push({
        bandedCardId: actualCard.id,
        fromZone,
        previousControllerId,
        originalOwnerId: actualCard.originalOwnerId,
        isTemporaryControl: isAllyFromOpponent,
      });
      movedCardEntries.push({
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
        action: AST_ACTIONS.BAND,
        attachedCards,
      });
      movedCardEntries.push(...followRes.movedDescriptors);

      const allyText = isAllyFromOpponent ? " (allied character from opponent)" : "";
      logNames.push(`${formatCardLink(actualCard)}${allyText}`);
    }

    if (movedBandedCards.length === 0) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.BAND,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          bandedCards: [],
        },
        logEntry: `${player.name} attempts to band, but no character could enter battle.`,
      };
    }

    // Broadcast action telegraph for all banded characters
    ActionTelegraphService.send(room, {
      sourceCardId: leaderCard?.id,
      targetCardIds: movedBandedCards.map((c) => c.id),
      action: AST_ACTIONS.BAND,
      durationMs: 500,
    });

    // Step 1: verify battle statuses & recalculation before entering characters' Steps 2-8
    for (const actualCard of movedBandedCards) {
      BattleService.onCardEnteredBattle(room, player, actualCard, ZONES.BATTLEFIELD, {
        viaEffect: AST_ACTIONS.BAND,
        entryAlreadyRecorded: true,
        deferTriggerEvents: true,
      });
    }

    // Trigger battle entrance triggers in exact selected order (REG Ability Activation Order Step 5)
    const { BattleTriggerService } = require("../../services/BattleTriggerService");
    BattleTriggerService.onCardEnteredBattlefield(
      room,
      player,
      movedBandedCards,
      { from: bandedRecords[0].fromZone, to: ZONES.BATTLEFIELD }
    );

    const firstRecord = bandedRecords[0];
    const snapshot = {
      action: AST_ACTIONS.BAND,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || "",
      leaderCardId: leaderCard?.id || "",
      bandedCardId: firstRecord.bandedCardId,
      fromZone: firstRecord.fromZone,
      previousControllerId: firstRecord.previousControllerId,
      originalOwnerId: firstRecord.originalOwnerId,
      isTemporaryControl: firstRecord.isTemporaryControl,
      bandedCards: bandedRecords,
      movedCards: movedCardEntries,
    };
    if (battleEntryIds.length > 0) snapshot.battleEntryIds = battleEntryIds;
    if (phasePlaySeqs.length > 0) snapshot.phasePlaySeqs = phasePlaySeqs;

    return {
      success: true,
      snapshot,
      logEntry: `${player.name} bands ${logNames.join(", ")} into battle!`,
    };
  }

  /** @private */
  static _canBandInActiveBattle(room, leaderCard, effectiveLeader) {
    const isBattlePhase = room.state?.currentPhase === PHASES.BATTLE;
    const hasBattlefield = Boolean(room.state?.battlefield && room.state.battlefield.length > 0);
    const sourceIsCharacter = Boolean(
      leaderCard && (BattleCharacterClassifier.isHero(leaderCard) || BattleCharacterClassifier.isEvilCharacter(leaderCard))
    );
    const leaderInBattle = sourceIsCharacter
      ? leaderCard.zone === ZONES.BATTLEFIELD
      : Boolean(effectiveLeader && effectiveLeader.zone === ZONES.BATTLEFIELD);
    return isBattlePhase && hasBattlefield && leaderInBattle;
  }

  /**
   * Resolves eligible character targets for banding by delegating to TargetSelectionService
   * so explicit target `scope` and `zone_owner` constraints are honored (REG lines 454, 957).
   *
   * @private
   * @param {import('../../rooms/GameRoom').GameRoom} room Active room.
   * @param {object} actingPlayer Acting player.
   * @param {object} targetDef AST target definition.
   * @param {object} [leaderCard] Character leading the band.
   * @param {object} [sourceCard] Source card executing the ability.
   * @param {object|null} [actorCard] Optional actor card context.
   * @returns {{ eligibleCardIds: string[], minTargets: number, maxTargets: number, requiresSelection: boolean }}
   */
  static _resolveEligibleCandidates(room, actingPlayer, targetDef, leaderCard, sourceCard = leaderCard, actorCard = null) {
    const protectionSource = sourceCard || leaderCard;
    const eligible = TargetSelectionService.resolveEligibleTargets(room, actingPlayer, targetDef, {
      room,
      sourceCard: protectionSource,
      actorCard,
      actionType: AST_ACTIONS.BAND,
    });
    const nonBattlefieldIds = (eligible.eligibleCardIds || []).filter((id) => {
      const candidate = room.cardLookup?.get(id);
      return candidate ? candidate.zone !== ZONES.BATTLEFIELD : true;
    });
    return {
      eligibleCardIds: nonBattlefieldIds,
      minTargets: eligible.minTargets ?? 0,
      maxTargets: eligible.maxTargets ?? 1,
      requiresSelection: Boolean(eligible.requiresSelection),
    };
  }
}

module.exports = { BandHandler };

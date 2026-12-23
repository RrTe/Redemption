// server/src/ast/handlers/ConvertHandler.js
const { ZONES } = require("../../../../shared/zones");
const { ALIGNMENTS, CARD_TYPES } = require("../../../../shared/card-constants");
const {
  AST_ACTIONS,
  AST_SELECTION_MODES,
  AST_TRIGGER_EVENTS,
} = require("../../../../shared/astConstants");
const { TargetSelectionService } = require("../TargetSelectionService");
const { SelectorComposer } = require("../../../../shared/rules/SelectorComposer");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { AttachedCardService } = require("../AttachedCardService");
const { moveCard } = require("../../services/cardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { SpecialInitiativeService } = require("../../services/SpecialInitiativeService");
const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
const { ReplacementEffectService } = require("../../services/ReplacementEffectService");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { CardRepository } = require("../../../../shared/CardRepository");
const { AbilityLookup } = require("../AbilityLookup");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

/**
 * Handler for executing the AST `convert` action in accordance with REG v11.1.0.
 * Supports alignment/type flips (Good <-> Evil), dual-sided meekness swaps,
 * battle-to-territory return for characters converted in battle, and full Chronicle Undo snapshots.
 */
class ConvertHandler {
  /**
   * Executes a `convert` AST effect step.
   *
   * @param {object} context Execution context.
   * @returns {{ success: boolean, snapshot: object|null, logEntry?: string, error?: string, awaitingSpecialInitiative?: boolean, awaitingConfirmation?: boolean }}
   */
  static execute(context) {
    const { room, player, effect, item, options = {}, previousSnapshot = null } = context;
    if (!room || !player) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const targetDef = effect?.target || {};
    const sourceCard = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    const actorCard = options.actorCard || context.actorCard || null;
    const countInfo = parseTargetCount(targetDef, effect?.count, {
      room,
      player,
      sourceCard,
      previousSnapshot,
      options,
    });

    const targets = this._resolveTargets(
      room,
      player,
      targetDef,
      options,
      countInfo,
      sourceCard,
      previousSnapshot,
      actorCard
    );

    if (targets.length === 0) {
      logger.info("[ConvertHandler] No eligible targets found for convert.");
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.CONVERT,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          convertChanges: [],
          movedCards: [],
        },
        logEntry: `${player.name} finds no eligible targets to convert.`,
      };
    }

    const siResult = SpecialInitiativeService.checkAndTrigger(
      room,
      player,
      targets,
      item,
      options,
      "targeted for convert"
    );
    if (siResult) return siResult;

    const replRes = ReplacementEffectService.interceptTargets(
      room,
      player,
      targets,
      ({ card, owner }) => {
        const events = [AST_TRIGGER_EVENTS.WOULD_BE_CONVERTED];
        const isOpponentOwned = (card.controllerId || owner?.sessionId) !== player.sessionId;
        if (isOpponentOwned || (sourceCard && ProtectionService.isHarmful(card, sourceCard))) {
          events.push(AST_TRIGGER_EVENTS.WOULD_BE_HARMED);
        }
        if (card.zone === ZONES.BATTLEFIELD && !this._isMeekConversionRequest(card, effect, targetDef)) {
          events.push(AST_TRIGGER_EVENTS.WOULD_BE_REMOVED_FROM_BATTLE);
        }
        return events;
      },
      { item, sourceCard, ability: context.ability || null, originalAction: AST_ACTIONS.CONVERT, options }
    );
    if (replRes.awaitingConfirmation) {
      return { success: true, handled: true, awaitingConfirmation: true };
    }
    if (replRes.awaitingTargetSelection) {
      return { success: true, handled: true, awaitingTargetSelection: true };
    }
    const effectiveTargets = replRes.remainingTargets;

    if (effectiveTargets.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: item?.cardId,
        targetCardIds: effectiveTargets.map((t) => t.card.id),
        action: AST_ACTIONS.CONVERT,
        durationMs: 500,
      });
    }
    if (options.specialInitiativeDeclined && room.state?.battle) {
      room.state.battle.specialInitiativePlayerId = "";
    }

    const convertChanges = [];
    const movedSnapshots = [];
    const attachmentChanges = [];
    const logEntries = [];
    let battlefieldAffected = Boolean(replRes.battlefieldAffected);

    for (const { card, owner } of effectiveTargets) {
      const fromZone = card.zone;
      const previousControllerId = card.controllerId || owner?.sessionId || "";
      const prevInGameAlignment = card.inGameAlignment || "";
      const prevInGameType = card.inGameType || "";
      const prevInGameBrigade = card.inGameBrigade || "";
      const prevIsFlipped = Boolean(card.isFlipped);

      const conversion = this._computeConversion(card, effect, targetDef, options);
      if (!conversion.changed) continue;

      if (fromZone === ZONES.BATTLEFIELD) {
        battlefieldAffected = true;
      }

      const preSnapshot = MoveCardSnapshotHelper.createSnapshot(card, fromZone, owner);

      // Apply conversion properties
      card.inGameAlignment = conversion.nextInGameAlignment;
      card.inGameType = conversion.nextInGameType;
      card.inGameBrigade = conversion.nextInGameBrigade;
      card.isFlipped = conversion.nextIsFlipped;

      const changeRecord = {
        cardId: card.id,
        prevInGameAlignment,
        prevInGameType,
        prevInGameBrigade,
        prevIsFlipped,
        prevControllerId: previousControllerId,
        nextInGameAlignment: conversion.nextInGameAlignment,
        nextInGameType: conversion.nextInGameType,
        nextInGameBrigade: conversion.nextInGameBrigade,
        nextIsFlipped: conversion.nextIsFlipped,
      };

      // REG 1299-1300: Character in battle whose alignment changes returns to permanent controller's territory.
      const destZone = this._resolveDestinationZone(fromZone, conversion, effect);
      if (destZone && destZone !== fromZone) {
        const trueOwnerId = card.originalOwnerId || card.ownerId || previousControllerId;
        const destPlayer =
          destZone === ZONES.LAND_OF_BONDAGE
            ? (owner || room.state.players.get(previousControllerId) || player)
            : (room.state.players.get(trueOwnerId) || owner || player);

        const attachedCards = AttachedCardService.collectAttachedCards(room, card.id);
        const moveResult = moveCard(
          owner || destPlayer,
          room.state,
          room.cardLookup,
          fromZone,
          destZone,
          card.id,
          1,
          { targetPlayerId: destPlayer.sessionId },
          conversion.nextInGameType,
          conversion.nextInGameAlignment,
          { isAbilityAction: true }
        );

        if (moveResult.success && moveResult.movedCards.length > 0) {
          const moved = moveResult.movedCards[0];
          moved.isFlipped = conversion.nextIsFlipped;
          movedSnapshots.push({
            cardId: card.id,
            fromZone,
            toZone: moved.zone || destZone,
            ownerId: owner?.sessionId || previousControllerId,
            previousControllerId,
            fromIndex: preSnapshot.index,
            cardSnapshot: preSnapshot,
          });
          changeRecord.nextControllerId = moved.controllerId || destPlayer.sessionId;
          attachmentChanges.push(
            ...AttachedCardService.handleMovedHost(room, moved, {
              toZone: moved.zone || destZone,
              destPlayer,
              action: AST_ACTIONS.CONVERT,
              attachedCards,
            })
          );
          logEntries.push(
            `${formatCardLink(moved)} is converted to ${conversion.nextInGameAlignment || conversion.nextInGameType} and moves to ${destZone}.`
          );
        }
      } else {
        logEntries.push(
          conversion.isMeekConversion
            ? `${formatCardLink(card)} is converted to meek.`
            : `${formatCardLink(card)} is converted to ${conversion.nextInGameAlignment || conversion.nextInGameType}.`
        );
      }

      convertChanges.push(changeRecord);
    }

    if (battlefieldAffected) {
      BattleService.recalculate(room);
    }

    for (const change of convertChanges) {
      const targetCard = room.cardLookup?.get(change.cardId);
      if (targetCard) {
        const ctx = {
          subjectCards: [targetCard],
          triggerSourceCard: sourceCard,
          actingPlayer: player,
        };
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_CONVERT, ctx);
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_CONVERTED, ctx);
      }
    }

    const snapshot = {
      action: AST_ACTIONS.CONVERT,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || "",
      convertChanges,
      movedCards: movedSnapshots,
      targetCardIds: convertChanges.map((c) => c.cardId),
    };
    if (attachmentChanges.length > 0) snapshot.attachmentChanges = attachmentChanges;
    if (replRes.replacementSnapshots.length > 0) snapshot.replacementSnapshots = replRes.replacementSnapshots;

    return {
      success: true,
      snapshot,
      logEntry: logEntries.join(" ") || `${player.name} converts ${convertChanges.length} card(s).`,
    };
  }

  /** @private */
  static _resolveTargets(room, actingPlayer, targetDef, options, countInfo, sourceCard, previousSnapshot, actorCard) {
    const count = typeof countInfo === "number" ? countInfo : countInfo.count;
    const hasDynamic = Boolean(typeof countInfo === "object" && countInfo?.hasDynamic);

    if (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      const owner = room.state.players.get(sourceCard.controllerId || sourceCard.ownerId) || actingPlayer;
      return [{ card: sourceCard, owner }];
    }

    let explicitIds = Array.isArray(options.targetCardIds) ? options.targetCardIds : [];
    if (explicitIds.length === 0 && targetDef.selection_mode === AST_SELECTION_MODES.CHAINED_TARGET) {
      if (Array.isArray(previousSnapshot?.movedCards) && previousSnapshot.movedCards.length > 0) {
        explicitIds = previousSnapshot.movedCards.map((c) => c.cardId);
      } else if (Array.isArray(previousSnapshot?.convertChanges) && previousSnapshot.convertChanges.length > 0) {
        explicitIds = previousSnapshot.convertChanges.map((c) => c.cardId);
      }
    }

    const candidates = [];
    const hasAnyOf = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0;
    const zoneOwner = hasAnyOf ? SelectorComposer.resolveScanZoneOwner(targetDef) : (targetDef.zone_owner || "either");
    const playersToScan = TargetSelectionService._getPlayersToScan(room, actingPlayer, zoneOwner);
    const effectiveScope = hasAnyOf ? SelectorComposer.collectEffectiveScopes(targetDef, "in_play") : targetDef.scope;
    const zoneNames = TargetSelectionService.resolveZonesForAction(effectiveScope, AST_ACTIONS.CONVERT, targetDef);
    const isAutoAll = targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_ALL && !hasDynamic;

    for (const p of playersToScan) {
      for (const zName of zoneNames) {
        const zoneCards = TargetSelectionService.getLogicalZoneCards(room, p, zName);
        for (const card of zoneCards) {
          if (explicitIds.length > 0 && !explicitIds.includes(card.id)) continue;
          const filterCtx = {
            room,
            actingPlayer,
            sourceCard,
            actorCard,
            actionType: AST_ACTIONS.CONVERT,
            candidateZone: zName,
            candidateOwnerId: p.sessionId,
            previousSnapshot,
          };
          if (TargetSelectionService.matchesFilter(card, targetDef, filterCtx)) {
            candidates.push({ card, owner: p });
            if (!isAutoAll && candidates.length >= count) return candidates;
          }
        }
      }
    }

    return candidates;
  }

  /**
   * Computes the target alignment, type, and flip state for a card conversion per REG v11.1.0.
   *
   * @private
   */
  static _computeConversion(card, effect, targetDef, options = {}) {
    const currentAlignment = String(card.inGameAlignment || card.Alignment || "").trim();
    const currentType = String(card.inGameType || card.Type || "").trim();
    const currentBrigade = String(card.inGameBrigade || card.Brigade || "").trim();
    const currentFlipped = Boolean(card.isFlipped);
    const requestedBrigade = String(
      options?.targetBrigade || effect?.target_brigade || effect?.brigade || ""
    ).trim();

    // Dual-sided meekness / inactive-identity swap (REG 1286-1292):
    // Flips to bottom meek side, preserves alignment/type and current zone (e.g. stays in battle).
    if (this._isMeekConversionRequest(card, effect, targetDef)) {
      if (currentFlipped) {
        return {
          changed: false,
          isMeekConversion: true,
          alignmentChanged: false,
          nextInGameAlignment: card.inGameAlignment || "",
          nextInGameType: card.inGameType || "",
          nextInGameBrigade: card.inGameBrigade || "",
          nextIsFlipped: currentFlipped,
        };
      }
      return {
        changed: true,
        isMeekConversion: true,
        alignmentChanged: false,
        nextInGameAlignment: card.inGameAlignment || "",
        nextInGameType: card.inGameType || "",
        nextInGameBrigade: card.inGameBrigade || "",
        nextIsFlipped: true,
      };
    }

    // Conversion to Lost Soul (e.g., destination === "land_of_bondage")
    if (effect?.destination === "land_of_bondage" && !currentType.toLowerCase().includes("lost soul")) {
      return {
        changed: true,
        alignmentChanged: true,
        nextInGameAlignment: "Neutral",
        nextInGameType: CARD_TYPES.LOST_SOUL,
        nextInGameBrigade: "",
        nextIsFlipped: currentFlipped,
      };
    }

    // Standard opposite-alignment conversion (Good <-> Evil)
    const alignLower = currentAlignment.toLowerCase();
    let nextAlignment = currentAlignment;
    if (alignLower === "good" || alignLower.includes("good")) {
      nextAlignment = ALIGNMENTS.EVIL;
    } else if (alignLower === "evil" || alignLower.includes("evil")) {
      nextAlignment = ALIGNMENTS.GOOD;
    } else if (currentType.toLowerCase().includes("hero") || currentType.toLowerCase() === "ge") {
      nextAlignment = ALIGNMENTS.EVIL;
    } else if (currentType.toLowerCase().includes("evil") || currentType.toLowerCase() === "ee") {
      nextAlignment = ALIGNMENTS.GOOD;
    }

    const alignmentChanged = nextAlignment.toLowerCase() !== alignLower;
    const brigadeChanged = Boolean(requestedBrigade) && requestedBrigade.toLowerCase() !== currentBrigade.toLowerCase();
    if (!alignmentChanged && !brigadeChanged) {
      return {
        changed: false,
        alignmentChanged: false,
        nextInGameAlignment: currentAlignment,
        nextInGameType: currentType,
        nextInGameBrigade: card.inGameBrigade || "",
        nextIsFlipped: currentFlipped,
      };
    }

    const nextType = alignmentChanged ? this._flipCardTypeForAlignment(currentType, nextAlignment) : currentType;
    return {
      changed: true,
      alignmentChanged,
      nextInGameAlignment: nextAlignment,
      nextInGameType: nextType,
      nextInGameBrigade: requestedBrigade || (card.inGameBrigade || ""),
      nextIsFlipped: currentFlipped,
    };
  }

  /**
   * Inspects dual-sided meek metadata across AST logic, card instance, and repository.
   *
   * @private
   */
  static _inspectMeekSides(card) {
    if (!card) return { hasDualSides: false, topIsMeek: false, bottomIsMeek: false };
    const logicSides = card.templateId ? AbilityLookup.getCardLogic(card.templateId)?.sides : null;
    if (logicSides && (logicSides.top || logicSides.bottom)) {
      return {
        hasDualSides: Boolean(logicSides.top && logicSides.bottom),
        topIsMeek: Boolean(logicSides.top?.is_meek),
        bottomIsMeek: Boolean(logicSides.bottom?.is_meek),
      };
    }

    const rawSides = card.sides;
    if (rawSides && !Array.isArray(rawSides) && (rawSides.top || rawSides.bottom)) {
      return {
        hasDualSides: Boolean(rawSides.top && rawSides.bottom),
        topIsMeek: Boolean(rawSides.top?.is_meek ?? rawSides.top?.IsMeek),
        bottomIsMeek: Boolean(rawSides.bottom?.is_meek ?? rawSides.bottom?.IsMeek),
      };
    }

    const dbCard = card.templateId ? CardRepository.getById(card.templateId) : null;
    const sides = Array.isArray(card.sides) && card.sides.length > 1 ? card.sides : dbCard?.sides;
    if (Array.isArray(sides) && sides.length > 1) {
      return {
        hasDualSides: true,
        topIsMeek: Boolean(sides[0]?.is_meek ?? sides[0]?.IsMeek),
        bottomIsMeek: Boolean(sides[1]?.is_meek ?? sides[1]?.IsMeek),
      };
    }

    return { hasDualSides: false, topIsMeek: false, bottomIsMeek: false };
  }

  /** @private */
  static _isMeekConversionRequest(card, effect, targetDef) {
    if (effect?.is_meek === true || targetDef?.is_meek === true) return true;
    const isSelfConvert = targetDef?.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF;
    if (!isSelfConvert || Boolean(card?.isFlipped)) return false;
    const { topIsMeek, bottomIsMeek } = this._inspectMeekSides(card);
    return bottomIsMeek && !topIsMeek;
  }

  /** @private */
  static _flipCardTypeForAlignment(currentType, nextAlignment) {
    const norm = String(currentType || "").toLowerCase().trim();
    const isEvil = String(nextAlignment || "").toLowerCase() === "evil";

    if (norm === "hero" || norm === "evil character" || norm === "ec") {
      return isEvil ? CARD_TYPES.EC : CARD_TYPES.HERO;
    }
    if (norm === "ge" || norm === "good enhancement" || norm === "ee" || norm === "evil enhancement") {
      return isEvil ? CARD_TYPES.EE : CARD_TYPES.GE;
    }
    return currentType;
  }

  /** @private */
  static _resolveDestinationZone(fromZone, conversion, effect) {
    if (effect?.destination === "land_of_bondage" && fromZone !== ZONES.LAND_OF_BONDAGE) {
      return ZONES.LAND_OF_BONDAGE;
    }
    if (fromZone === ZONES.BATTLEFIELD && conversion.alignmentChanged) {
      return ZONES.TERRITORY;
    }
    if (effect?.destination === "territory" && fromZone === ZONES.BATTLEFIELD) {
      return ZONES.TERRITORY;
    }
    return fromZone;
  }
}

module.exports = { ConvertHandler };

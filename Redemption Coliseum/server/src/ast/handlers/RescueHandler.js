// server/src/ast/handlers/RescueHandler.js
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { PHASES } = require("../../../../shared/phases");
const { STANDARD_WIN_SOULS } = require("../../../../shared/card-constants");
const {
  AST_ACTIONS,
  AST_SCOPES,
  AST_SELECTION_MODES,
} = require("../../../../shared/astConstants");
const { SelectorComposer } = require("../../../../shared/rules/SelectorComposer");
const { MovementRules } = require("../../../../shared/rules/MovementRules");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ContextScopeHelper } = require("../ContextScopeHelper");
const { AttachedCardService } = require("../AttachedCardService");
const { BattleCharacterClassifier } = require("../../services/BattleCharacterClassifier");
const { SpecialInitiativeService } = require("../../services/SpecialInitiativeService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { VictoryService } = require("../../services/VictoryService");
const { RestrictService } = require("../../services/RestrictService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

/**
 * Handler for executing the `rescue` AST action (e.g. Son of God and rescue abilities).
 * Moves eligible Lost Souls or humans to the acting player's Land of Redemption,
 * enforces REG protection & targeting rules, and triggers the central 5-soul victory check.
 */
class RescueHandler {
  /**
   * Executes a rescue effect step.
   *
   * @param {object} context Execution context.
   * @param {import('../../rooms/GameRoom').GameRoom} context.room Active game room.
   * @param {object} context.player Acting player.
   * @param {object} context.effect AST effect node.
   * @param {object} context.item Chronicle item being executed.
   * @param {object} [context.options] Optional parameters (`targetCardIds`, etc.).
   * @param {object} [context.previousSnapshot] Snapshot from previous step.
   * @returns {{ success: boolean, snapshot: object, logEntry?: string, error?: string }}
   */
  static execute(context) {
    const { room, player, effect, item, options = {}, previousSnapshot = null } = context;
    if (!room || !player) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const action = AST_ACTIONS.RESCUE;
    const rescueRestrict = RestrictService.checkRestriction(room, {
      action,
      playerId: player.sessionId,
      scope: effect?.target?.scope,
    });
    if (rescueRestrict.restricted) {
      return {
        success: true,
        snapshot: {
          action,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          movedCards: [],
        },
        logEntry: `${player.name} cannot rescue (${rescueRestrict.reason}).`,
      };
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
      actorCard,
      context
    );

    if (targets.length === 0) {
      logger.info("[RescueHandler] No eligible targets found for rescue.");
      return {
        success: true,
        snapshot: {
          action,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          movedCards: [],
        },
        logEntry: `${player.name} finds no eligible targets to rescue.`,
      };
    }

    // REG 2485: A winning rescue cannot be interrupted; otherwise check Special Initiative for battle characters
    const currentSouls = VictoryService.getRedeemedSoulCount(player);
    const isWinningRescue = currentSouls + targets.length >= STANDARD_WIN_SOULS;
    const battleTargets = targets.filter((t) => t.card?.zone === ZONES.BATTLEFIELD);
    if (!isWinningRescue && battleTargets.length > 0) {
      const siResult = SpecialInitiativeService.checkAndTrigger(
        room,
        player,
        battleTargets,
        item,
        options,
        "targeted for rescue"
      );
      if (siResult) return siResult;
    }

    ActionTelegraphService.send(room, {
      sourceCardId: item?.cardId,
      targetCardIds: targets.map((t) => t.card.id),
      action,
      durationMs: 500,
    });

    if (options.specialInitiativeDeclined && room.state?.battle) {
      room.state.battle.specialInitiativePlayerId = "";
    }

    const movedSnapshots = [];
    const attachmentChanges = [];
    const logEntries = [];
    const processedIds = new Set();
    const prevRedeemedSouls = Number(player.redeemedSouls || 0);

    for (const { card, owner } of targets) {
      if (!card || processedIds.has(card.id)) continue;
      const fromZone = card.zone;
      const previousControllerId = card.controllerId || owner?.sessionId;
      const coll = getZoneCollection(owner, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === card.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(card, fromZone, owner, fromIndex);
      const attachedCards = AttachedCardService.collectAttachedCards(room, card.id);

      const moveRes = moveCard(
        player,
        room.state,
        room.cardLookup,
        fromZone,
        ZONES.LAND_OF_REDEMPTION,
        card.id,
        1,
        { targetPlayerId: player.sessionId },
        "",
        "",
        { isAbilityAction: true }
      );

      const moved = moveRes?.movedCards?.[0];
      if (!moved) continue;

      processedIds.add(card.id);
      movedSnapshots.push({
        cardId: card.id,
        name: card.Name,
        fromZone,
        toZone: moved.zone || ZONES.LAND_OF_REDEMPTION,
        ownerId: player.sessionId,
        previousControllerId,
        fromIndex,
        cardSnapshot,
      });
      logEntries.push(
        `${player.name} rescues ${formatCardLink(moved)} to their Land of Redemption.`
      );

      // REG 2474: Discard all cards equipped/placed/activated on the rescued card
      const followRes = AttachedCardService.handleMovedHost(room, moved, {
        toZone: ZONES.LAND_OF_REDEMPTION,
        destPlayer: player,
        action,
        attachedCards,
      });
      for (const desc of followRes.movedDescriptors) {
        processedIds.add(desc.cardId);
        movedSnapshots.push(desc);
      }
      attachmentChanges.push(...followRes.attachmentChanges);
      logEntries.push(...followRes.logEntries);
    }

    const rescuedCount = movedSnapshots.filter(
      (s) => s.toZone === ZONES.LAND_OF_REDEMPTION && s.fromZone !== ZONES.LAND_OF_REDEMPTION
    ).length;

    const redeemedSoulChanges = [];
    if (rescuedCount > 0) {
      redeemedSoulChanges.push({
        playerId: player.sessionId,
        prevRedeemedSouls,
      });
      VictoryService.syncRedeemedSouls(player, { delta: rescuedCount });
    }

    // REG 3311 / 4524: Only non-Dominant cards played in battle mark the battle rescue attempt as succeeded
    let rescueAlreadySucceededChange = null;
    const isBattlefieldNonDominant = Boolean(
      sourceCard &&
      !BattleCharacterClassifier.isDominant(sourceCard) &&
      (sourceCard.zone === ZONES.BATTLEFIELD ||
        room.state.battlefield?.some((c) => c.id === sourceCard.id))
    );
    if (
      rescuedCount > 0 &&
      room.state.currentPhase === PHASES.BATTLE &&
      room.state.battle &&
      isBattlefieldNonDominant
    ) {
      rescueAlreadySucceededChange = {
        prevValue: Boolean(room.state.battle.rescueAlreadySucceeded),
      };
      room.state.battle.rescueAlreadySucceeded = true;
    }

    if (movedSnapshots.some((s) => s.fromZone === ZONES.BATTLEFIELD)) {
      BattleService.recalculate(room);
    }

    if (rescuedCount > 0) {
      VictoryService.checkVictory(room, {
        preferredWinnerId: player.sessionId,
        reason: "souls",
      });
      if (!room.state?.winnerId) {
        const { AST_TRIGGER_EVENTS } = require("../../../../shared/astConstants");
        const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
        for (const snap of movedSnapshots) {
          if (snap.toZone !== ZONES.LAND_OF_REDEMPTION || snap.fromZone === ZONES.LAND_OF_REDEMPTION) continue;
          const soul = room.cardLookup?.get(snap.cardId);
          if (!soul) continue;
          const prevOwnerId = snap.previousControllerId || soul.originalOwnerId || soul.ownerId || "";
          const ctx = {
            subjectCard: soul,
            triggerSourceCard: sourceCard || null,
            extraSourceCards: [soul],
            subjectControllerOverrides: prevOwnerId ? { [soul.id]: prevOwnerId } : null,
          };
          TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_RESCUED, ctx);
          TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_RESCUE, ctx);
        }
      }
    }

    const snapshot = {
      action,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || "",
      movedCards: movedSnapshots,
    };
    if (attachmentChanges.length > 0) snapshot.attachmentChanges = attachmentChanges;
    if (redeemedSoulChanges.length > 0) snapshot.redeemedSoulChanges = redeemedSoulChanges;
    if (rescueAlreadySucceededChange) {
      snapshot.rescueAlreadySucceededChange = rescueAlreadySucceededChange;
    }

    return {
      success: true,
      snapshot,
      logEntry:
        logEntries.join(" ") ||
        `${player.name} rescues ${rescuedCount} card(s).`,
    };
  }

  /** @private */
  static _resolveTargets(
    room,
    actingPlayer,
    targetDef,
    options,
    countInfo,
    sourceCard = null,
    previousSnapshot = null,
    actorCard = null,
    context = {}
  ) {
    const count = typeof countInfo === "number" ? countInfo : countInfo.count;
    const hasDynamic = Boolean(typeof countInfo === "object" && countInfo?.hasDynamic);
    const action = AST_ACTIONS.RESCUE;

    if (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (sourceCard.zone === ZONES.LAND_OF_REDEMPTION) return [];
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      const owner =
        room.state.players.get(sourceCard.controllerId || sourceCard.ownerId) || actingPlayer;
      return [{ card: sourceCard, owner }];
    }

    const { explicitIds, abortedEmptyContext } = ContextScopeHelper.resolveScopedExplicitIds(
      targetDef,
      options,
      {
        previousSnapshot,
        stepSnapshots: context?.stepSnapshots,
        accumulatedSnapshots: context?.accumulatedSnapshots,
      }
    );
    if (abortedEmptyContext) return [];

    const candidates = [];
    const hasAnyOf = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0;
    const zoneOwner = hasAnyOf
      ? SelectorComposer.resolveScanZoneOwner(targetDef)
      : (targetDef.zone_owner || "either");
    const playersToScan = TargetSelectionService._getPlayersToScan(room, actingPlayer, zoneOwner);
    const effectiveScope = hasAnyOf
      ? SelectorComposer.collectEffectiveScopes(targetDef, AST_SCOPES.IN_PLAY)
      : targetDef.scope;
    const zoneNames = TargetSelectionService.resolveZonesForAction(
      effectiveScope,
      action,
      targetDef
    ).filter((z) => z !== ZONES.LAND_OF_REDEMPTION);

    for (const p of playersToScan) {
      const isSelf = p.sessionId === actingPlayer.sessionId;
      for (const zName of zoneNames) {
        const zoneCards = TargetSelectionService.getLogicalZoneCards(room, p, zName);
        for (const card of zoneCards) {
          if (!card || card.zone === ZONES.LAND_OF_REDEMPTION) continue;
          // REG 2478: Lost Souls targeted for rescue must be in an opponent's Land of Bondage
          if (MovementRules.isLostSoul(card) && zName === ZONES.LAND_OF_BONDAGE && isSelf) {
            continue;
          }
          if (explicitIds.length > 0 && !explicitIds.includes(card.id)) continue;
          const filterCtx = {
            room,
            actingPlayer,
            sourceCard,
            actorCard,
            actionType: action,
            candidateZone: zName,
            candidateOwnerId: p.sessionId,
            previousSnapshot,
          };
          if (TargetSelectionService.matchesFilter(card, targetDef, filterCtx)) {
            candidates.push({ card, owner: p });
            if (!hasDynamic && candidates.length >= count) return candidates;
          }
        }
      }
    }

    if (hasDynamic && explicitIds.length === 0) {
      const resolved = parseTargetCount(targetDef, undefined, {
        room,
        player: actingPlayer,
        sourceCard,
        eligibleCount: candidates.length,
        previousSnapshot,
        options,
      });
      return candidates.slice(0, resolved.count);
    }

    return candidates.slice(0, count);
  }
}

module.exports = { RescueHandler };

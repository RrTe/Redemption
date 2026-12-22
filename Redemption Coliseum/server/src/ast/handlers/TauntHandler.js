// server/src/ast/handlers/TauntHandler.js
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SCOPES, AST_SELECTION_MODES, AST_TRIGGER_EVENTS } = require("../../../../shared/astConstants");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { AttachedCardService } = require("../AttachedCardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { PhasePlayTracker } = require("../../services/PhasePlayTracker");
const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

const DEFAULT_DURATION = "until_end_of_battle";

/**
 * AST handler for `taunt` effects (REG v11.1.0 Taunt).
 * Marks opposing character(s) as taunted (compelling bot/player blocking priority)
 * and, when `destination === "battle"`, pulls eligible target character(s) into
 * the Field of Battle under their owner's control.
 */
class TauntHandler {
  /**
   * Executes a `taunt` AST effect step.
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
    const duration = String(effect.duration || DEFAULT_DURATION).toLowerCase().trim() || DEFAULT_DURATION;
    const pullIntoBattle = String(effect.destination || "").toLowerCase().trim() === AST_SCOPES.BATTLE;

    const resolved = this._resolveTargets(room, player, targetDef, sourceCard, options, previousSnapshot);
    if (resolved.awaitingTargetSelection) return resolved;

    const tauntChanges = [];
    const movedCards = [];
    const battleEntryIds = [];
    const phasePlaySeqs = [];
    const affectedCards = [];

    for (const target of resolved) {
      if (!target) continue;
      if (
        sourceCard &&
        target.controllerId !== player.sessionId &&
        ProtectionService.isProtected(target, sourceCard, AST_ACTIONS.TAUNT, { room, actorCard: sourceCard })
      ) {
        continue;
      }

      let liveCard = target;
      const fromZone = target.zone;
      if (pullIntoBattle && fromZone !== ZONES.BATTLEFIELD) {
        const ownerId = target.controllerId || target.originalOwnerId || target.ownerId;
        const owner = (ownerId && room.state.players?.get?.(ownerId)) || player;
        const coll = getZoneCollection(owner, room.state, fromZone);
        const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === target.id) : -1;
        const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(target, fromZone, owner, fromIndex);
        const attachedCards = AttachedCardService.collectAttachedCards(room, target.id);

        const moveRes = moveCard(
          owner,
          room.state,
          room.cardLookup,
          fromZone,
          ZONES.BATTLEFIELD,
          target.id,
          1,
          { targetPlayerId: owner.sessionId },
          target.inGameType || "",
          target.inGameAlignment || "",
          { isAbilityAction: true, battleEntryEffect: AST_ACTIONS.TAUNT }
        );
        const moved = moveRes?.movedCards?.[0];
        if (moved) {
          liveCard = moved;
          const seq = PhasePlayTracker.recordCardPlayed(room, moved, owner.sessionId, {
            fromZone,
            toZone: ZONES.BATTLEFIELD,
          });
          if (seq) phasePlaySeqs.push(seq);
          const entryRec = BattleService.recordCharacterEnteredBattle(
            room,
            owner,
            moved,
            fromZone,
            ZONES.BATTLEFIELD,
            AST_ACTIONS.TAUNT
          );
          if (entryRec?.entryId) battleEntryIds.push(entryRec.entryId);

          movedCards.push({
            cardId: moved.id,
            name: moved.Name,
            fromZone,
            toZone: ZONES.BATTLEFIELD,
            ownerId: owner.sessionId,
            previousControllerId: ownerId,
            fromIndex,
            cardSnapshot,
          });
          const followRes = AttachedCardService.handleMovedHost(room, moved, {
            toZone: ZONES.BATTLEFIELD,
            destPlayer: owner,
            action: AST_ACTIONS.TAUNT,
            attachedCards,
          });
          movedCards.push(...followRes.movedDescriptors);
        }
      }

      const prevIsTaunted = Boolean(liveCard.isTaunted);
      const prevTaunt = liveCard._taunt ? { ...liveCard._taunt } : null;
      const nextTaunt = {
        sourceCardId: sourceCard?.id || item?.cardId || "",
        taunterPlayerId: player.sessionId,
        duration,
      };
      liveCard.isTaunted = true;
      liveCard._taunt = nextTaunt;

      tauntChanges.push({
        cardId: liveCard.id,
        prevIsTaunted,
        prevTaunt,
        newIsTaunted: true,
        newTaunt: nextTaunt,
      });
      affectedCards.push(liveCard);
    }

    if (sourceCard?.id && affectedCards.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: affectedCards.map((c) => c.id),
        action: AST_ACTIONS.TAUNT,
        durationMs: 500,
      });
    }

    if (movedCards.length > 0) {
      BattleService.recalculate(room);
    }

    if (affectedCards.length > 0) {
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_TAUNT, {
        subjectCards: affectedCards,
        sourceCard,
      });
    }

    const logEntry =
      affectedCards.length === 0
        ? `${player.name}'s taunt effect has no eligible targets.`
        : `${player.name} taunts ${
            affectedCards.length === 1
              ? formatCardLink(affectedCards[0], "card")
              : `${affectedCards.length} character(s)`
          }${movedCards.length > 0 ? " into battle" : ""}.`;
    logger.info(`[TauntHandler] ${logEntry}`);

    const snapshot = {
      action: AST_ACTIONS.TAUNT,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || sourceCard?.id || "",
      duration,
      tauntChanges,
      movedCards,
    };
    if (battleEntryIds.length > 0) snapshot.battleEntryIds = battleEntryIds;
    if (phasePlaySeqs.length > 0) snapshot.phasePlaySeqs = phasePlaySeqs;

    return {
      success: true,
      snapshot,
      logEntry,
    };
  }

  /**
   * Expires duration-bound taunt markers across all zones.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string[]} expiredDurations Duration identifiers to clear.
   */
  static expireTauntEffects(roomOrState, expiredDurations) {
    const state = roomOrState?.state || roomOrState;
    if (!state || !Array.isArray(expiredDurations) || expiredDurations.length === 0) return;
    const set = new Set(expiredDurations);

    const clearCard = (card) => {
      if (!card || !card._taunt) return;
      if (card._taunt.duration === "permanent") return;
      if (set.has(card._taunt.duration)) {
        card.isTaunted = false;
        card._taunt = null;
      }
    };

    for (const c of state.battlefield || []) clearCard(c);
    if (state.players && typeof state.players.forEach === "function") {
      state.players.forEach((p) => {
        if (!p) return;
        for (const list of [p.territory, p.land_of_bondage, p.set_aside, p.hand]) {
          for (const c of list || []) clearCard(c);
        }
      });
    }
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
      actionType: AST_ACTIONS.TAUNT,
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
          action: AST_ACTIONS.TAUNT,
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

module.exports = { TauntHandler };

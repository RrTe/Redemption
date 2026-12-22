// server/src/ast/handlers/FirstStrikeHandler.js
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

/**
 * AST handler for `first strike` effects (REG v11.1.0 p. 47 / First Strike).
 * Grants active First Strike to eligible character(s) until the specified duration expires
 * (default: `until_end_of_phase`). Recalculates battle initiative immediately and supports
 * full Chronicle Undo / Reapply rollback.
 */
class FirstStrikeHandler {
  /**
   * Executes a `first strike` AST effect step.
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

    const duration = String(effect.duration || "until_end_of_phase").toLowerCase().trim();
    const firstStrikeChanges = [];
    const affectedIds = [];
    let battlefieldAffected = false;

    for (const target of resolved) {
      if (!target) continue;
      if (
        sourceCard &&
        target.controllerId !== player.sessionId &&
        ProtectionService.isProtected(target, sourceCard, AST_ACTIONS.FIRST_STRIKE, { room, actorCard: sourceCard })
      ) {
        continue;
      }

      const prevHasFirstStrike = Boolean(target.hasFirstStrike);
      const prevDuration = target._firstStrikeDuration || "";

      target.hasFirstStrike = true;
      target._firstStrikeDuration = duration;

      firstStrikeChanges.push({
        cardId: target.id,
        prevHasFirstStrike,
        newHasFirstStrike: true,
        prevDuration,
        newDuration: duration,
      });
      affectedIds.push(target.id);
      if (target.zone === ZONES.BATTLEFIELD) battlefieldAffected = true;
    }

    if (sourceCard?.id && affectedIds.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: affectedIds,
        action: AST_ACTIONS.FIRST_STRIKE,
        durationMs: 500,
      });
    }

    if (battlefieldAffected) {
      BattleService.recalculate(room);
    }

    const logEntry =
      affectedIds.length === 0
        ? `${player.name}'s first strike effect has no eligible targets.`
        : `${player.name} grants First Strike to ${
            affectedIds.length === 1
              ? formatCardLink(room.cardLookup?.get?.(affectedIds[0]), "card")
              : `${affectedIds.length} character(s)`
          }.`;
    logger.info(`[FirstStrikeHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.FIRST_STRIKE,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        duration,
        firstStrikeChanges,
      },
      logEntry,
    };
  }

  /**
   * Expires duration-bound First Strike flags on all cards.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string[]} expiredDurations Duration identifiers to clear.
   */
  static expireFirstStrike(roomOrState, expiredDurations) {
    const state = roomOrState?.state || roomOrState;
    if (!state || !Array.isArray(expiredDurations) || expiredDurations.length === 0) return;
    const set = new Set(expiredDurations);

    const clearCard = (card) => {
      if (!card || !card.hasFirstStrike) return;
      if (card._firstStrikeDuration === "permanent") return;
      if (!card._firstStrikeDuration || set.has(card._firstStrikeDuration)) {
        card.hasFirstStrike = false;
        card._firstStrikeDuration = "";
      }
    };

    for (const c of state.battlefield || []) clearCard(c);
    if (state.players && typeof state.players.forEach === "function") {
      state.players.forEach((p) => {
        if (!p) return;
        for (const list of [p.territory, p.land_of_bondage, p.set_aside]) {
          for (const c of list || []) clearCard(c);
        }
      });
    }
  }

  /** @private */
  static _resolveTargets(room, actingPlayer, targetDef, sourceCard, options, previousSnapshot) {
    const selectionMode = targetDef.selection_mode || AST_SELECTION_MODES.AUTOMATIC_SELF;
    const isManual =
      selectionMode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
      selectionMode === AST_SELECTION_MODES.MANUAL_OPPONENT;

    if (selectionMode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      return [sourceCard];
    }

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
      actionType: AST_ACTIONS.FIRST_STRIKE,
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
          action: AST_ACTIONS.FIRST_STRIKE,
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

module.exports = { FirstStrikeHandler };

// server/src/ast/handlers/SiteAccessHandler.js
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

const DEFAULT_DURATION = "until_end_of_phase";

/**
 * AST handler for `site access` effects (REG v11.1.0 Site Access).
 * Grants ongoing Site Access to targeted Hero(es) (or room-level active access
 * when no specific Heroes are targeted) for the configured duration.
 */
class SiteAccessHandler {
  /**
   * Executes a `site access` AST effect step.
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
    const effectiveDuration = duration === "instant" ? DEFAULT_DURATION : duration;

    const resolved = this._resolveTargets(room, player, targetDef, sourceCard, options, previousSnapshot);
    if (resolved.awaitingTargetSelection) return resolved;

    const siteAccessChanges = [];
    let stateSiteAccessChange = null;
    const affectedIds = [];

    if (resolved.length === 0) {
      // Player-wide fallback when no character target exists (e.g. "gain access to any site")
      const isPlayerWide = !targetDef.target_type || targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_ALL;
      if (isPlayerWide) {
        const prev = room.state._activeSiteAccess ? { ...room.state._activeSiteAccess } : null;
        const next = {
          sourceCardId: sourceCard?.id || item?.cardId || "",
          controllerId: player.sessionId,
          duration: effectiveDuration,
        };
        room.state._activeSiteAccess = next;
        stateSiteAccessChange = { prevValue: prev, newValue: next };
      }
    } else {
      for (const target of resolved) {
        if (!target) continue;
        const prevHasSiteAccess = Boolean(target.hasSiteAccess);
        const prevSiteAccess = target._siteAccess ? { ...target._siteAccess } : null;
        const nextSiteAccess = {
          sourceCardId: sourceCard?.id || item?.cardId || "",
          controllerId: player.sessionId,
          duration: effectiveDuration,
        };
        target.hasSiteAccess = true;
        target._siteAccess = nextSiteAccess;
        siteAccessChanges.push({
          cardId: target.id,
          prevHasSiteAccess,
          prevSiteAccess,
          newHasSiteAccess: true,
          newSiteAccess: nextSiteAccess,
        });
        affectedIds.push(target.id);
      }
    }

    if (sourceCard?.id && affectedIds.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: affectedIds,
        action: AST_ACTIONS.SITE_ACCESS,
        durationMs: 500,
      });
    }

    if (siteAccessChanges.length > 0 || stateSiteAccessChange) {
      BattleService.recalculate(room);
    }

    const logEntry =
      affectedIds.length > 0
        ? `${player.name} grants Site Access to ${
            affectedIds.length === 1
              ? formatCardLink(room.cardLookup?.get?.(affectedIds[0]), "card")
              : `${affectedIds.length} character(s)`
          } (${effectiveDuration}).`
        : stateSiteAccessChange
          ? `${player.name} gains Site Access (${effectiveDuration}).`
          : `${player.name}'s site access effect has no eligible targets.`;
    logger.info(`[SiteAccessHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.SITE_ACCESS,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        duration: effectiveDuration,
        siteAccessChanges,
        ...(stateSiteAccessChange ? { stateSiteAccessChange } : {}),
      },
      logEntry,
    };
  }

  /**
   * Expires duration-bound Site Access flags on cards and room state.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string[]} expiredDurations Duration identifiers to clear.
   */
  static expireSiteAccess(roomOrState, expiredDurations) {
    const state = roomOrState?.state || roomOrState;
    if (!state || !Array.isArray(expiredDurations) || expiredDurations.length === 0) return;
    const set = new Set(expiredDurations);

    if (state._activeSiteAccess && set.has(state._activeSiteAccess.duration)) {
      state._activeSiteAccess = null;
    }

    const clearCard = (card) => {
      if (!card || !card._siteAccess) return;
      if (card._siteAccess.duration === "permanent") return;
      if (set.has(card._siteAccess.duration)) {
        card.hasSiteAccess = false;
        card._siteAccess = null;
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
      actionType: AST_ACTIONS.SITE_ACCESS,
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
          action: AST_ACTIONS.SITE_ACCESS,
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

module.exports = { SiteAccessHandler };

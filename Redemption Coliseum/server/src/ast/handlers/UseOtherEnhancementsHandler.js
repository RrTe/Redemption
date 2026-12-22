// server/src/ast/handlers/UseOtherEnhancementsHandler.js
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

// REG Use Other Enhancements: lasts until end of phase unless otherwise specified.
const DEFAULT_DURATION = "until_end_of_phase";

function buildGrantPayload(effect, sourceCardId, duration) {
  const targetDef = effect?.target || {};
  const brigades = Array.isArray(effect?.brigades) && effect.brigades.length > 0
    ? [...effect.brigades]
    : (Array.isArray(targetDef.brigades) ? [...targetDef.brigades] : []);
  const classes = Array.isArray(effect?.classes) && effect.classes.length > 0
    ? [...effect.classes]
    : (Array.isArray(targetDef.classes) ? [...targetDef.classes] : []);
  const references = Array.isArray(effect?.references) && effect.references.length > 0
    ? [...effect.references]
    : (Array.isArray(targetDef.references) ? [...targetDef.references] : []);
  const identifiers = Array.isArray(effect?.identifiers) && effect.identifiers.length > 0
    ? [...effect.identifiers]
    : (Array.isArray(targetDef.identifiers) ? [...targetDef.identifiers] : []);

  const hasFilter = brigades.length > 0 || classes.length > 0 || references.length > 0 || identifiers.length > 0;
  return {
    sourceCardId,
    duration,
    brigades,
    classes,
    references,
    identifiers,
    any: !hasFilter,
  };
}

/**
 * AST handler for `use other enhancements` effects (REG v11.1.0 Use Other Enhancements).
 * Permits target characters to play/use same-alignment Enhancements that do not match
 * their brigade, evaluated dynamically by `CombatClassifier.canEnhancementMatchCharacter`.
 */
class UseOtherEnhancementsHandler {
  /**
   * Executes a `use other enhancements` AST effect step.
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
    const rawDuration = String(effect.duration || DEFAULT_DURATION).toLowerCase().trim();
    const duration = rawDuration === "instant" || !rawDuration ? DEFAULT_DURATION : rawDuration;

    const resolved = this._resolveTargets(room, player, targetDef, sourceCard, options, previousSnapshot);
    if (resolved.awaitingTargetSelection) return resolved;

    const useOtherEnhancementsChanges = [];
    const affectedIds = [];
    const grant = buildGrantPayload(effect, sourceCard?.id || item?.cardId || "", duration);

    for (const target of resolved) {
      if (!target) continue;
      const prevEntries = Array.isArray(target._useOtherEnhancements)
        ? target._useOtherEnhancements.map((e) => ({ ...e }))
        : null;
      const nextEntries = prevEntries ? [...prevEntries.map((e) => ({ ...e })), { ...grant }] : [{ ...grant }];
      target._useOtherEnhancements = nextEntries;
      useOtherEnhancementsChanges.push({
        cardId: target.id,
        prevEntries,
        newEntries: nextEntries.map((e) => ({ ...e })),
      });
      affectedIds.push(target.id);
    }

    if (sourceCard?.id && affectedIds.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: affectedIds,
        action: AST_ACTIONS.USE_OTHER_ENHANCEMENTS,
        durationMs: 500,
      });
    }

    const logEntry =
      affectedIds.length === 0
        ? `${player.name}'s use other enhancements effect has no eligible targets.`
        : `${player.name} allows ${
            affectedIds.length === 1
              ? formatCardLink(room.cardLookup?.get?.(affectedIds[0]), "card")
              : `${affectedIds.length} character(s)`
          } to use other Enhancements (${duration}).`;
    logger.info(`[UseOtherEnhancementsHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.USE_OTHER_ENHANCEMENTS,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        duration,
        useOtherEnhancementsChanges,
      },
      logEntry,
    };
  }

  /**
   * Expires duration-bound `use other enhancements` grants across all board zones.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string[]} expiredDurations Duration identifiers to clear.
   */
  static expireEffects(roomOrState, expiredDurations) {
    const state = roomOrState?.state || roomOrState;
    if (!state || !Array.isArray(expiredDurations) || expiredDurations.length === 0) return;
    const set = new Set(expiredDurations);

    const clearCard = (card) => {
      if (!card || !Array.isArray(card._useOtherEnhancements)) return;
      const kept = card._useOtherEnhancements.filter(
        (entry) => entry && (entry.duration === "permanent" || !set.has(entry.duration))
      );
      card._useOtherEnhancements = kept.length > 0 ? kept : undefined;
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
      actionType: AST_ACTIONS.USE_OTHER_ENHANCEMENTS,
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
          action: AST_ACTIONS.USE_OTHER_ENHANCEMENTS,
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

module.exports = { UseOtherEnhancementsHandler };

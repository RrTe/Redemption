// server/src/ast/handlers/VisibilityHandler.js
const { ZONES } = require("../../../../shared/zones");
const {
  AST_ACTIONS,
  AST_SCOPES,
  AST_SELECTION_MODES,
  AST_ZONE_OWNERS,
} = require("../../../../shared/astConstants");
const { SelectorComposer } = require("../../../../shared/rules/SelectorComposer");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ContextScopeHelper } = require("../ContextScopeHelper");
const { CardVisibilityService } = require("../../services/CardVisibilityService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

/**
 * Handler for AST `look` and `reveal` abilities (REG v11.1.0 S. 57, 75; Rulebook S. 16, 17).
 * Makes target cards visible privately (`look`) or publicly (`reveal`) without moving them,
 * stages `contextCardIds` for paired steps, and registers visibility sessions for automatic reset.
 */
class VisibilityHandler {
  /**
   * Executes a `look` or `reveal` AST effect step.
   *
   * @param {object} context Execution context.
   * @returns {{ success: boolean, snapshot: object, logEntry?: string, error?: string }} Execution result.
   */
  static execute(context) {
    const {
      room,
      player,
      effect,
      item,
      options = {},
      previousSnapshot = null,
      sortedEffects = [],
      effectIndex = 0,
    } = context;

    if (!room || !player) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const action = effect?.action === AST_ACTIONS.REVEAL ? AST_ACTIONS.REVEAL : AST_ACTIONS.LOOK;
    const mode = action === AST_ACTIONS.REVEAL ? "reveal" : "look";
    const targetDef = effect?.target || {};
    const sourceCard = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    const actorCard = options.actorCard || context.actorCard || null;

    const resolved = this._resolveTargets(
      room,
      player,
      targetDef,
      effect,
      options,
      sourceCard,
      actorCard,
      previousSnapshot,
      context,
      action
    );

    const hasNextStep = effectIndex < (sortedEffects?.length || 0) - 1;
    const createsContextScope = Boolean(effect?.creates_context_scope || hasNextStep);

    if (resolved.length === 0) {
      logger.info(`[VisibilityHandler] No eligible cards to ${mode}.`);
      return {
        success: true,
        snapshot: {
          action,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          movedCards: [],
          contextCardIds: [],
          revealedCardIds: [],
          lookedCardIds: [],
          createsContextScope,
        },
        logEntry: `${player.name} finds no cards to ${mode} at.`,
      };
    }

    const cards = resolved.map((r) => r.card);
    const firstOwnerId = resolved[0]?.owner?.sessionId || player.sessionId;
    const firstZone = resolved[0]?.zone || cards[0]?.zone || "";
    const session = CardVisibilityService.openSession(room, {
      mode,
      viewerId: player.sessionId,
      cards,
      sourceZone: firstZone,
      sourceOwnerId: firstOwnerId,
      sourceCardId: item?.cardId || "",
    });

    const cardIds = cards.map((c) => c.id);
    ActionTelegraphService.send(room, {
      sourceCardId: item?.cardId,
      targetCardIds: mode === "reveal" ? cardIds : [],
      targetPileId: options.targetPileId || (firstZone === ZONES.DECK ? `${firstOwnerId}:${ZONES.DECK}` : undefined),
      action,
      durationMs: 500,
    });

    const visibilityChange = session
      ? {
          sessionId: session.sessionId,
          mode,
          viewerId: player.sessionId,
          cardIds,
          previousCards: session.previousCards,
          prevActionTakerId: session.prevActionTakerId,
        }
      : null;

    const logEntry =
      mode === "reveal"
        ? `${player.name} reveals ${cards.map((c) => formatCardLink(c)).join(", ")}.`
        : `${player.name} looks at ${cards.length} card(s).`;

    return {
      success: true,
      snapshot: {
        action,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || "",
        movedCards: [],
        contextCardIds: cardIds,
        revealedCardIds: mode === "reveal" ? cardIds : [],
        lookedCardIds: mode === "look" ? cardIds : [],
        createsContextScope,
        visibilitySessionId: session?.sessionId || "",
        visibilityChange,
      },
      logEntry,
    };
  }

  /** @private */
  static _resolveTargets(room, actingPlayer, targetDef, effect, options, sourceCard, actorCard, previousSnapshot, context, action) {
    if (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      const owner = room.state.players?.get(sourceCard.controllerId || sourceCard.ownerId) || actingPlayer;
      return [{ card: sourceCard, owner, zone: sourceCard.zone }];
    }

    const { explicitIds, abortedEmptyContext } = ContextScopeHelper.resolveScopedExplicitIds(targetDef, options, {
      previousSnapshot,
      stepSnapshots: context?.stepSnapshots,
      accumulatedSnapshots: context?.accumulatedSnapshots,
    });
    if (abortedEmptyContext) return [];

    const hasAnyOf = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0;
    const zoneOwner = hasAnyOf ? SelectorComposer.resolveScanZoneOwner(targetDef) : (targetDef.zone_owner || AST_ZONE_OWNERS.CONTROLLER);
    let playersToScan = TargetSelectionService._getPlayersToScan(room, actingPlayer, zoneOwner);
    const effectiveScope = hasAnyOf
      ? SelectorComposer.collectEffectiveScopes(targetDef, AST_SCOPES.DECK)
      : (targetDef.scope || [AST_SCOPES.DECK]);
    let zoneNames = ContextScopeHelper.resolveContextZones(
      room,
      explicitIds,
      TargetSelectionService.resolveZonesForAction(effectiveScope, action, targetDef),
      targetDef,
      previousSnapshot
    );

    if (options.targetPileId && typeof options.targetPileId === "string") {
      const [chosenOwnerId, chosenZone] = options.targetPileId.split(":");
      const chosenPlayer = room.state.players?.get(chosenOwnerId);
      playersToScan = chosenPlayer ? [chosenPlayer] : [];
      if (chosenZone) zoneNames = [chosenZone];
    }

    const countInfo = parseTargetCount(targetDef, effect?.count, {
      room,
      player: actingPlayer,
      sourceCard,
      previousSnapshot,
      options,
    });

    const candidates = [];
    for (const p of playersToScan) {
      for (const zName of zoneNames) {
        if (sourceCard && ProtectionService.isZoneProtected(room, p, zName, sourceCard, action, { room, actorCard })) {
          continue;
        }
        const zoneCards = TargetSelectionService.getLogicalZoneCards(room, p, zName);
        const orderedCards =
          targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_LAST
            ? [...zoneCards].reverse()
            : zoneCards;

        for (const card of orderedCards) {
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
            candidates.push({ card, owner: p, zone: zName });
          }
        }
      }
    }

    if (explicitIds.length > 0) {
      return candidates;
    }

    const finalCountInfo = countInfo.hasDynamic
      ? parseTargetCount(targetDef, undefined, {
          room,
          player: actingPlayer,
          sourceCard,
          eligibleCount: candidates.length,
          previousSnapshot,
          options,
        })
      : countInfo;

    const isWholeZoneVisibility =
      !targetDef.count &&
      !effect?.count &&
      (!targetDef.target_type || String(targetDef.target_type).toLowerCase() === "card") &&
      !targetDef.alignment &&
      (!targetDef.brigades || targetDef.brigades.length === 0) &&
      (!targetDef.classes || targetDef.classes.length === 0) &&
      (!targetDef.identifiers || targetDef.identifiers.length === 0) &&
      (!targetDef.card_titles || targetDef.card_titles.length === 0) &&
      (!targetDef.stat_filters || targetDef.stat_filters.length === 0) &&
      (!targetDef.state_filters || targetDef.state_filters.length === 0) &&
      zoneNames.length > 0 &&
      zoneNames.every((z) => [ZONES.HAND, ZONES.RESERVE, ZONES.DISCARD, ZONES.BANISH].includes(z));

    if (finalCountInfo.isAll || isWholeZoneVisibility) {
      return candidates;
    }

    if (targetDef.selection_mode === AST_SELECTION_MODES.RANDOM) {
      const copy = [...candidates];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy.slice(0, Math.max(0, finalCountInfo.count));
    }

    return candidates.slice(0, Math.max(0, finalCountInfo.count));
  }
}

module.exports = { VisibilityHandler };

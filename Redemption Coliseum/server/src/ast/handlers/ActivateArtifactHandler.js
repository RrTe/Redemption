// server/src/ast/handlers/ActivateArtifactHandler.js
const cardService = require("../../services/cardService");
const { moveCard, getZoneCollection } = cardService;
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const {
  AST_ACTIONS,
  AST_SELECTION_MODES,
} = require("../../../../shared/astConstants");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { ContextScopeHelper } = require("../ContextScopeHelper");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { SearchTracker } = require("../../services/SearchTracker");
const { StaticAbilityService } = require("../../services/StaticAbilityService");
const { TerritoryPlayTriggerService } = require("../../services/TerritoryPlayTriggerService");
const { RestrictService } = require("../../services/RestrictService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

/**
 * Handler for AST `activate an artifact` abilities (REG v11.1.0 lines 914-940).
 * Resolves eligible Artifacts across Artifact pile, hand, deck, reserve, or discard,
 * enforces the single active Artifact limit on the Artifact pile by deactivating any
 * existing active Artifact first, moves and flips the target face-up, shuffles searched
 * decks, and emits activation trigger events.
 */
class ActivateArtifactHandler {
  /**
   * Executes an `activate an artifact` AST effect step.
   *
   * @param {object} context Execution context.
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
    const { room, player, effect, item, options = {}, previousSnapshot = null } = context;
    if (!room || !player) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const targetDef = effect?.target || {};
    const sourceCard = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    const actorCard = options.actorCard || context.actorCard || null;

    const actRestrict = RestrictService.checkRestriction(room, {
      action: AST_ACTIONS.ACTIVATE_ARTIFACT,
      playerId: player.sessionId,
      scope: targetDef.scope,
    });
    if (actRestrict.restricted) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.ACTIVATE_ARTIFACT,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          movedCards: [],
          deactivatedArtifacts: [],
          deckOrderSnapshots: [],
        },
        logEntry: `${player.name} cannot activate an artifact (${actRestrict.reason}).`,
      };
    }
    const countInfo = parseTargetCount(targetDef, effect?.count, {
      room,
      player,
      sourceCard,
      previousSnapshot,
      options,
    });

    const resolved = this._resolveTargets(
      room,
      player,
      targetDef,
      effect,
      options,
      countInfo,
      sourceCard,
      previousSnapshot,
      actorCard,
      context
    );
    if (resolved.awaitingTargetSelection) {
      return resolved;
    }

    const targets = resolved.targets || [];
    const searchSeq = SearchTracker.isImplicitSearchTarget(targetDef, effect)
      ? SearchTracker.recordSearch(room, player.sessionId, {
          sourceCardId: item?.cardId,
          action: AST_ACTIONS.ACTIVATE_ARTIFACT,
          searchedZones: targetDef.scope || [],
        })
      : 0;

    if (targets.length === 0) {
      logger.info("[ActivateArtifactHandler] No eligible Artifact found to activate.");
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.ACTIVATE_ARTIFACT,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          movedCards: [],
          deactivatedArtifacts: [],
          deckOrderSnapshots: [],
          ...(searchSeq ? { searchSeqs: [searchSeq] } : {}),
        },
        logEntry: `${player.name} finds no eligible Artifact to activate.`,
      };
    }

    const deckOwnersToShuffle = new Map();
    const deckOrderSnapshots = [];
    for (const { card, owner } of targets) {
      if (card.zone === ZONES.DECK) {
        const deckOwnerId = card.originalOwnerId || card.ownerId || owner?.sessionId;
        const deckOwner = (deckOwnerId && room.state.players?.get(deckOwnerId)) || owner;
        if (deckOwner && !deckOwnersToShuffle.has(deckOwner.sessionId)) {
          deckOwnersToShuffle.set(deckOwner.sessionId, deckOwner);
          deckOrderSnapshots.push({
            playerId: deckOwner.sessionId,
            zone: ZONES.DECK,
            previousCardIds: Array.from(deckOwner[ZONES.DECK] || []).map((c) => c.id),
          });
        }
      }
    }

    // REG lines 927-929: Limit of 1 activated Artifact on the Artifact pile;
    // deactivate any currently active Artifact there before activating the new one.
    const targetIds = new Set(targets.map((t) => t.card.id));
    const deactivatedArtifacts = [];
    for (const existing of Array.from(player[ZONES.ARTIFACT] || [])) {
      if (!existing || targetIds.has(existing.id)) continue;
      if (existing.isFaceUp === true && !existing.isFaceDown) {
        deactivatedArtifacts.push({
          cardId: existing.id,
          prevIsFaceUp: Boolean(existing.isFaceUp),
          prevIsFaceDown: Boolean(existing.isFaceDown),
        });
        existing.isFaceUp = false;
        existing.isFaceDown = true;
        StaticAbilityService.deactivateForCard(room, existing);
      }
    }

    const movedCards = [];
    const activatedCards = [];
    const logNames = [];

    for (const { card, owner } of targets) {
      const fromZone = card.zone;
      const previousControllerId = card.controllerId || owner?.sessionId || player.sessionId;
      const prevOwner = room.state.players?.get(previousControllerId) || owner || player;
      const coll = getZoneCollection(prevOwner, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === card.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(card, fromZone, prevOwner, fromIndex);

      if (fromZone === ZONES.ARTIFACT && previousControllerId === player.sessionId) {
        card.isFaceUp = true;
        card.isFaceDown = false;
        card.lastMoved = Date.now();
        movedCards.push({
          cardId: card.id,
          name: card.Name,
          fromZone: ZONES.ARTIFACT,
          toZone: ZONES.ARTIFACT,
          ownerId: player.sessionId,
          previousControllerId,
          fromIndex,
          cardSnapshot,
        });
        activatedCards.push(card);
        logNames.push(formatCardLink(card));
        continue;
      }

      const moveRes = moveCard(
        player,
        room.state,
        room.cardLookup,
        fromZone,
        ZONES.ARTIFACT,
        card.id,
        1,
        {},
        card.inGameType || "",
        card.inGameAlignment || "",
        { isAbilityAction: true }
      );

      if (!moveRes?.movedCards || moveRes.movedCards.length === 0) {
        logger.warn(`[ActivateArtifactHandler] Failed to activate '${card.Name}': ${moveRes?.error || "move rejected"}`);
        continue;
      }

      const actualCard = moveRes.movedCards[0];
      actualCard.isFaceDown = false;
      actualCard.isFaceUp = true;

      movedCards.push({
        cardId: actualCard.id,
        name: actualCard.Name,
        fromZone,
        toZone: actualCard.zone || ZONES.ARTIFACT,
        ownerId: player.sessionId,
        previousControllerId,
        fromIndex,
        cardSnapshot,
      });
      activatedCards.push(actualCard);
      logNames.push(formatCardLink(actualCard));
    }

    for (const deckOwner of deckOwnersToShuffle.values()) {
      cardService.shuffle(deckOwner[ZONES.DECK]);
    }

    if (movedCards.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard?.id || item?.cardId,
        targetCardIds: movedCards.map((m) => m.cardId),
        action: AST_ACTIONS.ACTIVATE_ARTIFACT,
        durationMs: 500,
      });

      const enteredPlayIds = new Set(
        movedCards.filter((m) => m.fromZone !== ZONES.ARTIFACT).map((m) => m.cardId)
      );
      const enteredPlayCards = activatedCards.filter((c) => enteredPlayIds.has(c.id));
      TerritoryPlayTriggerService.emitArtifactActivationTriggers(room, player, activatedCards, {
        triggerSourceCard: sourceCard || null,
        enteredPlayCards,
      });
    }

    const snapshot = {
      action: AST_ACTIONS.ACTIVATE_ARTIFACT,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || "",
      movedCards,
      deactivatedArtifacts,
      deckOrderSnapshots,
      ...(searchSeq ? { searchSeqs: [searchSeq] } : {}),
    };

    return {
      success: true,
      snapshot,
      logEntry: logNames.length > 0
        ? `${player.name} activates ${logNames.join(", ")}.`
        : `${player.name} could not activate any selected Artifact.`,
    };
  }

  /** @private */
  static _resolveTargets(
    room,
    player,
    targetDef,
    effect,
    options,
    countInfo,
    sourceCard,
    previousSnapshot,
    actorCard,
    context
  ) {
    const mapCards = (cards) =>
      cards
        .filter(Boolean)
        .map((card) => ({
          card,
          owner: room.state.players?.get(card.controllerId || card.ownerId) || player,
        }));

    if (Array.isArray(options.targetCardIds) && options.targetCardIds.length > 0) {
      const explicit = options.targetCardIds.map((id) => room.cardLookup?.get(id)).filter(Boolean);
      return { targets: mapCards(explicit) };
    }

    if (targetDef.selection_mode === AST_SELECTION_MODES.CHAINED_TARGET) {
      const refStep = targetDef.ref_step;
      const refSnap =
        (refStep !== undefined && context.stepSnapshots?.[refStep]) || previousSnapshot;
      const moved = refSnap?.movedCards || [];
      const chained = moved
        .map((m) => room.cardLookup?.get(m.cardId))
        .filter((c) => c && TargetSelectionService.matchesFilter(c, targetDef, {
          room,
          actingPlayer: player,
          sourceCard,
          actorCard,
          ability: context.ability,
          actionType: AST_ACTIONS.ACTIVATE_ARTIFACT,
        }));
      return { targets: mapCards(chained) };
    }

    if (ContextScopeHelper.usesContextScope(targetDef, previousSnapshot)) {
      const ctxIds = ContextScopeHelper.resolveContextCardIds(targetDef, {
        ...context,
        previousSnapshot,
      });
      const ctxCards = ctxIds
        .map((id) => room.cardLookup?.get(id))
        .filter((c) => c && TargetSelectionService.matchesFilter(c, targetDef, {
          room,
          actingPlayer: player,
          sourceCard,
          actorCard,
          ability: context.ability,
          actionType: AST_ACTIONS.ACTIVATE_ARTIFACT,
        }));
      if (ctxCards.length > 0) {
        return { targets: mapCards(ctxCards.slice(0, countInfo.max)) };
      }
    }

    const eligible = TargetSelectionService.resolveEligibleTargets(room, player, targetDef, {
      room,
      actionType: AST_ACTIONS.ACTIVATE_ARTIFACT,
      card: sourceCard,
      sourceCard,
      actorCard,
      ability: context.ability,
      effect,
      selectedPileId: options.selectedPileId,
      previousSnapshot,
      stepSnapshots: context.stepSnapshots,
      accumulatedSnapshots: context.accumulatedSnapshots,
    });

    const isManual =
      targetDef.selection_mode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
      targetDef.selection_mode === AST_SELECTION_MODES.MANUAL_OPPONENT;

    if (
      isManual &&
      ((eligible.eligibleCardIds?.length || 0) > 0 ||
        (eligible.requiresSelection && (eligible.eligiblePiles?.length || 0) > 0))
    ) {
      return { awaitingTargetSelection: true, eligible };
    }

    const chosenIds = (eligible.eligibleCardIds || []).slice(0, countInfo.max);
    return { targets: mapCards(chosenIds.map((id) => room.cardLookup?.get(id))) };
  }
}

module.exports = { ActivateArtifactHandler };

// server/src/ast/handlers/DiscardHandler.js
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { PHASES } = require("../../../../shared/phases");
const {
  AST_ACTIONS,
  AST_MESSAGES,
  AST_SELECTION_MODES,
  AST_SCOPES,
} = require("../../../../shared/astConstants");
const { SelectorComposer } = require("../../../../shared/rules/SelectorComposer");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ContextScopeHelper } = require("../ContextScopeHelper");
const { AttachedCardService } = require("../AttachedCardService");
const { BattleCharacterClassifier } = require("../../services/BattleCharacterClassifier");
const { SpecialInitiativeService } = require("../../services/SpecialInitiativeService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { SearchTracker } = require("../../services/SearchTracker");
const logger = require("../../utils/logger");

/**
 * Handler for executing generic DISCARD ability primitives.
 * Dynamically resolves target cards based on AST criteria without hardcoding.
 */
class DiscardHandler {
  /**
   * Executes a discard action effect.
   *
   * @param {object} context Execution context.
   * @param {import('../../rooms/GameRoom').GameRoom} context.room Active game room.
   * @param {object} context.player Acting player.
   * @param {object} context.effect AST effect object.
   * @param {object} context.item Chronicle item being executed.
   * @param {object} [context.options] Optional parameters (e.g. explicit targetCardIds).
   * @returns {{ success: boolean, snapshot: object, logEntry?: string, error?: string }} Result.
   */
  static execute(context) {
    const { room, player, effect, item, options = {}, previousSnapshot = null } = context;

    if (!room || !player) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const targetDef = effect?.target || {};
    const sourceCard = context.sourceCard || (item?.cardId ? room.cardLookup?.get(item.cardId) : null);

    if (
      !options.targetPileId &&
      (!Array.isArray(options.targetCardIds) || options.targetCardIds.length === 0) &&
      TargetSelectionService.isEitherPrivateZoneAllChoice(targetDef, {
        sourceCard,
        actionType: AST_ACTIONS.DISCARD,
      })
    ) {
      const eligible = TargetSelectionService.resolveEligibleTargets(room, player, targetDef, {
        room,
        sourceCard,
        actorCard: options.actorCard || context.actorCard,
        ability: context.ability || null,
        actionType: AST_ACTIONS.DISCARD,
        effect,
        previousSnapshot,
      });
      if (eligible?.requiresSelection && (eligible.eligiblePiles?.length || 0) > 1) {
        return { awaitingTargetSelection: true, eligible };
      }
    }

    const initialCountInfo = parseTargetCount(targetDef, effect?.count, {
      room,
      player,
      sourceCard,
      previousSnapshot,
      stepSnapshots: context?.stepSnapshots,
      accumulatedSnapshots: context?.accumulatedSnapshots,
      options,
    });

    // Resolve eligible target cards based on dynamic filter criteria
    const targets = this._resolveTargets(
      room,
      player,
      targetDef,
      options,
      initialCountInfo,
      sourceCard,
      previousSnapshot,
      options.actorCard || context.actorCard,
      context
    );

    if (targets.length === 0) {
      const searchSeq = SearchTracker.isImplicitSearchTarget(targetDef, effect)
        ? SearchTracker.recordSearch(room, player.sessionId, {
            sourceCardId: item?.cardId,
            action: AST_ACTIONS.DISCARD,
            searchedZones: targetDef.scope || [],
          })
        : 0;
      logger.info("[DiscardHandler] No eligible targets found for discard.");
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.DISCARD,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          discardedCards: [],
          ...(searchSeq ? { searchSeqs: [searchSeq] } : {}),
        },
        logEntry: `${player.name} finds no eligible targets to discard.`,
      };
    }

    // Special Initiative Interception Check:
    const siResult = SpecialInitiativeService.checkAndTrigger(
      room,
      player,
      targets,
      item,
      options,
      "targeted for discard"
    );
    if (siResult) {
      return siResult;
    }

    const { AST_TRIGGER_EVENTS } = require("../../../../shared/astConstants");
    const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
    const { ReplacementEffectService } = require("../../services/ReplacementEffectService");
    const replRes = ReplacementEffectService.interceptTargets(
      room,
      player,
      targets,
      ({ card, owner }) => {
        const events = [AST_TRIGGER_EVENTS.WOULD_BE_DISCARDED];
        const isOpponentOwned = (card.controllerId || owner?.sessionId) !== player.sessionId;
        if (isOpponentOwned || (sourceCard && ProtectionService.isHarmful(card, sourceCard))) {
          events.push(AST_TRIGGER_EVENTS.WOULD_BE_HARMED);
        }
        if (card.zone === ZONES.BATTLEFIELD) {
          events.push(AST_TRIGGER_EVENTS.WOULD_BE_REMOVED_FROM_BATTLE);
        }
        return events;
      },
      { item, sourceCard, ability: context.ability || null, originalAction: AST_ACTIONS.DISCARD, options }
    );
    if (replRes.awaitingConfirmation) {
      return { success: true, handled: true, awaitingConfirmation: true };
    }
    if (replRes.awaitingTargetSelection) {
      return { success: true, handled: true, awaitingTargetSelection: true };
    }
    const effectiveTargets = replRes.remainingTargets;
    const searchSeq = SearchTracker.isImplicitSearchTarget(targetDef, effect)
      ? SearchTracker.recordSearch(room, player.sessionId, {
          sourceCardId: item?.cardId,
          action: AST_ACTIONS.DISCARD,
          searchedZones: targetDef.scope || [],
        })
      : 0;

    // Broadcast action telegraph to both players for deterministic/resolved targets
    if (effectiveTargets.length > 0) {
      const explicitPileId =
        options.targetPileId ||
        (effectiveTargets[0]?.card?.zone === ZONES.DECK ? `${effectiveTargets[0].owner.sessionId}:${ZONES.DECK}` : undefined);
      ActionTelegraphService.send(room, {
        sourceCardId: item?.cardId,
        targetCardIds: effectiveTargets.map((t) => t.card.id),
        targetPileId: explicitPileId,
        action: AST_ACTIONS.DISCARD,
        durationMs: 500,
      });
    }

    if (options.specialInitiativeDeclined && room.state?.battle) {
      room.state.battle.specialInitiativePlayerId = "";
    }

    const discardedSnapshots = [];
    const attachmentChanges = [];
    const setAsideChanges = [];
    const logEntries = [...replRes.logEntries];
    const processedIds = new Set();

    // Execute discard moves for each resolved target
    for (const { card, owner } of effectiveTargets) {
      if (!card || processedIds.has(card.id)) continue;
      const fromZone = card.zone;
      const previousControllerId = card.controllerId || owner?.sessionId;
      const currentCollection = getZoneCollection(owner, room.state, fromZone);
      const fromIndex = currentCollection?.findIndex
        ? currentCollection.findIndex((c) => c.id === card.id)
        : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(card, fromZone, owner, fromIndex);
      const attachedCards = AttachedCardService.collectAttachedCards(room, card.id);

      const trueOwnerId = card.originalOwnerId || card.ownerId;
      const trueOwner = (trueOwnerId && room.state.players.get(trueOwnerId)) || owner;
      const result = moveCard(
        trueOwner,
        room.state,
        room.cardLookup,
        fromZone,
        ZONES.DISCARD,
        card.id,
        1,
        {},
        "",
        "",
        { isAbilityAction: true }
      );

      const movedOrDiverted =
        (result?.movedCards && result.movedCards[0]) ||
        (result?.divertedCards && result.divertedCards[0]);

      if (movedOrDiverted) {
        processedIds.add(card.id);
        discardedSnapshots.push({
          cardId: card.id,
          name: card.Name,
          fromZone,
          toZone: movedOrDiverted.zone || ZONES.DISCARD,
          ownerId: trueOwner.sessionId,
          previousControllerId,
          fromIndex,
          cardSnapshot,
          wasLostSoulDiversion: Boolean(result?.divertedCards?.length),
        });
        if (result.logEntry) logEntries.push(result.logEntry);

        const followRes = AttachedCardService.handleMovedHost(room, movedOrDiverted, {
          toZone: ZONES.DISCARD,
          destPlayer: trueOwner,
          action: AST_ACTIONS.DISCARD,
          attachedCards,
        });
        for (const desc of followRes.movedDescriptors) {
          processedIds.add(desc.cardId);
          discardedSnapshots.push(desc);
        }
        attachmentChanges.push(...followRes.attachmentChanges);
        setAsideChanges.push(...followRes.setAsideChanges);
        logEntries.push(...followRes.logEntries);
      }
    }

    if (replRes.battlefieldAffected || discardedSnapshots.some((s) => s.fromZone === ZONES.BATTLEFIELD)) {
      BattleService.recalculate(room);
    }

    const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
    for (const snap of discardedSnapshots) {
      const targetCard = room.cardLookup?.get(snap.cardId);
      if (!targetCard) continue;
      const ctx = { subjectCard: targetCard, triggerSourceCard: sourceCard || null, extraSourceCards: [targetCard] };
      if (snap.fromZone === ZONES.BATTLEFIELD) {
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_REMOVED_FROM_BATTLE, ctx);
      }
      if (snap.previousControllerId && snap.previousControllerId !== player.sessionId) {
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_HARMED, ctx);
      }
    }

    const discardedCards = discardedSnapshots.map((s) => room.cardLookup?.get(s.cardId)).filter(Boolean);
    if (discardedCards.length > 0) {
      const trigCtx = { subjectCards: discardedCards, triggerSourceCard: sourceCard || null, extraSourceCards: discardedCards };
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_DISCARD, trigCtx);
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_DISCARDED, trigCtx);
    }

    const snapshot = {
      action: AST_ACTIONS.DISCARD,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || "",
      movedCards: discardedSnapshots,
      discardedCards: discardedSnapshots,
    };
    if (attachmentChanges.length > 0) snapshot.attachmentChanges = attachmentChanges;
    if (setAsideChanges.length > 0) snapshot.setAsideChanges = setAsideChanges;
    if (replRes.replacementSnapshots.length > 0) snapshot.replacementSnapshots = replRes.replacementSnapshots;
    if (searchSeq) snapshot.searchSeqs = [searchSeq];

    return {
      success: true,
      snapshot,
      logEntry: logEntries.join(" ") || `${player.name} discards ${discardedSnapshots.length} card(s).`,
    };
  }

  /**
   * Resolves target cards matching AST filter criteria.
   *
   * @param {import('../../rooms/GameRoom').GameRoom} room Active room.
   * @param {object} actingPlayer Acting player.
   * @param {object} targetDef AST target definition.
   * @param {object} options Options with explicit targetCardIds or targetPileId.
   * @param {number} count Maximum count to select.
   * @returns {Array<{ card: object, owner: object }>} Selected targets with owners.
   * @private
   */
  static _resolveTargets(room, actingPlayer, targetDef, options, countInfo, sourceCard = null, previousSnapshot = null, actorCard = null, context = {}) {
    const count = typeof countInfo === "number" ? countInfo : countInfo.count;
    const hasDynamic = Boolean(typeof countInfo === "object" && countInfo?.hasDynamic);
    const isAutoAllPileChoice = TargetSelectionService.isEitherPrivateZoneAllChoice(targetDef, {
      actionType: AST_ACTIONS.DISCARD,
    });

    // 1. Explicit pile target (e.g. discard top N cards of targeted deck)
    if (options.targetPileId && !isAutoAllPileChoice) {
      const [targetOwnerId, targetZone] = options.targetPileId.split(":");
      const targetPlayer = room.state.players.get(targetOwnerId);
      const zoneName = targetZone || ZONES.DECK;
      if (targetPlayer && sourceCard) {
        const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
        if (ProtectionService.isZoneProtected(room, targetPlayer, zoneName, sourceCard, AST_ACTIONS.DISCARD, { room, actingPlayer, sourceCard, actorCard })) {
          return [];
        }
      }
      const pile = targetPlayer?.[zoneName];
      if (targetPlayer && pile && pile.length > 0) {
        const takeCount = Math.min(Math.max(1, count || 1), pile.length);
        const pileArr = Array.from(pile);
        const selected =
          targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_LAST
            ? pileArr.slice(-takeCount)
            : pileArr.slice(0, takeCount);
        return selected.map((card) => ({ card, owner: targetPlayer }));
      }
      return [];
    }

    // 2. Automatic self target (REG 423-427)
    if (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      const owner = room.state.players.get(sourceCard.controllerId || sourceCard.ownerId) || actingPlayer;
      return [{ card: sourceCard, owner }];
    }

    const {
      explicitIds,
      abortedEmptyContext,
    } = ContextScopeHelper.resolveScopedExplicitIds(targetDef, options, {
      previousSnapshot,
      stepSnapshots: context?.stepSnapshots,
      accumulatedSnapshots: context?.accumulatedSnapshots,
    });
    if (abortedEmptyContext) return [];

    const candidates = [];
    const hasAnyOf = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0;
    const usesChainedOrContext =
      explicitIds.length > 0 &&
      (targetDef.selection_mode === AST_SELECTION_MODES.CHAINED_TARGET ||
        targetDef.selection_mode === AST_SELECTION_MODES.CONTEXT_REMAINDER ||
        ContextScopeHelper.hasContextScopeToken(targetDef.scope));
    // Chained/context-scoped targets are authoritatively resolved from a prior step snapshot
    // (e.g. Negate + Discard where schema defaults zone_owner to "controller"), so scan all players.
    const zoneOwner = usesChainedOrContext
      ? "either"
      : (hasAnyOf ? SelectorComposer.resolveScanZoneOwner(targetDef) : (targetDef.zone_owner || "either"));
    let playersToScan = [];

    for (const p of room.state.players.values()) {
      if (zoneOwner === "controller" && p.sessionId === actingPlayer.sessionId) {
        playersToScan.push(p);
      } else if (zoneOwner === "opponent" && p.sessionId !== actingPlayer.sessionId) {
        playersToScan.push(p);
      } else if (zoneOwner === "either" || zoneOwner === "both" || zoneOwner === "target_player") {
        playersToScan.push(p);
      }
    }

    const effectiveScope = hasAnyOf
      ? SelectorComposer.collectEffectiveScopes(targetDef, AST_SCOPES.IN_PLAY)
      : targetDef.scope;
    let zoneNames = ContextScopeHelper.resolveContextZones(
      room,
      explicitIds,
      TargetSelectionService.resolveZonesForAction(effectiveScope, AST_ACTIONS.DISCARD, targetDef),
      targetDef,
      previousSnapshot
    );

    // Restrict scan to the chosen player's single pile for automatic_all + zone_owner: "either"
    if (options.targetPileId && isAutoAllPileChoice) {
      const [chosenOwnerId, chosenZone] = String(options.targetPileId).split(":");
      const chosenPlayer = room.state.players.get(chosenOwnerId);
      playersToScan = chosenPlayer ? [chosenPlayer] : [];
      if (chosenZone) {
        zoneNames = [chosenZone];
      }
    }

    const isAutomaticLast = targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_LAST;
    const needsFullScan = hasDynamic || isAutomaticLast;

    for (const p of playersToScan) {
      for (const zName of zoneNames) {
        const zoneCards = TargetSelectionService.getLogicalZoneCards(room, p, zName);
        for (const card of zoneCards) {
          const filterContext = {
            room,
            actingPlayer,
            sourceCard,
            actorCard,
            actionType: AST_ACTIONS.DISCARD,
            candidateZone: zName,
            candidateOwnerId: p.sessionId,
            previousSnapshot,
          };
          if (explicitIds.length > 0) {
            if (explicitIds.includes(card.id) && TargetSelectionService.matchesFilter(card, targetDef, filterContext)) {
              candidates.push({ card, owner: p });
              if (!needsFullScan && candidates.length >= count) return candidates;
            }
          } else if (TargetSelectionService.matchesFilter(card, targetDef, filterContext)) {
            candidates.push({ card, owner: p });
            if (!needsFullScan && candidates.length >= count) return candidates;
          }
        }
      }
    }

    if (explicitIds.length === 0) {
      const resolvedCount = hasDynamic
        ? parseTargetCount(targetDef, undefined, {
          room,
          player: actingPlayer,
          sourceCard,
          eligibleCount: candidates.length,
          previousSnapshot,
          stepSnapshots: context?.stepSnapshots,
          accumulatedSnapshots: context?.accumulatedSnapshots,
          options,
        }).count
        : count;
      if (isAutomaticLast) {
        return resolvedCount > 0 ? candidates.slice(-resolvedCount) : [];
      }
      if (hasDynamic) {
        return candidates.slice(0, resolvedCount);
      }
    }

    return candidates;
  }
}

module.exports = { DiscardHandler };

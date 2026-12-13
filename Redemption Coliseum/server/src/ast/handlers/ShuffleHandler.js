// server/src/ast/handlers/ShuffleHandler.js
const { moveCard, getZoneCollection, shuffle } = require("../../services/cardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SCOPES, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { SelectorComposer } = require("../../../../shared/rules/SelectorComposer");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ContextScopeHelper } = require("../ContextScopeHelper");
const { AttachedCardService } = require("../AttachedCardService");
const { SpecialInitiativeService } = require("../../services/SpecialInitiativeService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const logger = require("../../utils/logger");

/**
 * Handler for AST `shuffle` abilities (REG v11.1.0 Shuffle).
 * Captures deterministic pre-shuffle deck order snapshots for Chronicle Undo rollback.
 */
class ShuffleHandler {
  /**
   * Executes a shuffle effect step.
   *
   * @param {object} context Execution context.
   * @returns {{ success: boolean, snapshot: object, logEntry?: string, error?: string }} Execution result.
   */
  static execute(context) {
    const { room, player, effect, item, options = {}, previousSnapshot = null } = context;
    if (!room || !player) return { success: false, snapshot: null, error: "Missing context" };

    const targetDef = effect?.target || {};
    const sourceCard = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    const actorCard = options.actorCard || context.actorCard || null;
    const isAutoAllPileChoice = TargetSelectionService.isEitherPrivateZoneAllChoice(targetDef, {
      actionType: AST_ACTIONS.SHUFFLE,
    });
    const isPileOnly = (Boolean(options.targetPileId) && !isAutoAllPileChoice) || (
      TargetSelectionService._isPileTargeting(targetDef.scope, targetDef.target_type, targetDef, { actionType: AST_ACTIONS.SHUFFLE }) &&
      !Array.isArray(options.targetCardIds)
    );

    if (isPileOnly) {
      return this._executeDeckShuffle(room, player, targetDef, item, options, sourceCard, actorCard, false);
    }

    const countInfo = parseTargetCount(targetDef, effect?.count, { room, player, sourceCard, previousSnapshot, options });
    const targets = this._resolveCardTargets(room, player, targetDef, options, countInfo, sourceCard, previousSnapshot, actorCard, context);

    if (targets.length === 0) {
      // REG 2736: If targeting all cards in an empty location, the player's deck is still shuffled.
      if (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_ALL) {
        return this._executeDeckShuffle(room, player, targetDef, item, options, sourceCard, actorCard, true);
      }
      logger.info("[ShuffleHandler] No eligible targets found for shuffle.");
      return {
        success: true,
        snapshot: { action: AST_ACTIONS.SHUFFLE, timestamp: Date.now(), playerId: player.sessionId, cardId: item?.cardId || "", movedCards: [], deckOrderSnapshots: [] },
        logEntry: `${player.name} finds no eligible targets to shuffle.`,
      };
    }

    const siResult = SpecialInitiativeService.checkAndTrigger(room, player, targets, item, options, "targeted for shuffle");
    if (siResult) return siResult;

    ActionTelegraphService.send(room, { sourceCardId: item?.cardId, targetCardIds: targets.map((t) => t.card.id), action: AST_ACTIONS.SHUFFLE, durationMs: 500 });
    if (options.specialInitiativeDeclined && room.state?.battle) room.state.battle.specialInitiativePlayerId = "";

    // Snapshot pre-mutation deck order and collect attached cards before inserting into decks.
    const affectedOwners = new Map();
    const deckOrderSnapshots = [];
    const preCollectedAttached = new Map();
    for (const { card, owner } of targets) {
      const attachedCards = AttachedCardService.collectAttachedCards(room, card.id);
      preCollectedAttached.set(card.id, attachedCards);
      const trueOwnerId = card.originalOwnerId || card.ownerId || owner?.sessionId;
      const trueOwner = (trueOwnerId && room.state.players.get(trueOwnerId)) || owner;
      if (trueOwner && !affectedOwners.has(trueOwner.sessionId)) {
        affectedOwners.set(trueOwner.sessionId, trueOwner);
        deckOrderSnapshots.push(this._captureDeckSnapshot(trueOwner));
      }
    }

    const movedSnapshots = [];
    const attachmentChanges = [];
    const logEntries = [];
    const processedIds = new Set();
    for (const { card, owner } of targets) {
      if (!card || processedIds.has(card.id)) continue;
      const fromZone = card.zone;
      const previousControllerId = card.controllerId || owner?.sessionId;
      const coll = getZoneCollection(owner, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === card.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(card, fromZone, owner, fromIndex);

      const trueOwnerId = card.originalOwnerId || card.ownerId || owner?.sessionId;
      const trueOwner = (trueOwnerId && room.state.players.get(trueOwnerId)) || owner;
      const result = moveCard(trueOwner, room.state, room.cardLookup, fromZone, ZONES.DECK, card.id, 1, { targetPlayerId: trueOwner.sessionId }, "", "", { isAbilityAction: true });
      const moved = (result?.movedCards && result.movedCards[0]) || (result?.divertedCards && result.divertedCards[0]);
      if (moved) {
        processedIds.add(card.id);
        movedSnapshots.push({ cardId: card.id, name: card.Name, fromZone, toZone: moved.zone || ZONES.DECK, ownerId: trueOwner.sessionId, previousControllerId, fromIndex, cardSnapshot, wasLostSoulDiversion: Boolean(result?.divertedCards?.length) });
        if (result.logEntry) logEntries.push(result.logEntry);

        const followRes = AttachedCardService.handleMovedHost(room, moved, {
          toZone: ZONES.DECK,
          destPlayer: trueOwner,
          action: AST_ACTIONS.SHUFFLE,
          attachedCards: preCollectedAttached.get(card.id) || [],
          affectedDeckOwners: affectedOwners,
          deckOrderSnapshots,
        });
        for (const desc of followRes.movedDescriptors) {
          processedIds.add(desc.cardId);
          movedSnapshots.push(desc);
        }
        attachmentChanges.push(...followRes.attachmentChanges);
        logEntries.push(...followRes.logEntries);
      }
    }

    for (const owner of affectedOwners.values()) {
      shuffle(owner[ZONES.DECK]);
      logEntries.push(this._formatDeckLog(player, owner));
    }

    if (movedSnapshots.some((s) => s.fromZone === ZONES.BATTLEFIELD)) BattleService.recalculate(room);

    const snapshot = { action: AST_ACTIONS.SHUFFLE, timestamp: Date.now(), playerId: player.sessionId, cardId: item?.cardId || "", movedCards: movedSnapshots, deckOrderSnapshots };
    if (attachmentChanges.length > 0) snapshot.attachmentChanges = attachmentChanges;

    return {
      success: true,
      snapshot,
      logEntry: logEntries.join(" "),
    };
  }

  /** @private */
  static _executeDeckShuffle(room, actingPlayer, targetDef, item, options, sourceCard, actorCard, requireNonEmpty) {
    const hasAnyOf = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0;
    const zoneOwner = hasAnyOf ? SelectorComposer.resolveScanZoneOwner(targetDef) : (targetDef.zone_owner || "controller");

    let players = [];
    if (options.targetPileId) {
      const [ownerId] = String(options.targetPileId).split(":");
      const owner = room.state.players?.get(ownerId);
      if (owner) players = [owner];
    } else {
      players = TargetSelectionService._getPlayersToScan(room, actingPlayer, zoneOwner);
    }

    if (Array.isArray(options.optionalAcceptedPlayerIds)) {
      const allowed = new Set(options.optionalAcceptedPlayerIds);
      players = players.filter((p) => allowed.has(p.sessionId));
    }
    players = players.filter((p) =>
      (!requireNonEmpty || (p[ZONES.DECK]?.length || 0) > 0) &&
      (!sourceCard || !ProtectionService.isZoneProtected(room, p, ZONES.DECK, sourceCard, AST_ACTIONS.SHUFFLE, { room, actorCard }))
    );

    const deckOrderSnapshots = [];
    const logEntries = [];
    for (const p of players) {
      if (!requireNonEmpty) {
        ActionTelegraphService.send(room, { sourceCardId: item?.cardId, targetPileId: `${p.sessionId}:${ZONES.DECK}`, action: AST_ACTIONS.SHUFFLE, durationMs: 500 });
      }
      deckOrderSnapshots.push(this._captureDeckSnapshot(p));
      shuffle(p[ZONES.DECK]);
      logEntries.push(this._formatDeckLog(actingPlayer, p));
    }

    return {
      success: true,
      snapshot: { action: AST_ACTIONS.SHUFFLE, timestamp: Date.now(), playerId: actingPlayer.sessionId, cardId: item?.cardId || "", movedCards: [], deckOrderSnapshots },
      logEntry: logEntries.join(" ") || `${actingPlayer.name} finds no eligible deck to shuffle.`,
    };
  }

  /** @private */
  static _resolveCardTargets(room, actingPlayer, targetDef, options, countInfo, sourceCard, previousSnapshot, actorCard, context = {}) {
    const count = typeof countInfo === "number" ? countInfo : countInfo.count;
    const hasDynamic = Boolean(typeof countInfo === "object" && countInfo?.hasDynamic);

    if (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      if (sourceCard.zone === ZONES.DECK) return [];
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
    const zoneOwner = hasAnyOf ? SelectorComposer.resolveScanZoneOwner(targetDef) : (targetDef.zone_owner || "either");
    let playersToScan = TargetSelectionService._getPlayersToScan(room, actingPlayer, zoneOwner);
    const effectiveScope = hasAnyOf ? SelectorComposer.collectEffectiveScopes(targetDef, AST_SCOPES.IN_PLAY) : targetDef.scope;
    let zoneNames = ContextScopeHelper.resolveContextZones(
      room,
      explicitIds,
      TargetSelectionService.resolveZonesForAction(effectiveScope, AST_ACTIONS.SHUFFLE, targetDef),
      targetDef,
      previousSnapshot
    );
    if (options.targetPileId) {
      const [chosenOwnerId, chosenZone] = String(options.targetPileId).split(":");
      const chosenPlayer = room.state.players.get(chosenOwnerId);
      playersToScan = chosenPlayer ? [chosenPlayer] : [];
      if (chosenZone) {
        zoneNames = [chosenZone];
      }
    }
    if (Array.isArray(options.optionalAcceptedPlayerIds)) {
      const allowed = new Set(options.optionalAcceptedPlayerIds);
      playersToScan = playersToScan.filter((p) => allowed.has(p.sessionId));
    }
    const isRandom = targetDef.selection_mode === AST_SELECTION_MODES.RANDOM;

    for (const p of playersToScan) {
      for (const zName of zoneNames) {
        const zoneCards = TargetSelectionService.getLogicalZoneCards(room, p, zName);
        for (const card of zoneCards) {
          if (card.zone === ZONES.DECK) continue;
          if (explicitIds.length > 0 && !explicitIds.includes(card.id)) continue;
          const filterCtx = { room, actingPlayer, sourceCard, actorCard, actionType: AST_ACTIONS.SHUFFLE, candidateZone: zName, candidateOwnerId: p.sessionId, previousSnapshot };
          if (TargetSelectionService.matchesFilter(card, targetDef, filterCtx)) {
            candidates.push({ card, owner: p });
            if (!hasDynamic && !isRandom && candidates.length >= count) return candidates;
          }
        }
      }
    }

    const resolvedCount = (hasDynamic && explicitIds.length === 0)
      ? parseTargetCount(targetDef, undefined, { room, player: actingPlayer, sourceCard, eligibleCount: candidates.length, previousSnapshot, options }).count
      : count;

    if (explicitIds.length === 0 && isRandom) {
      const copy = [...candidates];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy.slice(0, resolvedCount);
    }
    return candidates.slice(0, resolvedCount);
  }

  /** @private */
  static _captureDeckSnapshot(owner) {
    return { playerId: owner.sessionId, zone: ZONES.DECK, previousCardIds: Array.from(owner[ZONES.DECK] || []).map((c) => c.id) };
  }

  /** @private */
  static _formatDeckLog(actingPlayer, deckOwner) {
    return actingPlayer.sessionId === deckOwner.sessionId
      ? `${actingPlayer.name} shuffles their Deck.`
      : `${actingPlayer.name} shuffles ${deckOwner.name}'s Deck.`;
  }
}

module.exports = { ShuffleHandler };

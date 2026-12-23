// server/src/ast/handlers/PlayHandler.js
const cardService = require("../../services/cardService");
const { moveCard, getZoneCollection } = cardService;
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { CARD_TYPES, ALIGNMENTS } = require("../../../../shared/card-constants");
const { AST_ACTIONS, AST_SCOPES, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { SelectorComposer } = require("../../../../shared/rules/SelectorComposer");
const { CombatRules } = require("../../../../shared/rules/CombatRules");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ContextScopeHelper } = require("../ContextScopeHelper");
const { PlayLegalityHelper } = require("../PlayLegalityHelper");
const { BattleCharacterClassifier } = require("../../services/BattleCharacterClassifier");
const { BattleService } = require("../../services/BattleService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { PhasePlayTracker } = require("../../services/PhasePlayTracker");
const { SearchTracker } = require("../../services/SearchTracker");
const { RestrictService } = require("../../services/RestrictService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

const NON_PLAY_ZONES = new Set([
  ZONES.HAND,
  ZONES.DECK,
  ZONES.RESERVE,
  ZONES.DISCARD,
  ZONES.BANISH,
]);

/**
 * Handler for AST `play` abilities (REG v11.1.0 S. 61, 117; Rulebook S. 16, 21).
 * Validates play legality via PlayLegalityHelper, moves cards into Battle/Territory,
 * shuffles searched decks, and triggers played abilities per game rules.
 */
class PlayHandler {
  /**
   * Executes a `play` AST effect step.
   *
   * @param {object} context Execution context.
   * @returns {{ success: boolean, snapshot: object, logEntry?: string, error?: string }} Execution result.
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
      effect,
      options,
      countInfo,
      sourceCard,
      previousSnapshot,
      actorCard,
      context
    );

    const searchSeq = SearchTracker.isImplicitSearchTarget(targetDef, effect)
      ? SearchTracker.recordSearch(room, player.sessionId, {
          sourceCardId: item?.cardId,
          action: AST_ACTIONS.PLAY,
          searchedZones: targetDef.scope || [],
        })
      : 0;

    if (targets.length === 0) {
      logger.info("[PlayHandler] No legal playable targets found.");
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.PLAY,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          movedCards: [],
          playedCards: [],
          deckOrderSnapshots: [],
          ...(searchSeq ? { searchSeqs: [searchSeq] } : {}),
        },
        logEntry: `${player.name} finds no eligible card to play.`,
      };
    }

    // Snapshot searched decks BEFORE moving cards out of them so Undo restores exact pre-play deck order.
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

    const movedCards = [];
    const playedCards = [];
    const battlePlayedCards = [];
    const dominantPlayedCards = [];
    const territoryPlayedCards = [];
    const battleEntryIds = [];
    const phasePlaySeqs = [];
    const logNames = [];
    let trackedEnhCount = 0;
    let trackedTcEnhCount = 0;

    for (const { card, owner, toZone } of targets) {
      const fromZone = card.zone;
      const previousControllerId = card.controllerId || owner?.sessionId || player.sessionId;
      const prevOwner = room.state.players?.get(previousControllerId) || owner || player;
      const coll = getZoneCollection(prevOwner, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === card.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(card, fromZone, prevOwner, fromIndex);

      const destPlayer =
        toZone === ZONES.LAND_OF_BONDAGE
          ? (room.state.players?.get(card.originalOwnerId || card.ownerId) || player)
          : player;

      let inGameType = card.inGameType || "";
      let inGameAlignment = card.inGameAlignment || "";
      if (toZone === ZONES.BATTLEFIELD && !inGameType && !inGameAlignment) {
        const isAttacker = player.sessionId === room.state?.activePlayer;
        if (BattleCharacterClassifier.isHero(card) && BattleCharacterClassifier.isEvilCharacter(card)) {
          inGameType = isAttacker ? CARD_TYPES.HERO : CARD_TYPES.EVIL_CHARACTER;
          inGameAlignment = isAttacker ? ALIGNMENTS.GOOD : ALIGNMENTS.EVIL;
        } else if (
          Array.isArray(card.sides) &&
          card.sides.length > 1 &&
          (BattleCharacterClassifier.isGoodEnhancement(card) || BattleCharacterClassifier.isEvilEnhancement(card))
        ) {
          const targetAlign = isAttacker ? ALIGNMENTS.GOOD.toLowerCase() : ALIGNMENTS.EVIL.toLowerCase();
          const matchingSide = card.sides.find((s) => {
            if (!s) return false;
            const sAlign = String(s.Alignment || "").toLowerCase();
            return sAlign.includes(targetAlign);
          });
          if (matchingSide) {
            inGameType = matchingSide.Type || "";
            inGameAlignment = matchingSide.Alignment || "";
          }
        }
      }

      const moveRes = moveCard(
        destPlayer,
        room.state,
        room.cardLookup,
        fromZone,
        toZone,
        card.id,
        1,
        {},
        inGameType,
        inGameAlignment,
        { isAbilityAction: true, battleEntryEffect: AST_ACTIONS.PLAY }
      );

      if (!moveRes?.movedCards || moveRes.movedCards.length === 0) {
        logger.warn(`[PlayHandler] Failed to play '${card.Name}': ${moveRes?.error || "move rejected"}`);
        continue;
      }

      const actualCard = moveRes.movedCards[0];
      actualCard.isFaceDown = false;
      actualCard.isFaceUp = true;

      const seq = PhasePlayTracker.recordCardPlayed(room, actualCard, player.sessionId, {
        fromZone,
        toZone: actualCard.zone || toZone,
      });
      if (seq) phasePlaySeqs.push(seq);
      RestrictService.recordActionUsage(room, {
        action: AST_ACTIONS.PLAY,
        playerId: player.sessionId,
        card: actualCard,
        fromZone,
        toZone: actualCard.zone || toZone,
      });

      const finalZone = actualCard.zone || toZone;
      if (BattleCharacterClassifier.isGoodEnhancement(actualCard) || BattleCharacterClassifier.isEvilEnhancement(actualCard)) {
        trackedEnhCount++;
        const cls = String(actualCard.Class || actualCard.Classes || "").toLowerCase();
        if (finalZone === ZONES.TERRITORY && cls.includes("territory") && !cls.includes("weapon")) {
          trackedTcEnhCount++;
        }
      }

      if (finalZone === ZONES.BATTLEFIELD) {
        const entryRec = BattleService.recordCharacterEnteredBattle(
          room,
          player,
          actualCard,
          fromZone,
          ZONES.BATTLEFIELD,
          AST_ACTIONS.PLAY
        );
        if (entryRec?.entryId) battleEntryIds.push(entryRec.entryId);
        battlePlayedCards.push({ card: actualCard, fromZone });
      } else if (CombatRules.isDominant(actualCard) && !NON_PLAY_ZONES.has(finalZone)) {
        dominantPlayedCards.push({ card: actualCard, fromZone, toZone: finalZone });
      } else if (finalZone === ZONES.TERRITORY || finalZone === ZONES.SET_ASIDE) {
        territoryPlayedCards.push({ card: actualCard, fromZone, toZone: finalZone });
      }

      movedCards.push({
        cardId: actualCard.id,
        name: actualCard.Name,
        fromZone,
        toZone: finalZone,
        ownerId: destPlayer.sessionId,
        previousControllerId,
        fromIndex,
        cardSnapshot,
      });
      playedCards.push({ cardId: actualCard.id, fromZone, toZone: finalZone });
      logNames.push(formatCardLink(actualCard));
    }

    if (trackedEnhCount > 0) {
      if (!room._turnPlayedEnhancements) room._turnPlayedEnhancements = {};
      room._turnPlayedEnhancements[player.sessionId] =
        (room._turnPlayedEnhancements[player.sessionId] || 0) + trackedEnhCount;
    }
    if (trackedTcEnhCount > 0 && room.state) {
      if (!room.state._turnPlayedTerritoryEnhancements) room.state._turnPlayedTerritoryEnhancements = {};
      room.state._turnPlayedTerritoryEnhancements[player.sessionId] =
        (room.state._turnPlayedTerritoryEnhancements[player.sessionId] || 0) + trackedTcEnhCount;
    }

    for (const deckOwner of deckOwnersToShuffle.values()) {
      cardService.shuffle(deckOwner[ZONES.DECK]);
    }

    if (movedCards.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard?.id || item?.cardId,
        targetCardIds: movedCards.map((m) => m.cardId),
        action: AST_ACTIONS.PLAY,
        durationMs: 500,
      });
    }

    this._triggerPlayedAbilities(room, player, battlePlayedCards, dominantPlayedCards, territoryPlayedCards, sourceCard);
    BattleService.syncBattleTypeOnLostSoulMove(room, movedCards);

    const snapshot = {
      action: AST_ACTIONS.PLAY,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || "",
      movedCards,
      playedCards,
      deckOrderSnapshots,
    };
    if (battleEntryIds.length > 0) snapshot.battleEntryIds = battleEntryIds;
    if (phasePlaySeqs.length > 0) snapshot.phasePlaySeqs = phasePlaySeqs;
    if (searchSeq) snapshot.searchSeqs = [searchSeq];

    return {
      success: true,
      snapshot,
      logEntry: logNames.length > 0
        ? `${player.name} plays ${logNames.join(", ")}.`
        : `${player.name} could not play any selected card.`,
    };
  }

  /** @private */
  static _triggerPlayedAbilities(room, player, battlePlayedCards, dominantPlayedCards, territoryPlayedCards, sourceCard = null) {
    const { BattleTriggerService } = require("../../services/BattleTriggerService");
    if (battlePlayedCards.length > 0) {
      for (const { card, fromZone } of battlePlayedCards) {
        BattleService.onCardEnteredBattle(room, player, card, ZONES.BATTLEFIELD, {
          fromZone,
          viaEffect: AST_ACTIONS.PLAY,
          entryAlreadyRecorded: true,
          deferTriggerEvents: true,
        });
      }
      BattleTriggerService.onCardEnteredBattlefield(
        room,
        player,
        battlePlayedCards.map((b) => b.card),
        { from: battlePlayedCards[0].fromZone, to: ZONES.BATTLEFIELD }
      );
    }
    for (const { card, fromZone, toZone } of dominantPlayedCards) {
      BattleTriggerService.onDominantPlayed(room, player, card, { from: fromZone, to: toZone });
    }
    if (territoryPlayedCards.length > 0) {
      const { TerritoryPlayTriggerService } = require("../../services/TerritoryPlayTriggerService");
      const terrCards = territoryPlayedCards.filter((t) => t.toZone !== ZONES.SET_ASIDE).map((t) => t.card);
      const setAsideCards = territoryPlayedCards.filter((t) => t.toZone === ZONES.SET_ASIDE).map((t) => t.card);
      if (terrCards.length > 0) {
        TerritoryPlayTriggerService.emitTerritoryPlayTriggers(room, player, terrCards, {
          triggerSourceCard: sourceCard,
          toZone: ZONES.TERRITORY,
        });
      }
      if (setAsideCards.length > 0) {
        TerritoryPlayTriggerService.emitTerritoryPlayTriggers(room, player, setAsideCards, {
          triggerSourceCard: sourceCard,
          toZone: ZONES.SET_ASIDE,
        });
      }
    }
  }

  /** @private */
  static _resolveTargets(room, actingPlayer, targetDef, effect, options, countInfo, sourceCard, previousSnapshot, actorCard, context) {
    const count = typeof countInfo === "number" ? countInfo : countInfo.count;
    const hasDynamic = Boolean(typeof countInfo === "object" && countInfo?.hasDynamic);

    if (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      const toZone = PlayLegalityHelper.resolvePlayDestination(sourceCard, effect, room, actingPlayer);
      if (!PlayLegalityHelper.validatePlayLegality(sourceCard, toZone, room, actingPlayer, { fromZone: sourceCard.zone, sourceCard, allowSelfPlay: true }).valid) {
        return [];
      }
      const owner = room.state.players?.get(sourceCard.controllerId || sourceCard.ownerId) || actingPlayer;
      return [{ card: sourceCard, owner, toZone }];
    }

    const { explicitIds, abortedEmptyContext } = ContextScopeHelper.resolveScopedExplicitIds(targetDef, options, {
      previousSnapshot,
      stepSnapshots: context?.stepSnapshots,
      accumulatedSnapshots: context?.accumulatedSnapshots,
    });
    if (abortedEmptyContext) return [];

    const hasAnyOf = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0;
    const zoneOwner = hasAnyOf ? SelectorComposer.resolveScanZoneOwner(targetDef) : (targetDef.zone_owner || "controller");
    const playersToScan = TargetSelectionService._getPlayersToScan(room, actingPlayer, zoneOwner);
    const effectiveScope = hasAnyOf
      ? SelectorComposer.collectEffectiveScopes(targetDef, AST_SCOPES.HAND)
      : (targetDef.scope || [AST_SCOPES.HAND]);
    const zoneNames = ContextScopeHelper.resolveContextZones(
      room,
      explicitIds,
      TargetSelectionService.resolveZonesForAction(effectiveScope, AST_ACTIONS.PLAY, targetDef),
      targetDef,
      previousSnapshot
    );

    const candidates = [];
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
            actionType: AST_ACTIONS.PLAY,
            candidateZone: zName,
            candidateOwnerId: p.sessionId,
            previousSnapshot,
          };
          if (!TargetSelectionService.matchesFilter(card, targetDef, filterCtx)) continue;
          const toZone = PlayLegalityHelper.resolvePlayDestination(card, effect, room, actingPlayer);
          if (!PlayLegalityHelper.validatePlayLegality(card, toZone, room, actingPlayer, { fromZone: zName, sourceCard }).valid) continue;
          candidates.push({ card, owner: p, toZone });
          if (!hasDynamic && explicitIds.length === 0 && candidates.length >= count) {
            return candidates;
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

    return explicitIds.length > 0 ? candidates : candidates.slice(0, count);
  }
}

module.exports = { PlayHandler };

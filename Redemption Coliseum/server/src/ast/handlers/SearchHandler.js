// server/src/ast/handlers/SearchHandler.js
const cardService = require("../../services/cardService");
const { moveCard, getZoneCollection } = cardService;
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { CARD_TYPES, ALIGNMENTS } = require("../../../../shared/card-constants");
const {
  AST_ACTIONS,
  AST_SCOPES,
  AST_SELECTION_MODES,
  AST_TRIGGER_EVENTS,
  AST_ZONE_OWNERS,
} = require("../../../../shared/astConstants");
const { SelectorComposer } = require("../../../../shared/rules/SelectorComposer");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { MovementRules } = require("../../../../shared/rules/MovementRules");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ContextScopeHelper } = require("../ContextScopeHelper");
const { AttachedCardService } = require("../AttachedCardService");
const { BattleCharacterClassifier } = require("../../services/BattleCharacterClassifier");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { SearchTracker } = require("../../services/SearchTracker");
const { RestrictService } = require("../../services/RestrictService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

/**
 * Handler for AST `search` abilities (REG v11.1.0 S. 76; Rulebook S. 17).
 * Scans allowed zones, supports fail-search on controller searches, reveals found targets,
 * moves targets to their destination (default: Hand) unless paired with a consumer step,
 * and shuffles every searched deck with deterministic Undo snapshots.
 */
class SearchHandler {
  /**
   * Executes a search effect step.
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

    const targetDef = effect?.target || {};
    const sourceCard = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    const actorCard = options.actorCard || context.actorCard || null;

    const searchRestrict = RestrictService.checkRestriction(room, {
      action: AST_ACTIONS.SEARCH,
      playerId: player.sessionId,
      scope: targetDef.scope,
    });
    if (searchRestrict.restricted) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.SEARCH,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          movedCards: [],
        },
        logEntry: `${player.name} cannot search (${searchRestrict.reason}).`,
      };
    }

    const { searchedPiles, searchedDeckOwners, zoneEntries } = this._collectSearchablePiles(
      room,
      player,
      targetDef,
      options,
      sourceCard,
      actorCard
    );

    const deckOrderSnapshots = [];
    for (const deckOwner of searchedDeckOwners.values()) {
      deckOrderSnapshots.push({
        playerId: deckOwner.sessionId,
        zone: ZONES.DECK,
        previousCardIds: Array.from(deckOwner[ZONES.DECK] || []).map((c) => c.id),
      });
    }

    const isFailSearch = Boolean(
      options.failSearch === true ||
      (Array.isArray(options.targetCardIds) && options.targetCardIds.length === 0)
    );

    if (isFailSearch) {
      const shuffleLogs = this._shuffleSearchedDecks(player, searchedDeckOwners);
      const searchSeq = (searchedPiles.length > 0 || SearchTracker.isImplicitSearchTarget(targetDef, effect))
        ? SearchTracker.recordSearch(room, player.sessionId, {
            sourceCardId: item?.cardId,
            action: AST_ACTIONS.SEARCH,
            searchedZones: searchedPiles,
          })
        : 0;
      if (searchedPiles.length > 0) {
        const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_SEARCH, {
          subjectCards: [],
          triggerSourceCard: sourceCard || null,
          extraSourceCards: [],
        });
      }
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.SEARCH,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          searchedPiles,
          foundCardIds: [],
          revealedCardIds: [],
          contextCardIds: [],
          createsContextScope: Boolean(effect?.creates_context_scope),
          failedSearch: true,
          movedCards: [],
          deckOrderSnapshots,
          ...(searchSeq ? { searchSeqs: [searchSeq] } : {}),
        },
        logEntry: [`${player.name} searches and chooses not to find a card.`, ...shuffleLogs].join(" "),
      };
    }

    const targets = this._resolveTargets(
      room,
      player,
      targetDef,
      effect,
      options,
      zoneEntries,
      sourceCard,
      actorCard,
      previousSnapshot
    );

    const foundCardIds = targets.map((t) => t.card.id);
    const revealedCardIds = [...foundCardIds];
    const defersMoveToNextStep = Boolean(
      effect?.destination === AST_SCOPES.CONTEXT_SCOPE ||
      (!effect?.destination &&
        (effect?.creates_context_scope || ContextScopeHelper.hasPairedConsumerNextStep(sortedEffects, effectIndex)))
    );

    const firstDeckOwner = Array.from(searchedDeckOwners.values())[0];
    if (foundCardIds.length > 0 || firstDeckOwner) {
      ActionTelegraphService.send(room, {
        sourceCardId: item?.cardId,
        targetCardIds: foundCardIds,
        targetPileId: options.targetPileId || (firstDeckOwner ? `${firstDeckOwner.sessionId}:${ZONES.DECK}` : undefined),
        action: AST_ACTIONS.SEARCH,
        durationMs: 500,
      });
    }

    const movedCards = [];
    const attachmentChanges = [];
    const setAsideChanges = [];
    const battleEntryIds = [];
    const logEntries = [];

    if (!defersMoveToNextStep && targets.length > 0) {
      const processedIds = new Set();
      for (const { card, owner } of targets) {
        if (!card || processedIds.has(card.id)) continue;
        const fromZone = card.zone;
        const previousControllerId = card.controllerId || owner?.sessionId;
        const coll = getZoneCollection(owner, room.state, fromZone);
        const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === card.id) : -1;
        const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(card, fromZone, owner, fromIndex);
        const attachedCards = AttachedCardService.collectAttachedCards(room, card.id);

        const trueOwnerId = card.originalOwnerId || card.ownerId;
        const trueOwner = (trueOwnerId && room.state.players?.get(trueOwnerId)) || owner;
        const { toZone, position } = this._determineDestination(effect, card);

        let effectiveToZone = toZone;
        if (toZone === ZONES.HAND) {
          effectiveToZone = AttachedCardService.resolveHandOverflowZone(card, trueOwner);
        }

        const destPlayer = effectiveToZone === ZONES.LAND_OF_REDEMPTION ? player : trueOwner;
        let inGameType = "";
        let inGameAlignment = "";
        if (
          effectiveToZone === ZONES.BATTLEFIELD &&
          !card.inGameType &&
          !card.inGameAlignment &&
          BattleCharacterClassifier.isHero(card) &&
          BattleCharacterClassifier.isEvilCharacter(card)
        ) {
          const isAttacker = (card.controllerId || player.sessionId) === room.state?.activePlayer;
          inGameType = isAttacker ? CARD_TYPES.HERO : CARD_TYPES.EVIL_CHARACTER;
          inGameAlignment = isAttacker ? ALIGNMENTS.GOOD : ALIGNMENTS.EVIL;
        }

        const moveRes = moveCard(
          destPlayer,
          room.state,
          room.cardLookup,
          fromZone,
          effectiveToZone,
          card.id,
          1,
          { position, targetPlayerId: destPlayer.sessionId },
          inGameType,
          inGameAlignment,
          { isAbilityAction: true }
        );
        const movedOrDiverted =
          (moveRes?.movedCards && moveRes.movedCards[0]) ||
          (moveRes?.divertedCards && moveRes.divertedCards[0]);

        if (movedOrDiverted) {
          processedIds.add(card.id);
          if ((movedOrDiverted.zone || effectiveToZone) === ZONES.ARTIFACT) {
            movedOrDiverted.isFaceDown = true;
            movedOrDiverted.isFaceUp = false;
          }
          movedCards.push({
            cardId: card.id,
            name: card.Name,
            fromZone,
            toZone: movedOrDiverted.zone || effectiveToZone,
            ownerId: destPlayer.sessionId,
            previousControllerId,
            fromIndex,
            cardSnapshot,
            position: position || "as_is",
            wasLostSoulDiversion: Boolean(moveRes?.divertedCards?.length),
          });
          if (moveRes.logEntry) logEntries.push(moveRes.logEntry);

          const followRes = AttachedCardService.handleMovedHost(room, movedOrDiverted, {
            toZone:
              toZone === ZONES.HAND && !moveRes?.divertedCards?.length
                ? ZONES.HAND
                : (movedOrDiverted.zone || effectiveToZone),
            destPlayer,
            action: AST_ACTIONS.SEARCH,
            position,
            attachedCards,
          });
          for (const desc of followRes.movedDescriptors) {
            processedIds.add(desc.cardId);
            movedCards.push(desc);
          }
          attachmentChanges.push(...followRes.attachmentChanges);
          setAsideChanges.push(...followRes.setAsideChanges);
          logEntries.push(...followRes.logEntries);
        }
      }

      for (const s of movedCards) {
        if (s.toZone === ZONES.BATTLEFIELD && s.fromZone !== ZONES.BATTLEFIELD) {
          const enteredCard = room.cardLookup?.get(s.cardId);
          const entryPlayer = (s.ownerId && room.state.players?.get(s.ownerId)) || player;
          if (enteredCard) {
            const entryRec = BattleService.recordCharacterEnteredBattle(
              room,
              entryPlayer,
              enteredCard,
              s.fromZone,
              ZONES.BATTLEFIELD,
              AST_ACTIONS.SEARCH
            );
            if (entryRec?.entryId) battleEntryIds.push(entryRec.entryId);
            BattleService.onCardEnteredBattle(room, entryPlayer, enteredCard, ZONES.BATTLEFIELD, {
              fromZone: s.fromZone,
              viaEffect: AST_ACTIONS.SEARCH,
              entryAlreadyRecorded: true,
            });
          }
        }
      }
    } else if (defersMoveToNextStep && targets.length > 0) {
      const names = targets.map((t) => formatCardLink(t.card)).join(", ");
      logEntries.push(`${player.name} searches and reveals ${names}.`);
    }

    // REG S. 76: Always shuffle searched decks, even if no matching card was found.
    const shuffleLogs = this._shuffleSearchedDecks(player, searchedDeckOwners);
    logEntries.push(...shuffleLogs);

    if (searchedPiles.length > 0) {
      const foundCards = targets.map((t) => t.card).filter(Boolean);
      const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_SEARCH, {
        subjectCards: foundCards,
        triggerSourceCard: sourceCard || null,
        extraSourceCards: foundCards,
      });
    }

    if (targets.length === 0) {
      logger.info("[SearchHandler] No matching targets found during search.");
      logEntries.unshift(`${player.name} searches and finds no matching card.`);
    }

    const searchSeq = (searchedPiles.length > 0 || SearchTracker.isImplicitSearchTarget(targetDef, effect))
      ? SearchTracker.recordSearch(room, player.sessionId, {
          sourceCardId: item?.cardId,
          action: AST_ACTIONS.SEARCH,
          searchedZones: searchedPiles,
        })
      : 0;

    const snapshot = {
      action: AST_ACTIONS.SEARCH,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || "",
      searchedPiles,
      foundCardIds,
      revealedCardIds,
      contextCardIds: foundCardIds,
      createsContextScope: Boolean(effect?.creates_context_scope || defersMoveToNextStep),
      failedSearch: false,
      movedCards,
      deckOrderSnapshots,
    };
    if (searchSeq) snapshot.searchSeqs = [searchSeq];
    if (attachmentChanges.length > 0) snapshot.attachmentChanges = attachmentChanges;
    if (setAsideChanges.length > 0) snapshot.setAsideChanges = setAsideChanges;
    if (battleEntryIds.length > 0) snapshot.battleEntryIds = battleEntryIds;

    return {
      success: true,
      snapshot,
      logEntry: logEntries.join(" "),
    };
  }

  /** @private */
  static _collectSearchablePiles(room, actingPlayer, targetDef, options, sourceCard, actorCard) {
    const hasAnyOf = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0;
    const zoneOwner = hasAnyOf
      ? SelectorComposer.resolveScanZoneOwner(targetDef)
      : (targetDef.zone_owner || AST_ZONE_OWNERS.CONTROLLER);
    const effectiveScope = hasAnyOf
      ? SelectorComposer.collectEffectiveScopes(targetDef, AST_SCOPES.DECK)
      : (targetDef.scope || [AST_SCOPES.DECK]);

    let playersToScan = TargetSelectionService._getPlayersToScan(room, actingPlayer, zoneOwner);
    let zoneNames = TargetSelectionService.resolveZonesForAction(effectiveScope, AST_ACTIONS.SEARCH, targetDef);

    if (options.targetPileId && typeof options.targetPileId === "string") {
      const [chosenOwnerId, chosenZone] = options.targetPileId.split(":");
      const chosenPlayer = room.state.players?.get(chosenOwnerId);
      playersToScan = chosenPlayer ? [chosenPlayer] : [];
      if (chosenZone) {
        zoneNames = [chosenZone];
      }
    }

    const searchedPiles = [];
    const searchedDeckOwners = new Map();
    const zoneEntries = [];

    for (const p of playersToScan) {
      for (const zName of zoneNames) {
        if (sourceCard && ProtectionService.isZoneProtected(room, p, zName, sourceCard, AST_ACTIONS.SEARCH, { room, actorCard })) {
          continue;
        }
        if (zName === ZONES.RESERVE && typeof room?.state?.round === "number") {
          const r1 = MovementRules.reserveFirstRoundRule({
            fromZone: ZONES.RESERVE,
            toZone: ZONES.HAND,
            state: room.state,
          });
          if (!r1.valid) continue;
        }
        const pileKey = `${p.sessionId}:${zName}`;
        if (!searchedPiles.includes(pileKey)) searchedPiles.push(pileKey);
        if (zName === ZONES.DECK && !searchedDeckOwners.has(p.sessionId)) {
          searchedDeckOwners.set(p.sessionId, p);
        }
        zoneEntries.push({ player: p, zone: zName });
      }
    }

    return { searchedPiles, searchedDeckOwners, zoneEntries };
  }

  /** @private */
  static _resolveTargets(room, actingPlayer, targetDef, effect, options, zoneEntries, sourceCard, actorCard, previousSnapshot) {
    if (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      const owner = room.state.players?.get(sourceCard.controllerId || sourceCard.ownerId) || actingPlayer;
      return [{ card: sourceCard, owner }];
    }

    const countInfo = parseTargetCount(targetDef, effect?.count, {
      room,
      player: actingPlayer,
      sourceCard,
      previousSnapshot,
      options,
    });
    const explicitIds = Array.isArray(options.targetCardIds) ? options.targetCardIds : [];
    const candidates = [];

    for (const { player: p, zone: zName } of zoneEntries) {
      const zoneCards = TargetSelectionService.getLogicalZoneCards(room, p, zName);
      for (const card of zoneCards) {
        if (explicitIds.length > 0 && !explicitIds.includes(card.id)) continue;
        const filterCtx = {
          room,
          actingPlayer,
          sourceCard,
          actorCard,
          actionType: AST_ACTIONS.SEARCH,
          candidateZone: zName,
          candidateOwnerId: p.sessionId,
          previousSnapshot,
        };
        if (TargetSelectionService.matchesFilter(card, targetDef, filterCtx)) {
          candidates.push({ card, owner: p });
          if (!countInfo.hasDynamic && explicitIds.length === 0 && candidates.length >= countInfo.count) {
            return candidates;
          }
        }
      }
    }

    if (countInfo.hasDynamic && explicitIds.length === 0) {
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

    return explicitIds.length > 0 ? candidates : candidates.slice(0, countInfo.count);
  }

  /** @private */
  static _determineDestination(effect, card) {
    const dest = effect?.destination;
    const pos = effect?.destination_position === "bottom" ? "bottom" : (effect?.destination_position === "top" ? "top" : null);
    if (dest === "territory") return { toZone: ZONES.TERRITORY, position: null };
    if (dest === "battle" || dest === "battlefield") return { toZone: ZONES.BATTLEFIELD, position: null };
    if (dest === "in_play") {
      return {
        toZone: MovementRules.isLostSoul(card) ? ZONES.LAND_OF_BONDAGE : ZONES.TERRITORY,
        position: null,
      };
    }
    if (dest === "deck") return { toZone: ZONES.DECK, position: pos || "top" };
    if (dest === "discard_pile" || dest === "discard") return { toZone: ZONES.DISCARD, position: null };
    if (dest === "banish_pile" || dest === "banish") return { toZone: ZONES.BANISH, position: null };
    if (dest === "reserve_pile" || dest === "reserve") return { toZone: ZONES.RESERVE, position: null };
    if (dest === "artifact_pile" || dest === "artifact") return { toZone: ZONES.ARTIFACT, position: null };
    return { toZone: ZONES.HAND, position: null };
  }

  /** @private */
  static _shuffleSearchedDecks(actingPlayer, searchedDeckOwners) {
    const logs = [];
    for (const deckOwner of searchedDeckOwners.values()) {
      cardService.shuffle(deckOwner[ZONES.DECK]);
      logs.push(
        actingPlayer.sessionId === deckOwner.sessionId
          ? `${actingPlayer.name} shuffles their Deck.`
          : `${actingPlayer.name} shuffles ${deckOwner.name}'s Deck.`
      );
    }
    return logs;
  }
}

module.exports = { SearchHandler };

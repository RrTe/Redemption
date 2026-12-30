// server/src/ast/handlers/BoardTransferHandler.js
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { CARD_TYPES } = require("../../../../shared/card-constants");
const { matchesCardType } = require("../../../../shared/cardHierarchy");
const { AST_ACTIONS, AST_SCOPES, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { SelectorComposer } = require("../../../../shared/rules/SelectorComposer");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { AttachedCardService } = require("../AttachedCardService");
const { SpecialInitiativeService } = require("../../services/SpecialInitiativeService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { SearchTracker } = require("../../services/SearchTracker");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

const ACTION_DEST = {
  [AST_ACTIONS.WITHDRAW]: ZONES.TERRITORY,
  [AST_ACTIONS.IGNORE]: ZONES.TERRITORY,
  [AST_ACTIONS.CAPTURE]: ZONES.LAND_OF_BONDAGE,
  [AST_ACTIONS.RESERVE]: ZONES.RESERVE,
  [AST_ACTIONS.SET_ASIDE]: ZONES.TERRITORY,
};

/**
 * Handler for `withdraw`, `capture`, `reserve`, and `set-aside` AST actions.
 */
class BoardTransferHandler {
  /** @private */
  static _resolveSetAsideTurns(effect) {
    if (typeof effect?.turns === "number" && effect.turns > 0) {
      return effect.turns;
    }
    const rawDuration = String(effect?.duration || "").toLowerCase().trim();
    const digitMatch = rawDuration.match(/(\d+)/);
    if (digitMatch) {
      return Math.max(1, Number(digitMatch[1]));
    }
    const WORD_DURATIONS = {
      one: 1,
      two: 2,
      three: 3,
      four: 4,
      five: 5,
    };
    const wordMatch = rawDuration.match(/\b(one|two|three|four|five)(?:[_\s-](?:round|turn)s?)?\b/);
    if (wordMatch) {
      return WORD_DURATIONS[wordMatch[1]] || 1;
    }
    return 1;
  }

  /**
   * Executes a board or zone transfer effect step.
   *
   * @param {object} context Execution context.
   * @returns {{ success: boolean, snapshot: object, logEntry?: string, error?: string }} Execution result.
   */
  static execute(context) {
    const { room, player, effect, item, options = {}, previousSnapshot = null } = context;
    if (!room || !player) return { success: false, snapshot: null, error: "Missing context" };

    const action = effect?.action;
    const toZone = ACTION_DEST[action];
    if (!toZone) return { success: false, snapshot: null, error: `Unsupported action: ${action}` };

    const targetDef = effect?.target || {};
    const sourceCard = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    const actorCard = options.actorCard || context.actorCard || null;

    if (
      !options.targetPileId &&
      (!Array.isArray(options.targetCardIds) || options.targetCardIds.length === 0) &&
      TargetSelectionService.isEitherPrivateZoneAllChoice(targetDef, {
        sourceCard,
        actionType: action,
      })
    ) {
      const eligible = TargetSelectionService.resolveEligibleTargets(room, player, targetDef, {
        room,
        sourceCard,
        actorCard,
        ability: context.ability || null,
        actionType: action,
        effect,
        previousSnapshot,
      });
      if (eligible?.requiresSelection && (eligible.eligiblePiles?.length || 0) > 1) {
        return { awaitingTargetSelection: true, eligible };
      }
    }

    const countInfo = parseTargetCount(targetDef, effect?.count, { room, player, sourceCard, previousSnapshot, options });
    const targets = this._resolveTargets(room, player, targetDef, options, countInfo, sourceCard, action, previousSnapshot, actorCard);

    if (targets.length === 0) {
      const searchSeq = SearchTracker.isImplicitSearchTarget(targetDef, effect)
        ? SearchTracker.recordSearch(room, player.sessionId, {
            sourceCardId: item?.cardId,
            action,
            searchedZones: targetDef.scope || [],
          })
        : 0;
      logger.info(`[BoardTransferHandler] No eligible targets found for action '${action}'.`);
      return {
        success: true,
        snapshot: {
          action,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          movedCards: [],
          ...(searchSeq ? { searchSeqs: [searchSeq] } : {}),
        },
        logEntry: `${player.name} finds no eligible targets for ${action}.`,
      };
    }

    const siResult = SpecialInitiativeService.checkAndTrigger(room, player, targets, item, options, `targeted for ${action}`);
    if (siResult) return siResult;

    const { AST_TRIGGER_EVENTS } = require("../../../../shared/astConstants");
    const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
    const { ReplacementEffectService } = require("../../services/ReplacementEffectService");
    const replRes = ReplacementEffectService.interceptTargets(
      room,
      player,
      targets,
      ({ card, owner }) => {
        const events = [];
        if (action === AST_ACTIONS.CAPTURE) events.push(AST_TRIGGER_EVENTS.WOULD_BE_CAPTURED);
        const isOpponentOwned = (card.controllerId || owner?.sessionId) !== player.sessionId;
        if (
          (action === AST_ACTIONS.CAPTURE || action === AST_ACTIONS.RESERVE || action === AST_ACTIONS.SET_ASIDE) &&
          (isOpponentOwned || (sourceCard && ProtectionService.isHarmful(card, sourceCard)))
        ) {
          events.push(AST_TRIGGER_EVENTS.WOULD_BE_HARMED);
        }
        if (card.zone === ZONES.BATTLEFIELD && toZone !== ZONES.BATTLEFIELD) {
          events.push(AST_TRIGGER_EVENTS.WOULD_BE_REMOVED_FROM_BATTLE);
        }
        return events;
      },
      { item, sourceCard, ability: context.ability || null, originalAction: action, options }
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
          action,
          searchedZones: targetDef.scope || [],
        })
      : 0;

    if (effectiveTargets.length > 0) {
      const explicitPileId = options.targetPileId || (effectiveTargets[0]?.card?.zone === ZONES.DECK ? `${effectiveTargets[0].owner.sessionId}:${ZONES.DECK}` : undefined);
      ActionTelegraphService.send(room, { sourceCardId: item?.cardId, targetCardIds: effectiveTargets.map((t) => t.card.id), targetPileId: explicitPileId, action, durationMs: 500 });
    }
    if (options.specialInitiativeDeclined && room.state?.battle) room.state.battle.specialInitiativePlayerId = "";

    const movedSnapshots = [];
    const setAsideChanges = [];
    const attachmentChanges = [];
    const logEntries = [...replRes.logEntries];
    const processedIds = new Set();

    for (const { card, owner } of effectiveTargets) {
      if (!card || processedIds.has(card.id)) continue;
      // Re-read live card reference in case an earlier iteration detached/moved it as an attachment
      const liveCard = room.cardLookup?.get?.(card.id) || card;
      const fromZone = liveCard.zone;
      const liveOwner = (liveCard.controllerId && room.state.players?.get?.(liveCard.controllerId)) || owner;
      const previousControllerId = liveCard.controllerId || liveOwner?.sessionId;
      const coll = getZoneCollection(liveOwner, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === liveCard.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(liveCard, fromZone, liveOwner, fromIndex);
      const attachedCards = AttachedCardService.collectAttachedCards(room, liveCard.id);

      const trueOwnerId = liveCard.originalOwnerId || liveCard.ownerId || liveOwner?.sessionId;
      const trueOwner = (trueOwnerId && room.state.players.get(trueOwnerId)) || liveOwner;
      const isOwnCardCapture =
        action === AST_ACTIONS.CAPTURE &&
        ((liveCard.controllerId || liveOwner?.sessionId) === player.sessionId || effect?.destination_owner === "opponent");
      let destPlayer = trueOwner;
      if (action === AST_ACTIONS.CAPTURE) {
        if (isOwnCardCapture) {
          const opponentPlayer = Array.from(room.state.players.values()).find(
            (p) => p.sessionId !== player.sessionId
          );
          if (!opponentPlayer) continue;
          destPlayer = opponentPlayer;
        } else {
          destPlayer = player;
        }
      }

      if (action === AST_ACTIONS.SET_ASIDE) {
        const turns = this._resolveSetAsideTurns(effect);
        const hadSetAsideCounter = Boolean(card.counters?.has?.("setaside"));
        const prevSetAsideCounter = card.counters?.get?.("setaside") ?? 0;
        const prevIsSetAside = Boolean(card.isSetAside);
        const prevSetAsideRounds = card.setAsideRounds || 0;

        const alreadyInDestTerritory =
          fromZone === ZONES.TERRITORY && (owner?.sessionId || previousControllerId) === destPlayer.sessionId;
        let targetCard = card;
        if (!alreadyInDestTerritory) {
          const result = moveCard(
            destPlayer,
            room.state,
            room.cardLookup,
            fromZone,
            ZONES.TERRITORY,
            card.id,
            1,
            { targetPlayerId: destPlayer.sessionId },
            "",
            "",
            { isAbilityAction: true }
          );
          const moved = (result?.movedCards && result.movedCards[0]) || (result?.divertedCards && result.divertedCards[0]);
          if (!moved) continue;

          moved.isBanded = false;
          moved.bandedTo = "";
          moved.controllerId = destPlayer.sessionId;
          targetCard = moved;
          movedSnapshots.push({
            cardId: card.id,
            name: card.Name,
            fromZone,
            toZone: moved.zone || ZONES.TERRITORY,
            ownerId: destPlayer.sessionId,
            previousControllerId,
            fromIndex,
            cardSnapshot,
            wasLostSoulDiversion: Boolean(result?.divertedCards?.length),
          });
        }

        processedIds.add(card.id);
        targetCard.isSetAside = true;
        targetCard.setAsideRounds = turns;
        targetCard.counters?.set?.("setaside", turns);
        setAsideChanges.push({
          cardId: targetCard.id,
          prevIsSetAside,
          prevSetAsideRounds,
          prevSetAsideCounter,
          hadSetAsideCounter,
        });
        const turnUnit = turns === 1 ? "turn" : "turns";
        logEntries.push(`${player.name} sets aside ${formatCardLink(targetCard)} (${turns} ${turnUnit}).`);

        const followRes = AttachedCardService.handleMovedHost(room, targetCard, {
          toZone: ZONES.TERRITORY,
          destPlayer,
          action: AST_ACTIONS.SET_ASIDE,
          setAsideTurns: turns,
          attachedCards,
        });
        for (const desc of followRes.movedDescriptors) {
          processedIds.add(desc.cardId);
          movedSnapshots.push(desc);
        }
        setAsideChanges.push(...followRes.setAsideChanges);
        attachmentChanges.push(...followRes.attachmentChanges);
        logEntries.push(...followRes.logEntries);
        continue;
      }

      const result = moveCard(destPlayer, room.state, room.cardLookup, fromZone, toZone, card.id, 1, { targetPlayerId: destPlayer.sessionId }, "", "", { isAbilityAction: true });
      const moved = (result?.movedCards && result.movedCards[0]) || (result?.divertedCards && result.divertedCards[0]);
      if (!moved) continue;

      processedIds.add(card.id);
      if (action === AST_ACTIONS.WITHDRAW || action === AST_ACTIONS.IGNORE) {
        moved.isBanded = false;
        moved.bandedTo = "";
        moved.controllerId = destPlayer.sessionId;
      } else if (action === AST_ACTIONS.CAPTURE && (moved.zone || toZone) === ZONES.LAND_OF_BONDAGE) {
        moved.isCaptured = true;
        moved.isBanded = false;
        moved.bandedTo = "";
        moved.controllerId = destPlayer.sessionId;
      }

      movedSnapshots.push({
        cardId: card.id,
        name: card.Name,
        fromZone,
        toZone: moved.zone || toZone,
        ownerId: destPlayer.sessionId,
        previousControllerId,
        fromIndex,
        cardSnapshot,
        wasLostSoulDiversion: Boolean(result?.divertedCards?.length),
      });
      if (result.logEntry) logEntries.push(result.logEntry);

      // REG 515-530: Process equipped/placed/attached cards (e.g. discard on capture, follow to reserve/territory)
      const followRes = AttachedCardService.handleMovedHost(room, moved, {
        toZone: moved.zone || toZone,
        destPlayer,
        action,
        attachedCards,
      });
      for (const desc of followRes.movedDescriptors) {
        processedIds.add(desc.cardId);
        movedSnapshots.push(desc);
      }
      attachmentChanges.push(...followRes.attachmentChanges);
      setAsideChanges.push(...followRes.setAsideChanges);
      logEntries.push(...followRes.logEntries);
    }

    if (replRes.battlefieldAffected || movedSnapshots.some((s) => s.fromZone === ZONES.BATTLEFIELD)) {
      BattleService.recalculate(room);
    } else {
      BattleService.syncBattleTypeOnLostSoulMove(room, movedSnapshots);
    }

    const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
    const harmfulActions = new Set([
      AST_ACTIONS.CAPTURE, AST_ACTIONS.BANISH, AST_ACTIONS.BOUNCE,
      AST_ACTIONS.TOPDECK, AST_ACTIONS.UNDERDECK, AST_ACTIONS.RESERVE, AST_ACTIONS.SET_ASIDE,
    ]);
    for (const snap of movedSnapshots) {
      const targetCard = room.cardLookup?.get(snap.cardId);
      if (!targetCard) continue;
      const ctx = { subjectCard: targetCard, triggerSourceCard: sourceCard || null, extraSourceCards: [targetCard] };
      if (snap.fromZone === ZONES.BATTLEFIELD && snap.toZone !== ZONES.BATTLEFIELD) {
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_REMOVED_FROM_BATTLE, ctx);
      }
      if (harmfulActions.has(action) && snap.previousControllerId && snap.previousControllerId !== player.sessionId) {
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_HARMED, ctx);
      }
      if (action === AST_ACTIONS.CAPTURE && snap.toZone === ZONES.LAND_OF_BONDAGE) {
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_CAPTURED, ctx);
        if (this._didEnterSite(room, targetCard, snap, effect)) {
          TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_ENTERS_SITE, ctx);
        }
      }
    }

    const snapshot = { action, timestamp: Date.now(), playerId: player.sessionId, cardId: item?.cardId || "", movedCards: movedSnapshots };
    if (setAsideChanges.length > 0) snapshot.setAsideChanges = setAsideChanges;
    if (attachmentChanges.length > 0) snapshot.attachmentChanges = attachmentChanges;
    if (replRes.replacementSnapshots.length > 0) snapshot.replacementSnapshots = replRes.replacementSnapshots;
    if (searchSeq) snapshot.searchSeqs = [searchSeq];

    return {
      success: true,
      snapshot,
      logEntry: logEntries.join(" ") || `${player.name} executes ${action} on ${movedSnapshots.length || setAsideChanges.length} card(s).`,
    };
  }

  /** @private */
  static _resolveTargets(room, actingPlayer, targetDef, options, countInfo, sourceCard, action, previousSnapshot, actorCard) {
    const count = typeof countInfo === "number" ? countInfo : countInfo.count;
    const hasDynamic = Boolean(typeof countInfo === "object" && countInfo?.hasDynamic);
    const isAutoAllPileChoice = TargetSelectionService.isEitherPrivateZoneAllChoice(targetDef, {
      actionType: action,
    });

    if (options.targetPileId && !isAutoAllPileChoice && (!Array.isArray(options.targetCardIds) || options.targetCardIds.length === 0)) {
      const [targetOwnerId, targetZone] = options.targetPileId.split(":");
      const targetPlayer = room.state.players.get(targetOwnerId);
      const pile = targetPlayer?.[targetZone || ZONES.DECK];
      if (!targetPlayer || !pile || pile.length === 0) return [];
      const takeCount = Math.min(Math.max(1, count || 1), pile.length);
      const pileArr = Array.from(pile);
      const selected =
        targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_LAST
          ? pileArr.slice(-takeCount)
          : pileArr.slice(0, takeCount);
      return selected.map((card) => ({ card, owner: targetPlayer }));
    }

    if (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      if (this._isRedundantTarget(sourceCard, action, actingPlayer)) return [];
      const owner = room.state.players.get(sourceCard.controllerId || sourceCard.ownerId) || actingPlayer;
      return [{ card: sourceCard, owner }];
    }

    let explicitIds = Array.isArray(options.targetCardIds) ? options.targetCardIds : [];
    if (explicitIds.length === 0 && targetDef.selection_mode === AST_SELECTION_MODES.CHAINED_TARGET && previousSnapshot?.movedCards) {
      explicitIds = previousSnapshot.movedCards.map((c) => c.cardId);
    }

    const candidates = [];
    const hasAnyOf = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0;
    const isChainedExplicit = explicitIds.length > 0 && targetDef.selection_mode === AST_SELECTION_MODES.CHAINED_TARGET;
    const zoneOwner = isChainedExplicit
      ? "either"
      : (hasAnyOf ? SelectorComposer.resolveScanZoneOwner(targetDef) : (targetDef.zone_owner || "either"));
    let playersToScan = TargetSelectionService._getPlayersToScan(room, actingPlayer, zoneOwner);
    const effectiveScope = hasAnyOf ? SelectorComposer.collectEffectiveScopes(targetDef, AST_SCOPES.IN_PLAY) : targetDef.scope;
    let zoneNames = TargetSelectionService.resolveZonesForAction(effectiveScope, action, targetDef);
    if (action === AST_ACTIONS.WITHDRAW || action === AST_ACTIONS.IGNORE) {
      zoneNames = zoneNames.filter((z) => z !== ZONES.TERRITORY);
    }

    if (options.targetPileId && isAutoAllPileChoice) {
      const [chosenOwnerId, chosenZone] = String(options.targetPileId).split(":");
      const chosenPlayer = room.state.players.get(chosenOwnerId);
      playersToScan = chosenPlayer ? [chosenPlayer] : [];
      if (chosenZone) {
        zoneNames = [chosenZone];
      }
    }

    const selectionMode = targetDef.selection_mode;
    const needsFullScan = hasDynamic || selectionMode === AST_SELECTION_MODES.AUTOMATIC_LAST || selectionMode === AST_SELECTION_MODES.RANDOM;

    for (const p of playersToScan) {
      for (const zName of zoneNames) {
        const zoneCards = TargetSelectionService.getLogicalZoneCards(room, p, zName);
        for (const card of zoneCards) {
          if (this._isRedundantTarget(card, action, actingPlayer)) continue;
          if (explicitIds.length > 0 && !explicitIds.includes(card.id)) continue;
          const filterCtx = { room, actingPlayer, sourceCard, actorCard, actionType: action, candidateZone: zName, candidateOwnerId: p.sessionId, previousSnapshot };
          if (TargetSelectionService.matchesFilter(card, targetDef, filterCtx)) {
            candidates.push({ card, owner: p });
            if (!needsFullScan && candidates.length >= count) return candidates;
          }
        }
      }
    }

    const resolvedCount = (hasDynamic && explicitIds.length === 0)
      ? parseTargetCount(targetDef, undefined, { room, player: actingPlayer, sourceCard, eligibleCount: candidates.length, previousSnapshot, options }).count
      : count;

    if (explicitIds.length === 0 && selectionMode === AST_SELECTION_MODES.AUTOMATIC_LAST) {
      return resolvedCount > 0 ? candidates.slice(-resolvedCount) : [];
    }
    if (explicitIds.length === 0 && selectionMode === AST_SELECTION_MODES.RANDOM) {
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
  static _didEnterSite(room, targetCard, snap, effect) {
    if (String(effect?.destination || "").toLowerCase() === "site") return true;
    const isOpenSite = (c) => Boolean(c && !c.isFaceDown && matchesCardType(c.inGameType || c.Type || c.type, CARD_TYPES.SITE));
    if (targetCard?.attachedTo && isOpenSite(room.cardLookup?.get(targetCard.attachedTo))) return true;
    const destOwner = snap?.ownerId ? room.state?.players?.get(snap.ownerId) : null;
    if (!destOwner) return false;
    return [ZONES.TERRITORY, ZONES.LAND_OF_BONDAGE].some((z) => (destOwner[z] || []).some(isOpenSite));
  }

  /** @private */
  static _isRedundantTarget(card, action, actingPlayer) {
    if (!card) return true;
    if ((action === AST_ACTIONS.WITHDRAW || action === AST_ACTIONS.IGNORE) && card.zone === ZONES.TERRITORY) return true;
    if (action === AST_ACTIONS.RESERVE && card.zone === ZONES.RESERVE) return true;
    if (action === AST_ACTIONS.SET_ASIDE && TargetSelectionService.isCardSetAside(card)) return true;
    if (action === AST_ACTIONS.CAPTURE) {
      if (card.zone !== ZONES.LAND_OF_BONDAGE) return false;
      const cardOwner = card.originalOwnerId || card.ownerId;
      const cardCtrl = card.controllerId || cardOwner;
      return cardOwner === actingPlayer.sessionId
        ? cardCtrl !== actingPlayer.sessionId
        : cardCtrl === actingPlayer.sessionId;
    }
    return false;
  }
}

module.exports = { BoardTransferHandler };

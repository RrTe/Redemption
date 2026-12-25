// server/src/ast/handlers/ExchangeHandler.js
const { moveCard, getZoneCollection, replaceArraySchemaOrder } = require("../../services/cardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES, PILE_ZONES } = require("../../../../shared/zones");
const { CARD_TYPES, ALIGNMENTS } = require("../../../../shared/card-constants");
const { AST_ACTIONS, AST_SCOPES, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { SelectorComposer } = require("../../../../shared/rules/SelectorComposer");
const { matchesTargetType } = require("../../../../shared/cardHierarchy");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { AttachedCardService } = require("../AttachedCardService");
const { BattleCharacterClassifier } = require("../../services/BattleCharacterClassifier");
const { PhasePlayTracker } = require("../../services/PhasePlayTracker");
const { SpecialInitiativeService } = require("../../services/SpecialInitiativeService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { SearchTracker } = require("../../services/SearchTracker");
const { TerritoryPlayTriggerService } = require("../../services/TerritoryPlayTriggerService");
const { shouldRevealCardInLog } = require("../../utils/targetVerificationHelper");
const logger = require("../../utils/logger");

const DEST_TO_ZONE = {
  hand: ZONES.HAND,
  deck: ZONES.DECK,
  discard_pile: ZONES.DISCARD,
  discard: ZONES.DISCARD,
  reserve_pile: ZONES.RESERVE,
  reserve: ZONES.RESERVE,
  banish_pile: ZONES.BANISH,
  banish: ZONES.BANISH,
  set_aside: ZONES.SET_ASIDE,
  territory: ZONES.TERRITORY,
  battle: ZONES.BATTLEFIELD,
  battlefield: ZONES.BATTLEFIELD,
  land_of_bondage: ZONES.LAND_OF_BONDAGE,
  land_of_redemption: ZONES.LAND_OF_REDEMPTION,
};

/**
 * Handler for AST `exchange` abilities (REG v11.1.0 Exchange).
 * Supports 2-step staged exchanges, mixed exchange->take flows, single-step 2-target swaps,
 * and single-step self-with-target swaps with atomic Chronicle Undo and hand-limit safe ordering.
 */
class ExchangeHandler {
  /**
   * Executes an exchange effect step.
   *
   * @param {object} context Execution context.
   * @returns {{ success: boolean, snapshot: object, logEntry?: string, error?: string }} Execution result.
   */
  static execute(context) {
    const { room, player, effect, item, options = {}, previousSnapshot = null, sortedEffects = null, effectIndex = null } = context;
    if (!room || !player) return { success: false, snapshot: null, error: "Missing context" };

    const targetDef = effect?.target || {};
    const sourceCard = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    const actorCard = options.actorCard || context.actorCard || null;
    const nextEffect = (Array.isArray(sortedEffects) && typeof effectIndex === "number") ? (sortedEffects[effectIndex + 1] || null) : null;

    // Mode 1: Step 2 of a 2-step exchange (Card A staged in previousSnapshot)
    if (previousSnapshot?.action === AST_ACTIONS.EXCHANGE && previousSnapshot?.exchangePhase === "staged") {
      return this._executeStagedCompletion(room, player, effect, targetDef, item, options, previousSnapshot, sourceCard, actorCard);
    }

    const countInfo = parseTargetCount(targetDef, effect?.count, { room, player, sourceCard, previousSnapshot, options });
    const isSingleStepSelfExchange =
      effect?.destination === AST_SCOPES.IN_PLAY &&
      nextEffect?.action !== AST_ACTIONS.EXCHANGE &&
      nextEffect?.action !== AST_ACTIONS.TAKE &&
      targetDef.selection_mode !== AST_SELECTION_MODES.AUTOMATIC_SELF;
    const targets = this._resolveTargets(room, player, targetDef, options, countInfo, sourceCard, previousSnapshot, actorCard, {
      excludeSourceCard: isSingleStepSelfExchange,
    });
    if (targets.length === 0) {
      logger.info("[ExchangeHandler] No eligible targets found for exchange.");
      return this._emptySuccess(player, item, "finds no eligible targets for exchange.");
    }

    // Mode 2: Step 1 of a 2-step exchange -> stage Card A without mutating yet
    if (nextEffect?.action === AST_ACTIONS.EXCHANGE) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.EXCHANGE,
          exchangePhase: "staged",
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          stagedTargets: targets.map(({ card, owner }) => ({ cardId: card.id, ownerId: owner.sessionId, fromZone: card.zone })),
          movedCards: [],
        },
        logEntry: "",
      };
    }

    // Mode 3: Step 1 of mixed multi-step (exchange -> take)
    if (nextEffect?.action === AST_ACTIONS.TAKE) {
      return this._executePreTakeMove(room, player, effect, nextEffect, targets, item, options, sourceCard);
    }

    // Mode 4: Single-step 2-target same-selector exchange (e.g. "exchange two Lost Souls")
    if (targets.length >= 2) {
      const pairs = [];
      for (let i = 0; i + 1 < targets.length; i += 2) pairs.push({ a: targets[i], b: targets[i + 1] });
      return this._executeAtomicSwap(room, player, pairs, item, options, targets.map((t) => t.card.id), sourceCard, targetDef);
    }

    // Mode 5: Single-step self-with-target exchange (1 target resolved; sourceCard is the other side)
    const targetB = targets[0];
    if (!this._canExchangeSelfWithTarget(player, effect, targetDef, sourceCard, targetB)) {
      return { success: false, snapshot: null, error: "INCOMPLETE_EXCHANGE_SELECTOR" };
    }
    const sourceOwner = room.state.players.get(sourceCard.controllerId || sourceCard.ownerId || player.sessionId) || player;
    return this._executeAtomicSwap(room, player, [{ a: { card: sourceCard, owner: sourceOwner }, b: targetB }], item, options, [targetB.card.id], sourceCard, targetDef);
  }

  /** @private */
  static _executeStagedCompletion(room, player, effect, targetDef, item, options, previousSnapshot, sourceCard, actorCard) {
    const stagedCards = (previousSnapshot.stagedTargets || [])
      .map((entry) => {
        const card = room.cardLookup?.get(entry.cardId);
        if (!card) return null;
        const owner = room.state.players.get(card.controllerId || entry.ownerId || card.ownerId) || player;
        return { card, owner };
      })
      .filter(Boolean);

    const effOpts = options.exchangeTargetCardIds ? { ...options, targetCardIds: options.exchangeTargetCardIds } : options;
    const countInfo = parseTargetCount(targetDef, effect?.count, { room, player, sourceCard, previousSnapshot, options: effOpts });
    const targetsB = this._resolveTargets(room, player, targetDef, effOpts, countInfo, sourceCard, previousSnapshot, actorCard);

    const pairCount = Math.min(stagedCards.length, targetsB.length);
    if (pairCount === 0) return this._emptySuccess(player, item, "exchange has no valid pair.");

    const pairs = [];
    for (let i = 0; i < pairCount; i++) pairs.push({ a: stagedCards[i], b: targetsB[i] });
    return this._executeAtomicSwap(room, player, pairs, item, options, targetsB.slice(0, pairCount).map((t) => t.card.id), sourceCard, targetDef);
  }

  /**
   * Resolves a concrete destination zone for an exchange effect.
   * For `destination: "in_play"`, dynamically mirrors the source card's current in-play zone
   * (`battlefield` or `territory`).
   *
   * @private
   */
  static _resolveDestinationZone(destination, sourceCard, fallbackZone = ZONES.DISCARD) {
    if (destination === AST_SCOPES.IN_PLAY) {
      if (sourceCard?.zone === ZONES.BATTLEFIELD || sourceCard?.zone === ZONES.TERRITORY) {
        return sourceCard.zone;
      }
      return ZONES.TERRITORY;
    }
    return DEST_TO_ZONE[destination] || fallbackZone;
  }

  /** @private */
  static _executePreTakeMove(room, player, effect, nextEffect, targets, item, options, sourceCard = null) {
    const nextScopes = TargetSelectionService._normalizeScopes(nextEffect?.target?.scope);
    const destZone = this._resolveDestinationZone(
      effect?.destination,
      sourceCard,
      DEST_TO_ZONE[nextScopes[0]] || ZONES.DISCARD
    );

    const siResult = SpecialInitiativeService.checkAndTrigger(room, player, targets, item, options, "targeted for exchange");
    if (siResult) return siResult;

    ActionTelegraphService.send(room, { sourceCardId: item?.cardId, targetCardIds: targets.map((t) => t.card.id), action: AST_ACTIONS.EXCHANGE, durationMs: 500 });
    if (options.specialInitiativeDeclined && room.state?.battle) room.state.battle.specialInitiativePlayerId = "";

    const movedSnapshots = [];
    const attachmentChanges = [];
    const setAsideChanges = [];
    const logEntries = [];
    const enteredBattle = [];
    const enteredTerritory = [];
    const touchedCollections = new Set();
    for (const { card, owner } of targets) {
      const fromZone = card.zone;
      const destOwner = PILE_ZONES.includes(destZone)
        ? (room.state.players.get(card.originalOwnerId || card.ownerId) || owner)
        : owner;
      const fromColl = getZoneCollection(owner, room.state, fromZone);
      const toColl = getZoneCollection(destOwner, room.state, destZone);
      if (fromColl) touchedCollections.add(fromColl);
      if (toColl) touchedCollections.add(toColl);

      const moveRes = this._moveSingleCard(room, card, owner, destZone, destOwner, AST_ACTIONS.EXCHANGE, effect?.target || null);
      if (moveRes) {
        movedSnapshots.push(moveRes.descriptor, ...moveRes.extraDescriptors);
        attachmentChanges.push(...moveRes.attachmentChanges);
        setAsideChanges.push(...moveRes.setAsideChanges);
        if (moveRes.logEntry) logEntries.push(moveRes.logEntry);
        logEntries.push(...moveRes.extraLogs);
        const actualToZone = moveRes.descriptor.toZone || destZone;
        if (fromZone !== ZONES.BATTLEFIELD && actualToZone === ZONES.BATTLEFIELD && moveRes.movedCard) {
          enteredBattle.push({ card: moveRes.movedCard, player: destOwner, fromZone });
        } else if (
          fromZone !== ZONES.TERRITORY &&
          fromZone !== ZONES.BATTLEFIELD &&
          fromZone !== ZONES.SET_ASIDE &&
          (actualToZone === ZONES.TERRITORY || actualToZone === ZONES.SET_ASIDE) &&
          moveRes.movedCard
        ) {
          enteredTerritory.push({ card: moveRes.movedCard, player: destOwner, toZone: actualToZone });
        }
      }
    }

    for (const coll of touchedCollections) {
      if (typeof coll?.clear === "function") replaceArraySchemaOrder(coll, Array.from(coll));
    }

    if (movedSnapshots.some((s) => s.fromZone === ZONES.BATTLEFIELD || s.toZone === ZONES.BATTLEFIELD)) BattleService.recalculate(room);
    const { battleEntryIds, phasePlaySeqs } = this._triggerBattleEntries(room, enteredBattle);
    this._triggerTerritoryEntries(room, enteredTerritory, sourceCard);

    const snapshot = { action: AST_ACTIONS.EXCHANGE, timestamp: Date.now(), playerId: player.sessionId, cardId: item?.cardId || "", movedCards: movedSnapshots };
    if (attachmentChanges.length > 0) snapshot.attachmentChanges = attachmentChanges;
    if (setAsideChanges.length > 0) snapshot.setAsideChanges = setAsideChanges;
    if (battleEntryIds.length > 0) snapshot.battleEntryIds = battleEntryIds;
    if (phasePlaySeqs.length > 0) snapshot.phasePlaySeqs = phasePlaySeqs;

    return {
      success: true,
      snapshot,
      logEntry: logEntries.join(" ") || `${player.name} exchanges ${movedSnapshots.length} card(s).`,
    };
  }

  /** @private */
  static _executeAtomicSwap(room, player, pairs, item, options, secondStepTargetIds, sourceCard = null, targetDef = null) {
    if (!Array.isArray(pairs) || pairs.length === 0) return this._emptySuccess(player, item, "exchange has no valid pair.");

    const siCandidates = [];
    for (const { a, b } of pairs) {
      if (a.card.zone === ZONES.BATTLEFIELD && (b.card.zone !== ZONES.BATTLEFIELD || a.owner.sessionId !== b.owner.sessionId)) siCandidates.push(a);
      if (b.card.zone === ZONES.BATTLEFIELD && (a.card.zone !== ZONES.BATTLEFIELD || a.owner.sessionId !== b.owner.sessionId)) siCandidates.push(b);
    }
    if (siCandidates.length > 0) {
      const siResult = SpecialInitiativeService.checkAndTrigger(room, player, siCandidates, item, { ...options, exchangeTargetCardIds: secondStepTargetIds }, "targeted for exchange");
      if (siResult) return siResult;
    }

    ActionTelegraphService.send(room, { sourceCardId: item?.cardId, targetCardIds: pairs.flatMap(({ a, b }) => [a.card.id, b.card.id]), action: AST_ACTIONS.EXCHANGE, durationMs: 500 });
    if (options.specialInitiativeDeclined && room.state?.battle) room.state.battle.specialInitiativePlayerId = "";

    const movedSnapshots = [];
    const attachmentChanges = [];
    const setAsideChanges = [];
    const deckOrderSnapshots = [];
    const deckOrderCapturedFor = new Set();
    const decksToShuffle = new Map();
    const logEntries = [];
    const enteredBattle = [];
    const enteredTerritory = [];
    const touchedCollections = new Set();
    let searchedDeck = false;

    const captureDeckBeforeMove = (deckOwner) => {
      if (!deckOwner?.sessionId || deckOrderCapturedFor.has(deckOwner.sessionId)) return;
      deckOrderCapturedFor.add(deckOwner.sessionId);
      const deckArr = deckOwner[ZONES.DECK];
      if (!deckArr) return;
      deckOrderSnapshots.push({
        playerId: deckOwner.sessionId,
        zone: ZONES.DECK,
        previousCardIds: Array.from(deckArr).map((c) => c.id),
      });
      decksToShuffle.set(deckOwner.sessionId, deckOwner);
    };

    for (const { a, b } of pairs) {
      const fromZoneA = a.card.zone;
      const fromZoneB = b.card.zone;
      const destPlayerA = PILE_ZONES.includes(fromZoneB) ? (room.state.players.get(a.card.originalOwnerId || a.card.ownerId || a.owner?.sessionId) || a.owner) : (b.owner || a.owner);
      const destPlayerB = PILE_ZONES.includes(fromZoneA) ? (room.state.players.get(b.card.originalOwnerId || b.card.ownerId || b.owner?.sessionId) || b.owner) : (a.owner || b.owner);

      if (fromZoneA === ZONES.DECK) {
        captureDeckBeforeMove(a.owner);
        searchedDeck = true;
      }
      if (fromZoneB === ZONES.DECK) {
        captureDeckBeforeMove(b.owner);
        searchedDeck = true;
      }
      if (fromZoneB === ZONES.DECK) captureDeckBeforeMove(destPlayerA);
      if (fromZoneA === ZONES.DECK) captureDeckBeforeMove(destPlayerB);

      // Move out of HAND first so MAX_HAND_SIZE never blocks a 1-for-1 hand swap.
      const legs = (fromZoneB === ZONES.HAND && fromZoneA !== ZONES.HAND)
        ? [{ card: b.card, owner: b.owner, toZone: fromZoneA, destOwner: destPlayerB }, { card: a.card, owner: a.owner, toZone: fromZoneB, destOwner: destPlayerA }]
        : [{ card: a.card, owner: a.owner, toZone: fromZoneB, destOwner: destPlayerA }, { card: b.card, owner: b.owner, toZone: fromZoneA, destOwner: destPlayerB }];

      for (const leg of legs) {
        const fromZone = leg.card.zone;
        const fromColl = getZoneCollection(leg.owner, room.state, fromZone);
        const toColl = getZoneCollection(leg.destOwner, room.state, leg.toZone);
        if (fromColl) touchedCollections.add(fromColl);
        if (toColl) touchedCollections.add(toColl);

        const res = this._moveSingleCard(room, leg.card, leg.owner, leg.toZone, leg.destOwner, AST_ACTIONS.EXCHANGE, targetDef);
        if (res) {
          movedSnapshots.push(res.descriptor, ...res.extraDescriptors);
          attachmentChanges.push(...res.attachmentChanges);
          setAsideChanges.push(...res.setAsideChanges);
          if (res.logEntry) logEntries.push(res.logEntry);
          logEntries.push(...res.extraLogs);
          const actualToZone = res.descriptor.toZone || leg.toZone;
          if (fromZone !== ZONES.BATTLEFIELD && actualToZone === ZONES.BATTLEFIELD && res.movedCard) {
            enteredBattle.push({ card: res.movedCard, player: leg.destOwner, fromZone });
          } else if (
            fromZone !== ZONES.TERRITORY &&
            fromZone !== ZONES.BATTLEFIELD &&
            fromZone !== ZONES.SET_ASIDE &&
            (actualToZone === ZONES.TERRITORY || actualToZone === ZONES.SET_ASIDE) &&
            res.movedCard
          ) {
            enteredTerritory.push({ card: res.movedCard, player: leg.destOwner, toZone: actualToZone });
          }
        }
      }
    }

    if (searchedDeck) {
      SearchTracker.recordSearch(room, player.sessionId, {
        sourceCardId: sourceCard?.id || item?.cardId || "",
        action: AST_ACTIONS.EXCHANGE,
        searchedZones: [ZONES.DECK],
      });
    }

    for (const deckOwner of decksToShuffle.values()) {
      const deckArr = deckOwner?.[ZONES.DECK];
      if (deckArr && deckArr.length > 1) {
        const shuffled = Array.from(deckArr);
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          const tmp = shuffled[i];
          shuffled[i] = shuffled[j];
          shuffled[j] = tmp;
        }
        replaceArraySchemaOrder(deckArr, shuffled);
      }
    }

    // Normalize every ArraySchema touched twice in the same tick to prevent stale Colyseus v3 ADD entries on clients.
    for (const coll of touchedCollections) {
      if (typeof coll?.clear === "function") replaceArraySchemaOrder(coll, Array.from(coll));
    }

    if (movedSnapshots.some((s) => s.fromZone === ZONES.BATTLEFIELD || s.toZone === ZONES.BATTLEFIELD)) BattleService.recalculate(room);
    const { battleEntryIds, phasePlaySeqs } = this._triggerBattleEntries(room, enteredBattle);
    this._triggerTerritoryEntries(room, enteredTerritory, sourceCard);

    const snapshot = { action: AST_ACTIONS.EXCHANGE, timestamp: Date.now(), playerId: player.sessionId, cardId: item?.cardId || "", movedCards: movedSnapshots };
    if (attachmentChanges.length > 0) snapshot.attachmentChanges = attachmentChanges;
    if (setAsideChanges.length > 0) snapshot.setAsideChanges = setAsideChanges;
    if (deckOrderSnapshots.length > 0) snapshot.deckOrderSnapshots = deckOrderSnapshots;
    if (battleEntryIds.length > 0) snapshot.battleEntryIds = battleEntryIds;
    if (phasePlaySeqs.length > 0) snapshot.phasePlaySeqs = phasePlaySeqs;

    return {
      success: true,
      snapshot,
      logEntry: logEntries.join(" ") || `${player.name} exchanges cards.`,
    };
  }

  /** @private */
  static _triggerBattleEntries(room, enteredBattle) {
    if (!Array.isArray(enteredBattle) || enteredBattle.length === 0) {
      return { battleEntryIds: [], phasePlaySeqs: [] };
    }
    const { BattleTriggerService } = require("../../services/BattleTriggerService");
    const battleEntryIds = [];
    const phasePlaySeqs = [];
    for (const entry of enteredBattle) {
      if (PhasePlayTracker.isPlayMove(entry.card, entry.fromZone, ZONES.BATTLEFIELD)) {
        const seq = PhasePlayTracker.recordCardPlayed(room, entry.card, entry.player?.sessionId, {
          fromZone: entry.fromZone,
          toZone: ZONES.BATTLEFIELD,
        });
        if (seq) phasePlaySeqs.push(seq);
      }
      const entryRec = BattleService.recordCharacterEnteredBattle(
        room,
        entry.player,
        entry.card,
        entry.fromZone,
        ZONES.BATTLEFIELD,
        AST_ACTIONS.EXCHANGE
      );
      if (entryRec?.entryId) battleEntryIds.push(entryRec.entryId);
      BattleTriggerService.onCardEnteredBattlefield(room, entry.player, [entry.card], { from: entry.fromZone, to: ZONES.BATTLEFIELD });
      BattleService.onCardEnteredBattle(room, entry.player, entry.card, ZONES.BATTLEFIELD, {
        fromZone: entry.fromZone,
        viaEffect: AST_ACTIONS.EXCHANGE,
        entryAlreadyRecorded: true,
      });
    }
    return { battleEntryIds, phasePlaySeqs };
  }

  /**
   * Emits territory-entry triggers and immediate abilities for cards entering Territory/Set-Aside via exchange.
   * @private
   */
  static _triggerTerritoryEntries(room, enteredTerritory, sourceCard = null) {
    if (!Array.isArray(enteredTerritory) || enteredTerritory.length === 0) return;
    const grouped = new Map();
    for (const entry of enteredTerritory) {
      if (!entry?.card || !entry?.player?.sessionId) continue;
      const key = `${entry.player.sessionId}:${entry.toZone}`;
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = { player: entry.player, toZone: entry.toZone, cards: [] };
        grouped.set(key, bucket);
      }
      bucket.cards.push(entry.card);
    }
    for (const bucket of grouped.values()) {
      TerritoryPlayTriggerService.emitTerritoryPlayTriggers(room, bucket.player, bucket.cards, {
        triggerSourceCard: sourceCard,
        toZone: bucket.toZone,
      });
    }
  }

  /** @private */
  static _moveSingleCard(room, card, currentOwner, toZone, destPlayer, action = AST_ACTIONS.EXCHANGE, targetDef = null) {
    const fromZone = card.zone;
    const previousControllerId = card.controllerId || currentOwner?.sessionId;
    const coll = getZoneCollection(currentOwner, room.state, fromZone);
    const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === card.id) : -1;
    const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(card, fromZone, currentOwner, fromIndex);
    const attachedCards = AttachedCardService.collectAttachedCards(room, card.id);

    let inGameType = "";
    let inGameAlignment = "";
    if (toZone === ZONES.BATTLEFIELD && !card.inGameType && !card.inGameAlignment && BattleCharacterClassifier.isHero(card) && BattleCharacterClassifier.isEvilCharacter(card)) {
      const isAttacker = destPlayer.sessionId === room.state?.activePlayer;
      inGameType = isAttacker ? CARD_TYPES.HERO : CARD_TYPES.EVIL_CHARACTER;
      inGameAlignment = isAttacker ? ALIGNMENTS.GOOD : ALIGNMENTS.EVIL;
    }

    const revealCardInLog = shouldRevealCardInLog(room, card, fromZone, targetDef);
    const moveOptions = toZone === ZONES.BATTLEFIELD
      ? { isAbilityAction: true, battleEntryEffect: AST_ACTIONS.EXCHANGE, revealCardInLog }
      : { isAbilityAction: true, revealCardInLog };
    const result = moveCard(destPlayer, room.state, room.cardLookup, fromZone, toZone, card.id, 1, { targetPlayerId: destPlayer.sessionId }, inGameType, inGameAlignment, moveOptions);
    const moved = (result?.movedCards && result.movedCards[0]) || (result?.divertedCards && result.divertedCards[0]);
    if (!moved) return null;

    const effectiveToZone = moved.zone || toZone;
    if (effectiveToZone === ZONES.TERRITORY || effectiveToZone === ZONES.BATTLEFIELD || effectiveToZone === ZONES.SET_ASIDE) {
      moved.isFaceDown = false;
      moved.isFaceUp = true;
    }

    if (effectiveToZone === ZONES.LAND_OF_BONDAGE && card.isCaptured) moved.isCaptured = true;
    if (effectiveToZone === ZONES.TERRITORY && fromZone === ZONES.LAND_OF_BONDAGE && moved.isCaptured) moved.isCaptured = false;

    const followRes = AttachedCardService.handleMovedHost(room, moved, {
      toZone: moved.zone || toZone,
      destPlayer,
      action,
      attachedCards,
    });

    return {
      movedCard: moved,
      descriptor: { cardId: card.id, name: card.Name, fromZone, toZone: moved.zone || toZone, ownerId: destPlayer.sessionId, previousControllerId, fromIndex, cardSnapshot, wasLostSoulDiversion: Boolean(result?.divertedCards?.length) },
      extraDescriptors: followRes.movedDescriptors,
      attachmentChanges: followRes.attachmentChanges,
      setAsideChanges: followRes.setAsideChanges,
      extraLogs: followRes.logEntries,
      logEntry: result.logEntry || "",
    };
  }

  /** @private */
  static _canExchangeSelfWithTarget(actingPlayer, effect, targetDef, sourceCard, targetB) {
    if (!sourceCard || !targetB?.card || sourceCard.id === targetB.card.id) return false;
    const sourceCtrlId = sourceCard.controllerId || sourceCard.ownerId || actingPlayer.sessionId;
    if (sourceCtrlId === targetB.owner.sessionId && sourceCard.zone === targetB.card.zone) return false;
    if (PILE_ZONES.includes(targetB.card.zone) && (sourceCard.originalOwnerId || sourceCard.ownerId || sourceCtrlId) !== targetB.owner.sessionId) return false;

    const reqType = String(targetDef?.target_type || "").toLowerCase().trim();
    if (targetDef?.zone_owner && targetDef.zone_owner !== "controller" && reqType && reqType !== "card") {
      if (!matchesTargetType(sourceCard, reqType, sourceCard.inGameType || sourceCard.Type || "")) return false;
    }

    const dest = effect?.destination;
    if (dest) {
      const z = sourceCard.zone;
      if (dest === "in_play") return z === ZONES.TERRITORY || z === ZONES.BATTLEFIELD || z === ZONES.LAND_OF_BONDAGE;
      if (dest === "territory") return z === ZONES.TERRITORY || z === ZONES.LAND_OF_BONDAGE;
      const mapped = DEST_TO_ZONE[dest];
      if (mapped && z !== mapped) {
        // Single-step self-exchange ASTs (e.g. Darius' Satraps `destination: "deck"`) encode
        // where `sourceCard` moves (the target's pile/hand zone) rather than `sourceCard`'s current zone.
        const isTargetZoneSwap =
          (PILE_ZONES.includes(mapped) || mapped === ZONES.HAND) &&
          (targetB.card.zone === mapped ||
            (PILE_ZONES.includes(mapped) && PILE_ZONES.includes(targetB.card.zone))) &&
          [ZONES.TERRITORY, ZONES.BATTLEFIELD, ZONES.LAND_OF_BONDAGE, ZONES.SET_ASIDE, ZONES.HAND].includes(z);
        if (!isTargetZoneSwap) return false;
      }
    } else if (targetDef?.scope) {
      const scopeZones = TargetSelectionService._resolveTargetZones(targetDef.scope);
      const isBoardSource = sourceCard.zone === ZONES.BATTLEFIELD || sourceCard.zone === ZONES.TERRITORY;
      const scopeTouchesPlay = scopeZones.includes(ZONES.BATTLEFIELD) || scopeZones.includes(ZONES.TERRITORY);
      if (isBoardSource && !scopeTouchesPlay && !scopeZones.includes(sourceCard.zone)) {
        if (!this._isSelfExchangeCardText(sourceCard)) return false;
        if (
          reqType &&
          reqType !== "card" &&
          !matchesTargetType(sourceCard, reqType, sourceCard.inGameType || sourceCard.Type || "")
        ) {
          return false;
        }
      }
    }
    return true;
  }

  /** @private */
  static _isSelfExchangeCardText(sourceCard) {
    const sa = String(sourceCard?.SpecialAbility || sourceCard?.specialAbility || "");
    if (!sa) return false;
    if (/\bexchange\s+(?:this(?:\s+\w+)?|himself|herself|itself)\s+with\b/i.test(sa)) {
      return true;
    }
    const rawName = String(sourceCard?.Name || sourceCard?.card_name || "");
    const baseName = rawName
      .replace(/(?:\s*(?:\([^)]*\)|\[[^\]]*\]))*\s*$/g, "")
      .split(",")[0]
      .trim();
    if (baseName.length >= 3) {
      const escaped = baseName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`\\bexchange\\s+${escaped}\\s+with\\b`, "i").test(sa)) {
        return true;
      }
    }
    return false;
  }

  /** @private */
  static _resolveTargets(room, actingPlayer, targetDef, options, countInfo, sourceCard, previousSnapshot, actorCard, resolveOpts = {}) {
    const count = typeof countInfo === "number" ? countInfo : countInfo.count;
    const hasDynamic = Boolean(typeof countInfo === "object" && countInfo?.hasDynamic);

    if (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      const owner = room.state.players.get(sourceCard.controllerId || sourceCard.ownerId) || actingPlayer;
      return [{ card: sourceCard, owner }];
    }

    const explicitIds = Array.isArray(options.targetCardIds) ? options.targetCardIds : [];
    const stagedIds = new Set((previousSnapshot?.exchangePhase === "staged" ? previousSnapshot.stagedTargets || [] : []).map((t) => t.cardId));
    const candidates = [];
    const hasAnyOf = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0;
    const zoneOwner = hasAnyOf ? SelectorComposer.resolveScanZoneOwner(targetDef) : (targetDef.zone_owner || "either");
    const playersToScan = TargetSelectionService._getPlayersToScan(room, actingPlayer, zoneOwner);
    const effectiveScope = hasAnyOf ? SelectorComposer.collectEffectiveScopes(targetDef, AST_SCOPES.IN_PLAY) : targetDef.scope;
    const zoneNames = TargetSelectionService.resolveZonesForAction(effectiveScope, AST_ACTIONS.EXCHANGE, targetDef);

    for (const p of playersToScan) {
      for (const zName of zoneNames) {
        const zoneCards = TargetSelectionService.getLogicalZoneCards(room, p, zName);
        for (const card of zoneCards) {
          if (stagedIds.has(card.id)) continue;
          if (resolveOpts.excludeSourceCard && sourceCard && card.id === sourceCard.id) continue;
          if (explicitIds.length > 0 && !explicitIds.includes(card.id)) continue;
          const filterCtx = { room, actingPlayer, sourceCard, actorCard, actionType: AST_ACTIONS.EXCHANGE, candidateZone: zName, candidateOwnerId: p.sessionId, previousSnapshot };
          if (TargetSelectionService.matchesFilter(card, targetDef, filterCtx)) {
            candidates.push({ card, owner: p });
            if (!hasDynamic && candidates.length >= count) return candidates;
          }
        }
      }
    }

    if (hasDynamic && explicitIds.length === 0) {
      const resolved = parseTargetCount(targetDef, undefined, { room, player: actingPlayer, sourceCard, eligibleCount: candidates.length, previousSnapshot, options });
      return candidates.slice(0, resolved.count);
    }
    return candidates.slice(0, count);
  }

  /** @private */
  static _emptySuccess(player, item, reasonMsg) {
    return {
      success: true,
      snapshot: { action: AST_ACTIONS.EXCHANGE, timestamp: Date.now(), playerId: player.sessionId, cardId: item?.cardId || "", movedCards: [] },
      logEntry: `${player.name} ${reasonMsg}`,
    };
  }
}

module.exports = { ExchangeHandler };

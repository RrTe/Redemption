// server/src/ast/handlers/ZoneTransferHandler.js
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { PHASES } = require("../../../../shared/phases");
const { CARD_TYPES, ALIGNMENTS, MAX_HAND_SIZE } = require("../../../../shared/card-constants");
const {
  AST_ACTIONS,
  AST_SCOPES,
  AST_SELECTION_MODES,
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
const { VictoryService } = require("../../services/VictoryService");
const { SearchTracker } = require("../../services/SearchTracker");
const { shouldRevealCardInLog } = require("../../utils/targetVerificationHelper");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

const IN_PLAY_PLACE_ZONES = new Set([
  ZONES.TERRITORY,
  ZONES.BATTLEFIELD,
  ZONES.ARTIFACT,
  ZONES.SET_ASIDE,
]);

/**
 * Handler for executing zone transfer ability primitives:
 * - bounce (moves cards to owner's hand, handling overflow per REG 1074)
 * - topdeck (moves cards to top of owner's deck)
 * - underdeck (moves cards to bottom of owner's deck)
 * - banish (moves cards to owner's banish pile)
 * - place (moves cards to specified destination zone)
 * - take (moves cards from searched zones to hand/territory/battle/deck)
 */
class ZoneTransferHandler {
  /**
   * Executes a zone transfer effect step.
   *
   * @param {object} context Execution context.
   * @param {import('../../rooms/GameRoom').GameRoom} context.room Active game room.
   * @param {object} context.player Acting player.
   * @param {object} context.effect AST effect object.
   * @param {object} context.item Chronicle item being executed.
   * @param {object} [context.options] Optional parameters (e.g. explicit targetCardIds).
   * @param {object} [context.previousSnapshot] Snapshot from previous step for chained targets.
   * @returns {{ success: boolean, snapshot: object, logEntry?: string, error?: string }} Execution result.
   */
  static execute(context) {
    const { room, player, effect, item, options = {}, previousSnapshot } = context;

    if (!room || !player) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const action = effect?.action || AST_ACTIONS.BOUNCE;
    const { toZone, position } = this._determineDestination(effect, action);
    const targetDef = effect?.target || {};
    const sourceCard = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    const initialCountInfo = parseTargetCount(targetDef, effect?.count, {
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
      options,
      initialCountInfo,
      sourceCard,
      action,
      previousSnapshot,
      toZone,
      options.actorCard || context.actorCard,
      context
    );

    if (targets.length === 0) {
      const searchSeq = SearchTracker.isImplicitSearchTarget(targetDef, effect)
        ? SearchTracker.recordSearch(room, player.sessionId, {
            sourceCardId: item?.cardId,
            action,
            searchedZones: targetDef.scope || [],
          })
        : 0;
      logger.info(`[ZoneTransferHandler] No eligible targets found for action '${action}'.`);
      return {
        success: true,
        snapshot: {
          action,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          transferredCards: [],
          movedCards: [],
          ...(searchSeq ? { searchSeqs: [searchSeq] } : {}),
        },
        logEntry: `${player.name} finds no eligible targets for ${action}.`,
      };
    }

    // Special Initiative Interception Check:
    // Triggers if removing target cards would clear all opponent battle characters.
    const siResult = SpecialInitiativeService.checkAndTrigger(
      room,
      player,
      targets,
      item,
      options,
      `targeted for ${action}`
    );
    if (siResult) {
      return siResult;
    }

    const { AST_TRIGGER_EVENTS } = require("../../../../shared/astConstants");
    const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
    const { ReplacementEffectService } = require("../../services/ReplacementEffectService");
    const eventByAction = {
      [AST_ACTIONS.BANISH]: AST_TRIGGER_EVENTS.WOULD_BE_BANISHED,
      [AST_ACTIONS.BOUNCE]: AST_TRIGGER_EVENTS.WOULD_BE_BOUNCED,
      [AST_ACTIONS.TOPDECK]: AST_TRIGGER_EVENTS.WOULD_BE_TOPDECKED,
      [AST_ACTIONS.UNDERDECK]: AST_TRIGGER_EVENTS.WOULD_BE_UNDERDECKED,
    };
    const harmfulZonesOrActions = new Set([
      AST_ACTIONS.CAPTURE, AST_ACTIONS.BANISH, AST_ACTIONS.BOUNCE,
      AST_ACTIONS.TOPDECK, AST_ACTIONS.UNDERDECK, AST_ACTIONS.RESERVE, AST_ACTIONS.SET_ASIDE,
    ]);
    const replRes = ReplacementEffectService.interceptTargets(
      room,
      player,
      targets,
      ({ card, owner }) => {
        const events = [];
        if (eventByAction[action]) events.push(eventByAction[action]);
        else if (action === AST_ACTIONS.PLACE && toZone === ZONES.DISCARD) events.push(AST_TRIGGER_EVENTS.WOULD_BE_DISCARDED);
        else if (action === AST_ACTIONS.PLACE && toZone === ZONES.BANISH) events.push(AST_TRIGGER_EVENTS.WOULD_BE_BANISHED);
        const isOpponentOwned = (card.controllerId || owner?.sessionId) !== player.sessionId;
        if (
          (harmfulZonesOrActions.has(action) || toZone === ZONES.DISCARD || toZone === ZONES.BANISH) &&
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

    // Broadcast action telegraph to both players for deterministic/resolved targets
    if (effectiveTargets.length > 0) {
      const explicitPileId =
        options.targetPileId ||
        (effectiveTargets[0]?.card?.zone === ZONES.DECK ? `${effectiveTargets[0].owner.sessionId}:${ZONES.DECK}` : undefined);
      ActionTelegraphService.send(room, {
        sourceCardId: item?.cardId,
        targetCardIds: effectiveTargets.map((t) => t.card.id),
        targetPileId: explicitPileId,
        action,
        durationMs: 500,
      });
    }

    if (options.specialInitiativeDeclined && room.state?.battle) {
      room.state.battle.specialInitiativePlayerId = "";
    }

    const transferredSnapshots = [];
    const placedChanges = [];
    const attachmentChanges = [];
    const setAsideChanges = [];
    const logEntries = [...replRes.logEntries];
    const processedIds = new Set();

    // Execute zone transfers for each resolved target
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

      // Resolve destination controller BEFORE hand-limit overflow check so `take` targets the taker's hand (REG Take and Give)
      let destPlayer = trueOwner;
      if (action === AST_ACTIONS.TAKE) {
        if (effect?.destination_owner === "opponent") {
          const opp = Array.from(room.state.players.values()).find((p) => p.sessionId !== player.sessionId);
          destPlayer = opp || player;
        } else {
          destPlayer = player;
        }
      } else if (action === AST_ACTIONS.GIVE && effect?.destination_owner !== "controller") {
        const opp = Array.from(room.state.players.values()).find((p) => p.sessionId !== player.sessionId);
        if (opp) destPlayer = opp;
      } else if (toZone === ZONES.LAND_OF_REDEMPTION) {
        destPlayer =
          effect?.destination_owner === "opponent"
            ? (Array.from(room.state.players.values()).find((p) => p.sessionId !== player.sessionId) || player)
            : player;
      }

      // Determine effective destination zone (handling hand limit overflow per REG 527-530 / 1074)
      let effectiveToZone = toZone;
      if (toZone === ZONES.HAND) {
        effectiveToZone = AttachedCardService.resolveHandOverflowZone(card, destPlayer);
        if (effectiveToZone !== ZONES.HAND) {
          logger.info(
            `[ZoneTransferHandler] Hand limit (${MAX_HAND_SIZE}) reached for ${destPlayer.name}. Overflowing ${card.Name} to ${effectiveToZone} per REG 1074.`
          );
        }
      }

      const moveCoords = {
        position,
        targetPlayerId: destPlayer.sessionId,
      };

      let inGameType = "";
      let inGameAlignment = "";
      if (
        effectiveToZone === ZONES.BATTLEFIELD &&
        !card.inGameType &&
        !card.inGameAlignment &&
        BattleCharacterClassifier.isHero(card) &&
        BattleCharacterClassifier.isEvilCharacter(card)
      ) {
        const controllerSession = card.controllerId || player.sessionId;
        const isAttacker = controllerSession === room.state?.activePlayer;
        inGameType = isAttacker ? CARD_TYPES.HERO : CARD_TYPES.EVIL_CHARACTER;
        inGameAlignment = isAttacker ? ALIGNMENTS.GOOD : ALIGNMENTS.EVIL;
      }

      // When `place` targets an in-play zone the card is already in (e.g., Dominant placed in Territory),
      // mark it as placed in play so post-resolution auto-discard leaves it on the board.
      if (
        action === AST_ACTIONS.PLACE &&
        IN_PLAY_PLACE_ZONES.has(effectiveToZone) &&
        fromZone === effectiveToZone &&
        (!previousControllerId || previousControllerId === destPlayer.sessionId)
      ) {
        processedIds.add(card.id);
        const prevIsPlaced = Boolean(card.isPlaced);
        card.isPlaced = true;
        placedChanges.push({
          cardId: card.id,
          prevIsPlaced,
          toZone: effectiveToZone,
        });
        logEntries.push(`${player.name} places ${formatCardLink(card)} in ${effectiveToZone}.`);
        continue;
      }

      const revealCardInLog = shouldRevealCardInLog(room, card, fromZone, targetDef);
      const result = moveCard(
        destPlayer,
        room.state,
        room.cardLookup,
        fromZone,
        effectiveToZone,
        card.id,
        1,
        moveCoords,
        inGameType,
        inGameAlignment,
        { isAbilityAction: true, revealCardInLog }
      );

      const movedOrDiverted =
        (result?.movedCards && result.movedCards[0]) ||
        (result?.divertedCards && result.divertedCards[0]);

      if (movedOrDiverted) {
        processedIds.add(card.id);
        const finalZone = movedOrDiverted.zone || effectiveToZone;
        if (finalZone === ZONES.ARTIFACT) {
          movedOrDiverted.isFaceDown = true;
          movedOrDiverted.isFaceUp = false;
        }
        if (action === AST_ACTIONS.PLACE && IN_PLAY_PLACE_ZONES.has(finalZone)) {
          const prevIsPlaced = Boolean(movedOrDiverted.isPlaced);
          movedOrDiverted.isPlaced = true;
          placedChanges.push({
            cardId: movedOrDiverted.id,
            prevIsPlaced,
            toZone: finalZone,
          });
        }
        transferredSnapshots.push({
          cardId: card.id,
          name: card.Name,
          fromZone,
          toZone: movedOrDiverted.zone || effectiveToZone,
          ownerId: destPlayer.sessionId,
          previousControllerId,
          fromIndex,
          cardSnapshot,
          position: position || "as_is",
          wasLostSoulDiversion: Boolean(result?.divertedCards?.length),
        });
        if (result.logEntry) logEntries.push(result.logEntry);

        const followRes = AttachedCardService.handleMovedHost(room, movedOrDiverted, {
          toZone:
            toZone === ZONES.HAND && !result?.divertedCards?.length
              ? ZONES.HAND
              : (movedOrDiverted.zone || effectiveToZone),
          destPlayer,
          action,
          position,
          attachedCards,
        });
        for (const desc of followRes.movedDescriptors) {
          processedIds.add(desc.cardId);
          transferredSnapshots.push(desc);
        }
        attachmentChanges.push(...followRes.attachmentChanges);
        setAsideChanges.push(...followRes.setAsideChanges);
        logEntries.push(...followRes.logEntries);
      }
    }

    const battleEntryIds = [];
    for (const s of transferredSnapshots) {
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
            action
          );
          if (entryRec?.entryId) battleEntryIds.push(entryRec.entryId);
          BattleService.onCardEnteredBattle(room, entryPlayer, enteredCard, ZONES.BATTLEFIELD, {
            fromZone: s.fromZone,
            viaEffect: action,
            entryAlreadyRecorded: true,
          });
        }
      }
    }

    if (replRes.battlefieldAffected || transferredSnapshots.some((s) => s.fromZone === ZONES.BATTLEFIELD)) {
      BattleService.recalculate(room);
    } else {
      BattleService.syncBattleTypeOnLostSoulMove(room, transferredSnapshots);
    }

    const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
    const harmfulActions = new Set([
      AST_ACTIONS.CAPTURE, AST_ACTIONS.BANISH, AST_ACTIONS.BOUNCE,
      AST_ACTIONS.TOPDECK, AST_ACTIONS.UNDERDECK, AST_ACTIONS.RESERVE, AST_ACTIONS.SET_ASIDE,
    ]);
    const sourceCardRef = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    for (const snap of transferredSnapshots) {
      const targetCard = room.cardLookup?.get(snap.cardId);
      if (!targetCard) continue;
      const ctx = { subjectCard: targetCard, triggerSourceCard: sourceCardRef || null, extraSourceCards: [targetCard] };
      if (snap.fromZone === ZONES.BATTLEFIELD && snap.toZone !== ZONES.BATTLEFIELD) {
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_REMOVED_FROM_BATTLE, ctx);
      }
      if (harmfulActions.has(action) && snap.previousControllerId && snap.previousControllerId !== player.sessionId) {
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_HARMED, ctx);
      }
    }

    // If a card is placed into play during its controller's own Upkeep Phase (e.g. Three Woes),
    // queue its own `upkeep` triggered ability to fire in this same Upkeep Phase.
    if (
      action === AST_ACTIONS.PLACE &&
      placedChanges.length > 0 &&
      room.state?.currentPhase === PHASES.UPKEEP &&
      room.state?.activePlayer
    ) {
      for (const chg of placedChanges) {
        const placedCard = room.cardLookup?.get(chg.cardId);
        if (!placedCard || !IN_PLAY_PLACE_ZONES.has(placedCard.zone)) continue;
        const cardCtrlId = placedCard.controllerId || player.sessionId;
        if (cardCtrlId !== room.state.activePlayer) continue;
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.UPKEEP, {
          controllerFilter: room.state.activePlayer,
          subjectCard: placedCard,
          onlySubjectCards: true,
          deferToPending: true,
        });
      }
    }

    const lorCountsByPlayer = new Map();
    for (const s of transferredSnapshots) {
      if (s.toZone === ZONES.LAND_OF_REDEMPTION && s.fromZone !== ZONES.LAND_OF_REDEMPTION && s.ownerId) {
        lorCountsByPlayer.set(s.ownerId, (lorCountsByPlayer.get(s.ownerId) || 0) + 1);
      }
    }
    const redeemedSoulChanges = [];
    for (const [pid, delta] of lorCountsByPlayer.entries()) {
      const targetP = room.state.players.get(pid);
      if (!targetP) continue;
      redeemedSoulChanges.push({
        playerId: pid,
        prevRedeemedSouls: Number(targetP.redeemedSouls || 0),
      });
      VictoryService.syncRedeemedSouls(targetP, { delta });
      VictoryService.checkVictory(room, { preferredWinnerId: pid, reason: "souls" });
    }

    const snapshot = {
      action,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || "",
      movedCards: transferredSnapshots,
      transferredCards: transferredSnapshots,
    };
    if (placedChanges.length > 0) snapshot.placedChanges = placedChanges;
    if (attachmentChanges.length > 0) snapshot.attachmentChanges = attachmentChanges;
    if (setAsideChanges.length > 0) snapshot.setAsideChanges = setAsideChanges;
    if (battleEntryIds.length > 0) snapshot.battleEntryIds = battleEntryIds;
    if (redeemedSoulChanges.length > 0) snapshot.redeemedSoulChanges = redeemedSoulChanges;
    if (replRes.replacementSnapshots.length > 0) snapshot.replacementSnapshots = replRes.replacementSnapshots;
    if (searchSeq) snapshot.searchSeqs = [searchSeq];

    return {
      success: true,
      snapshot,
      logEntry:
        logEntries.join(" ") ||
        `${player.name} executes ${action} on ${transferredSnapshots.length} card(s).`,
    };
  }

  /**
   * Maps action and AST effect definition to destination zone and position.
   *
   * @param {object} effect AST effect definition.
   * @param {string} action AST action name.
   * @returns {{ toZone: string, position: string | null }} Target zone and deck position.
   * @private
   */
  static _determineDestination(effect, action) {
    if (action === AST_ACTIONS.BOUNCE) {
      return { toZone: ZONES.HAND, position: null };
    }
    if (action === AST_ACTIONS.TOPDECK) {
      return { toZone: ZONES.DECK, position: "top" };
    }
    if (action === AST_ACTIONS.UNDERDECK) {
      return { toZone: ZONES.DECK, position: "bottom" };
    }
    if (action === AST_ACTIONS.BANISH) {
      return { toZone: ZONES.BANISH, position: null };
    }
    if (action === AST_ACTIONS.TAKE) {
      const dest = effect?.destination;
      if (dest === "territory") return { toZone: ZONES.TERRITORY, position: null };
      if (dest === "battle" || dest === "battlefield") return { toZone: ZONES.BATTLEFIELD, position: null };
      if (dest === "deck") {
        return {
          toZone: ZONES.DECK,
          position: effect?.destination_position === "bottom" ? "bottom" : "top",
        };
      }
      return { toZone: ZONES.HAND, position: null };
    }
    if (action === AST_ACTIONS.GIVE) {
      const dest = effect?.destination;
      if (dest === "land_of_bondage") return { toZone: ZONES.LAND_OF_BONDAGE, position: null };
      if (dest === "land_of_redemption") return { toZone: ZONES.LAND_OF_REDEMPTION, position: null };
      if (dest === "hand") return { toZone: ZONES.HAND, position: null };
      return { toZone: ZONES.TERRITORY, position: null };
    }
    if (action === AST_ACTIONS.PLACE) {
      const dest = effect?.destination;
      const pos = effect?.destination_position === "bottom" ? "bottom" : (effect?.destination_position === "top" ? "top" : null);
      if (dest === "hand") return { toZone: ZONES.HAND, position: null };
      if (dest === "deck") return { toZone: ZONES.DECK, position: pos || "top" };
      if (dest === "discard_pile" || dest === "discard") return { toZone: ZONES.DISCARD, position: null };
      if (dest === "banish_pile" || dest === "banish") return { toZone: ZONES.BANISH, position: null };
      if (dest === "reserve_pile" || dest === "reserve") return { toZone: ZONES.RESERVE, position: null };
      if (dest === "land_of_bondage") return { toZone: ZONES.LAND_OF_BONDAGE, position: null };
      if (dest === "land_of_redemption") return { toZone: ZONES.LAND_OF_REDEMPTION, position: null };
      if (dest === "artifact" || dest === "artifact_pile") return { toZone: ZONES.ARTIFACT, position: null };
      return { toZone: ZONES.TERRITORY, position: null };
    }
    return { toZone: ZONES.HAND, position: null };
  }

  /**
   * Resolves target cards matching AST filter criteria.
   *
   * @param {import('../../rooms/GameRoom').GameRoom} room Active room.
   * @param {object} actingPlayer Acting player.
   * @param {object} targetDef AST target definition.
   * @param {object} options Options with explicit targetCardIds or targetPileId.
   * @param {number} count Maximum count to select.
   * @param {object} [sourceCard] Source card initiating the effect.
   * @param {string} [action] AST action name.
   * @param {object} [previousSnapshot] Snapshot from previous effect step.
   * @param {string} [toZone] Resolved destination zone.
   * @returns {Array<{ card: object, owner: object }>} Selected targets with owners.
   * @private
   */
  static _resolveTargets(
    room,
    actingPlayer,
    targetDef,
    options,
    countInfo,
    sourceCard = null,
    action = AST_ACTIONS.BOUNCE,
    previousSnapshot = null,
    toZone = ZONES.HAND,
    actorCard = null,
    context = {}
  ) {
    const count = typeof countInfo === "number" ? countInfo : countInfo.count;
    const hasDynamic = Boolean(typeof countInfo === "object" && countInfo?.hasDynamic);
    const isAutoAllPileChoice = TargetSelectionService.isEitherPrivateZoneAllChoice(targetDef, {
      actionType: action,
    });
    // 1. Explicit pile target (e.g. topdeck/take top N cards of targeted deck)
    if (options.targetPileId && !isAutoAllPileChoice) {
      const [targetOwnerId, targetZone] = options.targetPileId.split(":");
      const targetPlayer = room.state.players.get(targetOwnerId);
      const zoneName = targetZone || ZONES.DECK;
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
      const isSelfPlaceToPlay = action === AST_ACTIONS.PLACE && IN_PLAY_PLACE_ZONES.has(toZone);
      if (!isSelfPlaceToPlay && !SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      const owner =
        room.state.players.get(sourceCard.controllerId || sourceCard.ownerId) || actingPlayer;
      return [{ card: sourceCard, owner }];
    }

    // 3. Resolve explicit or context-scoped card IDs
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
      TargetSelectionService.resolveZonesForAction(effectiveScope, action, targetDef),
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

        for (let i = 0; i < zoneCards.length; i++) {
          const card = zoneCards[i];

          // REG line 2829: If topdeck/underdeck would not change location of a card, not a valid target
          if (toZone === ZONES.DECK && zName === ZONES.DECK) {
            if (action === AST_ACTIONS.TOPDECK && i === 0) continue;
            if (action === AST_ACTIONS.UNDERDECK && i === zoneCards.length - 1) continue;
          }

          const filterContext = {
            room,
            actingPlayer,
            sourceCard,
            actorCard,
            actionType: action,
            candidateZone: zName,
            candidateOwnerId: p.sessionId,
            previousSnapshot,
          };
          if (explicitIds.length > 0) {
            if (
              explicitIds.includes(card.id) &&
              TargetSelectionService.matchesFilter(card, targetDef, filterContext)
            ) {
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

module.exports = { ZoneTransferHandler };


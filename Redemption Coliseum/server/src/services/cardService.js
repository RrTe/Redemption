// server/services/cardService.js
const logger = require("../utils/logger");
const { ZONES, ALL_ZONES, PILE_ZONES } = require("../../../shared/zones");
const {
  CARD_TYPES,
  MANAGED_TERRITORY_TYPES,
  MAX_HAND_SIZE,
} = require("../../../shared/card-constants");
const { PHASES } = require("../../../shared/phases");
const { MoveValidator } = require("../../../shared/rules/MoveValidator");
const { MovementRules } = require("../../../shared/rules/MovementRules");
const { SideAttributeEvaluator } = require("../../../shared/rules/SideAttributeEvaluator");
const { ArraySchema, $changes } = require("@colyseus/schema");
const { PlayerState } = require("../state/PlayerState");
const { ActionType } = require("../../../shared/actions");
const { CardAction } = require("../../../shared/actionSchema");
const { ACTION_DESCRIPTIONS } = require("../../../shared/actionStrings");
const util = require("util");

const CHANGES_SYMBOL = $changes || "~changes";

/**
 * Synchronizes parentIndex across all elements in an ArraySchema after
 * an unshift, shift, or splice operation.
 *
 * @param {ArraySchema} zoneArr The zone collection.
 */
function _syncParentIndexes(zoneArr) {
  if (!zoneArr || !zoneArr[CHANGES_SYMBOL]) return;
  const changeTree = zoneArr[CHANGES_SYMBOL];
  const root = changeTree.root;
  for (let i = 0; i < zoneArr.length; i++) {
    const item = zoneArr[i];
    if (item && item[CHANGES_SYMBOL]) {
      const itemChanges = item[CHANGES_SYMBOL];
      if (itemChanges.hasParent && itemChanges.hasParent((p) => p && p[CHANGES_SYMBOL] === changeTree)) {
        itemChanges.addParent(zoneArr, i);
      } else if (itemChanges.setParent) {
        itemChanges.setParent(zoneArr, root, i);
      }
    }
  }
}

/**
 * Replaces an ArraySchema's contents with orderedItems without losing Schema root
 * references or leaving stale deletedIndexes from earlier operations in the same tick.
 *
 * @param {ArraySchema} zoneArr - Target Colyseus ArraySchema collection.
 * @param {Array} orderedItems - Desired ordered item list.
 */
function _replaceArraySchemaOrder(zoneArr, orderedItems) {
  const changeTree = zoneArr?.[CHANGES_SYMBOL];
  const root = changeTree?.root;
  const retainedTrees = [];

  if (root) {
    // Bump refCount before clear() so surviving items stay >= 1 and are not
    // dropped from root.allChanges or detached from child StateViews.
    for (const item of new Set(orderedItems)) {
      const itemChanges = item?.[CHANGES_SYMBOL];
      if (itemChanges && itemChanges.root === root) {
        root.add(itemChanges);
        retainedTrees.push(itemChanges);
      }
    }
  }

  if (zoneArr.length > 0) {
    zoneArr.clear();
  }
  // Colyseus v3 ArraySchema#clear() leaves stale deletedIndexes until encode flush;
  // resetting prevents splice/getByIndex index corruption within the same tick.
  if (zoneArr.deletedIndexes !== undefined && zoneArr.length === 0 && (!zoneArr.tmpItems || zoneArr.tmpItems.length === 0)) {
    zoneArr.deletedIndexes = {};
  }

  if (orderedItems.length > 0) {
    zoneArr.push(...orderedItems);
  }

  for (const itemChanges of retainedTrees) {
    root.remove(itemChanges);
  }

  _syncParentIndexes(zoneArr);
}

/**
 * Removes and returns the element at `cardIndex` from a zone collection safely for Colyseus v3
 * `ArraySchema` + `StateView` synchronization (avoids same-tick `push` + `splice` duplicate/ghost
 * index corruption on connected clients).
 *
 * @param {ArraySchema|Array} zoneArr Target zone collection.
 * @param {number} cardIndex Index to remove.
 * @returns {any} Removed card instance.
 */
function _removeFromZoneAtIndex(zoneArr, cardIndex) {
  if (!(zoneArr instanceof ArraySchema)) {
    const [removed] = zoneArr.splice(cardIndex, 1);
    return removed;
  }

  const removed = zoneArr[cardIndex];
  const remaining = Array.from(zoneArr);
  remaining.splice(cardIndex, 1);
  _replaceArraySchemaOrder(zoneArr, remaining);
  return removed;
}

/**
 * Inserts a card at index 0 of a target zone collection safely for Colyseus sync.
 *
 * @param {ArraySchema|Array} zoneArr - Target zone collection.
 * @param {Card} card - Card to insert at the top.
 */
function _unshiftToZone(zoneArr, card) {
  if (!(zoneArr instanceof ArraySchema)) {
    zoneArr.unshift(card);
    return;
  }

  // Rebuild via clear()+push() when non-empty so multi-unshift and same-tick
  // splice+unshift sequences produce deterministic ADD indices on clients.
  _replaceArraySchemaOrder(zoneArr, [card, ...Array.from(zoneArr)]);
}


/**
 * Helper function for human-readable zone names in the log.
 */
function getZoneDisplayName(zone, isOpponent = false) {
  const prefix = isOpponent ? "opponent's " : "their ";

  switch (zone) {
    case ZONES.DECK: return prefix + "Deck";
    case ZONES.HAND: return prefix + "Hand";
    case ZONES.DISCARD: return prefix + "Discard Pile";
    case ZONES.RESERVE: return prefix + "Reserve";
    case ZONES.BANISH: return prefix + "Banish Zone";
    case ZONES.SET_ASIDE: return prefix + "Set-Aside Area";
    case ZONES.ARTIFACT: return prefix + "Artifact Pile";
    case ZONES.TERRITORY: return prefix + "Territory";
    case ZONES.LAND_OF_BONDAGE: return prefix + "Land of Bondage";
    case ZONES.LAND_OF_REDEMPTION: return prefix + "Land of Redemption";
    case ZONES.BATTLEFIELD: return "Battlefield";
    default: return zone;
  }
}

/**
 * Helper function: Returns the appropriate zone collection.
 * Uses ZONES for consistent references.
 *
 * @param {PlayerState} player - The player state.
 * @param {RoomState} state - The room state.
 * @param {string} zone - The target zone identifier.
 * @returns {ArraySchema<Card>} The zone collection.
 */
function getZoneCollection(player, state, zone) {
  // Global zones are retrieved directly from the room state.
  if (zone === ZONES.BATTLEFIELD) return state.battlefield;

  if (!Object.values(ZONES).includes(zone) || zone === ZONES.BATTLEFIELD) {
    throw new Error(`Unknown zone: ${zone}`);
  }

  // Player-specific zones require a valid player context.
  if (!player) {
    throw new Error(`Player context missing for zone: ${zone}`);
  }

  switch (zone) {
    case ZONES.DECK:
      return player[ZONES.DECK];
    case ZONES.HAND:
      return player[ZONES.HAND];
    case ZONES.DISCARD:
      return player[ZONES.DISCARD];
    case ZONES.RESERVE:
      return player[ZONES.RESERVE];
    case ZONES.BANISH:
      return player[ZONES.BANISH];
    case ZONES.SET_ASIDE:
      return player[ZONES.SET_ASIDE];
    case ZONES.ARTIFACT:
      return player[ZONES.ARTIFACT];
    case ZONES.TERRITORY:
      return player[ZONES.TERRITORY];
    case ZONES.LAND_OF_BONDAGE:
      return player[ZONES.LAND_OF_BONDAGE];
    case ZONES.LAND_OF_REDEMPTION:
      return player[ZONES.LAND_OF_REDEMPTION];
    default:
      throw new Error(`Unknown zone: ${zone}`);
  }
}

/**
 * Validation logic for card movements.
 *
 * @param {Card} card - The card to move.
 * @param {RoomState} state - The current game state.
 * @param {string} cardControllerId - The ID of the controlling player.
 * @param {string} targetPlayerId - The ID of the target player.
 * @param {string} fromZone - Source zone name.
 * @param {string} toZone - Target zone name.
 * @param {object} [options={}] - Additional move options.
 * @returns {{valid: boolean, error?: string}} Validation result.
 */
function _validateMove(
  card,
  state,
  cardControllerId,
  targetPlayerId,
  fromZone,
  toZone,
  options = {},
) {
  return MoveValidator.validate({
    card,
    state,
    cardControllerId,
    targetPlayerId,
    fromZone,
    toZone,
    options,
  });
}

/**
 * Finds a card and its controller using the central lookup map.
 *
 * @param {Map<string, Card>} cardLookup - Central lookup map for all cards.
 * @param {RoomState} state - Global room state.
 * @param {string} cardId - Card ID to find.
 * @param {string} fromZone - Expected source zone.
 * @returns {{card: Card, controller: PlayerState, fromArr: ArraySchema<Card>, cardIndex: number, actualZone: string, controllerId: string} | null}
 */
function _findCardAndOwner(cardLookup, state, cardId, fromZone) {
  if (!cardId || typeof cardId !== "string") {
    logger.error(
      `[FIND_CARD_ERROR] Invalid cardId provided: ${cardId} (type: ${typeof cardId})`,
    );
    return null;
  }

  const card = cardLookup.get(cardId);
  if (!card) {
    logger.warn(
      `[FIND_CARD] Card with ID '${cardId}' not found in global lookup map.`,
    );
    return null;
  }

  logger.debug(
    `[FIND_CARD] Found card '${card.Name}' (${card.id}). Its controllerId is '${card.controllerId}'.`,
  );

  const controller = state.players.get(card.controllerId);
  if (!controller) {
    logger.error(
      `[FIND_CARD_ERROR] Controller with ID '${card.controllerId}' not found in state for card '${cardId}'.`,
    );
    return null;
  }

  // Use actual current zone of the card if it doesn't match 'fromZone'
  const actualZone = card.zone || fromZone || "unknown";
  let fromArr = getZoneCollection(controller, state, actualZone);
  let cardIndex = fromArr.findIndex((c) => c.id === cardId);

  if (cardIndex === -1 && state.players) {
    for (const [pId, p] of state.players.entries()) {
      if (pId === card.controllerId) continue;
      const candidateArr = getZoneCollection(p, state, actualZone);
      const idx = candidateArr.findIndex((c) => c.id === cardId);
      if (idx !== -1) {
        logger.warn(
          `[FIND_CARD_RECOVER] Card '${cardId}' was registered to controller '${card.controllerId}', but found in player '${pId}' ${actualZone}. Auto-correcting controller.`,
        );
        card.controllerId = pId;
        fromArr = candidateArr;
        cardIndex = idx;
        break;
      }
    }
  }

  if (cardIndex === -1) {
    logger.warn(
      `[FIND_CARD_FAIL] Card '${cardId}' not found in its reported zone '${actualZone}'. State inconsistency detected.`,
    );
    return null;
  }

  if (actualZone !== fromZone) {
    logger.debug(`[FIND_CARD_RECOVER] Card '${cardId}' found in '${actualZone}' instead of expected '${fromZone}'. Proceeding with actual zone.`);
  }

  return {
    card,
    controller,
    fromArr,
    cardIndex,
    actualZone,
    controllerId: card.controllerId,
  };
}

/**
 * Draws cards from deck, applying the Lost Soul rule.
 * Lost Souls are automatically diverted to Land of Bondage and a replacement card is drawn.
 *
 * @param {PlayerState} player - The player drawing cards.
 * @param {RoomState} state - Global room state.
 * @param {number} count - Number of valid cards to draw.
 * @param {Map<string, Card>} cardLookup - Central lookup map.
 * @param {boolean} [allowReplacement=true] - Whether to draw a replacement card on diversion.
 * @returns {{validCards: Card[], divertedCards: Card[]}}
 */
function _drawCardsWithLostSoulRule(player, state, count, cardLookup, allowReplacement = true) {
  const deck = getZoneCollection(player, state, ZONES.DECK);
  const landOfBondage = getZoneCollection(player, state, ZONES.LAND_OF_BONDAGE);
  const validCards = [];
  const divertedCards = [];
  const drawOrder = [];
  let drawnCount = 0;
  let pendingReplacementDraws = 0;

  while ((drawnCount < count || pendingReplacementDraws > 0) && deck.length > 0) {
    const isReplacement = pendingReplacementDraws > 0;
    if (isReplacement) {
      pendingReplacementDraws--;
    } else {
      drawnCount++;
    }
    const shiftedCard = deck.shift();
    const card = shiftedCard.clone();

    // Update cardLookup with cloned instance
    if (cardLookup) cardLookup.set(card.id, card);

    if (card.Type === CARD_TYPES.LOST_SOUL || (card.Type && card.Type.includes("Lost Soul"))) {
      logger.debug(
        `[LOST_SOUL_RULE] Lost Soul '${card.Name}' drawn from deck. Diverting to ${ZONES.LAND_OF_BONDAGE}.`,
      );
      card.zone = ZONES.LAND_OF_BONDAGE;
      card.lastMoved = Date.now();
      card.isFaceUp = true;
      card._lostSoulActivated = false;
      card.counters.clear();
      landOfBondage.push(card);
      divertedCards.push(card);
      drawOrder.push({ card, toZone: ZONES.LAND_OF_BONDAGE, isDiverted: true, isReplacement });

      // Add available action for Lost Soul moved to Land of Bondage (skip explicit vanilla Meek cards)
      if (!SideAttributeEvaluator.hasNoExecutableSpecialAbility(card)) {
        const action = new CardAction();
        action.id = `soul_${Date.now()}_${card.id}`;
        action.type = ActionType.ACTIVATE_ABILITY;
        action.description = ACTION_DESCRIPTIONS.ACTIVATE_ABILITY;
        action.isMandatory = false;
        addAvailableAction(state, card, action);
      }


      // ✨ FIX: StateView update for Lost Soul
      if (state._clientViews) {
        const oldView = state._clientViews.get(shiftedCard.controllerId);
        if (oldView) {
          oldView.remove(shiftedCard);
        }

        const newView = state._clientViews.get(card.controllerId);
        if (newView) {
          newView.add(card);
          logger.debug(`[DRAW_FROM_DECK/LS] Added cloned Lost Soul ${card.Name} to StateView of ${card.controllerId}`);
        }
      }

      if (allowReplacement) {
        pendingReplacementDraws++;
      }
    } else {
      validCards.push(card);
      drawOrder.push({ card, toZone: null, isDiverted: false, isReplacement });
    }
  }

  _syncParentIndexes(deck);

  return { validCards, divertedCards, drawOrder };
}

/**
 * Applies captured pre-move snapshot attributes onto a card instance.
 *
 * @param {Card} card - Card instance being restored.
 * @param {object} snap - Captured snapshot descriptor.
 */
function _applySnapshotToCard(card, snap) {
  if (!card || !snap) return;
  if (snap.fromCoords) {
    if (typeof snap.fromCoords.x === "number") card.x = snap.fromCoords.x;
    if (typeof snap.fromCoords.y === "number") card.y = snap.fromCoords.y;
  }
  if (snap.controllerId) card.controllerId = snap.controllerId;
  if (snap.isFaceUp !== undefined) card.isFaceUp = snap.isFaceUp;
  if (snap.isFaceDown !== undefined) card.isFaceDown = snap.isFaceDown;
  if (snap.isTapped !== undefined) card.isTapped = Boolean(snap.isTapped);
  if (snap.isFlipped !== undefined) card.isFlipped = Boolean(snap.isFlipped);
  if (snap.rotation !== undefined) card.rotation = snap.rotation;
  if (snap.isParalyzed !== undefined) card.isParalyzed = snap.isParalyzed;
  if (snap.paralyzeRounds !== undefined) card.paralyzeRounds = snap.paralyzeRounds;
  if (snap.isSetAside !== undefined) card.isSetAside = snap.isSetAside;
  if (snap.setAsideRounds !== undefined) card.setAsideRounds = snap.setAsideRounds;
  if (snap.isCaptured !== undefined) card.isCaptured = Boolean(snap.isCaptured);
  if (snap.attachedTo !== undefined) card.attachedTo = snap.attachedTo;
  if (snap.inGameType !== undefined) card.inGameType = snap.inGameType;
  if (snap.inGameAlignment !== undefined) card.inGameAlignment = snap.inGameAlignment;
  if (snap.isBanded !== undefined) card.isBanded = Boolean(snap.isBanded);
  if (snap.bandedTo !== undefined) card.bandedTo = snap.bandedTo || "";
  if (snap.isImmune !== undefined) card.isImmune = Boolean(snap.isImmune);
  if (snap.isProtected !== undefined) card.isProtected = Boolean(snap.isProtected);
  if (snap.protectionReason !== undefined) card.protectionReason = snap.protectionReason || "";
  if (snap.protection !== undefined) {
    card._protection = snap.protection ? { ...snap.protection } : null;
  }
  if (snap.zoneProtection !== undefined) {
    card._zoneProtection = snap.zoneProtection ? { ...snap.zoneProtection } : null;
  }
  if (snap.counters && typeof snap.counters === "object") {
    if (typeof card.counters?.clear === "function") {
      card.counters.clear();
      for (const [k, v] of Object.entries(snap.counters)) {
        card.counters.set(k, v);
      }
    } else if (card.counters) {
      card.counters = { ...snap.counters };
    }
  }
}

/**
 * ✨ NEW HELPER: Moves a single card by its ID from one zone to another.
 * This function handles all moves where a specific card is identified by its ID.
 * @param {PlayerState} actingPlayer - The player initiating the move.
 * @param {RoomState} state - global room state
 * @param {Map<string, Card>} cardLookup - The central lookup map.
 * @param {string} from - Source zone (from ZONES)
 * @param {string} to - Target zone (from ZONES)
 * @param {string} cardId - ID of the card to move
 * @param {object} coords - Coordinates for the drop
 */
function _moveCardById(
  actingPlayer,
  state,
  cardLookup,
  from,
  to,
  cardId,
  coords = null,
  inGameType = "",
  inGameAlignment = "",
  options = {},
) {
  logger.debug(
    `[MOVE_BY_ID] Attempting to move card '${cardId}' from '${from}' to '${to}' by player '${actingPlayer.sessionId}'.`,
    `[MOVE_BY_ID] Attempting to move card '${cardId}' from '${from}' to '${to}' by player '${actingPlayer.name}'.`,
  );


  const findResult = _findCardAndOwner(cardLookup, state, cardId, from);
  if (!findResult) {
    logger.warn(
      `[MOVE_BY_ID_FAIL] Card '${cardId}' not found in zone '${from}' or controller info missing.`,
    );
    return { movedCards: [], divertedCards: [], logEntry: "" };
  }
  const { fromArr: actualFromArr, controllerId, cardIndex, card, actualZone: detectedZone } = findResult;

  const effectiveFromZone = detectedZone || from || card.zone || "unknown";

  // Check if Lost Soul is being removed from deck -> Divert to Land of Bondage
  // REG 500: Divert unless destination is a location in play via an ability effect.
  const IN_PLAY_DESTINATIONS = [
    ZONES.TERRITORY,
    ZONES.BATTLEFIELD,
    ZONES.LAND_OF_BONDAGE,
    ZONES.ARTIFACT,
  ];
  const isLostSoul = card.Type === CARD_TYPES.LOST_SOUL || (card.Type && card.Type.includes("Lost Soul"));
  const isLeavingDeck = effectiveFromZone === ZONES.DECK && to !== ZONES.DECK;
  const skipDiversionForInPlay = Boolean(options?.isAbilityAction && IN_PLAY_DESTINATIONS.includes(to));
  const isDiverted = isLeavingDeck && isLostSoul && !options?.isUndo && !skipDiversionForInPlay;
  const isLostSoulTerritoryRedirect = Boolean(
    isLostSoul && !options?.isUndo && options?.isAbilityAction && to === ZONES.TERRITORY
  );
  const initialTo = (isDiverted || isLostSoulTerritoryRedirect) ? ZONES.LAND_OF_BONDAGE : to;

  // Determine target player:
  // If diverted to Land of Bondage, default to the card's true owner!
  // If an explicit targetPlayerId is requested (e.g. user manually drags onto a specific player's board/pile),
  // use that requested target so _validateMove can enforce pile protection.
  // Otherwise, for personal pile zones (Deck, Discard, Reserve, Banish), default to the card's true owner!
  const targetPlayerIdFromCoords = coords?.targetPlayerId;
  const trueOwnerId = card.originalOwnerId || card.ownerId;
  let targetPlayer;

  if (isDiverted) {
    targetPlayer = (trueOwnerId && state.players.get(trueOwnerId)) || state.players.get(controllerId) || actingPlayer;
  } else if (targetPlayerIdFromCoords) {
    targetPlayer = state.players.get(targetPlayerIdFromCoords);
  } else if (PILE_ZONES.includes(initialTo) && trueOwnerId && state.players.has(trueOwnerId)) {
    targetPlayer = state.players.get(trueOwnerId);
  } else {
    targetPlayer = actingPlayer;
  }

  // Redirect manual hand-to-own-territory drops for Artifacts, Covenants, and Curses to ZONES.ARTIFACT.
  const effectiveCardForRedirect = inGameType
    ? {
      ...card,
      inGameType,
      inGameAlignment: inGameAlignment || card.inGameAlignment,
    }
    : card;
  const effectiveTo = MovementRules.resolveArtifactDropZone(
    effectiveCardForRedirect,
    effectiveFromZone,
    initialTo,
    {
      ...options,
      actingPlayerId: options?.actingPlayerId || actingPlayer?.sessionId || "",
      targetPlayerId: targetPlayer?.sessionId || "",
    },
  );

  // ✨ FIX: Prevent moving the card if it's already in the target zone to avoid 
  // index corruption and double-move side effects.
  // EXCEPT when reordering within the same zone (e.g. Look/Reveal top/bottom placement).
  const isReordering = effectiveFromZone === effectiveTo && (coords?.position === "top" || coords?.position === "bottom");
  if (effectiveFromZone === effectiveTo && card.controllerId === targetPlayer?.sessionId && !isReordering) {
    logger.debug(`[MOVE_SKIP] Card '${card.id}' is already in target zone '${effectiveTo}'. Skipping.`);
    // ✨ FIX: Even if skip, ensure visibility is correct for the zone.
    if (effectiveTo === ZONES.HAND || effectiveTo === ZONES.TERRITORY || effectiveTo === ZONES.LAND_OF_BONDAGE) {
      card.isFaceUp = true;
    }
    return { movedCards: [card], divertedCards: [], logEntry: "" };
  }

  logger.debug(
    `[MOVE_BY_ID] Card Controller determined via cardId: ${controllerId}`,
    `[MOVE_STATE] Card: ${card.Name}, FaceUp: ${card.isFaceUp}, Zone: ${effectiveFromZone}`
  );

  if (!targetPlayer) {
    logger.error(
      `[MOVE_BY_ID_FATAL] Critical error: targetPlayer could not be determined. ID from Coords: '${targetPlayerIdFromCoords}', Fallback player: '${actingPlayer?.sessionId}'`,
    );
    return { movedCards: [], divertedCards: [], logEntry: "" };
  }

  logger.debug(`[MOVE_BY_ID] moveCard determined targetPlayer: ${targetPlayer.sessionId}`);
  const validation = _validateMove(
    card,
    state,
    controllerId,
    targetPlayer.sessionId,
    from,
    effectiveTo,
    { ...options, inGameType, inGameAlignment },
  );
  if (!validation.valid) {
    card.lastMoved = Date.now(); // Update timestamp to trigger client snap-back
    logger.warn(
      `[MOVE_BY_ID_FAIL] Move validation failed for card '${cardId}' from ${from} to ${effectiveTo}. Reason: ${validation.error}`,
    );
    return { movedCards: [], divertedCards: [], logEntry: "", error: validation.error };
  }

  const pileController = state.players.get(controllerId);
  if (!pileController) {
    logger.error(
      `[MOVE_BY_ID_FATAL] Pile controller with ID '${controllerId}' not found in state. Aborting move.`,
    );
    return { movedCards: [], divertedCards: [], logEntry: "" };
  }

  // ✨ ATOMIC SYNC FIX: Update properties BEFORE splicing/pushing
  // This ensures the object carries the correct metadata when collection observers fire.
  card.zone = effectiveTo;
  card.lastMoved = Date.now();
  card.controllerId = targetPlayer.sessionId;
  if (effectiveTo === ZONES.HAND || effectiveTo === ZONES.TERRITORY || effectiveTo === ZONES.LAND_OF_BONDAGE || effectiveTo === ZONES.SET_ASIDE) {
    card.isFaceUp = true;
  } else if (
    effectiveTo === ZONES.ARTIFACT &&
    effectiveFromZone !== ZONES.ARTIFACT &&
    !options?.isUndo &&
    !options?.isAbilityAction
  ) {
    // Preserve player's chosen orientation (face-up activates immediately; face-down stays inactive).
    card.isFaceDown = Boolean(card.isFaceDown);
    card.isFaceUp = !card.isFaceDown;
  }
  if (effectiveFromZone === ZONES.BATTLEFIELD && effectiveTo !== ZONES.BATTLEFIELD) {
    card.isBanded = false;
    card.bandedTo = "";
    const { BattleActivationOrderService } = require("./BattleActivationOrderService");
    BattleActivationOrderService.clearCardBattleEntryActivations(state._roomRef || state, card.id, {
      isUndo: Boolean(options?.isUndo),
    });
  }
  card.counters.clear();

  // Apply or clear inGame properties and resync manual-ability indicator when side changes
  const prevInGameType = card.inGameType || "";
  const prevInGameAlignment = card.inGameAlignment || "";
  const isLeavingField = [ZONES.DECK, ZONES.DISCARD, ZONES.HAND, ZONES.BANISH, ZONES.RESERVE].includes(effectiveTo);
  if (isLeavingField) {
    card.inGameType = "";
    card.inGameAlignment = "";
  } else {
    if (inGameType) card.inGameType = inGameType;
    if (inGameAlignment) card.inGameAlignment = inGameAlignment;
  }
  if (
    (card.inGameType || "") !== prevInGameType ||
    (card.inGameAlignment || "") !== prevInGameAlignment
  ) {
    try {
      const { ManualAbilityService } = require("./ManualAbilityService");
      ManualAbilityService.syncCardManualAbilityFlag(card, state._roomRef || state);
    } catch (_e) {
      // Ignore during minimal unit tests without AST lookup
    }
  }

  logger.debug(`[MOVE_ATOMIC] Updated properties for ${card.id}: zone=${card.zone}, isFaceUp=${card.isFaceUp}`);

  logger.debug(
    `[MOVE_BY_ID] SPLICING: Card '${cardId}' at index ${cardIndex} from '${effectiveFromZone}'. Array length BEFORE: ${actualFromArr.length}`,
  );
  const splicedCard = _removeFromZoneAtIndex(actualFromArr, cardIndex);

  // Colyseus race condition mitigation: clone card before moving into another array
  // (onAdd fires before property sync).
  const movedCard = splicedCard.clone();
  movedCard._lostSoulActivated = Boolean(splicedCard._lostSoulActivated);

  const inPlayStaticZones = [ZONES.TERRITORY, ZONES.BATTLEFIELD, ZONES.ARTIFACT];
  const wasInPlayStatic =
    inPlayStaticZones.includes(effectiveFromZone) &&
    !splicedCard.isSetAside &&
    !(effectiveFromZone === ZONES.ARTIFACT && splicedCard.isFaceDown);
  const staysInPlayStatic =
    inPlayStaticZones.includes(effectiveTo) &&
    effectiveTo !== ZONES.SET_ASIDE &&
    !(effectiveTo === ZONES.ARTIFACT && movedCard.isFaceDown);

  if (!options?.isUndo && wasInPlayStatic && !staysInPlayStatic) {
    const { StaticAbilityService } = require("./StaticAbilityService");
    StaticAbilityService.deactivateForCard(state._roomRef || { state, cardLookup }, splicedCard);
  }

  if (wasInPlayStatic && staysInPlayStatic) {
    movedCard._protection = splicedCard._protection ? { ...splicedCard._protection } : null;
    movedCard._zoneProtection = splicedCard._zoneProtection ? { ...splicedCard._zoneProtection } : null;
  } else if (!options?.snapshot) {
    movedCard.isImmune = false;
    movedCard.isProtected = false;
    movedCard.protectionReason = "";
    movedCard._protection = null;
    movedCard._zoneProtection = null;
  }

  movedCard.isSetAside = effectiveTo === ZONES.SET_ASIDE;
  if (effectiveTo !== ZONES.SET_ASIDE) {
    movedCard.setAsideRounds = 0;
  }
  if (effectiveFromZone === ZONES.LAND_OF_BONDAGE && effectiveTo !== ZONES.LAND_OF_BONDAGE) {
    movedCard.isCaptured = false;
  }
  if (effectiveTo === ZONES.DECK || effectiveTo === ZONES.HAND) {
    movedCard._lostSoulActivated = false;
    if (movedCard.availableActions?.length > 0) {
      for (let i = movedCard.availableActions.length - 1; i >= 0; i--) {
        if (movedCard.availableActions[i]?.type === ActionType.ACTIVATE_ABILITY) {
          movedCard.availableActions.splice(i, 1);
        }
      }
    }
  }
  cardLookup.set(cardId, movedCard); // Update lookup map to new instance

  logger.debug(
    `[MOVE_BY_ID] SPLICED & CLONED: Array '${effectiveFromZone}' length AFTER: ${actualFromArr.length}`,
  );

  // Tokens dissolve completely when moved to hand, deck, discard, banish, or reserve (REG p. 126).
  const TOKEN_DISSOLVE_ZONES = new Set([
    ZONES.HAND,
    ZONES.DECK,
    ZONES.DISCARD,
    ZONES.BANISH,
    ZONES.RESERVE,
  ]);
  if (movedCard.isToken && TOKEN_DISSOLVE_ZONES.has(effectiveTo)) {
    const templateId = movedCard.templateId || movedCard.ImageFile;
    cardLookup.delete(cardId);
    if (state._clientViews) {
      const oldView = state._clientViews.get(controllerId);
      if (oldView) {
        oldView.remove(splicedCard);
      }
    }
    if (!options?.isUndo && (state?._negateSuppressions?.entries?.length > 0 || state?._abilityExecutionLedger?.entries?.length > 0)) {
      const { NegateSuppressionService } = require("./NegateSuppressionService");
      NegateSuppressionService.reevaluateSuppressions(state, { cardLookup });
    }
    if (!options?.isUndo && state?._restrictions?.entries?.length > 0) {
      const { RestrictService } = require("./RestrictService");
      RestrictService.reevaluateRestrictions(state, { cardLookup });
    }
    return { movedCards: [movedCard], divertedCards: [], logEntry: `${actingPlayer.name} dissolves token {{${templateId}|${movedCard.Name}}}.` };
  }

  // Clear `isNegated` whenever a card leaves in-play zones
  if (
    movedCard.isNegated &&
    effectiveTo !== ZONES.BATTLEFIELD &&
    effectiveTo !== ZONES.TERRITORY &&
    effectiveTo !== ZONES.ARTIFACT &&
    effectiveTo !== ZONES.LAND_OF_BONDAGE
  ) {
    movedCard.isNegated = false;
  }

  if (coords) {
    if (typeof coords.x === "number") movedCard.x = coords.x;
    if (typeof coords.y === "number") movedCard.y = coords.y;
  }

  const toArr = getZoneCollection(targetPlayer, state, effectiveTo);
  const position = coords?.position;

  if (effectiveTo === ZONES.DECK && position === "bottom") {
    logger.debug(`[MOVE_BY_ID] PUSHING to bottom of ${effectiveTo}.`);
    toArr.push(movedCard);
  } else if (effectiveTo === ZONES.DECK) {
    logger.debug(`[MOVE_BY_ID] UNSHIFTING to top of ${effectiveTo}.`);
    _unshiftToZone(toArr, movedCard);
  } else {
    logger.debug(`[MOVE_BY_ID] PUSHING to ${effectiveTo}. New length: ${toArr.length + 1}`);
    toArr.push(movedCard);
  }

  // Add available action for Lost Soul moved to Land of Bondage (skip explicit vanilla Meek cards)
  if (isDiverted && !SideAttributeEvaluator.hasNoExecutableSpecialAbility(movedCard)) {
    const action = new CardAction();
    action.id = `soul_${Date.now()}_${movedCard.id}`;
    action.type = ActionType.ACTIVATE_ABILITY;
    action.description = ACTION_DESCRIPTIONS.ACTIVATE_ABILITY;
    action.isMandatory = false;
    addAvailableAction(state, movedCard, action);
  }

  // Restore snapshot properties if undoing
  if (options?.snapshot) {
    _applySnapshotToCard(movedCard, options.snapshot);
  }

  let logEntry = "";
  const templateId = movedCard.templateId || movedCard.ImageFile;

  const shouldRevealDeckRemoval = Boolean(
    options?.isAbilityAction &&
    !options?.isUndo &&
    effectiveFromZone === ZONES.DECK &&
    to !== ZONES.DECK &&
    !IN_PLAY_DESTINATIONS.includes(to)
  );
  const shouldRevealHiddenMove = Boolean(options?.revealCardInLog && !options?.isUndo);

  // Special logging for Lost Souls being moved to Land of Bondage
  if (isDiverted || (!movedCard.isFaceDown && movedCard && isLostSoul && effectiveTo === ZONES.LAND_OF_BONDAGE)) {
    const isToOpponent = targetPlayer.sessionId !== actingPlayer.sessionId;
    if (shouldRevealDeckRemoval && isDiverted) {
      const isFromOpponent = controllerId !== actingPlayer.sessionId;
      logEntry = `${actingPlayer.name} reveals {{${templateId}|${movedCard.Name}}} from ${getZoneDisplayName(ZONES.DECK, isFromOpponent)} and puts it in ${getZoneDisplayName(effectiveTo, isToOpponent)}. (Lost Soul rule)`;
    } else {
      logEntry = `${actingPlayer.name} moves {{${templateId}|${movedCard.Name}}} to ${getZoneDisplayName(effectiveTo, isToOpponent)}. (Lost Soul rule)`;
    }
  } else {
    const isFromOpponent = controllerId !== actingPlayer.sessionId;
    const isToOpponent = targetPlayer.sessionId !== actingPlayer.sessionId;

    let toDisplay = getZoneDisplayName(effectiveTo, isToOpponent);
    if (effectiveTo === ZONES.DECK) {
      toDisplay = position === "bottom" ? `the bottom of ${toDisplay}` : `the top of ${toDisplay}`;
    }

    if (shouldRevealHiddenMove || shouldRevealDeckRemoval) {
      logEntry = `${actingPlayer.name} reveals and moves {{${templateId}|${movedCard.Name}}} from ${getZoneDisplayName(effectiveFromZone, isFromOpponent)} to ${toDisplay}.`;
    } else if (effectiveFromZone === ZONES.HAND && effectiveTo === ZONES.DECK) {
      logEntry = `${actingPlayer.name} moves a card from ${getZoneDisplayName(effectiveFromZone, isFromOpponent)} to ${toDisplay}.`;
    } else if (movedCard.isFaceDown) {
      logEntry = `${actingPlayer.name} moves a face-down card from ${getZoneDisplayName(effectiveFromZone, isFromOpponent)} to ${toDisplay}.`;
    } else {
      logEntry = `${actingPlayer.name} moves {{${templateId}|${movedCard.Name}}} from ${getZoneDisplayName(effectiveFromZone, isFromOpponent)} to ${toDisplay}.`;
    }
  }

  // Format inspect string for debug logging
  const cardLog = util.inspect(
    {
      name: movedCard.Name,
      from,
      to: effectiveTo,
      id: cardId,
      owner: movedCard.originalOwnerId,
      controller: movedCard.controllerId,
    },
    { colors: true, depth: null },
  );

  logger.debug(`[MOVE_BY_ID] SUCCESS: ${cardLog}`);

  // Update StateView AFTER the card has been added to the state array
  if (state._clientViews) {
    const oldView = state._clientViews.get(controllerId);
    if (oldView) {
      try {
        oldView.remove(splicedCard);
      } catch (e) {
        logger.debug(`[MOVE_BY_ID] oldView.remove skipped: ${e.message}`);
      }
    }

    const newView = state._clientViews.get(movedCard.controllerId);
    if (newView) {
      try {
        newView.add(movedCard);
        logger.debug(`[MOVE_BY_ID] Added cloned card ${movedCard.Name} to StateView of ${movedCard.controllerId}`);
      } catch (e) {
        logger.debug(`[MOVE_BY_ID] newView.add skipped: ${e.message}`);
      }
    } else {
      logger.warn(`[MOVE_BY_ID] StateView for controller ${movedCard.controllerId} NOT FOUND!`);
    }
  }

  if (!options?.isUndo && (state?._negateSuppressions?.entries?.length > 0 || state?._abilityExecutionLedger?.entries?.length > 0)) {
    const { NegateSuppressionService } = require("./NegateSuppressionService");
    NegateSuppressionService.reevaluateSuppressions(state, { cardLookup });
    if (
      state?._negateSuppressions?.entries?.length > 0 &&
      (effectiveTo === ZONES.TERRITORY || effectiveTo === ZONES.BATTLEFIELD)
    ) {
      NegateSuppressionService.applySuppressionsToCard(state, movedCard, { cardLookup });
    }
  }
  if (!options?.isUndo && state?._restrictions?.entries?.length > 0) {
    const { RestrictService } = require("./RestrictService");
    RestrictService.reevaluateRestrictions(state, { cardLookup });
  }
  if (!options?.isUndo && state?._preventions?.entries?.length > 0) {
    const { PreventService } = require("./PreventService");
    PreventService.reevaluatePreventions(state, { cardLookup });
  }
  if (!options?.isUndo) {
    const { ProtectionStatusService } = require("./ProtectionStatusService");
    ProtectionStatusService.sync(state);
  }

  return {
    movedCards: isDiverted ? [] : [movedCard],
    divertedCards: isDiverted ? [movedCard] : [],
    logEntry: logEntry,
  };
}

/**
 * Draws cards from the deck, applying the Lost Soul rule.
 * Specifically handles drawing from the DECK.
 *
 * @param {PlayerState} player - The player drawing cards.
 * @param {RoomState} state - The global game state.
 * @param {Map<string, Card>} cardLookup - The central lookup map.
 * @param {string} to - The target zone for drawn cards (e.g. HAND).
 * @param {number} count - The number of valid cards to draw.
 * @param {object} [coords=null] - Optional drop coordinates.
 * @returns {{movedCards: Card[], divertedCards: Card[], logEntry: string, error?: string}}
 */
function _drawCardsFromDeck(
  player,
  state,
  cardLookup,
  to,
  count,
  coords = null,
) {
  // Check hand limit before drawing from deck
  let effectiveCount = count;
  if (to === ZONES.HAND) {
    if (!player[ZONES.DECK] || player[ZONES.DECK].length === 0) {
      logger.warn(
        `[DRAW_FROM_DECK] Deck of player '${player.sessionId}' is empty.`,
      );
      return {
        movedCards: [],
        drawOrder: [],
        logEntry: `${player.name} cannot draw: Deck is empty.`,
        error: "Deck is empty!",
      };
    }
    const currentHandSize = player[ZONES.HAND]?.length || 0;
    const capacity = Math.max(0, MAX_HAND_SIZE - currentHandSize);
    effectiveCount = Math.min(count, capacity);
    if (effectiveCount <= 0) {
      logger.warn(
        `[DRAW_FROM_DECK] Hand limit (${MAX_HAND_SIZE}/${MAX_HAND_SIZE}) reached for player '${player.name}'. Draw cancelled.`,
      );
      return {
        movedCards: [],
        drawOrder: [],
        logEntry: `${player.name} cannot draw: Hand limit reached (${MAX_HAND_SIZE}/${MAX_HAND_SIZE}).`,
        error: `Hand limit reached (${MAX_HAND_SIZE}/${MAX_HAND_SIZE})!`,
      };
    }
  }

  logger.debug(
    `[DRAW_FROM_DECK] Player '${player.sessionId}' drawing ${effectiveCount} cards to '${to}'.`,
  );
  const { validCards, divertedCards, drawOrder } = _drawCardsWithLostSoulRule(
    player,
    state,
    effectiveCount,
    cardLookup,
    to === ZONES.HAND,
  );

  if (validCards.length > 0) {
    const toArr = getZoneCollection(player, state, to);
    for (const card of validCards) {
      card.zone = to;
      card.lastMoved = Date.now();
      card.counters.clear(); // Clear counters on zone change
      if (to === ZONES.HAND || to === ZONES.TERRITORY) {
        card.isFaceUp = true;
      }
      // Controller remains the same as the player drawing
    }
    toArr.push(...validCards);

    // StateView update for all drawn cards
    if (state._clientViews) {
      for (const card of validCards) {
        const newView = state._clientViews.get(card.controllerId);
        if (newView) {
          newView.add(card);
          logger.debug(`[DRAW_FROM_DECK] Added cloned card ${card.Name} to StateView of ${card.controllerId}`);
        } else {
          logger.warn(`[DRAW_FROM_DECK] StateView for controller ${card.controllerId} NOT FOUND!`);
        }
      }
    }

    logger.debug(
      `[DRAW_FROM_DECK] Moved ${validCards.length} valid card(s) to ${to}.`,
      `[DRAW_FROM_DECK] ${player.name} moved ${validCards.length} card(s) to ${to}.`,
    );
  }

  let logEntry = `${player.name} draws ${validCards.length} card(s) from ${getZoneDisplayName(ZONES.DECK)}.`;
  if (to === ZONES.HAND && validCards.length < count) {
    logEntry += ` (Hand limit reached: ${player[ZONES.HAND]?.length}/${MAX_HAND_SIZE})`;
  }
  return {
    movedCards: validCards,
    divertedCards: divertedCards || [],
    drawOrder: (drawOrder || []).map((entry) => ({
      card: entry.card,
      toZone: entry.isDiverted ? ZONES.LAND_OF_BONDAGE : to,
      isDiverted: entry.isDiverted,
      isReplacement: Boolean(entry.isReplacement),
    })),
    logEntry: logEntry,
  };
}

/**
 * Restores a card to an exact zone and collection index using an optional pre-mutation snapshot.
 * Supports both cross-zone moves and same-zone reordering (e.g. topdeck/underdeck rollback)
 * without triggering MoveValidator blocks or Colyseus ArraySchema index corruption.
 *
 * @param {PlayerState} player - Acting or target player fallback.
 * @param {RoomState} state - Global room state.
 * @param {Map<string, Card>} cardLookup - Central lookup map.
 * @param {string} cardId - ID of the card to restore.
 * @param {string} fromZone - Expected current zone.
 * @param {string} targetZone - Zone to restore the card into.
 * @param {number} [targetIndex=-1] - Target index within targetZone (-1 uses zone default).
 * @param {object|null} [snapshot=null] - Captured pre-mutation snapshot.
 * @param {object} [options={}] - Restoration flags.
 * @param {boolean} [options.clearLostSoulActions=false] - Strip temporary draw-phase Lost Soul actions.
 * @returns {{ movedCards: Card[], restored: boolean }}
 */
function restoreCardAtIndex(
  player,
  state,
  cardLookup,
  cardId,
  fromZone,
  targetZone,
  targetIndex = -1,
  snapshot = null,
  options = {},
) {
  const findResult = _findCardAndOwner(cardLookup, state, cardId, fromZone);
  if (!findResult) {
    logger.warn(`[RESTORE_CARD] Card '${cardId}' not found from '${fromZone}'.`);
    return { movedCards: [], restored: false };
  }

  const { fromArr: actualFromArr, controllerId, cardIndex, card } = findResult;
  const trueOwnerId = card.originalOwnerId || card.ownerId || snapshot?.originalOwnerId;
  const targetPlayerId =
    snapshot?.controllerId ||
    (PILE_ZONES.includes(targetZone) ? trueOwnerId : null) ||
    player?.sessionId ||
    controllerId;
  const targetPlayer =
    (targetPlayerId && state.players.get(targetPlayerId)) ||
    player ||
    state.players.get(controllerId);

  const toArr = getZoneCollection(targetPlayer, state, targetZone);
  const restoredControllerId =
    snapshot?.controllerId ||
    (targetZone === ZONES.BATTLEFIELD
      ? (player?.sessionId || controllerId)
      : (targetPlayer?.sessionId || controllerId));

  const splicedCard = _removeFromZoneAtIndex(actualFromArr, cardIndex);

  const restoredCard = typeof splicedCard.clone === "function" ? splicedCard.clone() : splicedCard;
  restoredCard._lostSoulActivated = Boolean(splicedCard._lostSoulActivated);
  cardLookup.set(cardId, restoredCard);

  restoredCard.zone = targetZone;
  restoredCard.lastMoved = Date.now();
  restoredCard.controllerId = restoredControllerId;

  if (targetZone === ZONES.HAND || targetZone === ZONES.TERRITORY || targetZone === ZONES.LAND_OF_BONDAGE || targetZone === ZONES.SET_ASIDE) {
    restoredCard.isFaceUp = true;
  } else if (targetZone === ZONES.DECK && !snapshot) {
    restoredCard.isFaceUp = false;
    restoredCard.isFaceDown = false;
  }

  if (targetZone !== ZONES.BATTLEFIELD) {
    restoredCard.isBanded = false;
    restoredCard.bandedTo = "";
  }
  if (targetZone !== ZONES.SET_ASIDE) {
    restoredCard.isSetAside = false;
    restoredCard.setAsideRounds = 0;
  }
  if (targetZone !== ZONES.LAND_OF_BONDAGE) {
    restoredCard.isCaptured = false;
  }

  if (typeof restoredCard.counters?.clear === "function") {
    restoredCard.counters.clear();
  }

  const isLeavingField = [
    ZONES.DECK,
    ZONES.DISCARD,
    ZONES.HAND,
    ZONES.BANISH,
    ZONES.RESERVE,
  ].includes(targetZone);
  if (isLeavingField && !snapshot) {
    restoredCard.inGameType = "";
    restoredCard.inGameAlignment = "";
  }

  if (snapshot) {
    _applySnapshotToCard(restoredCard, snapshot);
  }

  if (options.clearLostSoulActions && restoredCard.availableActions?.length > 0) {
    restoredCard.availableActions.splice(0, restoredCard.availableActions.length);
  }
  if (targetZone === ZONES.DECK || targetZone === ZONES.HAND || options.clearLostSoulActions) {
    restoredCard._lostSoulActivated = false;
  }

  let insertIdx;
  if (typeof targetIndex === "number" && targetIndex >= 0) {
    insertIdx = Math.min(targetIndex, toArr.length);
  } else {
    insertIdx = targetZone === ZONES.DECK ? 0 : toArr.length;
  }

  if (insertIdx === toArr.length) {
    toArr.push(restoredCard);
  } else if (toArr instanceof ArraySchema) {
    const ordered = Array.from(toArr);
    ordered.splice(insertIdx, 0, restoredCard);
    _replaceArraySchemaOrder(toArr, ordered);
  } else {
    toArr.splice(insertIdx, 0, restoredCard);
  }

  if (state._clientViews) {
    const oldView = state._clientViews.get(controllerId);
    if (oldView) {
      try {
        oldView.remove(splicedCard);
      } catch (_e) {
        // Ignore if card was not in view
      }
    }
    const newView = state._clientViews.get(restoredCard.controllerId);
    if (newView) {
      try {
        newView.add(restoredCard);
      } catch (_e) {
        // Ignore if already tracked
      }
    }
  }

  return { movedCards: [restoredCard], restored: true };
}

/**
 * Moves one or more cards from one zone to another after validating the move.
 * Acts as a dispatcher calling specific helpers.
 *
 * @param {PlayerState} player - Acting player state.
 * @param {RoomState} state - Global room state.
 * @param {Map<string, Card>} cardLookup - Central lookup map.
 * @param {string} from - Source zone (from ZONES).
 * @param {string} to - Destination zone (from ZONES).
 * @param {string|number} cardIdOrIndex - Card ID or deck index.
 * @param {number} [count=1] - Number of cards to move.
 * @param {object} [coords={}] - Coordinates for drop positioning.
 * @param {string} [inGameType=""] - Runtime type override.
 * @param {string} [inGameAlignment=""] - Runtime alignment override.
 * @param {object} [options={}] - Move options (e.g. isUndo, snapshot).
 * @returns {{movedCards: Card[], logEntry: string, divertedCards?: Card[], error?: string}}
 */
function moveCard(
  player,
  state,
  cardLookup,
  from,
  to,
  cardIdOrIndex,
  count = 1,
  coords = {}, // Default to empty object to allow coords?.position checks
  inGameType = "",
  inGameAlignment = "",
  options = {},
) {
  logger.debug(
    `[moveCard_DISPATCHER] Entered moveCard for player ${player?.sessionId}, from ${from} to ${to}, cardIdOrIndex ${cardIdOrIndex}, count ${count}, coords `,
    coords,
  );
  if (!player) {
    logger.error(
      "[moveCard_DISPATCHER_ERROR] moveCard called without valid player object.",
    );
    return { movedCards: [], logEntry: "" };
  }

  // Distinguish between drawing from deck (by index/count) and moving a specific card (by ID)
  if (from === ZONES.DECK && typeof cardIdOrIndex === "number") {
    return _drawCardsFromDeck(player, state, cardLookup, to, count, coords);
  }
  // Moving a specific card by its ID
  else if (typeof cardIdOrIndex === "string") {
    return _moveCardById(player, state, cardLookup, from, to, cardIdOrIndex, coords, inGameType, inGameAlignment, options);
  } else {
    logger.error(
      `[moveCard_DISPATCHER_ERROR] Invalid moveCard call. 'from' zone is not DECK and 'cardIdOrIndex' is not a string ID. from=${from}, cardIdOrIndex=${cardIdOrIndex}`,
    );
    return { movedCards: [], logEntry: "" };
  }
}

/**
 * Finds a card by its ID across all player zones.
 *
 * @param {RoomState} state - Global room state.
 * @param {string} cardId - Card ID to locate.
 * @returns {Card | null} Found card or null.
 */
function findCardById(state, cardId) {
  // Search across all zones of all players
  for (const player of state.players.values()) {
    for (const zoneName of ALL_ZONES) {
      if (!player[zoneName]) continue; // Skip zones that player doesn't have
      const zone = player[zoneName];
      const card = zone?.find((c) => c.id === cardId);
      if (card) return card;
    }
  }
  return null;
}

/**
 * In-place Fisher-Yates shuffle for a plain JS array.
 *
 * @param {Array} plainArr - Plain array to shuffle.
 */
function _shufflePlainArray(plainArr) {
  for (let i = plainArr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [plainArr[i], plainArr[j]] = [plainArr[j], plainArr[i]];
  }
}

/**
 * Fisher-Yates shuffle supporting both plain arrays and Colyseus ArraySchema
 * collections without corrupting refCounts or same-tick patch indices.
 *
 * @param {Array | ArraySchema} arr - The array or zone collection to shuffle.
 */
function shuffle(arr) {
  if (!arr || arr.length <= 1) return;

  if (arr instanceof ArraySchema) {
    const shuffled = Array.from(arr);
    _shufflePlainArray(shuffled);
    _replaceArraySchemaOrder(arr, shuffled);
    return;
  }

  _shufflePlainArray(arr);
}

/**
 * Adds an available action to a card and securely registers it in the
 * controller's StateView to prevent leaking.
 *
 * @param {RoomState} state - Global room state.
 * @param {Card} card - Card receiving the action.
 * @param {CardAction} action - New action instance.
 */
function addAvailableAction(state, card, action) {
  if (!card || !action) return;
  card.availableActions.push(action);

  if (state && state._clientViews) {
    const clientView = state._clientViews.get(card.controllerId);
    if (clientView) {
      // In Colyseus 0.15, when @view() is used on an ArraySchema,
      // the ArraySchema itself must be added to StateView for the encoder to inspect it.
      clientView.add(card.availableActions);
      clientView.add(action);
    }
  }
}

module.exports = {
  moveCard,
  restoreCardAtIndex,
  replaceArraySchemaOrder: _replaceArraySchemaOrder,
  getZoneCollection,
  shuffle,
  findCardById,
  getZoneDisplayName,
  addAvailableAction,
  _validateMove,
};

// server/src/ast/AttachedCardService.js
const { moveCard, getZoneCollection } = require("../services/cardService");
const { MoveCardSnapshotHelper } = require("../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../shared/zones");
const { MAX_HAND_SIZE } = require("../../../shared/card-constants");
const { AST_ACTIONS } = require("../../../shared/astConstants");
const { matchesTargetType } = require("../../../shared/cardHierarchy");
const { BattleCharacterClassifier } = require("../services/BattleCharacterClassifier");
const { SpecialTargetingRules } = require("./SpecialTargetingRules");

const OFF_SURFACE_ZONES = new Set([
  ZONES.HAND,
  ZONES.DECK,
  ZONES.DISCARD,
  ZONES.BANISH,
  ZONES.RESERVE,
]);

/**
 * Central service enforcing REG v11.1.0 lines 515-530 for cards in or on
 * (placed, equipped, held, or Sites) a card moving between locations.
 */
class AttachedCardService {
  /**
   * Collects all cards currently attached (`attachedTo === hostCardId`) across all board zones.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {string} hostCardId Host card ID.
   * @returns {Array<object>} Attached card instances (deduplicated).
   */
  static collectAttachedCards(room, hostCardId) {
    if (!room?.state || !hostCardId) return [];
    const attached = [];
    const seen = new Set();

    const scan = (list) => {
      if (!list) return;
      for (const c of list) {
        if (c && c.attachedTo === hostCardId && !seen.has(c.id)) {
          seen.add(c.id);
          attached.push(c);
        }
      }
    };

    scan(room.state.battlefield);
    if (room.state.players) {
      for (const p of room.state.players.values()) {
        scan(p[ZONES.TERRITORY]);
        scan(p[ZONES.LAND_OF_BONDAGE]);
        scan(p[ZONES.SET_ASIDE]);
        scan(p[ZONES.ARTIFACT]);
      }
    }
    if (room.cardLookup) {
      for (const c of room.cardLookup.values()) {
        if (c && c.attachedTo === hostCardId && !seen.has(c.id)) {
          seen.add(c.id);
          attached.push(c);
        }
      }
    }

    return attached;
  }

  /**
   * Resolves hand-limit overflow destination per REG v11.1.0 lines 527-530:
   * Artifacts -> Artifact Pile, Characters -> Territory, all other cards -> Discard Pile.
   *
   * @param {object} card Card moving toward hand.
   * @param {object} owner Destination owner PlayerState.
   * @returns {string} Effective destination zone constant.
   */
  static resolveHandOverflowZone(card, owner) {
    const currentHandLen = owner?.[ZONES.HAND]?.length || 0;
    if (currentHandLen < MAX_HAND_SIZE) {
      return ZONES.HAND;
    }
    const activeType = SpecialTargetingRules.resolveActiveType(card);
    const isArtifact = matchesTargetType(card, "artifact", activeType);
    if (isArtifact) {
      return ZONES.ARTIFACT;
    }
    const isChar =
      BattleCharacterClassifier.isHero(card) ||
      BattleCharacterClassifier.isEvilCharacter(card) ||
      matchesTargetType(card, "character", activeType);
    return isChar ? ZONES.TERRITORY : ZONES.DISCARD;
  }

  /**
   * Processes all cards that were attached to `hostCard` prior to its move,
   * applying REG lines 515-530 rules and collecting Undo descriptors.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {object} hostCard Moved host card instance.
   * @param {object} params Handling parameters.
   * @param {string} params.toZone Host destination zone.
   * @param {object} params.destPlayer Host destination player.
   * @param {string} [params.action=""] AST action verb (if ability-driven).
   * @param {string|null} [params.position=null] Deck position ("top" | "bottom" | null).
   * @param {number} [params.setAsideTurns=1] Set-aside turn counter when action is `set-aside`.
   * @param {Array<object>|null} [params.attachedCards=null] Pre-collected attached cards.
   * @param {Map<string, object>|null} [params.affectedDeckOwners=null] Shuffle tracking map.
   * @param {Array<object>|null} [params.deckOrderSnapshots=null] Pre-shuffle deck snapshots.
   * @returns {{
   *   movedDescriptors: Array<object>,
   *   attachmentChanges: Array<object>,
   *   setAsideChanges: Array<object>,
   *   logEntries: Array<string>
   * }} Snapshot descriptors and logs for rollback and Chronicle logging.
   */
  static handleMovedHost(room, hostCard, params = {}) {
    const empty = { movedDescriptors: [], attachmentChanges: [], setAsideChanges: [], logEntries: [] };
    if (!room || !hostCard) return empty;

    const {
      toZone,
      destPlayer,
      action = "",
      position = null,
      setAsideTurns = 1,
      attachedCards = null,
      affectedDeckOwners = null,
      deckOrderSnapshots = null,
    } = params;

    const attachedList = Array.isArray(attachedCards)
      ? attachedCards
      : this.collectAttachedCards(room, hostCard.id);
    if (attachedList.length === 0) return empty;

    const hostType = SpecialTargetingRules.resolveActiveType(hostCard);
    const isSite = matchesTargetType(hostCard, "site", hostType);
    const isLeavingPlay =
      action === AST_ACTIONS.SET_ASIDE || ![ZONES.TERRITORY, ZONES.BATTLEFIELD].includes(toZone);
    const isCaptureOrRescue =
      action === AST_ACTIONS.CAPTURE ||
      toZone === ZONES.LAND_OF_BONDAGE ||
      toZone === ZONES.LAND_OF_REDEMPTION;
    const isOffSurface = OFF_SURFACE_ZONES.has(toZone);

    const result = { movedDescriptors: [], attachmentChanges: [], setAsideChanges: [], logEntries: [] };

    for (const attached of attachedList) {
      if (!attached) continue;

      // Case A (REG 521-522): Occupied Site removed from play leaves Lost Soul(s) in play
      if (
        isSite &&
        isLeavingPlay &&
        (SpecialTargetingRules.isPrintedLostSoul(attached) ||
          SpecialTargetingRules.isCapturedHumanLostSoul(attached))
      ) {
        result.attachmentChanges.push({
          cardId: attached.id,
          prevAttachedTo: attached.attachedTo || null,
        });
        attached.attachedTo = null;
        continue;
      }

      // Case B (REG 523): Captured or rescued character discards all cards on it
      if (isCaptureOrRescue) {
        const desc = this._moveToOwnerDiscard(room, attached);
        if (desc) {
          result.movedDescriptors.push(desc.descriptor);
          if (desc.logEntry) result.logEntries.push(desc.logEntry);
        }
        continue;
      }

      // Case C: Set-Aside host keeps attached cards set-aside with it
      if (action === AST_ACTIONS.SET_ASIDE) {
        this._handleSetAsideFollower(room, attached, hostCard, destPlayer, setAsideTurns, result);
        continue;
      }

      // Case D: Host moves within Play (Territory <-> Battlefield) -> attached cards follow
      if (!isOffSurface) {
        this._handleInPlayFollower(room, attached, hostCard, toZone, destPlayer, result);
        continue;
      }

      // Case E (REG 524-530): Host leaves playing surface -> followers revert to owner's instance of zone
      this._handleOffSurfaceFollower(room, attached, {
        toZone,
        position,
        action,
        affectedDeckOwners,
        deckOrderSnapshots,
      }, result);
    }

    return result;
  }

  /** @private */
  static _moveToOwnerDiscard(room, attached) {
    const fromZone = attached.zone;
    const prevCtrlId = attached.controllerId || attached.ownerId;
    const prevCtrlPlayer = (prevCtrlId && room.state.players?.get(prevCtrlId)) || null;
    const trueOwnerId = attached.originalOwnerId || attached.ownerId || prevCtrlId;
    const trueOwner = (trueOwnerId && room.state.players?.get(trueOwnerId)) || prevCtrlPlayer;
    if (!trueOwner) return null;

    const coll = getZoneCollection(prevCtrlPlayer || trueOwner, room.state, fromZone);
    const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === attached.id) : -1;
    const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(
      attached,
      fromZone,
      prevCtrlPlayer || trueOwner,
      fromIndex
    );

    const moveRes = moveCard(
      trueOwner,
      room.state,
      room.cardLookup,
      fromZone,
      ZONES.DISCARD,
      attached.id,
      1,
      { targetPlayerId: trueOwner.sessionId },
      "",
      "",
      { isAbilityAction: true, isAttachedFollow: true }
    );
    const moved = (moveRes?.movedCards && moveRes.movedCards[0]) || (moveRes?.divertedCards && moveRes.divertedCards[0]);
    if (!moved) return null;
    moved.attachedTo = null;

    return {
      descriptor: {
        cardId: attached.id,
        name: attached.Name,
        fromZone,
        toZone: moved.zone || ZONES.DISCARD,
        ownerId: trueOwner.sessionId,
        previousControllerId: prevCtrlId,
        fromIndex,
        cardSnapshot,
      },
      logEntry: moveRes.logEntry || "",
    };
  }

  /** @private */
  static _handleSetAsideFollower(room, attached, hostCard, destPlayer, setAsideTurns, result) {
    const fromZone = attached.zone;
    const prevCtrlId = attached.controllerId || attached.ownerId;
    const owner = (prevCtrlId && room.state.players?.get(prevCtrlId)) || destPlayer;
    const trueOwnerId = attached.originalOwnerId || attached.ownerId || prevCtrlId;
    const trueOwner = (trueOwnerId && room.state.players?.get(trueOwnerId)) || owner || destPlayer;
    if (!trueOwner) return;

    const hadSetAsideCounter = Boolean(attached.counters?.has?.("setaside"));
    const prevSetAsideCounter = attached.counters?.get?.("setaside") ?? 0;
    const prevIsSetAside = Boolean(attached.isSetAside);
    const prevSetAsideRounds = attached.setAsideRounds || 0;

    const alreadyInDestTerritory =
      fromZone === ZONES.TERRITORY && (owner?.sessionId || prevCtrlId) === trueOwner.sessionId;
    let targetCard = attached;

    if (!alreadyInDestTerritory) {
      const coll = getZoneCollection(owner, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === attached.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(attached, fromZone, owner, fromIndex);
      const moveRes = moveCard(
        trueOwner,
        room.state,
        room.cardLookup,
        fromZone,
        ZONES.TERRITORY,
        attached.id,
        1,
        { targetPlayerId: trueOwner.sessionId },
        "",
        "",
        { isAbilityAction: true, isAttachedFollow: true }
      );
      const moved = (moveRes?.movedCards && moveRes.movedCards[0]) || (moveRes?.divertedCards && moveRes.divertedCards[0]);
      if (!moved) return;
      moved.isBanded = false;
      moved.bandedTo = "";
      moved.controllerId = trueOwner.sessionId;
      moved.attachedTo = hostCard.id;
      targetCard = moved;

      result.movedDescriptors.push({
        cardId: attached.id,
        name: attached.Name,
        fromZone,
        toZone: moved.zone || ZONES.TERRITORY,
        ownerId: trueOwner.sessionId,
        previousControllerId: prevCtrlId,
        fromIndex,
        cardSnapshot,
        wasLostSoulDiversion: Boolean(moveRes?.divertedCards?.length),
      });
    }

    targetCard.isSetAside = true;
    targetCard.setAsideRounds = setAsideTurns;
    targetCard.counters?.set?.("setaside", setAsideTurns);
    result.setAsideChanges.push({
      cardId: targetCard.id,
      prevIsSetAside,
      prevSetAsideRounds,
      prevSetAsideCounter,
      hadSetAsideCounter,
    });
  }

  /** @private */
  static _handleInPlayFollower(room, attached, hostCard, toZone, destPlayer, result) {
    const fromZone = attached.zone;
    const prevCtrlId = attached.controllerId || attached.ownerId;
    const owner = (prevCtrlId && room.state.players?.get(prevCtrlId)) || destPlayer;
    if (!destPlayer || fromZone === toZone) return;

    const coll = getZoneCollection(owner, room.state, fromZone);
    const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === attached.id) : -1;
    const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(attached, fromZone, owner, fromIndex);

    const targetDestOwner =
      toZone === ZONES.TERRITORY
        ? (room.state.players?.get(attached.originalOwnerId || attached.ownerId) || destPlayer)
        : destPlayer;

    const moveRes = moveCard(
      targetDestOwner,
      room.state,
      room.cardLookup,
      fromZone,
      toZone,
      attached.id,
      1,
      { targetPlayerId: targetDestOwner.sessionId },
      "",
      "",
      { isAbilityAction: true, isAttachedFollow: true }
    );
    const moved = (moveRes?.movedCards && moveRes.movedCards[0]) || (moveRes?.divertedCards && moveRes.divertedCards[0]);
    if (!moved) return;

    moved.attachedTo = hostCard.id;
    moved.controllerId = targetDestOwner.sessionId;
    if (toZone === ZONES.TERRITORY) {
      moved.isBanded = false;
      moved.bandedTo = "";
    }

    result.movedDescriptors.push({
      cardId: attached.id,
      name: attached.Name,
      fromZone,
      toZone: moved.zone || toZone,
      ownerId: targetDestOwner.sessionId,
      previousControllerId: prevCtrlId,
      fromIndex,
      cardSnapshot,
    });
    if (moveRes.logEntry) result.logEntries.push(moveRes.logEntry);
  }

  /** @private */
  static _handleOffSurfaceFollower(room, attached, params, result) {
    const { toZone, position, action, affectedDeckOwners, deckOrderSnapshots } = params;
    const fromZone = attached.zone;
    const prevCtrlId = attached.controllerId || attached.ownerId;
    const prevCtrlPlayer = (prevCtrlId && room.state.players?.get(prevCtrlId)) || null;
    const trueOwnerId = attached.originalOwnerId || attached.ownerId || prevCtrlId;
    const trueOwner = (trueOwnerId && room.state.players?.get(trueOwnerId)) || prevCtrlPlayer;
    if (!trueOwner) return;

    const effectiveDest =
      toZone === ZONES.HAND ? this.resolveHandOverflowZone(attached, trueOwner) : toZone;

    if (
      action === AST_ACTIONS.SHUFFLE &&
      effectiveDest === ZONES.DECK &&
      affectedDeckOwners &&
      deckOrderSnapshots &&
      !affectedDeckOwners.has(trueOwner.sessionId)
    ) {
      affectedDeckOwners.set(trueOwner.sessionId, trueOwner);
      deckOrderSnapshots.push({
        playerId: trueOwner.sessionId,
        zone: ZONES.DECK,
        previousCardIds: Array.from(trueOwner[ZONES.DECK] || []).map((c) => c.id),
      });
    }

    const coll = getZoneCollection(prevCtrlPlayer || trueOwner, room.state, fromZone);
    const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === attached.id) : -1;
    const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(
      attached,
      fromZone,
      prevCtrlPlayer || trueOwner,
      fromIndex
    );

    const coords = {
      targetPlayerId: trueOwner.sessionId,
      position: effectiveDest === ZONES.DECK ? position || undefined : undefined,
    };

    const moveRes = moveCard(
      trueOwner,
      room.state,
      room.cardLookup,
      fromZone,
      effectiveDest,
      attached.id,
      1,
      coords,
      "",
      "",
      { isAbilityAction: true, isAttachedFollow: true }
    );
    const moved = (moveRes?.movedCards && moveRes.movedCards[0]) || (moveRes?.divertedCards && moveRes.divertedCards[0]);
    if (!moved) return;

    moved.attachedTo = null;
    if (effectiveDest === ZONES.ARTIFACT) {
      moved.isFaceDown = true;
      moved.isFaceUp = false;
    }

    result.movedDescriptors.push({
      cardId: attached.id,
      name: attached.Name,
      fromZone,
      toZone: moved.zone || effectiveDest,
      ownerId: trueOwner.sessionId,
      previousControllerId: prevCtrlId,
      fromIndex,
      cardSnapshot,
      position: position || "as_is",
      wasLostSoulDiversion: Boolean(moveRes?.divertedCards?.length),
    });
    if (moveRes.logEntry) result.logEntries.push(moveRes.logEntry);
  }
}

module.exports = { AttachedCardService };

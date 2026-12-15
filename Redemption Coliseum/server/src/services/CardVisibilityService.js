// server/src/services/CardVisibilityService.js

/**
 * Manages temporary AST card visibility sessions (`look` = private to viewer;
 * `reveal` = public to all players via `RoomState.revealedCards`) and resets
 * visibility cleanly once paired effects complete or Undo runs.
 */
class CardVisibilityService {
  static _seq = 0;

  /**
   * Opens a temporary visibility session for `cards`.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {object} params Session configuration.
   * @param {"look"|"reveal"} params.mode Visibility mode.
   * @param {string} params.viewerId Session ID of the acting/viewing player.
   * @param {Array<object>} params.cards Cards to make visible.
   * @param {string} [params.sourceZone=""] Source zone name.
   * @param {string} [params.sourceOwnerId=""] Owner session ID of source zone.
   * @param {string} [params.sourceCardId=""] Source ability card ID.
   * @returns {object} Opened session and rollback descriptor.
   */
  static openSession(room, { mode = "look", viewerId = "", cards = [], sourceZone = "", sourceOwnerId = "", sourceCardId = "" }) {
    if (!room) return null;
    if (!(room._visibilitySessions instanceof Map)) {
      room._visibilitySessions = new Map();
    }

    const sessionId = `vis_${Date.now()}_${++this._seq}`;
    const prevActionTakerId = room.state?.actionTakerId || "";
    const previousCards = [];
    const cardIds = [];
    const seen = new Set();

    for (const card of cards) {
      if (!card?.id || seen.has(card.id)) continue;
      seen.add(card.id);
      cardIds.push(card.id);
      previousCards.push({
        cardId: card.id,
        prevIsRevealed: Boolean(card.isRevealed),
        originalZone: card.zone || sourceZone || "",
      });

      if (mode === "reveal") {
        card.isRevealed = true;
        if (room.state?.revealedCards && !room.state.revealedCards.some((c) => c.id === card.id)) {
          const clone = typeof card.clone === "function" ? card.clone() : card;
          room.state.revealedCards.push(clone);
        }
      }
    }

    if (mode === "reveal" && room.state) {
      room.state.actionTakerId = viewerId || "";
    }

    const session = {
      sessionId,
      mode,
      viewerId,
      cardIds,
      sourceZone,
      sourceOwnerId,
      sourceCardId,
      previousCards,
      prevActionTakerId,
    };
    room._visibilitySessions.set(sessionId, session);
    return session;
  }

  /**
   * Returns true if `cardId` is currently visible to `playerId` via an active
   * visibility session or `RoomState.revealedCards`.
   *
   * @param {object} room Active game room.
   * @param {string} cardId Card instance ID.
   * @param {string} playerId Inspecting player session ID.
   * @returns {boolean} True when card is visible to `playerId`.
   */
  static isCardVisibleToPlayer(room, cardId, playerId) {
    if (!room || !cardId) return false;
    if (room._visibilitySessions instanceof Map) {
      for (const session of room._visibilitySessions.values()) {
        if (!session.cardIds.includes(cardId)) continue;
        if (session.mode === "reveal" || session.viewerId === playerId) {
          return true;
        }
      }
    }
    return Boolean(room.state?.revealedCards?.some?.((c) => c.id === cardId));
  }

  /**
   * Closes an active visibility session and resets unmoved cards to their
   * prior visibility state.
   *
   * @param {object} room Active game room.
   * @param {string} sessionId Session ID to close.
   * @param {object} [options={}] Close options (`broadcastClear`).
   */
  static closeSession(room, sessionId, { broadcastClear = true } = {}) {
    if (!room || !sessionId || !(room._visibilitySessions instanceof Map)) return;
    const session = room._visibilitySessions.get(sessionId);
    if (!session) return;
    room._visibilitySessions.delete(sessionId);

    if (session.mode !== "reveal") return;

    for (const prev of session.previousCards) {
      if (this._isHeldByOtherRevealSession(room, prev.cardId)) continue;
      this._removeFromRevealedCards(room, prev.cardId);

      const liveCard = room.cardLookup?.get?.(prev.cardId);
      if (liveCard) {
        liveCard.isRevealed = liveCard.zone === prev.originalZone ? Boolean(prev.prevIsRevealed) : false;
      }
    }

    if (room.state?.revealedCards?.length === 0) {
      if (room.state.actionTakerId === session.viewerId) {
        room.state.actionTakerId = session.prevActionTakerId || "";
      }
      if (broadcastClear && typeof room.broadcast === "function") {
        room.broadcast("revealedCardsCleared", {});
      }
    }
  }

  /**
   * Closes all visibility sessions opened during an ability in reverse order.
   *
   * @param {object} room Active game room.
   * @param {string[]} sessionIds Opened session IDs.
   */
  static closeAbilitySessions(room, sessionIds = []) {
    if (!room || !Array.isArray(sessionIds) || sessionIds.length === 0) return;
    for (let i = sessionIds.length - 1; i >= 0; i--) {
      if (sessionIds[i]) {
        this.closeSession(room, sessionIds[i]);
      }
    }
  }

  /**
   * Reverts a visibility change during Chronicle Undo rollback.
   *
   * @param {object} room Active game room.
   * @param {object} visibilityChange Recorded change descriptor from snapshot.
   */
  static revertSession(room, visibilityChange) {
    if (!room || !visibilityChange) return;
    if (visibilityChange.sessionId && room._visibilitySessions instanceof Map) {
      room._visibilitySessions.delete(visibilityChange.sessionId);
    }
    if (visibilityChange.mode !== "reveal") return;

    for (const prev of visibilityChange.previousCards || []) {
      if (this._isHeldByOtherRevealSession(room, prev.cardId)) continue;
      this._removeFromRevealedCards(room, prev.cardId);
      const liveCard = room.cardLookup?.get?.(prev.cardId);
      if (liveCard) {
        liveCard.isRevealed = Boolean(prev.prevIsRevealed);
      }
    }

    if (room.state && room.state.actionTakerId === visibilityChange.viewerId) {
      room.state.actionTakerId = visibilityChange.prevActionTakerId || "";
    }
    if (room.state?.revealedCards?.length === 0 && typeof room.broadcast === "function") {
      room.broadcast("revealedCardsCleared", {});
    }
  }

  /**
   * Attaches open visibility session IDs to an ability group so they stay open across
   * separate per-step Chronicle items (e.g. Step 0 `reveal`/`look` -> Step 1 `take`).
   *
   * @param {object} room Active game room.
   * @param {string} groupId Ability group identifier.
   * @param {string[]} sessionIds Opened visibility session IDs.
   */
  static attachGroupSessions(room, groupId, sessionIds = []) {
    if (!room || !groupId || !Array.isArray(sessionIds) || sessionIds.length === 0) return;
    if (!(room._abilityGroupVisibilitySessions instanceof Map)) {
      room._abilityGroupVisibilitySessions = new Map();
    }
    const existing = room._abilityGroupVisibilitySessions.get(groupId) || [];
    for (const id of sessionIds) {
      if (id && !existing.includes(id)) existing.push(id);
    }
    room._abilityGroupVisibilitySessions.set(groupId, existing);
  }

  /**
   * Takes ownership of any open visibility sessions stored for an ability group.
   *
   * @param {object} room Active game room.
   * @param {string} groupId Ability group identifier.
   * @returns {string[]} Detached session IDs.
   */
  static takeGroupSessions(room, groupId) {
    if (!room || !groupId || !(room._abilityGroupVisibilitySessions instanceof Map)) return [];
    const existing = room._abilityGroupVisibilitySessions.get(groupId) || [];
    room._abilityGroupVisibilitySessions.delete(groupId);
    return existing;
  }

  /**
   * Closes and clears all open visibility sessions bound to an ability group.
   *
   * @param {object} room Active game room.
   * @param {string} groupId Ability group identifier.
   */
  static closeGroupSessions(room, groupId) {
    const ids = this.takeGroupSessions(room, groupId);
    if (ids.length > 0) {
      this.closeAbilitySessions(room, ids);
    }
  }

  /**
   * Closes all remaining group-scoped visibility sessions (e.g. when Chronicle finishes).
   *
   * @param {object} room Active game room.
   */
  static closeAllGroupSessions(room) {
    if (!room || !(room._abilityGroupVisibilitySessions instanceof Map)) return;
    const allIds = [];
    for (const ids of room._abilityGroupVisibilitySessions.values()) {
      for (const id of ids) {
        if (id && !allIds.includes(id)) allIds.push(id);
      }
    }
    room._abilityGroupVisibilitySessions.clear();
    if (allIds.length > 0) {
      this.closeAbilitySessions(room, allIds);
    }
  }

  /**
   * Serializes specific authoritative cards by ID for client read-only or context-scoped dialogs.
   *
   * @param {object} room Active game room.
   * @param {string[]} cardIds Card instance IDs in display order.
   * @returns {Array<object>} Serialized card payloads.
   */
  static serializeCardsByIds(room, cardIds = []) {
    if (!room || !Array.isArray(cardIds) || cardIds.length === 0) return [];
    const serialized = [];
    const seen = new Set();
    for (const cid of cardIds) {
      if (!cid || seen.has(cid)) continue;
      seen.add(cid);
      const c = room.cardLookup?.get?.(cid);
      if (!c) continue;
      const ownerId = c.controllerId || c.originalOwnerId || "";
      const zoneName = c.zone || "";
      serialized.push({
        id: c.id,
        templateId: c.templateId || "",
        Name: c.Name || "",
        ImageFile: c.ImageFile || "",
        Set: c.Set || "",
        Type: c.Type || "",
        Alignment: c.Alignment || "",
        Brigade: c.Brigade || "",
        Strength: c.Strength || "",
        Toughness: c.Toughness || "",
        Class: c.Class || "",
        Identifier: c.Identifier || "",
        Gender: c.Gender || "",
        Reference: c.Reference || "",
        SpecialAbility: c.SpecialAbility || "",
        Testament: c.Testament || "",
        IsCharacter: Boolean(c.IsCharacter),
        IsEnhancement: Boolean(c.IsEnhancement),
        IsGospel: Boolean(c.IsGospel),
        IsStarCard: Boolean(c.IsStarCard),
        zone: zoneName,
        pileId: ownerId && zoneName ? `${ownerId}:${zoneName}` : undefined,
        pileOwnerId: ownerId,
        controllerId: ownerId,
        originalOwnerId: c.originalOwnerId || ownerId,
        isFaceUp: true,
        isFaceDown: false,
      });
    }
    return serialized;
  }

  /**
   * Builds a read-only `requestTargetSelection` payload displaying revealed or looked-at cards.
   *
   * @param {object} room Active game room.
   * @param {object} params Prompt parameters.
   * @returns {object|null} Client payload or null if no cards are visible.
   */
  static buildVisibilityInspectPayload(room, { player, card, item, ability, effect, snapshot }) {
    const isReveal = effect?.action === "reveal" || (snapshot?.revealedCardIds?.length || 0) > 0;
    const cardIds = isReveal ? (snapshot?.revealedCardIds || []) : (snapshot?.lookedCardIds || []);
    const pileCards = this.serializeCardsByIds(room, cardIds);
    if (pileCards.length === 0) return null;

    const firstCard = pileCards[0];
    const displayZone = firstCard?.zone || "hand";
    const zoneLabel = displayZone.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
    const distinctOwners = Array.from(new Set(pileCards.map((c) => c.controllerId).filter(Boolean)));
    const ownerId = distinctOwners.length === 1 ? distinctOwners[0] : "";
    let ownerPrefix;
    if (distinctOwners.length > 1) {
      ownerPrefix = "Both Players'";
    } else if (ownerId && player?.sessionId && ownerId === player.sessionId) {
      ownerPrefix = "Your";
    } else {
      ownerPrefix = `${room?.state?.players?.get?.(ownerId)?.name || "Opponent"}'s`;
    }
    const modeLabel = isReveal ? "Revealed" : "Look";
    const cardTitle = card?.Name || item?.title || "Card";

    return {
      abilityId: ability?.ability_id || item?.abilityId || "",
      itemId: item?.id || "",
      sourceCardId: card?.id || item?.cardId || "",
      promptText: `${cardTitle}: ${ownerPrefix} ${zoneLabel} (${modeLabel})`,
      targetType: "card",
      targetZone: displayZone,
      isPileTarget: true,
      searchedPiles: [],
      pileCards,
      eligibleCardIds: [],
      eligiblePiles: [],
      minTargets: 0,
      maxTargets: 0,
      canCancel: true,
    };
  }

  /** @private */
  static _isHeldByOtherRevealSession(room, cardId) {
    if (!(room._visibilitySessions instanceof Map)) return false;
    for (const other of room._visibilitySessions.values()) {
      if (other.mode === "reveal" && other.cardIds.includes(cardId)) return true;
    }
    return false;
  }

  /** @private */
  static _removeFromRevealedCards(room, cardId) {
    const arr = room.state?.revealedCards;
    if (!arr) return;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i]?.id === cardId) {
        arr.splice(i, 1);
      }
    }
  }
}

module.exports = { CardVisibilityService };

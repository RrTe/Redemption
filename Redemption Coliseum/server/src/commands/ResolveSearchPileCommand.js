const { BaseCommand } = require("./BaseCommand");
const { ZONES } = require("../../../shared/zones");
const { MAX_HAND_SIZE, CARD_TYPES } = require("../../../shared/card-constants");
const {
  getZoneCollection,
  moveCard,
  shuffle,
} = require("../services/cardService");
const SearchHelper = require("../utils/SearchHelper");
const { formatCardLink } = require("../utils/gameLogFormatter");
const logger = require("../utils/logger");

class ResolveSearchPileCommand extends BaseCommand {
  execute(message) {
    const player = this.state.players.get(this.client.sessionId);
    if (!player || player.status !== "searching") {
      logger.warn(`[ResolveSearchPileCommand] Player not in searching state.`);
      return;
    }

    const { selectedCards, toZone, coords, remainingPositions } = message;
    const context = player.searchContext;
    const fromZone = context.zone;
    const originalOwnerId = context.originalOwnerId;
    const wasInteractive = context.isInteractive;
    const originalOwner = this.state.players.get(originalOwnerId);

    if (!originalOwner) {
      logger.error(
        `[ResolveSearchPileCommand] Original owner ${originalOwnerId} not found.`,
      );
      SearchHelper.resetContext(player, this.state);
      this.state.revealedCards.clear();
      this.room.broadcast("revealedCardsCleared", {});
      return;
    }

    const isArena = Boolean(this.state.isArenaMode ?? this.state.isSandboxMode);
    if (!isArena && !wasInteractive && Array.isArray(selectedCards) && selectedCards.length > 0) {
      this.client.send("gameToast", {
        message: "Cannot move cards while viewing a pile without an active card effect!",
        type: "warning",
      });
      SearchHelper.resetContext(player, this.state);
      this.state.revealedCards.clear();
      this.state.revealedSelectedCardIds.clear();
      this.room.broadcast("revealedCardsCleared", {});
      return;
    }

    // Validate card selection against context
    const validSelectedCards = selectedCards.filter((s) =>
      player.searchContext.cards.some((c) => c.id === s.id),
    );

    if (validSelectedCards.length !== selectedCards.length) {
      logger.error(`[ResolveSearchPileCommand] Invalid card selection.`);
      SearchHelper.resetContext(player, this.state);
      this.state.revealedCards.clear();
      this.room.broadcast("revealedCardsCleared", {});
      return;
    }

    try {
      // Perform moves via cardService
      const cardsMovedToHand = [];
      const successfullyMovedCards = [];

      const traceId = Math.random().toString(36).substring(7);
      logger.debug(`[TRACE][${traceId}][S1] ResolveSearchPile START. Selected: ${validSelectedCards.length}`);

      validSelectedCards.forEach((selection, index) => {
          const cardInstance = this.room.cardLookup.get(selection.id);
          const isLostSoul = cardInstance && cardInstance.Type === CARD_TYPES.LOST_SOUL;

          let targetZone = toZone;
          let targetPlayerId = coords?.targetPlayerId || player.sessionId;

          // Rule: If it is a Lost Soul and Land of Bondage button was NOT specifically chosen,
          // it automatically goes to the Land of Bondage of the pile's owner (originalOwnerId).
          if (isLostSoul) {
            targetZone = ZONES.LAND_OF_BONDAGE;
            if (toZone !== ZONES.LAND_OF_BONDAGE) {
              targetPlayerId = originalOwnerId;
            }
          }

          logger.debug(`[TRACE][${traceId}][S2] Moving selected card ${selection.id} to ${targetZone} (targetPlayer: ${targetPlayerId})`);
          const result = moveCard(
              player,
              this.state,
              this.room.cardLookup,
              fromZone,
              targetZone,
              selection.id,
              1,
              { ...coords, targetPlayerId, position: selection.position },
              "",
              "",
              { isAbilityAction: true },
          );

          const success = result.movedCards.length > 0;

          if (success) {
              successfullyMovedCards.push({ ...selection, effectiveZone: targetZone, effectivePlayerId: targetPlayerId });
          }

          // Remove from searchContext immediately to prevent double-referencing
          const ctxIdx = context.cards.findIndex(c => c.id === selection.id);
          if (ctxIdx !== -1) context.cards.splice(ctxIdx, 1);

          logger.debug(`[TRACE][${traceId}][S3] Card ${selection.id} result: Success=${success}, Zone=${cardInstance?.zone}`);

          if (targetZone === ZONES.HAND && success) {
              cardsMovedToHand.push(...result.movedCards);
          }
      });

      const attemptedHandMoves = validSelectedCards.filter((s) => {
        const c = this.room.cardLookup.get(s.id);
        return toZone === ZONES.HAND && (!c || c.Type !== CARD_TYPES.LOST_SOUL);
      });
      const successfulHandMoves = successfullyMovedCards.filter((s) => s.effectiveZone === ZONES.HAND);

      if (toZone === ZONES.HAND && attemptedHandMoves.length > successfulHandMoves.length) {
        const destHandLen = player?.[ZONES.HAND]?.length ?? 0;
        if (destHandLen >= MAX_HAND_SIZE) {
          this.client.send("gameToast", {
            message: `Hand limit reached (${destHandLen}/${MAX_HAND_SIZE})!`,
            type: "warning",
          });
        }
      }

      // Log für Auswahl aus Dialog (Zuerst anzeigen)
      if (successfullyMovedCards.length > 0) {
        const cardNames = successfullyMovedCards.map((s) => {
          const c = this.room.cardLookup.get(s.id);
          return c ? formatCardLink(c) : "Unknown";
        });
        this.room.broadcastGameLog(
          `${this.client.userData.playerName} selected ${cardNames.join(", ")} from ${fromZone} and moved to ${toZone}.`,
        );
      }

      // ✨ NEU: Verarbeite verbleibende/nicht-ausgewählte Karten für Look oder Reveal (wenn fromZone das Deck ist)
      const activeRemaining = remainingPositions || [];
      if (
        fromZone === ZONES.DECK &&
        !wasInteractive &&
        activeRemaining.length > 0
      ) {
        const positionMap = new Map(
          activeRemaining.map((cp) => [cp.id, cp.position]),
        );

        // Wir holen alle Karten aus dem Kontext, die NICHT ausgewählt wurden
        const unselectedCards = context.cards.filter(
          (c) => !validSelectedCards.some((s) => s.id === c.id),
        );

        // Zuerst "bottom" Karten ans Ende des Decks verschieben
        const bottomCards = unselectedCards.filter(
          (c) => positionMap.get(c.id) === "bottom",
        );
        for (const card of bottomCards) {
          // Inspect live card zone in cardLookup because searchContext holds clones.
          const liveCard = this.room.cardLookup?.get(card.id) || card;
          if (liveCard.zone !== fromZone) continue;

          moveCard(
            originalOwner,
            this.state,
            this.room.cardLookup,
            fromZone,
            fromZone,
            card.id,
            1,
            { position: "bottom" },
            "",
            "",
            { isAbilityAction: true },
          );
        }

        // Dann "top" Karten in umgekehrter Reihenfolge wieder an den Anfang schieben
        const topCards = unselectedCards.filter(
          (c) => positionMap.get(c.id) !== "bottom",
        );
        for (const card of [...topCards].reverse()) {
          const liveCard = this.room.cardLookup?.get(card.id) || card;
          if (liveCard.zone !== fromZone) continue;

          moveCard(
            originalOwner,
            this.state,
            this.room.cardLookup,
            fromZone,
            fromZone,
            card.id,
            1,
            { position: "top" },
            "",
            "",
            { isAbilityAction: true },
          );
        }

        // Log unselected cards placement (innerhalb des Scopes von topCards/bottomCards)
        this.room.broadcastGameLog(
          `${player.name} placed ${topCards.length} card(s) on top and ${bottomCards.length} card(s) at the bottom of the deck.`,
        );
      }

      // Optional: Shuffle deck after interactive search
      if (fromZone === ZONES.DECK && wasInteractive) {
        const deckToShuffle = getZoneCollection(
          originalOwner,
          this.state,
          ZONES.DECK,
        );
        shuffle(deckToShuffle);
        this.room.broadcast("pileShuffled", {
          zone: ZONES.DECK,
          playerId: originalOwnerId,
        });
        this.room.broadcastGameLog(`${originalOwner.name}'s deck was shuffled.`);
      }
    } catch (err) {
      logger.error(`[ResolveSearchPileCommand] Error during resolution: ${err.message}`, err);
    } finally {
      // ✨ FIX: Stapel-Sperre aufheben! Entferne alle Einträge dieses Spielers aus activeActionPiles
      for (let [pileKey, sessionId] of this.state.activeActionPiles.entries()) {
        if (sessionId === this.client.sessionId) {
          this.state.activeActionPiles.delete(pileKey);
        }
      }

      SearchHelper.resetContext(player, this.state);
      this.state.revealedCards.clear();
      this.state.revealedSelectedCardIds.clear();
      this.room.broadcast("revealedCardsCleared", {});
    }
  }
}

module.exports = { ResolveSearchPileCommand };

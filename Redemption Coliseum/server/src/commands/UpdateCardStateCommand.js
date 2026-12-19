const { BaseCommand } = require("./BaseCommand");
const { BattleService } = require("../services/BattleService");
const { ChronicleHistoryService } = require("../services/ChronicleHistoryService");
const { CHRONICLE_STATUS } = require("../../../shared/effectChronicleConstants");
const { AST_ACTIONS } = require("../../../shared/astConstants");
const { ZONES } = require("../../../shared/zones");
const logger = require("../utils/logger");

class UpdateCardStateCommand extends BaseCommand {
  execute(message) {
    const { cardId, updates } = message;
    if (!cardId || !updates) return;

    const card = this.room.cardLookup.get(cardId);
    if (!card) {
      logger.warn(`[UpdateCardStateCommand] Card ${cardId} not found.`, {
        clientId: this.client.sessionId,
      });
      return;
    }

    this.cardId = cardId;
    this.templateId = card.templateId || card.ImageFile;
    this.cardName = card.Name;
    this.imageFile = card.ImageFile;
    this.set = card.Set;
    this.previousState = {};

    // Core logic for state updates while capturing previous state for undo
    for (const key in updates) {
      if (key === "counters" && typeof updates[key] === "object") {
        this.previousState.counters = {};
        for (const counterKey in updates[key]) {
          this.previousState.counters[counterKey] =
            card.counters.get(counterKey) || 0;
          card.counters.set(counterKey, updates[key][counterKey]);
        }
        if (Object.prototype.hasOwnProperty.call(updates.counters, "setaside")) {
          if (!Object.prototype.hasOwnProperty.call(this.previousState, "isSetAside")) {
            this.previousState.isSetAside = Boolean(card.isSetAside);
          }
          if (!Object.prototype.hasOwnProperty.call(this.previousState, "setAsideRounds")) {
            this.previousState.setAsideRounds = card.setAsideRounds || 0;
          }
          const saVal = Math.max(0, Number(updates.counters.setaside) || 0);
          card.isSetAside = saVal > 0;
          card.setAsideRounds = saVal;
        }
      } else if (Object.prototype.hasOwnProperty.call(card, key)) {
        this.previousState[key] = card[key];
        card[key] = updates[key];
      }
    }

    this.canUndo = true;
    logger.debug(`Card ${card.Name} (${cardId}) updated via Command`, {
      updates,
    });

    if (
      Object.prototype.hasOwnProperty.call(updates, "isFlipped") &&
      Boolean(updates.isFlipped) !== Boolean(this.previousState.isFlipped) &&
      this.state?.effectChronicle
    ) {
      const histId = `hist_flip_${Date.now()}_${card.id}`;
      const summary = updates.isFlipped
        ? `${card.Name || "Card"} is converted to meek.`
        : `${card.Name || "Card"} is flipped back.`;
      const rec = ChronicleHistoryService.recordHistory(
        this.state.effectChronicle,
        {
          id: histId,
          cardId: card.id,
          templateId: card.templateId || "",
          controllerId: this.client?.sessionId || card.controllerId || "",
          actionType: AST_ACTIONS.CONVERT,
          title: card.Name || "Card",
          effectLabel: updates.isFlipped ? "Convert to meek" : "Flip card",
        },
        CHRONICLE_STATUS.COMPLETED,
        summary
      );
      this.recordedHistoryId = rec?.id || histId;
    }

    if (card.zone === ZONES.BATTLEFIELD) {
      BattleService.recalculate(this.room);
    }
  }

  undo() {
    if (!this.cardId || !this.previousState) return;
    const card = this.room.cardLookup.get(this.cardId);
    if (!card) return;

    for (const key in this.previousState) {
      if (key === "counters" && typeof this.previousState[key] === "object") {
        for (const counterKey in this.previousState[key]) {
          card.counters.set(counterKey, this.previousState[key][counterKey]);
        }
      } else {
        card[key] = this.previousState[key];
      }
    }

    const player = this.state.players.get(this.client.sessionId);
    const templateId = this.templateId || this.cardName;
    const isHidden = Boolean(card.isFaceDown || this.previousState?.isFaceDown || card.zone === ZONES.HAND);
    const cardDisplay = isHidden ? "a face-down card" : `{{${templateId}|${this.cardName}}}`;
    const logMsg = `[UNDO] ${player ? player.name : "Player"} reverted state of ${cardDisplay}.`;
    this.room.broadcastGameLog(logMsg);

    if (this.recordedHistoryId && this.state?.effectChronicle) {
      ChronicleHistoryService.removeHistoryById(this.state.effectChronicle, this.recordedHistoryId);
      this.recordedHistoryId = null;
    }

    if (card.zone === ZONES.BATTLEFIELD) {
      BattleService.recalculate(this.room);
    }
  }
}

module.exports = { UpdateCardStateCommand };

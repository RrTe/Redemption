const { BaseCommand } = require("./BaseCommand");
const { BattleService } = require("../services/BattleService");
const { ChronicleHistoryService } = require("../services/ChronicleHistoryService");
const { CHRONICLE_STATUS } = require("../../../shared/effectChronicleConstants");
const { AST_ACTIONS } = require("../../../shared/astConstants");
const { ZONES } = require("../../../shared/zones");
const logger = require("../utils/logger");

const STANDARD_FLIP_ZONES = new Set([ZONES.HAND, ZONES.TERRITORY, ZONES.ARTIFACT]);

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

    const isArena = Boolean(this.state?.isArenaMode ?? this.state?.isSandboxMode);
    const touchesFaceDown = Object.prototype.hasOwnProperty.call(updates, "isFaceDown");
    if (!isArena && touchesFaceDown) {
      const isOwnCard = card.controllerId === this.client?.sessionId;
      if (!isOwnCard || !STANDARD_FLIP_ZONES.has(card.zone)) {
        this.client?.send?.("gameToast", {
          message: "You can only flip your own cards in hand, territory, or artifact pile!",
          type: "warning",
        });
        this.canUndo = false;
        return;
      }
    }

    this.cardId = cardId;
    this.templateId = card.templateId || card.ImageFile;
    this.cardName = card.Name;
    this.imageFile = card.ImageFile;
    this.set = card.Set;
    this.previousState = {};
    this._chronicleTx = null;
    this._deactivatedArtifacts = [];
    this._deactivatedOwnStatic = false;

    const prevFaceDown = Boolean(card.isFaceDown);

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

    // Keep isFaceUp synchronized when toggling an Artifact face-down/face-up
    if (touchesFaceDown && card.zone === ZONES.ARTIFACT && Object.prototype.hasOwnProperty.call(card, "isFaceUp")) {
      if (!Object.prototype.hasOwnProperty.call(this.previousState, "isFaceUp")) {
        this.previousState.isFaceUp = card.isFaceUp;
      }
      card.isFaceUp = !Boolean(card.isFaceDown);
    }

    // Sync Standard-Mode Artifact activation/deactivation hooks (REG lines 914-940)
    if (!isArena && touchesFaceDown && card.zone === ZONES.ARTIFACT && Boolean(card.isFaceDown) !== prevFaceDown) {
      const ownerPlayer = this.state?.players?.get?.(card.controllerId || this.client?.sessionId);
      const { StaticAbilityService } = require("../services/StaticAbilityService");
      if (!card.isFaceDown) {
        // Turning face-up: enforce single active Artifact rule, then activate immediate/static/triggered abilities
        if (ownerPlayer) {
          for (const existing of Array.from(ownerPlayer[ZONES.ARTIFACT] || [])) {
            if (!existing || existing.id === card.id) continue;
            if (!existing.isFaceDown && existing.isFaceUp !== false) {
              this._deactivatedArtifacts.push({
                cardId: existing.id,
                prevIsFaceDown: Boolean(existing.isFaceDown),
                prevIsFaceUp: Boolean(existing.isFaceUp),
              });
              existing.isFaceDown = true;
              existing.isFaceUp = false;
              StaticAbilityService.deactivateForCard(this.room, existing);
            }
          }
        }
        if (ownerPlayer && this.state?.effectChronicle) {
          const { ChronicleRollbackService } = require("../services/ChronicleRollbackService");
          const { TerritoryPlayTriggerService } = require("../services/TerritoryPlayTriggerService");
          const tx = ChronicleRollbackService.beginTransaction(this.room, { command: "UpdateCardStateCommand" });
          try {
            TerritoryPlayTriggerService.emitArtifactActivationTriggers(this.room, ownerPlayer, [card]);
          } finally {
            this._chronicleTx = ChronicleRollbackService.endTransaction(this.room, tx);
          }
        }
      } else {
        // Turning face-down: deactivate continuous static abilities on this Artifact
        const deactivatedCount = StaticAbilityService.deactivateForCard(this.room, card);
        this._deactivatedOwnStatic = deactivatedCount > 0;
      }
      this._reevaluateBoardStatuses();
    }

    this.canUndo = true;
    logger.debug(`Card ${card.Name} (${cardId}) updated via Command`, {
      updates,
    });

    const convertAlignmentChanged =
      Object.prototype.hasOwnProperty.call(updates, "inGameAlignment") &&
      String(updates.inGameAlignment || "") !== String(this.previousState.inGameAlignment || "");
    const convertTypeChanged =
      Object.prototype.hasOwnProperty.call(updates, "inGameType") &&
      String(updates.inGameType || "") !== String(this.previousState.inGameType || "");
    const convertBrigadeChanged =
      Object.prototype.hasOwnProperty.call(updates, "inGameBrigade") &&
      String(updates.inGameBrigade || "") !== String(this.previousState.inGameBrigade || "");
    const convertFlipChanged =
      Object.prototype.hasOwnProperty.call(updates, "isFlipped") &&
      Boolean(updates.isFlipped) !== Boolean(this.previousState.isFlipped);

    if (
      (convertAlignmentChanged || convertTypeChanged || convertBrigadeChanged || convertFlipChanged) &&
      this.state?.effectChronicle
    ) {
      const isConversion = convertAlignmentChanged || convertTypeChanged || convertBrigadeChanged;
      const histId = `hist_${isConversion ? "convert" : "flip"}_${Date.now()}_${card.id}`;
      let summary;
      let effectLabel;
      if (isConversion) {
        const targetLabel = card.inGameType || card.inGameAlignment || card.Type || "Card";
        const brigadeSuffix = card.inGameBrigade ? ` (${card.inGameBrigade})` : "";
        summary = `${card.Name || "Card"} is converted to ${targetLabel}${brigadeSuffix}.`;
        effectLabel = `Convert to ${targetLabel}${brigadeSuffix}`;
      } else {
        summary = updates.isFlipped
          ? `${card.Name || "Card"} is converted to meek.`
          : `${card.Name || "Card"} is flipped back.`;
        effectLabel = updates.isFlipped ? "Convert to meek" : "Flip card";
      }
      const rec = ChronicleHistoryService.recordHistory(
        this.state.effectChronicle,
        {
          id: histId,
          cardId: card.id,
          templateId: card.templateId || "",
          controllerId: this.client?.sessionId || card.controllerId || "",
          actionType: AST_ACTIONS.CONVERT,
          title: card.Name || "Card",
          effectLabel,
        },
        CHRONICLE_STATUS.COMPLETED,
        summary
      );
      this.recordedHistoryId = rec?.id || histId;
    }

    if (
      Object.prototype.hasOwnProperty.call(updates, "isFlipped") ||
      Object.prototype.hasOwnProperty.call(updates, "inGameType") ||
      Object.prototype.hasOwnProperty.call(updates, "inGameAlignment") ||
      Object.prototype.hasOwnProperty.call(updates, "inGameBrigade")
    ) {
      const { ManualAbilityService } = require("../services/ManualAbilityService");
      ManualAbilityService.syncCardManualAbilityFlag(card);
    }

    if (card.zone === ZONES.BATTLEFIELD) {
      BattleService.recalculate(this.room);
    }
  }

  undo() {
    if (!this.cardId || !this.previousState) return;
    const card = this.room.cardLookup.get(this.cardId);
    if (!card) return;

    const player = this.state.players.get(this.client.sessionId);
    if (this._chronicleTx && player) {
      const { ChronicleRollbackService } = require("../services/ChronicleRollbackService");
      ChronicleRollbackService.rollbackTransaction(this.room, this._chronicleTx, player, {
        reprompt: false,
      });
      this._chronicleTx = null;
    }

    for (const key in this.previousState) {
      if (key === "counters" && typeof this.previousState[key] === "object") {
        for (const counterKey in this.previousState[key]) {
          card.counters.set(counterKey, this.previousState[key][counterKey]);
        }
      } else {
        card[key] = this.previousState[key];
      }
    }

    if (Array.isArray(this._deactivatedArtifacts) && this._deactivatedArtifacts.length > 0) {
      const { StaticAbilityService } = require("../services/StaticAbilityService");
      const reactivateCards = [];
      for (const rec of this._deactivatedArtifacts) {
        const art = this.room.cardLookup?.get?.(rec.cardId);
        if (!art) continue;
        art.isFaceDown = rec.prevIsFaceDown;
        art.isFaceUp = rec.prevIsFaceUp;
        if (!art.isFaceDown && art.isFaceUp !== false && art.zone === ZONES.ARTIFACT) {
          reactivateCards.push(art);
        }
      }
      this._deactivatedArtifacts = [];
      if (reactivateCards.length > 0 && player) {
        StaticAbilityService.activateForCards(this.room, player, reactivateCards);
      }
    }

    if (this._deactivatedOwnStatic) {
      this._deactivatedOwnStatic = false;
      if (!card.isFaceDown && card.isFaceUp !== false && card.zone === ZONES.ARTIFACT && player) {
        const { StaticAbilityService } = require("../services/StaticAbilityService");
        StaticAbilityService.activateForCards(this.room, player, [card]);
      }
    }

    if (Object.prototype.hasOwnProperty.call(this.previousState, "isFaceDown") && card.zone === ZONES.ARTIFACT) {
      this._reevaluateBoardStatuses();
    }

    const templateId = this.templateId || this.cardName;
    const isHidden = Boolean(card.isFaceDown || this.previousState?.isFaceDown || card.zone === ZONES.HAND);
    const cardDisplay = isHidden ? "a face-down card" : `{{${templateId}|${this.cardName}}}`;
    const logMsg = `[UNDO] ${player ? player.name : "Player"} reverted state of ${cardDisplay}.`;
    this.room.broadcastGameLog(logMsg);

    if (this.recordedHistoryId && this.state?.effectChronicle) {
      ChronicleHistoryService.removeHistoryById(this.state.effectChronicle, this.recordedHistoryId);
      this.recordedHistoryId = null;
    }

    if (
      Object.prototype.hasOwnProperty.call(this.previousState, "isFlipped") ||
      Object.prototype.hasOwnProperty.call(this.previousState, "inGameType") ||
      Object.prototype.hasOwnProperty.call(this.previousState, "inGameAlignment") ||
      Object.prototype.hasOwnProperty.call(this.previousState, "inGameBrigade")
    ) {
      const { ManualAbilityService } = require("../services/ManualAbilityService");
      ManualAbilityService.syncCardManualAbilityFlag(card);
    }

    if (card.zone === ZONES.BATTLEFIELD) {
      BattleService.recalculate(this.room);
    }
  }

  /** @private */
  _reevaluateBoardStatuses() {
    if (!this.state) return;
    const cardLookup = this.room?.cardLookup;
    if (this.state._negateSuppressions?.entries?.length > 0 || this.state._abilityExecutionLedger?.entries?.length > 0) {
      const { NegateSuppressionService } = require("../services/NegateSuppressionService");
      NegateSuppressionService.reevaluateSuppressions(this.room, { cardLookup, skipUndo: true });
    }
    if (this.state._restrictions?.entries?.length > 0) {
      const { RestrictService } = require("../services/RestrictService");
      RestrictService.reevaluateRestrictions(this.room, { cardLookup });
    }
    if (this.state._preventions?.entries?.length > 0) {
      const { PreventService } = require("../services/PreventService");
      PreventService.reevaluatePreventions(this.room, { cardLookup });
    }
    const { NegateStatusService } = require("../services/NegateStatusService");
    const { ProtectionStatusService } = require("../services/ProtectionStatusService");
    NegateStatusService.sync(this.room);
    ProtectionStatusService.sync(this.room);
  }
}

module.exports = { UpdateCardStateCommand };

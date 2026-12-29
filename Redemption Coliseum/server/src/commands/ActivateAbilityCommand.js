// server/src/commands/ActivateAbilityCommand.js
const { BaseCommand } = require("./BaseCommand");
const { ActionType } = require("../../../shared/actions");
const { SERVER_MESSAGES } = require("../../../shared/protocolConstants");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { EffectLabelFormatter } = require("../ast/EffectLabelFormatter");
const { ManualAbilityService } = require("../services/ManualAbilityService");
const { EffectChronicleService } = require("../services/EffectChronicleService");
const { ChronicleRollbackService } = require("../services/ChronicleRollbackService");
const logger = require("../utils/logger");

/**
 * Authoritative command executing a `manually_triggered` ability on a face-up card in play
 * (e.g., an open Artifact in `ZONES.ARTIFACT`) per REG v11.1.0 p. 6-7 & p. 90.
 */
class ActivateAbilityCommand extends BaseCommand {
  constructor(room, client) {
    super(room, client);
    this.chronicleTx = null;
    this._undone = false;
  }

  /**
   * Executes a manual ability activation request.
   *
   * @param {{ cardId: string, abilityId?: string, choiceGroup?: string }} message Client payload.
   */
  execute(message) {
    if (this.state?.awaitingFirstPlayerChoice) return;
    const player = this.state?.players?.get?.(this.client?.sessionId);
    if (!player) return;

    const timingCheck = ManualAbilityService.canTriggerNow(this.room);
    if (!timingCheck.allowed) {
      this._sendWarning(timingCheck.reason || "Cannot activate ability right now.");
      return;
    }

    const cardId = String(message?.cardId || "");
    const card = cardId ? this.room.cardLookup?.get?.(cardId) : null;
    if (!card) {
      this._sendWarning("Card not found.");
      return;
    }

    const entries = ManualAbilityService.getEligibleEntries(this.room, player, card);
    if (entries.length === 0) {
      this._sendWarning("No eligible manual abilities available on this card.");
      return;
    }

    const reqAbilityId = String(message?.abilityId || "");
    const reqChoiceGroup = String(message?.choiceGroup || "");
    let entry = null;
    if (reqChoiceGroup) {
      entry = entries.find((e) => e.choiceGroup === reqChoiceGroup) || null;
    } else if (reqAbilityId) {
      entry = entries.find(
        (e) =>
          e.abilityId === reqAbilityId ||
          (Array.isArray(e.groupAbilities) && e.groupAbilities.some((a) => a.ability_id === reqAbilityId))
      ) || null;
    } else if (entries.length === 1) {
      entry = entries[0];
    }

    if (!entry) {
      this._sendWarning("Selected ability is not currently eligible.");
      return;
    }

    const queueItems = this._buildQueueItems(card, entry);
    const tx = ChronicleRollbackService.beginTransaction(this.room, {
      command: "ActivateAbilityCommand",
    });
    try {
      EffectChronicleService.enqueueCards(
        this.room,
        queueItems,
        player.sessionId,
        ActionType.ACTIVATE_ABILITY,
        {
          autoExecute: true,
          autoExecuteSupported: true,
        }
      );
      this.canUndo = true;
      logger.info(
        `[ActivateAbilityCommand] Player '${player.sessionId}' activated manual ability '${entry.choiceGroup || entry.abilityId}' on '${card.Name}' (${card.id}).`
      );
    } catch (err) {
      this.canUndo = false;
      logger.error("[ActivateAbilityCommand] Failed to activate manual ability:", err);
      this._sendWarning("Failed to activate ability.");
    } finally {
      this.chronicleTx = ChronicleRollbackService.endTransaction(this.room, tx);
    }
  }

  /**
   * Rolls back the Chronicle execution triggered by this manual activation.
   */
  undo() {
    if (this._undone) return;
    this._undone = true;
    const player = this.state?.players?.get?.(this.client?.sessionId);
    if (!player || !this.chronicleTx) return;
    ChronicleRollbackService.rollbackTransaction(this.room, this.chronicleTx, player, {
      reprompt: false,
    });
  }

  /** @private */
  _buildQueueItems(card, entry) {
    if (entry.isChoice) {
      return [
        {
          card,
          abilityId: "",
          effectStepIndex: -1,
          effectLabel: entry.label,
          isOptional: entry.isOptional,
          choiceGroup: entry.choiceGroup,
        },
      ];
    }
    const sortedEffects = AbilityLookup.getOrderedAbilitySteps(entry.ability);
    if (sortedEffects.length > 0) {
      const groupId = `grp_manual_${Date.now()}_${card.id}_${entry.abilityId || "ab"}`;
      return sortedEffects.map((step, stepIdx) => ({
        card,
        abilityId: entry.abilityId,
        effectStepIndex: stepIdx,
        effectLabel: EffectLabelFormatter.formatSingleEffectLabel(step, card),
        isOptional: stepIdx === 0
          ? Boolean(entry.isOptional || step?.is_optional)
          : Boolean(step?.is_optional),
        choiceGroup: "",
        abilityGroupId: groupId,
      }));
    }
    return [
      {
        card,
        abilityId: entry.abilityId,
        effectStepIndex: -1,
        effectLabel: entry.label,
        isOptional: entry.isOptional,
        choiceGroup: "",
      },
    ];
  }

  /** @private */
  _sendWarning(message) {
    this.canUndo = false;
    this.client?.send?.(SERVER_MESSAGES.GAME_TOAST, {
      message,
      type: "warning",
    });
  }
}

module.exports = { ActivateAbilityCommand };

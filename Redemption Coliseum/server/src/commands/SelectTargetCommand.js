// server/src/commands/SelectTargetCommand.js
const { BaseCommand } = require("./BaseCommand");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { StepDependencyHelper } = require("../ast/StepDependencyHelper");
const { TargetSelectionService } = require("../ast/TargetSelectionService");
const { EffectChronicleService } = require("../services/EffectChronicleService");
const { InterruptFrameService } = require("../services/InterruptFrameService");
const { ChronicleHistoryService } = require("../services/ChronicleHistoryService");
const { ChronicleRollbackService } = require("../services/ChronicleRollbackService");
const { CardVisibilityService } = require("../services/CardVisibilityService");
const { AST_ACTIONS, AST_MESSAGES } = require("../../../shared/astConstants");
const { CHRONICLE_STATUS } = require("../../../shared/effectChronicleConstants");
const {
  formatCardLink,
  formatChronicleUndoLog,
} = require("../utils/gameLogFormatter");
const logger = require("../utils/logger");

/**
 * Command handling interactive target submissions (cards or piles) from clients.
 * Validates selection securely before triggering effect resolution and mutation recording.
 */
class SelectTargetCommand extends BaseCommand {
  constructor(room, client) {
    super(room, client);
    this.executedItem = null;
    this.chronicleTx = null;
    this.canUndo = false;
    this._undone = false;
  }

  execute(message) {
    if (this.state?.winnerId) return;

    if (this.room?._pendingBattleResolution) {
      const { BattleResolutionService } = require("../services/BattleResolutionService");
      BattleResolutionService.completePendingRescueSelection(this.room, this.client, message);
      return;
    }

    const { itemId, abilityId, selectedCardIds, selectedPileId, cancelled } = message || {};
    const chronicle = this.room.state.effectChronicle;

    if (!chronicle || chronicle.items.length === 0) {
      logger.warn(`[SelectTargetCommand] No active chronicle in room '${this.room.roomId}'.`);
      return;
    }

    if (this.client.sessionId !== chronicle.priorityPlayerId) {
      logger.warn(`[SelectTargetCommand] Client '${this.client.sessionId}' lacks priority.`);
      return;
    }

    const index = itemId ? chronicle.items.findIndex((i) => i.id === itemId) : 0;
    if (index === -1) {
      logger.warn(`[SelectTargetCommand] Chronicle item '${itemId}' not found.`);
      return;
    }

    const item = chronicle.items[index];
    const player = this.state.players.get(this.client.sessionId);
    if (!player) return;

    const preItemData = ChronicleRollbackService.cloneChronicleItemData(item);
    // Keep confirmed flag on restored item so Undo re-opens Target Selection directly
    preItemData.isConfirmed = true;

    const tx = ChronicleRollbackService.beginTransaction(this.room, { command: "SelectTargetCommand" });
    try {
      if (item._pendingReplacementSelection) {
        const { ReplacementEffectService } = require("../services/ReplacementEffectService");
        const pendingRepl = item._pendingReplacementSelection;
        const controllerPlayer = this.state.players.get(item.controllerId) || player;
        const card = this.room.cardLookup.get(item.cardId);

        if (cancelled) {
          if (!pendingRepl.isOptional) {
            ReplacementEffectService.sendPendingReplacementSelectionPrompt(this.room, item);
            return;
          }
          item._pendingReplacementSelection = null;
          if (!Array.isArray(item._declinedReplacementKeys)) item._declinedReplacementKeys = [];
          if (pendingRepl.key && !item._declinedReplacementKeys.includes(pendingRepl.key)) {
            item._declinedReplacementKeys.push(pendingRepl.key);
          }
          chronicle.priorityPlayerId = item.controllerId;
          const astResult = EffectChronicleService.runWithExecutingItem(this.room, item, () =>
            this.room.abilityResolver.resolve(item, {
              ...(pendingRepl.resumeOptions || {}),
              accepted: true,
              resumingFromReplacement: true,
              declinedReplacementKeys: [...(item._declinedReplacementKeys || [])],
              alreadyReplacedIds: pendingRepl.alreadyReplacedIds || [],
              replacementSnapshots: pendingRepl.accumulatedReplacementSnapshots || [],
              replacementLogEntries: pendingRepl.accumulatedLogEntries || [],
            })
          );
          this._finalizeResolvedAstResult(astResult, {
            chronicle,
            item,
            index,
            card,
            controllerPlayer,
            preItemData,
          });
          return;
        }

        const replEligible = {
          targetType: "card",
          targetZone: pendingRepl.targetZone,
          eligibleCardIds: pendingRepl.eligibleCardIds || [],
          eligiblePiles: [],
          minTargets: pendingRepl.minTargets || 1,
          maxTargets: pendingRepl.maxTargets || 1,
          canCancel: Boolean(pendingRepl.isOptional),
        };
        const replValidation = TargetSelectionService.validateSelection(
          { selectedCardIds, selectedPileId },
          replEligible
        );
        if (!replValidation.valid) {
          logger.warn(`[SelectTargetCommand] Invalid replacement target submitted: ${replValidation.reason}`);
          this.client.send(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
            abilityId: pendingRepl.abilityId || "",
            itemId: item.id,
            sourceCardId: pendingRepl.watcherCardId || item.cardId || "",
            action: pendingRepl.replacementEffects?.[0]?.action || pendingRepl.originalAction || "",
            promptText: pendingRepl.promptText,
            targetType: "card",
            targetZone: pendingRepl.targetZone,
            isPileTarget: false,
            eligibleCardIds: replEligible.eligibleCardIds,
            eligiblePiles: [],
            minTargets: replEligible.minTargets,
            maxTargets: replEligible.maxTargets,
            canCancel: replEligible.canCancel,
            isReplacement: true,
            retryReason: replValidation.reason || "INVALID_TARGET",
            rejectedCardIds: Array.isArray(selectedCardIds) ? selectedCardIds : [],
          });
          return;
        }

        chronicle.priorityPlayerId = item.controllerId;
        const done = ReplacementEffectService.completePendingSelection(
          this.room,
          item,
          selectedCardIds,
          player
        );
        const astResult = EffectChronicleService.runWithExecutingItem(this.room, item, () =>
          this.room.abilityResolver.resolve(item, done.resumeOptions)
        );
        this._finalizeResolvedAstResult(astResult, {
          chronicle,
          item,
          index,
          card,
          controllerPlayer,
          preItemData,
        });
        return;
      }

      if (item._awaitingVisibilityDismiss) {
        if (Array.isArray(item._openedVisibilitySessionIds) && item._openedVisibilitySessionIds.length > 0) {
          CardVisibilityService.closeAbilitySessions(this.room, item._openedVisibilitySessionIds);
          item._openedVisibilitySessionIds = [];
        }
        item._awaitingVisibilityDismiss = false;
        item._visibilityDismissPlayerId = "";
        item._visibilityInspectPayload = null;
        chronicle.priorityPlayerId = item.controllerId;

        const controllerPlayer = this.state.players.get(item.controllerId) || player;
        const card = this.room.cardLookup.get(item.cardId);
        const astResult = EffectChronicleService.runWithExecutingItem(this.room, item, () =>
          this.room.abilityResolver.resolve(item, {
            accepted: true,
            visibilityDismissed: true,
          })
        );
        this._finalizeResolvedAstResult(astResult, {
          chronicle,
          item,
          index,
          card,
          controllerPlayer,
          preItemData,
          skipFallbackLog: true,
        });
        return;
      }

      if (cancelled) {
        if (item._pendingEquipWeaponId) {
          item._pendingEquipWeaponId = "";
        }
        if (Array.isArray(item._openedVisibilitySessionIds) && item._openedVisibilitySessionIds.length > 0) {
          CardVisibilityService.closeAbilitySessions(this.room, item._openedVisibilitySessionIds);
          item._openedVisibilitySessionIds = [];
        }
        const cancelledCard = item?.cardId ? this.room.cardLookup?.get(item.cardId) : null;
        const { targetAbility: cancelledAbility, sortedEffects: cancelledSteps, stepIdx: cancelledStepIdx, currentEffect: cancelledEffect } =
          this._resolveItemStepContext(item, cancelledCard, abilityId);
        const isStepOptional = Boolean(cancelledEffect?.is_optional === true);
        const wasEmptyPileInspect = Boolean(item._inspectedEmptyPile);

        if (isStepOptional || wasEmptyPileInspect) {
          StepDependencyHelper.recordStepOutcome(this.room, item, cancelledStepIdx, false);
        }

        if (item._abilityGroupId && !isStepOptional && !wasEmptyPileInspect) {
          CardVisibilityService.closeGroupSessions(this.room, item._abilityGroupId);
        }
        if (cancelledCard && !isStepOptional && !wasEmptyPileInspect) {
          ChronicleRollbackService.recordCostPaidChange(this.room, cancelledCard.id, cancelledCard._lastCostPaid);
          cancelledCard._lastCostPaid = false;
        }
        if (Array.isArray(item._accumulatedLogs) && item._accumulatedLogs.length > 0) {
          item._accumulatedLogs.forEach((msg) => this.room.broadcastGameLog(msg));
          item._accumulatedLogs = [];
        }

        const hasInlineRemainingSteps =
          (isStepOptional || wasEmptyPileInspect) &&
          cancelledAbility &&
          (typeof item.effectStepIndex !== "number" || item.effectStepIndex < 0) &&
          cancelledStepIdx + 1 < cancelledSteps.length;

        if (hasInlineRemainingSteps) {
          chronicle.priorityPlayerId = item.controllerId;
          if (cancelledCard && isStepOptional && !wasEmptyPileInspect) {
            this.room.broadcastGameLog(`${player.name} declines ${formatCardLink(cancelledCard)}.`);
          }
          item._inspectedEmptyPile = false;
          item._selectedPileId = null;
          item._currentStepIndex = cancelledStepIdx + 1;
          const controllerPlayer = this.state.players.get(item.controllerId) || player;
          const astResult = EffectChronicleService.runWithExecutingItem(this.room, item, () =>
            this.room.abilityResolver.resolve(item, { accepted: true })
          );
          this._finalizeResolvedAstResult(astResult, {
            chronicle,
            item,
            index,
            card: cancelledCard,
            controllerPlayer,
            preItemData,
            skipFallbackLog: true,
          });
          return;
        }

        EffectChronicleService.passItem(this.room, this.client, item.id, {
          _isInteractiveRoot: true,
          preItemData,
          onlyDependentSiblings: isStepOptional,
        });
        if (chronicle.items.length > 0) {
          EffectChronicleService.advanceChronicle(this.room);
        }
        this.executedItem = preItemData;
        this.canUndo = true;
        return;
      }

      // Inspect card ability for targeting rules
      const card = this.room.cardLookup.get(item.cardId);
      if (!card) {
        logger.warn(`[SelectTargetCommand] Card '${item.cardId}' missing.`);
        return;
      }

      const abilities = card.templateId
        ? AbilityLookup.resolveAbilities(card.templateId, {
          actionType: item.actionType,
          inGameType: card.inGameType,
          inGameAlignment: card.inGameAlignment,
          isStarCard: card.IsStarCard,
          card,
        })
        : [];
      const lookupAbilityId = abilityId || item.abilityId || "";
      let targetAbility = (lookupAbilityId && abilities.find((a) => a.ability_id === lookupAbilityId)) || abilities[0];

      if (
        (!targetAbility || !targetAbility.effects || targetAbility.effects.length === 0 || lookupAbilityId === "fallback_band") &&
        card
      ) {
        const { AbilityResolver } = require("../ast/AbilityResolver");
        const fallbackBand = AbilityResolver.getFallbackBandAbility(card);
        if (fallbackBand) {
          targetAbility = fallbackBand;
        }
      }

      if (!targetAbility || !targetAbility.effects || targetAbility.effects.length === 0) {
        logger.warn(`[SelectTargetCommand] Ability not found for card '${card.Name}'.`);
        return;
      }

      const controllerPlayer = this.state.players.get(item.controllerId) || player;
      const sortedEffects = AbilityLookup.getOrderedAbilitySteps(targetAbility);
      const stepIdx = typeof item.effectStepIndex === "number" && item.effectStepIndex >= 0
        ? item.effectStepIndex
        : (typeof item._currentStepIndex === "number" ? item._currentStepIndex : 0);
      const targetEffect = sortedEffects[stepIdx] || sortedEffects[0];

      // Step 2 of `equip`: player selected the target host character for the chosen weapon
      if (item._pendingEquipWeaponId) {
        const { EquipHandler } = require("../ast/handlers/EquipHandler");
        const weaponCard = this.room.cardLookup?.get?.(item._pendingEquipWeaponId);
        if (!weaponCard) {
          item._pendingEquipWeaponId = "";
          logger.warn(`[SelectTargetCommand] Pending equip weapon missing for '${card.Name}'.`);
          return;
        }
        const hostEligible = EquipHandler.buildHostSelectionEligible(
          this.room,
          controllerPlayer,
          weaponCard,
          card,
          targetEffect
        );
        const hostValidation = TargetSelectionService.validateSelection(
          { selectedCardIds, selectedPileId },
          hostEligible
        );
        if (!hostValidation.valid) {
          logger.warn(`[SelectTargetCommand] Invalid equip host submitted: ${hostValidation.reason}`);
          this._repromptInvalidTargetSelection({
            item,
            card,
            targetAbility,
            targetEffect,
            eligible: hostEligible,
            validation: hostValidation,
            rejectedCardIds: Array.isArray(selectedCardIds) ? selectedCardIds : [],
          });
          return;
        }

        chronicle.priorityPlayerId = item.controllerId;
        const weaponId = item._pendingEquipWeaponId;
        const astResult = EffectChronicleService.runWithExecutingItem(this.room, item, () =>
          this.room.abilityResolver.resolve(item, {
            accepted: true,
            targetCardIds: [weaponId],
            hostCardId: selectedCardIds[0],
          })
        );
        this._finalizeResolvedAstResult(astResult, {
          chronicle,
          item,
          index,
          card,
          controllerPlayer,
          preItemData,
        });
        return;
      }

      const targetDef = targetEffect?.target || {};
      const groupId = item._abilityGroupId || "";
      const previousSnapshot =
        item._previousSnapshot ||
        (groupId ? this.room._abilityGroupLastSnapshot?.get(groupId) : null) ||
        null;
      const savedGroupSteps = groupId ? this.room._abilityGroupStepSnapshots?.get(groupId) : null;
      const stepSnapshots = savedGroupSteps
        ? { ...savedGroupSteps, ...(item._stepSnapshots || {}) }
        : (item._stepSnapshots || null);
      let eligible = TargetSelectionService.resolveEligibleTargets(
        this.room,
        controllerPlayer,
        targetDef,
        {
          sourceCard: card,
          actionType: targetEffect?.action,
          effect: targetEffect,
          selectedPileId: item._selectedPileId || undefined,
          previousSnapshot,
          stepSnapshots,
          accumulatedSnapshots: item._accumulatedSnapshots || null,
        }
      );
      if (targetEffect?.action === AST_ACTIONS.NEGATE || targetEffect?.action === AST_ACTIONS.INTERRUPT) {
        const { AbilityControlHelper } = require("../ast/handlers/AbilityControlHelper");
        const ctrlResolved = AbilityControlHelper.resolveTargetRecords(this.room, controllerPlayer, targetEffect, {
          sourceCard: card,
          ability: targetAbility,
          previousSnapshot: item._previousSnapshot || null,
          action: targetEffect.action,
        });
        if (ctrlResolved?.eligible) {
          eligible = ctrlResolved.eligible;
        }
      }
      const validation = TargetSelectionService.validateSelection(
        { selectedCardIds, selectedPileId },
        eligible
      );

      if (!validation.valid) {
        logger.warn(`[SelectTargetCommand] Invalid target submitted: ${validation.reason}`);
        this._repromptInvalidTargetSelection({
          item,
          card,
          targetAbility,
          targetEffect,
          eligible,
          validation,
          rejectedCardIds: Array.isArray(selectedCardIds) ? selectedCardIds : [],
        });
        return;
      }

      // Restore priority to the item's controller before resolving (in case manual_opponent assigned priority to opponent)
      chronicle.priorityPlayerId = item.controllerId;

      // Execute effect via AbilityResolver with validated target options
      const astResult = EffectChronicleService.runWithExecutingItem(this.room, item, () =>
        this.room.abilityResolver.resolve(item, {
          accepted: true,
          targetCardIds: selectedCardIds,
          targetPileId: selectedPileId,
        })
      );

      this._finalizeResolvedAstResult(astResult, {
        chronicle,
        item,
        index,
        card,
        controllerPlayer,
        preItemData,
      });
    } finally {
      this.chronicleTx = ChronicleRollbackService.endTransaction(this.room, tx);
    }
  }

  /**
   * Re-dispatches the authoritative target selection prompt to the submitting client
   * when an invalid target selection is rejected, preventing client/bot deadlocks.
   *
   * @private
   */
  _repromptInvalidTargetSelection({
    item,
    card,
    targetAbility,
    targetEffect,
    eligible,
    validation,
    rejectedCardIds,
  }) {
    if (!this.client || typeof this.client.send !== "function" || !eligible) return;

    const isStepOptional = Boolean(targetEffect?.is_optional === true);
    const allowOptionalCancel = !item?._abilityGroupId || item.effectStepIndex === 0 || isStepOptional;
    const canCancelSelection = Boolean(
      eligible.canCancel ||
      isStepOptional ||
      ((targetAbility?.is_optional || item?.isOptional) && allowOptionalCancel)
    );
    const hasSearchedPiles = Array.isArray(eligible.searchedPiles) && eligible.searchedPiles.length > 0;
    const hasContextCards = Array.isArray(eligible.contextCardIds) && eligible.contextCardIds.length > 0;
    let pileCards;
    if (hasContextCards && eligible.targetType === "card") {
      pileCards = CardVisibilityService.serializeCardsByIds(this.room, eligible.contextCardIds);
    } else if ((eligible.isPileTarget || hasSearchedPiles) && eligible.targetType === "card") {
      pileCards = this.room.abilityResolver?._collectAuthoritativePileCards?.(eligible.searchedPiles);
    }

    this.client.send(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
      abilityId: targetAbility?.ability_id || item?.abilityId || "",
      itemId: item?.id || "",
      sourceCardId: card?.id || item?.cardId || "",
      action: targetEffect?.action || "",
      promptText: item?.description || targetEffect?.prompt || "",
      targetType: eligible.targetType,
      targetZone: eligible.targetZone,
      isPileTarget: Boolean(eligible.isPileTarget),
      searchedPiles: eligible.searchedPiles,
      pileCards,
      eligibleCardIds: eligible.eligibleCardIds,
      eligiblePiles: eligible.eligiblePiles,
      minTargets: eligible.minTargets,
      maxTargets: eligible.maxTargets,
      canCancel: canCancelSelection,
      retryReason: validation?.reason || "INVALID_TARGET",
      rejectedCardIds,
    });
  }

  /**
   * Completes Chronicle state transitions, logging, Undo registration, and advancement
   * after an interactive target selection or visibility dismiss resumes AbilityResolver.
   *
   * @private
   */
  _finalizeResolvedAstResult(astResult, { chronicle, item, index, card, controllerPlayer, preItemData, skipFallbackLog = false }) {
    if (
      astResult &&
      (astResult.awaitingSpecialInitiative ||
        astResult.awaitingConfirmation ||
        astResult.awaitingTargetSelection)
    ) {
      logger.info(`[SelectTargetCommand] Item '${item.title}' is awaiting further response.`);
      ChronicleRollbackService.recordItemMutation(this.room, { itemData: preItemData });
      this.executedItem = preItemData;
      this.canUndo = true;
      return;
    }

    if (astResult && astResult.handled) {
      if (astResult.logEntries && astResult.logEntries.length > 0) {
        astResult.logEntries.forEach((msg) => this.room.broadcastGameLog(msg));
      } else if (!skipFallbackLog) {
        this.room.broadcastGameLog(`${controllerPlayer.name} resolves ${formatCardLink(card)}.`);
      }

      const resultSummary = EffectChronicleService.buildResultSummary(astResult, CHRONICLE_STATUS.COMPLETED, item);
      const historyRec = ChronicleHistoryService.recordHistory(
        chronicle,
        item,
        CHRONICLE_STATUS.COMPLETED,
        resultSummary
      );
      EffectChronicleService.removeItemById(chronicle, item.id, index);

      ChronicleRollbackService.recordResolution(this.room, {
        itemData: preItemData,
        historyItemId: historyRec?.id || item.id,
        snapshots: astResult?.snapshots || [],
        wasInteractiveRoot: true,
        action: astResult?.snapshots?.[0]?.action || item.actionType,
        targetCardIds: EffectChronicleService.extractTargetCardIds(astResult?.snapshots),
        ability: astResult?.ability || null,
        isStarAbility: Boolean(astResult?.isStarAbility),
      });

      InterruptFrameService.onItemsSettled(this.room, [item.id]);
      EffectChronicleService.advanceChronicle(this.room);

      this.executedItem = preItemData;
      this.canUndo = true;
      return;
    }

    if (astResult && !astResult.handled) {
      logger.warn(
        `[SelectTargetCommand] AbilityResolver did not handle item '${item?.title}' (${item?.abilityId}): reason=${astResult.reason || "UNKNOWN"} error=${astResult.error || ""}`
      );
    }
  }

  /**
   * Resolves the AST ability, ordered steps, current step index, and effect for a Chronicle item.
   *
   * @private
   */
  _resolveItemStepContext(item, card, abilityId) {
    if (!card?.templateId) {
      return { targetAbility: null, sortedEffects: [], stepIdx: 0, currentEffect: null };
    }
    const abilities = AbilityLookup.resolveAbilities(card.templateId, {
      actionType: item.actionType,
      inGameType: card.inGameType,
      inGameAlignment: card.inGameAlignment,
      isStarCard: card.IsStarCard,
      card,
    });
    const lookupId = abilityId || item.abilityId;
    const targetAbility = (lookupId && abilities.find((a) => a.ability_id === lookupId)) || abilities[0] || null;
    const sortedEffects = targetAbility ? AbilityLookup.getOrderedAbilitySteps(targetAbility) : [];
    const stepIdx = typeof item.effectStepIndex === "number" && item.effectStepIndex >= 0
      ? item.effectStepIndex
      : (typeof item._currentStepIndex === "number" ? item._currentStepIndex : 0);
    return {
      targetAbility,
      sortedEffects,
      stepIdx,
      currentEffect: sortedEffects[stepIdx] || sortedEffects[0] || null,
    };
  }

  undo() {
    if (this._undone || !this.executedItem || !this.chronicleTx) return;
    this._undone = true;

    const player = this.state.players.get(this.client.sessionId);
    if (!player) return;

    const { reversedMovements, extraDetails } = ChronicleRollbackService.rollbackTransaction(
      this.room,
      this.chronicleTx,
      player,
      { reprompt: true }
    );

    const sourceCard = this.room.cardLookup?.get(this.executedItem.cardId);
    const source = sourceCard || this.executedItem.title;
    const logMsg = formatChronicleUndoLog(player.name, source, reversedMovements, extraDetails);
    this.room.broadcastGameLog(logMsg);
  }
}

module.exports = { SelectTargetCommand };

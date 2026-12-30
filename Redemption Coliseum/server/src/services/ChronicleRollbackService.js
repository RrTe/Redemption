// server/src/services/ChronicleRollbackService.js
const { ChronicleItem } = require("../state/EffectChronicleState");
const { CHRONICLE_STATUS } = require("../../../shared/effectChronicleConstants");
const { AST_MESSAGES } = require("../../../shared/astConstants");
const { EffectMutationReverser } = require("../ast/EffectMutationReverser");
const { ChronicleHistoryService } = require("./ChronicleHistoryService");
const { ActionTelegraphService } = require("./ActionTelegraphService");
const { BattleService } = require("./BattleService");
const { replaceArraySchemaOrder } = require("./cardService");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const { BattleEntryTracker } = require("../../../shared/rules/BattleEntryTracker");
const { AbilityExecutionLedger } = require("./AbilityExecutionLedger");
const logger = require("../utils/logger");

/**
 * Orchestrates transactional Undo rollbacks across the Effect Chronicle,
 * AST effect handlers, Special Initiative windows, and orphaned battle cleanups,
 * and maintains a phase-scoped registry of resolved effects for future Negate/Interrupt support.
 */
class ChronicleRollbackService {
  /**
   * Begins a nesting-safe undo transaction on the room.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {object} [meta={}] Optional metadata describing the transaction source.
   * @returns {object} Transaction context.
   */
  static beginTransaction(room, meta = {}) {
    if (!room) return null;
    if (!Array.isArray(room._undoTxStack)) {
      room._undoTxStack = [];
    }

    const battle = room.state?.battle;
    const preBattleState = battle
      ? {
          rescueAttemptOccurred: Boolean(battle.rescueAttemptOccurred),
          blockOccurred: Boolean(battle.blockOccurred),
          rescueAlreadySucceeded: Boolean(battle.rescueAlreadySucceeded),
          lastBattleCardPlayerId: room.state?.lastBattleCardPlayerId || "",
          initiativeOverridePlayerId: battle.initiativeOverridePlayerId || "",
          specialInitiativePlayerId: battle.specialInitiativePlayerId || "",
          consecutivePasses: Number(battle.consecutivePasses || 0),
        }
      : null;

    const chronicle = room.state?.effectChronicle;
    const preChronicleState = chronicle
      ? {
          priorityPlayerId: chronicle.priorityPlayerId || "",
          isResolving: Boolean(chronicle.isResolving),
        }
      : null;

    const preBattleEntryMeta = BattleEntryTracker.snapshotBattleMeta(room.state);

    const tx = {
      id: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      meta,
      preBattleState,
      preBattleEntryMeta,
      preChronicleState,
      entries: [],
    };
    room._undoTxStack.push(tx);
    return tx;
  }

  /**
   * Ends an open undo transaction, merging entries into any enclosing outer transaction.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {object} tx Transaction returned by `beginTransaction`.
   * @returns {object | null} Completed transaction.
   */
  static endTransaction(room, tx) {
    if (!room || !tx || !Array.isArray(room._undoTxStack)) return tx || null;
    const idx = room._undoTxStack.lastIndexOf(tx);
    if (idx !== -1) {
      room._undoTxStack.splice(idx, 1);
    }
    if (room._undoTxStack.length > 0 && tx.entries.length > 0) {
      const parentTx = room._undoTxStack[room._undoTxStack.length - 1];
      parentTx.entries.push(...tx.entries);
    }
    return tx;
  }

  /**
   * Returns the currently active innermost transaction on the room, if any.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @returns {object | null} Active transaction or null.
   */
  static getActiveTransaction(room) {
    if (!room || !Array.isArray(room._undoTxStack) || room._undoTxStack.length === 0) {
      return null;
    }
    return room._undoTxStack[room._undoTxStack.length - 1];
  }

  /**
   * Deeply clones a ChronicleItem including transient runtime execution state.
   *
   * @param {object} item Source ChronicleItem.
   * @returns {object | null} Plain serializable clone.
   */
  static cloneChronicleItemData(item) {
    if (!item) return null;
    const psi = item.pendingSpecialInitiative
      ? {
          ...item.pendingSpecialInitiative,
          targetCardIds: Array.isArray(item.pendingSpecialInitiative.targetCardIds)
            ? [...item.pendingSpecialInitiative.targetCardIds]
            : undefined,
          options: item.pendingSpecialInitiative.options
            ? { ...item.pendingSpecialInitiative.options }
            : {},
        }
      : null;

    return {
      id: item.id || "",
      cardId: item.cardId || "",
      templateId: item.templateId || "",
      controllerId: item.controllerId || "",
      actionType: item.actionType || "",
      title: item.title || "",
      description: item.description || "",
      effectLabel: item.effectLabel || "",
      resultSummary: item.resultSummary || "",
      effectStepIndex: typeof item.effectStepIndex === "number" ? item.effectStepIndex : -1,
      status: item.status || CHRONICLE_STATUS.PENDING,
      order: typeof item.order === "number" ? item.order : 1,
      abilityId: item.abilityId || "",
      isOptional: Boolean(item.isOptional),
      _choiceGroup: item._choiceGroup || "",
      _abilityGroupId: item._abilityGroupId || "",
      _activationStep: typeof item._activationStep === "number" ? item._activationStep : 0,
      _sourceKind: item._sourceKind || "",
      _currentStepIndex: typeof item._currentStepIndex === "number" ? item._currentStepIndex : 0,
      _previousSnapshot: item._previousSnapshot || null,
      _accumulatedSnapshots: Array.isArray(item._accumulatedSnapshots) ? [...item._accumulatedSnapshots] : [],
      _accumulatedLogs: Array.isArray(item._accumulatedLogs) ? [...item._accumulatedLogs] : [],
      _stepSnapshots: item._stepSnapshots && typeof item._stepSnapshots === "object" ? { ...item._stepSnapshots } : {},
      _openedVisibilitySessionIds: Array.isArray(item._openedVisibilitySessionIds)
        ? [...item._openedVisibilitySessionIds]
        : [],
      _awaitingVisibilityDismiss: Boolean(item._awaitingVisibilityDismiss),
      _visibilityInspectPayload: item._visibilityInspectPayload
        ? JSON.parse(JSON.stringify(item._visibilityInspectPayload))
        : null,
      _verifiedEmptyOpponentHand: Boolean(item._verifiedEmptyOpponentHand),
      _revealedOpponentHandOwnerIds: Array.isArray(item._revealedOpponentHandOwnerIds)
        ? [...item._revealedOpponentHandOwnerIds]
        : [],
      _pendingEquipWeaponId: item._pendingEquipWeaponId || "",
      _stepOutcomes: item._stepOutcomes ? { ...item._stepOutcomes } : null,
      _stepOptionalDecisions: item._stepOptionalDecisions
        ? JSON.parse(JSON.stringify(item._stepOptionalDecisions))
        : null,
      _pendingStepOptional: item._pendingStepOptional ? { ...item._pendingStepOptional } : null,
      _inspectedOpponentReserve: Boolean(item._inspectedOpponentReserve),
      _selectedPileId: item._selectedPileId || "",
      _inspectedEmptyPile: Boolean(item._inspectedEmptyPile),
      isConfirmed: Boolean(item.isConfirmed),
      isDeclared: Boolean(item.isDeclared),
      pendingSpecialInitiative: psi,
      _pendingReplacement: item._pendingReplacement
        ? {
            ...item._pendingReplacement,
            resumeOptions: item._pendingReplacement.resumeOptions
              ? { ...item._pendingReplacement.resumeOptions }
              : {},
          }
        : null,
      _pendingReplacementSelection: item._pendingReplacementSelection
        ? {
            ...item._pendingReplacementSelection,
            eligibleCardIds: Array.isArray(item._pendingReplacementSelection.eligibleCardIds)
              ? [...item._pendingReplacementSelection.eligibleCardIds]
              : [],
            alreadyReplacedIds: Array.isArray(item._pendingReplacementSelection.alreadyReplacedIds)
              ? [...item._pendingReplacementSelection.alreadyReplacedIds]
              : [],
            accumulatedReplacementSnapshots: Array.isArray(item._pendingReplacementSelection.accumulatedReplacementSnapshots)
              ? [...item._pendingReplacementSelection.accumulatedReplacementSnapshots]
              : [],
            accumulatedLogEntries: Array.isArray(item._pendingReplacementSelection.accumulatedLogEntries)
              ? [...item._pendingReplacementSelection.accumulatedLogEntries]
              : [],
            visitedKeys: Array.isArray(item._pendingReplacementSelection.visitedKeys)
              ? [...item._pendingReplacementSelection.visitedKeys]
              : [],
            resumeOptions: item._pendingReplacementSelection.resumeOptions
              ? { ...item._pendingReplacementSelection.resumeOptions }
              : {},
          }
        : null,
      _acceptedReplacementKeys: Array.isArray(item._acceptedReplacementKeys)
        ? [...item._acceptedReplacementKeys]
        : null,
      _declinedReplacementKeys: Array.isArray(item._declinedReplacementKeys)
        ? [...item._declinedReplacementKeys]
        : null,
    };
  }

  /**
   * Reconstructs a ChronicleItem Schema instance with restored transient metadata.
   *
   * @param {object} data Cloned item descriptor.
   * @returns {ChronicleItem} Restored Schema instance.
   */
  static buildChronicleItem(data) {
    const item = new ChronicleItem({
      id: data.id,
      cardId: data.cardId,
      templateId: data.templateId,
      controllerId: data.controllerId,
      actionType: data.actionType,
      title: data.title,
      description: data.description,
      effectLabel: data.effectLabel,
      resultSummary: "",
      effectStepIndex: data.effectStepIndex,
      status: CHRONICLE_STATUS.PENDING,
      order: data.order || 1,
      abilityId: data.abilityId,
      isOptional: data.isOptional,
    });
    if (data._choiceGroup) item._choiceGroup = data._choiceGroup;
    if (data._abilityGroupId) item._abilityGroupId = data._abilityGroupId;
    if (typeof data._activationStep === "number" && data._activationStep > 0) {
      item._activationStep = data._activationStep;
    }
    if (data._sourceKind) item._sourceKind = data._sourceKind;
    if (typeof data._currentStepIndex === "number" && data._currentStepIndex > 0) {
      item._currentStepIndex = data._currentStepIndex;
    }
    if (data._previousSnapshot) item._previousSnapshot = data._previousSnapshot;
    if (Array.isArray(data._accumulatedSnapshots) && data._accumulatedSnapshots.length > 0) {
      item._accumulatedSnapshots = [...data._accumulatedSnapshots];
    }
    if (Array.isArray(data._accumulatedLogs) && data._accumulatedLogs.length > 0) {
      item._accumulatedLogs = [...data._accumulatedLogs];
    }
    if (data._stepSnapshots && typeof data._stepSnapshots === "object" && Object.keys(data._stepSnapshots).length > 0) {
      item._stepSnapshots = { ...data._stepSnapshots };
    }
    if (Array.isArray(data._openedVisibilitySessionIds) && data._openedVisibilitySessionIds.length > 0) {
      item._openedVisibilitySessionIds = [...data._openedVisibilitySessionIds];
    }
    if (data._awaitingVisibilityDismiss) item._awaitingVisibilityDismiss = true;
    if (data._visibilityInspectPayload) {
      item._visibilityInspectPayload = JSON.parse(JSON.stringify(data._visibilityInspectPayload));
    }
    if (data._verifiedEmptyOpponentHand) item._verifiedEmptyOpponentHand = true;
    if (Array.isArray(data._revealedOpponentHandOwnerIds) && data._revealedOpponentHandOwnerIds.length > 0) {
      item._revealedOpponentHandOwnerIds = [...data._revealedOpponentHandOwnerIds];
    }
    if (data._pendingEquipWeaponId) item._pendingEquipWeaponId = data._pendingEquipWeaponId;
    if (data._stepOutcomes) item._stepOutcomes = { ...data._stepOutcomes };
    if (data._stepOptionalDecisions) {
      item._stepOptionalDecisions = JSON.parse(JSON.stringify(data._stepOptionalDecisions));
    }
    if (data._pendingStepOptional) item._pendingStepOptional = { ...data._pendingStepOptional };
    if (data._inspectedOpponentReserve) item._inspectedOpponentReserve = true;
    if (data._selectedPileId) item._selectedPileId = data._selectedPileId;
    if (data._inspectedEmptyPile) item._inspectedEmptyPile = true;
    if (data.isConfirmed) item.isConfirmed = true;
    if (data.isDeclared) item.isDeclared = true;
    if (data.pendingSpecialInitiative) {
      item.pendingSpecialInitiative = { ...data.pendingSpecialInitiative };
    }
    if (data._pendingReplacement) {
      item._pendingReplacement = {
        ...data._pendingReplacement,
        resumeOptions: data._pendingReplacement.resumeOptions
          ? { ...data._pendingReplacement.resumeOptions }
          : {},
      };
    }
    if (data._pendingReplacementSelection) {
      item._pendingReplacementSelection = {
        ...data._pendingReplacementSelection,
        eligibleCardIds: Array.isArray(data._pendingReplacementSelection.eligibleCardIds)
          ? [...data._pendingReplacementSelection.eligibleCardIds]
          : [],
        alreadyReplacedIds: Array.isArray(data._pendingReplacementSelection.alreadyReplacedIds)
          ? [...data._pendingReplacementSelection.alreadyReplacedIds]
          : [],
        accumulatedReplacementSnapshots: Array.isArray(data._pendingReplacementSelection.accumulatedReplacementSnapshots)
          ? [...data._pendingReplacementSelection.accumulatedReplacementSnapshots]
          : [],
        accumulatedLogEntries: Array.isArray(data._pendingReplacementSelection.accumulatedLogEntries)
          ? [...data._pendingReplacementSelection.accumulatedLogEntries]
          : [],
        visitedKeys: Array.isArray(data._pendingReplacementSelection.visitedKeys)
          ? [...data._pendingReplacementSelection.visitedKeys]
          : [],
        resumeOptions: data._pendingReplacementSelection.resumeOptions
          ? { ...data._pendingReplacementSelection.resumeOptions }
          : {},
      };
    }
    if (Array.isArray(data._acceptedReplacementKeys)) {
      item._acceptedReplacementKeys = [...data._acceptedReplacementKeys];
    }
    if (Array.isArray(data._declinedReplacementKeys)) {
      item._declinedReplacementKeys = [...data._declinedReplacementKeys];
    }
    return item;
  }

  static recordEnqueue(room, itemIds) {
    const tx = this.getActiveTransaction(room);
    if (!tx || !Array.isArray(itemIds) || itemIds.length === 0) return;
    tx.entries.push({ type: "ENQUEUE_ITEMS", itemIds: [...itemIds] });
  }

  static recordResolution(room, entry) {
    if (!room || !entry || !entry.itemData) return;

    // Register resolved effect snapshots in phase registry for future Negate/Interrupt support
    if (!room._phaseResolvedEffects) {
      room._phaseResolvedEffects = new Map();
    }
    if (entry.itemData.id) {
      room._phaseResolvedEffects.set(entry.itemData.id, {
        itemId: entry.itemData.id,
        cardId: entry.itemData.cardId,
        abilityId: entry.itemData.abilityId,
        effectStepIndex: entry.itemData.effectStepIndex,
        action: entry.action || "",
        snapshots: Array.isArray(entry.snapshots) ? [...entry.snapshots] : [],
        targetCardIds: Array.isArray(entry.targetCardIds) ? [...entry.targetCardIds] : [],
        resolvedAt: Date.now(),
      });
    }

    if (!entry.skipLedger && Array.isArray(entry.snapshots) && entry.snapshots.length > 0) {
      AbilityExecutionLedger.recordExecution(room, {
        chronicleItemId: entry.itemData.id || "",
        stepGroupKey: entry.itemData.effectStepIndex >= 0 ? String(entry.itemData.effectStepIndex) : "",
        cardId: entry.itemData.cardId || "",
        templateId: entry.itemData.templateId || "",
        abilityId: entry.itemData.abilityId || entry.ability?.ability_id || "",
        ability: entry.ability || null,
        controllerId: entry.itemData.controllerId || "",
        isStarAbility: Boolean(entry.isStarAbility),
        snapshots: entry.snapshots,
      });
    }

    const tx = this.getActiveTransaction(room);
    if (tx) {
      tx.entries.push({ type: "RESOLVE_ITEM", ...entry });
    }
  }

  static recordItemMutation(room, entry) {
    const tx = this.getActiveTransaction(room);
    if (!tx || !entry || !entry.itemData) return;
    tx.entries.push({ type: "ITEM_MUTATION", ...entry });
  }

  static recordOrphanedDiscard(room, move) {
    const tx = this.getActiveTransaction(room);
    if (!tx || !move) return;
    tx.entries.push({ type: "ORPHANED_DISCARD", move });
  }

  static recordConsumeSi(room, entry) {
    const tx = this.getActiveTransaction(room);
    if (!tx || !entry || !entry.itemData) return;
    tx.entries.push({ type: "CONSUME_SI", ...entry });
  }

  static recordPartialSnapshot(room, snapshot) {
    const tx = this.getActiveTransaction(room);
    if (!tx || !snapshot) return;
    tx.entries.push({ type: "PARTIAL_SNAPSHOT", snapshot });
  }

  static recordCostPaidChange(room, cardId, prevValue) {
    const tx = this.getActiveTransaction(room);
    if (!tx || !cardId) return;
    tx.entries.push({ type: "COST_PAID_CHANGE", cardId, prevValue: Boolean(prevValue) });
  }

  static recordAbilityActivation(room, activationId) {
    const tx = this.getActiveTransaction(room);
    if (!tx || !activationId) return;
    tx.entries.push({ type: "ABILITY_ACTIVATION", activationId });
  }

  static recordBattleEntry(room, entryId) {
    const tx = this.getActiveTransaction(room);
    if (!tx || !entryId) return;
    tx.entries.push({ type: "BATTLE_ENTRY", entryId });
  }

  static recordLedgerMutation(room, delta) {
    const tx = this.getActiveTransaction(room);
    if (!tx || !delta) return;
    tx.entries.push({ type: "LEDGER_MUTATION", delta });
  }

  static recordFrameMutation(room, delta) {
    const tx = this.getActiveTransaction(room);
    if (!tx || !delta) return;
    tx.entries.push({ type: "FRAME_MUTATION", delta });
  }

  static recordSuppressionMutation(room, delta) {
    const tx = this.getActiveTransaction(room);
    if (!tx || !delta) return;
    tx.entries.push({ type: "SUPPRESSION_MUTATION", delta });
  }

  static recordTriggerMutation(room, delta) {
    const tx = this.getActiveTransaction(room);
    if (!tx || !delta) return;
    tx.entries.push({ type: "TRIGGER_MUTATION", delta });
  }

  static recordBattleEntryActivation(room, delta) {
    const tx = this.getActiveTransaction(room);
    if (!tx || !delta) return;
    tx.entries.push({ type: "BATTLE_ENTRY_ACTIVATION", delta });
  }

  static recordSiMutation(room, delta) {
    const tx = this.getActiveTransaction(room);
    if (!tx || !delta) return;
    tx.entries.push({ type: "SI_MUTATION", delta });
  }

  /**
   * Clears the phase-scoped resolved effect registry on phase transitions.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   */
  static purgePhaseRegistry(room) {
    if (room?._phaseResolvedEffects instanceof Map) {
      room._phaseResolvedEffects.clear();
    }
    AbilityExecutionLedger.advancePhase(room);
    const { InterruptFrameService } = require("./InterruptFrameService");
    InterruptFrameService.clearFrames(room);
    const { NegateSuppressionService } = require("./NegateSuppressionService");
    NegateSuppressionService.onPhaseEnd(room);
    const { TriggeredEffectService } = require("./TriggeredEffectService");
    TriggeredEffectService.clearPending(room);
  }

  /**
   * Rolls back all mutations, chronicle queue changes, history records, battle flags,
   * and client prompts recorded within a transaction in strict reverse order.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {object} tx Completed transaction context.
   * @param {object} [actingPlayer] Acting player performing Undo.
   * @param {object} [options={}] Rollback flags (`restoreBattleState`, `recalculateBattle`, `reprompt`).
   * @returns {{ reversedMovements: Array<object>, extraDetails: string[] }} Reversal summary.
   */
  static rollbackTransaction(room, tx, actingPlayer = null, options = {}) {
    if (!room || !tx) {
      return { reversedMovements: [], extraDetails: [] };
    }

    // Close stale interactive prompts/targeting overlays and clear telegraph arrows
    if (typeof room.broadcast === "function") {
      room.broadcast(AST_MESSAGES.CANCEL_INTERACTION, { reason: "undo" });
    }
    ActionTelegraphService.clear(room);

    const chronicle = room.state?.effectChronicle;
    const enqueuedIdsInTx = this._collectTxGeneratedIds(tx.entries);
    const reversedMovements = [];
    const extraDetails = [];
    let battlefieldAffected = false;

    for (let i = tx.entries.length - 1; i >= 0; i--) {
      const entry = tx.entries[i];
      if (!entry) continue;

      switch (entry.type) {
        case "PARTIAL_SNAPSHOT": {
          const res = EffectMutationReverser.revertSnapshot(room, entry.snapshot, actingPlayer, { isUndo: true });
          reversedMovements.push(...res.reversedMovements);
          extraDetails.push(...res.extraDetails);
          if (res.battlefieldAffected) battlefieldAffected = true;
          break;
        }

        case "ORPHANED_DISCARD": {
          const res = EffectMutationReverser.revertSnapshot(
            room,
            { movedCards: [entry.move] },
            actingPlayer,
            { isUndo: true }
          );
          reversedMovements.push(...res.reversedMovements);
          if (res.battlefieldAffected) battlefieldAffected = true;
          break;
        }

        case "COST_PAID_CHANGE": {
          const card = room.cardLookup?.get(entry.cardId);
          if (card) card._lastCostPaid = Boolean(entry.prevValue);
          break;
        }

        case "ABILITY_ACTIVATION": {
          AbilityActivationTracker.refundActivation(room, {
            activationId: entry.activationId,
            reason: "undo",
          });
          try {
            const { ManualAbilityService } = require("./ManualAbilityService");
            ManualAbilityService.syncByActivationId(room, entry.activationId);
          } catch (_e) {}
          break;
        }

        case "BATTLE_ENTRY": {
          BattleEntryTracker.undoBattleEntry(room.state, entry.entryId, room.cardLookup);
          battlefieldAffected = true;
          break;
        }

        case "LEDGER_MUTATION": {
          AbilityExecutionLedger.applyUndoDelta(room, entry.delta);
          break;
        }

        case "FRAME_MUTATION": {
          const { InterruptFrameService } = require("./InterruptFrameService");
          InterruptFrameService.applyUndoDelta(room, entry.delta);
          break;
        }

        case "SUPPRESSION_MUTATION": {
          const { NegateSuppressionService } = require("./NegateSuppressionService");
          NegateSuppressionService.applyUndoDelta(room, entry.delta);
          break;
        }

        case "TRIGGER_MUTATION": {
          const { TriggeredEffectService } = require("./TriggeredEffectService");
          TriggeredEffectService.applyUndoDelta(room, entry.delta);
          break;
        }

        case "BATTLE_ENTRY_ACTIVATION": {
          const { BattleActivationOrderService } = require("./BattleActivationOrderService");
          BattleActivationOrderService.applyUndoDelta(room, entry.delta);
          break;
        }

        case "SI_MUTATION": {
          const { SpecialInitiativeRuleHelper } = require("./SpecialInitiativeRuleHelper");
          SpecialInitiativeRuleHelper.applyUndoDelta(room, entry.delta);
          break;
        }

        case "ITEM_MUTATION": {
          this._rollbackItemMutation(room, chronicle, entry);
          break;
        }

        case "RESOLVE_ITEM": {
          const res = EffectMutationReverser.revertSnapshots(room, entry.snapshots, actingPlayer, { isUndo: true });
          reversedMovements.push(...res.reversedMovements);
          extraDetails.push(...res.extraDetails);
          if (res.battlefieldAffected) battlefieldAffected = true;

          // Re-apply reverted non-control abilities (including sibling steps & deep chain effects)
          // when undoing a Negate or Interrupt resolution, skipping pure control records whose
          // downstream state is already rolled back by reactivatedSnapshots and ledger/suppression/SI deltas.
          if (res.reactivateExecIds?.length > 0) {
            const { AbilityControlHelper } = require("../ast/handlers/AbilityControlHelper");
            const uniqueIds = Array.from(new Set(res.reactivateExecIds));
            const restoreIds = uniqueIds.filter((eid) => {
              const rec = AbilityExecutionLedger.getById(room, eid);
              return rec && !rec.steps?.every((st) => st.action === "negate" || st.action === "interrupt");
            });
            if (restoreIds.length > 0) {
              const reactRes = AbilityControlHelper.reactivateRecords(room, restoreIds, {
                onlyRevertedSteps: false,
                skipSpecialInitiative: true,
                preserveExactTargets: true,
                skipControlSteps: true,
                skipUndo: true,
              });
              if (reactRes.battlefieldAffected) battlefieldAffected = true;
            }
          }

          this._rollbackResolvedItem(room, chronicle, entry, enqueuedIdsInTx);
          break;
        }

        case "ENQUEUE_ITEMS": {
          for (const id of entry.itemIds || []) {
            this._removeChronicleItemById(chronicle, id);
            ChronicleHistoryService.removeHistoryById(chronicle, id);
            room._phaseResolvedEffects?.delete(id);
            if (room._pendingSpecialInitiativeItem?.id === id) {
              room._pendingSpecialInitiativeItem = null;
            }
          }
          break;
        }

        case "CONSUME_SI": {
          ChronicleHistoryService.removeHistoryById(chronicle, entry.historyItemId || entry.itemData.id);
          room._phaseResolvedEffects?.delete(entry.itemData.id);
          const restored = this._prependChronicleItem(chronicle, entry.itemData);
          if (restored) {
            room._pendingSpecialInitiativeItem = restored;
          }
          room._activeSpecialInitiativeContext = null;
          if (room.state?.battle) {
            room.state.battle.specialInitiativePlayerId =
              entry.prevSpecialInitiativePlayerId ||
              entry.itemData.pendingSpecialInitiative?.targetOwnerId ||
              "";
          }
          break;
        }

        default:
          logger.warn(`[ChronicleRollbackService] Unknown tx entry type '${entry.type}'.`);
      }
    }

    if (options.restoreBattleState !== false && room.state?.battle && tx.preBattleState) {
      room.state.battle.rescueAttemptOccurred = tx.preBattleState.rescueAttemptOccurred;
      room.state.battle.blockOccurred = tx.preBattleState.blockOccurred;
      room.state.battle.rescueAlreadySucceeded = Boolean(tx.preBattleState.rescueAlreadySucceeded);
      room.state.lastBattleCardPlayerId = tx.preBattleState.lastBattleCardPlayerId;
      room.state.battle.initiativeOverridePlayerId = tx.preBattleState.initiativeOverridePlayerId;
      room.state.battle.specialInitiativePlayerId = tx.preBattleState.specialInitiativePlayerId;
      room.state.battle.consecutivePasses = Number(tx.preBattleState.consecutivePasses || 0);
      if (!room.state.battle.specialInitiativePlayerId) {
        room._pendingSpecialInitiativeItem = null;
      }
    }
    if (options.restoreBattleState !== false && tx.preBattleEntryMeta) {
      BattleEntryTracker.restoreBattleMeta(room.state, tx.preBattleEntryMeta);
    }

    if ((battlefieldAffected || options.recalculateBattle) && !options.skipBattleRecalc) {
      BattleService.recalculate(room);
    }

    if (chronicle) {
      chronicle.items.forEach((it, idx) => {
        it.order = idx + 1;
      });
      chronicle.isResolving = chronicle.items.length > 0;
      if (chronicle.items.length === 0) {
        chronicle.priorityPlayerId = "";
        room._activeBattleActivationStep = 0;
        room._executingChronicleItemId = "";
      } else {
        const head = chronicle.items[0];
        chronicle.priorityPlayerId =
          head.pendingSpecialInitiative?.targetOwnerId ||
          head.controllerId ||
          tx.preChronicleState?.priorityPlayerId ||
          "";
      }

      if (chronicle.items.length > 0 && options.reprompt !== false && room.abilityResolver?.repromptItem) {
        room.abilityResolver.repromptItem(chronicle.items[0]);
      }
    }

    return { reversedMovements, extraDetails };
  }

  /** @private */
  static _collectTxGeneratedIds(entries) {
    const ids = new Set();
    for (const entry of entries || []) {
      if (entry?.type === "ENQUEUE_ITEMS") {
        for (const id of entry.itemIds || []) ids.add(id);
      } else if (Array.isArray(entry?.insertedSiblingIds)) {
        for (const id of entry.insertedSiblingIds) ids.add(id);
      }
    }
    return ids;
  }

  /** @private */
  static _rollbackItemMutation(room, chronicle, entry) {
    if (!chronicle) return;
    for (const sibId of entry.insertedSiblingIds || []) {
      this._removeChronicleItemById(chronicle, sibId);
    }
    this._removeChronicleItemById(chronicle, entry.itemData.id);
    const restored = this._prependChronicleItem(chronicle, entry.itemData);
    if (!entry.itemData.pendingSpecialInitiative && room.state?.battle?.specialInitiativePlayerId) {
      room.state.battle.specialInitiativePlayerId = "";
      if (room._pendingSpecialInitiativeItem?.id === entry.itemData.id) {
        room._pendingSpecialInitiativeItem = null;
      }
    } else if (entry.itemData.pendingSpecialInitiative && restored) {
      room._pendingSpecialInitiativeItem = restored;
    }
  }

  /** @private */
  static _rollbackResolvedItem(room, chronicle, entry, enqueuedIdsInTx) {
    const itemData = entry.itemData;
    if (chronicle) {
      ChronicleHistoryService.removeHistoryById(chronicle, entry.historyItemId || itemData.id);
    }
    room._phaseResolvedEffects?.delete(itemData.id);

    for (const sibId of entry.insertedSiblingIds || []) {
      this._removeChronicleItemById(chronicle, sibId);
      ChronicleHistoryService.removeHistoryById(chronicle, sibId);
      room._phaseResolvedEffects?.delete(sibId);
    }

    if (itemData._abilityGroupId && (itemData.effectStepIndex <= 0 || itemData.effectStepIndex === -1)) {
      room._abilityGroupLastSnapshot?.delete(itemData._abilityGroupId);
      room._abilityGroupStepSnapshots?.delete(itemData._abilityGroupId);
      room._abilityGroupMovedAny?.delete(itemData._abilityGroupId);
      room._abilityGroupStepOutcomes?.delete(itemData._abilityGroupId);
    } else if (
      itemData._abilityGroupId &&
      typeof itemData.effectStepIndex === "number" &&
      itemData.effectStepIndex > 0
    ) {
      if (room._abilityGroupStepOutcomes?.has(itemData._abilityGroupId)) {
        delete room._abilityGroupStepOutcomes.get(itemData._abilityGroupId)[itemData.effectStepIndex];
      }
      const groupStepMap = room._abilityGroupStepSnapshots?.get(itemData._abilityGroupId);
      if (groupStepMap && typeof groupStepMap === "object") {
        const minStepNum = itemData.effectStepIndex + 1;
        for (const key of Object.keys(groupStepMap)) {
          if (Number(key) >= minStepNum) {
            delete groupStepMap[key];
          }
        }
        const remainingSteps = Object.keys(groupStepMap)
          .map(Number)
          .filter((n) => Number.isFinite(n))
          .sort((a, b) => b - a);
        if (remainingSteps.length > 0) {
          room._abilityGroupLastSnapshot?.set(itemData._abilityGroupId, groupStepMap[remainingSteps[0]]);
        } else {
          room._abilityGroupLastSnapshot?.delete(itemData._abilityGroupId);
          room._abilityGroupStepSnapshots?.delete(itemData._abilityGroupId);
        }
      }
    }

    if (Array.isArray(entry.removedSiblingItems) && entry.removedSiblingItems.length > 0) {
      for (let s = entry.removedSiblingItems.length - 1; s >= 0; s--) {
        const sibData = entry.removedSiblingItems[s];
        ChronicleHistoryService.removeHistoryById(chronicle, sibData.id);
        room._phaseResolvedEffects?.delete(sibData.id);
        this._prependChronicleItem(chronicle, sibData);
      }
    }

    if (entry.wasInteractiveRoot || !enqueuedIdsInTx.has(itemData.id)) {
      this._prependChronicleItem(chronicle, itemData);
    }
  }

  /** @private */
  static _removeChronicleItemById(chronicle, itemId) {
    if (!chronicle || !chronicle.items || !itemId) return;
    for (let i = chronicle.items.length - 1; i >= 0; i--) {
      if (chronicle.items[i]?.id === itemId) {
        chronicle.items.splice(i, 1);
      }
    }
  }

  /** @private */
  static _prependChronicleItem(chronicle, itemData) {
    if (!chronicle || !chronicle.items || !itemData) return null;
    const existing = chronicle.items.find((i) => i.id === itemData.id);
    if (existing) return existing;

    const restored = this.buildChronicleItem(itemData);
    if (typeof chronicle.items.clear === "function") {
      replaceArraySchemaOrder(chronicle.items, [restored, ...Array.from(chronicle.items)]);
    } else {
      chronicle.items.unshift(restored);
    }
    return restored;
  }
}

module.exports = { ChronicleRollbackService };

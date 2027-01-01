// server/src/services/EffectChronicleService.js
const { ChronicleItem } = require("../state/EffectChronicleState");
const { CHRONICLE_STATUS } = require("../../../shared/effectChronicleConstants");
const { AST_DEPENDENCIES } = require("../../../shared/astConstants");
const { ActionType } = require("../../../shared/actions");
const { DRAW_STEPS, PHASES } = require("../../../shared/phases");
const { ZONES } = require("../../../shared/zones");
const { ProtectionService } = require("../../../shared/rules/ProtectionService");
const { BattleService } = require("./BattleService");
const { ChronicleHistoryService } = require("./ChronicleHistoryService");
const { ChronicleRollbackService } = require("./ChronicleRollbackService");
const { InterruptFrameService } = require("./InterruptFrameService");
const { CardVisibilityService } = require("./CardVisibilityService");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { EffectLabelFormatter } = require("../ast/EffectLabelFormatter");
const { replaceArraySchemaOrder } = require("./cardService");
const GameLogService = require("./GameLogService");
const { formatCardLink } = require("../utils/gameLogFormatter");
const logger = require("../utils/logger");

/**
 * Service orchestrating the lifecycle and resolution of items in the Effect Chronicle.
 * Fully decoupled from specific phase engines via completion callbacks.
 */
class EffectChronicleService {
  static _nextItemSeq = 0;

  /**
   * Enqueues cards or per-effect ability descriptors into the Effect Chronicle.
   * @param {import('../rooms/GameRoom').GameRoom} room
   * @param {Array<object>} cards
   * @param {string} controllerId
   * @param {string} actionType
   * @param {object} [options]
   * @param {(room: any) => void} [options.onComplete]
   */
  static enqueueCards(room, cards, controllerId, actionType, options = {}) {
    if (!room.state.effectChronicle) {
      logger.error("[EffectChronicleService] room.state.effectChronicle is missing.");
      return;
    }

    const chronicle = room.state.effectChronicle;
    ChronicleHistoryService.syncPhaseMeta(room);
    if (typeof options.onComplete === "function") {
      room._chronicleOnComplete = options.onComplete;
    } else if (!options.preserveOnComplete && !chronicle.isResolving && chronicle.items.length === 0) {
      room._chronicleOnComplete = null;
    }

    const enqueuedIds = [];
    if (Array.isArray(cards)) {
      cards.forEach((entry, index) => {
        const card = entry?.card || entry;
        const resolvedAbilityId =
          entry?.abilityId !== undefined ? entry.abilityId : (card.abilityId || options.abilityId || "");
        const resolvedOptional =
          entry?.isOptional !== undefined ? entry.isOptional : (card.isOptional || options.isOptional || false);
        const resolvedDescription =
          entry?.description !== undefined ? entry.description : (card.SpecialAbility || card.specialAbility || "");
        const resolvedEffectLabel =
          entry?.effectLabel !== undefined ? entry.effectLabel : (options.effectLabel || "");
        const resolvedStepIdx =
          typeof entry?.effectStepIndex === "number"
            ? entry.effectStepIndex
            : (typeof options.effectStepIndex === "number" ? options.effectStepIndex : -1);
        const resolvedTemplateId =
          entry?.templateId !== undefined ? entry.templateId : (card.templateId || "");
        const seq = ++this._nextItemSeq;

        const item = new ChronicleItem({
          id: `chronicle_${Date.now()}_${seq}_${index}_${card.id || "card"}`,
          cardId: card.id || "",
          templateId: resolvedTemplateId,
          controllerId: entry?.controllerId || controllerId,
          actionType: entry?.actionType || actionType || "",
          title: card.Name || card.name || "Card",
          description: resolvedDescription,
          effectLabel: resolvedEffectLabel,
          resultSummary: entry?.resultSummary || "",
          effectStepIndex: resolvedStepIdx,
          status: CHRONICLE_STATUS.PENDING,
          order: chronicle.items.length + 1,
          abilityId: resolvedAbilityId,
          isOptional: Boolean(resolvedOptional),
        });
        if (entry?.choiceGroup) {
          item._choiceGroup = entry.choiceGroup;
        }
        if (entry?.abilityGroupId) {
          item._abilityGroupId = entry.abilityGroupId;
        }
        if (typeof entry?.activationStep === "number" && entry.activationStep > 0) {
          item._activationStep = entry.activationStep;
        }
        if (entry?.sourceKind) {
          item._sourceKind = entry.sourceKind;
        }
        if (options.isDeclared || options.accepted || actionType === ActionType.ACTIVATE_STAR_ABILITY) {
          item.isConfirmed = true;
          item.isDeclared = true;
        }
        chronicle.items.push(item);
        enqueuedIds.push(item.id);
      });
    }

    if (enqueuedIds.length > 0) {
      if (options.prepend && chronicle.items.length > enqueuedIds.length) {
        const current = Array.from(chronicle.items);
        const addedCount = enqueuedIds.length;
        const addedItems = current.splice(current.length - addedCount, addedCount);
        const reordered = [...addedItems, ...current];
        if (typeof chronicle.items.clear === "function") {
          replaceArraySchemaOrder(chronicle.items, reordered);
        } else {
          chronicle.items.splice(0, chronicle.items.length, ...reordered);
        }
        this._reindexOrders(chronicle);
      } else if (options.orderByActivationStep && chronicle.items.length > enqueuedIds.length) {
        const { BattleActivationOrderService } = require("./BattleActivationOrderService");
        const current = Array.from(chronicle.items);
        const addedCount = enqueuedIds.length;
        const addedItems = current.splice(current.length - addedCount, addedCount);
        const activeHeadId = room._executingChronicleItemId || "";
        const headLocked = Boolean(activeHeadId && current[0]?.id === activeHeadId);
        let lockCount = 0;
        if (headLocked) {
          lockCount = 1;
          const headGroupId = current[0]?._abilityGroupId || "";
          if (headGroupId) {
            while (lockCount < current.length && current[lockCount]?._abilityGroupId === headGroupId) {
              lockCount++;
            }
          }
        }
        const reordered = lockCount > 0
          ? [
              ...current.slice(0, lockCount),
              ...BattleActivationOrderService.mergeOrderedChronicleItems(
                current.slice(lockCount),
                addedItems,
                Number(room._activeBattleActivationStep || 0)
              ),
            ]
          : BattleActivationOrderService.mergeOrderedChronicleItems(
              current,
              addedItems,
              Number(room._activeBattleActivationStep || 0)
            );
        if (typeof chronicle.items.clear === "function") {
          replaceArraySchemaOrder(chronicle.items, reordered);
        } else {
          chronicle.items.splice(0, chronicle.items.length, ...reordered);
        }
        this._reindexOrders(chronicle);
      }
      ChronicleRollbackService.recordEnqueue(room, enqueuedIds);
      InterruptFrameService.trackEnqueuedItems(room, enqueuedIds);
    }

    const isFirstActive =
      Boolean(options.prepend) ||
      !chronicle.isResolving ||
      chronicle.items.length === (cards?.length || 0);
    const firstControllerId = chronicle.items[0]?.controllerId || controllerId;
    if (isFirstActive) chronicle.priorityPlayerId = firstControllerId;
    chronicle.isResolving = chronicle.items.length > 0;

    const player = room.state.players.get(controllerId);
    logger.info(`[EffectChronicleService] Enqueued ${cards?.length || 0} items for '${player?.name || "Player"}' (${controllerId}).`);

    if ((options.autoExecute || options.autoExecuteSupported) && chronicle.items.length > 0 && isFirstActive) {
      const client = room.clients?.find((c) => c.sessionId === firstControllerId) || { sessionId: firstControllerId };
      this.executeItem(room, client, chronicle.items[0].id, { ...options, _isInteractiveRoot: false });
    }
  }

  /**
   * Runs a resolver callback while locking `room._executingChronicleItemId` and
   * `room._activeBattleActivationStep` so nested battle entries merge after the active item.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {object} item Chronicle item currently resolving.
   * @param {() => any} fn Resolver callback.
   * @returns {any} Callback return value.
   */
  static runWithExecutingItem(room, item, fn) {
    if (!room || typeof fn !== "function") {
      return typeof fn === "function" ? fn() : undefined;
    }
    const prevExecutingItemId = room._executingChronicleItemId || "";
    const prevActivationStep = Number(room._activeBattleActivationStep || 0);
    room._executingChronicleItemId = item?.id || "";
    if (typeof item?._activationStep === "number" && item._activationStep > 0) {
      room._activeBattleActivationStep = item._activationStep;
    }
    try {
      return fn();
    } finally {
      room._executingChronicleItemId = prevExecutingItemId;
      room._activeBattleActivationStep = prevActivationStep;
    }
  }

  /**
   * Removes a ChronicleItem by its live ID (falling back to `fallbackIndex` only if ID is absent)
   * so nested queue insertions during resolution never splice the wrong item.
   *
   * @param {object} chronicle EffectChronicleState instance.
   * @param {string} itemId ID of item to remove.
   * @param {number} [fallbackIndex=-1] Fallback index if item has no ID.
   * @returns {number} Removed index, or -1 if not found.
   */
  static removeItemById(chronicle, itemId, fallbackIndex = -1) {
    if (!chronicle?.items) return -1;
    const liveIndex = itemId
      ? chronicle.items.findIndex((i) => i && i.id === itemId)
      : fallbackIndex;
    if (liveIndex !== -1) {
      chronicle.items.splice(liveIndex, 1);
      this._reindexOrders(chronicle);
    }
    return liveIndex;
  }

  /**
   * Resolves/executes an item in the chronicle.
   * @param {import('../rooms/GameRoom').GameRoom} room
   * @param {import('colyseus').Client} client
   * @param {string} [itemId]
   * @param {object} [options]
   * @returns {object | null}
   */
  static executeItem(room, client, itemId, options = {}) {
    const chronicle = room.state.effectChronicle;
    if (!chronicle || chronicle.items.length === 0) return null;

    if (client.sessionId !== chronicle.priorityPlayerId) {
      logger.warn(`[EffectChronicleService] Client '${client.sessionId}' attempted execute without priority.`);
      return null;
    }

    const index = itemId ? chronicle.items.findIndex(i => i.id === itemId) : 0;
    if (index === -1) return null;

    const item = chronicle.items[index];
    const preItemData = ChronicleRollbackService.cloneChronicleItemData(item);
    if (item?.cardId) {
      if (!(room._chroniclePlayedCardIds instanceof Set)) room._chroniclePlayedCardIds = new Set();
      room._chroniclePlayedCardIds.add(item.cardId);
    }
    const player = room.state.players.get(client.sessionId);
    const playerName = player ? player.name : "Player";
    const abilityText = item.description ? `: "${item.description}"` : "";
    const sourceCard = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    const sourceTitle = sourceCard ? formatCardLink(sourceCard) : item.title;

    // REG L1948-1949 / 5th Ed: Enhancement in battle without a usable character cannot resolve
    const isOrphanedBattleEnhancement = Boolean(
      sourceCard &&
      sourceCard.zone === ZONES.BATTLEFIELD &&
      ProtectionService._isEnhancementCard(sourceCard) &&
      ProtectionService._resolveUsingCharacters(sourceCard, { room }).length === 0
    );

    // ✨ AST Special Abilities Engine Execution Hook
    let astResult = null;
    this.runWithExecutingItem(room, item, () => {
      if (isOrphanedBattleEnhancement) {
        astResult = {
          handled: false,
          reason: "NO_USABLE_CHARACTER_IN_BATTLE",
          logEntries: [`${sourceTitle} cannot resolve (no usable character in battle) and is discarded.`],
        };
        BattleService.discardEnhancementFromBattle(room, sourceCard);
        BattleService.recalculate(room);
      } else if (room.abilityResolver && typeof room.abilityResolver.resolve === "function") {
        astResult = room.abilityResolver.resolve(item, options);
      }
    });

    if (astResult && (astResult.awaitingTargetSelection || astResult.awaitingConfirmation || astResult.awaitingSpecialInitiative)) {
      return {
        item,
        astResult,
        index,
        awaitingTargetSelection: Boolean(astResult.awaitingTargetSelection),
        awaitingConfirmation: Boolean(astResult.awaitingConfirmation),
        awaitingSpecialInitiative: Boolean(astResult.awaitingSpecialInitiative),
      };
    }

    const isTerminalUnresolvedAst = Boolean(
      astResult &&
      (astResult.reason === "CONDITIONS_UNMET" ||
        astResult.limitReached ||
        astResult.reason === "ACTIVATION_LIMIT_REACHED" ||
        astResult.suppressed ||
        astResult.reason === "SUPPRESSED" ||
        astResult.noValidTargets ||
        astResult.reason === "NO_VALID_TARGETS" ||
        astResult.reason === "NO_USABLE_CHARACTER_IN_BATTLE")
    );

    // Fast-Track guard: in draw sequence without autoExecute, unsupported cards stay as pending visual notes
    if (
      options.autoExecuteSupported &&
      !options.autoExecute &&
      !isTerminalUnresolvedAst &&
      (!astResult || !astResult.handled)
    ) {
      return { item, astResult, index, unhandled: true };
    }

    if (astResult && astResult.skippedByDependency) {
      logger.debug(`[EffectChronicleService] Skipping '${item.title}' (${item.abilityId || "default"}): step dependency unmet.`);
    } else if (astResult && astResult.handled) {
      if (astResult.logEntries && astResult.logEntries.length > 0) {
        astResult.logEntries.forEach(msg => this._log(room, msg));
      } else {
        this._log(room, `${playerName} executes ${sourceTitle}${abilityText}.`);
      }
    } else if (astResult?.reason === "CONDITIONS_UNMET") {
      logger.debug(`[EffectChronicleService] Skipping '${item.title}' (${item.abilityId || "default"}): conditions no longer met.`);
    } else if (astResult?.limitReached || astResult?.reason === "ACTIVATION_LIMIT_REACHED") {
      logger.debug(`[EffectChronicleService] Skipping '${item.title}' (${item.abilityId || "default"}): activation limit reached.`);
      if (astResult.logEntries?.length) {
        astResult.logEntries.forEach(msg => this._log(room, msg));
      }
    } else if (astResult?.suppressed || astResult?.reason === "SUPPRESSED") {
      logger.debug(`[EffectChronicleService] Skipping '${item.title}' (${item.abilityId || "default"}): suppressed by ongoing negate.`);
      if (astResult.logEntries?.length) {
        astResult.logEntries.forEach(msg => this._log(room, msg));
      }
    } else if (astResult?.noValidTargets || astResult?.reason === "NO_VALID_TARGETS") {
      logger.debug(`[EffectChronicleService] Skipping '${item.title}' (${item.abilityId || "default"}): no valid targets.`);
      if (astResult.logEntries?.length) {
        astResult.logEntries.forEach(msg => this._log(room, msg));
      }
    } else {
      // Graceful Fallback: transparent chronicle log
      this._log(room, `${playerName} executes ${sourceTitle}${abilityText}.`);
    }

    const historyStatus =
      astResult?.skippedByDependency ||
      astResult?.stepDeclined ||
      astResult?.reason === "CONDITIONS_UNMET" ||
      astResult?.limitReached ||
      astResult?.reason === "ACTIVATION_LIMIT_REACHED" ||
      astResult?.suppressed ||
      astResult?.reason === "SUPPRESSED" ||
      astResult?.noValidTargets ||
      astResult?.reason === "NO_VALID_TARGETS" ||
      astResult?.reason === "NO_USABLE_CHARACTER_IN_BATTLE"
        ? CHRONICLE_STATUS.PASSED
        : CHRONICLE_STATUS.COMPLETED;
    const resultSummary = this.buildResultSummary(astResult, historyStatus, item);
    const historyRec = ChronicleHistoryService.recordHistory(chronicle, item, historyStatus, resultSummary);
    if (
      historyStatus === CHRONICLE_STATUS.COMPLETED &&
      room.state?.currentPhase === PHASES.BATTLE &&
      room.state?.battle
    ) {
      room.state.battle.consecutivePasses = 0;
    }
    this.removeItemById(chronicle, item.id, index);

    let removedSiblingItems = [];
    if (item._abilityGroupId) {
      if (astResult?.reason === "CONDITIONS_UNMET" || astResult?.reason === "NO_USABLE_CHARACTER_IN_BATTLE") {
        removedSiblingItems = this.skipSiblingGroupItems(
          room,
          chronicle,
          item._abilityGroupId,
          "Skipped (condition unmet)"
        );
      } else if (astResult?.limitReached || astResult?.reason === "ACTIVATION_LIMIT_REACHED") {
        removedSiblingItems = this.skipSiblingGroupItems(
          room,
          chronicle,
          item._abilityGroupId,
          "Skipped (activation limit reached)"
        );
      } else if (astResult?.noValidTargets) {
        removedSiblingItems = this.skipSiblingGroupItems(
          room,
          chronicle,
          item._abilityGroupId,
          "Skipped (no cost/target)",
          true
        );
        // Preserve optional confirmation on the first remaining independent step (e.g. per-territory controller -> opponent)
        if (item.isOptional && !item.isConfirmed) {
          const nextSibling = chronicle.items.find(
            (sib) => sib && sib._abilityGroupId === item._abilityGroupId
          );
          if (nextSibling) {
            nextSibling.isOptional = true;
          }
        }
      }
    }

    ChronicleRollbackService.recordResolution(room, {
      itemData: preItemData,
      historyItemId: historyRec?.id || item.id,
      snapshots: astResult?.snapshots || [],
      wasInteractiveRoot: Boolean(options._isInteractiveRoot),
      removedSiblingItems,
      action: astResult?.snapshots?.[0]?.action || item.actionType,
      targetCardIds: this.extractTargetCardIds(astResult?.snapshots),
      ability: astResult?.ability || null,
      isStarAbility: Boolean(astResult?.isStarAbility),
    });

    InterruptFrameService.onItemsSettled(room, [
      item.id,
      ...removedSiblingItems.map((s) => s?.id).filter(Boolean),
    ]);

    if (chronicle.items.length === 0) {
      this.finishChronicle(room);
    } else if (chronicle.items[0]?.pendingSpecialInitiative) {
      this._pauseForPendingSpecialInitiative(room, chronicle, chronicle.items[0]);
    } else if (options.autoExecute || options.autoExecuteSupported) {
      const nextItem = chronicle.items[0];
      chronicle.priorityPlayerId = nextItem.controllerId;
      const nextClient = room.clients?.find(c => c.sessionId === nextItem.controllerId) || { sessionId: nextItem.controllerId };
      const resumeOpts = this._consumeResumeTargetOptions(nextItem);
      this.executeItem(room, nextClient, nextItem.id, { ...options, ...resumeOpts, _isInteractiveRoot: false });
    }

    return { item, astResult, index };
  }

  /**
   * Skips/passes on a single item in the chronicle.
   * @param {import('../rooms/GameRoom').GameRoom} room
   * @param {import('colyseus').Client} client
   * @param {string} [itemId]
   * @param {object} [options={}]
   */
  static passItem(room, client, itemId, options = {}) {
    const chronicle = room.state.effectChronicle;
    if (!chronicle || chronicle.items.length === 0) return;

    if (client.sessionId !== chronicle.priorityPlayerId) {
      logger.warn(`[EffectChronicleService] Client '${client.sessionId}' attempted pass without priority.`);
      return;
    }

    const index = itemId ? chronicle.items.findIndex(i => i.id === itemId) : 0;
    if (index === -1) return;

    const item = chronicle.items[index];
    if (item?.cardId) {
      if (!(room._chroniclePlayedCardIds instanceof Set)) room._chroniclePlayedCardIds = new Set();
      room._chroniclePlayedCardIds.add(item.cardId);
    }
    const preItemData = options.preItemData || ChronicleRollbackService.cloneChronicleItemData(item);
    const player = room.state.players.get(client.sessionId);
    const playerName = player ? player.name : "Player";
    const sourceCard = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    const sourceTitle = sourceCard ? formatCardLink(sourceCard) : item.title;

    this._log(room, `${playerName} passes on ${sourceTitle}.`);
    const historyRec = ChronicleHistoryService.recordHistory(chronicle, item, CHRONICLE_STATUS.PASSED, "Passed");
    this.removeItemById(chronicle, item.id, index);

    let removedSiblingItems = [];
    if (item._abilityGroupId && options.skipGroupSiblings !== false) {
      removedSiblingItems = this.skipSiblingGroupItems(
        room,
        chronicle,
        item._abilityGroupId,
        "Passed",
        Boolean(options.onlyDependentSiblings)
      );
    }

    ChronicleRollbackService.recordResolution(room, {
      itemData: preItemData,
      historyItemId: historyRec?.id || item.id,
      snapshots: [],
      wasInteractiveRoot: Boolean(options._isInteractiveRoot),
      removedSiblingItems,
      action: item.actionType,
      targetCardIds: [],
    });

    InterruptFrameService.onItemsSettled(room, [
      item.id,
      ...removedSiblingItems.map((s) => s?.id).filter(Boolean),
    ]);

    if (chronicle.items.length === 0) {
      this.finishChronicle(room);
    } else {
      const nextItem = chronicle.items[0];
      chronicle.priorityPlayerId = nextItem.controllerId;
    }
  }

  /**
   * Passes on all remaining items for the priority player.
   * @param {import('../rooms/GameRoom').GameRoom} room
   * @param {import('colyseus').Client} client
   * @param {object} [options={}]
   */
  static passAllItems(room, client, options = {}) {
    const chronicle = room.state.effectChronicle;
    if (!chronicle || chronicle.items.length === 0) return;

    if (client.sessionId !== chronicle.priorityPlayerId) {
      logger.warn(`[EffectChronicleService] Client '${client.sessionId}' attempted passAll without priority.`);
      return;
    }

    const player = room.state.players.get(client.sessionId);
    const playerName = player ? player.name : "Player";

    this._log(
      room,
      `${playerName} passes on all remaining Chronicle effects.`
    );

    const itemsCopy = Array.from(chronicle.items);
    itemsCopy.forEach((it) => {
      if (it?.cardId) {
        if (!(room._chroniclePlayedCardIds instanceof Set)) room._chroniclePlayedCardIds = new Set();
        room._chroniclePlayedCardIds.add(it.cardId);
      }
      const preItemData = ChronicleRollbackService.cloneChronicleItemData(it);
      const historyRec = ChronicleHistoryService.recordHistory(chronicle, it, CHRONICLE_STATUS.PASSED, "Passed");
      ChronicleRollbackService.recordResolution(room, {
        itemData: preItemData,
        historyItemId: historyRec?.id || it.id,
        snapshots: [],
        wasInteractiveRoot: Boolean(options._isInteractiveRoot),
        action: it.actionType,
        targetCardIds: [],
      });
    });

    chronicle.items.splice(0, chronicle.items.length);
    InterruptFrameService.onItemsSettled(room, itemsCopy.map((it) => it?.id).filter(Boolean));
    this.finishChronicle(room);
  }

  /**
   * Expands a resolved choice_group item into per-effect-step items when the chosen ability
   * contains multiple effects, updating the active item to step 0 and inserting remaining steps after it.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room
   * @param {import('../state/EffectChronicleState').EffectChronicleState} chronicle
   * @param {number} itemIndex
   * @param {object} chosenAbility
   * @param {object} card
   * @returns {{ groupId: string, insertedSiblingIds: string[] }}
   */
  static expandChoiceItemSteps(room, chronicle, itemIndex, chosenAbility, card) {
    const item = chronicle?.items?.[itemIndex];
    if (!item || !chosenAbility) {
      return { groupId: "", insertedSiblingIds: [] };
    }

    const groupId = item._abilityGroupId || `grp_${Date.now()}_${++this._nextItemSeq}`;
    item.abilityId = chosenAbility.ability_id || item.abilityId;
    item._abilityGroupId = groupId;

    if (card && (item._activationStep > 0 || card.zone === ZONES.BATTLEFIELD)) {
      const { BattleActivationOrderService } = require("./BattleActivationOrderService");
      const { BattleCharacterClassifier } = require("./BattleCharacterClassifier");
      const isChar = BattleCharacterClassifier.isHero(card) || BattleCharacterClassifier.isEvilCharacter(card);
      if (isChar || item._sourceKind === "weapon" || item._sourceKind === "gained") {
        item._activationStep = BattleActivationOrderService.classifyAbilityStep(
          chosenAbility,
          card,
          item._sourceKind || "written"
        );
      }
    }

    const sortedEffects = AbilityLookup.getOrderedAbilitySteps(chosenAbility);

    if (sortedEffects.length === 0) {
      return { groupId, insertedSiblingIds: [] };
    }

    item.effectStepIndex = 0;
    item.effectLabel = EffectLabelFormatter.formatSingleEffectLabel(sortedEffects[0], card);

    const insertedSiblingIds = [];
    if (sortedEffects.length > 1) {
      const newSiblings = [];
      for (let s = 1; s < sortedEffects.length; s++) {
        const seq = ++this._nextItemSeq;
        const stepIsOptional = Boolean(sortedEffects[s]?.is_optional === true);
        const sib = new ChronicleItem({
          id: `chronicle_${Date.now()}_${seq}_${s}_${item.cardId || "card"}`,
          cardId: item.cardId,
          templateId: item.templateId || card?.templateId || "",
          controllerId: item.controllerId,
          actionType: item.actionType,
          title: item.title,
          description: item.description,
          effectLabel: EffectLabelFormatter.formatSingleEffectLabel(sortedEffects[s], card),
          resultSummary: "",
          effectStepIndex: s,
          status: CHRONICLE_STATUS.PENDING,
          order: itemIndex + 1 + s,
          abilityId: chosenAbility.ability_id || "",
          isOptional: stepIsOptional,
        });
        sib._abilityGroupId = groupId;
        if (typeof item._activationStep === "number" && item._activationStep > 0) {
          sib._activationStep = item._activationStep;
        }
        if (item._sourceKind) {
          sib._sourceKind = item._sourceKind;
        }
        if (!stepIsOptional) {
          sib.isConfirmed = true;
        }
        newSiblings.push(sib);
        insertedSiblingIds.push(sib.id);
      }

      if (typeof chronicle.items.clear === "function") {
        const current = Array.from(chronicle.items);
        current.splice(itemIndex + 1, 0, ...newSiblings);
        replaceArraySchemaOrder(chronicle.items, current);
      } else {
        chronicle.items.splice(itemIndex + 1, 0, ...newSiblings);
      }
      this._reindexOrders(chronicle);
    }

    if (insertedSiblingIds.length > 0) {
      InterruptFrameService.trackEnqueuedItems(room, insertedSiblingIds);
    }

    return { groupId, insertedSiblingIds };
  }

  /**
   * Removes pending sibling items belonging to `_abilityGroupId` when step 0 is declined, cancelled, or failed.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room
   * @param {import('../state/EffectChronicleState').EffectChronicleState} chronicle
   * @param {string} groupId
   * @param {string} [reasonSummary="Skipped"]
   * @param {boolean} [onlyDependent=false] If true, skip only chained_target or cost-dependent siblings.
   * @returns {Array<object>} Cloned item descriptors of removed siblings (for Undo restoration).
   */
  static skipSiblingGroupItems(room, chronicle, groupId, reasonSummary = "Skipped", onlyDependent = false) {
    if (!chronicle || !chronicle.items || !groupId) return [];
    const removedSiblingItems = [];

    for (let i = 0; i < chronicle.items.length; i++) {
      const sib = chronicle.items[i];
      if (!sib || sib._abilityGroupId !== groupId) continue;

      if (onlyDependent && !this._isDependentStep(room, sib)) {
        continue;
      }

      removedSiblingItems.push(ChronicleRollbackService.cloneChronicleItemData(sib));
      ChronicleHistoryService.recordHistory(chronicle, sib, CHRONICLE_STATUS.PASSED, reasonSummary);
      chronicle.items.splice(i, 1);
      i--;
    }

    if (removedSiblingItems.length > 0) {
      this._reindexOrders(chronicle);
    }
    const remainingGroupItem = chronicle.items.some((it) => it && it._abilityGroupId === groupId);
    if (!remainingGroupItem) {
      CardVisibilityService.closeGroupSessions(room, groupId);
    }
    return removedSiblingItems;
  }

  /**
   * Builds a clean plain-text result summary for Phase History display.
   *
   * @param {object | null} astResult Resolver result object.
   * @param {string} status Recorded history status.
   * @param {object} [item] Source ChronicleItem.
   * @returns {string} Clean summary without card-link markup.
   */
  static buildResultSummary(astResult, status, item = null) {
    if (astResult?.skippedByDependency) {
      return "Skipped";
    }
    if (astResult?.stepDeclined) {
      return "Declined";
    }
    if (astResult?.reason === "CONDITIONS_UNMET") {
      return "Skipped (condition unmet)";
    }
    if (astResult?.limitReached || astResult?.reason === "ACTIVATION_LIMIT_REACHED") {
      return "Skipped (activation limit reached)";
    }
    if (status === CHRONICLE_STATUS.PASSED) {
      return "Passed";
    }
    if (Array.isArray(astResult?.logEntries) && astResult.logEntries.length > 0) {
      const clean = EffectLabelFormatter.stripCardLinks(astResult.logEntries.join(" "));
      if (clean) return clean;
    }
    if (item?.effectLabel) {
      return "Resolved";
    }
    return "Executed";
  }

  /**
   * Extracts target card IDs touched across a sequence of execution snapshots.
   *
   * @param {Array<object>} [snapshots=[]] Mutation snapshots.
   * @returns {string[]} Deduplicated target card IDs.
   */
  static extractTargetCardIds(snapshots = []) {
    if (!Array.isArray(snapshots) || snapshots.length === 0) return [];
    const ids = new Set();
    for (const snap of snapshots) {
      for (const m of snap?.movedCards || []) if (m?.cardId) ids.add(m.cardId);
      for (const d of snap?.discardedCards || []) if (d?.cardId) ids.add(d.cardId);
      for (const mod of snap?.modifications || []) if (mod?.cardId) ids.add(mod.cardId);
      for (const imm of snap?.immunityChanges || []) if (imm?.cardId) ids.add(imm.cardId);
      for (const sa of snap?.setAsideChanges || []) if (sa?.cardId) ids.add(sa.cardId);
      for (const ch of snap?.convertChanges || []) if (ch?.cardId) ids.add(ch.cardId);
      for (const cid of snap?.revealedCardIds || []) if (cid) ids.add(cid);
      for (const cid of snap?.lookedCardIds || []) if (cid) ids.add(cid);
    }
    return Array.from(ids);
  }

  /** @private */
  static _isDependentStep(room, sib) {
    const card = sib?.cardId ? room?.cardLookup?.get(sib.cardId) : null;
    if (!card?.templateId || typeof sib.effectStepIndex !== "number" || sib.effectStepIndex < 0) {
      return false;
    }
    const abilities = AbilityLookup.resolveAbilities(card.templateId, {
      actionType: sib.actionType,
      inGameType: card.inGameType,
      inGameAlignment: card.inGameAlignment,
    });
    const ab = (sib.abilityId && abilities.find((a) => a.ability_id === sib.abilityId)) || abilities[0];
    if (!ab) return false;
    const sorted = AbilityLookup.getOrderedAbilitySteps(ab);
    const stepEffect = sorted[sib.effectStepIndex];
    if (!stepEffect) return false;
    if (stepEffect.target?.selection_mode === "chained_target") return true;
    const dep = String(stepEffect.dependency || "").toLowerCase().trim();
    if (dep === AST_DEPENDENCIES.OTHERWISE || dep === AST_DEPENDENCIES.IF_YOU_CANNOT) return false;
    if (dep === AST_DEPENDENCIES.IF_PREVIOUS_SUCCESSFUL || dep === AST_DEPENDENCIES.IF_YOU_DO) return true;
    if (dep === AST_DEPENDENCIES.ALWAYS) {
      return Array.isArray(ab.costs) && ab.costs.length > 0 && !stepEffect._isCostStep;
    }
    return Array.isArray(ab.costs) && ab.costs.length > 0;
  }

  /**
   * Emits game log via room helper or fallback service.
   * @param {import('../rooms/GameRoom').GameRoom} room
   * @param {string} text
   * @private
   */
  static _log(room, text) {
    if (typeof room.broadcastGameLog === "function") {
      room.broadcastGameLog(text);
    } else {
      GameLogService.broadcastGameLog(room, text);
    }
  }

  /**
   * Finalizes chronicle resolution and triggers the registered completion callback.
   * @param {import('../rooms/GameRoom').GameRoom} room
   */
  static finishChronicle(room) {
    CardVisibilityService.closeAllGroupSessions(room);
    InterruptFrameService.pruneStalePendingItems(room);
    InterruptFrameService.drainReadyFrames(room);
    const { TriggeredEffectService } = require("./TriggeredEffectService");
    if (room._pendingTriggeredEffects?.length > 0) {
      room._activeBattleActivationStep = 9;
    }
    if (TriggeredEffectService.flushPendingTriggers(room)) {
      return;
    }
    room._activeBattleActivationStep = 0;
    room._executingChronicleItemId = "";
    this._autoDiscardCompletedCards(room);
    const chronicle = room.state.effectChronicle;
    if (chronicle) {
      chronicle.priorityPlayerId = "";
      chronicle.isResolving = false;
    }

    const onComplete = room._chronicleOnComplete;
    room._chronicleOnComplete = null;

    if (typeof onComplete === "function") {
      logger.info("[EffectChronicleService] Chronicle empty, invoking onComplete callback.");
      onComplete(room);
    }
  }

  /**
   * REG v11.1.0 p. 103 & p. 125 (Standard mode only):
   * Automatically discards played Dominants (in Territory or Battlefield) and
   * Territory-class Enhancements (in Territory) once their Chronicle resolution
   * completes, unless they remain in play via place/equip/hold or an active ongoing effect.
   * Recorded via ChronicleRollbackService.recordOrphanedDiscard for seamless Undo.
   *
   * @private
   */
  static _autoDiscardCompletedCards(room) {
    if (!room?.state) return;
    const playedIds = room._chroniclePlayedCardIds instanceof Set
      ? Array.from(room._chroniclePlayedCardIds)
      : [];
    if (room._chroniclePlayedCardIds instanceof Set) {
      room._chroniclePlayedCardIds.clear();
    }
    const isArena = Boolean(room.state.isArenaMode ?? room.state.isSandboxMode);
    if (isArena || playedIds.length === 0) return;

    const { BattleCharacterClassifier } = require("./BattleCharacterClassifier");
    const { TerritoryPlayTriggerService } = require("./TerritoryPlayTriggerService");
    const { NegateSuppressionService } = require("./NegateSuppressionService");
    const { AbilityExecutionLedger, EXECUTION_STATUS } = require("./AbilityExecutionLedger");
    const { SpecialTargetingRules } = require("../ast/SpecialTargetingRules");
    const { MoveCardSnapshotHelper } = require("../commands/MoveCardSnapshotHelper");
    const { moveCard, getZoneCollection } = require("./cardService");

    const activeSuppressions = NegateSuppressionService.getActiveSuppressions(room);
    const ledgerEntries = AbilityExecutionLedger.ensureStore(room)?.entries || [];
    let battlefieldAffected = false;

    for (const cardId of playedIds) {
      const card = room.cardLookup?.get?.(cardId);
      if (!card || card.isFaceDown || SpecialTargetingRules.isCardSetAside(card)) continue;
      if (card.attachedTo || card.isPlaced || card.isEquipped || card.isHeld) continue;

      const isDom = BattleCharacterClassifier.isDominant(card);
      const isEnh = BattleCharacterClassifier.isGoodEnhancement(card) || BattleCharacterClassifier.isEvilEnhancement(card);
      const isTerritoryEnh = !isDom && isEnh && TerritoryPlayTriggerService._hasTerritoryClass(card);
      if (!isDom && !isTerritoryEnh) continue;

      const fromZone = card.zone;
      const inEligibleZone = isDom
        ? (fromZone === ZONES.TERRITORY || fromZone === ZONES.BATTLEFIELD)
        : (fromZone === ZONES.TERRITORY);
      if (!inEligibleZone) continue;

      // Skip cards that stay in play via zone protection, ongoing negate suppression
      // requiring the source card in play, active ongoing ledger record, or an active
      // self place/equip/hold effect (instant prevent suppressions with requiresSourceInPlay=false
      // remain active after the source Dominant/TC-Enhancement is discarded per REG p. 58 & p. 125).
      if (card._zoneProtection) continue;
      if (activeSuppressions.some((s) => s.sourceCardId === card.id && s.requiresSourceInPlay)) continue;

      const staysViaLedger = ledgerEntries.some((rec) =>
        this._ledgerRecordRequiresCardInPlay(rec, card.id, EXECUTION_STATUS)
      );
      if (staysViaLedger) continue;

      const ownerId = card.originalOwnerId || card.ownerId || card.controllerId;
      const owner = room.state.players?.get ? room.state.players.get(ownerId) : room.state.players?.[ownerId];
      if (!owner) continue;
      const previousControllerId = card.controllerId || ownerId;
      const ctrlPlayer = (room.state.players?.get ? room.state.players.get(previousControllerId) : room.state.players?.[previousControllerId]) || owner;
      let fromColl = null;
      try {
        fromColl = getZoneCollection(ctrlPlayer, room.state, fromZone);
      } catch (_e) {}
      const fromIndex = fromColl?.findIndex ? fromColl.findIndex((c) => c.id === card.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(card, fromZone, ctrlPlayer, fromIndex);

      if (room._undoTxStack?.length > 0) {
        ChronicleRollbackService.recordOrphanedDiscard(room, {
          cardId: card.id,
          name: card.Name,
          fromZone,
          toZone: ZONES.DISCARD,
          ownerId,
          previousControllerId,
          fromIndex,
          cardSnapshot,
        });
      }

      if (room.cardLookup) {
        moveCard(
          owner,
          room.state,
          room.cardLookup,
          fromZone,
          ZONES.DISCARD,
          card.id,
          1,
          {},
          "",
          "",
          { isAbilityAction: true }
        );
      } else if (fromColl && fromIndex !== -1) {
        const [removed] = fromColl.splice(fromIndex, 1);
        removed.zone = ZONES.DISCARD;
        if (owner[ZONES.DISCARD]) owner[ZONES.DISCARD].push(removed);
      }

      if (fromZone === ZONES.BATTLEFIELD) {
        battlefieldAffected = true;
      }
      const cardLink = formatCardLink(card);
      this._log(room, `${cardLink} is discarded after resolution.`);
      logger.debug(`[EffectChronicleService] Auto-discarded '${card.Name || card.id}' from ${fromZone} after Chronicle completion.`);
    }

    if (battlefieldAffected) {
      BattleService.recalculate(room);
    }
  }

  /**
   * Determines whether an AbilityExecutionLedger record requires a Dominant or
   * Territory-class Enhancement to remain in play after Chronicle completion.
   * Timed durations (`this_turn`, `until_end_of_battle`, `until_end_of_phase`,
   * `one_round`, `next_turn`, `instant`) persist independently after discard per REG p. 58 & p. 125.
   *
   * @param {object} rec Ledger execution record.
   * @param {string} cardId Candidate card ID.
   * @param {object} EXECUTION_STATUS Ledger status enum.
   * @returns {boolean} True if the card must stay in play.
   * @private
   */
  static _ledgerRecordRequiresCardInPlay(rec, cardId, EXECUTION_STATUS) {
    if (!rec || rec.cardId !== cardId) return false;
    if (rec.status === EXECUTION_STATUS.NEGATED || rec.status === EXECUTION_STATUS.SUSPENDED) return false;

    const IN_PLAY_PLACE_ZONES = new Set([
      ZONES.TERRITORY,
      ZONES.BATTLEFIELD,
      ZONES.ARTIFACT,
      ZONES.SET_ASIDE,
    ]);
    const stayedByPlacement = Array.isArray(rec.steps) && rec.steps.some((step) => {
      if (!step || step.reverted) return false;
      const act = String(step.action || step.snapshot?.action || "").toLowerCase();
      if (act !== "place" && act !== "equip" && act !== "hold") return false;
      const moved = step.snapshot?.movedCards || [];
      if (moved.some((m) => m?.cardId === cardId && IN_PLAY_PLACE_ZONES.has(m.toZone))) {
        return true;
      }
      const placed = step.snapshot?.placedChanges || [];
      return placed.some((p) => p?.cardId === cardId && IN_PLAY_PLACE_ZONES.has(p.toZone));
    });
    if (stayedByPlacement) return true;

    if (!rec.isOngoing || rec.status !== EXECUTION_STATUS.ACTIVE) return false;

    const TIMED_DURATIONS = new Set([
      "instant",
      "this_turn",
      "until_end_of_battle",
      "until_end_of_phase",
      "one_round",
      "next_turn",
    ]);
    const stepEffects = Array.isArray(rec.steps)
      ? rec.steps.filter((s) => s && !s.reverted && s.effect).map((s) => s.effect)
      : [];
    const abilityEffects = Array.isArray(rec.ability?.effects) ? rec.ability.effects : [];
    const inspectedEffects = stepEffects.length > 0 ? stepEffects : abilityEffects;
    const explicitDurations = inspectedEffects
      .map((ef) => String(ef?.duration || "").toLowerCase().trim())
      .filter(Boolean);

    if (explicitDurations.length > 0 && explicitDurations.every((d) => TIMED_DURATIONS.has(d))) {
      return false;
    }
    return true;
  }

  /**
   * Re-indexes item order numbers sequentially.
   * @param {import('../state/EffectChronicleState').EffectChronicleState} chronicle
   * @private
   */
  static _reindexOrders(chronicle) {
    chronicle.items.forEach((item, idx) => {
      item.order = idx + 1;
    });
  }

  static purgeHistory(room) {
    ChronicleHistoryService.purgeHistory(room);
    ChronicleRollbackService.purgePhaseRegistry(room);
  }

  static hasPendingItems(room) {
    return Boolean(room.state.effectChronicle && room.state.effectChronicle.items.length > 0);
  }

  /**
   * Advances the Effect Chronicle after an item finishes or is resolved.
   * Preserves manual fast-track notes during Draw Sequences while auto-executing
   * subsequent confirmed/non-optional or tabletop items in combat and normal play.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room
   * @param {object} [options={}]
   */
  static advanceChronicle(room, options = {}) {
    const chronicle = room?.state?.effectChronicle;
    if (!chronicle) return;

    if (chronicle.items.length === 0) {
      this.finishChronicle(room);
      return;
    }

    const nextItem = chronicle.items[0];
    if (nextItem?.pendingSpecialInitiative) {
      this._pauseForPendingSpecialInitiative(room, chronicle, nextItem);
      return;
    }

    chronicle.priorityPlayerId = nextItem.controllerId;
    const nextClient =
      room.clients?.find((c) => c.sessionId === nextItem.controllerId) ||
      { sessionId: nextItem.controllerId };

    const isDrawSequenceActive = Boolean(
      room._drawSequencePlan ||
      (room.state?.drawStep && room.state.drawStep !== DRAW_STEPS.NONE) ||
      nextItem.actionType === ActionType.ACTIVATE_STAR_ABILITY
    );
    const resumeOpts = this._consumeResumeTargetOptions(nextItem);

    this.executeItem(room, nextClient, nextItem.id, {
      ...options,
      ...resumeOpts,
      _isInteractiveRoot: false,
      autoExecute: options.autoExecute !== undefined ? options.autoExecute : !isDrawSequenceActive,
      autoExecuteSupported: true,
    });
  }

  /**
   * Preserves an active/re-triggered Special Initiative pause at the head of the Chronicle
   * without overwriting the defender's priority or prematurely re-executing the paused item.
   *
   * @private
   */
  static _pauseForPendingSpecialInitiative(room, chronicle, item) {
    const psi = item?.pendingSpecialInitiative;
    if (!psi) return;
    chronicle.isResolving = true;
    if (psi.targetOwnerId) {
      chronicle.priorityPlayerId = psi.targetOwnerId;
      if (room.state?.battle) {
        room.state.battle.specialInitiativePlayerId = psi.targetOwnerId;
      }
    }
    room._pendingSpecialInitiativeItem = item;
  }

  /**
   * Consumes one-shot preserved target IDs when a paused SI item resumes normally without SI.
   *
   * @private
   */
  static _consumeResumeTargetOptions(item) {
    if (!Array.isArray(item?._resumeTargetCardIds) || item._resumeTargetCardIds.length === 0) {
      return {};
    }
    const targetCardIds = [...item._resumeTargetCardIds];
    delete item._resumeTargetCardIds;
    return { targetCardIds, accepted: true };
  }
}

module.exports = { EffectChronicleService };

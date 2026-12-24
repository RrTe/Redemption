// server/src/services/SpecialInitiativeRuleHelper.js
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../shared/astConstants");
const { ZONES } = require("../../../shared/zones");
const { CHRONICLE_STATUS } = require("../../../shared/effectChronicleConstants");
const { CombatClassifier } = require("../../../shared/rules/CombatClassifier");
const { ProtectionService } = require("../../../shared/rules/ProtectionService");
const { AbilityModifierService } = require("../../../shared/rules/AbilityModifierService");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { ConditionEvaluator } = require("../ast/ConditionEvaluator");
const { BattleCharacterClassifier } = require("./BattleCharacterClassifier");
const { ChronicleHistoryService } = require("./ChronicleHistoryService");
const { BattleService } = require("./BattleService");
const { NegateSuppressionService } = require("./NegateSuppressionService");
const { ActionTelegraphService } = require("./ActionTelegraphService");
const { replaceArraySchemaOrder } = require("./cardService");
const { formatCardLink } = require("../utils/gameLogFormatter");
const logger = require("../utils/logger");

const IN_PLAY_ZONES = new Set([ZONES.BATTLEFIELD, ZONES.TERRITORY]);

/**
 * Rule helper enforcing REG v11.1.0 Special Initiative (L4622-4649) validation and
 * lifecycle coordination with NegateHandler, InterruptHandler, and InterruptFrameService.
 */
class SpecialInitiativeRuleHelper {
  /**
   * Resolves AST abilities for a card, supporting optional test overrides (`card._testAbilities`).
   *
   * @param {object|null} card Card instance.
   * @returns {{ hasAstLogic: boolean, abilities: Array<object> }}
   */
  static resolveCardAbilities(card) {
    if (!card) return { hasAstLogic: false, abilities: [] };
    if (Array.isArray(card._testAbilities)) {
      return { hasAstLogic: true, abilities: card._testAbilities };
    }
    if (card.templateId && AbilityLookup.hasLogic(card.templateId)) {
      const abilities = AbilityLookup.resolveAbilities(card.templateId, {
        card,
        inGameType: card.inGameType,
        inGameAlignment: card.inGameAlignment,
        includePassiveModifiers: true,
      });
      return { hasAstLogic: true, abilities };
    }
    return { hasAstLogic: false, abilities: [] };
  }

  /**
   * Extracts all `{ ability, effect }` pairs performing INTERRUPT or NEGATE.
   *
   * @param {Array<object>} abilities Card AST abilities.
   * @returns {Array<{ ability: object, effect: object }>}
   */
  static extractControlPairs(abilities) {
    const pairs = [];
    for (const ability of abilities || []) {
      const steps = AbilityLookup.getOrderedAbilitySteps(ability);
      for (const effect of steps) {
        if (effect && (effect.action === AST_ACTIONS.INTERRUPT || effect.action === AST_ACTIONS.NEGATE)) {
          pairs.push({ ability, effect });
        }
      }
    }
    return pairs;
  }

  /**
   * Resolves the paused Special Initiative source card, ability, and action.
   *
   * @param {object} room Active GameRoom.
   * @param {object} siItem Paused ChronicleItem.
   * @returns {{ sourceCard: object|null, sourceAbility: object|null, allSourceAbilities: Array<object>, sourceAction: string }}
   */
  static resolvePausedSiSource(room, siItem) {
    const sourceCard = siItem?.cardId ? room.cardLookup?.get?.(siItem.cardId) || null : null;
    const { abilities: allSourceAbilities } = this.resolveCardAbilities(sourceCard);
    let sourceAbility = siItem?._ability || null;
    if (!sourceAbility && allSourceAbilities.length > 0) {
      sourceAbility =
        (siItem?.abilityId && allSourceAbilities.find((a) => a.ability_id === siItem.abilityId)) ||
        allSourceAbilities[0];
    }
    const orderedSteps = sourceAbility ? AbilityLookup.getOrderedAbilitySteps(sourceAbility) : [];
    const activeStep =
      typeof siItem?.effectStepIndex === "number" && siItem.effectStepIndex >= 0
        ? orderedSteps[siItem.effectStepIndex] || orderedSteps[0] || null
        : orderedSteps[0] || null;
    const sourceAction = String(
      activeStep?.action || siItem?.pendingSpecialInitiative?.action || siItem?.actionType || ""
    ).toLowerCase();

    return { sourceCard, sourceAbility, allSourceAbilities, sourceAction };
  }

  /**
   * Checks whether a control effect (`interrupt` / `negate`) can legally target and affect
   * the paused Special Initiative source card and removing ability.
   * Respects REG L4631-4633 (self-removed source stays targetable) and CBI/CBN/Dominant.
   *
   * @param {object} room Active GameRoom.
   * @param {object} player Defending player playing the SI Enhancement.
   * @param {object} enhCard Enhancement card being played.
   * @param {object|null} controlAbility Control AST ability.
   * @param {object} controlEffect Control AST effect (`interrupt` or `negate`).
   * @param {object} siSource Resolved paused SI source descriptor.
   * @returns {{ canAffect: boolean, blockedByModifier?: boolean, reason?: string }}
   */
  static canControlEffectTargetSiSource(room, player, enhCard, controlAbility, controlEffect, siSource) {
    const { AbilityControlHelper } = require("../ast/handlers/AbilityControlHelper");
    const targetCard = siSource?.sourceCard || null;
    const targetAbility = siSource?.sourceAbility || null;
    const action = controlEffect?.action || AST_ACTIONS.NEGATE;
    const targetDef = controlEffect?.target || {};

    const modCheck = AbilityModifierService.canAffectAbility({
      sourceCard: enhCard,
      sourceAbility: controlAbility,
      targetCard,
      targetAbility,
      actionType: action,
      allTargetAbilities: siSource?.allSourceAbilities || [],
      sideProtectedResolver: (tc, modType, ctx) =>
        tc?.templateId
          ? AbilityLookup.isSideProtectedFrom(tc.templateId, modType, {
              room,
              card: tc,
              inGameType: tc.inGameType,
              inGameAlignment: tc.inGameAlignment,
              ...ctx,
            })
          : false,
      context: { room, sourceCard: enhCard, actionType: action },
    });

    if (!modCheck.affected) {
      return { canAffect: false, blockedByModifier: true, reason: modCheck.reason };
    }

    // "Interrupt the battle" or automatic_last always reaches the paused battle removal
    const isInterruptBattle = action === AST_ACTIONS.INTERRUPT && AbilityControlHelper.isBattleScope(targetDef);
    const isAutoLast = targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_LAST;

    if (!isInterruptBattle && !isAutoLast && targetCard) {
      const matchesCard = AbilityControlHelper.matchesCardCriteria(room, player, targetCard, targetDef, {
        sourceCard: enhCard,
        actionType: action,
      });
      if (!matchesCard) {
        return { canAffect: false, blockedByModifier: false, reason: "TARGET_MISMATCH" };
      }
    }

    const actionFilter = AbilityControlHelper.buildActionFilter(targetDef);
    if (actionFilter && siSource?.sourceAction) {
      if (
        actionFilter.abilityTargetActions?.length > 0 &&
        !actionFilter.abilityTargetActions.includes(siSource.sourceAction)
      ) {
        return { canAffect: false, blockedByModifier: false, reason: "ACTION_FILTER_MISMATCH" };
      }
      if (
        actionFilter.excludeAbilityActions?.length > 0 &&
        actionFilter.excludeAbilityActions.includes(siSource.sourceAction)
      ) {
        return { canAffect: false, blockedByModifier: false, reason: "ACTION_FILTER_EXCLUDED" };
      }
    }

    return { canAffect: true };
  }

  /**
   * Validates whether a player's Enhancement play is legal during active Special Initiative
   * per REG v11.1.0 Special Initiative (L4622-4633).
   * Preserves tabletop fallback when no AST logic or no paused SI item exists.
   *
   * @param {object} room Active GameRoom.
   * @param {object} player Acting player.
   * @param {object} card Card being played.
   * @returns {{ valid: boolean, error?: string, isAstControlPlay?: boolean }}
   */
  static validateEnhancementPlay(room, player, card) {
    if (!room || !player || !card) return { valid: true };
    const isArena = Boolean(room.state?.isArenaMode ?? room.state?.isSandboxMode);
    if (isArena) return { valid: true };
    const siPlayerId = room.state?.battle?.specialInitiativePlayerId || "";
    if (!siPlayerId) {
      return { valid: true };
    }
    if (siPlayerId !== player.sessionId) {
      return {
        valid: false,
        error: "Waiting for opponent's Special Initiative!",
      };
    }

    // Rulebook p. 10 / REG: During Special Initiative, only an Enhancement may be played (no Dominants or Characters).
    const isEnhancement = CombatClassifier.isGoodEnhancement(card) || CombatClassifier.isEvilEnhancement(card);
    if (CombatClassifier.isDominant(card) || !isEnhancement) {
      return {
        valid: false,
        error: "Only Enhancements in Special Initiative!",
      };
    }

    const siItem = this.findPendingSiItem(room);
    if (!siItem) {
      return { valid: true }; // Tabletop fallback when no paused Chronicle SI item exists
    }

    const { hasAstLogic, abilities } = this.resolveCardAbilities(card);
    if (!hasAstLogic) {
      return { valid: true }; // Tabletop fallback for unmodeled/mock Enhancements
    }

    const ctrlPairs = this.extractControlPairs(abilities);
    if (ctrlPairs.length === 0) {
      return {
        valid: false,
        error: "During Special Initiative, you may only play an Enhancement that can interrupt or negate the removing ability.",
      };
    }

    const conditionMetPairs = ctrlPairs.filter(
      ({ ability }) => ConditionEvaluator.evaluate(ability.conditions, { room, player, card }).valid
    );
    if (conditionMetPairs.length === 0) {
      return {
        valid: false,
        error: "Cannot play during Special Initiative: this Enhancement's interrupt or negate condition is not met.",
      };
    }

    const activeCtrlPairs = conditionMetPairs.filter(
      ({ ability }) => !NegateSuppressionService.isAbilitySuppressed(room, card, ability)
    );
    if (activeCtrlPairs.length === 0) {
      return {
        valid: false,
        error: "Cannot play during Special Initiative: this Enhancement's ability is currently negated.",
      };
    }

    const siSource = this.resolvePausedSiSource(room, siItem);
    const retriggerCard = siItem?._retriggeredByCardId
      ? room.cardLookup?.get?.(siItem._retriggeredByCardId) || null
      : null;
    const retriggerSource = retriggerCard
      ? (() => {
          const { abilities: retAbs } = this.resolveCardAbilities(retriggerCard);
          return {
            sourceCard: retriggerCard,
            sourceAbility: retAbs[0] || null,
            allSourceAbilities: retAbs,
            sourceAction: AST_ACTIONS.NEGATE,
          };
        })()
      : null;

    let anyBlockedByModifier = false;
    for (const { ability, effect } of activeCtrlPairs) {
      const check = this.canControlEffectTargetSiSource(room, player, card, ability, effect, siSource);
      if (check.canAffect) {
        return { valid: true, isAstControlPlay: true };
      }
      if (check.blockedByModifier) {
        anyBlockedByModifier = true;
      }
      // REG Special Initiative (L4638-4640): After a counter-negate re-triggers SI,
      // an Enhancement that can negate/interrupt the re-triggering negate also stops the removal.
      if (retriggerSource) {
        const retCheck = this.canControlEffectTargetSiSource(room, player, card, ability, effect, retriggerSource);
        if (retCheck.canAffect) {
          return { valid: true, isAstControlPlay: true };
        }
      }
    }

    return {
      valid: false,
      error: anyBlockedByModifier
        ? "Cannot play during Special Initiative: the removing ability cannot be interrupted or negated."
        : "Cannot play during Special Initiative: this Enhancement cannot interrupt or negate the removing ability.",
    };
  }

  /**
   * Finds the currently paused Special Initiative ChronicleItem on the room.
   *
   * @param {object} room Active GameRoom.
   * @returns {object|null}
   */
  static findPendingSiItem(room) {
    const chronicle = room?.state?.effectChronicle;
    if (chronicle && chronicle.items?.length > 0) {
      const found = chronicle.items.find((i) => Boolean(i?.pendingSpecialInitiative));
      if (found) return found;
    }
    if (room?._pendingSpecialInitiativeItem?.pendingSpecialInitiative) {
      return room._pendingSpecialInitiativeItem;
    }
    return null;
  }

  /**
   * Creates and registers an active paused-SI resolution context when an AST Interrupt/Negate
   * Enhancement is played during Special Initiative.
   *
   * @param {object} room Active GameRoom.
   * @param {object} siItem Paused ChronicleItem.
   * @param {object} preItemData Cloned ChronicleItem data.
   * @param {object} playedCard SI Enhancement card being played.
   * @param {object} player Defending player.
   * @returns {object} Created active SI context.
   */
  static createActiveSiContext(room, siItem, preItemData, playedCard, player) {
    const siSource = this.resolvePausedSiSource(room, siItem);
    const sourceCard = siSource.sourceCard;
    const psi = siItem.pendingSpecialInitiative
      ? {
          ...siItem.pendingSpecialInitiative,
          targetCardIds: Array.isArray(siItem.pendingSpecialInitiative.targetCardIds)
            ? [...siItem.pendingSpecialInitiative.targetCardIds]
            : undefined,
          options: siItem.pendingSpecialInitiative.options ? { ...siItem.pendingSpecialInitiative.options } : {},
        }
      : null;

    const ctx = {
      siItem,
      siItemData: preItemData,
      psi,
      sourceCardId: siItem.cardId || sourceCard?.id || "",
      sourceCard,
      sourceAbility: siSource.sourceAbility,
      allSourceAbilities: siSource.allSourceAbilities,
      sourceAction: siSource.sourceAction,
      originalSourceZone: sourceCard?.zone || "",
      originalWasInPlay: Boolean(sourceCard && IN_PLAY_ZONES.has(sourceCard.zone)),
      originalType: String(sourceCard?.inGameType || sourceCard?.Type || ""),
      siEnhancementCardId: playedCard?.id || "",
      siPlayerId: player?.sessionId || "",
      state: "PENDING_RESPONSE",
      interruptFrameId: null,
    };
    room._activeSpecialInitiativeContext = ctx;
    return ctx;
  }

  /**
   * Checks whether an executing Negate/Interrupt handler matches the room's pending SI context.
   *
   * @param {object} room Active GameRoom.
   * @param {object} player Acting player.
   * @param {object|null} sourceCard Card executing Negate/Interrupt.
   * @param {object|null} ability AST ability.
   * @param {object} effect AST effect.
   * @param {object} [options={}] Handler options.
   * @returns {{ matched: boolean, siCtx?: object, blockedReason?: string }}
   */
  static matchActiveSiContext(room, player, sourceCard, ability, effect, options = {}) {
    const siCtx = room?._activeSpecialInitiativeContext;
    if (!siCtx || siCtx.state !== "PENDING_RESPONSE") return { matched: false };

    if (
      Array.isArray(options.targetCardIds) &&
      options.targetCardIds.length > 0 &&
      siCtx.sourceCardId &&
      !options.targetCardIds.includes(siCtx.sourceCardId)
    ) {
      return { matched: false };
    }

    const check = this.canControlEffectTargetSiSource(room, player, sourceCard, ability, effect, {
      sourceCard: siCtx.sourceCard || (siCtx.sourceCardId ? room.cardLookup?.get?.(siCtx.sourceCardId) : null),
      sourceAbility: siCtx.sourceAbility,
      allSourceAbilities: siCtx.allSourceAbilities,
      sourceAction: siCtx.sourceAction,
    });
    if (!check.canAffect) {
      return { matched: false, blockedReason: check.reason };
    }
    return { matched: true, siCtx };
  }

  /**
   * Marks the paused Special Initiative removal as permanently negated and cleans up
   * any live Chronicle / Battle SI pointers with transactional Undo tracking.
   *
   * @param {object} room Active GameRoom.
   * @param {object} siCtx Active or re-triggered SI context.
   * @param {object} [options={}] Optional `{ skipHistory, skipUndo }`.
   */
  static markSiNegated(room, siCtx, options = {}) {
    if (!room || !siCtx) return;

    const chronicle = room.state?.effectChronicle;
    const prevState = siCtx.state;
    const prevActiveCtx = room._activeSpecialInitiativeContext || null;
    const prevPendingItem = room._pendingSpecialInitiativeItem || null;
    const prevSiPlayerId = room.state?.battle?.specialInitiativePlayerId || "";
    const prevPriorityPlayerId = chronicle?.priorityPlayerId || "";
    const prevIsResolving = Boolean(chronicle?.isResolving);
    const prevItemPsi = siCtx.siItem?.pendingSpecialInitiative
      ? { ...siCtx.siItem.pendingSpecialInitiative }
      : null;

    let aliasActiveCtx = null;
    let prevAliasState = "";
    if (
      prevActiveCtx &&
      prevActiveCtx !== siCtx &&
      siCtx.siItem?.id &&
      prevActiveCtx.siItem?.id === siCtx.siItem.id
    ) {
      aliasActiveCtx = prevActiveCtx;
      prevAliasState = prevActiveCtx.state;
      prevActiveCtx.state = "NEGATED";
      room._activeSpecialInitiativeContext = null;
    }

    siCtx.state = "NEGATED";
    if (room._activeSpecialInitiativeContext === siCtx) {
      room._activeSpecialInitiativeContext = null;
    }

    let removedFromChronicle = false;
    if (chronicle?.items && siCtx.siItem?.id) {
      const idx = chronicle.items.findIndex((i) => i && i.id === siCtx.siItem.id);
      if (idx !== -1) {
        chronicle.items.splice(idx, 1);
        chronicle.items.forEach((it, ord) => {
          if (it) it.order = ord + 1;
        });
        removedFromChronicle = true;
      }
    }
    if (siCtx.siItem) {
      siCtx.siItem.pendingSpecialInitiative = null;
    }
    if (room._pendingSpecialInitiativeItem === siCtx.siItem || (siCtx.siItem?.id && room._pendingSpecialInitiativeItem?.id === siCtx.siItem.id)) {
      room._pendingSpecialInitiativeItem = null;
    }
    if (room.state?.battle && siCtx.psi?.targetOwnerId && room.state.battle.specialInitiativePlayerId === siCtx.psi.targetOwnerId) {
      room.state.battle.specialInitiativePlayerId = "";
    }
    if (siCtx.siItem?.cardId) {
      ActionTelegraphService.clear(room, { sourceCardId: siCtx.siItem.cardId });
    }

    let historyItemId = "";
    if (!options.skipHistory && chronicle && siCtx.siItem) {
      const histRec = ChronicleHistoryService.recordHistory(
        chronicle,
        siCtx.siItem,
        CHRONICLE_STATUS.COMPLETED,
        "Negated in Special Initiative"
      );
      historyItemId = histRec?.id || siCtx.siItem.id || "";
    }

    if (!options.skipUndo) {
      this._recordSiUndoDelta(room, {
        op: "MARK_NEGATED",
        siCtx,
        aliasActiveCtx,
        prevAliasState,
        prevState,
        prevActiveCtx,
        prevPendingItem,
        prevSiPlayerId,
        prevPriorityPlayerId,
        prevIsResolving,
        prevItemPsi,
        removedFromChronicle,
        historyItemId,
      });
    }
  }

  /**
   * Cancels a Special Initiative window that was opened by a counter-Negate when that
   * counter-Negate is itself negated (Depth 4, 6, ...), cleanly removing the pending item
   * and battle SI lock with Undo tracking.
   *
   * @param {object} room Active GameRoom.
   * @param {object} siCtx Previously re-triggered SI context.
   * @param {object} [options={}] Optional `{ skipUndo }`.
   * @returns {{ cancelled: boolean }}
   */
  static cancelRetriggeredSpecialInitiative(room, siCtx, options = {}) {
    if (!room || !siCtx) return { cancelled: false };

    const chronicle = room.state?.effectChronicle;
    const prevState = siCtx.state;
    const prevActiveCtx = room._activeSpecialInitiativeContext || null;
    const prevPendingItem = room._pendingSpecialInitiativeItem || null;
    const prevSiPlayerId = room.state?.battle?.specialInitiativePlayerId || "";
    const prevPriorityPlayerId = chronicle?.priorityPlayerId || "";
    const prevIsResolving = Boolean(chronicle?.isResolving);
    const prevItemPsi = siCtx.siItem?.pendingSpecialInitiative
      ? { ...siCtx.siItem.pendingSpecialInitiative }
      : null;
    const prevResumeTargetIds = Array.isArray(siCtx.siItem?._resumeTargetCardIds)
      ? [...siCtx.siItem._resumeTargetCardIds]
      : null;

    let aliasActiveCtx = null;
    let prevAliasState = "";
    if (
      prevActiveCtx &&
      prevActiveCtx !== siCtx &&
      siCtx.siItem?.id &&
      prevActiveCtx.siItem?.id === siCtx.siItem.id
    ) {
      aliasActiveCtx = prevActiveCtx;
      prevAliasState = prevActiveCtx.state;
      prevActiveCtx.state = "NEGATED";
      room._activeSpecialInitiativeContext = null;
    }

    let removedFromChronicle = false;
    if (chronicle?.items && siCtx.siItem?.id) {
      const idx = chronicle.items.findIndex((i) => i && i.id === siCtx.siItem.id);
      if (idx !== -1) {
        chronicle.items.splice(idx, 1);
        chronicle.items.forEach((it, ord) => {
          if (it) it.order = ord + 1;
        });
        removedFromChronicle = true;
      }
    }

    if (siCtx.siItem) {
      siCtx.siItem.pendingSpecialInitiative = null;
      delete siCtx.siItem._resumeTargetCardIds;
    }
    if (
      room._pendingSpecialInitiativeItem === siCtx.siItem ||
      (siCtx.siItem?.id && room._pendingSpecialInitiativeItem?.id === siCtx.siItem.id)
    ) {
      room._pendingSpecialInitiativeItem = null;
    }
    if (room._activeSpecialInitiativeContext === siCtx) {
      room._activeSpecialInitiativeContext = null;
    }
    if (room.state?.battle && siCtx.psi?.targetOwnerId && room.state.battle.specialInitiativePlayerId === siCtx.psi.targetOwnerId) {
      room.state.battle.specialInitiativePlayerId = "";
    }
    if (siCtx.siItem?.cardId) {
      ActionTelegraphService.clear(room, { sourceCardId: siCtx.siItem.cardId });
    }
    siCtx.state = "NEGATED";

    if (!options.skipUndo) {
      this._recordSiUndoDelta(room, {
        op: "CANCEL_RETRIGGERED",
        siCtx,
        aliasActiveCtx,
        prevAliasState,
        prevState,
        prevActiveCtx,
        prevPendingItem,
        prevSiPlayerId,
        prevPriorityPlayerId,
        prevIsResolving,
        prevItemPsi,
        prevResumeTargetIds,
        removedFromChronicle,
      });
    }
    return { cancelled: true };
  }

  /**
   * Attaches the paused Special Initiative removal to an open InterruptFrame so it
   * awaits paired effects before deciding whether to reactivate.
   *
   * @param {object} room Active GameRoom.
   * @param {object} siCtx Active SI context.
   * @param {object} frame Open InterruptFrame.
   */
  static attachSiToInterruptFrame(room, siCtx, frame) {
    if (!room || !siCtx || !frame) return;
    siCtx.state = "INTERRUPTED";
    siCtx.interruptFrameId = frame.frameId;
    frame.pausedSiContext = siCtx;
    if (room._activeSpecialInitiativeContext === siCtx) {
      room._activeSpecialInitiativeContext = null;
    }
  }

  /**
   * Resolves an interrupted paused SI removal when its InterruptFrame closes.
   * Cancels if the source failed REG L1945-1949 or is suppressed; otherwise resumes
   * WITHOUT triggering a second Special Initiative per REG L4642-4646.
   *
   * @param {object} room Active GameRoom.
   * @param {object} siCtx Interrupted SI context.
   * @returns {{ resumed: boolean, cancelled?: boolean, result?: object }}
   */
  static resolveInterruptedSiOnFrameClose(room, siCtx) {
    if (!room || !siCtx || siCtx.state === "NEGATED" || siCtx.state === "CANCELLED") {
      return { resumed: false, cancelled: true };
    }

    const curCard = siCtx.sourceCardId ? room.cardLookup?.get?.(siCtx.sourceCardId) : siCtx.sourceCard;
    let valid = Boolean(curCard);
    if (valid && siCtx.originalWasInPlay && !IN_PLAY_ZONES.has(curCard.zone)) {
      valid = false;
    }
    if (valid && !siCtx.originalWasInPlay && siCtx.originalSourceZone && curCard.zone !== siCtx.originalSourceZone) {
      valid = false;
    }
    if (valid && NegateSuppressionService.isAbilitySuppressed(room, curCard, siCtx.sourceAbility)) {
      valid = false;
    }
    // REG L1948-1949: Enhancement in battle no longer has a usable character in battle
    let noUsableCharInBattle = false;
    if (
      valid &&
      curCard &&
      curCard.zone === ZONES.BATTLEFIELD &&
      ProtectionService._isEnhancementCard(curCard)
    ) {
      const usingChars = ProtectionService._resolveUsingCharacters(curCard, { room });
      if (!Array.isArray(usingChars) || usingChars.length === 0) {
        valid = false;
        noUsableCharInBattle = true;
      }
    }

    if (!valid) {
      siCtx.state = "CANCELLED";
      if (typeof room.broadcastGameLog === "function") {
        room.broadcastGameLog(
          `${curCard ? formatCardLink(curCard) : "Paused ability"} did not reactivate after Special Initiative Interrupt.`
        );
      }
      let discardedOrphan = false;
      if (
        noUsableCharInBattle &&
        curCard?.zone === ZONES.BATTLEFIELD &&
        ProtectionService._isEnhancementCard(curCard)
      ) {
        discardedOrphan = BattleService.discardEnhancementFromBattle(room, curCard);
        if (discardedOrphan) {
          BattleService.recalculate(room);
        }
      }
      return { resumed: false, cancelled: true, battlefieldAffected: discardedOrphan };
    }

    siCtx.state = "RESUMED";
    let result = null;
    if (room.abilityResolver && typeof room.abilityResolver.resolve === "function" && siCtx.siItem) {
      const targetIds = siCtx.psi?.targetCardIds || (siCtx.psi?.targetCardId ? [siCtx.psi.targetCardId] : undefined);
      result = room.abilityResolver.resolve(siCtx.siItem, {
        ...(siCtx.psi?.options || {}),
        skipSpecialInitiative: true,
        specialInitiativeDeclined: true,
        targetCardIds: targetIds,
      });
      if (result?.logEntries?.length && typeof room.broadcastGameLog === "function") {
        result.logEntries.forEach((msg) => room.broadcastGameLog(msg));
      }
    }

    BattleService.recalculate(room);
    return { resumed: true, result };
  }

  /**
   * Re-triggers Special Initiative when an opponent negates the defending player's
   * SI Enhancement per REG v11.1.0 Special Initiative (L4638-4640).
   * If surviving targets are no longer the last character in battle, re-enqueues the
   * paused item to resume normally without Special Initiative.
   *
   * @param {object} room Active GameRoom.
   * @param {object} siCtx Previously negated/interrupted SI context.
   * @param {object} [options={}] Optional `{ retriggeredByCardId, retriggeredByExecId, skipUndo }`.
   * @returns {{ retriggered: boolean, resumedWithoutSi?: boolean }}
   */
  static retriggerSpecialInitiative(room, siCtx, options = {}) {
    if (!room || !siCtx?.psi || !siCtx?.siItem) return { retriggered: false, resumedWithoutSi: false };

    const targetIds = siCtx.psi.targetCardIds || (siCtx.psi.targetCardId ? [siCtx.psi.targetCardId] : []);
    const survivingTargets = targetIds
      .map((id) => room.cardLookup?.get?.(id))
      .filter((c) => c && c.zone === ZONES.BATTLEFIELD);

    if (survivingTargets.length === 0) {
      return { retriggered: false, resumedWithoutSi: false };
    }

    const stillLast = BattleCharacterClassifier.isLastCharacterInBattle(
      room.state?.battlefield || [],
      survivingTargets,
      siCtx.psi.targetOwnerId
    );

    const chronicle = room.state?.effectChronicle;
    const prevState = siCtx.state;
    const prevActiveCtx = room._activeSpecialInitiativeContext || null;
    const prevPendingItem = room._pendingSpecialInitiativeItem || null;
    const prevSiPlayerId = room.state?.battle?.specialInitiativePlayerId || "";
    const prevPriorityPlayerId = chronicle?.priorityPlayerId || "";
    const prevIsResolving = Boolean(chronicle?.isResolving);
    const prevItemPsi = siCtx.siItem.pendingSpecialInitiative
      ? { ...siCtx.siItem.pendingSpecialInitiative }
      : null;
    const prevRetriggeredByCardId = siCtx.siItem._retriggeredByCardId || "";
    const prevRetriggeredByExecId = siCtx.siItem._retriggeredByExecId || "";

    const alreadyInChronicle = Boolean(
      chronicle?.items && chronicle.items.some((i) => i && i.id === siCtx.siItem.id)
    );

    if (!stillLast) {
      siCtx.state = "RESUMING";
      siCtx.siItem.pendingSpecialInitiative = null;
      siCtx.siItem._resumeTargetCardIds = survivingTargets.map((c) => c.id);
      if (chronicle?.items && !alreadyInChronicle) {
        this._prependItemSafe(chronicle, siCtx.siItem);
      }
      if (chronicle) {
        chronicle.isResolving = true;
      }
      if (!options.skipUndo) {
        this._recordSiUndoDelta(room, {
          op: "RETRIGGER",
          siCtx,
          prevState,
          prevActiveCtx,
          prevPendingItem,
          prevSiPlayerId,
          prevPriorityPlayerId,
          prevIsResolving,
          prevItemPsi,
          prevRetriggeredByCardId,
          prevRetriggeredByExecId,
          insertedIntoChronicle: !alreadyInChronicle,
        });
      }
      return { retriggered: false, resumedWithoutSi: true };
    }

    siCtx.state = "PENDING_RESPONSE";
    siCtx.siItem.pendingSpecialInitiative = { ...siCtx.psi };
    delete siCtx.siItem._resumeTargetCardIds;
    if (options.retriggeredByCardId) {
      siCtx.siItem._retriggeredByCardId = options.retriggeredByCardId;
    }
    if (options.retriggeredByExecId) {
      siCtx.siItem._retriggeredByExecId = options.retriggeredByExecId;
    }
    room._pendingSpecialInitiativeItem = siCtx.siItem;
    room._activeSpecialInitiativeContext = null;

    if (room.state?.battle) {
      room.state.battle.specialInitiativePlayerId = siCtx.psi.targetOwnerId;
    }
    if (chronicle) {
      chronicle.priorityPlayerId = siCtx.psi.targetOwnerId;
      chronicle.isResolving = true;
      if (chronicle.items && !alreadyInChronicle) {
        this._prependItemSafe(chronicle, siCtx.siItem);
      }
    }

    if (siCtx.siItem.cardId) {
      ActionTelegraphService.send(room, {
        sourceCardId: siCtx.siItem.cardId,
        targetCardIds: survivingTargets.map((c) => c.id),
        isSpecialInitiative: true,
        persistent: true,
      });
    }

    if (!options.skipUndo) {
      this._recordSiUndoDelta(room, {
        op: "RETRIGGER",
        siCtx,
        prevState,
        prevActiveCtx,
        prevPendingItem,
        prevSiPlayerId,
        prevPriorityPlayerId,
        prevIsResolving,
        prevItemPsi,
        prevRetriggeredByCardId,
        prevRetriggeredByExecId,
        insertedIntoChronicle: !alreadyInChronicle,
      });
    }

    if (typeof room.broadcastGameLog === "function") {
      const defPlayer = room.state?.players?.get?.(siCtx.psi.targetOwnerId);
      room.broadcastGameLog(
        `⚡ Special Initiative re-triggered! ${defPlayer?.name || "Defender"} may play another Enhancement or Pass.`
      );
    }
    logger.info(`[SpecialInitiativeRuleHelper] Re-triggered Special Initiative for '${siCtx.psi.targetOwnerId}'.`);
    return { retriggered: true, resumedWithoutSi: false };
  }

  /**
   * Reverts a recorded `SI_MUTATION` delta during Chronicle Undo rollback.
   *
   * @param {object} room Active GameRoom.
   * @param {object} delta Undo delta descriptor.
   */
  static applyUndoDelta(room, delta) {
    if (!room || !delta || !delta.siCtx) return;
    const { siCtx } = delta;
    const chronicle = room.state?.effectChronicle;

    siCtx.state = delta.prevState;
    if (delta.aliasActiveCtx) {
      delta.aliasActiveCtx.state = delta.prevAliasState;
    }
    room._activeSpecialInitiativeContext = delta.prevActiveCtx || null;
    room._pendingSpecialInitiativeItem = delta.prevPendingItem || null;

    if (siCtx.siItem) {
      siCtx.siItem.pendingSpecialInitiative = delta.prevItemPsi ? { ...delta.prevItemPsi } : null;
      if (delta.prevRetriggeredByCardId !== undefined) {
        siCtx.siItem._retriggeredByCardId = delta.prevRetriggeredByCardId;
      }
      if (delta.prevRetriggeredByExecId !== undefined) {
        siCtx.siItem._retriggeredByExecId = delta.prevRetriggeredByExecId;
      }
      if (delta.prevResumeTargetIds !== undefined) {
        if (Array.isArray(delta.prevResumeTargetIds)) {
          siCtx.siItem._resumeTargetCardIds = [...delta.prevResumeTargetIds];
        } else {
          delete siCtx.siItem._resumeTargetCardIds;
        }
      } else {
        delete siCtx.siItem._resumeTargetCardIds;
      }
    }

    if (delta.op === "RETRIGGER" && delta.insertedIntoChronicle && chronicle?.items && siCtx.siItem?.id) {
      const idx = chronicle.items.findIndex((i) => i && i.id === siCtx.siItem.id);
      if (idx !== -1) {
        chronicle.items.splice(idx, 1);
        chronicle.items.forEach((it, ord) => {
          if (it) it.order = ord + 1;
        });
      }
    }

    if ((delta.op === "MARK_NEGATED" || delta.op === "CANCEL_RETRIGGERED") && delta.removedFromChronicle && chronicle?.items && siCtx.siItem) {
      if (!chronicle.items.some((i) => i && i.id === siCtx.siItem.id)) {
        this._prependItemSafe(chronicle, siCtx.siItem);
      }
    }

    if (delta.historyItemId && chronicle) {
      ChronicleHistoryService.removeHistoryById(chronicle, delta.historyItemId);
    }

    if (room.state?.battle) {
      room.state.battle.specialInitiativePlayerId = delta.prevSiPlayerId || "";
    }
    if (chronicle) {
      chronicle.priorityPlayerId = delta.prevPriorityPlayerId || "";
      chronicle.isResolving = chronicle.items.length > 0 ? true : Boolean(delta.prevIsResolving);
    }

    if (siCtx.siItem?.cardId) {
      if (siCtx.siItem.pendingSpecialInitiative && delta.prevSiPlayerId) {
        const psi = siCtx.siItem.pendingSpecialInitiative;
        ActionTelegraphService.send(room, {
          sourceCardId: siCtx.siItem.cardId,
          targetCardIds: psi.targetCardIds || (psi.targetCardId ? [psi.targetCardId] : []),
          isSpecialInitiative: true,
          persistent: true,
        });
      } else {
        ActionTelegraphService.clear(room, { sourceCardId: siCtx.siItem.cardId });
      }
    }
  }

  /** @private */
  static _prependItemSafe(chronicle, item) {
    if (!chronicle?.items || !item) return;
    if (typeof chronicle.items.clear === "function") {
      replaceArraySchemaOrder(chronicle.items, [item, ...Array.from(chronicle.items)]);
    } else {
      chronicle.items.unshift(item);
    }
    chronicle.items.forEach((it, ord) => {
      if (it) it.order = ord + 1;
    });
  }

  /** @private */
  static _recordSiUndoDelta(room, delta) {
    if (!room || !Array.isArray(room._undoTxStack) || room._undoTxStack.length === 0) return;
    const { ChronicleRollbackService } = require("./ChronicleRollbackService");
    ChronicleRollbackService.recordSiMutation(room, delta);
  }
}

module.exports = { SpecialInitiativeRuleHelper };

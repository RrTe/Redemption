// server/src/services/ReplacementEffectService.js
const { AST_ACTIONS, AST_ACTIVATION_MODES, AST_MESSAGES, AST_SELECTION_MODES } = require("../../../shared/astConstants");
const { ActionType } = require("../../../shared/actions");
const { ZONES } = require("../../../shared/zones");
const { matchesTargetType } = require("../../../shared/cardHierarchy");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const { ProtectionService } = require("../../../shared/rules/ProtectionService");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { ConditionEvaluator } = require("../ast/ConditionEvaluator");
const { EffectLabelFormatter } = require("../ast/EffectLabelFormatter");
const { EffectMutationReverser } = require("../ast/EffectMutationReverser");
const { ActionTelegraphService } = require("./ActionTelegraphService");
const { BattleCharacterClassifier } = require("./BattleCharacterClassifier");
const { BattleService } = require("./BattleService");
const { BattleTriggerService } = require("./BattleTriggerService");
const { ChronicleRollbackService } = require("./ChronicleRollbackService");
const { NegateSuppressionService } = require("./NegateSuppressionService");
const { TriggeredEffectService } = require("./TriggeredEffectService");
const { formatCardLink } = require("../utils/gameLogFormatter");
const logger = require("../utils/logger");

const BOARD_WATCHER_TYPES = ["fortress", "artifact", "site", "covenant", "curse"];

/**
 * Handles REG v11.1.0 Replacement Effects (`would_be_*` triggers with `instead` modifier).
 * Intercepts targets immediately before original effect execution (after Special Initiative).
 */
class ReplacementEffectService {
  /** Returns true if an AST ability carries an `instead` modifier. */
  static hasInsteadModifier(ability) {
    return Array.isArray(ability?.modifiers) && ability.modifiers.some((m) =>
      String(typeof m === "string" ? m : (m?.modifier_type || m?.type || "")).toLowerCase() === "instead"
    );
  }

  /** Read-only check returning true if at least one target currently has an eligible replacement. */
  static hasMatchingReplacement(room, actingPlayer, targets, eventResolver, context = {}) {
    if (!this._canIntercept(room, targets)) return false;
    const { item = null, sourceCard = null, options = {} } = context;
    const declinedKeys = new Set([...(item?._declinedReplacementKeys || []), ...(options.declinedReplacementKeys || [])]);
    const visitedKeys = new Set(options._replacementVisitedKeys || []);
    return targets.some((entry) => {
      if (!entry?.card) return false;
      const events = typeof eventResolver === "function" ? eventResolver(entry) : eventResolver;
      return this._findMatchingDescriptors(room, entry.card, events, { actingPlayer, sourceCard, declinedKeys, visitedKeys }).length > 0;
    });
  }

  /**
   * Intercepts candidate targets with matching `would_*` + `instead` abilities prior to execution.
   */
  static interceptTargets(room, actingPlayer, targets, eventResolver, context = {}) {
    const empty = { awaitingConfirmation: false, remainingTargets: targets || [], replacedTargets: [], replacementSnapshots: [], logEntries: [], battlefieldAffected: false };
    if (!this._canIntercept(room, targets)) return empty;

    const { item = null, sourceCard = null, originalAction = "", options = {}, extraResumeOptions = {} } = context;
    const alreadyReplacedIds = new Set(options.alreadyReplacedIds || []);
    const acceptedKeys = new Set([...(item?._acceptedReplacementKeys || []), ...(options.acceptedReplacementKeys || [])]);
    const declinedKeys = new Set([...(item?._declinedReplacementKeys || []), ...(options.declinedReplacementKeys || [])]);
    const visitedKeys = new Set(options._replacementVisitedKeys || []);
    const remainingTargets = [];
    const replacedTargets = [];
    const replacementSnapshots = [];
    const logEntries = [];
    let battlefieldAffected = false;

    for (const entry of targets) {
      const card = entry?.card;
      if (!card) continue;
      if (alreadyReplacedIds.has(card.id)) {
        replacedTargets.push(entry);
        continue;
      }
      const events = typeof eventResolver === "function" ? eventResolver(entry) : eventResolver;
      const descriptors = this._findMatchingDescriptors(room, card, events, { actingPlayer, sourceCard, declinedKeys, visitedKeys });
      let wasReplaced = false;

      for (const desc of descriptors) {
        if (Boolean(desc.ability.is_optional) && !acceptedKeys.has(desc.key)) {
          if (options.nonInteractiveOnly || !item || !room.state?.effectChronicle) continue;
          for (const snap of replacementSnapshots) ChronicleRollbackService.recordPartialSnapshot(room, snap);
          item._pendingReplacement = {
            key: desc.key, watcherCardId: desc.watcher.id, abilityId: desc.ability.ability_id,
            controllerId: desc.controllerId, targetCardId: card.id, eventName: desc.matchedEvent, originalAction,
            promptText: EffectLabelFormatter.formatOptionalPromptText(desc.ability.effects?.[0], desc.watcher, item),
            resumeOptions: {
              ...options, targetCardIds: targets.map((t) => t.card?.id).filter(Boolean),
              specialInitiativeDeclined: Boolean(options.specialInitiativeDeclined), resumingFromReplacement: true,
              alreadyReplacedIds: Array.from(alreadyReplacedIds), ...extraResumeOptions,
            },
          };
          room.state.effectChronicle.priorityPlayerId = desc.controllerId;
          this.sendPendingReplacementPrompt(room, item);
          return { awaitingConfirmation: true, pendingReplacement: item._pendingReplacement, remainingTargets: [], replacedTargets, replacementSnapshots: [], logEntries, battlefieldAffected };
        }
        const exec = this._executeReplacement(room, desc, card, visitedKeys);
        if (!exec.succeeded) continue;
        wasReplaced = true;
        alreadyReplacedIds.add(card.id);
        replacedTargets.push(entry);
        replacementSnapshots.push(...exec.snapshots);
        logEntries.push(...exec.logEntries);
        if (exec.battlefieldAffected) battlefieldAffected = true;
        break;
      }
      if (!wasReplaced) remainingTargets.push(entry);
    }
    if (replacedTargets.length > 0) this.clearResolvedSpecialInitiative(room, item, remainingTargets);
    return { awaitingConfirmation: false, remainingTargets, replacedTargets, replacementSnapshots, logEntries, battlefieldAffected };
  }

  /** Clears Special Initiative state when `instead` avoids/replaces the battle removal. */
  static clearResolvedSpecialInitiative(room, item, remainingTargets = []) {
    const siPlayerId = room?.state?.battle?.specialInitiativePlayerId || item?.pendingSpecialInitiative?.targetOwnerId || "";
    if (!siPlayerId && !item?.pendingSpecialInitiative && !room?._pendingSpecialInitiativeItem) return false;

    const remChars = (remainingTargets || []).map((t) => t?.card || t)
      .filter((c) => c && c.zone === ZONES.BATTLEFIELD && (c.controllerId || c.ownerId) === siPlayerId && (BattleCharacterClassifier.isHero(c) || BattleCharacterClassifier.isEvilCharacter(c)));
    if (remChars.length > 0 && BattleCharacterClassifier.isLastCharacterInBattle(room.state?.battlefield || [], remChars, siPlayerId)) return false;

    if (room.state?.battle) room.state.battle.specialInitiativePlayerId = "";
    if (item) item.pendingSpecialInitiative = null;
    if (room._pendingSpecialInitiativeItem === item || room._pendingSpecialInitiativeItem?.pendingSpecialInitiative) room._pendingSpecialInitiativeItem = null;
    room._activeSpecialInitiativeContext = null;
    ActionTelegraphService.clear(room, { sourceCardId: item?.cardId });
    BattleService.recalculate(room);
    return true;
  }

  /** Sends optional confirmation prompt for a pending replacement ability. */
  static sendPendingReplacementPrompt(room, item) {
    const pending = item?._pendingReplacement;
    if (!room || !pending) return;
    const watcher = room.cardLookup?.get(pending.watcherCardId);
    const client = room.clients?.find((c) => c.sessionId === pending.controllerId);
    if (client && typeof client.send === "function") {
      client.send(AST_MESSAGES.REQUEST_OPTIONAL_ABILITY, {
        abilityId: pending.abilityId, itemId: item.id, cardId: pending.watcherCardId,
        cardTitle: watcher?.Name || "Card",
        promptText: pending.promptText || `Activate replacement effect on ${watcher?.Name || "Card"}?`,
        action: "replace", cardImageFile: watcher?.ImageFile || "", templateId: watcher?.templateId || "", isReplacement: true,
      });
    }
  }

  /** @private */
  static _canIntercept(room, targets) {
    const isArena = Boolean(room?.state?.isArenaMode ?? room?.state?.isSandboxMode);
    return Boolean(room?.state && !isArena && !(room._isReactivatingEffects > 0) && (room._replacementDepth || 0) < 4 && Array.isArray(targets) && targets.length > 0);
  }

  /** @private */
  static _findMatchingDescriptors(room, targetCard, rawEvents, ctx) {
    const eventSet = new Set((Array.isArray(rawEvents) ? rawEvents : [rawEvents]).map((e) => String(e || "").trim().toLowerCase()).filter(Boolean));
    if (eventSet.size === 0) return [];
    const descriptors = [];
    for (const watcher of TriggeredEffectService._collectCandidateCards(room, {}, [targetCard])) {
      const controllerId = watcher.controllerId || watcher.ownerId || "";
      const controllerPlayer = room.state.players?.get(controllerId) || null;
      if (!controllerPlayer) continue;
      const resolveOpts = { actionType: ActionType.ACTIVATE_ABILITY, inGameType: watcher.inGameType, inGameAlignment: watcher.inGameAlignment, isStarCard: watcher.IsStarCard, card: watcher };
      const abilities = AbilityLookup.resolveAbilities(watcher.templateId, resolveOpts);
      const sideModifiers = AbilityLookup.getSideLimitModifiers(watcher.templateId, resolveOpts);
      for (const ability of abilities || []) {
        const matchedEvent = this._matchesReplacementAbility(room, watcher, controllerPlayer, controllerId, ability, targetCard, eventSet, sideModifiers, ctx);
        if (matchedEvent) {
          descriptors.push({
            key: `${watcher.id}:${ability.ability_id}:${targetCard.id}`,
            watcher, controllerId, controllerPlayer, ability, matchedEvent,
            isOptional: Boolean(ability.is_optional),
          });
        }
      }
    }
    return TriggeredEffectService._sortByActionPriority(room, descriptors);
  }

  /** @private */
  static _matchesReplacementAbility(room, watcher, watcherOwner, controllerId, ability, targetCard, eventSet, sideModifiers, ctx) {
    if (!ability || String(ability.activation_mode || "").toLowerCase() !== AST_ACTIVATION_MODES.TRIGGERED) return null;
    if (AbilityLookup.isStarAbility(ability, { isStarCard: Boolean(watcher.IsStarCard) }) || AbilityLookup.isPassiveModifierAbility(ability)) return null;
    if (!this.hasInsteadModifier(ability)) return null;

    const matchedEvent = BattleCharacterClassifier.normalizeTriggerEvents(ability.trigger_event).find((ev) => eventSet.has(ev));
    if (!matchedEvent || !BattleTriggerService._isSupportedAstAbility(ability)) return null;

    const key = `${watcher.id}:${ability.ability_id}:${targetCard.id}`;
    if (ctx.declinedKeys.has(key) || ctx.visitedKeys.has(key)) return null;
    if (!ability.trigger_subject && watcher.id !== targetCard.id) {
      const watcherType = watcher.inGameType || watcher.Type || "";
      const isBoardWatcher = BOARD_WATCHER_TYPES.some((t) => matchesTargetType(watcher, t, watcherType));
      if (!isBoardWatcher || ability.effects?.[0]?.target?.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF) return null;
    }
    if (!BattleTriggerService.matchesTriggerParticipants(ability, { room, player: watcherOwner, card: watcher, subjectCard: targetCard, triggerSourceCard: ctx.sourceCard || null })) return null;
    if (NegateSuppressionService.isAbilitySuppressed(room, watcher, ability)) return null;
    if (!AbilityActivationTracker.canActivate(room, { playerId: controllerId, card: watcher, ability, sideModifiers }).allowed) return null;
    if (!ConditionEvaluator.evaluate(ability.conditions, { room, player: watcherOwner, card: watcher }).valid) return null;
    return this._isBlockedByProtection(room, watcher, ability, targetCard) ? null : matchedEvent;
  }

  /** @private */
  static _isBlockedByProtection(room, watcher, ability, targetCard) {
    const step = AbilityLookup.getOrderedAbilitySteps(ability)[0];
    const mode = step?.target?.selection_mode;
    if (!step?.action || step.action === AST_ACTIONS.DRAW || mode === AST_SELECTION_MODES.MANUAL_CONTROLLER || mode === AST_SELECTION_MODES.MANUAL_OPPONENT) return false;
    const intended = mode === AST_SELECTION_MODES.AUTOMATIC_SELF ? watcher : targetCard;
    return Boolean(intended && ProtectionService.isProtected(intended, watcher, step.action, { room, actorCard: watcher }));
  }

  /** @private */
  static _executeReplacement(room, desc, targetCard, visitedKeys) {
    const { TargetSelectionService } = require("../ast/TargetSelectionService");
    const prevZone = targetCard.zone;
    const replItem = { id: `repl_${desc.key}_${Date.now()}`, cardId: desc.watcher.id, controllerId: desc.controllerId, abilityId: desc.ability.ability_id, actionType: ActionType.ACTIVATE_ABILITY };
    const step0 = AbilityLookup.getOrderedAbilitySteps(desc.ability)[0];
    const mode = step0?.target?.selection_mode;
    const canBindOriginal = step0?.action !== AST_ACTIONS.DRAW && mode !== AST_SELECTION_MODES.AUTOMATIC_SELF && mode !== AST_SELECTION_MODES.MANUAL_CONTROLLER && mode !== AST_SELECTION_MODES.MANUAL_OPPONENT;
    const targetMatchesReplacement = canBindOriginal && (!step0?.target || TargetSelectionService.matchesFilter(targetCard, step0.target, {
      room, actingPlayer: desc.controllerPlayer, sourceCard: desc.watcher, actionType: step0.action,
      candidateZone: targetCard.zone, candidateOwnerId: targetCard.controllerId || targetCard.ownerId,
    }));
    const replOptions = { skipSpecialInitiative: true, _replacementVisitedKeys: [...visitedKeys, desc.key], ...(targetMatchesReplacement ? { targetCardIds: [targetCard.id] } : {}) };

    const { AstEffectRunner } = require("../ast/AstEffectRunner");
    room._replacementDepth = (room._replacementDepth || 0) + 1;
    let res;
    try {
      res = AstEffectRunner.runAbility(desc.ability, { room, player: desc.controllerPlayer, card: desc.watcher, item: replItem, options: replOptions });
    } finally {
      room._replacementDepth = Math.max(0, (room._replacementDepth || 1) - 1);
    }
    const complete = Boolean(res?.handled && !res.limitReached && !res.negatedByOngoing && !res.noValidTargets && !res.awaitingTargetSelection && !res.awaitingConfirmation && !res.awaitingSpecialInitiative && Array.isArray(res.snapshots) && res.snapshots.some((s) => AstEffectRunner.isCostSnapshotPaid(s)));
    if (!complete) {
      if (Array.isArray(res?.snapshots) && res.snapshots.length > 0) EffectMutationReverser.revertSnapshots(room, res.snapshots, desc.controllerPlayer, { isUndo: true });
      logger.debug(`[ReplacementEffectService] Replacement '${desc.ability.ability_id}' did not complete cleanly; falling back to original effect.`);
      return { succeeded: false };
    }
    const battlefieldAffected = prevZone === ZONES.BATTLEFIELD || targetCard.zone === ZONES.BATTLEFIELD || res.snapshots.some((s) => (s.movedCards || []).some((m) => m.fromZone === ZONES.BATTLEFIELD || m.toZone === ZONES.BATTLEFIELD));
    return {
      succeeded: true, snapshots: res.snapshots, battlefieldAffected,
      logEntries: [`${formatCardLink(desc.watcher)} replaces effect on ${formatCardLink(targetCard)} instead.`, ...(res.logEntries || [])],
    };
  }
}

module.exports = { ReplacementEffectService };

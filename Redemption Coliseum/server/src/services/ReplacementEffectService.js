// server/src/services/ReplacementEffectService.js
const {
  AST_ACTIONS,
  AST_ACTIVATION_MODES,
  AST_MESSAGES,
  AST_SCOPES,
  AST_SELECTION_MODES,
} = require("../../../shared/astConstants");
const { ActionType } = require("../../../shared/actions");
const { ZONES } = require("../../../shared/zones");
const { matchesTargetType } = require("../../../shared/cardHierarchy");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const { ProtectionService } = require("../../../shared/rules/ProtectionService");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { ConditionEvaluator } = require("../ast/ConditionEvaluator");
const { EffectLabelFormatter } = require("../ast/EffectLabelFormatter");
const { EffectMutationReverser } = require("../ast/EffectMutationReverser");
const { parseTargetCount } = require("../ast/TargetCountResolver");
const { ActionTelegraphService } = require("./ActionTelegraphService");
const { BattleCharacterClassifier } = require("./BattleCharacterClassifier");
const { BattleService } = require("./BattleService");
const { BattleTriggerService } = require("./BattleTriggerService");
const { ChronicleRollbackService } = require("./ChronicleRollbackService");
const { NegateSuppressionService } = require("./NegateSuppressionService");
const { ReplacementSpecParser } = require("./ReplacementSpecParser");
const { TriggeredEffectService } = require("./TriggeredEffectService");
const { formatCardLink } = require("../utils/gameLogFormatter");
const logger = require("../utils/logger");

const BOARD_WATCHER_TYPES = ["fortress", "artifact", "site", "covenant", "curse"];

/**
 * Handles REG v11.1.0 Replacement Effects:
 * - External `would_be_*` triggered abilities with `instead` modifier
 * - Self-ability `instead` modifiers with structured `replacement_params` / `replacement_effects`
 *   or strict text-based `{ trigger_event, replace_with_action }` specifications.
 */
class ReplacementEffectService {
  /** Returns true if an AST ability carries an `instead` modifier. */
  static hasInsteadModifier(ability) {
    return Array.isArray(ability?.modifiers) && ability.modifiers.some((m) => ReplacementSpecParser.isInsteadModifier(m));
  }

  /** Read-only check returning true if at least one target currently has an eligible replacement. */
  static hasMatchingReplacement(room, actingPlayer, targets, eventResolver, context = {}) {
    if (!this._canIntercept(room, targets, context.options)) return false;
    const { item = null, sourceCard = null, ability = null, originalAction = "", options = {} } = context;
    const declinedKeys = new Set([...(item?._declinedReplacementKeys || []), ...(options.declinedReplacementKeys || [])]);
    const visitedKeys = new Set(options._replacementVisitedKeys || []);
    return targets.some((entry) => {
      if (!entry?.card) return false;
      const events = typeof eventResolver === "function" ? eventResolver(entry) : eventResolver;
      const selfDescs = this._findSelfReplacementSpecs(room, actingPlayer, entry, ability, sourceCard, originalAction, events, declinedKeys, visitedKeys);
      if (selfDescs.length > 0) return true;
      return this._findMatchingDescriptors(room, entry.card, events, { actingPlayer, sourceCard, declinedKeys, visitedKeys }).length > 0;
    });
  }

  /**
   * Intercepts candidate targets with matching self-ability or external `instead` replacements
   * prior to executing the primary action.
   */
  static interceptTargets(room, actingPlayer, targets, eventResolver, context = {}) {
    const { item = null, sourceCard = null, ability = null, originalAction = "", options = {}, extraResumeOptions = {} } = context;
    const priorSnapshots = Array.isArray(options.replacementSnapshots) ? [...options.replacementSnapshots] : [];
    const priorLogs = Array.isArray(options.replacementLogEntries) ? [...options.replacementLogEntries] : [];
    const empty = {
      awaitingConfirmation: false,
      awaitingTargetSelection: false,
      remainingTargets: targets || [],
      replacedTargets: [],
      replacementSnapshots: priorSnapshots,
      logEntries: priorLogs,
      battlefieldAffected: false,
    };
    if (!this._canIntercept(room, targets, options)) return empty;

    const alreadyReplacedIds = new Set(options.alreadyReplacedIds || []);
    const acceptedKeys = new Set([...(item?._acceptedReplacementKeys || []), ...(options.acceptedReplacementKeys || [])]);
    const declinedKeys = new Set([...(item?._declinedReplacementKeys || []), ...(options.declinedReplacementKeys || [])]);
    const visitedKeys = new Set(options._replacementVisitedKeys || []);
    const remainingTargets = [];
    const replacedTargets = [];
    const replacementSnapshots = [...priorSnapshots];
    const newSnapshots = [];
    const logEntries = [...priorLogs];
    let battlefieldAffected = false;

    for (const entry of targets) {
      const card = entry?.card;
      if (!card) continue;
      if (alreadyReplacedIds.has(card.id)) {
        replacedTargets.push(entry);
        continue;
      }

      const events = typeof eventResolver === "function" ? eventResolver(entry) : eventResolver;
      const selfDescs = this._findSelfReplacementSpecs(room, actingPlayer, entry, ability, sourceCard, originalAction, events, declinedKeys, visitedKeys);
      const watcherDescs = this._findMatchingDescriptors(room, card, events, { actingPlayer, sourceCard, declinedKeys, visitedKeys });
      const allDescs = [...selfDescs, ...watcherDescs];
      let wasReplaced = false;

      for (const desc of allDescs) {
        if (desc.isOptional && !acceptedKeys.has(desc.key)) {
          if (options.nonInteractiveOnly || !item || !room.state?.effectChronicle) continue;
          for (const snap of newSnapshots) ChronicleRollbackService.recordPartialSnapshot(room, snap);
          item._pendingReplacement = {
            key: desc.key,
            watcherCardId: desc.watcher?.id || sourceCard?.id || "",
            abilityId: desc.ability?.ability_id || ability?.ability_id || "",
            controllerId: desc.controllerId,
            targetCardId: card.id,
            eventName: desc.matchedEvent,
            originalAction,
            promptText: desc.promptText || EffectLabelFormatter.formatOptionalPromptText(desc.ability?.effects?.[0], desc.watcher, item),
            resumeOptions: {
              ...options,
              targetCardIds: targets.map((t) => t.card?.id).filter(Boolean),
              specialInitiativeDeclined: Boolean(options.specialInitiativeDeclined),
              resumingFromReplacement: true,
              alreadyReplacedIds: Array.from(alreadyReplacedIds),
              replacementSnapshots,
              replacementLogEntries: logEntries,
              ...extraResumeOptions,
            },
          };
          room.state.effectChronicle.priorityPlayerId = desc.controllerId;
          this.sendPendingReplacementPrompt(room, item);
          return {
            awaitingConfirmation: true,
            awaitingTargetSelection: false,
            pendingReplacement: item._pendingReplacement,
            remainingTargets: [],
            replacedTargets,
            replacementSnapshots: [],
            logEntries,
            battlefieldAffected,
          };
        }

        if (desc.kind === "self_spec") {
          const selfRes = this._processSelfSpec(room, actingPlayer, entry, desc, {
            item,
            sourceCard,
            originalAction,
            targets,
            options,
            extraResumeOptions,
            alreadyReplacedIds,
            replacementSnapshots,
            logEntries,
            visitedKeys,
          });
          if (selfRes.awaitingTargetSelection) {
            return {
              awaitingConfirmation: false,
              awaitingTargetSelection: true,
              pendingReplacementSelection: selfRes.pendingReplacementSelection,
              eligible: selfRes.eligible,
              remainingTargets: [],
              replacedTargets,
              replacementSnapshots: [],
              logEntries,
              battlefieldAffected,
            };
          }
          if (!selfRes.succeeded) continue;
          wasReplaced = true;
          alreadyReplacedIds.add(card.id);
          replacedTargets.push(entry);
          replacementSnapshots.push(...selfRes.snapshots);
          newSnapshots.push(...selfRes.snapshots);
          logEntries.push(...selfRes.logEntries);
          if (selfRes.battlefieldAffected) battlefieldAffected = true;
          break;
        }

        const exec = this._executeReplacement(room, desc, card, visitedKeys);
        if (!exec.succeeded) continue;
        wasReplaced = true;
        alreadyReplacedIds.add(card.id);
        replacedTargets.push(entry);
        replacementSnapshots.push(...exec.snapshots);
        newSnapshots.push(...exec.snapshots);
        logEntries.push(...exec.logEntries);
        if (exec.battlefieldAffected) battlefieldAffected = true;
        break;
      }

      if (!wasReplaced) remainingTargets.push(entry);
    }

    if (replacedTargets.length > 0) this.clearResolvedSpecialInitiative(room, item, remainingTargets);
    return {
      awaitingConfirmation: false,
      awaitingTargetSelection: false,
      remainingTargets,
      replacedTargets,
      replacementSnapshots,
      logEntries,
      battlefieldAffected,
    };
  }

  /**
   * Executes a pending manual target selection for a replacement effect and returns
   * resume data so the caller can continue resolving the original Chronicle item.
   */
  static completePendingSelection(room, item, selectedCardIds, selectingPlayer) {
    const pending = item?._pendingReplacementSelection;
    if (!pending) return { succeeded: false, error: "NO_PENDING_REPLACEMENT_SELECTION" };
    item._pendingReplacementSelection = null;

    const actorPlayer = selectingPlayer || room?.state?.players?.get(pending.controllerId);
    const sourceCard = pending.watcherCardId ? room?.cardLookup?.get(pending.watcherCardId) : null;
    const targetCard = pending.targetCardId ? room?.cardLookup?.get(pending.targetCardId) : null;
    const targetZoneBefore = targetCard?.zone || "";
    const exec = this._runReplacementEffects(
      room,
      actorPlayer,
      sourceCard,
      item,
      pending.replacementEffects || [],
      selectedCardIds,
      pending.visitedKeys || []
    );

    if (!exec.succeeded) {
      logger.debug(`[ReplacementEffectService] Manual replacement selection did not complete; falling back to original effect.`);
      const declinedKeys = new Set(pending.resumeOptions?.declinedReplacementKeys || []);
      if (pending.key) declinedKeys.add(pending.key);
      return {
        succeeded: false,
        battlefieldAffected: false,
        resumeOptions: {
          ...(pending.resumeOptions || {}),
          accepted: true,
          resumingFromReplacement: true,
          declinedReplacementKeys: Array.from(declinedKeys),
          alreadyReplacedIds: pending.alreadyReplacedIds || [],
          replacementSnapshots: pending.accumulatedReplacementSnapshots || [],
          replacementLogEntries: pending.accumulatedLogEntries || [],
        },
      };
    }

    const alreadyReplacedIds = Array.from(new Set([...(pending.alreadyReplacedIds || []), pending.targetCardId].filter(Boolean)));
    const sourceLabel = sourceCard ? formatCardLink(sourceCard) : "Replacement effect";
    const targetLabel = targetCard ? formatCardLink(targetCard) : "target";
    const logLine = `${sourceLabel} replaces ${pending.originalAction || "effect"} on ${targetLabel} instead.`;
    const battlefieldAffected =
      exec.battlefieldAffected ||
      targetZoneBefore === ZONES.BATTLEFIELD ||
      targetCard?.zone === ZONES.BATTLEFIELD;

    return {
      succeeded: true,
      battlefieldAffected,
      snapshots: exec.snapshots,
      logEntries: [logLine, ...exec.logEntries],
      resumeOptions: {
        ...(pending.resumeOptions || {}),
        accepted: true,
        resumingFromReplacement: true,
        alreadyReplacedIds,
        replacementSnapshots: [...(pending.accumulatedReplacementSnapshots || []), ...exec.snapshots],
        replacementLogEntries: [...(pending.accumulatedLogEntries || []), logLine, ...exec.logEntries],
      },
    };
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
        abilityId: pending.abilityId,
        itemId: item.id,
        cardId: pending.watcherCardId,
        cardTitle: watcher?.Name || "Card",
        promptText: pending.promptText || `Activate replacement effect on ${watcher?.Name || "Card"}?`,
        action: "replace",
        cardImageFile: watcher?.ImageFile || "",
        templateId: watcher?.templateId || "",
        isReplacement: true,
      });
    }
  }

  /** Sends target selection prompt to the deciding player for a pending replacement effect. */
  static sendPendingReplacementSelectionPrompt(room, item, actingPlayer = null) {
    const pending = item?._pendingReplacementSelection;
    if (!room || !pending) return;
    const client = room.clients?.find((c) => c.sessionId === pending.controllerId);
    if (client && typeof client.send === "function") {
      client.send(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
        abilityId: pending.abilityId || "",
        itemId: item.id,
        sourceCardId: pending.watcherCardId || item.cardId || "",
        action: pending.replacementEffects?.[0]?.action || pending.originalAction || "",
        promptText: pending.promptText,
        targetType: "card",
        targetZone: pending.targetZone || ZONES.HAND,
        isPileTarget: false,
        eligibleCardIds: pending.eligibleCardIds,
        eligiblePiles: [],
        minTargets: pending.minTargets,
        maxTargets: pending.maxTargets,
        canCancel: Boolean(pending.isOptional),
        isReplacement: true,
      });
    }
    if (actingPlayer && actingPlayer.sessionId !== pending.controllerId) {
      const opponentPlayer = room.state?.players?.get(pending.controllerId);
      const actingClient = room.clients?.find((c) => c.sessionId === actingPlayer.sessionId);
      if (actingClient && typeof actingClient.send === "function") {
        actingClient.send("gameToast", {
          message: `Waiting for ${opponentPlayer?.name || "Opponent"} to select a replacement card...`,
          type: "info",
        });
      }
    }
  }

  /** @private */
  static _canIntercept(room, targets, options = {}) {
    const isArena = Boolean(room?.state?.isArenaMode ?? room?.state?.isSandboxMode);
    return Boolean(
      room?.state &&
      !isArena &&
      !options?.skipReplacementCheck &&
      !(room._isReactivatingEffects > 0) &&
      (room._replacementDepth || 0) < 4 &&
      Array.isArray(targets) &&
      targets.length > 0
    );
  }

  /** @private */
  static _findSelfReplacementSpecs(room, actingPlayer, entry, ability, sourceCard, originalAction, rawEvents, declinedKeys, visitedKeys) {
    const card = entry?.card;
    if (!ability || !card || !this.hasInsteadModifier(ability)) return [];
    if (String(ability.activation_mode || "").toLowerCase() === AST_ACTIVATION_MODES.TRIGGERED) return [];

    const eventSet = new Set((Array.isArray(rawEvents) ? rawEvents : [rawEvents]).map((e) => String(e || "").trim().toLowerCase()).filter(Boolean));
    const specs = ReplacementSpecParser.extractSpecs(ability, { originalAction });
    const matched = [];

    for (const spec of specs) {
      const key = `self:${sourceCard?.id || ""}:${ability.ability_id || "ab"}:${spec.specIndex}:${card.id}`;
      if (declinedKeys.has(key) || visitedKeys.has(key)) continue;
      if (spec.trigger && !ReplacementSpecParser.matchesTrigger(spec.trigger, { card, originalAction, eventSet, matchesTargetTypeFn: matchesTargetType })) {
        continue;
      }
      const actorPlayer = this._resolveSpecActorPlayer(room, actingPlayer, entry, spec.actorRole);
      if (!actorPlayer) continue;
      if (spec.conditions?.length > 0 && !ConditionEvaluator.evaluate(spec.conditions, { room, player: actorPlayer, card: sourceCard || card }).valid) {
        continue;
      }

      if (spec.replaceOriginalTarget) {
        const step0 = spec.effects[0];
        if (step0?.action && ProtectionService.isProtected(card, sourceCard || card, step0.action, { room, actorCard: sourceCard || card })) {
          continue;
        }
        matched.push({
          kind: "self_spec",
          key,
          spec,
          ability,
          watcher: sourceCard || card,
          controllerId: actorPlayer.sessionId,
          actorPlayer,
          matchedEvent: spec.rawTriggerEvent || originalAction,
          isOptional: Boolean(spec.isOptional),
          eligibleCards: [card],
          minTargets: 1,
          maxTargets: 1,
          targetZone: card.zone || ZONES.TERRITORY,
          promptText: `${sourceCard?.Name || "Card"}: ${spec.rawReplaceWithAction}?`,
        });
        continue;
      }

      const evalTarget = this._resolveSelfSpecEligibleCards(room, actorPlayer, sourceCard, spec.effects[0]);
      if (evalTarget.eligibleCards.length === 0 || evalTarget.eligibleCards.length < evalTarget.minTargets) {
        continue;
      }
      const zoneLabel = String(evalTarget.targetZone || "hand").replace(/_/g, " ");
      matched.push({
        kind: "self_spec",
        key,
        spec,
        ability,
        watcher: sourceCard || card,
        controllerId: actorPlayer.sessionId,
        actorPlayer,
        matchedEvent: spec.rawTriggerEvent || originalAction,
        isOptional: Boolean(spec.isOptional),
        eligibleCards: evalTarget.eligibleCards,
        minTargets: evalTarget.minTargets,
        maxTargets: evalTarget.maxTargets,
        targetZone: evalTarget.targetZone,
        isAll: evalTarget.isAll,
        promptText: `${sourceCard?.Name || "Card"}: Select ${evalTarget.maxTargets} card(s) from your ${zoneLabel} to ${spec.effects[0].action} instead.`,
      });
    }
    return matched;
  }

  /** @private */
  static _resolveSpecActorPlayer(room, actingPlayer, entry, actorRole) {
    if (actorRole === "target_owner") {
      const ownerId = entry?.owner?.sessionId || entry?.card?.controllerId || entry?.card?.ownerId;
      return (ownerId && room.state.players?.get(ownerId)) || entry?.owner || actingPlayer;
    }
    if (actorRole === "opponent") {
      return Array.from(room.state.players?.values() || []).find((p) => p.sessionId !== actingPlayer?.sessionId) || null;
    }
    return actingPlayer;
  }

  /** @private */
  static _resolveSelfSpecEligibleCards(room, actorPlayer, sourceCard, effect) {
    const { TargetSelectionService } = require("../ast/TargetSelectionService");
    const targetDef = effect?.target || {};
    const zones = TargetSelectionService.resolveZonesForAction(targetDef.scope || [AST_SCOPES.HAND], effect?.action, targetDef);
    const { count, isAll } = parseTargetCount(targetDef, effect?.count, { room, player: actorPlayer, sourceCard });
    const eligibleCards = [];
    const seen = new Set();

    for (const zName of zones) {
      const cards = TargetSelectionService.getLogicalZoneCards(room, actorPlayer, zName);
      for (const c of cards) {
        if (!c || seen.has(c.id)) continue;
        if (TargetSelectionService.matchesFilter(c, targetDef, {
          room,
          actingPlayer: actorPlayer,
          sourceCard,
          actionType: effect?.action,
          candidateZone: zName,
          candidateOwnerId: actorPlayer.sessionId,
        })) {
          seen.add(c.id);
          eligibleCards.push(c);
        }
      }
    }

    const minTargets = isAll ? 1 : Math.min(Math.max(1, count || 1), eligibleCards.length);
    const maxTargets = isAll ? eligibleCards.length : Math.min(Math.max(1, count || 1), eligibleCards.length);
    return {
      eligibleCards,
      minTargets: eligibleCards.length === 0 ? 0 : minTargets,
      maxTargets,
      targetZone: zones[0] || ZONES.HAND,
      isAll: Boolean(isAll),
    };
  }

  /** @private */
  static _processSelfSpec(room, actingPlayer, entry, desc, ctx) {
    const { spec, actorPlayer, eligibleCards, minTargets, maxTargets, targetZone, isAll } = desc;
    const card = entry.card;
    const step0 = spec.effects[0];
    const mode = step0?.target?.selection_mode;
    const requiresManualChoice =
      !spec.replaceOriginalTarget &&
      !isAll &&
      (mode === AST_SELECTION_MODES.MANUAL_CONTROLLER || mode === AST_SELECTION_MODES.MANUAL_OPPONENT) &&
      eligibleCards.length > maxTargets;

    if (requiresManualChoice) {
      const eligible = {
        targetType: "card",
        targetZone,
        eligibleCardIds: eligibleCards.map((c) => c.id),
        eligiblePiles: [],
        minTargets,
        maxTargets,
        canCancel: Boolean(desc.isOptional),
        selectingPlayerId: actorPlayer.sessionId,
        promptText: desc.promptText,
      };
      const pendingSelection = {
        key: desc.key,
        watcherCardId: desc.watcher?.id || ctx.sourceCard?.id || "",
        abilityId: desc.ability?.ability_id || "",
        controllerId: actorPlayer.sessionId,
        targetCardId: card.id,
        originalAction: ctx.originalAction,
        replacementEffects: spec.effects,
        eligibleCardIds: eligible.eligibleCardIds,
        minTargets,
        maxTargets,
        targetZone,
        isOptional: Boolean(desc.isOptional),
        promptText: desc.promptText,
        alreadyReplacedIds: Array.from(ctx.alreadyReplacedIds),
        accumulatedReplacementSnapshots: [...ctx.replacementSnapshots],
        accumulatedLogEntries: [...ctx.logEntries],
        visitedKeys: [...ctx.visitedKeys, desc.key],
        resumeOptions: {
          ...ctx.options,
          targetCardIds: ctx.targets.map((t) => t.card?.id).filter(Boolean),
          specialInitiativeDeclined: Boolean(ctx.options.specialInitiativeDeclined),
          resumingFromReplacement: true,
          ...ctx.extraResumeOptions,
        },
      };
      if (ctx.item) {
        ctx.item._pendingReplacementSelection = pendingSelection;
        if (room.state?.effectChronicle) {
          room.state.effectChronicle.priorityPlayerId = actorPlayer.sessionId;
        }
        this.sendPendingReplacementSelectionPrompt(room, ctx.item, actingPlayer);
      }
      return {
        succeeded: false,
        awaitingTargetSelection: true,
        pendingReplacementSelection: pendingSelection,
        eligible,
      };
    }

    const chosenIds = (isAll || spec.replaceOriginalTarget)
      ? eligibleCards.map((c) => c.id)
      : eligibleCards.slice(0, maxTargets).map((c) => c.id);

    const exec = this._runReplacementEffects(
      room,
      actorPlayer,
      desc.watcher || ctx.sourceCard,
      ctx.item,
      spec.effects,
      chosenIds,
      [...ctx.visitedKeys, desc.key]
    );
    if (!exec.succeeded) return { succeeded: false };

    const sourceLabel = formatCardLink(desc.watcher || ctx.sourceCard || card);
    return {
      succeeded: true,
      snapshots: exec.snapshots,
      battlefieldAffected: exec.battlefieldAffected || card.zone === ZONES.BATTLEFIELD,
      logEntries: [
        `${sourceLabel} replaces ${ctx.originalAction || "effect"} on ${formatCardLink(card)} instead.`,
        ...exec.logEntries,
      ],
    };
  }

  /** @private */
  static _runReplacementEffects(room, actorPlayer, sourceCard, item, effects, selectedCardIds, visitedKeys) {
    const { AstEffectRunner } = require("../ast/AstEffectRunner");
    if (!actorPlayer || !Array.isArray(effects) || effects.length === 0) return { succeeded: false };

    const snapshots = [];
    const logEntries = [];
    let battlefieldAffected = false;
    room._replacementDepth = (room._replacementDepth || 0) + 1;

    try {
      for (let i = 0; i < effects.length; i++) {
        const eff = effects[i];
        const res = AstEffectRunner.runSingleEffect(eff, {
          room,
          player: actorPlayer,
          card: sourceCard,
          item,
          options: {
            targetCardIds: i === 0 ? selectedCardIds : undefined,
            skipReplacementCheck: true,
            skipSpecialInitiative: true,
            _replacementVisitedKeys: visitedKeys,
          },
          previousSnapshot: snapshots[snapshots.length - 1] || null,
        });
        const ok = Boolean(
          res?.handled &&
          !res.awaitingTargetSelection &&
          !res.awaitingConfirmation &&
          !res.awaitingSpecialInitiative &&
          res.snapshot &&
          AstEffectRunner.isCostSnapshotPaid(res.snapshot)
        );
        if (!ok) {
          if (snapshots.length > 0) EffectMutationReverser.revertSnapshots(room, snapshots, actorPlayer, { isUndo: true });
          return { succeeded: false };
        }
        snapshots.push(res.snapshot);
        if (res.logEntry) logEntries.push(res.logEntry);
        if ((res.snapshot.movedCards || []).some((m) => m.fromZone === ZONES.BATTLEFIELD || m.toZone === ZONES.BATTLEFIELD)) {
          battlefieldAffected = true;
        }
      }
    } finally {
      room._replacementDepth = Math.max(0, (room._replacementDepth || 1) - 1);
    }

    return { succeeded: true, snapshots, logEntries, battlefieldAffected };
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
            kind: "watcher",
            key: `${watcher.id}:${ability.ability_id}:${targetCard.id}`,
            watcher,
            controllerId,
            controllerPlayer,
            ability,
            matchedEvent,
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
      room,
      actingPlayer: desc.controllerPlayer,
      sourceCard: desc.watcher,
      actionType: step0.action,
      candidateZone: targetCard.zone,
      candidateOwnerId: targetCard.controllerId || targetCard.ownerId,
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
      succeeded: true,
      snapshots: res.snapshots,
      battlefieldAffected,
      logEntries: [`${formatCardLink(desc.watcher)} replaces effect on ${formatCardLink(targetCard)} instead.`, ...(res.logEntries || [])],
    };
  }
}

module.exports = { ReplacementEffectService };

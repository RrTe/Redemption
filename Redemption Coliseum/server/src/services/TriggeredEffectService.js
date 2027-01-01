// server/src/services/TriggeredEffectService.js
const { AST_ACTIVATION_MODES, AST_TRIGGER_EVENTS } = require("../../../shared/astConstants");
const { ActionType } = require("../../../shared/actions");
const { ZONES } = require("../../../shared/zones");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const { MovementRules } = require("../../../shared/rules/MovementRules");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { ConditionEvaluator } = require("../ast/ConditionEvaluator");
const { EffectLabelFormatter } = require("../ast/EffectLabelFormatter");
const { BattleCharacterClassifier } = require("./BattleCharacterClassifier");
const { BattleTriggerService } = require("./BattleTriggerService");
const { NegateSuppressionService } = require("./NegateSuppressionService");
const { ChronicleRollbackService } = require("./ChronicleRollbackService");
const logger = require("../utils/logger");

const SELF_SCOPED_EVENTS = new Set([
  AST_TRIGGER_EVENTS.ON_BLOCKED, AST_TRIGGER_EVENTS.ON_DEFEATED, AST_TRIGGER_EVENTS.ON_RESCUED,
  AST_TRIGGER_EVENTS.ON_HARMED, AST_TRIGGER_EVENTS.ON_ZERO_TOUGHNESS, AST_TRIGGER_EVENTS.ON_REMOVED_FROM_BATTLE,
  AST_TRIGGER_EVENTS.ON_LEAVES_BATTLE, AST_TRIGGER_EVENTS.ON_LEAVES_PLAY, AST_TRIGGER_EVENTS.ON_RETURN_FROM_SET_ASIDE,
  AST_TRIGGER_EVENTS.ON_PLAY, AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY, AST_TRIGGER_EVENTS.ON_PUT_IN_TERRITORY,
  AST_TRIGGER_EVENTS.ON_PLAYED, AST_TRIGGER_EVENTS.ON_DRAWN, AST_TRIGGER_EVENTS.ON_DISCARDED,
  AST_TRIGGER_EVENTS.ON_CAPTURED, AST_TRIGGER_EVENTS.ON_ACTIVATE, AST_TRIGGER_EVENTS.ON_ACTIVATE_ARTIFACT,
]);

const SINGLE_USE_BATTLE_EVENTS = new Set([
  AST_TRIGGER_EVENTS.ON_BLOCK,
  AST_TRIGGER_EVENTS.ON_BLOCKED,
  AST_TRIGGER_EVENTS.ON_ATTACK,
  AST_TRIGGER_EVENTS.ON_ATTACKED,
]);

const ACTIVE_WATCHER_ZONES = [ZONES.TERRITORY, ZONES.LAND_OF_BONDAGE, ZONES.SET_ASIDE, ZONES.ARTIFACT];
const NON_PLAY_ZONES = new Set([
  ZONES.HAND,
  ZONES.DECK,
  ZONES.RESERVE,
  ZONES.DISCARD,
  ZONES.BANISH,
]);
// Events where a card that just left play/battle may still resolve its own exit trigger
const LEAVE_PLAY_SELF_EVENTS = new Set([
  AST_TRIGGER_EVENTS.ON_REMOVED_FROM_BATTLE,
  AST_TRIGGER_EVENTS.ON_LEAVES_BATTLE,
  AST_TRIGGER_EVENTS.ON_LEAVES_PLAY,
  AST_TRIGGER_EVENTS.ON_DEFEATED,
  AST_TRIGGER_EVENTS.ON_ZERO_TOUGHNESS,
]);
const EMPTY_RESULT = Object.freeze({ queued: 0, flushed: 0, deferred: false });

/**
 * Central dispatcher for triggered AST abilities (`activation_mode: "triggered"`).
 * Handles board-wide event watching, REG Pending Queue deferral, Action Priority Level 1
 * ordering (Active -> Inactive, Mandatory -> Optional), single-use battle caps, and Undo.
 */
class TriggeredEffectService {
  static _seq = 0;

  /**
   * Dispatches a game event to all eligible active triggered abilities.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {string} eventName Canonical AST trigger event name.
   * @param {object} [context={}] Trigger context (`subjectCard`, `subjectCards`, `triggerSourceCard`, `extraSourceCards`, `excludeCardIds`, `controllerFilter`, `deferToPending`, `onComplete`).
   * @returns {{ queued: number, flushed: number, deferred: boolean }} Dispatch summary.
   */
  static emitEvent(room, eventName, context = {}) {
    const isArena = Boolean(room?.state?.isArenaMode ?? room?.state?.isSandboxMode);
    if (!room?.state || isArena || room._isReactivatingEffects > 0 || !eventName) return EMPTY_RESULT;

    const normalizedEvent = String(eventName).trim().toLowerCase();
    if (!normalizedEvent || normalizedEvent.startsWith("would_")) return EMPTY_RESULT;

    const subjectCards = (Array.isArray(context.subjectCards) ? context.subjectCards : [context.subjectCard])
      .filter((c) => Boolean(c && c.id));
    const candidateCards = this._collectCandidateCards(room, context, subjectCards, normalizedEvent);
    if (candidateCards.length === 0) return EMPTY_RESULT;

    const descriptors = [];
    for (const card of candidateCards) {
      descriptors.push(...this._collectCardDescriptors(room, card, normalizedEvent, subjectCards, context));
    }
    if (descriptors.length === 0) return EMPTY_RESULT;

    const sorted = this._sortByActionPriority(room, descriptors);
    const chronicle = room.state.effectChronicle;
    const isBusy = Boolean(
      context.deferToPending || chronicle?.isResolving || (chronicle?.items?.length || 0) > 0 || room._isFlushingTriggers
    );

    if (isBusy) {
      if (!Array.isArray(room._pendingTriggeredEffects)) room._pendingTriggeredEffects = [];
      room._pendingTriggeredEffects.push(...sorted);
      ChronicleRollbackService.recordTriggerMutation(room, {
        op: "ENQUEUE_PENDING",
        ids: sorted.map((d) => d.id),
      });
      logger.debug(`[TriggeredEffectService] Deferred ${sorted.length} '${normalizedEvent}' trigger(s) to pending queue.`);
      return { queued: sorted.length, flushed: 0, deferred: true };
    }

    this._enqueueDescriptorsToChronicle(room, sorted, { onComplete: context.onComplete });
    return { queued: sorted.length, flushed: sorted.length, deferred: false };
  }

  /**
   * Flushes deferred pending triggers into the Effect Chronicle once current effects settle.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @returns {boolean} True when at least one pending trigger was enqueued into the Chronicle.
   */
  static flushPendingTriggers(room) {
    if (!Array.isArray(room?._pendingTriggeredEffects) || room._pendingTriggeredEffects.length === 0 || room._isFlushingTriggers) {
      return false;
    }

    const prevPending = [...room._pendingTriggeredEffects];
    room._pendingTriggeredEffects = [];
    ChronicleRollbackService.recordTriggerMutation(room, { op: "FLUSH_PENDING", prevPending });

    const valid = this._sortByActionPriority(room, prevPending).filter((d) => this._isDescriptorStillValid(room, d));
    if (valid.length === 0) return false;

    room._isFlushingTriggers = true;
    try {
      this._enqueueDescriptorsToChronicle(room, valid, { preserveOnComplete: true });
    } finally {
      room._isFlushingTriggers = false;
    }
    return true;
  }

  /** Reverts pending-queue or battle single-use mutations during Chronicle Undo. */
  static applyUndoDelta(room, delta) {
    if (!room || !delta) return;
    if (delta.op === "ENQUEUE_PENDING" && Array.isArray(room._pendingTriggeredEffects)) {
      const idSet = new Set(delta.ids || []);
      room._pendingTriggeredEffects = room._pendingTriggeredEffects.filter((d) => !idSet.has(d.id));
    } else if (delta.op === "FLUSH_PENDING") {
      room._pendingTriggeredEffects = [...(delta.prevPending || [])];
    } else if (delta.op === "RECORD_BATTLE_SINGLE_USE" && room._battleSingleTriggerKeys) {
      room._battleSingleTriggerKeys.delete(delta.key);
    }
  }

  static clearPending(room) {
    if (room) room._pendingTriggeredEffects = [];
  }

  static clearBattleSingleTriggers(room) {
    if (room?._battleSingleTriggerKeys instanceof Set) room._battleSingleTriggerKeys.clear();
  }

  /** @private */
  static _canCardTriggerInCurrentZone(card, normalizedEvent) {
    if (!card) return false;
    if (!NON_PLAY_ZONES.has(card.zone)) return true;
    if (normalizedEvent === AST_TRIGGER_EVENTS.ON_DRAWN && card.zone === ZONES.HAND) return true;
    if (normalizedEvent === AST_TRIGGER_EVENTS.ON_DISCARDED && card.zone === ZONES.DISCARD) return true;
    return (
      LEAVE_PLAY_SELF_EVENTS.has(normalizedEvent) &&
      (card.zone === ZONES.DISCARD || card.zone === ZONES.BANISH)
    );
  }

  /** @private */
  static _collectCandidateCards(room, context, subjectCards, normalizedEvent = "") {
    const excludeIds = new Set(context.excludeCardIds || []);
    const seen = new Set();
    const cards = [];
    const addCard = (card, allowLeavePlaySelf = false) => {
      if (!card || !card.id || card.isFaceDown || seen.has(card.id) || excludeIds.has(card.id)) return;
      if (!card.templateId || !AbilityLookup.hasLogic(card.templateId)) return;
      if (NON_PLAY_ZONES.has(card.zone)) {
        if (!allowLeavePlaySelf || !this._canCardTriggerInCurrentZone(card, normalizedEvent)) return;
      }
      seen.add(card.id);
      cards.push(card);
    };

    if (!context.onlySubjectCards) {
      for (const card of room.state.battlefield || []) addCard(card);
      for (const player of room.state.players?.values?.() || []) {
        for (const zoneName of ACTIVE_WATCHER_ZONES) {
          for (const card of player?.[zoneName] || []) addCard(card);
        }
      }
    }
    for (const card of context.extraSourceCards || []) addCard(card, true);
    for (const card of subjectCards) addCard(card, true);
    return cards;
  }

  /**
   * Resolves the controller responsible for a card's triggered ability.
   * For a rescued Lost Soul's own `on_rescued`/`on_rescue` ability, `moveCard` has already
   * transferred `controllerId` to the rescuer; REG assigns the ability to its previous
   * Land of Bondage controller / owner instead.
   *
   * @private
   */
  static _resolveTriggerControllerId(card, normalizedEvent, subjectCards, context) {
    const isRescuedEvent =
      normalizedEvent === AST_TRIGGER_EVENTS.ON_RESCUED ||
      normalizedEvent === AST_TRIGGER_EVENTS.ON_RESCUE;
    const isSelfSubject = subjectCards.some((sc) => sc && sc.id === card.id);
    if (isRescuedEvent && isSelfSubject && MovementRules.isLostSoul(card)) {
      const override = context?.subjectControllerOverrides?.[card.id];
      if (override) return override;
      if (card.ownerId) return card.ownerId;
      if (card.originalOwnerId) return card.originalOwnerId;
    }
    return card.controllerId || card.ownerId || card.originalOwnerId || "";
  }

  /** @private */
  static _collectCardDescriptors(room, card, normalizedEvent, subjectCards, context) {
    const resolveOpts = {
      actionType: ActionType.ACTIVATE_ABILITY,
      inGameType: card.inGameType,
      inGameAlignment: card.inGameAlignment,
      isStarCard: card.IsStarCard,
      card,
    };
    const abilities = AbilityLookup.resolveAbilities(card.templateId, resolveOpts);
    const controllerId = this._resolveTriggerControllerId(card, normalizedEvent, subjectCards, context);
    const cardOwner = room.state.players?.get(controllerId) || null;
    if (!abilities?.length || !cardOwner) return [];

    const sideModifiers = AbilityLookup.getSideLimitModifiers(card.templateId, resolveOpts);
    const descriptors = [];
    const seenChoiceGroups = new Set();
    const isMultiAbilityCard = abilities.length > 1;

    for (const ability of abilities) {
      if (!this._matchesTriggerAbility(room, card, cardOwner, controllerId, ability, normalizedEvent, subjectCards, context, sideModifiers)) {
        continue;
      }
      const dedupeKey = context.dedupeKeys ? `${card.id}:${ability.choice_group || ability.ability_id}` : "";
      if (dedupeKey && context.dedupeKeys.has(dedupeKey)) continue;
      if (ability.choice_group) {
        if (seenChoiceGroups.has(ability.choice_group)) continue;
        seenChoiceGroups.add(ability.choice_group);
        const groupAbilities = abilities.filter((a) => a.choice_group === ability.choice_group);
        if (!groupAbilities.some((a) => BattleTriggerService._isSupportedAstAbility(a))) continue;
        if (dedupeKey) context.dedupeKeys.add(dedupeKey);
        this._recordSingleUseIfNeeded(room, card.id, ability.ability_id, normalizedEvent);
        descriptors.push({
          id: `trig_${Date.now()}_${++this._seq}`, card, controllerId,
          ability: groupAbilities[0], groupAbilities, abilityId: "",
          choiceGroup: ability.choice_group, isChoice: true,
          isOptional: groupAbilities.some((a) => Boolean(a.is_optional)), eventName: normalizedEvent,
        });
        continue;
      }
      if (!BattleTriggerService._isSupportedAstAbility(ability)) continue;
      if (dedupeKey) context.dedupeKeys.add(dedupeKey);
      this._recordSingleUseIfNeeded(room, card.id, ability.ability_id, normalizedEvent);
      const flags = BattleTriggerService._resolveAbilityFlags(card, ability, { ignoreTextMayFallback: isMultiAbilityCard });
      descriptors.push({
        id: `trig_${Date.now()}_${++this._seq}`, card, controllerId,
        ability, abilityId: ability.ability_id, choiceGroup: "",
        isChoice: false, isOptional: flags.isOptional, eventName: normalizedEvent,
      });
    }
    return descriptors;
  }

  /** @private */
  static _matchesTriggerAbility(room, card, cardOwner, controllerId, ability, normalizedEvent, subjectCards, context, sideModifiers) {
    if (!ability || String(ability.activation_mode || "").toLowerCase() !== AST_ACTIVATION_MODES.TRIGGERED) return false;
    if (!this._canCardTriggerInCurrentZone(card, normalizedEvent)) return false;
    if (AbilityLookup.isStarAbility(ability, { isStarCard: Boolean(card.IsStarCard) })) return false;
    if (AbilityLookup.isPassiveModifierAbility(ability)) return false;
    const hasInstead = Array.isArray(ability.modifiers) && ability.modifiers.some((m) =>
      String(typeof m === "string" ? m : (m?.modifier_type || m?.type || "")).toLowerCase() === "instead"
    );
    if (hasInstead) return false;

    if (!BattleCharacterClassifier.normalizeTriggerEvents(ability.trigger_event).includes(normalizedEvent)) return false;
    if (NegateSuppressionService.isAbilitySuppressed(room, card, ability)) return false;
    if (SELF_SCOPED_EVENTS.has(normalizedEvent) && !ability.trigger_subject && subjectCards.length > 0) {
      if (!subjectCards.some((sc) => sc.id === card.id)) return false;
    }
    if (context.controllerFilter && !ability.trigger_subject && controllerId !== context.controllerFilter) return false;
    if (SINGLE_USE_BATTLE_EVENTS.has(normalizedEvent) && room._battleSingleTriggerKeys?.has(`${card.id}:${ability.ability_id}:${normalizedEvent}`)) {
      return false;
    }

    const triggerSourceCard = context.triggerSourceCard || context.sourceCard || null;
    if (
      triggerSourceCard?.id &&
      triggerSourceCard.id === card.id &&
      !SELF_SCOPED_EVENTS.has(normalizedEvent)
    ) {
      return false;
    }
    const triggerSourceAbility = context.triggerSourceAbility || context.sourceAbility || null;
    const triggerSourceControllerId = context.triggerSourceControllerId || context.sourceControllerId || "";
    const participantContext = {
      room,
      player: cardOwner,
      card,
      triggerSourceCard,
      triggerSourceAbility,
      triggerSourceControllerId,
      requireTriggerSource: true,
    };
    const participantMatched = subjectCards.length > 0
      ? subjectCards.some((sc) => BattleTriggerService.matchesTriggerParticipants(ability, { ...participantContext, subjectCard: sc }))
      : BattleTriggerService.matchesTriggerParticipants(ability, { ...participantContext, subjectCard: null });
    if (!participantMatched) return false;

    if (!AbilityActivationTracker.canActivate(room, { playerId: controllerId, card, ability, sideModifiers }).allowed) return false;
    return ConditionEvaluator.evaluate(ability.conditions, { room, player: cardOwner, card }).valid;
  }

  /** @private */
  static _recordSingleUseIfNeeded(room, cardId, abilityId, eventName) {
    if (!SINGLE_USE_BATTLE_EVENTS.has(eventName)) return;
    if (!(room._battleSingleTriggerKeys instanceof Set)) room._battleSingleTriggerKeys = new Set();
    const key = `${cardId}:${abilityId}:${eventName}`;
    room._battleSingleTriggerKeys.add(key);
    ChronicleRollbackService.recordTriggerMutation(room, { op: "RECORD_BATTLE_SINGLE_USE", key });
  }

  /** @private */
  static _isDescriptorStillValid(room, desc) {
    const card = desc?.card ? (room.cardLookup?.get(desc.card.id) || desc.card) : null;
    const owner = desc?.controllerId ? room.state?.players?.get(desc.controllerId) : null;
    if (!card || !owner || !desc.ability || NegateSuppressionService.isAbilitySuppressed(room, card, desc.ability)) return false;
    if (!this._canCardTriggerInCurrentZone(card, desc.eventName)) return false;
    const sideModifiers = AbilityLookup.getSideLimitModifiers(card.templateId, {
      inGameType: card.inGameType, inGameAlignment: card.inGameAlignment, card,
    });
    if (!AbilityActivationTracker.canActivate(room, { playerId: desc.controllerId, card, ability: desc.ability, sideModifiers }).allowed) {
      return false;
    }
    return ConditionEvaluator.evaluate(desc.ability.conditions, { room, player: owner, card }).valid;
  }

  /** @private */
  static _sortByActionPriority(room, descriptors) {
    const activeId = room.state?.activePlayer || "";
    const playerOrder = new Map();
    if (activeId) playerOrder.set(activeId, 0);
    let rank = 1;
    for (const pid of room.state?.players?.keys?.() || []) {
      if (!playerOrder.has(pid)) playerOrder.set(pid, rank++);
    }
    return descriptors
      .map((desc, idx) => ({ desc, idx }))
      .sort((a, b) => {
        const pDiff = (playerOrder.get(a.desc.controllerId) ?? 99) - (playerOrder.get(b.desc.controllerId) ?? 99);
        if (pDiff !== 0) return pDiff;
        const oDiff = (a.desc.isOptional ? 1 : 0) - (b.desc.isOptional ? 1 : 0);
        return oDiff !== 0 ? oDiff : a.idx - b.idx;
      })
      .map((entry) => entry.desc);
  }

  /** @private */
  static _enqueueDescriptorsToChronicle(room, descriptors, opts = {}) {
    const { EffectChronicleService } = require("./EffectChronicleService");
    const { BATTLE_ACTIVATION_STEPS } = require("./BattleActivationOrderService");
    const stepTag = room._activeBattleActivationStep === BATTLE_ACTIVATION_STEPS.PENDING_TRIGGERS
      ? BATTLE_ACTIVATION_STEPS.PENDING_TRIGGERS
      : 0;
    const queueItems = [];
    const timestamp = Date.now();
    for (let idx = 0; idx < descriptors.length; idx++) {
      const entry = descriptors[idx];
      if (entry.isChoice) {
        queueItems.push({
          card: entry.card, controllerId: entry.controllerId, abilityId: entry.abilityId, effectStepIndex: -1,
          effectLabel: EffectLabelFormatter.formatChoiceGroupLabel(entry.groupAbilities || [entry.ability], entry.card),
          isOptional: entry.isOptional, choiceGroup: entry.choiceGroup,
          activationStep: stepTag,
        });
        continue;
      }
      const sortedEffects = AbilityLookup.getOrderedAbilitySteps(entry.ability);
      const groupId = `tgrp_${timestamp}_${idx}_${entry.card.id || "c"}_${entry.abilityId || "ab"}`;
      for (let stepIdx = 0; stepIdx < sortedEffects.length; stepIdx++) {
        queueItems.push({
          card: entry.card, controllerId: entry.controllerId, abilityId: entry.abilityId, effectStepIndex: stepIdx,
          effectLabel: EffectLabelFormatter.formatSingleEffectLabel(sortedEffects[stepIdx], entry.card),
          isOptional: stepIdx === 0 ? Boolean(entry.isOptional || sortedEffects[stepIdx]?.is_optional) : Boolean(sortedEffects[stepIdx]?.is_optional),
          choiceGroup: "", abilityGroupId: groupId,
          activationStep: stepTag,
        });
      }
    }
    if (queueItems.length === 0) return;

    EffectChronicleService.enqueueCards(room, queueItems, queueItems[0].controllerId, ActionType.ACTIVATE_ABILITY, {
      autoExecute: true, autoExecuteSupported: true, onComplete: opts.onComplete, preserveOnComplete: Boolean(opts.preserveOnComplete),
    });
  }
}

module.exports = { TriggeredEffectService };

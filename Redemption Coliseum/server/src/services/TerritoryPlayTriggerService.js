// server/src/services/TerritoryPlayTriggerService.js
const { AST_ACTIVATION_MODES, AST_TRIGGER_EVENTS } = require("../../../shared/astConstants");
const { ActionType } = require("../../../shared/actions");
const { ZONES } = require("../../../shared/zones");
const { matchesCardType } = require("../../../shared/cardHierarchy");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const { SideAttributeEvaluator } = require("../../../shared/rules/SideAttributeEvaluator");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { ConditionEvaluator } = require("../ast/ConditionEvaluator");
const { EffectLabelFormatter } = require("../ast/EffectLabelFormatter");
const { BattleCharacterClassifier } = require("./BattleCharacterClassifier");
const { NegateSuppressionService } = require("./NegateSuppressionService");
const { StaticAbilityService } = require("./StaticAbilityService");
const { TriggeredEffectService } = require("./TriggeredEffectService");

const NON_PLAY_ZONES = new Set([
  ZONES.HAND,
  ZONES.DECK,
  ZONES.RESERVE,
  ZONES.DISCARD,
  ZONES.BANISH,
]);

/**
 * Unifies territory-entry play triggers across manual card plays (MoveCardCommand)
 * and AST `play` effects (PlayHandler) via TriggeredEffectService.
 */
class TerritoryPlayTriggerService {
  /**
   * Checks whether a card carries the Territory class via card metadata or AST side data.
   *
   * @param {object} card Card instance.
   * @returns {boolean} True if card has Territory class.
   */
  static _hasTerritoryClass(card) {
    if (!card) return false;
    if (SideAttributeEvaluator.matchesClasses(card, ["Territory"])) return true;
    const logic = card.templateId ? AbilityLookup.getCardLogic(card.templateId) : null;
    if (!logic?.sides) return false;
    return Object.values(logic.sides).some((side) =>
      Array.isArray(side?.classes) && side.classes.some((c) => String(c).toLowerCase() === "territory")
    );
  }

  /**
   * Classifies which territory-entry activation paths a card is eligible for under
   * official Redemption rules (5th Ed. Rulebook S. 3, 5, 8, 9, 23; REG v11.1.0 S. 7, 15, 21).
   *
   * @param {object} card Card entering Territory or Set-Aside.
   * @param {object} [opts={}] Optional context (`toZone`, `isTerritoryClassPlay`).
   * @returns {{ immediate: boolean, onPlay: boolean, onPutInPlay: boolean, onPlayed: boolean, onPutInTerritory: boolean }}
   */
  static _getActivationPermissions(card, opts = {}) {
    const isInSetAside = Boolean(card?.zone === ZONES.SET_ASIDE || opts.toZone === ZONES.SET_ASIDE);
    if (isInSetAside) {
      const isEnhancement =
        BattleCharacterClassifier.isGoodEnhancement(card) || BattleCharacterClassifier.isEvilEnhancement(card);
      return {
        immediate: isEnhancement,
        onPlay: isEnhancement,
        onPutInPlay: false,
        onPlayed: false,
        onPutInTerritory: false,
      };
    }

    const cardType = card?.inGameType || card?.Type || "";
    const isFortress = matchesCardType(cardType, "fortress");
    const isSite = matchesCardType(cardType, "site");
    const isArtifact = matchesCardType(cardType, "artifact");
    const isRainbowSite =
      isSite && BattleCharacterClassifier.getBrigades(card).some((b) => b === "rainbow" || b.includes("rainbow"));
    const isBoardPermanent = isFortress || (isSite && !isRainbowSite) || isArtifact;
    const isTerritoryClass = opts.isTerritoryClassPlay !== false && this._hasTerritoryClass(card);

    return {
      immediate: isBoardPermanent || isTerritoryClass,
      onPlay: isBoardPermanent || isTerritoryClass,
      onPutInPlay: isBoardPermanent,
      onPlayed: isBoardPermanent,
      onPutInTerritory: true,
    };
  }

  /**
   * Emits territory-play trigger events and immediate play abilities for cards entering Territory.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {object} player Acting player.
   * @param {Array<object>} cards Cards that entered Territory.
   * @param {object} [opts={}] Optional settings (`triggerSourceCard`, `excludeCardIds`, `toZone`, `isTerritoryClassPlay`).
   * @returns {{ queued: number, flushed: number, deferred: boolean }} Dispatch summary.
   */
  static emitTerritoryPlayTriggers(room, player, cards, opts = {}) {
    const isArena = Boolean(room?.state?.isArenaMode ?? room?.state?.isSandboxMode);
    if (!room?.state || isArena || !Array.isArray(cards) || cards.length === 0) {
      return { queued: 0, flushed: 0, deferred: false };
    }
    if (NON_PLAY_ZONES.has(opts.toZone)) {
      return { queued: 0, flushed: 0, deferred: false };
    }

    const chronicle = room.state.effectChronicle;
    const wasBusy = Boolean(
      chronicle?.isResolving || (chronicle?.items?.length || 0) > 0 || room._isFlushingTriggers
    );
    const excludeCardIds = Array.isArray(opts.excludeCardIds) ? opts.excludeCardIds : [];
    const excludeSet = new Set(excludeCardIds);
    const dedupeKeys = new Set();

    const eventBuckets = {
      [AST_TRIGGER_EVENTS.ON_PLAY]: [],
      [AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY]: [],
      [AST_TRIGGER_EVENTS.ON_PUT_IN_TERRITORY]: [],
      [AST_TRIGGER_EVENTS.ON_PLAYED]: [],
    };
    const immediateCards = [];

    for (const card of cards) {
      if (!card || card.isFaceDown || excludeSet.has(card.id) || NON_PLAY_ZONES.has(card.zone)) continue;
      if (BattleCharacterClassifier.isDominant(card)) continue;
      const perms = this._getActivationPermissions(card, opts);
      if (perms.onPlay) eventBuckets[AST_TRIGGER_EVENTS.ON_PLAY].push(card);
      if (perms.onPutInPlay) eventBuckets[AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY].push(card);
      if (perms.onPutInTerritory) eventBuckets[AST_TRIGGER_EVENTS.ON_PUT_IN_TERRITORY].push(card);
      if (perms.onPlayed) eventBuckets[AST_TRIGGER_EVENTS.ON_PLAYED].push(card);
      if (perms.immediate) immediateCards.push(card);
    }

    let queued = 0;
    for (const [eventName, eventCards] of Object.entries(eventBuckets)) {
      if (eventCards.length === 0) continue;
      const res = TriggeredEffectService.emitEvent(room, eventName, {
        subjectCards: eventCards,
        triggerSourceCard: opts.triggerSourceCard || null,
        extraSourceCards: eventCards,
        excludeCardIds,
        deferToPending: true,
        dedupeKeys,
      });
      queued += res.queued || 0;
    }

    const immediateEntries = this._collectImmediateEntries(room, player, immediateCards, dedupeKeys, {
      actionType: ActionType.PLAY_CARD,
    });

    // Only cards eligible for immediate territory-entry activation (board permanents or Territory-class)
    // may activate continuous static abilities upon entering Territory.
    const staticEntries = StaticAbilityService.collectStaticEntries(room, player, immediateCards, {
      toZone: opts.toZone,
      dedupeKeys,
    });
    immediateEntries.push(...staticEntries);

    return this._dispatchCollectedEntries(room, player, immediateEntries, queued, wasBusy, ActionType.PLAY_CARD);
  }

  /**
   * Emits activation triggers (`on_activate_artifact`, `on_activate`, `on_put_in_play`)
   * and enqueues immediate/static abilities for newly activated Artifacts.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {object} player Acting player.
   * @param {Array<object>} cards Activated Artifact cards.
   * @param {object} [opts={}] Optional settings (`triggerSourceCard`, `enteredPlayCards`, `actionType`).
   * @returns {{ queued: number, flushed: number, deferred: boolean }} Dispatch summary.
   */
  static emitArtifactActivationTriggers(room, player, cards, opts = {}) {
    const isArena = Boolean(room?.state?.isArenaMode ?? room?.state?.isSandboxMode);
    if (!room?.state || isArena || !Array.isArray(cards) || cards.length === 0) {
      return { queued: 0, flushed: 0, deferred: false };
    }

    const activeCards = cards.filter(
      (c) => c && !c.isFaceDown && c.isFaceUp !== false && !NON_PLAY_ZONES.has(c.zone)
    );
    if (activeCards.length === 0) {
      return { queued: 0, flushed: 0, deferred: false };
    }

    const chronicle = room.state.effectChronicle;
    const wasBusy = Boolean(
      chronicle?.isResolving || (chronicle?.items?.length || 0) > 0 || room._isFlushingTriggers
    );
    const dedupeKeys = new Set();
    const actionType = opts.actionType || ActionType.ACTIVATE_ABILITY;

    let queued = 0;
    const baseTriggerPayload = {
      actingPlayerId: player?.sessionId || "",
      subjectCards: activeCards,
      extraSourceCards: activeCards,
      triggerSourceCard: opts.triggerSourceCard || null,
      deferToPending: true,
      dedupeKeys,
    };
    queued += TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_ACTIVATE_ARTIFACT, baseTriggerPayload).queued || 0;
    queued += TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_ACTIVATE, baseTriggerPayload).queued || 0;

    const enteredPlayCards = Array.isArray(opts.enteredPlayCards)
      ? opts.enteredPlayCards.filter((c) => c && !c.isFaceDown && c.isFaceUp !== false && !NON_PLAY_ZONES.has(c.zone))
      : [];
    if (enteredPlayCards.length > 0) {
      queued += TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY, {
        actingPlayerId: player?.sessionId || "",
        subjectCards: enteredPlayCards,
        extraSourceCards: enteredPlayCards,
        triggerSourceCard: opts.triggerSourceCard || null,
        deferToPending: true,
        dedupeKeys,
      }).queued || 0;
    }

    const immediateEntries = this._collectImmediateEntries(room, player, activeCards, dedupeKeys, { actionType });
    const staticEntries = StaticAbilityService.collectStaticEntries(room, player, activeCards, {
      dedupeKeys,
      actionType,
    });
    immediateEntries.push(...staticEntries);

    return this._dispatchCollectedEntries(room, player, immediateEntries, queued, wasBusy, actionType);
  }

  /** @private */
  static _collectImmediateEntries(room, player, cards, dedupeKeys, opts = {}) {
    const entries = [];
    const actionType = opts.actionType || ActionType.PLAY_CARD;
    for (const card of cards) {
      if (!card?.templateId || !AbilityLookup.hasLogic(card.templateId)) continue;

      const abilities = AbilityLookup.resolveAbilities(card.templateId, {
        actionType,
        inGameType: card.inGameType,
        inGameAlignment: card.inGameAlignment,
        isStarCard: card.IsStarCard,
        card,
      });
      let cardHasQueuedImmediate = false;
      for (const ability of abilities) {
        if (ability.activation_mode !== AST_ACTIVATION_MODES.IMMEDIATE) continue;
        if (AbilityLookup.isStarAbility(ability, { isStarCard: Boolean(card.IsStarCard) })) continue;
        if (AbilityLookup.isPassiveModifierAbility(ability)) continue;
        const key = `${card.id}:${ability.choice_group || ability.ability_id}`;
        if (dedupeKeys.has(key)) continue;

        const groupAbilities = ability.choice_group
          ? abilities.filter(
              (a) =>
                a.choice_group === ability.choice_group &&
                a.activation_mode === AST_ACTIVATION_MODES.IMMEDIATE &&
                !AbilityLookup.isStarAbility(a, { isStarCard: Boolean(card.IsStarCard) }) &&
                !AbilityLookup.isPassiveModifierAbility(a)
            )
          : [ability];
        const isChoice = groupAbilities.length > 1;
        const unsuppressedGroup = groupAbilities.filter(
          (a) => !NegateSuppressionService.isAbilitySuppressed(room, card, a)
        );
        if (unsuppressedGroup.length === 0) continue;

        const { TargetSelectionService } = require("../ast/TargetSelectionService");
        const anyEligible = unsuppressedGroup.some((a) => {
          const condOk =
            cardHasQueuedImmediate ||
            ConditionEvaluator.evaluate(a.conditions, {
              room,
              player,
              card,
              sourceCard: card,
              actionType,
              targetSelectionService: opts.targetSelectionService || TargetSelectionService,
            }).valid;
          return condOk && AbilityActivationTracker.canActivate(room, { playerId: player?.sessionId, card, ability: a }).allowed;
        });
        if (!anyEligible) continue;

        dedupeKeys.add(key);
        cardHasQueuedImmediate = true;
        entries.push({
          card,
          abilityId: isChoice ? "" : ability.ability_id,
          choiceGroup: isChoice ? ability.choice_group : "",
          isOptional: isChoice
            ? unsuppressedGroup.some((a) => Boolean(a.is_optional))
            : Boolean(ability.is_optional),
          effectLabel: isChoice
            ? EffectLabelFormatter.formatChoiceGroupLabel(unsuppressedGroup, card)
            : EffectLabelFormatter.formatAbilityChoiceLabel(ability, card),
        });
      }
    }
    return entries;
  }

  /** @private */
  static _dispatchCollectedEntries(room, player, immediateEntries, queued, wasBusy, actionType) {
    if (immediateEntries.length > 0 && player?.sessionId) {
      const { EffectChronicleService } = require("./EffectChronicleService");
      EffectChronicleService.enqueueCards(room, immediateEntries, player.sessionId, actionType, {
        autoExecute: true,
        autoExecuteSupported: true,
      });
      queued += immediateEntries.length;
    }

    const chronicle = room.state.effectChronicle;
    let flushed = 0;
    const isNowBusy = Boolean(
      chronicle?.isResolving || (chronicle?.items?.length || 0) > 0 || room._isFlushingTriggers
    );
    if (!wasBusy && !isNowBusy && room._pendingTriggeredEffects?.length > 0) {
      if (TriggeredEffectService.flushPendingTriggers(room)) {
        flushed = queued;
      }
    }

    return {
      queued,
      flushed,
      deferred: queued > 0 && flushed === 0,
    };
  }
}

module.exports = { TerritoryPlayTriggerService };

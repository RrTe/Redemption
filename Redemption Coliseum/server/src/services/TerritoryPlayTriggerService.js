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

    const immediateEntries = [];
    for (const card of immediateCards) {
      if (!card.templateId || !AbilityLookup.hasLogic(card.templateId)) continue;

      const abilities = AbilityLookup.resolveAbilities(card.templateId, {
        actionType: ActionType.PLAY_CARD,
        inGameType: card.inGameType,
        inGameAlignment: card.inGameAlignment,
        isStarCard: card.IsStarCard,
        card,
      });
      for (const ability of abilities) {
        if (ability.activation_mode !== AST_ACTIVATION_MODES.IMMEDIATE) continue;
        const key = `${card.id}:${ability.choice_group || ability.ability_id}`;
        if (dedupeKeys.has(key)) continue;
        if (!ConditionEvaluator.evaluate(ability.conditions, { room, player, card }).valid) continue;
        if (!AbilityActivationTracker.canActivate(room, { playerId: player?.sessionId, card, ability }).allowed) continue;
        dedupeKeys.add(key);
        immediateEntries.push({
          card,
          abilityId: ability.ability_id,
          isOptional: Boolean(ability.is_optional),
          effectLabel: EffectLabelFormatter.formatAbilityChoiceLabel(ability, card),
        });
      }
    }

    const staticCandidates = cards.filter(
      (c) => c && !c.isFaceDown && !excludeSet.has(c.id) && !NON_PLAY_ZONES.has(c.zone)
    );
    const staticEntries = StaticAbilityService.collectStaticEntries(room, player, staticCandidates, {
      toZone: opts.toZone,
      dedupeKeys,
    });
    immediateEntries.push(...staticEntries);

    if (immediateEntries.length > 0 && player?.sessionId) {
      const { EffectChronicleService } = require("./EffectChronicleService");
      EffectChronicleService.enqueueCards(room, immediateEntries, player.sessionId, ActionType.PLAY_CARD, {
        autoExecute: true,
        autoExecuteSupported: true,
      });
      queued += immediateEntries.length;
    }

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

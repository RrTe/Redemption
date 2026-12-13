// server/src/services/TerritoryPlayTriggerService.js
const { AST_ACTIVATION_MODES, AST_TRIGGER_EVENTS } = require("../../../shared/astConstants");
const { ActionType } = require("../../../shared/actions");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { ConditionEvaluator } = require("../ast/ConditionEvaluator");
const { EffectLabelFormatter } = require("../ast/EffectLabelFormatter");
const { BattleCharacterClassifier } = require("./BattleCharacterClassifier");
const { TriggeredEffectService } = require("./TriggeredEffectService");

const TERRITORY_PLAY_EVENTS = [
  AST_TRIGGER_EVENTS.ON_PLAY,
  AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY,
  AST_TRIGGER_EVENTS.ON_PUT_IN_TERRITORY,
  AST_TRIGGER_EVENTS.ON_PLAYED,
];

/**
 * Unifies territory-entry play triggers across manual card plays (MoveCardCommand)
 * and AST `play` effects (PlayHandler) via TriggeredEffectService.
 */
class TerritoryPlayTriggerService {
  /**
   * Emits territory-play trigger events and immediate play abilities for cards entering Territory.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {object} player Acting player.
   * @param {Array<object>} cards Cards that entered Territory.
   * @param {object} [opts={}] Optional settings (`triggerSourceCard`, `excludeCardIds`).
   * @returns {{ queued: number, flushed: number, deferred: boolean }} Dispatch summary.
   */
  static emitTerritoryPlayTriggers(room, player, cards, opts = {}) {
    const isArena = Boolean(room?.state?.isArenaMode ?? room?.state?.isSandboxMode);
    if (!room?.state || isArena || !Array.isArray(cards) || cards.length === 0) {
      return { queued: 0, flushed: 0, deferred: false };
    }

    const chronicle = room.state.effectChronicle;
    const wasBusy = Boolean(
      chronicle?.isResolving || (chronicle?.items?.length || 0) > 0 || room._isFlushingTriggers
    );
    const excludeCardIds = Array.isArray(opts.excludeCardIds) ? opts.excludeCardIds : [];
    const excludeSet = new Set(excludeCardIds);
    const dedupeKeys = new Set();

    let queued = 0;
    for (const eventName of TERRITORY_PLAY_EVENTS) {
      const res = TriggeredEffectService.emitEvent(room, eventName, {
        subjectCards: cards,
        triggerSourceCard: opts.triggerSourceCard || null,
        extraSourceCards: cards,
        excludeCardIds,
        deferToPending: true,
        dedupeKeys,
      });
      queued += res.queued || 0;
    }

    const immediateEntries = [];
    for (const card of cards) {
      if (!card || card.isFaceDown || excludeSet.has(card.id)) continue;
      if (BattleCharacterClassifier.isDominant(card)) continue;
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

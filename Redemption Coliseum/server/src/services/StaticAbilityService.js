// server/src/services/StaticAbilityService.js
const { AST_ACTIONS, AST_ACTIVATION_MODES } = require("../../../shared/astConstants");
const { ActionType } = require("../../../shared/actions");
const { ZONES } = require("../../../shared/zones");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { ConditionEvaluator } = require("../ast/ConditionEvaluator");
const { EffectLabelFormatter } = require("../ast/EffectLabelFormatter");
const { AbilityExecutionLedger, EXECUTION_STATUS } = require("./AbilityExecutionLedger");
const { BattleCharacterClassifier } = require("./BattleCharacterClassifier");
const { NegateSuppressionService } = require("./NegateSuppressionService");

const PROTECTION_ACTIONS = new Set([
  AST_ACTIONS.PROTECT,
  AST_ACTIONS.IMMUNE,
  AST_ACTIONS.SET_IMMUNITY,
]);

const NON_PLAY_ZONES = new Set([
  ZONES.HAND,
  ZONES.DECK,
  ZONES.RESERVE,
  ZONES.DISCARD,
  ZONES.BANISH,
]);

/**
 * Manages activation and deactivation of `activation_mode: "static"` ongoing
 * AST abilities as cards enter and leave in-play zones (Territory, Battlefield,
 * active Artifact pile).
 */
class StaticAbilityService {
  /**
   * Returns true if `ability` is an executable continuous `static` ability
   * (excluding passive modifier-only nodes, Star abilities, and event-triggered abilities).
   *
   * @param {object} ability AST ability object.
   * @param {object} [card=null] Card instance.
   * @returns {boolean} True when eligible for continuous static activation.
   */
  static isContinuousStaticAbility(ability, card = null) {
    if (!ability) return false;
    const mode = String(ability.activation_mode || "").toLowerCase().trim();
    if (mode !== AST_ACTIVATION_MODES.STATIC) return false;
    if (AbilityLookup.isPassiveModifierAbility(ability)) return false;
    if (AbilityLookup.isStarAbility(ability, { isStarCard: Boolean(card?.IsStarCard) })) return false;
    if (Array.isArray(ability.trigger_event) && ability.trigger_event.length > 0) return false;
    if (typeof ability.trigger_event === "string" && ability.trigger_event.trim()) return false;
    return Array.isArray(ability.effects) && ability.effects.length > 0;
  }

  /**
   * Checks whether a static ability for `cardId` is currently active in the execution ledger.
   *
   * @param {object} room Active GameRoom or state.
   * @param {string} cardId Card instance ID.
   * @param {string} abilityId Ability ID.
   * @returns {boolean} True if an active ongoing ledger entry exists.
   */
  static hasActiveStaticAbility(room, cardId, abilityId) {
    const store = AbilityExecutionLedger.ensureStore(room);
    if (!store || !cardId || !abilityId) return false;
    return store.entries.some(
      (rec) =>
        rec &&
        rec.cardId === cardId &&
        rec.abilityId === abilityId &&
        rec.isOngoing &&
        rec.status === EXECUTION_STATUS.ACTIVE
    );
  }

  /**
   * Collects Chronicle enqueue entries for continuous `static` abilities on `cards`
   * entering an in-play zone.
   *
   * @param {object} room Active GameRoom.
   * @param {object} player Acting player.
   * @param {Array<object>} cards Cards entering play.
   * @param {object} [opts={}] Optional `{ toZone, actionType, dedupeKeys }`.
   * @returns {Array<object>} Chronicle entry descriptors.
   */
  static collectStaticEntries(room, player, cards, opts = {}) {
    if (!room?.state || !Array.isArray(cards) || cards.length === 0) return [];
    const { AstEffectRunner } = require("../ast/AstEffectRunner");
    const dedupeKeys = opts.dedupeKeys || new Set();
    const entries = [];

    for (const card of cards) {
      if (!card || card.isFaceDown || card.isSetAside) continue;
      if (card.zone === ZONES.SET_ASIDE || opts.toZone === ZONES.SET_ASIDE) continue;
      if (NON_PLAY_ZONES.has(card.zone) || NON_PLAY_ZONES.has(opts.toZone)) continue;
      if (BattleCharacterClassifier.isDominant(card)) continue;
      if (!card.templateId || !AbilityLookup.hasLogic(card.templateId)) continue;

      const abilities = AbilityLookup.resolveAbilities(card.templateId, {
        actionType: opts.actionType || ActionType.PLAY_CARD,
        inGameType: card.inGameType,
        inGameAlignment: card.inGameAlignment,
        isStarCard: card.IsStarCard,
        card,
      });

      for (const ability of abilities) {
        if (!this.isContinuousStaticAbility(ability, card)) continue;
        const hasSupportedEffect = ability.effects.some((eff) => AstEffectRunner.isActionSupported(eff?.action));
        if (!hasSupportedEffect) continue;

        const key = `${card.id}:${ability.choice_group || ability.ability_id}`;
        if (dedupeKeys.has(key)) continue;

        const groupAbilities = ability.choice_group
          ? abilities.filter(
              (a) =>
                a.choice_group === ability.choice_group &&
                this.isContinuousStaticAbility(a, card) &&
                a.effects.some((eff) => AstEffectRunner.isActionSupported(eff?.action))
            )
          : [ability];
        if (groupAbilities.some((a) => this.hasActiveStaticAbility(room, card.id, a.ability_id))) continue;
        const isChoice = groupAbilities.length > 1;
        const unsuppressedGroup = groupAbilities.filter(
          (a) => !NegateSuppressionService.isAbilitySuppressed(room, card, a)
        );
        if (unsuppressedGroup.length === 0) continue;

        const anyEligible = unsuppressedGroup.some((a) => {
          const isProtOnly = a.effects.every((eff) => PROTECTION_ACTIONS.has(eff?.action));
          const condOk = isProtOnly || ConditionEvaluator.evaluate(a.conditions, { room, player, card }).valid;
          return condOk && AbilityActivationTracker.canActivate(room, { playerId: player?.sessionId, card, ability: a }).allowed;
        });
        if (!anyEligible) continue;

        dedupeKeys.add(key);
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

  /**
   * Activates continuous `static` abilities for cards entering an in-play zone
   * (such as an active Artifact on the Artifact pile).
   *
   * @param {object} room Active GameRoom.
   * @param {object} player Acting player.
   * @param {Array<object>} cards Cards entering play.
   * @param {object} [opts={}] Optional settings.
   * @returns {number} Number of enqueued static ability entries.
   */
  static activateForCards(room, player, cards, opts = {}) {
    const isArena = Boolean(room?.state?.isArenaMode ?? room?.state?.isSandboxMode);
    if (!room?.state || isArena || !player?.sessionId) return 0;

    const entries = this.collectStaticEntries(room, player, cards, opts);
    if (entries.length === 0) return 0;

    const { EffectChronicleService } = require("./EffectChronicleService");
    EffectChronicleService.enqueueCards(room, entries, player.sessionId, opts.actionType || ActionType.PLAY_CARD, {
      autoExecute: true,
      autoExecuteSupported: true,
    });
    return entries.length;
  }

  /**
   * Deactivates and reverts active continuous `static` ongoing abilities for `card`
   * when it leaves play or is deactivated (e.g. flipped face-down in Artifact pile).
   *
   * @param {object} roomOrState Active GameRoom or RoomState.
   * @param {object} card Card leaving play.
   * @returns {number} Number of reverted static execution records.
   */
  static deactivateForCard(roomOrState, card) {
    if (!roomOrState || !card?.id) return 0;
    card._zoneProtection = null;

    const room = roomOrState.state
      ? roomOrState
      : (roomOrState._roomRef || { state: roomOrState, cardLookup: roomOrState.cardLookup });
    const store = AbilityExecutionLedger.ensureStore(room);

    let deactivatedCount = 0;
    const removedSupIds = new Set();

    if (store) {
      const activeStaticRecords = store.entries.filter(
        (rec) =>
          rec &&
          rec.cardId === card.id &&
          rec.isOngoing &&
          rec.status === EXECUTION_STATUS.ACTIVE &&
          String(rec.ability?.activation_mode || "").toLowerCase().trim() === AST_ACTIVATION_MODES.STATIC
      );
      if (activeStaticRecords.length > 0) {
        const revertRes = AbilityExecutionLedger.revertRecordsSimultaneously(room, activeStaticRecords, null, {
          targetStatus: EXECUTION_STATUS.COMPLETED,
          refundActivation: true,
          requireCurrentZoneMatch: false,
          isUndo: false,
        });
        deactivatedCount += activeStaticRecords.length;
        for (const supId of revertRes?.removedSuppressionIds || []) {
          if (!supId || removedSupIds.has(supId)) continue;
          removedSupIds.add(supId);
          NegateSuppressionService.removeSuppression(room, supId, { skipUndo: true });
        }
      }
    }

    const extraRemoved = NegateSuppressionService.removeSuppressionsBySourceCard(room, card.id, {
      skipUndo: true,
    });
    for (const supId of extraRemoved) {
      if (!removedSupIds.has(supId)) {
        removedSupIds.add(supId);
        deactivatedCount++;
      }
    }

    if (deactivatedCount > 0) {
      const { NegateStatusService } = require("./NegateStatusService");
      const { ProtectionStatusService } = require("./ProtectionStatusService");
      NegateStatusService.sync(room);
      ProtectionStatusService.sync(room);
    }

    return deactivatedCount;
  }
}

module.exports = { StaticAbilityService };

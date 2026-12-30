// server/src/services/LostSoulDrawService.js
const { ActionType, ACTION_DESCRIPTIONS } = require("../../../shared/actions");
const { CardAction } = require("../../../shared/actionSchema");
const { CARD_TYPES } = require("../../../shared/card-constants");
const { AST_ACTIVATION_MODES, AST_TRIGGER_EVENTS } = require("../../../shared/astConstants");
const { SideAttributeEvaluator } = require("../../../shared/rules/SideAttributeEvaluator");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { EffectLabelFormatter } = require("../ast/EffectLabelFormatter");
const { BattleCharacterClassifier } = require("./BattleCharacterClassifier");
const { EffectChronicleService } = require("./EffectChronicleService");

const LOST_SOUL_DRAW_TRIGGERS = new Set([
  AST_TRIGGER_EVENTS.ON_DRAWN,
  AST_TRIGGER_EVENTS.ON_DRAW,
  AST_TRIGGER_EVENTS.ON_PUT_IN_PLAY,
  AST_TRIGGER_EVENTS.ON_PUT_IN_TERRITORY,
  AST_TRIGGER_EVENTS.ON_PLAY,
]);

/**
 * Coordinates Lost Soul draw activation (both Draw Phase and mid-turn draws)
 * and builds per-effect Chronicle queue descriptors for Draw Sequence cards.
 */
class LostSoulDrawService {
  /**
   * Returns true if the card is a Lost Soul card.
   *
   * @param {object} card Card instance.
   * @returns {boolean} True for Lost Souls.
   */
  static isLostSoulCard(card) {
    if (!card) return false;
    const typeStr = String(card.Type || card.inGameType || "");
    return Boolean(card.isLostSoul || typeStr === CARD_TYPES.LOST_SOUL || typeStr.includes("Lost Soul"));
  }

  /**
   * Filters a Lost Soul's resolved abilities down to those that activate on draw/entry,
   * preventing unrelated triggers (e.g. on_rescued, on_search, on_discarded) from firing on draw.
   *
   * @param {object} card Card instance.
   * @param {Array<object>} abilities Resolved AST abilities.
   * @returns {Array<object>} Filtered draw-activatable abilities.
   */
  static filterDrawActivatableAbilities(card, abilities) {
    if (!Array.isArray(abilities) || abilities.length === 0) return [];
    if (!this.isLostSoulCard(card)) return abilities;

    return abilities.filter((ab) => {
      if (!ab) return false;
      const mode = String(ab.activation_mode || "").toLowerCase();
      if (mode === AST_ACTIVATION_MODES.IMMEDIATE) return true;
      if (mode !== AST_ACTIVATION_MODES.TRIGGERED) return false;
      const events = BattleCharacterClassifier.normalizeTriggerEvents(ab.trigger_event);
      return events.some((ev) => LOST_SOUL_DRAW_TRIGGERS.has(ev));
    });
  }

  /**
   * Expands selected Star/Lost Soul cards with AST logic into per-effect-step queue items,
   * preserving single-item tabletop fallback for cards without AST logic.
   *
   * @param {Array<object>} cards Selected cards.
   * @param {string} actionType ActionType constant.
   * @param {boolean} [isStarStep=false] Whether resolving a Star step.
   * @returns {Array<object>} Queue descriptors for EffectChronicleService.enqueueCards.
   */
  static buildQueueDescriptors(cards, actionType, isStarStep = false) {
    const queueDescriptors = [];
    const timestamp = Date.now();

    for (let cIdx = 0; cIdx < cards.length; cIdx++) {
      const card = cards[cIdx];
      const hasLogic = Boolean(card.templateId && AbilityLookup.hasLogic(card.templateId));
      if (hasLogic) {
        const rawAbilities = AbilityLookup.resolveAbilities(card.templateId, {
          actionType,
          inGameType: card.inGameType,
          inGameAlignment: card.inGameAlignment,
          isStarCard: card.IsStarCard,
          card,
        });
        const isStarActivation = isStarStep || actionType === ActionType.ACTIVATE_STAR_ABILITY;
        const abilities = isStarActivation
          ? rawAbilities.filter((ab) => AbilityLookup.isStarAbility(ab, { isStarCard: true }))
          : this.filterDrawActivatableAbilities(card, rawAbilities);

        // Modeled card with no matching Star / draw-time abilities must never leak unrelated abilities or fallback
        if (
          (rawAbilities.length > 0 && abilities.length === 0) ||
          (isStarActivation && abilities.length === 0 && AbilityLookup.hasModeledAbilities(card.templateId, {
            inGameType: card.inGameType,
            inGameAlignment: card.inGameAlignment,
            card,
          }))
        ) {
          continue;
        }

        if (abilities.length > 0) {
          const seenChoiceGroups = new Set();
          for (let aIdx = 0; aIdx < abilities.length; aIdx++) {
            const ab = abilities[aIdx];
            if (ab.choice_group) {
              if (seenChoiceGroups.has(ab.choice_group)) continue;
              seenChoiceGroups.add(ab.choice_group);

              const groupAbilities = abilities.filter((a) => a.choice_group === ab.choice_group);
              if (groupAbilities.length > 1) {
                queueDescriptors.push({
                  card,
                  abilityId: "",
                  effectStepIndex: -1,
                  effectLabel: EffectLabelFormatter.formatChoiceGroupLabel(groupAbilities, card),
                  isOptional: groupAbilities.some((a) => Boolean(a.is_optional)),
                  choiceGroup: ab.choice_group,
                });
                continue;
              }
            }

            const sorted = AbilityLookup.getOrderedAbilitySteps(ab);
            if (sorted.length > 0) {
              const groupId = `grp_${timestamp}_${cIdx}_${aIdx}_${card.id}`;
              for (let sIdx = 0; sIdx < sorted.length; sIdx++) {
                queueDescriptors.push({
                  card,
                  abilityId: ab.ability_id || "",
                  effectStepIndex: sIdx,
                  effectLabel: EffectLabelFormatter.formatSingleEffectLabel(sorted[sIdx], card),
                  isOptional: isStarStep
                    ? false
                    : (sIdx === 0
                        ? Boolean(ab.is_optional || sorted[sIdx]?.is_optional)
                        : Boolean(sorted[sIdx]?.is_optional)),
                  abilityGroupId: groupId,
                });
              }
            } else {
              queueDescriptors.push({
                card,
                abilityId: ab.ability_id || "",
                effectStepIndex: -1,
                effectLabel: EffectLabelFormatter.formatTabletopFallbackLabel(card, actionType),
              });
            }
          }
          continue;
        }
      }

      queueDescriptors.push({
        card,
        abilityId: "",
        effectStepIndex: -1,
        effectLabel: EffectLabelFormatter.formatTabletopFallbackLabel(card, actionType),
      });
    }

    return queueDescriptors;
  }

  /**
   * Strips temporary ACTIVATE_ABILITY draw actions from a Lost Soul and marks it activated.
   *
   * @param {object} card Lost Soul card instance.
   */
  static markLostSoulActivated(card) {
    if (!card) return;
    card._lostSoulActivated = true;
    if (card.availableActions && card.availableActions.length > 0) {
      for (let i = card.availableActions.length - 1; i >= 0; i--) {
        if (card.availableActions[i]?.type === ActionType.ACTIVATE_ABILITY) {
          card.availableActions.splice(i, 1);
        }
      }
    }
  }

  /**
   * Activates Lost Souls drawn mid-turn (outside the Draw Phase sequence).
   * - 1 actionable Lost Soul: immediately enqueues its draw ability into the Chronicle.
   * - >= 2 actionable Lost Souls: starts a mid-turn Lost Soul ordering step so the player chooses the order.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {object} targetPlayer Player who drew the Lost Souls.
   * @param {Array<object>} divertedCards Lost Souls diverted to Land of Bondage.
   * @returns {{ activatedIds: string[], queuedOrderSelection: boolean }} Summary of activation.
   */
  static activateDrawnLostSouls(room, targetPlayer, divertedCards) {
    if (!room || !targetPlayer || !Array.isArray(divertedCards) || divertedCards.length === 0) {
      return { activatedIds: [], queuedOrderSelection: false };
    }

    const actionable = [];
    for (const lsCard of divertedCards) {
      if (!lsCard || lsCard._lostSoulActivated) continue;
      if (SideAttributeEvaluator.hasNoExecutableSpecialAbility(lsCard)) continue;
      const hasLogic = Boolean(lsCard.templateId && AbilityLookup.hasLogic(lsCard.templateId));
      const specialAbilityText = String(lsCard.SpecialAbility || lsCard.specialAbility || "").trim();
      if (!hasLogic && !specialAbilityText) continue;
      const descriptors = this.buildQueueDescriptors([lsCard], ActionType.ACTIVATE_ABILITY, false);
      if (descriptors.length === 0) {
        this.markLostSoulActivated(lsCard);
        continue;
      }
      actionable.push({ card: lsCard, descriptors });
    }

    if (actionable.length === 0) {
      return { activatedIds: [], queuedOrderSelection: false };
    }

    const activatedIds = actionable.map((entry) => entry.card.id);
    const { DrawPhaseStepService } = require("./DrawPhaseStepService");

    if (DrawPhaseStepService.isSequenceActive(room)) {
      const { addAvailableAction } = require("./cardService");
      for (const { card } of actionable) {
        const hasAction = card.availableActions?.some((a) => a.type === ActionType.ACTIVATE_ABILITY);
        if (!hasAction && room.state) {
          const action = new CardAction();
          action.id = `soul_${Date.now()}_${card.id}`;
          action.type = ActionType.ACTIVATE_ABILITY;
          action.description = ACTION_DESCRIPTIONS.ACTIVATE_ABILITY;
          action.isMandatory = false;
          addAvailableAction(room.state, card, action);
        }
      }
      DrawPhaseStepService.registerChainedLostSouls(room, targetPlayer.sessionId, activatedIds);
      return { activatedIds, queuedOrderSelection: true, deferredToSequence: true };
    }

    if (actionable.length === 1) {
      const [{ card, descriptors }] = actionable;
      this.markLostSoulActivated(card);
      EffectChronicleService.enqueueCards(
        room,
        descriptors,
        targetPlayer.sessionId,
        ActionType.ACTIVATE_ABILITY,
        { autoExecuteSupported: true }
      );
      return { activatedIds, queuedOrderSelection: false };
    }

    DrawPhaseStepService.startMidTurnLostSoulSequence(room, targetPlayer.sessionId, activatedIds);
    return { activatedIds, queuedOrderSelection: true };
  }
}

module.exports = { LostSoulDrawService };

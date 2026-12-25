// server/src/services/ManualAbilityService.js
const { ZONES } = require("../../../shared/zones");
const { PHASES } = require("../../../shared/phases");
const { ActionType } = require("../../../shared/actions");
const {
  AST_ACTIVATION_MODES,
  AST_EFFECT_TYPES,
  AST_LIMIT_SCOPES,
} = require("../../../shared/astConstants");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { ConditionEvaluator } = require("../ast/ConditionEvaluator");
const { EffectLabelFormatter } = require("../ast/EffectLabelFormatter");
const { DrawPhaseStepService } = require("./DrawPhaseStepService");
const { NegateSuppressionService } = require("./NegateSuppressionService");
const { TargetSelectionService } = require("../ast/TargetSelectionService");

const MANUAL_IN_PLAY_ZONES = new Set([
  ZONES.ARTIFACT,
  ZONES.TERRITORY,
  ZONES.BATTLEFIELD,
  ZONES.LAND_OF_BONDAGE,
  ZONES.SET_ASIDE,
]);

/**
 * Evaluates and dispatches `activation_mode: "manually_triggered"` abilities
 * on face-up cards in play (REG v11.1.0 p. 6-7 & p. 90, Action Priority Level 3).
 */
class ManualAbilityService {
  /**
   * Returns whether Action Priority Level 3 currently allows manual ability activation.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active GameRoom.
   * @returns {{ allowed: boolean, reason?: string }} Availability result.
   */
  static canTriggerNow(room) {
    const state = room?.state;
    if (!state) return { allowed: false, reason: "Game state unavailable." };
    const isArena = Boolean(state.isArenaMode ?? state.isSandboxMode);
    if (isArena) return { allowed: false, reason: "Manual abilities are disabled in Arena Mode." };
    if (state.winnerId) return { allowed: false, reason: "Match has ended." };
    const chronicle = state.effectChronicle;
    if (chronicle?.isResolving || (chronicle?.items?.length || 0) > 0) {
      return { allowed: false, reason: "Abilities must resolve first!" };
    }
    if (state.battle?.specialInitiativePlayerId) {
      return { allowed: false, reason: "Special Initiative is currently active!" };
    }
    if (room._pendingBattleResolution) {
      return { allowed: false, reason: "Waiting for battle resolution to complete!" };
    }
    if (DrawPhaseStepService.isSequenceActive(room)) {
      return { allowed: false, reason: "Finish the draw phase sequence first!" };
    }
    return { allowed: true };
  }

  /**
   * Resolves all currently eligible `manually_triggered` ability entries for a card,
   * grouping shared `choice_group` options into unified selectable entries.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active GameRoom.
   * @param {object} player Acting player state.
   * @param {object} card In-game card instance.
   * @returns {Array<{
   *   abilityId: string,
   *   choiceGroup: string,
   *   label: string,
   *   isOptional: boolean,
   *   ability: object,
   *   groupAbilities?: Array<object>,
   *   isChoice: boolean
   * }>} Eligible manual ability descriptors.
   */
  static getEligibleEntries(room, player, card) {
    if (!this.canTriggerNow(room).allowed) return [];
    if (!player || !card || card.isFaceDown || card.isFaceUp === false) return [];
    if (!MANUAL_IN_PLAY_ZONES.has(card.zone)) return [];

    const controllerId = card.controllerId || card.ownerId || "";
    if (controllerId && controllerId !== player.sessionId) return [];
    if (!card.templateId || !AbilityLookup.hasLogic(card.templateId)) return [];

    const abilities = AbilityLookup.resolveAbilities(card.templateId, {
      actionType: ActionType.ACTIVATE_ABILITY,
      inGameType: card.inGameType,
      inGameAlignment: card.inGameAlignment,
      isStarCard: card.IsStarCard,
      card,
    });
    if (!Array.isArray(abilities) || abilities.length === 0) return [];

    const allowUpkeepImmediate = this._isUpkeepImmediateArtifactWindow(room, player, card);
    const eligibleCandidates = abilities.filter((a) => {
      if (!a || AbilityLookup.isStarAbility(a, { isStarCard: Boolean(card.IsStarCard) })) return false;
      const mode = String(a.activation_mode || "").toLowerCase();
      if (mode === AST_ACTIVATION_MODES.MANUALLY_TRIGGERED) return true;
      if (
        allowUpkeepImmediate &&
        mode === AST_ACTIVATION_MODES.IMMEDIATE &&
        !AbilityLookup.isPassiveModifierAbility(a) &&
        !this._isPurePermanentOngoing(a)
      ) {
        return true;
      }
      return false;
    });
    if (eligibleCandidates.length === 0) return [];

    const sideModifiers = AbilityLookup.getSideLimitModifiers(card.templateId, {
      inGameType: card.inGameType,
      inGameAlignment: card.inGameAlignment,
      card,
    });

    const entries = [];
    const seenGroups = new Set();

    for (const ability of eligibleCandidates) {
      const isUpkeepImmediate =
        String(ability.activation_mode || "").toLowerCase() === AST_ACTIVATION_MODES.IMMEDIATE;
      if (ability.choice_group) {
        if (seenGroups.has(ability.choice_group)) continue;
        seenGroups.add(ability.choice_group);

        const groupAbilities = eligibleCandidates.filter((a) => a.choice_group === ability.choice_group);
        const eligibleGroup = groupAbilities.filter((a) =>
          this._isAbilityEligible(room, player, card, a, sideModifiers, {
            upkeepOncePerTurn:
              String(a.activation_mode || "").toLowerCase() === AST_ACTIVATION_MODES.IMMEDIATE,
          })
        );
        if (eligibleGroup.length === 0) continue;

        entries.push({
          ability: eligibleGroup[0],
          groupAbilities: eligibleGroup,
          abilityId: eligibleGroup.length === 1 ? (eligibleGroup[0].ability_id || "") : "",
          choiceGroup: eligibleGroup.length > 1 ? ability.choice_group : "",
          label: eligibleGroup.length > 1
            ? EffectLabelFormatter.formatChoiceGroupLabel(eligibleGroup, card)
            : EffectLabelFormatter.formatAbilityChoiceLabel(eligibleGroup[0], card),
          isOptional: eligibleGroup.some((a) => Boolean(a.is_optional)),
          isChoice: eligibleGroup.length > 1,
        });
        continue;
      }

      if (
        !this._isAbilityEligible(room, player, card, ability, sideModifiers, {
          upkeepOncePerTurn: isUpkeepImmediate,
        })
      ) {
        continue;
      }

      entries.push({
        ability,
        abilityId: ability.ability_id || "",
        choiceGroup: "",
        label: EffectLabelFormatter.formatAbilityChoiceLabel(ability, card),
        isOptional: Boolean(ability.is_optional),
        isChoice: false,
      });
    }

    return entries;
  }

  /**
   * Builds client-safe serializable descriptors for UI rendering.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active GameRoom.
   * @param {object} player Acting player state.
   * @param {object} card In-game card instance.
   * @returns {Array<{ abilityId: string, choiceGroup: string, label: string, isOptional: boolean }>}
   */
  static getClientDescriptors(room, player, card) {
    return this.getEligibleEntries(room, player, card).map((entry) => ({
      abilityId: entry.abilityId,
      choiceGroup: entry.choiceGroup,
      label: entry.label,
      isOptional: entry.isOptional,
    }));
  }

  /**
   * Returns true if the card's active side (including `shared` for dual cards, excluding `is_star: true`)
   * defines at least one `activation_mode: "manually_triggered"` ability in cards_logic.json.
   *
   * @param {object} card Card instance.
   * @returns {boolean} True when a manual ability exists on the active side.
   */
  static hasManualAbilityDefinition(card) {
    if (!card || !card.templateId || !AbilityLookup.hasLogic(card.templateId)) {
      return false;
    }
    const abilities = AbilityLookup.resolveAbilities(card.templateId, {
      actionType: ActionType.ACTIVATE_ABILITY,
      inGameType: card.inGameType,
      inGameAlignment: card.inGameAlignment,
      isStarCard: card.IsStarCard,
      card,
    });
    if (!Array.isArray(abilities) || abilities.length === 0) return false;
    return abilities.some(
      (a) =>
        !a?.is_star &&
        String(a?.activation_mode || "").toLowerCase() === AST_ACTIVATION_MODES.MANUALLY_TRIGGERED
    );
  }

  /**
   * Synchronizes the synced `card.hasManualAbility` schema flag from authoritative AST logic.
   *
   * @param {object} card Card instance.
   * @returns {boolean} The updated flag value.
   */
  static syncCardManualAbilityFlag(card) {
    if (!card) return false;
    const hasManual = this.hasManualAbilityDefinition(card);
    card.hasManualAbility = hasManual;
    return hasManual;
  }

  /**
   * Returns true when `card` is an active face-up Artifact controlled by the active player
   * during their own Upkeep Phase, enabling activation of its `immediate` abilities.
   *
   * @private
   */
  static _isUpkeepImmediateArtifactWindow(room, player, card) {
    const state = room?.state;
    if (!state || !player || !card) return false;
    if (state.currentPhase !== PHASES.UPKEEP) return false;
    if (state.activePlayer !== player.sessionId) return false;
    if (card.zone !== ZONES.ARTIFACT) return false;
    if (card.isFaceDown || card.isFaceUp === false) return false;
    const controllerId = card.controllerId || card.ownerId || "";
    return !controllerId || controllerId === player.sessionId;
  }

  /**
   * Returns true when every cost/effect step on an ability is a permanent ongoing modifier.
   *
   * @private
   */
  static _isPurePermanentOngoing(ability) {
    const steps = [
      ...(Array.isArray(ability?.costs) ? ability.costs : []),
      ...(Array.isArray(ability?.effects) ? ability.effects : []),
    ];
    if (steps.length === 0) return false;
    return steps.every(
      (step) =>
        String(step?.effect_type || "").toLowerCase() === AST_EFFECT_TYPES.ONGOING &&
        String(step?.duration || "").toLowerCase() === "permanent"
    );
  }

  /**
   * Checks whether a single manual or Upkeep-Artifact ability can currently be activated.
   *
   * @private
   */
  static _isAbilityEligible(room, player, card, ability, sideModifiers, opts = {}) {
    if (!ability) return false;
    if (NegateSuppressionService.isAbilitySuppressed(room, card, ability)) return false;
    const limit = AbilityActivationTracker.canActivate(room, {
      playerId: player.sessionId,
      card,
      ability,
      sideModifiers,
    });
    if (!limit.allowed) return false;
    if (opts.upkeepOncePerTurn) {
      const abilityKey = AbilityActivationTracker._resolveAbilityKey(ability);
      const usedThisTurn = AbilityActivationTracker.getLimitUsageCount(
        room,
        player.sessionId,
        card.id,
        abilityKey,
        AST_LIMIT_SCOPES.TURN,
        false
      );
      if (usedThisTurn >= 1) return false;
    }
    const cond = ConditionEvaluator.evaluate(ability.conditions, {
      room,
      player,
      card,
      sourceCard: card,
      actionType: ActionType.ACTIVATE_ABILITY,
      targetSelectionService: TargetSelectionService,
    });
    return Boolean(cond?.valid);
  }
}

module.exports = { ManualAbilityService, MANUAL_IN_PLAY_ZONES };

// server/src/ast/AbilityResolver.js
const { AbilityLookup } = require("./AbilityLookup");
const { ConditionEvaluator } = require("./ConditionEvaluator");
const { AstEffectRunner } = require("./AstEffectRunner");
const { TargetSelectionService } = require("./TargetSelectionService");
const { parseTargetCount } = require("./TargetCountResolver");
const { SpecialTargetingRules } = require("./SpecialTargetingRules");
const { ContextScopeHelper } = require("./ContextScopeHelper");
const { StepDependencyHelper } = require("./StepDependencyHelper");
const { EffectLabelFormatter } = require("./EffectLabelFormatter");
const { ActionTelegraphService } = require("../services/ActionTelegraphService");
const { BattleCharacterClassifier } = require("../services/BattleCharacterClassifier");
const { BattleTriggerService } = require("../services/BattleTriggerService");
const { ChronicleRollbackService } = require("../services/ChronicleRollbackService");
const { CardVisibilityService } = require("../services/CardVisibilityService");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const {
  AST_MESSAGES,
  AST_ACTIONS,
  AST_SELECTION_MODES,
  AST_OPTIONAL_ACTORS,
} = require("../../../shared/astConstants");
const { ActionType } = require("../../../shared/actions");
const { SERVER_MESSAGES } = require("../../../shared/protocolConstants");
const { ZONES } = require("../../../shared/zones");
const { formatCardLink } = require("../utils/gameLogFormatter");
const logger = require("../utils/logger");

/**
 * High-level coordinator bridging EffectChronicle items to the AST execution engine.
 */
class AbilityResolver {
  /**
   * @param {import('../rooms/GameRoom').GameRoom} room Game room instance.
   */
  constructor(room) {
    this.room = room;
  }

  /**
   * Resolves an enqueued ChronicleItem through the AST engine.
   *
   * @param {object} item ChronicleItem instance being resolved.
   * @param {object} [options] Execution options (e.g. targetCardIds).
   * @returns {{ handled: boolean, awaitingTargetSelection?: boolean, eligible?: object, snapshots?: object[], logEntries?: string[], reason?: string, fallbackText?: string }}
   */
  resolve(item, options = {}) {
    if (!item) {
      return { handled: false, reason: "MISSING_ITEM" };
    }

    const card = this.room?.cardLookup?.get(item.cardId);
    const fallbackBand = card ? AbilityResolver.getFallbackBandAbility(card) : null;
    if (!card) {
      logger.info(
        `[AbilityResolver] Card not found for cardId '${item.cardId}'. Triggering fallback.`
      );
      return { handled: false, reason: "CARD_OR_TEMPLATE_NOT_FOUND" };
    }

    const player = this.room.state.players.get(item.controllerId);
    if (!player) {
      return { handled: false, reason: "CONTROLLER_NOT_FOUND" };
    }

    // 1. Declined response (ability-level decline; step-level optional declines are handled below)
    if (options.accepted === false && !item._pendingStepOptional) {
      return {
        handled: true,
        snapshots: [],
        logEntries: [`${player.name} chooses not to activate ${formatCardLink(card)}.`],
      };
    }

    const templateId = card.templateId;
    const hasLogic = Boolean(templateId && AbilityLookup.hasLogic(templateId));

    // 2. Resolve side-specific abilities if AST logic exists
    let targetAbility = null;
    let firstEffect = null;
    let resolvedAbilitiesList = [];
    let isChoiceGroup = false;
    let isParentAbilityId = false;
    let noMatchingBattleAbility = false;

    const BATTLE_ENTRY_ACTIONS = new Set([
      ActionType.RESCUE_ATTEMPT,
      ActionType.BLOCK_RESCUE,
      ActionType.PLAY_GOOD_ENHANCEMENT,
      ActionType.PLAY_EVIL_ENHANCEMENT,
    ]);

    if (hasLogic) {
      const abilities = AbilityLookup.resolveAbilities(templateId, {
        actionType: item.actionType,
        inGameType: card.inGameType,
        inGameAlignment: card.inGameAlignment,
        isStarCard: card.IsStarCard,
        card,
      });
      resolvedAbilitiesList = abilities;

      if (abilities.length > 0) {
        const isStarActionItem = item.actionType === ActionType.ACTIVATE_STAR_ABILITY;
        const starScopedAbilities = isStarActionItem
          ? abilities.filter((a) => AbilityLookup.isStarAbility(a, { isStarCard: true }))
          : abilities;
        const isBattleEntryWildcard =
          !item.abilityId &&
          !item._choiceGroup &&
          !options.chosenAbilityId &&
          BATTLE_ENTRY_ACTIONS.has(item.actionType);
        const effectiveAbilities = isBattleEntryWildcard
          ? starScopedAbilities.filter(
              (a) =>
                BattleCharacterClassifier.isAbilityTriggeredOnBattleEntry(a, item.actionType, card) &&
                BattleTriggerService.matchesTriggerParticipants(a, { room: this.room, player, card })
            )
          : starScopedAbilities;

        if ((isBattleEntryWildcard || isStarActionItem) && effectiveAbilities.length === 0) {
          noMatchingBattleAbility = true;
        } else {
          // Choice Group support: prompt player to select between multiple effects (e.g. "Choose One")
          const matchedAbility = item.abilityId
            ? effectiveAbilities.find((a) => a.ability_id === item.abilityId)
            : (item._choiceGroup
              ? effectiveAbilities.find((a) => a?.choice_group === item._choiceGroup)
              : effectiveAbilities[0]);
          const choiceGroup = matchedAbility?.choice_group;
          const choiceAbilities = choiceGroup
            ? effectiveAbilities.filter((a) => a.choice_group === choiceGroup)
            : [];
          isChoiceGroup = choiceAbilities.length > 1;
          isParentAbilityId = Boolean(
            item.abilityId &&
            choiceAbilities.some((a) => a.parent_ability_id === item.abilityId)
          );

          if (isChoiceGroup && !options.chosenAbilityId && (!item.abilityId || isParentAbilityId)) {
            const { NegateSuppressionService } = require("../services/NegateSuppressionService");
            const suppressionsById = new Map();
            if (!options.skipSuppressionCheck) {
              for (const ca of choiceAbilities) {
                const sup = NegateSuppressionService.findBlockingSuppression(this.room, card, ca);
                if (sup) suppressionsById.set(ca.ability_id, sup);
              }
              if (suppressionsById.size === choiceAbilities.length) {
                const firstSup = suppressionsById.get(choiceAbilities[0]?.ability_id) || null;
                return this._handleSuppressedByOngoingNegate(player, card, item, firstSup);
              }
            }

            const { evaluatedChoices, allowDecline } = this._evaluateChoiceOptions(choiceAbilities, player, card, suppressionsById);

            if (evaluatedChoices.every((c) => c.disabled)) {
              const allLimitBlocked = evaluatedChoices.every((c) => c.limitReached);
              if (allLimitBlocked) {
                const firstLimitCheck = AbilityActivationTracker.canActivate(this.room, {
                  playerId: player.sessionId,
                  card,
                  ability: choiceAbilities[0],
                  abilityGroupId: item._abilityGroupId || item.id || "",
                  sideModifiers: this._getSideLimitModifiers(card),
                });
                if (!firstLimitCheck.allowed) {
                  return this._handleActivationLimitReached(player, card, item, firstLimitCheck);
                }
              }
              return this._handleNoValidTargets(player, card, item);
            }

            if (options.accepted !== false) {
              const choices = this._buildClientChoiceOptions(evaluatedChoices, choiceAbilities);

              const client = this.room.clients?.find((c) => c.sessionId === player.sessionId);
              if (client && typeof client.send === "function") {
                client.send(AST_MESSAGES.REQUEST_OPTIONAL_ABILITY, {
                  abilityId: "",
                  itemId: item.id,
                  cardId: card.id || item.cardId,
                  cardTitle: card.Name || item.title,
                  promptText: `Choose an effect for ${card.Name || item.title}:`,
                  action: "choose",
                  cardImageFile: card.ImageFile || "",
                  templateId: card.templateId || "",
                  choices,
                  allowDecline,
                });
              }
              return {
                handled: true,
                awaitingConfirmation: true,
              };
            }
          }

          const effectiveAbilityId =
            options.chosenAbilityId || (isParentAbilityId ? "" : item.abilityId);
          if (effectiveAbilityId) {
            item.abilityId = effectiveAbilityId;
          }

          targetAbility = (item.abilityId && effectiveAbilities.find((a) => a.ability_id === item.abilityId))
            || effectiveAbilities[0];

          const evalResult =
            typeof item.effectStepIndex === "number" && item.effectStepIndex > 0
              ? { valid: true }
              : ConditionEvaluator.evaluate(targetAbility.conditions, {
                  room: this.room,
                  player,
                  card,
                });

          if (!evalResult.valid) {
            logger.info(
              `[AbilityResolver] Conditions not met for '${item.title}': ${evalResult.reason}. Triggering fallback.`
            );
            return { handled: false, reason: "CONDITIONS_UNMET" };
          }

          const limitCheck = AbilityActivationTracker.canActivate(this.room, {
            playerId: player.sessionId,
            card,
            ability: targetAbility,
            abilityGroupId: item._abilityGroupId || item.id || "",
            sideModifiers: this._getSideLimitModifiers(card),
          });
          if (!limitCheck.allowed) {
            return this._handleActivationLimitReached(player, card, item, limitCheck);
          }

          const { NegateSuppressionService } = require("../services/NegateSuppressionService");
          if (!options.skipSuppressionCheck) {
            const blockingSup = NegateSuppressionService.findBlockingSuppression(this.room, card, targetAbility);
            if (blockingSup) {
              return this._handleSuppressedByOngoingNegate(player, card, item, blockingSup);
            }
          }

          firstEffect = targetAbility.costs?.[0] || targetAbility.effects?.[0];
        }
      }
    }

    const isBattleContext =
      card.zone === ZONES.BATTLEFIELD ||
      item.actionType === ActionType.RESCUE_ATTEMPT ||
      item.actionType === ActionType.BLOCK_RESCUE;

    if (
      (!targetAbility || (!item.abilityId && (!firstEffect || !AstEffectRunner._handlers[firstEffect.action]))) &&
      isBattleContext &&
      fallbackBand
    ) {
      targetAbility = fallbackBand;
      firstEffect = fallbackBand.effects[0];
    }

    const isFallbackBand = targetAbility?.ability_id === "fallback_band";
    if (!targetAbility && noMatchingBattleAbility) {
      return { handled: false, reason: "NO_MATCHING_ABILITY" };
    }

    // Pre-validate target viability for single abilities before prompting or executing
    const isResumingStep =
      (typeof item._currentStepIndex === "number" && item._currentStepIndex > 0) ||
      Boolean(
        item._pendingStepOptional ||
        item._pendingReplacement ||
        item._pendingReplacementSelection ||
        options.resumingFromReplacement ||
        options.targetCardIds ||
        options.targetPileId ||
        options.specialInitiativeDeclined ||
        options.visibilityDismissed
      );

    const hasExplicitStep = typeof item.effectStepIndex === "number" && item.effectStepIndex >= 0;
    const sortedForViability = AbilityLookup.getOrderedAbilitySteps(targetAbility);
    const stepEffectForViability = hasExplicitStep ? sortedForViability[item.effectStepIndex] || null : null;

    if (targetAbility && hasExplicitStep && !isResumingStep) {
      const priorOutcomes = StepDependencyHelper.getStepOutcomes(this.room, item);
      if (!StepDependencyHelper.isDependencyMet(sortedForViability, item.effectStepIndex, priorOutcomes)) {
        StepDependencyHelper.recordStepOutcome(this.room, item, item.effectStepIndex, false);
        return {
          handled: true,
          skippedByDependency: true,
          reason: "DEPENDENCY_UNMET",
          snapshots: [],
          logEntries: [],
        };
      }
    }

    if (targetAbility && !isResumingStep) {
      const hasCosts = Array.isArray(targetAbility.costs) && targetAbility.costs.length > 0;
      const evalStep = hasCosts && hasExplicitStep && item.effectStepIndex === 0 && !item.isConfirmed
        ? null
        : stepEffectForViability;
      const targetViability = this._evaluateAbilityViability(targetAbility, player, card, {
        stepEffect: evalStep,
        item,
      });
      const anyCardAbilityViable =
        resolvedAbilitiesList.length > 0
          ? resolvedAbilitiesList.some((a) => this._evaluateAbilityViability(a, player, card).viable)
          : targetViability.viable;
      const hasExplicitSingleAbility = Boolean(item.abilityId && !isChoiceGroup && !isParentAbilityId);

      if (!targetViability.viable && (hasExplicitSingleAbility || !anyCardAbilityViable || isChoiceGroup)) {
        if (hasExplicitStep) {
          StepDependencyHelper.recordStepOutcome(this.room, item, item.effectStepIndex, false);
        }
        return this._handleNoValidTargets(player, card, item, targetAbility);
      }
    }

    // 3. Optional ability confirmation check (both AST and Tabletop)
    const isStarActivation =
      item.actionType === "ACTIVATE_STAR_ABILITY" ||
      item.actionType === ActionType?.ACTIVATE_STAR_ABILITY ||
      Boolean(item.isDeclared) ||
      Boolean(options.isDeclared) ||
      Boolean(targetAbility?.is_star);

    const isAlreadyAccepted =
      Boolean(item.isConfirmed || item.accepted || item.isDeclared || options.accepted === true || options.isDeclared);
    if ((options.accepted === true || options.isDeclared || item.isDeclared) && !item._pendingStepOptional) {
      item.isConfirmed = true;
    }
    const isStepAfterFirst = typeof item.effectStepIndex === "number" && item.effectStepIndex > 0;
    const firstStepEffect = hasExplicitStep ? stepEffectForViability : sortedForViability[0];
    const isStepManagedOptional = Boolean(firstStepEffect?.is_optional === true);
    const isOptional =
      (!isStepAfterFirst || Boolean(item.isOptional)) &&
      Boolean(targetAbility?.is_optional || (!isStepManagedOptional && item.isOptional)) &&
      !isAlreadyAccepted &&
      !item._pendingStepOptional;

    if (isOptional && options.accepted === undefined && !isStarActivation) {
      const promptEffect = stepEffectForViability || firstEffect;
      this._sendOptionalPrompt(player, card, item, targetAbility, promptEffect, isFallbackBand);
      return {
        handled: true,
        awaitingConfirmation: true,
      };
    }

    // 4. If no targetAbility, trigger tabletop fallback
    if (!targetAbility) {
      logger.info(
        `[AbilityResolver] No AST logic found for '${card.Name}' (${templateId}). Tabletop resolution.`
      );
      return { handled: false, reason: "NO_AST_LOGIC" };
    }

    // 5. Single-step or multi-step interactive targeting and execution loop
    const sortedEffects = AbilityLookup.getOrderedAbilitySteps(targetAbility);

    if (sortedEffects.length === 0) {
      return { handled: false, reason: "EMPTY_EFFECTS" };
    }

    if (hasExplicitStep && item.effectStepIndex >= sortedEffects.length) {
      return { handled: true, snapshots: [], logEntries: [] };
    }

    if (!Array.isArray(item._accumulatedSnapshots)) item._accumulatedSnapshots = [];
    if (!Array.isArray(item._accumulatedLogs)) item._accumulatedLogs = [];
    if (!Array.isArray(item._openedVisibilitySessionIds)) item._openedVisibilitySessionIds = [];
    if (item._abilityGroupId) {
      const inheritedVisIds = CardVisibilityService.takeGroupSessions(this.room, item._abilityGroupId);
      for (const vid of inheritedVisIds) {
        if (!item._openedVisibilitySessionIds.includes(vid)) {
          item._openedVisibilitySessionIds.push(vid);
        }
      }
    }
    if (!item._stepSnapshots || typeof item._stepSnapshots !== "object") item._stepSnapshots = {};
    if (item._abilityGroupId && this.room._abilityGroupStepSnapshots?.has(item._abilityGroupId)) {
      const savedSteps = this.room._abilityGroupStepSnapshots.get(item._abilityGroupId);
      if (savedSteps && typeof savedSteps === "object") {
        item._stepSnapshots = { ...savedSteps, ...item._stepSnapshots };
      }
    }
    let startStepIdx = hasExplicitStep
      ? (options.visibilityDismissed && typeof item._currentStepIndex === "number"
          ? item._currentStepIndex
          : item.effectStepIndex)
      : (typeof item._currentStepIndex === "number" ? item._currentStepIndex : 0);
    const endStepIdx = hasExplicitStep ? item.effectStepIndex + 1 : sortedEffects.length;
    let stepOptions = { ...options };

    if (item._pendingStepOptional && options.accepted !== undefined) {
      const stepResp = this._handlePendingStepOptionalResponse(
        player,
        card,
        item,
        targetAbility,
        sortedEffects,
        hasExplicitStep,
        endStepIdx,
        options
      );
      if (stepResp?.earlyReturn) {
        return stepResp.earlyReturn;
      }
      if (typeof stepResp?.nextStartStepIdx === "number") {
        startStepIdx = stepResp.nextStartStepIdx;
        stepOptions = {};
      } else if (typeof stepResp?.resumeStepIdx === "number") {
        startStepIdx = stepResp.resumeStepIdx;
        if (stepResp.optionalAcceptedPlayerIds) {
          stepOptions = { ...stepOptions, optionalAcceptedPlayerIds: stepResp.optionalAcceptedPlayerIds };
        }
      }
    }

    if (!item._previousSnapshot && item._abilityGroupId && this.room._abilityGroupLastSnapshot) {
      const groupSnap = this.room._abilityGroupLastSnapshot.get(item._abilityGroupId);
      if (groupSnap) {
        item._previousSnapshot = groupSnap;
      }
    }

    for (let stepIdx = startStepIdx; stepIdx < endStepIdx; stepIdx++) {
      item._currentStepIndex = stepIdx;
      const currentEffect = sortedEffects[stepIdx];

      const stepOutcomes = StepDependencyHelper.getStepOutcomes(this.room, item);
      if (!StepDependencyHelper.isDependencyMet(sortedEffects, stepIdx, stepOutcomes)) {
        StepDependencyHelper.recordStepOutcome(this.room, item, stepIdx, false);
        if (hasExplicitStep) {
          return {
            handled: true,
            skippedByDependency: true,
            reason: "DEPENDENCY_UNMET",
            snapshots: [],
            logEntries: [],
          };
        }
        continue;
      }

      if (
        !this._areStepConditionsMet(currentEffect, player, card, {
          actorCard: options.actorCard,
          previousSnapshot: item._previousSnapshot || null,
        })
      ) {
        StepDependencyHelper.recordStepOutcome(this.room, item, stepIdx, false);
        if (hasExplicitStep) {
          return {
            handled: true,
            skippedByCondition: true,
            reason: "CONDITION_UNMET",
            snapshots: [...item._accumulatedSnapshots],
            logEntries: [...item._accumulatedLogs],
          };
        }
        continue;
      }

      const isSupportedAction = Boolean(
        currentEffect && AstEffectRunner._handlers[currentEffect.action]
      );

      if (!isSupportedAction) {
        if (stepIdx === 0 || hasExplicitStep) {
          return { handled: false, reason: "UNSUPPORTED_ACTION" };
        }
        continue;
      }

      if (
        stepOptions.targetPileId &&
        !stepOptions.targetCardIds &&
        TargetSelectionService.isTwoStepPileSearch(currentEffect.target, {
          sourceCard: card,
          actionType: currentEffect.action,
        })
      ) {
        item._selectedPileId = stepOptions.targetPileId;
        stepOptions = { ...stepOptions, targetPileId: undefined };
      }

      const hasExplicitTargets = Boolean(
        stepOptions.targetCardIds ||
        stepOptions.targetPileId ||
        stepOptions.specialInitiativeDeclined
      );
      const isStepOptional = Boolean(currentEffect.is_optional === true);

      if (isStepOptional && !hasExplicitTargets && !item._selectedPileId) {
        if (!hasExplicitStep) {
          const stepViab = this._evaluateSingleStepViability(currentEffect, targetAbility, player, card, {
            item,
            isStepCheck: true,
            actorCard: options.actorCard,
          });
          if (!stepViab.isViable) {
            StepDependencyHelper.recordStepOutcome(this.room, item, stepIdx, false);
            continue;
          }
        }
        const stepActor = StepDependencyHelper.resolveOptionalActor(currentEffect);
        if (
          stepIdx === 0 &&
          targetAbility?.is_optional &&
          stepActor === AST_OPTIONAL_ACTORS.CONTROLLER &&
          isAlreadyAccepted
        ) {
          StepDependencyHelper.recordStepDecision(item, stepIdx, player.sessionId, true);
        }
        const pendingDecider = StepDependencyHelper.getNextPendingDecider(
          this.room,
          player,
          item,
          currentEffect,
          stepIdx
        );
        if (pendingDecider) {
          this._flushAccumulatedLogs(item);
          this._sendStepOptionalPrompt(player, pendingDecider, card, item, targetAbility, currentEffect, stepIdx);
          return {
            handled: true,
            awaitingConfirmation: true,
          };
        }
        const acceptedIds = StepDependencyHelper.getAcceptedPlayerIds(item, stepIdx);
        if (acceptedIds.length === 0) {
          StepDependencyHelper.recordStepOutcome(this.room, item, stepIdx, false);
          if (hasExplicitStep) {
            return {
              handled: true,
              stepDeclined: true,
              snapshots: [...item._accumulatedSnapshots],
              logEntries: [...item._accumulatedLogs],
            };
          }
          continue;
        }
        if (stepActor === AST_OPTIONAL_ACTORS.BOTH) {
          stepOptions = { ...stepOptions, optionalAcceptedPlayerIds: acceptedIds };
        }
      }

      const isEitherZoneChoice = TargetSelectionService.isEitherPrivateZoneAllChoice(
        currentEffect.target,
        {
          sourceCard: card,
          actionType: currentEffect.action,
        }
      );

      const isChainedOrSelf =
        currentEffect.action === AST_ACTIONS.DRAW ||
        currentEffect.action === AST_ACTIONS.NEGATE ||
        currentEffect.action === AST_ACTIONS.INTERRUPT ||
        currentEffect.target?.selection_mode === AST_SELECTION_MODES.CHAINED_TARGET ||
        currentEffect.target?.selection_mode === AST_SELECTION_MODES.CONTEXT_REMAINDER ||
        currentEffect.target?.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF ||
        (currentEffect.target?.selection_mode === AST_SELECTION_MODES.AUTOMATIC_NEXT && !isEitherZoneChoice) ||
        (currentEffect.target?.selection_mode === AST_SELECTION_MODES.AUTOMATIC_LAST && !isEitherZoneChoice);

      if (currentEffect.target && !hasExplicitTargets && !isChainedOrSelf) {
        const isStagedOptionalExchange =
          currentEffect.action === AST_ACTIONS.EXCHANGE &&
          item?._previousSnapshot?.exchangePhase === "staged" &&
          Boolean(targetAbility.is_optional || item.isOptional || isStepOptional);
        const eligible = TargetSelectionService.resolveEligibleTargets(
          this.room,
          player,
          currentEffect.target,
          {
            room: this.room,
            sourceCard: card,
            actorCard: options.actorCard,
            ability: targetAbility,
            actionType: currentEffect.action,
            effect: currentEffect,
            isOptional: Boolean(
              isStepOptional ||
              ((targetAbility.is_optional || item.isOptional) && (stepIdx === 0 || isStagedOptionalExchange))
            ),
            selectedPileId: item._selectedPileId || undefined,
            previousSnapshot: item._previousSnapshot || null,
            stepSnapshots: item._stepSnapshots,
            accumulatedSnapshots: item._accumulatedSnapshots,
            options: stepOptions,
          }
        );

        // Round 1 Opponent Reserve Read-Only Inspection
        if (
          eligible.eligibleCardIds.length === 0 &&
          eligible.canInspectOpponentReserve &&
          !item._inspectedOpponentReserve
        ) {
          item._inspectedOpponentReserve = true;
          this._flushAccumulatedLogs(item);
          this._sendReserveInspectPrompt(player, card, item, targetAbility, eligible);
          return {
            handled: true,
            awaitingTargetSelection: true,
            eligible,
          };
        }

        // Empty searched pile after explicit Step 1 or single searchable pile selection:
        // open read-only view instead of failing silently (REG 556-559 Fail-to-Find).
        const isManualPileSearchMode =
          currentEffect.target?.selection_mode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
          currentEffect.target?.selection_mode === AST_SELECTION_MODES.MANUAL_OPPONENT;
        if (
          isManualPileSearchMode &&
          (item._selectedPileId || eligible.hasSearchableNonEmptyPile) &&
          eligible.targetType === "card" &&
          eligible.eligibleCardIds.length === 0 &&
          eligible.searchedPiles.length > 0 &&
          !item._inspectedEmptyPile
        ) {
          item._inspectedEmptyPile = true;
          this._flushAccumulatedLogs(item);
          this._sendEmptyPileInspectPrompt(player, card, item, targetAbility, eligible);
          return {
            handled: true,
            awaitingTargetSelection: true,
            eligible,
          };
        }

        // Opponent hand verification reveal on 0 matching targets (REG Hand Reveal):
        // when targeting a filtered card in opponent's non-empty hand yields 0 matches,
        // reveal opponent's hand to verify before completing the step with 0 targets.
        if (
          eligible.canVerifyEmptyOpponentHand &&
          eligible.eligibleCardIds.length === 0 &&
          !item._verifiedEmptyOpponentHand &&
          !this._wasOpponentHandAlreadyRevealed(item, eligible.opponentHandOwnerId)
        ) {
          const verifyRes = this._revealOpponentHandForVerification(
            player,
            card,
            item,
            targetAbility,
            currentEffect,
            eligible,
            stepIdx
          );
          if (verifyRes.paused) {
            return {
              handled: true,
              awaitingTargetSelection: true,
              eligible,
            };
          }
        }

        const isAutoTarget = this._shouldAutoTarget(currentEffect, eligible, targetAbility, item, stepIdx, isFallbackBand);

        if (
          eligible.requiresSelection &&
          !isAutoTarget &&
          !(item._verifiedEmptyOpponentHand && eligible.eligibleCardIds.length === 0)
        ) {
          this._flushAccumulatedLogs(item);
          this._sendTargetSelectionPrompt(player, card, item, targetAbility, currentEffect, eligible, stepIdx);
          return {
            handled: true,
            awaitingTargetSelection: true,
            eligible,
          };
        }

        if (isAutoTarget) {
          stepOptions = { ...stepOptions, targetCardIds: [...eligible.eligibleCardIds] };
        }
      }

      const stepResult = AstEffectRunner.runSingleEffect(currentEffect, {
        room: this.room,
        player,
        card,
        item,
        ability: targetAbility,
        sortedEffects,
        effectIndex: stepIdx,
        options: stepOptions,
        previousSnapshot: item._previousSnapshot || null,
        stepSnapshots: item._stepSnapshots,
        accumulatedSnapshots: item._accumulatedSnapshots,
      });

      if (stepResult?.awaitingSpecialInitiative) {
        this._flushAccumulatedLogs(item);
        return {
          handled: true,
          awaitingSpecialInitiative: true,
        };
      }

      if (stepResult?.awaitingTargetSelection) {
        this._flushAccumulatedLogs(item);
        if (stepResult.eligible) {
          this._sendTargetSelectionPrompt(player, card, item, targetAbility, currentEffect, stepResult.eligible, stepIdx);
        }
        return {
          handled: true,
          awaitingTargetSelection: true,
          eligible: stepResult.eligible,
        };
      }

      if (stepResult?.awaitingConfirmation) {
        this._flushAccumulatedLogs(item);
        return {
          handled: true,
          awaitingConfirmation: true,
        };
      }

      if (!stepResult || !stepResult.handled) {
        return {
          handled: false,
          reason: stepResult?.reason || "UNSUPPORTED_ACTION",
        };
      }

      if (!currentEffect._isCostStep) {
        const activationRec = AbilityActivationTracker.recordActivation(this.room, {
          playerId: player.sessionId,
          card,
          ability: targetAbility,
          abilityGroupId: item._abilityGroupId || item.id || "",
          itemId: item.id,
        });
        if (activationRec.isNewActivation) {
          if (stepResult.snapshot && !stepResult.snapshot.activationId) {
            stepResult.snapshot.activationId = activationRec.activationId;
          }
          ChronicleRollbackService.recordAbilityActivation(this.room, activationRec.activationId);
          try {
            const { ManualAbilityService } = require("../services/ManualAbilityService");
            ManualAbilityService.syncCardManualAbilityFlag(card, this.room);
          } catch (_e) {}
        }
      }

      if (stepResult.snapshot) {
        item._accumulatedSnapshots.push(stepResult.snapshot);
        item._previousSnapshot = stepResult.snapshot;
        item._stepSnapshots[currentEffect.step || (stepIdx + 1)] = stepResult.snapshot;
        if (stepResult.snapshot.visibilitySessionId) {
          item._openedVisibilitySessionIds.push(stepResult.snapshot.visibilitySessionId);
        }
        if (Array.isArray(stepResult.snapshot.revealedCardIds) && stepResult.snapshot.revealedCardIds.length > 0) {
          this._trackRevealedOpponentHands(player, item, stepResult.snapshot.revealedCardIds);
        }
        if (item._abilityGroupId) {
          if (!this.room._abilityGroupLastSnapshot) {
            this.room._abilityGroupLastSnapshot = new Map();
          }
          this.room._abilityGroupLastSnapshot.set(item._abilityGroupId, stepResult.snapshot);
          if (!this.room._abilityGroupStepSnapshots) {
            this.room._abilityGroupStepSnapshots = new Map();
          }
          const groupStepMap = this.room._abilityGroupStepSnapshots.get(item._abilityGroupId) || {};
          groupStepMap[currentEffect.step || (stepIdx + 1)] = stepResult.snapshot;
          this.room._abilityGroupStepSnapshots.set(item._abilityGroupId, groupStepMap);
        }
      }
      StepDependencyHelper.recordStepOutcome(
        this.room,
        item,
        stepIdx,
        StepDependencyHelper.isSnapshotSuccessful(stepResult.snapshot)
      );
      if (stepResult.logEntry) {
        item._accumulatedLogs.push(stepResult.logEntry);
      }

      if (currentEffect._isCostStep) {
        const costPaid = AstEffectRunner.isCostSnapshotPaid(stepResult.snapshot);
        if (!costPaid) {
          if (item._openedVisibilitySessionIds.length > 0 && !options.keepVisibilityOpen) {
            CardVisibilityService.closeAbilitySessions(this.room, item._openedVisibilitySessionIds);
          }
          const finalSnapshots = [...item._accumulatedSnapshots];
          const finalLogs = [...item._accumulatedLogs];
          item._currentStepIndex = 0;
          item._accumulatedSnapshots = [];
          item._accumulatedLogs = [];
          item._openedVisibilitySessionIds = [];
          item._stepSnapshots = {};
          item._previousSnapshot = null;
          item._selectedPileId = "";
          item._inspectedEmptyPile = false;
          item._verifiedEmptyOpponentHand = false;
          if (card) {
            this._updateCostPaidFlag(card, false);
          }
          return {
            handled: true,
            noValidTargets: true,
            snapshots: finalSnapshots,
            logEntries: finalLogs,
          };
        }
      }

      if (
        (currentEffect.action === AST_ACTIONS.REVEAL || currentEffect.action === AST_ACTIONS.LOOK) &&
        !options.skipVisibilityPause
      ) {
        const visibleIds = currentEffect.action === AST_ACTIONS.REVEAL
          ? stepResult.snapshot?.revealedCardIds
          : stepResult.snapshot?.lookedCardIds;
        const humanRevealViewer =
          currentEffect.action === AST_ACTIONS.REVEAL
            ? this._findHumanRevealViewerClient(player.sessionId)
            : null;
        const shouldPauseForVisibility =
          Array.isArray(visibleIds) &&
          visibleIds.length > 0 &&
          (Boolean(humanRevealViewer) ||
            !this._hasNextInteractiveContextStep(
              sortedEffects,
              stepIdx,
              hasExplicitStep,
              item,
              player,
              card,
              targetAbility,
              stepResult.snapshot
            ));
        if (shouldPauseForVisibility) {
          const viewerClient =
            humanRevealViewer ||
            this.room.clients?.find((c) => c.sessionId === player.sessionId);
          if (viewerClient && typeof viewerClient.send === "function") {
            const viewerPlayer =
              this.room.state?.players?.get?.(viewerClient.sessionId) || player;
            const payload = CardVisibilityService.buildVisibilityInspectPayload(this.room, {
              player: viewerPlayer,
              card,
              item,
              ability: targetAbility,
              effect: currentEffect,
              snapshot: stepResult.snapshot,
            });
            if (payload) {
              this._flushAccumulatedLogs(item);
              item._awaitingVisibilityDismiss = true;
              item._visibilityDismissPlayerId = viewerClient.sessionId;
              item._visibilityInspectPayload = payload;
              item._currentStepIndex = stepIdx + 1;
              if (this.room.state?.effectChronicle) {
                this.room.state.effectChronicle.priorityPlayerId = viewerClient.sessionId;
              }
              viewerClient.send(AST_MESSAGES.REQUEST_TARGET_SELECTION, payload);
              return {
                handled: true,
                awaitingTargetSelection: true,
              };
            }
          }
        }
      }

      stepOptions = {};
      item._selectedPileId = "";
      item._inspectedEmptyPile = false;
      item._verifiedEmptyOpponentHand = false;
    }

    const finalSnapshots = [...item._accumulatedSnapshots];
    const finalLogs = [...item._accumulatedLogs];
    if (targetAbility) {
      const activationRec = AbilityActivationTracker.recordActivation(this.room, {
        playerId: player.sessionId,
        card,
        ability: targetAbility,
        abilityGroupId: item._abilityGroupId || item.id || "",
        itemId: item.id,
      });
      if (activationRec.isNewActivation) {
        if (finalSnapshots[0] && !finalSnapshots[0].activationId) {
          finalSnapshots[0].activationId = activationRec.activationId;
        }
        ChronicleRollbackService.recordAbilityActivation(this.room, activationRec.activationId);
        try {
          const { ManualAbilityService } = require("../services/ManualAbilityService");
          ManualAbilityService.syncCardManualAbilityFlag(card, this.room);
        } catch (_e) {}
      }
    }
    const hasPendingGroupSibling = Boolean(
      hasExplicitStep &&
      item._abilityGroupId &&
      this.room.state?.effectChronicle?.items?.some?.(
        (sib) => sib && sib.id !== item.id && sib._abilityGroupId === item._abilityGroupId
      )
    );
    if (item._openedVisibilitySessionIds.length > 0 && !options.keepVisibilityOpen) {
      if (hasPendingGroupSibling) {
        CardVisibilityService.attachGroupSessions(
          this.room,
          item._abilityGroupId,
          item._openedVisibilitySessionIds
        );
      } else {
        CardVisibilityService.closeAbilitySessions(this.room, item._openedVisibilitySessionIds);
      }
    }
    item._currentStepIndex = 0;
    item._accumulatedSnapshots = [];
    item._accumulatedLogs = [];
    item._openedVisibilitySessionIds = [];
    item._stepSnapshots = {};
    item._previousSnapshot = null;
    item._selectedPileId = "";
    item._inspectedEmptyPile = false;
    item._verifiedEmptyOpponentHand = false;
    item._revealedOpponentHandOwnerIds = [];

    if (card && this._isCostOrOpponentChoiceAbility(targetAbility)) {
      const paidAny = finalSnapshots.some((s) => AstEffectRunner.isCostSnapshotPaid(s));
      if (item._abilityGroupId) {
        if (!this.room._abilityGroupMovedAny) {
          this.room._abilityGroupMovedAny = new Map();
        }
        const prevGroupPaid = Boolean(this.room._abilityGroupMovedAny.get(item._abilityGroupId));
        const combinedPaid = prevGroupPaid || paidAny;
        this.room._abilityGroupMovedAny.set(item._abilityGroupId, combinedPaid);
        const isLastStep = !hasExplicitStep || item.effectStepIndex >= sortedEffects.length - 1;
        if (isLastStep) {
          this._updateCostPaidFlag(card, combinedPaid);
        }
      } else {
        this._updateCostPaidFlag(card, paidAny);
      }
    }

    return {
      handled: true,
      snapshots: finalSnapshots,
      logEntries: finalLogs,
      ability: targetAbility,
      isStarAbility: isStarActivation,
    };
  }

  /**
   * Re-emits the pending interactive prompt (Choice, Optional, Target Selection, or Special Initiative)
   * for a restored ChronicleItem after an Undo rollback without executing effects.
   *
   * @param {object} item Restored ChronicleItem at the head of the queue.
   * @returns {{ reprompted: boolean, kind?: string }} Re-prompt outcome.
   */
  repromptItem(item) {
    if (!item) return { reprompted: false };
    if (this.room?._suppressUndoReprompt) {
      this.room._deferredUndoReprompt = true;
      return { reprompted: false, deferred: true };
    }
    const chronicle = this.room?.state?.effectChronicle;

    if (item._awaitingVisibilityDismiss && item._visibilityInspectPayload) {
      const dismissPlayerId = item._visibilityDismissPlayerId || item.controllerId;
      if (chronicle) chronicle.priorityPlayerId = dismissPlayerId;
      const viewerClient = this.room.clients?.find((c) => c.sessionId === dismissPlayerId);
      if (viewerClient && typeof viewerClient.send === "function") {
        viewerClient.send(AST_MESSAGES.REQUEST_TARGET_SELECTION, item._visibilityInspectPayload);
      }
      return { reprompted: true, kind: "target" };
    }

    if (item._pendingEquipWeaponId) {
      const equipCard = this.room?.cardLookup?.get?.(item.cardId);
      const equipPlayer = this.room?.state?.players?.get?.(item.controllerId);
      const weaponCard = this.room?.cardLookup?.get?.(item._pendingEquipWeaponId);
      if (equipCard && equipPlayer && weaponCard) {
        const { EquipHandler } = require("./handlers/EquipHandler");
        const abilities = equipCard.templateId
          ? AbilityLookup.resolveAbilities(equipCard.templateId, {
              actionType: item.actionType,
              inGameType: equipCard.inGameType,
              inGameAlignment: equipCard.inGameAlignment,
              isStarCard: equipCard.IsStarCard,
              card: equipCard,
            })
          : [];
        const matchedAb = (item.abilityId && abilities.find((a) => a.ability_id === item.abilityId)) || abilities[0] || {};
        const sortedSteps = AbilityLookup.getOrderedAbilitySteps(matchedAb);
        const stepIdx = typeof item.effectStepIndex === "number" && item.effectStepIndex >= 0
          ? item.effectStepIndex
          : (typeof item._currentStepIndex === "number" ? item._currentStepIndex : 0);
        const activeEff = sortedSteps[stepIdx] || sortedSteps[0] || { action: AST_ACTIONS.EQUIP };
        const hostEligible = EquipHandler.buildHostSelectionEligible(
          this.room,
          equipPlayer,
          weaponCard,
          equipCard,
          activeEff
        );
        if (hostEligible.eligibleCardIds.length > 0) {
          this._sendTargetSelectionPrompt(equipPlayer, equipCard, item, matchedAb, activeEff, hostEligible, stepIdx);
          return { reprompted: true, kind: "target" };
        }
      }
    }

    if (item._pendingReplacement) {
      const { ReplacementEffectService } = require("../services/ReplacementEffectService");
      if (chronicle && item._pendingReplacement.controllerId) {
        chronicle.priorityPlayerId = item._pendingReplacement.controllerId;
      }
      ReplacementEffectService.sendPendingReplacementPrompt(this.room, item);
      return { reprompted: true, kind: "replacement" };
    }

    if (item._pendingReplacementSelection) {
      const { ReplacementEffectService } = require("../services/ReplacementEffectService");
      if (chronicle && item._pendingReplacementSelection.controllerId) {
        chronicle.priorityPlayerId = item._pendingReplacementSelection.controllerId;
      }
      ReplacementEffectService.sendPendingReplacementSelectionPrompt(this.room, item);
      return { reprompted: true, kind: "replacement_selection" };
    }

    if (item.pendingSpecialInitiative) {
      const psi = item.pendingSpecialInitiative;
      if (chronicle && psi.targetOwnerId) {
        chronicle.priorityPlayerId = psi.targetOwnerId;
      }
      if (this.room.state?.battle && psi.targetOwnerId) {
        this.room.state.battle.specialInitiativePlayerId = psi.targetOwnerId;
      }
      this.room._pendingSpecialInitiativeItem = item;
      if (item.cardId) {
        ActionTelegraphService.send(this.room, {
          sourceCardId: item.cardId,
          targetCardIds: psi.targetCardIds || (psi.targetCardId ? [psi.targetCardId] : []),
          isSpecialInitiative: true,
          persistent: true,
        });
      }
      return { reprompted: true, kind: "special_initiative" };
    }

    const card = this.room?.cardLookup?.get(item.cardId);
    const player = this.room?.state?.players?.get(item.controllerId);
    if (!card || !player) return { reprompted: false };

    const templateId = card.templateId;
    const hasLogic = Boolean(templateId && AbilityLookup.hasLogic(templateId));
    const fallbackBand = AbilityResolver.getFallbackBandAbility(card);
    let targetAbility = null;
    let firstEffect = null;
    let isChoiceGroup = false;
    let isParentAbilityId = false;

    if (hasLogic) {
      const abilities = AbilityLookup.resolveAbilities(templateId, {
        actionType: item.actionType,
        inGameType: card.inGameType,
        inGameAlignment: card.inGameAlignment,
        isStarCard: card.IsStarCard,
        card,
      });
      if (abilities.length > 0) {
        const matchedAbility = item.abilityId
          ? abilities.find((a) => a.ability_id === item.abilityId)
          : (item._choiceGroup
            ? abilities.find((a) => a?.choice_group === item._choiceGroup)
            : abilities[0]);
        const choiceGroup = matchedAbility?.choice_group;
        const choiceAbilities = choiceGroup ? abilities.filter((a) => a.choice_group === choiceGroup) : [];
        isChoiceGroup = choiceAbilities.length > 1;
        isParentAbilityId = Boolean(
          item.abilityId && choiceAbilities.some((a) => a.parent_ability_id === item.abilityId)
        );

        if (isChoiceGroup && (!item.abilityId || isParentAbilityId)) {
          const { evaluatedChoices, allowDecline } = this._evaluateChoiceOptions(choiceAbilities, player, card);
          const choices = this._buildClientChoiceOptions(evaluatedChoices, choiceAbilities);
          if (chronicle) chronicle.priorityPlayerId = item.controllerId;
          const client = this.room.clients?.find((c) => c.sessionId === player.sessionId);
          if (client && typeof client.send === "function") {
            client.send(AST_MESSAGES.REQUEST_OPTIONAL_ABILITY, {
              abilityId: "",
              itemId: item.id,
              cardId: card.id || item.cardId,
              cardTitle: card.Name || item.title,
              promptText: `Choose an effect for ${card.Name || item.title}:`,
              action: "choose",
              cardImageFile: card.ImageFile || "",
              templateId: card.templateId || "",
              choices,
              allowDecline,
            });
          }
          return { reprompted: true, kind: "choice" };
        }

        targetAbility = (item.abilityId && abilities.find((a) => a.ability_id === item.abilityId)) || abilities[0];
        firstEffect = targetAbility?.costs?.[0] || targetAbility?.effects?.[0] || null;
      }
    }

    const isBattleContext =
      card.zone === ZONES.BATTLEFIELD ||
      item.actionType === ActionType.RESCUE_ATTEMPT ||
      item.actionType === ActionType.BLOCK_RESCUE;
    if (
      (!targetAbility || (!item.abilityId && (!firstEffect || !AstEffectRunner._handlers[firstEffect.action]))) &&
      isBattleContext &&
      fallbackBand
    ) {
      targetAbility = fallbackBand;
      firstEffect = fallbackBand.effects[0];
    }

    const isFallbackBand = targetAbility?.ability_id === "fallback_band";
    const isStarActivation =
      item.actionType === "ACTIVATE_STAR_ABILITY" ||
      item.actionType === ActionType?.ACTIVATE_STAR_ABILITY ||
      Boolean(item.isDeclared) ||
      Boolean(targetAbility?.is_star);
    const isStepAfterFirst = typeof item.effectStepIndex === "number" && item.effectStepIndex > 0;
    const isAlreadyConfirmed = Boolean(item.isConfirmed || item.accepted || item.isDeclared);
    const isOptional = (!isStepAfterFirst || Boolean(item.isOptional)) && Boolean(targetAbility?.is_optional || item.isOptional) && !isAlreadyConfirmed;

    const sortedEffects = AbilityLookup.getOrderedAbilitySteps(targetAbility);
    const stepIdx = typeof item.effectStepIndex === "number" && item.effectStepIndex >= 0
      ? item.effectStepIndex
      : (typeof item._currentStepIndex === "number" ? item._currentStepIndex : 0);
    const activeEffect = sortedEffects[stepIdx] || firstEffect;

    if (item._pendingStepOptional && activeEffect) {
      const pending = item._pendingStepOptional;
      const deciderPlayer = this.room.state?.players?.get(pending.deciderId) || player;
      this._sendStepOptionalPrompt(
        player,
        { playerId: pending.deciderId, player: deciderPlayer, isOpponent: Boolean(pending.isOpponent), actor: pending.actor },
        card,
        item,
        targetAbility,
        activeEffect,
        pending.stepIdx
      );
      return { reprompted: true, kind: "optional" };
    }

    const isStepManagedOptional = Boolean(activeEffect?.is_optional === true);
    const isEffectiveAbilityOptional =
      (!isStepAfterFirst || Boolean(item.isOptional)) &&
      Boolean(targetAbility?.is_optional || (!isStepManagedOptional && item.isOptional)) &&
      !isAlreadyConfirmed;

    if (isEffectiveAbilityOptional && !isStarActivation) {
      if (chronicle) chronicle.priorityPlayerId = item.controllerId;
      this._sendOptionalPrompt(player, card, item, targetAbility, activeEffect, isFallbackBand);
      return { reprompted: true, kind: "optional" };
    }

    if (isStepManagedOptional && !isStarActivation) {
      const pendingDecider = StepDependencyHelper.getNextPendingDecider(
        this.room,
        player,
        item,
        activeEffect,
        stepIdx
      );
      if (pendingDecider) {
        this._sendStepOptionalPrompt(player, pendingDecider, card, item, targetAbility, activeEffect, stepIdx);
        return { reprompted: true, kind: "optional" };
      }
    }

    if (activeEffect && AstEffectRunner._handlers[activeEffect.action] && activeEffect.target) {
      const isRepromptEitherZoneChoice = TargetSelectionService.isEitherPrivateZoneAllChoice(
        activeEffect.target,
        {
          sourceCard: card,
          actionType: activeEffect.action,
        }
      );
      const isChainedOrSelf =
        activeEffect.action === AST_ACTIONS.DRAW ||
        activeEffect.target.selection_mode === AST_SELECTION_MODES.CHAINED_TARGET ||
        activeEffect.target.selection_mode === AST_SELECTION_MODES.CONTEXT_REMAINDER ||
        activeEffect.target.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF ||
        (activeEffect.target.selection_mode === AST_SELECTION_MODES.AUTOMATIC_NEXT && !isRepromptEitherZoneChoice) ||
        (activeEffect.target.selection_mode === AST_SELECTION_MODES.AUTOMATIC_LAST && !isRepromptEitherZoneChoice);
      if (!isChainedOrSelf) {
        const isStagedOptionalExchange =
          activeEffect.action === AST_ACTIONS.EXCHANGE &&
          item?._previousSnapshot?.exchangePhase === "staged" &&
          Boolean(targetAbility?.is_optional || item.isOptional || isStepManagedOptional);
        let eligible = TargetSelectionService.resolveEligibleTargets(
          this.room,
          player,
          activeEffect.target,
          {
            room: this.room,
            sourceCard: card,
            ability: targetAbility,
            actionType: activeEffect.action,
            effect: activeEffect,
            isOptional: Boolean(
              isStepManagedOptional ||
              ((targetAbility?.is_optional || item.isOptional) && (stepIdx === 0 || isStagedOptionalExchange))
            ),
            selectedPileId: item._selectedPileId || undefined,
            previousSnapshot: item._previousSnapshot || null,
            stepSnapshots: item._stepSnapshots || null,
            accumulatedSnapshots: item._accumulatedSnapshots || null,
          }
        );

        const isControlAction =
          activeEffect.action === AST_ACTIONS.NEGATE || activeEffect.action === AST_ACTIONS.INTERRUPT;
        if (isControlAction) {
          const { AbilityControlHelper } = require("./handlers/AbilityControlHelper");
          const ctrlResolved = AbilityControlHelper.resolveTargetRecords(this.room, player, activeEffect, {
            sourceCard: card,
            ability: targetAbility,
            previousSnapshot: item._previousSnapshot || null,
            stepSnapshots: item._stepSnapshots || null,
            action: activeEffect.action,
          });
          if (ctrlResolved?.eligible) {
            eligible = ctrlResolved.eligible;
          }
        }

        if (eligible.eligibleCardIds.length === 0 && eligible.canInspectOpponentReserve) {
          this._sendReserveInspectPrompt(player, card, item, targetAbility, eligible);
          return { reprompted: true, kind: "target" };
        }

        const isRepromptManualSearch =
          activeEffect.target?.selection_mode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
          activeEffect.target?.selection_mode === AST_SELECTION_MODES.MANUAL_OPPONENT;
        if (
          isRepromptManualSearch &&
          (item._selectedPileId || eligible.hasSearchableNonEmptyPile) &&
          eligible.targetType === "card" &&
          eligible.eligibleCardIds.length === 0 &&
          eligible.searchedPiles.length > 0
        ) {
          this._sendEmptyPileInspectPrompt(player, card, item, targetAbility, eligible);
          return { reprompted: true, kind: "target" };
        }

        const isAutoTarget =
          !isControlAction &&
          this._shouldAutoTarget(activeEffect, eligible, targetAbility || {}, item, stepIdx, isFallbackBand);
        if (eligible.requiresSelection && !isAutoTarget) {
          this._sendTargetSelectionPrompt(player, card, item, targetAbility || {}, activeEffect, eligible, stepIdx);
          return { reprompted: true, kind: "target" };
        }
      }
    }

    if (chronicle) chronicle.priorityPlayerId = item.controllerId;
    return { reprompted: false };
  }

  /** @private */
  _updateCostPaidFlag(card, newValue) {
    const prevValue = Boolean(card._lastCostPaid);
    if (prevValue !== Boolean(newValue) && this.room?._undoTxStack?.length > 0) {
      const { ChronicleRollbackService } = require("../services/ChronicleRollbackService");
      ChronicleRollbackService.recordCostPaidChange(this.room, card.id, prevValue);
    }
    card._lastCostPaid = Boolean(newValue);
  }

  /** @private */
  _shouldAutoTarget(currentEffect, eligible, targetAbility, item, stepIdx, isFallbackBand) {
    // Never auto-select from opponent's hand when the controller must inspect it face-up (REG Reveal)
    if (eligible?.revealOpponentHand) {
      return false;
    }

    const isBandAction =
      currentEffect.action === AST_ACTIONS.BAND ||
      currentEffect.action === AST_ACTIONS.ADD_TO_BATTLE;
    const { isSingleTarget: isOriginalSingleTarget } = parseTargetCount(currentEffect.target);

    const hasSearchedPiles = Array.isArray(eligible.searchedPiles) && eligible.searchedPiles.length > 0;
    const isAutoBandSingleChoice =
      isBandAction &&
      !isFallbackBand &&
      !eligible.isPileTarget &&
      !hasSearchedPiles &&
      !currentEffect.target?.can_cancel &&
      currentEffect.target?.count?.min_value !== 0 &&
      eligible.minTargets === 1 &&
      eligible.maxTargets === 1 &&
      eligible.eligibleCardIds.length === 1 &&
      isOriginalSingleTarget;

    const isStepMandatory =
      !currentEffect.is_optional &&
      ((!targetAbility.is_optional && !item.isOptional) || stepIdx > 0) &&
      !eligible.canCancel &&
      !currentEffect.target?.can_cancel &&
      currentEffect.target?.count?.min_value !== 0;

    const isExactMandatoryChoice =
      isStepMandatory &&
      !isFallbackBand &&
      !eligible.isPileTarget &&
      !hasSearchedPiles &&
      eligible.minTargets > 0 &&
      eligible.minTargets === eligible.maxTargets &&
      eligible.eligibleCardIds.length === eligible.maxTargets;

    return isAutoBandSingleChoice || isExactMandatoryChoice;
  }

  /** @private */
  _sendOptionalPrompt(player, card, item, targetAbility, promptEffect, isFallbackBand) {
    const hasAbilityCosts =
      Boolean(targetAbility && Array.isArray(targetAbility.costs) && targetAbility.costs.length > 0) &&
      (typeof item?.effectStepIndex !== "number" || item.effectStepIndex <= 0);
    const fullAbilityLabel = hasAbilityCosts
      ? EffectLabelFormatter.formatAbilityChoiceLabel(targetAbility, card)
      : "";
    const promptText = fullAbilityLabel
      ? `${fullAbilityLabel}?`
      : (promptEffect && !isFallbackBand
          ? this._getOptionalPromptText(promptEffect, card, item)
          : `Activate the special ability of ${card.Name || item.title}?`);

    const previewEffect = hasAbilityCosts ? targetAbility.effects?.[0] : promptEffect;
    if (previewEffect?.target && previewEffect.action !== AST_ACTIONS.DRAW && card?.id && !isFallbackBand) {
      const eligiblePreview = TargetSelectionService.resolveEligibleTargets(
        this.room,
        player,
        previewEffect.target,
        { room: this.room, sourceCard: card, ability: targetAbility, actionType: previewEffect.action }
      );
      if (eligiblePreview.eligibleCardIds?.length > 0) {
        const actingClient = this.room.clients?.find((c) => c.sessionId === player.sessionId);
        if (actingClient && typeof actingClient.send === "function") {
          actingClient.send(AST_MESSAGES.ACTION_TELEGRAPH, {
            sourceCardId: card.id,
            targetCardIds: eligiblePreview.eligibleCardIds,
            action: previewEffect.action,
            persistent: true,
          });
        }
      }
    }

    const isSupportedEffect = Boolean(
      promptEffect &&
      !isFallbackBand &&
      AstEffectRunner._handlers[promptEffect.action]
    );
    const singleAbilityChoices =
      isSupportedEffect && targetAbility
        ? [
          {
            abilityId: targetAbility.ability_id,
            label: fullAbilityLabel || EffectLabelFormatter.formatSingleEffectLabel(promptEffect, card),
            action: promptEffect.action,
            disabled: false,
          },
        ]
        : undefined;

    const client = this.room.clients?.find((c) => c.sessionId === player.sessionId);
    if (client && typeof client.send === "function") {
      client.send(AST_MESSAGES.REQUEST_OPTIONAL_ABILITY, {
        abilityId: targetAbility?.ability_id || item.abilityId || "",
        itemId: item.id,
        cardId: card.id || item.cardId,
        cardTitle: card.Name || item.title,
        promptText,
        action: promptEffect?.action || "activate",
        choices: singleAbilityChoices,
        allowDecline: true,
        cardImageFile: card.ImageFile || "",
        templateId: card.templateId || "",
      });
    }
  }

  /**
   * Sends a step-level optional confirmation prompt to the deciding player
   * (controller, opponent, or each player sequentially for `optional_by: "both"`).
   *
   * @private
   */
  _sendStepOptionalPrompt(controllerPlayer, decider, card, item, targetAbility, currentEffect, stepIdx) {
    item._pendingStepOptional = {
      stepIdx,
      deciderId: decider.playerId,
      actor: decider.actor,
      isOpponent: Boolean(decider.isOpponent),
    };

    if (this.room.state?.effectChronicle) {
      this.room.state.effectChronicle.priorityPlayerId = decider.playerId;
    }

    if (decider.isOpponent) {
      const controllerClient = this.room.clients?.find((c) => c.sessionId === controllerPlayer.sessionId);
      if (controllerClient && typeof controllerClient.send === "function") {
        controllerClient.send("gameToast", {
          message: `Waiting for ${decider.player?.name || "Opponent"} to decide...`,
          type: "info",
        });
      }
    }

    const perspective = decider.isOpponent ? "opponent" : "controller";
    const promptText = EffectLabelFormatter.formatOptionalPromptText(currentEffect, card, item, { perspective });
    const label = EffectLabelFormatter.formatSingleEffectLabel(currentEffect, card);
    const singleChoice =
      targetAbility && AstEffectRunner._handlers[currentEffect?.action]
        ? [
          {
            abilityId: targetAbility.ability_id,
            label,
            action: currentEffect.action,
            disabled: false,
          },
        ]
        : undefined;

    const targetClient = this.room.clients?.find((c) => c.sessionId === decider.playerId);
    if (targetClient && typeof targetClient.send === "function") {
      targetClient.send(AST_MESSAGES.REQUEST_OPTIONAL_ABILITY, {
        abilityId: targetAbility?.ability_id || item.abilityId || "",
        itemId: item.id,
        cardId: card.id || item.cardId,
        cardTitle: card.Name || item.title,
        promptText,
        action: currentEffect?.action || "activate",
        choices: singleChoice,
        allowDecline: true,
        cardImageFile: card.ImageFile || "",
        templateId: card.templateId || "",
      });
    }
  }

  /**
   * Processes a player's accept/decline response for a pending step-level optional prompt.
   *
   * @private
   */
  _handlePendingStepOptionalResponse(player, card, item, targetAbility, sortedEffects, hasExplicitStep, endStepIdx, options) {
    const pending = item._pendingStepOptional;
    item._pendingStepOptional = null;

    const stepIdx = pending.stepIdx;
    const currentEffect = sortedEffects[stepIdx];
    const deciderId = options.respondingPlayerId || pending.deciderId;
    const deciderPlayer = this.room.state?.players?.get(deciderId) || player;
    const accepted = Boolean(options.accepted);

    StepDependencyHelper.recordStepDecision(item, stepIdx, deciderId, accepted);

    if (!accepted && currentEffect) {
      const actionLabel = EffectLabelFormatter.formatSingleEffectLabel(currentEffect, card);
      const formattedAction = actionLabel
        ? `${actionLabel.charAt(0).toLowerCase()}${actionLabel.slice(1)}`
        : "use optional effect";
      item._accumulatedLogs.push(`${deciderPlayer.name} declines to ${formattedAction} (${formatCardLink(card)}).`);
    }

    const nextDecider = StepDependencyHelper.getNextPendingDecider(
      this.room,
      player,
      item,
      currentEffect,
      stepIdx
    );
    if (nextDecider) {
      this._flushAccumulatedLogs(item);
      this._sendStepOptionalPrompt(player, nextDecider, card, item, targetAbility, currentEffect, stepIdx);
      return {
        earlyReturn: {
          handled: true,
          awaitingConfirmation: true,
        },
      };
    }

    const acceptedIds = StepDependencyHelper.getAcceptedPlayerIds(item, stepIdx);
    if (acceptedIds.length === 0) {
      StepDependencyHelper.recordStepOutcome(this.room, item, stepIdx, false);
      if (hasExplicitStep || stepIdx + 1 >= endStepIdx) {
        const finalSnapshots = [...item._accumulatedSnapshots];
        const finalLogs = [...item._accumulatedLogs];
        item._accumulatedSnapshots = [];
        item._accumulatedLogs = [];
        return {
          earlyReturn: {
            handled: true,
            stepDeclined: true,
            snapshots: finalSnapshots,
            logEntries: finalLogs,
          },
        };
      }
      item._currentStepIndex = stepIdx + 1;
      return { nextStartStepIdx: stepIdx + 1 };
    }

    return {
      resumeStepIdx: stepIdx,
      optionalAcceptedPlayerIds: pending.actor === AST_OPTIONAL_ACTORS.BOTH ? acceptedIds : undefined,
    };
  }

  /** @private */
  _formatSearchedPileOwnerLabel(actingPlayer, selectedPileId) {
    if (!selectedPileId || typeof selectedPileId !== "string") return "";
    const [ownerId, zoneName] = selectedPileId.split(":");
    const pileLabel = TargetSelectionService._getPileDisplayLabel(zoneName);
    if (ownerId === actingPlayer?.sessionId) {
      return `your ${pileLabel}`;
    }
    const owner = this.room?.state?.players?.get(ownerId);
    return `${owner?.name || "Opponent"}'s ${pileLabel}`;
  }

  /** @private */
  _collectAuthoritativePileCards(searchedPiles) {
    if (!Array.isArray(searchedPiles) || searchedPiles.length === 0 || !this.room?.state?.players) {
      return undefined;
    }
    const cards = [];
    const seen = new Set();
    for (const pileSpec of searchedPiles) {
      if (!pileSpec || typeof pileSpec !== "string") continue;
      const [ownerId, zoneName] = pileSpec.split(":");
      const owner = this.room.state.players.get(ownerId);
      const pile = owner && zoneName ? owner[zoneName] : null;
      if (!pile) continue;
      for (const c of pile) {
        if (!c || !c.id || seen.has(c.id)) continue;
        seen.add(c.id);
        cards.push({
          id: c.id,
          templateId: c.templateId || "",
          Name: c.Name || "",
          ImageFile: c.ImageFile || "",
          Set: c.Set || "",
          Type: c.Type || "",
          Alignment: c.Alignment || "",
          Brigade: c.Brigade || "",
          Strength: c.Strength || "",
          Toughness: c.Toughness || "",
          Class: c.Class || "",
          Identifier: c.Identifier || "",
          Gender: c.Gender || "",
          Reference: c.Reference || "",
          SpecialAbility: c.SpecialAbility || "",
          Testament: c.Testament || "",
          IsCharacter: Boolean(c.IsCharacter),
          IsEnhancement: Boolean(c.IsEnhancement),
          IsGospel: Boolean(c.IsGospel),
          IsStarCard: Boolean(c.IsStarCard),
          zone: c.zone || zoneName,
          pileId: pileSpec,
          pileOwnerId: ownerId,
          controllerId: c.controllerId || ownerId,
          originalOwnerId: c.originalOwnerId || ownerId,
          isFaceUp: Boolean(c.isFaceUp),
          isFaceDown: Boolean(c.isFaceDown),
        });
      }
    }
    return cards;
  }

  /**
   * Returns the human opponent's client when the bot executes a public `reveal`
   * in a Single-Player match so the human can inspect the revealed cards and
   * explicitly dismiss the dialog before the bot continues.
   *
   * @private
   * @param {string} actingPlayerId Session ID of the player executing the reveal.
   * @returns {object|null} Human opponent client or null.
   */
  _findHumanRevealViewerClient(actingPlayerId) {
    if (!this.room || !(this.room.isBotMatch || this.room.state?.isBotMatch)) {
      return null;
    }
    const clients = Array.isArray(this.room.clients) ? this.room.clients : [];
    if (this.room.humanSessionId && this.room.humanSessionId !== actingPlayerId) {
      return clients.find((c) => c?.sessionId === this.room.humanSessionId) || null;
    }
    if (this.room.botSessionId && this.room.botSessionId === actingPlayerId) {
      return clients.find((c) => c?.sessionId && c.sessionId !== actingPlayerId) || null;
    }
    return null;
  }

  /** @private */
  _sendReserveInspectPrompt(player, card, item, targetAbility, eligible) {
    const client = this.room.clients?.find((c) => c.sessionId === player.sessionId);
    if (client && typeof client.send === "function") {
      client.send(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
        abilityId: targetAbility?.ability_id || "",
        itemId: item.id,
        sourceCardId: card?.id || item?.cardId,
        promptText: `${card.Name || item.title}: View Opponent's Reserve (Round 1 - Read Only)`,
        targetType: "card",
        targetZone: ZONES.RESERVE,
        isPileTarget: true,
        searchedPiles: eligible.searchedPiles,
        pileCards: this._collectAuthoritativePileCards(eligible.searchedPiles),
        eligibleCardIds: [],
        eligiblePiles: [],
        minTargets: 0,
        maxTargets: 0,
        canCancel: true,
      });
    }
  }

  /** @private */
  _sendEmptyPileInspectPrompt(player, card, item, targetAbility, eligible) {
    const firstSearchedPile = Array.isArray(eligible.searchedPiles) && eligible.searchedPiles.length > 0
      ? eligible.searchedPiles[0]
      : undefined;
    const fallbackZone = firstSearchedPile ? firstSearchedPile.split(":")[1] : undefined;
    const displayZone = eligible.targetZone || fallbackZone || ZONES.RESERVE;
    const pileDisplayLabel =
      this._formatSearchedPileOwnerLabel(player, item?._selectedPileId || firstSearchedPile) ||
      TargetSelectionService._getPileDisplayLabel(displayZone);
    const client = this.room.clients?.find((c) => c.sessionId === player.sessionId);
    if (client && typeof client.send === "function") {
      client.send(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
        abilityId: targetAbility?.ability_id || item.abilityId || "",
        itemId: item.id,
        sourceCardId: card?.id || item?.cardId,
        promptText: `${card.Name || item.title}: No matching cards in ${pileDisplayLabel} (View Only)`,
        targetType: "card",
        targetZone: displayZone,
        isPileTarget: true,
        searchedPiles: eligible.searchedPiles,
        pileCards: this._collectAuthoritativePileCards(eligible.searchedPiles),
        eligibleCardIds: [],
        eligiblePiles: [],
        minTargets: 0,
        maxTargets: 0,
        canCancel: true,
      });
    }
  }

  /** @private */
  _sendTargetSelectionPrompt(player, card, item, targetAbility, currentEffect, eligible, stepIdx) {
    const targetSessionId = eligible.selectingPlayerId || player.sessionId;
    const isOpponentSelecting = targetSessionId !== player.sessionId;
    const isStagedOptionalExchange =
      currentEffect?.action === AST_ACTIONS.EXCHANGE &&
      item?._previousSnapshot?.exchangePhase === "staged" &&
      Boolean(targetAbility?.is_optional || item?.isOptional);

    if (this.room.state?.effectChronicle) {
      this.room.state.effectChronicle.priorityPlayerId = targetSessionId;
    }

    let promptToSend = eligible.promptText;
    if (isOpponentSelecting) {
      const opponentPlayer = this.room.state?.players?.get(targetSessionId);
      const zoneLabel = (eligible.targetZone || "hand").replace(/_/g, " ");
      if (!currentEffect.target?.prompt_text) {
        promptToSend = `${card.Name || item.title}: Select ${eligible.maxTargets} card(s) from your ${zoneLabel} to ${currentEffect.action}`;
      }
      const actingClient = this.room.clients?.find((c) => c.sessionId === player.sessionId);
      if (actingClient && typeof actingClient.send === "function") {
        actingClient.send("gameToast", {
          message: `Waiting for ${opponentPlayer?.name || "Opponent"} to select a card...`,
          type: "info",
        });
      }
    } else if (item?._selectedPileId && !currentEffect.target?.prompt_text && eligible.targetType === "card") {
      const pileDisplayLabel = this._formatSearchedPileOwnerLabel(player, item._selectedPileId);
      const countText = (eligible.maxTargets ?? 1) > 1 ? `${eligible.maxTargets} card(s)` : "card";
      if (pileDisplayLabel) {
        promptToSend = `${card.Name || item.title}: Select ${countText} from ${pileDisplayLabel}`;
      }
    }

    const targetClient = this.room.clients?.find((c) => c.sessionId === targetSessionId);
    if (targetClient && typeof targetClient.send === "function") {
      const isStepOptional = Boolean(currentEffect?.is_optional === true);
      const allowOptionalCancel = stepIdx === 0 || isStagedOptionalExchange || isStepOptional;
      const canCancelSelection = isOpponentSelecting
        ? Boolean(currentEffect.target?.can_cancel || isStepOptional || (targetAbility.is_optional && allowOptionalCancel))
        : Boolean(
          eligible.canCancel ||
          isStepOptional ||
          ((targetAbility.is_optional || item.isOptional) && allowOptionalCancel)
        );
      const hasSearchedPiles = Array.isArray(eligible.searchedPiles) && eligible.searchedPiles.length > 0;
      const hasContextCards = Array.isArray(eligible.contextCardIds) && eligible.contextCardIds.length > 0;
      const shouldRevealOppHand = Boolean(eligible.revealOpponentHand && !isOpponentSelecting);
      let oppHandCards = undefined;
      if (shouldRevealOppHand && this.room.state?.players) {
        const oppPlayer = Array.from(this.room.state.players.values()).find(
          (p) => p.sessionId !== player.sessionId
        );
        const oppHandIds = Array.from(oppPlayer?.[ZONES.HAND] || []).map((c) => c?.id).filter(Boolean);
        oppHandCards = CardVisibilityService.serializeCardsByIds(this.room, oppHandIds);
      }
      const pileCards = shouldRevealOppHand
        ? oppHandCards
        : (hasContextCards && eligible.targetType === "card"
            ? CardVisibilityService.serializeCardsByIds(this.room, eligible.contextCardIds)
            : ((eligible.isPileTarget || hasSearchedPiles) && eligible.targetType === "card"
                ? this._collectAuthoritativePileCards(eligible.searchedPiles)
                : undefined));
      targetClient.send(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
        abilityId: targetAbility.ability_id || item.abilityId || "",
        itemId: item.id,
        sourceCardId: card?.id || item?.cardId,
        action: currentEffect?.action || "",
        promptText: promptToSend,
        targetType: eligible.targetType,
        targetZone: shouldRevealOppHand ? ZONES.HAND : eligible.targetZone,
        isPileTarget: Boolean(eligible.isPileTarget || shouldRevealOppHand),
        revealOpponentHand: shouldRevealOppHand || undefined,
        searchedPiles: eligible.searchedPiles,
        pileCards,
        eligibleCardIds: eligible.eligibleCardIds,
        eligiblePiles: eligible.eligiblePiles,
        minTargets: eligible.minTargets,
        maxTargets: eligible.maxTargets,
        canCancel: canCancelSelection,
      });
    }
  }

  /**
   * Returns true if the immediately following step in the ability (inline or sibling Chronicle item)
   * will already present the revealed/looked `context_scope` cards in an interactive selection prompt.
   *
   * @private
   */
  _hasNextInteractiveContextStep(sortedEffects, stepIdx, hasExplicitStep, item, player, card, targetAbility, snapshot) {
    const nextIdx = stepIdx + 1;
    if (nextIdx >= sortedEffects.length) return false;

    if (hasExplicitStep) {
      const hasNextSibling = Boolean(
        item?._abilityGroupId &&
        this.room.state?.effectChronicle?.items?.some?.(
          (sib) =>
            sib &&
            sib.id !== item.id &&
            sib._abilityGroupId === item._abilityGroupId &&
            sib.effectStepIndex === nextIdx
        )
      );
      if (!hasNextSibling) return false;
    }

    const nextEffect = sortedEffects[nextIdx];
    if (!nextEffect?.target || !AstEffectRunner.isActionSupported(nextEffect.action)) return false;
    if (!this._areStepConditionsMet(nextEffect, player, card, { item, previousSnapshot: snapshot })) {
      return false;
    }

    const mode = nextEffect.target.selection_mode;
    if (
      mode !== AST_SELECTION_MODES.MANUAL_CONTROLLER &&
      mode !== AST_SELECTION_MODES.MANUAL_OPPONENT
    ) {
      return false;
    }
    if (!ContextScopeHelper.usesContextScope(nextEffect.target, snapshot)) return false;

    const nextEligible = TargetSelectionService.resolveEligibleTargets(
      this.room,
      player,
      nextEffect.target,
      {
        room: this.room,
        sourceCard: card,
        ability: targetAbility,
        actionType: nextEffect.action,
        effect: nextEffect,
        isOptional: Boolean(targetAbility?.is_optional || item?.isOptional),
        previousSnapshot: snapshot,
        stepSnapshots: item?._stepSnapshots,
        accumulatedSnapshots: item?._accumulatedSnapshots,
      }
    );
    if (nextEligible?.selectingPlayerId && nextEligible.selectingPlayerId !== player?.sessionId) {
      return false;
    }
    return Boolean(nextEligible?.requiresSelection && (nextEligible.eligibleCardIds?.length || 0) > 0);
  }

  /**
   * Flushes any accumulated multi-step log entries immediately to the game log.
   *
   * @private
   * @param {object} item Chronicle item.
   */
  _flushAccumulatedLogs(item) {
    if (
      item &&
      Array.isArray(item._accumulatedLogs) &&
      item._accumulatedLogs.length > 0 &&
      typeof this.room?.broadcastGameLog === "function"
    ) {
      item._accumulatedLogs.forEach((msg) => this.room.broadcastGameLog(msg));
      item._accumulatedLogs = [];
    }
  }

  /**
   * Returns true if an ability acts as a cost or opponent-choice cost (e.g. Judith's manual_opponent banish).
   *
   * @private
   */
  _isCostOrOpponentChoiceAbility(ability) {
    if (!ability) return false;
    if (Array.isArray(ability.costs) && ability.costs.length > 0) return true;
    return Array.isArray(ability.effects)
      ? ability.effects.some((e) => e?.target?.selection_mode === AST_SELECTION_MODES.MANUAL_OPPONENT)
      : false;
  }

  /**
   * Emits a "No valid targets." toast to the acting player and returns a completed result.
   *
   * @private
   * @param {object} player Acting player.
   * @param {object} card Card instance.
   * @param {object} item Chronicle item.
   * @param {object|null} [targetAbility=null] Resolved AST ability.
   * @returns {{ handled: boolean, noValidTargets: boolean, snapshots: object[], logEntries: string[] }}
   */
  _handleNoValidTargets(player, card, item, targetAbility = null) {
    if (card && this._isCostOrOpponentChoiceAbility(targetAbility)) {
      this._updateCostPaidFlag(card, false);
    }
    const cardTitle = card?.Name || item?.title || "Card";
    const logTarget = card ? formatCardLink(card) : cardTitle;
    let effectLabel = String(item?.effectLabel || "").trim();
    if (
      !effectLabel &&
      typeof item?.effectStepIndex === "number" &&
      item.effectStepIndex >= 0 &&
      targetAbility
    ) {
      const sortedEffects = AbilityLookup.getOrderedAbilitySteps(targetAbility);
      const stepEffect = sortedEffects[item.effectStepIndex];
      if (stepEffect) {
        effectLabel = String(EffectLabelFormatter.formatSingleEffectLabel(stepEffect, card) || "").trim();
      }
    }
    const toastMessage = effectLabel
      ? `${cardTitle} (${effectLabel}): No valid targets.`
      : `${cardTitle}: No valid targets.`;
    const logMessage = effectLabel
      ? `${player.name}'s ${logTarget} (${effectLabel}) has no valid targets.`
      : `${player.name}'s ${logTarget} has no valid targets.`;
    const client = this.room?.clients?.find((c) => c.sessionId === player.sessionId);
    if (client && typeof client.send === "function") {
      client.send("gameToast", {
        message: toastMessage,
        type: "warning",
      });
    }
    return {
      handled: true,
      noValidTargets: true,
      snapshots: [],
      logEntries: [logMessage],
    };
  }

  /** @private */
  _getSideLimitModifiers(card) {
    if (!card?.templateId) return [];
    return AbilityLookup.getSideLimitModifiers(card.templateId, {
      inGameType: card.inGameType,
      inGameAlignment: card.inGameAlignment,
      card,
    });
  }

  /** @private */
  _handleActivationLimitReached(player, card, item, limitCheck) {
    const cardTitle = card?.Name || item?.title || "Card";
    const logTarget = card ? formatCardLink(card) : cardTitle;
    const reason = limitCheck?.reason || "Activation limit reached.";
    const client = this.room?.clients?.find((c) => c.sessionId === player.sessionId);
    if (client && typeof client.send === "function") {
      client.send("gameToast", {
        message: `${cardTitle}: ${reason}`,
        type: "warning",
      });
    }
    return {
      handled: true,
      limitReached: true,
      reason: "ACTIVATION_LIMIT_REACHED",
      snapshots: [],
      logEntries: [`${player.name}'s ${logTarget} cannot activate (${reason})`],
    };
  }

  /** @private */
  _handleSuppressedByOngoingNegate(player, card, item, suppression = null) {
    const cardTitle = card?.Name || item?.title || "Card";
    const logTarget = card ? formatCardLink(card) : cardTitle;
    const sourceCard = suppression?.sourceCardId ? this.room?.cardLookup?.get?.(suppression.sourceCardId) : null;
    const toastMessage = sourceCard?.Name
      ? `${cardTitle}: Ability is negated by ${sourceCard.Name}.`
      : `${cardTitle}: Ability is negated.`;
    const client = this.room?.clients?.find((c) => c.sessionId === player.sessionId);
    if (client && typeof client.send === "function") {
      client.send(SERVER_MESSAGES.GAME_TOAST, {
        message: toastMessage,
        type: "warning",
      });
    }
    return {
      handled: true,
      negatedByOngoing: true,
      reason: "SUPPRESSED_BY_ONGOING_NEGATE",
      snapshots: [],
      logEntries: [`${player.name}'s ${logTarget} ability is negated by an active ongoing negate.`],
    };
  }

  /**
   * Evaluates and formats choice_group options including label disambiguation,
   * viability suffixes, and mandatory vs. optional decline policy.
   *
   * @private
   * @param {Array<object>} choiceAbilities Abilities sharing a choice_group.
   * @param {object} player Acting player.
   * @param {object} card Source card instance.
   * @param {Map<string, object>|null} [suppressionsById=null] Active ongoing negate suppressions per abilityId.
   * @returns {{ evaluatedChoices: Array<object>, allowDecline: boolean }}
   */
  _evaluateChoiceOptions(choiceAbilities, player, card, suppressionsById = null) {
    const rawEntries = choiceAbilities.map((a) => {
      const rawBaseLabel = this._formatAbilityChoiceLabel(a, card);
      const suppressed = Boolean(suppressionsById?.has(a.ability_id));
      const viability = suppressed
        ? { viable: false, negatedByOngoing: true }
        : this._evaluateAbilityViability(a, player, card);
      return {
        ability: a,
        viability,
        rawBaseLabel,
        baseLabel: rawBaseLabel,
      };
    });

    const labelCounts = new Map();
    for (const entry of rawEntries) {
      labelCounts.set(entry.baseLabel, (labelCounts.get(entry.baseLabel) || 0) + 1);
    }

    const disambiguatedByLabel = new Map();
    for (const entry of rawEntries) {
      if ((labelCounts.get(entry.baseLabel) || 0) <= 1) continue;
      if (!disambiguatedByLabel.has(entry.baseLabel)) {
        disambiguatedByLabel.set(entry.baseLabel, []);
      }
      disambiguatedByLabel.get(entry.baseLabel).push(entry);
    }

    for (const [baseLabel, group] of disambiguatedByLabel.entries()) {
      const tokenLists = group.map((g) =>
        String(g.ability.ability_id || "")
          .split("_")
          .filter(Boolean)
      );
      let commonPrefixLen = 0;
      const minLen = Math.min(...tokenLists.map((t) => t.length));
      while (
        commonPrefixLen < minLen &&
        tokenLists.every((t) => t[commonPrefixLen] === tokenLists[0][commonPrefixLen])
      ) {
        commonPrefixLen++;
      }
      group.forEach((g, idx) => {
        const tailTokens = tokenLists[idx].slice(commonPrefixLen);
        const detail = (tailTokens.length > 0 ? tailTokens : tokenLists[idx]).join(" ").trim();
        g.baseLabel = detail ? `${baseLabel} (${detail})` : baseLabel;
      });
    }

    const evaluatedChoices = rawEntries.map(({ ability, viability, rawBaseLabel, baseLabel }) => {
      const isDisabled = !viability.viable;
      let suffix = "";
      if (isDisabled) {
        if (viability.negatedByOngoing) suffix = " (Negated)";
        else if (viability.limitReached) suffix = " (Limit reached)";
        else if (viability.conditionUnmet) suffix = " (Condition not met)";
        else if (viability.blockedByRound1Reserve) suffix = " (Round 1)";
        else suffix = " (No valid targets)";
      } else if (viability.blockedByRound1Reserve && viability.canInspectOpponentReserve) {
        suffix = " (Round 1 - View Only)";
      }
      return {
        abilityId: ability.ability_id,
        label: `${baseLabel}${suffix}`,
        rawLabel: `${rawBaseLabel}${suffix}`,
        action: ability.effects?.[0]?.action || "activate",
        disabled: isDisabled,
        limitReached: Boolean(viability.limitReached),
        viability,
      };
    });

    const allowDecline = choiceAbilities.some((a) => Boolean(a.is_optional));
    return { evaluatedChoices, allowDecline };
  }

  /**
   * Formats a destination token into a concise UI button label.
   *
   * @private
   * @param {string} dest AST destination token.
   * @returns {string} Display label.
   */
  _formatDestinationLabel(dest) {
    switch (String(dest || "").toLowerCase()) {
      case "hand":
        return "Hand";
      case "in_play":
      case "territory":
        return "Territory";
      case "battle":
        return "Battle";
      case "discard_pile":
      case "discard":
        return "Discard";
      case "reserve_pile":
      case "reserve":
        return "Reserve";
      case "deck":
        return "Deck";
      case "banish_pile":
      case "banish":
        return "Banish";
      case "set_aside":
        return "Set Aside";
      default:
        return String(dest || "")
          .replace(/_/g, " ")
          .replace(/\b\w/g, (c) => c.toUpperCase());
    }
  }

  /**
   * Groups choice options by source/action when all options vary only by destination
   * (e.g. Hand vs. Territory/Play) so the client can render destination toggles instead
   * of duplicating action buttons.
   *
   * @private
   * @param {Array<object>} evaluatedChoices Evaluated choice entries.
   * @param {Array<object>} choiceAbilities Raw AST choice abilities.
   * @returns {Array<object>} Client-ready choice options.
   */
  _buildClientChoiceOptions(evaluatedChoices, choiceAbilities) {
    const flatChoices = evaluatedChoices.map(({ abilityId, label, action, disabled }) => ({
      abilityId,
      label,
      action,
      disabled,
    }));

    if (!Array.isArray(choiceAbilities) || choiceAbilities.length < 2) {
      return flatChoices;
    }

    const abilityById = new Map(choiceAbilities.map((a) => [a.ability_id, a]));
    const groups = new Map();

    for (const choice of evaluatedChoices) {
      const ability = abilityById.get(choice.abilityId);
      const effects = ability?.effects;
      if (!Array.isArray(effects) || effects.length === 0) return flatChoices;

      const stepIdx = typeof ability._expandedPileStepIndex === "number" ? ability._expandedPileStepIndex : 0;
      const primaryEffect = effects[stepIdx];
      const dest = primaryEffect?.destination ? String(primaryEffect.destination).toLowerCase() : "";
      if (!dest) return flatChoices;

      const sigEffects = effects.map((eff, i) => {
        if (i !== stepIdx) return eff;
        const { destination: _dest, destination_position: _destPos, ...rest } = eff;
        return rest;
      });
      const groupKey = JSON.stringify({
        costs: ability.costs || [],
        conditions: ability.conditions || [],
        effects: sigEffects,
      });

      if (!groups.has(groupKey)) groups.set(groupKey, new Map());
      const destMap = groups.get(groupKey);
      if (destMap.has(dest)) {
        // Two choices in the same group share the same destination -> cannot collapse cleanly
        return flatChoices;
      }
      destMap.set(dest, choice);
    }

    const groupList = Array.from(groups.values());
    if (groupList.length === 0) return flatChoices;

    const firstDests = Array.from(groupList[0].keys());
    if (firstDests.length < 2) return flatChoices;

    const sameDestSet = groupList.every(
      (m) => m.size === firstDests.length && firstDests.every((d) => m.has(d))
    );
    if (!sameDestSet) return flatChoices;

    // Order destinations with "hand" always first (preselected by default)
    const orderedDests = [...firstDests].sort((a, b) => {
      if (a === "hand") return -1;
      if (b === "hand") return 1;
      return 0;
    });

    const defaultDest = orderedDests[0];
    return groupList.map((destMap) => {
      const defaultEntry = destMap.get(defaultDest);
      const destinationOptions = orderedDests.map((dest) => {
        const entry = destMap.get(dest);
        return {
          destination: dest,
          label: this._formatDestinationLabel(dest),
          abilityId: entry.abilityId,
          disabled: entry.disabled,
          choiceLabel: entry.rawLabel || entry.label,
        };
      });
      return {
        abilityId: defaultEntry.abilityId,
        label: defaultEntry.rawLabel || defaultEntry.label,
        action: defaultEntry.action,
        disabled: defaultEntry.disabled,
        destinationOptions,
      };
    });
  }

  /**
   * Evaluates whether an AST ability or specific effect step has viable targets or inspectable opponent zone.
   *
   * @private
   * @param {object} ability AST ability definition.
   * @param {object} player Acting player.
   * @param {object} card Source card instance.
   * @param {object} [options={}] Optional evaluation scope (`stepEffect`).
   * @returns {{
   *   viable: boolean,
   *   hasSupportedTargets: boolean,
   *   hasUnsupportedEffect: boolean,
   *   conditionUnmet: boolean,
   *   blockedByRound1Reserve: boolean,
   *   canInspectOpponentReserve: boolean,
   *   searchedPiles: string[]
   * }}
   */
  _evaluateAbilityViability(ability, player, card, options = {}) {
    if (!ability) {
      return {
        viable: false,
        hasSupportedTargets: false,
        hasUnsupportedEffect: false,
        conditionUnmet: false,
        blockedByRound1Reserve: false,
        canInspectOpponentReserve: false,
        searchedPiles: [],
      };
    }

    if (!options.stepEffect) {
      const limitCheck = AbilityActivationTracker.canActivate(this.room, {
        playerId: player?.sessionId,
        card,
        ability,
        sideModifiers: this._getSideLimitModifiers(card),
      });
      if (!limitCheck.allowed) {
        return {
          viable: false,
          limitReached: true,
          hasSupportedTargets: false,
          hasUnsupportedEffect: false,
          conditionUnmet: false,
          blockedByRound1Reserve: false,
          canInspectOpponentReserve: false,
          searchedPiles: [],
        };
      }

      const condEval = ConditionEvaluator.evaluate(ability.conditions, {
        room: this.room,
        player,
        card,
      });
      if (!condEval.valid) {
        return {
          viable: false,
          hasSupportedTargets: false,
          hasUnsupportedEffect: false,
          conditionUnmet: true,
          blockedByRound1Reserve: false,
          canInspectOpponentReserve: false,
          searchedPiles: [],
        };
      }
    }

    const effects = options.stepEffect
      ? [options.stepEffect]
      : (Array.isArray(ability.effects) ? ability.effects : []);
    if (effects.length === 0) {
      return {
        viable: false,
        hasSupportedTargets: false,
        hasUnsupportedEffect: false,
        conditionUnmet: false,
        blockedByRound1Reserve: false,
        canInspectOpponentReserve: false,
        searchedPiles: [],
      };
    }

    let hasSupportedTargets = false;
    let hasUnsupportedEffect = false;
    let blockedByRound1Reserve = false;
    let canInspectOpponentReserve = false;
    let searchedPiles = [];
    let costAllViable = true;

    if (!options.stepEffect && Array.isArray(ability.costs) && ability.costs.length > 0) {
      for (const costStep of ability.costs) {
        const res = this._evaluateSingleStepViability(costStep, ability, player, card);
        if (res.blockedByRound1Reserve) blockedByRound1Reserve = true;
        if (res.canInspectOpponentReserve) {
          canInspectOpponentReserve = true;
          if (res.searchedPiles.length > 0) searchedPiles = res.searchedPiles;
        }
        if (res.hasUnsupportedEffect) hasUnsupportedEffect = true;
        if (!res.isViable) costAllViable = false;
      }
    }

    const stepEvalContext = {
      item: options.item || null,
      isStepCheck: Boolean(options.stepEffect),
    };
    const perEffectViable = [];
    for (const effect of effects) {
      const res = this._evaluateSingleStepViability(effect, ability, player, card, stepEvalContext);
      if (res.blockedByRound1Reserve) blockedByRound1Reserve = true;
      if (res.canInspectOpponentReserve) {
        canInspectOpponentReserve = true;
        if (res.searchedPiles.length > 0) searchedPiles = res.searchedPiles;
      }
      if (res.hasSupportedTargets) hasSupportedTargets = true;
      if (res.hasUnsupportedEffect) hasUnsupportedEffect = true;
      perEffectViable.push(res.isViable);
    }

    let viable = hasSupportedTargets || hasUnsupportedEffect || canInspectOpponentReserve;
    if (!options.stepEffect) {
      if (
        typeof ability._expandedPileStepIndex === "number" &&
        ability._expandedPileStepIndex >= 0 &&
        ability._expandedPileStepIndex < perEffectViable.length &&
        !perEffectViable[ability._expandedPileStepIndex]
      ) {
        viable = false;
        hasSupportedTargets = false;
      }

      // Per REG 1587, a two-step exchange requires valid targets on both ends
      const sortedEffects = [...effects].sort((a, b) => (a.step || 1) - (b.step || 1));
      const isTwoStepExchange =
        sortedEffects.length === 2 &&
        sortedEffects[0]?.action === AST_ACTIONS.EXCHANGE &&
        sortedEffects[1]?.action === AST_ACTIONS.EXCHANGE;
      if (isTwoStepExchange && perEffectViable.some((v) => !v)) {
        viable = false;
        hasSupportedTargets = false;
      }

      if (Array.isArray(ability.costs) && ability.costs.length > 0 && !costAllViable) {
        viable = false;
        hasSupportedTargets = false;
      }
    }

    return {
      viable,
      hasSupportedTargets,
      hasUnsupportedEffect,
      conditionUnmet: false,
      blockedByRound1Reserve,
      canInspectOpponentReserve,
      searchedPiles,
    };
  }

  /**
   * Evaluates step-level `conditions` (e.g. "If opponent has 3 or more cards in hand")
   * before viability checks or step execution.
   *
   * @private
   */
  _areStepConditionsMet(step, player, card, options = {}) {
    if (!Array.isArray(step?.conditions) || step.conditions.length === 0) return true;
    const evalItem = options.item || null;
    const groupId = evalItem?._abilityGroupId || "";
    const previousSnapshot =
      options.previousSnapshot ||
      evalItem?._previousSnapshot ||
      (groupId ? this.room._abilityGroupLastSnapshot?.get(groupId) : null) ||
      null;
    const condEval = ConditionEvaluator.evaluate(step.conditions, {
      room: this.room,
      player,
      card,
      sourceCard: card,
      actorCard: options.actorCard,
      previousSnapshot,
      targetSelectionService: TargetSelectionService,
    });
    return Boolean(condEval?.valid);
  }

  /**
   * Records opponent hand owner IDs whose hands were publicly revealed during the current
   * ability or multi-step Chronicle group, avoiding duplicate verification reveals.
   *
   * @private
   */
  _trackRevealedOpponentHands(actingPlayer, item, revealedCardIds = []) {
    if (!Array.isArray(revealedCardIds) || revealedCardIds.length === 0) return;
    if (!Array.isArray(item._revealedOpponentHandOwnerIds)) {
      item._revealedOpponentHandOwnerIds = [];
    }
    for (const cid of revealedCardIds) {
      const c = this.room?.cardLookup?.get?.(cid);
      if (!c || c.zone !== ZONES.HAND) continue;
      const ownerId = c.controllerId || c.ownerId || "";
      if (!ownerId || ownerId === actingPlayer?.sessionId) continue;
      this._recordRevealedOpponentHandOwner(item, ownerId);
    }
  }

  /** @private */
  _recordRevealedOpponentHandOwner(item, ownerId) {
    if (!ownerId || !item) return;
    if (!Array.isArray(item._revealedOpponentHandOwnerIds)) {
      item._revealedOpponentHandOwnerIds = [];
    }
    if (!item._revealedOpponentHandOwnerIds.includes(ownerId)) {
      item._revealedOpponentHandOwnerIds.push(ownerId);
    }
    if (item._abilityGroupId) {
      if (!(this.room._abilityGroupRevealedOpponentHand instanceof Map)) {
        this.room._abilityGroupRevealedOpponentHand = new Map();
      }
      const list = this.room._abilityGroupRevealedOpponentHand.get(item._abilityGroupId) || [];
      if (!list.includes(ownerId)) {
        list.push(ownerId);
        this.room._abilityGroupRevealedOpponentHand.set(item._abilityGroupId, list);
      }
    }
  }

  /** @private */
  _wasOpponentHandAlreadyRevealed(item, ownerId) {
    if (!ownerId || !item) return false;
    if (
      Array.isArray(item._revealedOpponentHandOwnerIds) &&
      item._revealedOpponentHandOwnerIds.includes(ownerId)
    ) {
      return true;
    }
    if (
      item._abilityGroupId &&
      this.room?._abilityGroupRevealedOpponentHand instanceof Map
    ) {
      const list = this.room._abilityGroupRevealedOpponentHand.get(item._abilityGroupId);
      if (Array.isArray(list) && list.includes(ownerId)) return true;
    }
    return false;
  }

  /**
   * Opens a public reveal session for opponent's hand to verify 0 matching targets
   * per REG hand-reveal rules, pausing with a read-only inspect modal when a viewer client exists.
   *
   * @private
   */
  _revealOpponentHandForVerification(player, card, item, targetAbility, currentEffect, eligible, stepIdx) {
    const oppPlayer =
      (eligible.opponentHandOwnerId && this.room.state?.players?.get?.(eligible.opponentHandOwnerId)) ||
      Array.from(this.room.state?.players?.values?.() || []).find((p) => p.sessionId !== player.sessionId);
    if (!oppPlayer) return { paused: false };

    const oppHandCards = Array.from(
      TargetSelectionService.getLogicalZoneCards(this.room, oppPlayer, ZONES.HAND) || []
    );
    if (oppHandCards.length === 0) return { paused: false };

    const session = CardVisibilityService.openSession(this.room, {
      mode: "reveal",
      viewerId: player.sessionId,
      cards: oppHandCards,
      sourceZone: ZONES.HAND,
      sourceOwnerId: oppPlayer.sessionId,
      sourceCardId: card?.id || item?.cardId || "",
    });
    const revealedIds = oppHandCards.map((c) => c.id);
    const verificationSnapshot = {
      action: AST_ACTIONS.REVEAL,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: card?.id || item?.cardId || "",
      revealedCardIds: revealedIds,
      isVerificationReveal: true,
      visibilitySessionId: session?.sessionId || "",
      visibilityChange: session
        ? {
            sessionId: session.sessionId,
            mode: "reveal",
            viewerId: player.sessionId,
            previousCards: session.previousCards,
            prevActionTakerId: session.prevActionTakerId,
          }
        : null,
    };
    if (session?.sessionId) {
      item._openedVisibilitySessionIds.push(session.sessionId);
    }
    item._accumulatedSnapshots.push(verificationSnapshot);
    ChronicleRollbackService.recordPartialSnapshot(this.room, verificationSnapshot);

    const revealedNames = oppHandCards.map((c) => formatCardLink(c)).join(", ");
    item._accumulatedLogs.push(
      `${oppPlayer.name} reveals their hand (${revealedNames}) to verify no matching targets.`
    );
    item._verifiedEmptyOpponentHand = true;
    this._recordRevealedOpponentHandOwner(item, oppPlayer.sessionId);

    const viewerClient = this.room.clients?.find((c) => c.sessionId === player.sessionId);
    if (viewerClient && typeof viewerClient.send === "function") {
      const cardTitle = card?.Name || item?.title || "Card";
      const payload = {
        abilityId: targetAbility?.ability_id || item.abilityId || "",
        itemId: item.id,
        sourceCardId: card?.id || item?.cardId || "",
        action: currentEffect?.action || AST_ACTIONS.REVEAL,
        promptText: `${cardTitle}: ${oppPlayer.name}'s Hand — No matching targets (Revealed)`,
        targetType: "card",
        targetZone: ZONES.HAND,
        isPileTarget: true,
        revealOpponentHand: true,
        searchedPiles: [],
        pileCards: CardVisibilityService.serializeCardsByIds(this.room, revealedIds),
        eligibleCardIds: [],
        eligiblePiles: [],
        minTargets: 0,
        maxTargets: 0,
        canCancel: true,
      };
      this._flushAccumulatedLogs(item);
      item._awaitingVisibilityDismiss = true;
      item._visibilityInspectPayload = payload;
      item._currentStepIndex = stepIdx;
      if (this.room.state?.effectChronicle) {
        this.room.state.effectChronicle.priorityPlayerId = player.sessionId;
      }
      viewerClient.send(AST_MESSAGES.REQUEST_TARGET_SELECTION, payload);
      return { paused: true };
    }

    return { paused: false };
  }

  /** @private */
  _evaluateSingleStepViability(step, ability, player, card, evalContext = {}) {
    if (!this._areStepConditionsMet(step, player, card, evalContext)) {
      return {
        isViable: false,
        hasSupportedTargets: false,
        hasUnsupportedEffect: false,
        conditionUnmet: true,
        blockedByRound1Reserve: false,
        canInspectOpponentReserve: false,
        searchedPiles: [],
      };
    }

    const UNMODELED_INSPECTION_ACTIONS = ["search", "look", "reveal", "look_and_choose"];
    const isSupported = AstEffectRunner.isActionSupported(step?.action);

    if (!isSupported) {
      if (
        !step?.target ||
        step.target.selection_mode === "automatic_self" ||
        step.target.selection_mode === "chained_target" ||
        UNMODELED_INSPECTION_ACTIONS.includes(step.action)
      ) {
        return {
          isViable: true,
          hasSupportedTargets: false,
          hasUnsupportedEffect: true,
          blockedByRound1Reserve: false,
          canInspectOpponentReserve: false,
          searchedPiles: [],
        };
      }
      const unsupportedEligible = TargetSelectionService.resolveEligibleTargets(
        this.room,
        player,
        step.target,
        { room: this.room, sourceCard: card, ability, actionType: step.action }
      );
      const hasUnsupTargets = Boolean(
        (unsupportedEligible.eligibleCardIds && unsupportedEligible.eligibleCardIds.length > 0) ||
        (unsupportedEligible.eligiblePiles && unsupportedEligible.eligiblePiles.length > 0)
      );
      return {
        isViable: hasUnsupTargets,
        hasSupportedTargets: false,
        hasUnsupportedEffect: hasUnsupTargets,
        blockedByRound1Reserve: false,
        canInspectOpponentReserve: false,
        searchedPiles: [],
      };
    }

    if (step.action === AST_ACTIONS.DRAW) {
      return {
        isViable: true,
        hasSupportedTargets: true,
        hasUnsupportedEffect: false,
        blockedByRound1Reserve: false,
        canInspectOpponentReserve: false,
        searchedPiles: [],
      };
    }

    if (step.action === AST_ACTIONS.NEGATE || step.action === AST_ACTIONS.INTERRUPT) {
      const { AbilityControlHelper } = require("./handlers/AbilityControlHelper");
      const ctrlViable = AbilityControlHelper.hasViableTargets(this.room, player, step, card);
      return {
        isViable: ctrlViable,
        hasSupportedTargets: ctrlViable,
        hasUnsupportedEffect: false,
        blockedByRound1Reserve: false,
        canInspectOpponentReserve: false,
        searchedPiles: [],
      };
    }

    const { BattleNextCardInterceptorService } = require("../services/BattleNextCardInterceptorService");
    if (BattleNextCardInterceptorService.isBattleNextCardInterceptor(step)) {
      return {
        isViable: true,
        hasSupportedTargets: true,
        hasUnsupportedEffect: false,
        blockedByRound1Reserve: false,
        canInspectOpponentReserve: false,
        searchedPiles: [],
      };
    }

    if (step.target?.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF) {
      const selfValid = SpecialTargetingRules.matchesSelfTarget(card, step.target, {
        room: this.room,
        sourceCard: card,
        ability,
        actionType: step.action,
      });
      return {
        isViable: selfValid,
        hasSupportedTargets: selfValid,
        hasUnsupportedEffect: false,
        blockedByRound1Reserve: false,
        canInspectOpponentReserve: false,
        searchedPiles: [],
      };
    }

    if (
      !step.target ||
      step.target.selection_mode === "chained_target" ||
      (!evalContext.isStepCheck && ContextScopeHelper.usesContextScope(step.target, null))
    ) {
      return {
        isViable: true,
        hasSupportedTargets: true,
        hasUnsupportedEffect: false,
        blockedByRound1Reserve: false,
        canInspectOpponentReserve: false,
        searchedPiles: [],
      };
    }

    const evalItem = evalContext.item || null;
    const groupId = evalItem?._abilityGroupId || "";
    const previousSnapshot =
      evalItem?._previousSnapshot ||
      (groupId ? this.room._abilityGroupLastSnapshot?.get(groupId) : null) ||
      null;
    const savedGroupSteps = groupId ? this.room._abilityGroupStepSnapshots?.get(groupId) : null;
    const stepSnapshots = savedGroupSteps
      ? { ...savedGroupSteps, ...(evalItem?._stepSnapshots || {}) }
      : (evalItem?._stepSnapshots || null);
    const accumulatedSnapshots = evalItem?._accumulatedSnapshots || null;

    const eligible = TargetSelectionService.resolveEligibleTargets(
      this.room,
      player,
      step.target,
      {
        room: this.room,
        sourceCard: card,
        ability,
        actionType: step.action,
        effect: step,
        isOptional: Boolean(ability.is_optional),
        previousSnapshot,
        stepSnapshots,
        accumulatedSnapshots,
      }
    );

    const hasTargets =
      (Array.isArray(eligible.eligibleCardIds) && eligible.eligibleCardIds.length > 0) ||
      (Array.isArray(eligible.eligiblePiles) && eligible.eligiblePiles.length > 0);
    const canInspect = Boolean(eligible.canInspectOpponentReserve);
    const hasSearchedPiles = Array.isArray(eligible.searchedPiles) && eligible.searchedPiles.length > 0;
    const canFailToFindSearch = Boolean(
      eligible.targetType === "card" &&
      (eligible.isPileTarget || hasSearchedPiles) &&
      eligible.hasSearchableNonEmptyPile &&
      !eligible.blockedByRound1Reserve
    );
    const canVerifyEmptyOpponentHand = Boolean(
      eligible.canVerifyEmptyOpponentHand &&
      !this._wasOpponentHandAlreadyRevealed(evalItem, eligible.opponentHandOwnerId)
    );

    return {
      isViable: hasTargets || canInspect || canFailToFindSearch || canVerifyEmptyOpponentHand,
      hasSupportedTargets: hasTargets || canFailToFindSearch || canVerifyEmptyOpponentHand,
      hasUnsupportedEffect: false,
      blockedByRound1Reserve: Boolean(eligible.blockedByRound1Reserve),
      canInspectOpponentReserve: canInspect,
      searchedPiles: canInspect && Array.isArray(eligible.searchedPiles) ? eligible.searchedPiles : [],
    };
  }

  _formatBandActionText(target = {}, options = { isQuestion: false }) {
    return EffectLabelFormatter.formatBandActionText(target, options);
  }

  _formatTargetPhrase(target = {}, options = { isBand: false }) {
    return EffectLabelFormatter.formatTargetPhrase(target, options);
  }

  _getOptionalPromptText(effect, card, item) {
    return EffectLabelFormatter.formatOptionalPromptText(effect, card, item);
  }

  _formatAbilityChoiceLabel(ability, card) {
    return EffectLabelFormatter.formatAbilityChoiceLabel(ability, card);
  }

  /**
   * Builds a synthetic AST Banding ability for cards whose special ability text
   * includes a band or add-to-battle effect that is not yet modeled in cards_logic.json.
   *
   * @param {object} card Card instance.
   * @returns {object | null} Synthetic AST ability object or null.
   */
  static getFallbackBandAbility(card) {
    const rawText = (card?.SpecialAbility || card?.specialAbility || "").toString();
    if (!rawText) return null;

    const lower = rawText.toLowerCase();
    const hasBandPhrase =
      /\b(bands?\s+to|bands?\s+with|may\s+band|band\s+all|band\s+a\b|band\s+up\s+to|band\s+\d+|add\s+to\s+battle)\b/i.test(rawText) ||
      (lower.includes("band") &&
        !/^(?:[^\n.]*\b(?:except\s+band|cannot\s+band|prevent\s+band|negate\s+band)\b)/i.test(rawText));

    if (!hasBandPhrase) return null;

    // Isolate only the band/add-to-battle clause so numbers in subsequent clauses (e.g. ", or you may draw 2") do not trigger multi-target
    const bandClauseMatch = rawText.match(
      /\b(?:bands?\s+(?:to|with)|may\s+band(?:\s+(?:to|with))?|band\s+(?:all|each|up\s+to|\d+|two|three|four|five|a\b|an\b)|add\s+(?:[^.,;]+?\s+)?to\s+battle)\b([^.,;]*)/i
    );
    const bandClause = bandClauseMatch ? bandClauseMatch[0] : rawText;

    const isSingularArticleBand =
      /\bbands?\s+(?:to|with)\s+an?\s+/i.test(bandClause) &&
      !/\bbands?\s+(?:to|with)\s+an?\s+[^.,;]*?\band\s+an?\s+/i.test(bandClause);

    const isMultiTargetBand =
      !isSingularArticleBand &&
      (/\b(?:all|each|any\s+number|two|three|four|five|[2-9])\b/i.test(bandClause) ||
        /\bbands?\s+(?:to|with)\s+(?!an?\b)[^.,;]*?\s+and\s+/i.test(bandClause) ||
        /\b(?:characters|heroes|evil\s+characters|animals|demons|priests|prophets|royals|kings|judges|disciples|apostles|patriarchs|ancients|warriors|soldiers|musicians|elders|captains|princes|brothers|sons|women|men|giants|romans|greeks|egyptians|philistines|assyrians|babylonians|persians|syrians|canaanites|amalekites|midianites|moabites|edomites|ammonites|samaritans|herodians|pharisees|sadducees|zealots|magicians)\b/i.test(
          bandClause
        ));

    return {
      ability_id: "fallback_band",
      is_optional: true,
      conditions: [],
      effects: [
        {
          action: AST_ACTIONS.BAND,
          target: {
            selection_mode: "manual_controller",
            zone_owner: "both",
            scope: ["in_play", "hand"],
            target_type: "character",
            prompt_text: isMultiTargetBand
              ? "Select character(s) to band into battle (Click in activation order)"
              : "Select a character to band into battle",
            count: isMultiTargetBand
              ? { min_value: 1, max_value: 99 }
              : { fixed_value: 1 },
            can_cancel: true,
          },
        },
      ],
    };
  }
}

module.exports = { AbilityResolver };

// server/src/ast/AstEffectRunner.js
const { AST_ACTIONS } = require("../../../shared/astConstants");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const { ChronicleRollbackService } = require("../services/ChronicleRollbackService");
const { DrawHandler } = require("./handlers/DrawHandler");
const { DiscardHandler } = require("./handlers/DiscardHandler");
const { ModifyNumbersHandler } = require("./handlers/ModifyNumbersHandler");
const { BandHandler } = require("./handlers/BandHandler");
const { AddToBattleHandler } = require("./handlers/AddToBattleHandler");
const { ChooseOpponentHandler } = require("./handlers/ChooseOpponentHandler");
const { PresentHandler } = require("./handlers/PresentHandler");
const { ImmunityHandler } = require("./handlers/ImmunityHandler");
const { ZoneTransferHandler } = require("./handlers/ZoneTransferHandler");
const { BoardTransferHandler } = require("./handlers/BoardTransferHandler");
const { ShuffleHandler } = require("./handlers/ShuffleHandler");
const { SearchHandler } = require("./handlers/SearchHandler");
const { PlayHandler } = require("./handlers/PlayHandler");
const { ActivateArtifactHandler } = require("./handlers/ActivateArtifactHandler");
const { VisibilityHandler } = require("./handlers/VisibilityHandler");
const { ExchangeHandler } = require("./handlers/ExchangeHandler");
const { ConvertHandler } = require("./handlers/ConvertHandler");
const { RescueHandler } = require("./handlers/RescueHandler");
const { NegateHandler } = require("./handlers/NegateHandler");
const { InterruptHandler } = require("./handlers/InterruptHandler");
const { RestrictHandler } = require("./handlers/RestrictHandler");
const { GainHandler } = require("./handlers/GainHandler");
const { PreventHandler } = require("./handlers/PreventHandler");
const { CreateTokenHandler } = require("./handlers/CreateTokenHandler");
const { PoisonHandler } = require("./handlers/PoisonHandler");
const { DiseaseHandler } = require("./handlers/DiseaseHandler");
const { ParalyzeHandler } = require("./handlers/ParalyzeHandler");
const { HealHandler } = require("./handlers/HealHandler");
const { ReleaseHandler } = require("./handlers/ReleaseHandler");
const { FirstStrikeHandler } = require("./handlers/FirstStrikeHandler");
const { ResurrectHandler } = require("./handlers/ResurrectHandler");
const { EndBattleHandler } = require("./handlers/EndBattleHandler");
const { SiteAccessHandler } = require("./handlers/SiteAccessHandler");
const { UseOtherEnhancementsHandler } = require("./handlers/UseOtherEnhancementsHandler");
const { TauntHandler } = require("./handlers/TauntHandler");
const { SideBattleHandler } = require("./handlers/SideBattleHandler");
const { RepeatHandler } = require("./handlers/RepeatHandler");
const { CopyHandler } = require("./handlers/CopyHandler");
const { ActivateAbilityHandler } = require("./handlers/ActivateAbilityHandler");
const { RedirectHandler } = require("./handlers/RedirectHandler");
const { EquipHandler } = require("./handlers/EquipHandler");
const { TossHandler } = require("./handlers/TossHandler");
const { HoldHandler } = require("./handlers/HoldHandler");
const { TransferHandler } = require("./handlers/TransferHandler");
const { DeactivateHandler } = require("./handlers/DeactivateHandler");
const { BeginNewPhaseHandler } = require("./handlers/BeginNewPhaseHandler");
const { InterruptFrameService } = require("../services/InterruptFrameService");
const { CardVisibilityService } = require("../services/CardVisibilityService");
const logger = require("../utils/logger");

/**
 * Execution runner for AST abilities.
 * Routes individual effect steps to atomic handlers or triggers graceful fallbacks.
 */
class AstEffectRunner {
  /**
   * Action handler registry.
   */
  static _handlers = {
    [AST_ACTIONS.DRAW]: DrawHandler,
    [AST_ACTIONS.DISCARD]: DiscardHandler,
    [AST_ACTIONS.MODIFY_STATS]: ModifyNumbersHandler,
    [AST_ACTIONS.BAND]: BandHandler,
    [AST_ACTIONS.ADD_TO_BATTLE]: AddToBattleHandler,
    [AST_ACTIONS.CHOOSE_OPPONENT]: ChooseOpponentHandler,
    [AST_ACTIONS.PRESENT]: PresentHandler,
    [AST_ACTIONS.IMMUNE]: ImmunityHandler,
    [AST_ACTIONS.PROTECT]: ImmunityHandler,
    [AST_ACTIONS.SET_IMMUNITY]: ImmunityHandler,
    [AST_ACTIONS.BOUNCE]: ZoneTransferHandler,
    [AST_ACTIONS.TOPDECK]: ZoneTransferHandler,
    [AST_ACTIONS.UNDERDECK]: ZoneTransferHandler,
    [AST_ACTIONS.BANISH]: ZoneTransferHandler,
    [AST_ACTIONS.PLACE]: ZoneTransferHandler,
    [AST_ACTIONS.TAKE]: ZoneTransferHandler,
    [AST_ACTIONS.WITHDRAW]: BoardTransferHandler,
    [AST_ACTIONS.IGNORE]: BoardTransferHandler,
    [AST_ACTIONS.GAIN]: GainHandler,
    [AST_ACTIONS.PREVENT]: PreventHandler,
    [AST_ACTIONS.CAPTURE]: BoardTransferHandler,
    [AST_ACTIONS.GIVE]: ZoneTransferHandler,
    [AST_ACTIONS.RESERVE]: BoardTransferHandler,
    [AST_ACTIONS.SET_ASIDE]: BoardTransferHandler,
    [AST_ACTIONS.RESCUE]: RescueHandler,
    [AST_ACTIONS.SHUFFLE]: ShuffleHandler,
    [AST_ACTIONS.SEARCH]: SearchHandler,
    [AST_ACTIONS.PLAY]: PlayHandler,
    [AST_ACTIONS.ACTIVATE_ARTIFACT]: ActivateArtifactHandler,
    [AST_ACTIONS.LOOK]: VisibilityHandler,
    [AST_ACTIONS.REVEAL]: VisibilityHandler,
    [AST_ACTIONS.EXCHANGE]: ExchangeHandler,
    [AST_ACTIONS.CONVERT]: ConvertHandler,
    [AST_ACTIONS.NEGATE]: NegateHandler,
    [AST_ACTIONS.INTERRUPT]: InterruptHandler,
    [AST_ACTIONS.RESTRICT]: RestrictHandler,
    [AST_ACTIONS.CREATE_TOKEN]: CreateTokenHandler,
    [AST_ACTIONS.POISON]: PoisonHandler,
    [AST_ACTIONS.DISEASE]: DiseaseHandler,
    [AST_ACTIONS.PARALYZE]: ParalyzeHandler,
    [AST_ACTIONS.HEAL]: HealHandler,
    [AST_ACTIONS.RELEASE]: ReleaseHandler,
    [AST_ACTIONS.FIRST_STRIKE]: FirstStrikeHandler,
    [AST_ACTIONS.RESURRECT]: ResurrectHandler,
    [AST_ACTIONS.END_THE_BATTLE]: EndBattleHandler,
    [AST_ACTIONS.SITE_ACCESS]: SiteAccessHandler,
    [AST_ACTIONS.USE_OTHER_ENHANCEMENTS]: UseOtherEnhancementsHandler,
    [AST_ACTIONS.TAUNT]: TauntHandler,
    [AST_ACTIONS.SIDE_BATTLE]: SideBattleHandler,
    [AST_ACTIONS.REPEAT]: RepeatHandler,
    [AST_ACTIONS.COPY]: CopyHandler,
    [AST_ACTIONS.ACTIVATE_AN_ABILITY]: ActivateAbilityHandler,
    [AST_ACTIONS.REDIRECT]: RedirectHandler,
    [AST_ACTIONS.EQUIP]: EquipHandler,
    [AST_ACTIONS.TOSS]: TossHandler,
    [AST_ACTIONS.HOLD]: HoldHandler,
    [AST_ACTIONS.TRANSFER]: TransferHandler,
    [AST_ACTIONS.DEACTIVATE]: DeactivateHandler,
    [AST_ACTIONS.BEGIN_A_NEW_PHASE]: BeginNewPhaseHandler,
  };

  /**
   * Checks whether a specific AST action is supported by registered handlers.
   *
   * @param {string} action Action identifier.
   * @returns {boolean} True if handler exists.
   */
  static isActionSupported(action) {
    return Boolean(action && this._handlers[action]);
  }

  /**
   * Determines whether an executed cost step snapshot actually paid a cost
   * (zone movement, discard, stat/immunity/set-aside change, card visibility,
   * deck shuffle, negate, or interrupt).
   *
   * @param {object|null} snap Executed effect snapshot.
   * @returns {boolean} True if the cost step produced a concrete game effect.
   */
  static isCostSnapshotPaid(snap) {
    if (!snap) return false;
    return Boolean(
      (snap.movedCards?.length || 0) > 0 ||
      (snap.placedChanges?.length || 0) > 0 ||
      (snap.discardedCards?.length || 0) > 0 ||
      (snap.modifications?.length || 0) > 0 ||
      (snap.immunityChanges?.length || 0) > 0 ||
      (snap.convertChanges?.length || 0) > 0 ||
      (snap.setAsideChanges?.length || 0) > 0 ||
      (snap.revealedCardIds?.length || 0) > 0 ||
      (snap.lookedCardIds?.length || 0) > 0 ||
      (snap.deckOrderSnapshots?.length || 0) > 0 ||
      (snap.negateRecord?.affectedExecs?.length || 0) > 0 ||
      Boolean(snap.negateRecord?.createdSuppressionId) ||
      Boolean(snap.interruptRecord?.frameId) ||
      Boolean(snap.restrictionEntryId) ||
      Boolean(snap.preventionEntryId) ||
      Boolean(snap.registeredBattleInterceptorId) ||
      (snap.gainChanges?.length || 0) > 0 ||
      (snap.createdTokens?.length || 0) > 0 ||
      (snap.poisonChanges?.length || 0) > 0 ||
      (snap.diseaseChanges?.length || 0) > 0 ||
      (snap.paralyzeChanges?.length || 0) > 0 ||
      (snap.healChanges?.length || 0) > 0 ||
      (snap.firstStrikeChanges?.length || 0) > 0 ||
      (snap.captureStateChanges?.length || 0) > 0 ||
      Boolean(snap.endBattleState) ||
      (snap.siteAccessChanges?.length || 0) > 0 ||
      Boolean(snap.stateSiteAccessChange) ||
      (snap.useOtherEnhancementsChanges?.length || 0) > 0 ||
      (snap.tauntChanges?.length || 0) > 0 ||
      Boolean(snap.sideBattleState) ||
      (snap.repeatedSnapshots?.length || 0) > 0 ||
      (snap.copyChanges?.length || 0) > 0 ||
      (snap.activatedSnapshots?.length || 0) > 0 ||
      Boolean(snap.redirectRecord) ||
      (snap.attachmentChanges?.length || 0) > 0 ||
      (snap.holdChanges?.length || 0) > 0 ||
      (snap.deactivatedArtifacts?.length || 0) > 0 ||
      Boolean(snap.phaseChangeState)
    );
  }

  /**
   * Executes a single AST effect step.
   *
   * @param {object} effect AST effect node.
   * @param {object} context Execution context.
   * @returns {{
   *   handled: boolean,
   *   awaitingSpecialInitiative?: boolean,
   *   awaitingTargetSelection?: boolean,
   *   eligible?: object,
   *   targetCard?: object,
   *   targetOwner?: object,
   *   snapshot?: object,
   *   logEntry?: string,
   *   reason?: string,
   *   unsupportedAction?: string,
   *   error?: string
   * }}
   */
  static runSingleEffect(effect, context) {
    const action = effect?.action;
    const handler = this._handlers[action];

    if (!handler) {
      logger.info(
        `[AstEffectRunner] Action '${action}' is not supported in Phase 1. Triggering fallback.`
      );
      return {
        handled: false,
        reason: "UNSUPPORTED_ACTION",
        unsupportedAction: action,
      };
    }

    if (
      action !== AST_ACTIONS.PREVENT &&
      context?.room &&
      context?.card &&
      !context.options?.skipPreventCheck
    ) {
      const { PreventService } = require("../services/PreventService");
      const preventRes = PreventService.checkPrevention(context.room, {
        player: context.player,
        card: context.card,
        ability: context.ability || null,
        actionType: action,
        onlyActionSpecific: true,
        consume: true,
      });
      if (preventRes.prevented) {
        return {
          handled: true,
          preventedByOngoing: true,
          reason: "PREVENTED_BY_EFFECT",
          snapshot: {
            action,
            timestamp: Date.now(),
            playerId: context.player?.sessionId || "",
            cardId: context.card?.id || "",
            preventedByEntry: preventRes.entry || null,
          },
          logEntry: preventRes.reason || `${context.card.Name || "card"}'s ${action} effect is prevented.`,
        };
      }
    }

    // Delayed battle-scoped "next card played this battle" interceptor (e.g. Jairus' Daughter (GoC))
    if (!context.options?._isBattleInterceptorTrigger && context?.room && context?.player) {
      const { BattleNextCardInterceptorService } = require("../services/BattleNextCardInterceptorService");
      if (BattleNextCardInterceptorService.isBattleNextCardInterceptor(effect)) {
        const srcCard =
          context.card ||
          (context.item?.cardId ? context.room.cardLookup?.get?.(context.item.cardId) : null);
        const reg = BattleNextCardInterceptorService.register(context.room, {
          sourceCard: srcCard,
          controllerId: context.player.sessionId,
          ability: context.ability || null,
          effect,
        });
        return {
          handled: true,
          snapshot: reg.snapshot,
          logEntry: reg.logEntry,
        };
      }
    }

    const result = handler.execute({
      ...context,
      effect,
    });

    if (result?.awaitingSpecialInitiative) {
      return {
        handled: true,
        awaitingSpecialInitiative: true,
        targetCard: result.targetCard,
        targetOwner: result.targetOwner,
      };
    }

    if (result?.awaitingTargetSelection) {
      return {
        handled: true,
        awaitingTargetSelection: true,
        eligible: result.eligible,
      };
    }

    if (result?.awaitingConfirmation) {
      return {
        handled: true,
        awaitingConfirmation: true,
      };
    }

    if (!result || !result.success) {
      logger.warn(
        `[AstEffectRunner] Handler failed for action '${action}': ${result?.error}`
      );
      return {
        handled: false,
        reason: "HANDLER_ERROR",
        error: result?.error,
      };
    }

    const snapshot = result.snapshot || null;
    if (snapshot) {
      if (!snapshot._effect) snapshot._effect = effect;
      if (!snapshot._selectionMode && effect?.target?.selection_mode) {
        snapshot._selectionMode = effect.target.selection_mode;
      }
      if (!snapshot._selectedTargetIds && Array.isArray(context.options?.targetCardIds) && context.options.targetCardIds.length > 0) {
        snapshot._selectedTargetIds = [...context.options.targetCardIds];
      }
    }

    return {
      handled: true,
      snapshot,
      logEntry: result.logEntry || null,
    };
  }

  /**
   * Runs an ability by dispatching its effect steps in sequence.
   *
   * @param {object} ability AST ability node.
   * @param {object} context Execution context.
   * @param {import('../rooms/GameRoom').GameRoom} context.room Active game room.
   * @param {object} context.player Acting player.
   * @param {object} context.item Chronicle item being executed.
   * @param {object} [context.options] Optional parameters.
   * @returns {{ handled: boolean, snapshots?: object[], logEntries?: string[], reason?: string, unsupportedAction?: string }}
   */
  static runAbility(ability, context) {
    const { AbilityLookup } = require("./AbilityLookup");
    const sortedEffects = AbilityLookup.getOrderedAbilitySteps(ability);
    if (sortedEffects.length === 0) {
      return {
        handled: false,
        reason: "EMPTY_EFFECTS",
      };
    }

    const { room, player, card, item } = context || {};
    if (room && player && card) {
      const sideModifiers = card.templateId
        ? AbilityLookup.getSideLimitModifiers(card.templateId, {
            inGameType: card.inGameType,
            inGameAlignment: card.inGameAlignment,
            card,
          })
        : [];
      const limitCheck = AbilityActivationTracker.canActivate(room, {
        playerId: player.sessionId,
        card,
        ability,
        abilityGroupId: item?._abilityGroupId || item?.id || "",
        sideModifiers,
      });
      if (!limitCheck.allowed) {
        return {
          handled: true,
          limitReached: true,
          reason: "ACTIVATION_LIMIT_REACHED",
          snapshots: [],
          logEntries: [`${player.name} cannot activate ${card.Name || "card"} (${limitCheck.reason})`],
        };
      }
      const { NegateSuppressionService } = require("../services/NegateSuppressionService");
      if (!context.options?.skipSuppressionCheck && NegateSuppressionService.isAbilitySuppressed(room, card, ability)) {
        return {
          handled: true,
          negatedByOngoing: true,
          reason: "SUPPRESSED_BY_ONGOING_NEGATE",
          snapshots: [],
          logEntries: [`${player.name}'s ${card.Name || "card"} ability is negated by an active ongoing negate.`],
        };
      }
      const { PreventService } = require("../services/PreventService");
      if (!context.options?.skipPreventCheck) {
        const preventRes = PreventService.checkPrevention(room, {
          player,
          card,
          ability,
          checkWholeAbilityOnly: true,
          consume: true,
        });
        if (preventRes.prevented) {
          return {
            handled: true,
            preventedByOngoing: true,
            reason: "PREVENTED_BY_EFFECT",
            snapshots: preventRes.entry
              ? [{
                  action: "prevent_block",
                  timestamp: Date.now(),
                  playerId: player.sessionId,
                  cardId: card.id,
                  preventedByEntry: preventRes.entry,
                }]
              : [],
            logEntries: [preventRes.reason || `${player.name}'s ${card.Name || "card"} ability is prevented.`],
          };
        }
      }
    }

    const { StepDependencyHelper } = require("./StepDependencyHelper");
    const snapshots = [];
    const logEntries = [];
    const stepSnapshots = {};
    const stepOutcomes = {};
    const openedFrameIds = [];
    const openedVisibilitySessionIds = [];
    let previousSnapshot = null;

    for (let i = 0; i < sortedEffects.length; i++) {
      const effect = sortedEffects[i];
      if (!StepDependencyHelper.isDependencyMet(sortedEffects, i, stepOutcomes)) {
        stepOutcomes[i] = false;
        continue;
      }

      if (Array.isArray(effect?.conditions) && effect.conditions.length > 0) {
        const { ConditionEvaluator } = require("./ConditionEvaluator");
        const { TargetSelectionService } = require("./TargetSelectionService");
        const stepCond = ConditionEvaluator.evaluate(effect.conditions, {
          room,
          player,
          card,
          sourceCard: card,
          actorCard: context.options?.actorCard || context.actorCard,
          previousSnapshot,
          targetSelectionService: TargetSelectionService,
        });
        if (!stepCond?.valid) {
          stepOutcomes[i] = false;
          continue;
        }
      }

      const stepRes = this.runSingleEffect(effect, {
        ...context,
        ability,
        sortedEffects,
        effectIndex: i,
        previousSnapshot,
        stepSnapshots,
        accumulatedSnapshots: snapshots,
      });

      if (
        stepRes.awaitingSpecialInitiative ||
        stepRes.awaitingTargetSelection ||
        stepRes.awaitingConfirmation ||
        !stepRes.handled
      ) {
        return stepRes;
      }

      stepOutcomes[i] = StepDependencyHelper.isSnapshotSuccessful(stepRes.snapshot);
      if (stepRes.snapshot) {
        snapshots.push(stepRes.snapshot);
        previousSnapshot = stepRes.snapshot;
        stepSnapshots[effect.step || (i + 1)] = stepRes.snapshot;
        if (stepRes.snapshot.interruptRecord?.frameId) {
          openedFrameIds.push(stepRes.snapshot.interruptRecord.frameId);
        }
        if (stepRes.snapshot.visibilitySessionId) {
          openedVisibilitySessionIds.push(stepRes.snapshot.visibilitySessionId);
        }
      }
      if (stepRes.logEntry) {
        logEntries.push(stepRes.logEntry);
      }

      if (!effect._isCostStep && room && player && card) {
        const activationRec = AbilityActivationTracker.recordActivation(room, {
          playerId: player.sessionId,
          card,
          ability,
          abilityGroupId: item?._abilityGroupId || item?.id || "",
          itemId: item?.id || "",
        });
        if (activationRec.isNewActivation) {
          if (stepRes.snapshot && !stepRes.snapshot.activationId) {
            stepRes.snapshot.activationId = activationRec.activationId;
          }
          ChronicleRollbackService.recordAbilityActivation(room, activationRec.activationId);
          try {
            const { ManualAbilityService } = require("../services/ManualAbilityService");
            ManualAbilityService.syncCardManualAbilityFlag(card, room);
          } catch (_e) {}
        }
      }

      if (effect._isCostStep) {
        const costPaid = this.isCostSnapshotPaid(stepRes.snapshot);
        if (!costPaid) {
          if (room && openedVisibilitySessionIds.length > 0 && !context.options?.keepVisibilityOpen) {
            CardVisibilityService.closeAbilitySessions(room, openedVisibilitySessionIds);
          }
          return {
            handled: true,
            noValidTargets: true,
            snapshots,
            logEntries,
          };
        }
      }
    }

    // Close any temporary look/reveal visibility sessions opened during this ability
    if (room && openedVisibilitySessionIds.length > 0 && !context.options?.keepVisibilityOpen) {
      CardVisibilityService.closeAbilitySessions(room, openedVisibilitySessionIds);
    }

    // Close any synchronous Interrupt frames whose paired effects finished inline (when no Chronicle items remain pending)
    if (room && openedFrameIds.length > 0) {
      for (let f = openedFrameIds.length - 1; f >= 0; f--) {
        InterruptFrameService.onSynchronousAbilityComplete(room, openedFrameIds[f]);
      }
    }

    return {
      handled: true,
      snapshots,
      logEntries,
    };
  }
}

module.exports = { AstEffectRunner };

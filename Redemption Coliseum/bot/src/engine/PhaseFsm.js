import { ZONES } from "../../../shared/zones.js";
import { BATTLE_STATE_REASON } from "../../../shared/battleConstants.js";
import { ActionType, BOT_MESSAGES } from "../config.js";
import { getDefaultAstMetadataLookup } from "./AstMetadataLookup.js";
import { BasicTurnPolicy } from "./BasicTurnPolicy.js";
import { resolveDifficultyProfile } from "./DifficultyProfile.js";

const { PHASES, DRAW_STEPS, CHRONICLE_MESSAGES, CHRONICLE_ACTIONS } = BOT_MESSAGES;

function isBattlefieldMove(action) {
  return Boolean(
    action?.messageType === BOT_MESSAGES.MOVE_CARD &&
      action?.payload?.to === ZONES.BATTLEFIELD,
  );
}

function findActiveSiChronicleItem(state, mySessionId, context = {}) {
  const items = Array.from(state?.effectChronicle?.items || []);
  if (items.length === 0) return null;
  const pending = items.find((item) => Boolean(item?.pendingSpecialInitiative));
  if (pending) return pending;
  if (context?.siTriggerItemId) {
    const byId = items.find((item) => item?.id === context.siTriggerItemId);
    if (byId) return byId;
  }
  if (context?.siTriggerCardId) {
    const byCard = items.find((item) => item?.cardId === context.siTriggerCardId);
    if (byCard) return byCard;
  }
  if (mySessionId) {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]?.controllerId && items[i].controllerId !== mySessionId) {
        return items[i];
      }
    }
  }
  return items[0] || null;
}

/**
 * Checks whether any pending resolution state forbids advancing to the next phase.
 *
 * @param {object | null | undefined} state Colyseus RoomState snapshot.
 * @param {object} [context={}] Router synchronization flags.
 * @returns {boolean} True when `nextPhase` must not be dispatched.
 */
export function hasPendingResolutionBlockingNextPhase(state, context = {}) {
  if (!state) return true;
  if (context?.hasActiveAstPrompt) return true;
  if (Array.from(state.effectChronicle?.items || []).length > 0) return true;
  if (state.effectChronicle?.isResolving) return true;
  if (!state.isArenaMode && isActiveDrawStep(state.drawStep)) return true;
  if (state.battle?.pendingRescueSoulSelection || state.pendingBattleResolution) return true;
  if (state.battle?.specialInitiativePlayerId) return true;
  return false;
}

function hasExecutableAstForChronicleItem(item, astLookup) {
  if (!item || !astLookup) return false;
  if (item.abilityId) {
    const ability = astLookup.getAbilityMeta(item.templateId, item.abilityId);
    return Boolean(ability && ability.orderedSteps.length > 0);
  }
  if (item.templateId) {
    const starOnly = item.actionType === ActionType.ACTIVATE_STAR_ABILITY;
    const abilities = astLookup.getAbilitiesForCard(item.templateId, {
      includeStatic: false,
      starOnly,
    });
    return abilities.some((ab) => ab.orderedSteps.length > 0);
  }
  return false;
}

export const FSM_STATES = Object.freeze({
  WAITING_FOR_MATCH: "WAITING_FOR_MATCH",
  GAME_OVER: "GAME_OVER",
  DRAW_SEQUENCE: "DRAW_SEQUENCE",
  SPECIAL_INITIATIVE: "SPECIAL_INITIATIVE",
  BATTLE_BLOCK: "BATTLE_BLOCK",
  BATTLE_RESCUE: "BATTLE_RESCUE",
  BATTLE_WAIT_DEFENDER: "BATTLE_WAIT_DEFENDER",
  BATTLE_INITIATIVE: "BATTLE_INITIATIVE",
  PREP_PLAY: "PREP_PLAY",
  DISCARD_OVERFLOW: "DISCARD_OVERFLOW",
  OWN_TURN_PHASE: "OWN_TURN_PHASE",
  WAITING_CHRONICLE: "WAITING_CHRONICLE",
  WAITING_PHASE_HANDSHAKE: "WAITING_PHASE_HANDSHAKE",
  WAITING_OPPONENT_HOLD: "WAITING_OPPONENT_HOLD",
  OPPONENT_TURN: "OPPONENT_TURN",
});

/**
 * Checks whether `drawStep` represents an active coordinated draw resolution step.
 *
 * @param {string | undefined | null} drawStep Current RoomState.drawStep value.
 * @returns {boolean} True when draw sequence resolution is in progress.
 */
export function isActiveDrawStep(drawStep) {
  return Boolean(
    drawStep &&
      drawStep !== DRAW_STEPS.NONE &&
      drawStep !== DRAW_STEPS.COMPLETED,
  );
}

/**
 * Stateless finite state machine evaluating RoomState snapshots into the next mandatory bot action.
 */
export class PhaseFsm {
  /**
   * @param {{
   *   turnPolicy?: BasicTurnPolicy | null,
   *   astLookup?: import('./AstMetadataLookup.js').AstMetadataLookup,
   *   difficulty?: string,
   *   difficultyProfile?: object,
   *   rng?: () => number
   * }} [options={}] Optional turn policy, difficulty profile, and AST metadata overrides.
   */
  constructor(options = {}) {
    this.astLookup = options.astLookup || getDefaultAstMetadataLookup();
    this.difficultyProfile = resolveDifficultyProfile(
      options.difficultyProfile || options.difficulty,
      options.rng,
    );
    this.turnPolicy =
      options.turnPolicy !== undefined
        ? options.turnPolicy
        : new BasicTurnPolicy({
            astLookup: this.astLookup,
            difficultyProfile: this.difficultyProfile,
          });
  }

  /**
   * Evaluates the current game state and returns the current FSM state plus an optional server command.
   *
   * @param {object | null | undefined} state Colyseus RoomState snapshot.
   * @param {string} mySessionId Bot player's session ID.
   * @param {{
   *   hasActiveAstPrompt?: boolean,
   *   awaitingPhaseTransition?: boolean,
   *   pendingTransitionLock?: boolean,
   *   awaitingOpponentHoldRelease?: boolean,
   *   humanOpponent?: boolean,
   *   phaseRetryNonce?: number,
   *   blockedMoveKeys?: Set<string>
   * }} [context={}] Router synchronization flags.
   * @returns {{
   *   fsmState: string,
   *   action: null | { key: string, blockKey?: string, messageType: string, payload: object, reason: string }
   * }} Evaluated FSM transition result.
   */
  evaluate(state, mySessionId, context = {}) {
    if (!state || !mySessionId || !state.currentPhase) {
      return {
        fsmState: state?.winnerId ? FSM_STATES.GAME_OVER : FSM_STATES.WAITING_FOR_MATCH,
        action: null,
      };
    }

    if (state.winnerId) {
      return { fsmState: FSM_STATES.GAME_OVER, action: null };
    }

    if (context.hasActiveAstPrompt) {
      return { fsmState: FSM_STATES.WAITING_CHRONICLE, action: null };
    }

    if (context.pendingTransitionLock) {
      return { fsmState: FSM_STATES.WAITING_PHASE_HANDSHAKE, action: null };
    }

    // Special Initiative pauses battle resolution and must be checked before generic chronicle wait.
    if (
      state.currentPhase === PHASES.BATTLE &&
      state.battle?.specialInitiativePlayerId === mySessionId
    ) {
      const siItem = findActiveSiChronicleItem(state, mySessionId, context);
      const siProtection = siItem
        ? this.astLookup.getAbilityControlProtection(siItem, "", state)
        : { cannotBeInterrupted: false, cannotBeNegated: false };
      const isUnstoppableRemoval =
        siProtection.cannotBeInterrupted && siProtection.cannotBeNegated;

      const siAction = !isUnstoppableRemoval
        ? this.turnPolicy?.decideSpecialInitiativeAction?.(state, mySessionId, context)
        : null;
      if (siAction && (!isBattlefieldMove(siAction) || state.currentPhase === PHASES.BATTLE)) {
        return { fsmState: FSM_STATES.SPECIAL_INITIATIVE, action: siAction };
      }

      const bfCount = state.battlefield?.length || 0;
      const lastPlayer = state.battle.lastCardPlayedPlayerId || "";
      return {
        fsmState: FSM_STATES.SPECIAL_INITIATIVE,
        action: {
          key: `passSI:${state.round || 0}:${lastPlayer}:${bfCount}:${state.phaseHoldPlayerId || ""}`,
          messageType: BOT_MESSAGES.PASS_INITIATIVE,
          payload: {},
          reason: isUnstoppableRemoval
            ? "Pass Special Initiative (removing ability is CBI & CBN)"
            : "Pass Special Initiative",
        },
      };
    }

    const chronicleItems = Array.from(state.effectChronicle?.items || []);
    const chronicleCount = chronicleItems.length;
    if (chronicleCount > 0 || state.effectChronicle?.isResolving) {
      if (chronicleCount === 0) {
        return { fsmState: FSM_STATES.WAITING_CHRONICLE, action: null };
      }
      const headItem = chronicleItems[0];
      const hasPriority = state.effectChronicle?.priorityPlayerId === mySessionId;
      const noSpecialInitiative = !state.battle?.specialInitiativePlayerId;
      if (
        hasPriority &&
        noSpecialInitiative &&
        !hasExecutableAstForChronicleItem(headItem, this.astLookup)
      ) {
        return {
          fsmState: FSM_STATES.WAITING_CHRONICLE,
          action: {
            key: `passChronicle:${headItem?.id || 0}:${chronicleCount}`,
            messageType: CHRONICLE_MESSAGES.RESOLVE_ITEM,
            payload: {
              action: CHRONICLE_ACTIONS.PASS,
              itemId: headItem?.id || undefined,
            },
            reason: `Pass tabletop chronicle item '${headItem?.title || headItem?.id || "unknown"}'`,
          },
        };
      }
      return { fsmState: FSM_STATES.WAITING_CHRONICLE, action: null };
    }

    if (!state.isArenaMode && isActiveDrawStep(state.drawStep)) {
      if (state.priorityPlayerId === mySessionId) {
        const drawAction = this.turnPolicy?.decideDrawSequenceAction
          ? this.turnPolicy.decideDrawSequenceAction(state, mySessionId)
          : {
              key: `draw:${state.round || 0}:${state.activePlayer || ""}:${state.drawStep}`,
              messageType: BOT_MESSAGES.SUBMIT_DRAW_SEQUENCE,
              payload: {
                step: state.drawStep,
                orderedCardIds: [],
              },
              reason: `Pass draw step '${state.drawStep}'`,
            };
        return {
          fsmState: FSM_STATES.DRAW_SEQUENCE,
          action: drawAction,
        };
      }
      return { fsmState: FSM_STATES.DRAW_SEQUENCE, action: null };
    }

    if (state.battle?.pendingRescueSoulSelection || state.pendingBattleResolution) {
      return { fsmState: FSM_STATES.WAITING_CHRONICLE, action: null };
    }

    const isHumanOpponent = Boolean(context.humanOpponent || state.isBotMatch);

    if (state.currentPhase === PHASES.BATTLE && state.battle) {
      if (state.battle.specialInitiativePlayerId) {
        return { fsmState: FSM_STATES.SPECIAL_INITIATIVE, action: null };
      }

      if (state.activePlayer !== mySessionId) {
        // Against a human attacker in an unblocked battle, preserve the attacker's pre-block
        // action window (territory-class cards, artifacts, etc.) until the attacker signals
        // readiness via phase transition (which grants the bot priority hold / block window).
        const isUnblockedVsHuman =
          isHumanOpponent &&
          state.battle.stateReason === BATTLE_STATE_REASON.UNBLOCKED &&
          !state.battle.blockOccurred &&
          !state.battle.blockDeclined &&
          !state.battle.initiativePlayerId;
        const blockWindowGranted = Boolean(
          context.humanBlockWindowOpened ||
          state.phaseHoldPlayerId === mySessionId,
        );
        if (isUnblockedVsHuman && !blockWindowGranted) {
          return { fsmState: FSM_STATES.OPPONENT_TURN, action: null };
        }

        const blockAction = this.turnPolicy?.decideBlockAction(state, mySessionId, context);
        if (blockAction) {
          return { fsmState: FSM_STATES.BATTLE_BLOCK, action: blockAction };
        }
        if (
          state.battle.stateReason === BATTLE_STATE_REASON.UNBLOCKED &&
          !state.battle.blockDeclined &&
          !state.battle.initiativePlayerId
        ) {
          return {
            fsmState: FSM_STATES.BATTLE_BLOCK,
            action: {
              key: [
                "passBlock",
                state.round || 0,
                state.activePlayer || "",
                state.battle.stateReason || "",
                state.phaseHoldPlayerId || "",
              ].join(":"),
              messageType: BOT_MESSAGES.PASS_INITIATIVE,
              payload: {},
              reason: "Decline block in unblocked battle",
            },
          };
        }
      }

      if (
        state.activePlayer === mySessionId &&
        !state.battle.initiativePlayerId &&
        this.turnPolicy
      ) {
        const rescueAction = this.turnPolicy.decideRescueAttemptAction(
          state,
          mySessionId,
          context,
        );
        if (rescueAction) {
          return { fsmState: FSM_STATES.BATTLE_RESCUE, action: rescueAction };
        }
      }

      if (state.battle.initiativePlayerId === mySessionId) {
        // If the opponent passed initiative back to the active bot, advance out of Battle instead of ping-ponging.
        const opponentPassedBackToActiveBot =
          state.activePlayer === mySessionId &&
          state.battle.initiativeOverridePlayerId === mySessionId;

        if (!opponentPassedBackToActiveBot) {
          const initiativeAction = this.turnPolicy?.decideInitiativeAction?.(
            state,
            mySessionId,
            context,
          );
          if (initiativeAction) {
            return { fsmState: FSM_STATES.BATTLE_INITIATIVE, action: initiativeAction };
          }

          const swingDom = this.turnPolicy?.decideBattleSwingDominantAction?.(
            state,
            mySessionId,
            context,
          );
          if (swingDom) {
            return { fsmState: FSM_STATES.BATTLE_INITIATIVE, action: swingDom };
          }

          return {
            fsmState: FSM_STATES.BATTLE_INITIATIVE,
            action: {
              key: [
                "passInit",
                state.round || 0,
                state.activePlayer || "",
                state.battle.stateReason || "",
                state.battle.lastCardPlayedPlayerId || "",
                state.battle.initiativeOverridePlayerId || "",
                state.battle.consecutivePasses || 0,
                state.phaseHoldPlayerId || "",
              ].join(":"),
              messageType: BOT_MESSAGES.PASS_INITIATIVE,
              payload: {},
              reason: "Pass battle initiative",
            },
          };
        }
      } else if (state.battle.initiativePlayerId) {
        return { fsmState: FSM_STATES.BATTLE_INITIATIVE, action: null };
      } else if (
        isHumanOpponent &&
        state.activePlayer === mySessionId &&
        state.battle.stateReason === BATTLE_STATE_REASON.UNBLOCKED &&
        !state.battle.blockDeclined
      ) {
        // Against human players, wait without timeout for the defender to block or press Pass.
        return { fsmState: FSM_STATES.BATTLE_WAIT_DEFENDER, action: null };
      }
    }

    if (state.activePlayer === mySessionId) {
      if (context.awaitingPhaseTransition) {
        return { fsmState: FSM_STATES.WAITING_PHASE_HANDSHAKE, action: null };
      }

      const opponentHoldingPriority = Boolean(
        state.phaseHoldPlayerId && state.phaseHoldPlayerId !== mySessionId,
      );
      if (
        isHumanOpponent &&
        (opponentHoldingPriority || context.awaitingOpponentHoldRelease)
      ) {
        return { fsmState: FSM_STATES.WAITING_OPPONENT_HOLD, action: null };
      }

      if (state.currentPhase === PHASES.PREP && this.turnPolicy) {
        const prepAction = this.turnPolicy.decidePrepAction(state, mySessionId, context);
        if (prepAction) {
          return { fsmState: FSM_STATES.PREP_PLAY, action: prepAction };
        }
      }

      if (state.currentPhase === PHASES.DISCARD && this.turnPolicy) {
        const discardAction = this.turnPolicy.decideDiscardAction(state, mySessionId, context);
        if (discardAction) {
          return { fsmState: FSM_STATES.DISCARD_OVERFLOW, action: discardAction };
        }
      }

      if (state.currentPhase === PHASES.BATTLE && this.turnPolicy) {
        const swingDom = this.turnPolicy.decideBattleSwingDominantAction?.(
          state,
          mySessionId,
          context,
        );
        if (swingDom) {
          return { fsmState: FSM_STATES.BATTLE_INITIATIVE, action: swingDom };
        }
      }

      if (hasPendingResolutionBlockingNextPhase(state, context)) {
        return { fsmState: FSM_STATES.WAITING_CHRONICLE, action: null };
      }

      const retryNonce = Number(context.phaseRetryNonce || 0);
      return {
        fsmState: FSM_STATES.OWN_TURN_PHASE,
        action: {
          key: `nextPhase:${state.round || 0}:${state.activePlayer}:${state.currentPhase}:${retryNonce}`,
          messageType: BOT_MESSAGES.NEXT_PHASE,
          payload: {},
          reason: `Advance own phase '${state.currentPhase}'`,
        },
      };
    }

    return { fsmState: FSM_STATES.OPPONENT_TURN, action: null };
  }
}

import { ZONES } from "../../../shared/zones.js";
import { BATTLE_STATE_REASON } from "../../../shared/battleConstants.js";
import { BOT_MESSAGES, SPECIAL_INITIATIVE_KEY } from "../config.js";
import { ActionScheduler } from "./ActionScheduler.js";
import { getDefaultAstMetadataLookup } from "./AstMetadataLookup.js";
import { buildCardIndex } from "./AstPromptScorer.js";
import { resolveDifficultyProfile } from "./DifficultyProfile.js";
import {
  FSM_STATES,
  PhaseFsm,
  hasPendingResolutionBlockingNextPhase,
} from "./PhaseFsm.js";
import {
  buildOptionalAbilityResponse,
  buildTargetSelectionResponse,
} from "./PromptResponseBuilders.js";
import { createMoveBlockKey, isCardInZone } from "./TurnPolicyHelpers.js";

const { AST_MESSAGES, PHASES } = BOT_MESSAGES;

const SLOT_STATE = "state";
const SLOT_MOVE_TIMEOUT = "move:timeout";
const SLOT_PROMPT_PHASE = "prompt:phase";
const SLOT_PROMPT_AST = "prompt:ast";
const SLOT_PROMPT_UNDO = "prompt:undo";

export { buildOptionalAbilityResponse, buildTargetSelectionResponse };

/**
 * Routes Colyseus state updates and interactive server prompts through `PhaseFsm`
 * and `ActionScheduler` with configurable reaction delays, turn policy, and anti-loop protection.
 */
export class PromptRouter {
  /**
   * @param {{
   *   sessionId: string,
   *   send: (type: string, payload?: object) => void,
   *   reactionDelayMs?: number,
   *   phaseRetryDelayMs?: number,
   *   humanOpponent?: boolean,
   *   fsm?: PhaseFsm,
   *   turnPolicy?: object | null,
   *   scheduler?: ActionScheduler,
   *   logger?: { debug?: Function, info?: Function, warn?: Function, error?: Function }
   * }} options Router dependencies and timing settings.
   */
  constructor(options) {
    this.sessionId = options.sessionId;
    this.send = options.send;
    this.reactionDelayMs = options.reactionDelayMs ?? 400;
    this.phaseRetryDelayMs = options.phaseRetryDelayMs ?? 1500;
    this.moveTimeoutMs = options.moveTimeoutMs ?? Math.max(this.phaseRetryDelayMs * 2, 2500);
    this.humanOpponent = Boolean(options.humanOpponent);
    this.astLookup = options.astLookup || getDefaultAstMetadataLookup();
    this.difficultyProfile = resolveDifficultyProfile(
      options.difficultyProfile || options.difficulty,
      options.rng,
    );
    this.fsm = options.fsm || new PhaseFsm({
      turnPolicy: options.turnPolicy,
      astLookup: this.astLookup,
      difficultyProfile: this.difficultyProfile,
    });
    this.scheduler = options.scheduler || new ActionScheduler();
    this.logger = options.logger || console;

    this.latestState = null;
    this.currentFsmState = FSM_STATES.WAITING_FOR_MATCH;
    this.hasActiveAstPrompt = false;
    this.awaitingPhaseTransition = false;
    this.pendingTransitionLock = false;
    this.awaitingOpponentHoldRelease = false;
    this.observedServerPhaseHold = false;
    this.humanBlockWindowOpened = false;
    this.holdStartFingerprint = "";
    this.phaseRetryNonce = 0;
    this.inFlightStateKey = null;
    this.lastPhaseSignature = "";
    this.blockedMoveKeys = new Set();
    this.activatedManualAbilityKeys = new Set();
    this.lastDispatchedMove = null;
    this.lastDispatchedManualActivation = null;
    this.activeSiTriggerCardId = "";
    this.activeSiTriggerItemId = "";
    this.rejectedTargetsByPromptKey = new Map();
    this.targetRetryCounts = new Map();
    this.disposed = false;
  }

  /**
   * Updates the minimum reaction delay used for scheduled bot actions.
   *
   * @param {number} delayMs Delay in milliseconds (clamped to non-negative integer).
   */
  setReactionDelayMs(delayMs) {
    const parsed = Number(delayMs);
    if (!Number.isFinite(parsed) || parsed < 0) return;
    this.reactionDelayMs = Math.round(parsed);
  }

  /**
   * Processes a new Colyseus RoomState snapshot and schedules any required bot action.
   *
   * @param {object} state Latest RoomState snapshot.
   */
  handleStateChange(state) {
    if (this.disposed || !state) return;
    this.latestState = state;

    if (state.winnerId) {
      this.currentFsmState = FSM_STATES.GAME_OVER;
      this.dispose();
      return;
    }

    // Headless Bot-vs-Bot starting-player interactive picks & turn-order selection (Single-Player waits for human)
    if (state.awaitingFirstPlayerChoice && !this._isHumanOpponent(state)) {
      const botSetupAction = this._decideHeadlessFirstPlayerAction(state);
      if (botSetupAction) {
        const { key, payload } = botSetupAction;
        if (key !== this.inFlightStateKey && key !== this.scheduler.getPendingKey(SLOT_STATE)) {
          this.scheduler.schedule(SLOT_STATE, key, this.reactionDelayMs, () => {
            if (this.disposed || !this.latestState?.awaitingFirstPlayerChoice) return;
            this.inFlightStateKey = key;
            this.logger.info?.(`[Bot] First-player setup action: ${key}`);
            this.send(BOT_MESSAGES.CHOOSE_FIRST_PLAYER, payload);
          });
        }
      }
      return;
    }

    this.pendingTransitionLock = false;

    const phaseSig = `${state.round || 0}:${state.activePlayer || ""}:${state.currentPhase || ""}`;
    if (phaseSig !== this.lastPhaseSignature) {
      this.lastPhaseSignature = phaseSig;
      this.awaitingPhaseTransition = false;
      this.awaitingOpponentHoldRelease = false;
      this.observedServerPhaseHold = false;
      this.humanBlockWindowOpened = false;
      this.holdStartFingerprint = "";
      this.phaseRetryNonce = 0;
      this.inFlightStateKey = null;
      this.blockedMoveKeys.clear();
      this.lastDispatchedMove = null;
      this.lastDispatchedManualActivation = null;
      this.scheduler.cancel(SLOT_MOVE_TIMEOUT);
      this.activeSiTriggerCardId = "";
      this.activeSiTriggerItemId = "";
      this.rejectedTargetsByPromptKey.clear();
      this.targetRetryCounts.clear();
    } else if (
      this.lastDispatchedMove &&
      !isCardInZone(state, this.sessionId, this.lastDispatchedMove.fromZone, this.lastDispatchedMove.cardId)
    ) {
      this.lastDispatchedMove = null;
      this.scheduler.cancel(SLOT_MOVE_TIMEOUT);
    } else if (this.lastDispatchedManualActivation) {
      const chronicleActive =
        (state.effectChronicle?.items?.length || 0) > 0 || Boolean(state.effectChronicle?.isResolving);
      const cardIndex = buildCardIndex(state);
      const trackedCard = cardIndex.get(this.lastDispatchedManualActivation.cardId);
      if (chronicleActive || !trackedCard || !trackedCard.hasManualAbility) {
        this.lastDispatchedManualActivation = null;
        this.scheduler.cancel(SLOT_MOVE_TIMEOUT);
      }
    }

    const battleCards = Array.from(state.battlefield || []);
    if (
      state.currentPhase !== PHASES.BATTLE ||
      state.battle?.blockOccurred ||
      state.battle?.blockDeclined ||
      state.battle?.stateReason !== BATTLE_STATE_REASON.UNBLOCKED
    ) {
      this.humanBlockWindowOpened = false;
    }
    if (state.currentPhase !== PHASES.BATTLE || battleCards.length === 0) {
      this.activeSiTriggerCardId = "";
      this.activeSiTriggerItemId = "";
      this.rejectedTargetsByPromptKey.clear();
      this.targetRetryCounts.clear();
    } else if (state.battle?.specialInitiativePlayerId === this.sessionId) {
      const chronicleItems = Array.from(state.effectChronicle?.items || []);
      let siItem = null;
      for (let i = chronicleItems.length - 1; i >= 0; i--) {
        const item = chronicleItems[i];
        if (item?.controllerId && item.controllerId !== this.sessionId && item.cardId) {
          siItem = item;
          break;
        }
      }
      if (siItem?.cardId) {
        this.activeSiTriggerCardId = siItem.cardId;
      }
      if (siItem?.id) {
        this.activeSiTriggerItemId = siItem.id;
      }
    }

    if (this.awaitingOpponentHoldRelease) {
      const serverHasOpponentHold = Boolean(
        state.phaseHoldPlayerId && state.phaseHoldPlayerId !== this.sessionId,
      );
      if (serverHasOpponentHold) {
        this.observedServerPhaseHold = true;
      } else if (
        this.observedServerPhaseHold ||
        this._computeReactionFingerprint(state) !== this.holdStartFingerprint
      ) {
        this.awaitingOpponentHoldRelease = false;
        this.observedServerPhaseHold = false;
        this.holdStartFingerprint = "";
        this.inFlightStateKey = null;
        this.phaseRetryNonce += 1;
      }
    }

    this._evaluateAndScheduleStateAction(this.reactionDelayMs);
  }

  /**
   * Processes an incoming server room message and routes prompt responses or rejection feedback.
   *
   * @param {string} type Colyseus message type.
   * @param {any} payload Message payload.
   */
  handleMessage(type, payload) {
    if (this.disposed || this.latestState?.winnerId) return;

    switch (type) {
      case BOT_MESSAGES.PHASE_TRANSITION_PROMPT:
        this._handlePhaseTransitionPrompt(payload);
        break;
      case BOT_MESSAGES.PHASE_TRANSITION_WAITING:
        this.awaitingPhaseTransition = true;
        this.scheduler.cancel(SLOT_STATE);
        break;
      case BOT_MESSAGES.PHASE_TRANSITION_RESOLVED:
        this._handlePhaseTransitionResolved(payload);
        break;
      case AST_MESSAGES.REQUEST_OPTIONAL_ABILITY: {
        if (
          payload?.action === SPECIAL_INITIATIVE_KEY ||
          payload?.abilityId === SPECIAL_INITIATIVE_KEY
        ) {
          if (payload?.cardId) {
            this.activeSiTriggerCardId = payload.cardId;
          }
          if (payload?.itemId) {
            this.activeSiTriggerItemId = payload.itemId;
          }
        }
        const response = buildOptionalAbilityResponse(payload, {
          state: this.latestState,
          sessionId: this.sessionId,
          astLookup: this.astLookup,
          difficultyProfile: this.difficultyProfile,
          battleTactics: this.fsm?.turnPolicy?.battleTactics,
          siTriggerCardId: this.activeSiTriggerCardId,
          siTriggerItemId: this.activeSiTriggerItemId,
        });
        const kind = Array.isArray(payload?.choices) && payload.choices.length > 1
          ? "choice"
          : "optional";
        const decision = response.accepted ? "ACCEPT" : "DECLINE";
        const chosenPart = response.chosenAbilityId ? `, chosen=${response.chosenAbilityId}` : "";
        this._handleAstPrompt(
          SLOT_PROMPT_AST,
          `optional:${payload?.itemId || ""}:${payload?.abilityId || ""}:${payload?.action || ""}`,
          response,
          AST_MESSAGES.RESPOND_OPTIONAL_ABILITY,
          `Optional ${kind} '${payload?.cardTitle || payload?.itemId || "unknown"}': ${decision} [action=${payload?.action || "activate"}${chosenPart}]`,
        );
        break;
      }
      case AST_MESSAGES.REQUEST_TARGET_SELECTION: {
        const promptKey = `${payload?.itemId || ""}:${payload?.abilityId || ""}:${payload?.targetType || "card"}`;
        const effectivePayload = this._filterRejectedTargetCandidates(promptKey, payload);
        const response = buildTargetSelectionResponse(effectivePayload, {
          state: this.latestState,
          sessionId: this.sessionId,
          astLookup: this.astLookup,
          difficultyProfile: this.difficultyProfile,
          siTriggerCardId: this.activeSiTriggerCardId,
        });
        if (!response) {
          this.logger.warn?.("[Bot] Could not construct valid target selection response:", payload);
          return;
        }
        const retryAttempt = this.targetRetryCounts.get(promptKey) || 0;
        const promptCtx = this.astLookup.resolvePromptContext({
          msg: effectivePayload,
          state: this.latestState,
          sessionId: this.sessionId,
        });
        const actionLabel = promptCtx?.action || effectivePayload?.targetType || "card";
        const targetSummary = this._formatTargetSummary(response, effectivePayload);
        this._handleAstPrompt(
          SLOT_PROMPT_AST,
          `target:${promptKey}:${retryAttempt}`,
          response,
          AST_MESSAGES.SELECT_TARGET,
          `Target selection '${payload?.abilityId || payload?.itemId || "ability"}': ${targetSummary} [action=${actionLabel}]`,
        );
        break;
      }
      case AST_MESSAGES.CANCEL_INTERACTION:
        this.scheduler.cancel(SLOT_PROMPT_AST);
        this.hasActiveAstPrompt = false;
        this.inFlightStateKey = null;
        this.rejectedTargetsByPromptKey.clear();
        this.targetRetryCounts.clear();
        this._evaluateAndScheduleStateAction(this.reactionDelayMs);
        break;
      case BOT_MESSAGES.UNDO_CONFIRMATION_PROMPT:
        this._handleUndoPrompt(payload);
        break;
      case BOT_MESSAGES.GAME_TOAST:
        // Block rejected manual ability activations when server responds with a warning toast.
        if (payload?.type === "warning" && this.lastDispatchedManualActivation) {
          this._blockManualActivationAndReschedule(
            this.lastDispatchedManualActivation.blockKey,
            payload.message || "manual ability rejected",
          );
        }
        break;
      case BOT_MESSAGES.GAME_ERROR:
        if (this.lastDispatchedMove) {
          this._blockMoveAndReschedule(
            this.lastDispatchedMove.blockKey,
            payload?.message || payload?.error || "server error",
          );
        } else if (this.lastDispatchedManualActivation) {
          this._blockManualActivationAndReschedule(
            this.lastDispatchedManualActivation.blockKey,
            payload?.message || payload?.error || "server error",
          );
        }
        break;
      case BOT_MESSAGES.CARD_MOVE_FAILED:
        if (payload?.cardId) {
          const fromZone = payload.from ?? this.lastDispatchedMove?.fromZone ?? "";
          const toZone = payload.to ?? this.lastDispatchedMove?.toZone ?? "";
          this._blockMoveAndReschedule(
            createMoveBlockKey(fromZone, toZone, payload.cardId),
            payload.error,
            payload.cardId,
          );
        } else if (this.lastDispatchedMove) {
          this._blockMoveAndReschedule(
            this.lastDispatchedMove.blockKey,
            payload?.error || "move rejected",
            this.lastDispatchedMove.cardId,
          );
        }
        break;
      default:
        break;
    }
  }

  /**
   * Cancels all pending timers and prevents further responses from being dispatched.
   */
  dispose() {
    this.disposed = true;
    this.scheduler.cancelAll();
  }

  /** @private */
  _isHumanOpponent(state = this.latestState) {
    return Boolean(this.humanOpponent || state?.isBotMatch);
  }

  /** @private */
  _computeReactionFingerprint(state) {
    if (!state) return "";
    const bfIds = Array.from(state.battlefield || []).map((c) => c?.id || "").join(",");
    const chronicleCount = state.effectChronicle?.items?.length || 0;
    const players = state.players;
    let oppCounts = "";
    if (players && typeof players.forEach === "function") {
      players.forEach((p, sid) => {
        if (sid !== this.sessionId) {
          oppCounts = [
            p?.hand?.length || 0,
            p?.territory?.length || 0,
            p?.discard?.length || 0,
            p?.banish?.length || 0,
            p?.land_of_redemption?.length || 0,
          ].join(":");
        }
      });
    }
    return [
      state.round || 0,
      state.currentPhase || "",
      state.battle?.stateReason || "",
      state.battle?.blockOccurred ? 1 : 0,
      state.battle?.blockDeclined ? 1 : 0,
      state.battle?.initiativePlayerId || "",
      state.battle?.specialInitiativePlayerId || "",
      chronicleCount,
      bfIds,
      oppCounts,
    ].join("|");
  }

  /** @private */
  _buildFsmContext() {
    return {
      hasActiveAstPrompt: this.hasActiveAstPrompt,
      awaitingPhaseTransition: this.awaitingPhaseTransition,
      pendingTransitionLock: this.pendingTransitionLock,
      awaitingOpponentHoldRelease: this.awaitingOpponentHoldRelease,
      humanBlockWindowOpened: this.humanBlockWindowOpened,
      humanOpponent: this.humanOpponent,
      phaseRetryNonce: this.phaseRetryNonce,
      blockedMoveKeys: this.blockedMoveKeys,
      activatedManualAbilityKeys: this.activatedManualAbilityKeys,
      siTriggerCardId: this.activeSiTriggerCardId,
      siTriggerItemId: this.activeSiTriggerItemId,
    };
  }

  /** @private */
  _evaluateAndScheduleStateAction(delayMs) {
    if (this.disposed || !this.latestState) return;
    if (
      this._isHumanOpponent(this.latestState) &&
      (this.latestState.revealedCards?.length || 0) > 0
    ) {
      this.scheduler.cancel(SLOT_STATE);
      this.currentFsmState = FSM_STATES.WAITING_CHRONICLE;
      return;
    }
    if (this.pendingTransitionLock) {
      this.scheduler.cancel(SLOT_STATE);
      return;
    }
    const evaluation = this.fsm.evaluate(this.latestState, this.sessionId, this._buildFsmContext());
    this.currentFsmState = evaluation.fsmState;
    const action = evaluation.action;

    if (!action) {
      this.scheduler.cancel(SLOT_STATE);
      if (this.currentFsmState !== FSM_STATES.WAITING_PHASE_HANDSHAKE) {
        this.inFlightStateKey = null;
      }
      return;
    }

    if (action.key === this.inFlightStateKey || action.key === this.scheduler.getPendingKey(SLOT_STATE)) {
      return;
    }

    this.scheduler.schedule(SLOT_STATE, action.key, delayMs, () => {
      if (this.disposed || !this.latestState) return;
      const fsmCtx = this._buildFsmContext();
      const recheck = this.fsm.evaluate(this.latestState, this.sessionId, fsmCtx);
      if (!recheck.action) return;
      if (recheck.action.key !== action.key) {
        this._evaluateAndScheduleStateAction(delayMs);
        return;
      }
      if (
        recheck.action.messageType === BOT_MESSAGES.NEXT_PHASE &&
        hasPendingResolutionBlockingNextPhase(this.latestState, fsmCtx)
      ) {
        return;
      }
      if (
        recheck.action.messageType === BOT_MESSAGES.MOVE_CARD &&
        recheck.action.payload?.to === ZONES.BATTLEFIELD &&
        this.latestState.currentPhase !== PHASES.BATTLE
      ) {
        return;
      }

      this.inFlightStateKey = action.key;
      if (
        recheck.action.messageType === BOT_MESSAGES.PASS_INITIATIVE ||
        recheck.action.messageType === BOT_MESSAGES.NEXT_PHASE
      ) {
        this.pendingTransitionLock = true;
      }
      if (recheck.action.messageType === BOT_MESSAGES.MOVE_CARD) {
        const p = recheck.action.payload || {};
        const dispatchedMove = {
          actionKey: recheck.action.key,
          blockKey: recheck.action.blockKey || createMoveBlockKey(p.from, p.to, p.cardId),
          cardId: p.cardId || "",
          fromZone: p.from || "",
          toZone: p.to || "",
        };
        this.lastDispatchedMove = dispatchedMove;
        this.lastDispatchedManualActivation = null;
        this.scheduler.schedule(
          SLOT_MOVE_TIMEOUT,
          `timeout:${dispatchedMove.actionKey}`,
          this.moveTimeoutMs,
          () => {
            if (this.disposed || this.latestState?.winnerId) return;
            if (this.lastDispatchedMove?.actionKey !== dispatchedMove.actionKey) return;
            this._blockMoveAndReschedule(
              dispatchedMove.blockKey,
              "move confirmation timed out",
              dispatchedMove.cardId,
            );
          },
        );
      } else if (recheck.action.messageType === BOT_MESSAGES.ACTIVATE_ABILITY) {
        const p = recheck.action.payload || {};
        if (p.cardId) {
          this.activatedManualAbilityKeys.add(p.cardId);
          this.activatedManualAbilityKeys.add(`${p.cardId}:${p.abilityId || "*"}`);
        }
        const dispatchedManual = {
          actionKey: recheck.action.key,
          blockKey:
            recheck.action.blockKey ||
            createMoveBlockKey("", BOT_MESSAGES.ACTIVATE_ABILITY, p.cardId),
          cardId: p.cardId || "",
        };
        this.lastDispatchedMove = null;
        this.lastDispatchedManualActivation = dispatchedManual;
        this.scheduler.schedule(
          SLOT_MOVE_TIMEOUT,
          `timeout:${dispatchedManual.actionKey}`,
          this.moveTimeoutMs,
          () => {
            if (this.disposed || this.latestState?.winnerId) return;
            if (this.lastDispatchedManualActivation?.actionKey !== dispatchedManual.actionKey) return;
            this._blockManualActivationAndReschedule(
              dispatchedManual.blockKey,
              "manual ability activation timed out",
            );
          },
        );
      } else {
        this.lastDispatchedMove = null;
        this.lastDispatchedManualActivation = null;
        this.scheduler.cancel(SLOT_MOVE_TIMEOUT);
      }

      this.logger.info?.(`[Bot] ${recheck.action.reason} (${recheck.action.messageType})`);
      this.send(recheck.action.messageType, recheck.action.payload);
    });
  }

  /** @private */
  _blockMoveAndReschedule(blockKey, reasonText, cardId = "") {
    this.scheduler.cancel(SLOT_MOVE_TIMEOUT);
    const isNewBlock = !this.blockedMoveKeys.has(blockKey);
    this.blockedMoveKeys.add(blockKey);
    let clearedInFlight = false;
    const matchesLastMove =
      this.lastDispatchedMove &&
      (this.lastDispatchedMove.blockKey === blockKey ||
        (cardId && this.lastDispatchedMove.cardId === cardId));
    if (matchesLastMove) {
      this.blockedMoveKeys.add(this.lastDispatchedMove.blockKey);
      if (this.inFlightStateKey === this.lastDispatchedMove.actionKey) {
        this.inFlightStateKey = null;
        clearedInFlight = true;
      }
      this.lastDispatchedMove = null;
    }
    if (isNewBlock || clearedInFlight) {
      this.logger.warn?.(
        `[Bot] Move rejected (${blockKey}): ${reasonText || "warning"}. Blocking for current phase.`,
      );
      this.scheduler.cancel(SLOT_STATE);
      this._evaluateAndScheduleStateAction(this.reactionDelayMs);
    }
  }

  /** @private */
  _blockManualActivationAndReschedule(blockKey, reasonText) {
    this.scheduler.cancel(SLOT_MOVE_TIMEOUT);
    const isNewBlock = !this.blockedMoveKeys.has(blockKey);
    this.blockedMoveKeys.add(blockKey);
    let clearedInFlight = false;
    if (this.lastDispatchedManualActivation) {
      this.blockedMoveKeys.add(this.lastDispatchedManualActivation.blockKey);
      if (this.inFlightStateKey === this.lastDispatchedManualActivation.actionKey) {
        this.inFlightStateKey = null;
        clearedInFlight = true;
      }
      this.lastDispatchedManualActivation = null;
    }
    if (isNewBlock || clearedInFlight) {
      this.logger.warn?.(
        `[Bot] Manual ability rejected (${blockKey}): ${reasonText || "warning"}. Blocking for current phase.`,
      );
      this.scheduler.cancel(SLOT_STATE);
      this._evaluateAndScheduleStateAction(this.reactionDelayMs);
    }
  }

  /** @private */
  _handlePhaseTransitionPrompt(payload) {
    if (!payload || payload.requestingPlayerId === this.sessionId) return;

    const pendingBlock =
      payload.fromPhase === PHASES.BATTLE &&
      this.latestState?.currentPhase === PHASES.BATTLE
        ? this.fsm.turnPolicy?.decideBlockAction?.(
            this.latestState,
            this.sessionId,
            this._buildFsmContext(),
          )
        : null;

    if (pendingBlock) {
      const holdKey = `phasePromptHold:${payload.fromPhase || ""}:${payload.toPhase || ""}:${pendingBlock.blockKey || ""}`;
      this.scheduler.schedule(SLOT_PROMPT_PHASE, holdKey, this.reactionDelayMs, () => {
        if (this.disposed || this.latestState?.winnerId) return;
        this.humanBlockWindowOpened = true;
        this.logger.info?.(`[Bot] Holding battle phase transition to block (${pendingBlock.reason})`);
        this.send(BOT_MESSAGES.RESPOND_PHASE_TRANSITION, { accept: false });
        this._evaluateAndScheduleStateAction(this.reactionDelayMs);
      });
      return;
    }

    const key = `phasePrompt:${payload.fromPhase || ""}:${payload.toPhase || ""}:${payload.requestingPlayerId || ""}`;
    this.scheduler.schedule(SLOT_PROMPT_PHASE, key, this.reactionDelayMs, () => {
      if (this.disposed || this.latestState?.winnerId) return;
      this.logger.info?.(`[Bot] Accepting phase transition (${payload.fromPhase} -> ${payload.toPhase})`);
      this.send(BOT_MESSAGES.RESPOND_PHASE_TRANSITION, { accept: true });
    });
  }

  /** @private */
  _handlePhaseTransitionResolved(payload) {
    this.awaitingPhaseTransition = false;
    this.pendingTransitionLock = false;
    this.scheduler.cancel(SLOT_PROMPT_PHASE);

    if (payload && payload.accepted === false) {
      this.inFlightStateKey = null;
      this.phaseRetryNonce += 1;
      const isBotActivePlayer =
        !this.latestState?.activePlayer || this.latestState.activePlayer === this.sessionId;
      if (this._isHumanOpponent() && isBotActivePlayer) {
        this.awaitingOpponentHoldRelease = true;
        this.observedServerPhaseHold = Boolean(
          this.latestState?.phaseHoldPlayerId &&
            this.latestState.phaseHoldPlayerId !== this.sessionId,
        );
        this.holdStartFingerprint = this._computeReactionFingerprint(this.latestState);
        this.scheduler.cancel(SLOT_STATE);
        this.currentFsmState = FSM_STATES.WAITING_OPPONENT_HOLD;
        this.logger.info?.("[Bot] Opponent holds priority; waiting for human action or Pass.");
        return;
      }
      this._evaluateAndScheduleStateAction(
        isBotActivePlayer ? this.phaseRetryDelayMs : this.reactionDelayMs,
      );
    }
  }

  /** @private */
  _filterRejectedTargetCandidates(promptKey, payload) {
    if (!payload || payload.targetType === "pile") return payload;
    const hasRetrySignal = Boolean(
      payload.retryReason ||
      (Array.isArray(payload.rejectedCardIds) && payload.rejectedCardIds.length > 0),
    );
    if (!hasRetrySignal) {
      this.rejectedTargetsByPromptKey.delete(promptKey);
      this.targetRetryCounts.delete(promptKey);
      return payload;
    }

    let rejected = this.rejectedTargetsByPromptKey.get(promptKey);
    if (!rejected) {
      rejected = new Set();
      this.rejectedTargetsByPromptKey.set(promptKey, rejected);
    }
    if (Array.isArray(payload.rejectedCardIds)) {
      for (const id of payload.rejectedCardIds) {
        if (id) rejected.add(id);
      }
    }
    const nextAttempt = (this.targetRetryCounts.get(promptKey) || 0) + 1;
    this.targetRetryCounts.set(promptKey, nextAttempt);

    const eligibleIds = Array.isArray(payload.eligibleCardIds) ? payload.eligibleCardIds : [];
    const filteredIds = eligibleIds.filter((id) => !rejected.has(id));
    this.logger.warn?.(
      `[Bot] Retrying target selection '${promptKey}' (attempt=${nextAttempt}, reason=${payload.retryReason || "rejected"}): excluded ${rejected.size} rejected target(s), ${filteredIds.length} remaining.`,
    );
    return {
      ...payload,
      eligibleCardIds: filteredIds,
    };
  }

  /** @private */
  _handleAstPrompt(slot, key, response, messageType, logText) {
    this.scheduler.cancel(SLOT_STATE);
    this.hasActiveAstPrompt = true;

    this.scheduler.schedule(slot, key, this.reactionDelayMs, () => {
      if (this.disposed || this.latestState?.winnerId) return;
      this.hasActiveAstPrompt = false;
      this.logger.info?.(`[Bot] ${logText}`);
      this.send(messageType, response);
      this._evaluateAndScheduleStateAction(this.reactionDelayMs);
    });
  }

  /** @private */
  _formatTargetSummary(response, payload) {
    if (response.cancelled) return "CANCELLED";
    if (response.selectedPileId) return `pile=${response.selectedPileId}`;
    const ids = Array.isArray(response.selectedCardIds) ? response.selectedCardIds : [];
    if (ids.length === 0) return "targets=[]";
    const cardIndex = buildCardIndex(this.latestState, payload?.pileCards);
    const names = ids.map((id) => cardIndex.get(id)?.Name || id);
    return `targets=[${names.join(", ")}]`;
  }

  /** @private */
  _decideHeadlessFirstPlayerAction(state) {
    let roll = null;
    if (state?.firstPlayerRollJson) {
      try {
        roll = JSON.parse(state.firstPlayerRollJson);
      } catch {
        roll = null;
      }
    }

    const seq = Number(roll?.sequenceId) || 1;
    if (roll?.stage === "picking") {
      if (
        roll.method === "rarity_draw" &&
        roll.rarityDraw?.activePickerId === this.sessionId
      ) {
        const taken = new Set(
          Object.values(roll.rarityDraw?.pickedSlotsByPlayer || {}).map(Number),
        );
        const slotIndex = [0, 1, 2, 3].find((idx) => !taken.has(idx));
        if (slotIndex !== undefined) {
          return {
            key: `fpPick:rarity:${seq}:${this.sessionId}`,
            payload: { action: "pick", slotIndex },
          };
        }
      } else if (
        roll.method === "coin" &&
        !roll.coin?.assignedFaces?.[this.sessionId]
      ) {
        return {
          key: `fpPick:coin:${seq}:${this.sessionId}`,
          payload: { action: "pick", coinFace: "heads" },
        };
      } else if (
        roll.method === "rps" &&
        !(roll.rpsPicking?.lockedPlayerIds || []).includes(this.sessionId)
      ) {
        const throws = ["rock", "paper", "scissors"];
        const rpsThrow = throws[Math.floor(Math.random() * throws.length)];
        return {
          key: `fpPick:rps:${seq}:${this.sessionId}`,
          payload: { action: "pick", rpsThrow },
        };
      }
      return null;
    }

    if (state?.firstPlayerRollWinnerId === this.sessionId) {
      return {
        key: `fpOrder:${seq}:${this.sessionId}`,
        payload: { action: "turn_order", choice: "first" },
      };
    }
    return null;
  }

  /** @private */
  _handleUndoPrompt(payload) {
    if (!payload || payload.requestingPlayerId === this.sessionId) return;
    const count = Math.max(1, Number(payload.count) || 1);
    const key = `undo:${payload.requestingPlayerId || ""}:${count}`;
    this.scheduler.schedule(SLOT_PROMPT_UNDO, key, this.reactionDelayMs, () => {
      if (this.disposed || this.latestState?.winnerId) return;
      this.logger.info?.(`[Bot] Accepting opponent undo request (count=${count})`);
      this.send(BOT_MESSAGES.RESOLVE_UNDO, { accepted: true, count });
    });
  }
}

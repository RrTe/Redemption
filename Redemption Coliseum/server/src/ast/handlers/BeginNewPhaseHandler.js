// server/src/ast/handlers/BeginNewPhaseHandler.js
const { PHASES } = require("../../../../shared/phases");
const { AST_ACTIONS, AST_TARGET_PHASES } = require("../../../../shared/astConstants");
const { BattleService } = require("../../services/BattleService");
const logger = require("../../utils/logger");

const PHASE_TOKEN_MAP = {
  [AST_TARGET_PHASES.DRAW_PHASE]: PHASES.DRAW,
  [AST_TARGET_PHASES.UPKEEP_PHASE]: PHASES.UPKEEP,
  [AST_TARGET_PHASES.PREPARATION_PHASE]: PHASES.PREP,
  [AST_TARGET_PHASES.BATTLE_PHASE]: PHASES.BATTLE,
  [AST_TARGET_PHASES.DISCARD_PHASE]: PHASES.DISCARD,
  draw: PHASES.DRAW,
  upkeep: PHASES.UPKEEP,
  prep: PHASES.PREP,
  preparation: PHASES.PREP,
  battle: PHASES.BATTLE,
  discard: PHASES.DISCARD,
};

/**
 * AST handler for `begin a new phase` effects (REG v11.1.0 Begin a New Phase).
 * Restarts the current phase or transitions directly to the target phase specified by
 * `effect.target_phase`. During Battle Phase with a non-empty Field of Battle, queues
 * `_pendingBeginNewPhase` so battle resolution completes first (per REG).
 */
class BeginNewPhaseHandler {
  /**
   * Executes a `begin a new phase` AST effect step.
   *
   * @param {object} context Execution context from AstEffectRunner.
   * @returns {{
   *   success: boolean,
   *   snapshot: object|null,
   *   logEntry?: string,
   *   error?: string
   * }} Execution result.
   */
  static execute(context) {
    const { room, player, effect, item } = context || {};
    if (!room?.state || !player || !effect) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const state = room.state;
    const prevPhase = state.currentPhase || PHASES.BATTLE;
    const prevBattleRestriction = state._battleRestriction || "";
    const prevPendingBeginNewPhase = state._pendingBeginNewPhase ? { ...state._pendingBeginNewPhase } : null;

    const rawTargetPhase = String(effect.target_phase || AST_TARGET_PHASES.CURRENT).toLowerCase().trim();
    const targetPhase =
      rawTargetPhase === AST_TARGET_PHASES.CURRENT
        ? prevPhase
        : PHASE_TOKEN_MAP[rawTargetPhase] || prevPhase;
    const battleRestriction = String(effect.battle_restriction || "").trim();
    const resumesPreviousPhase = Boolean(effect.resumes_previous_phase);

    const isBattleWithCards =
      prevPhase === PHASES.BATTLE && Boolean(state.battlefield && state.battlefield.length > 0);

    let appliedImmediately = false;
    let nextPending = prevPendingBeginNewPhase;

    if (isBattleWithCards) {
      // REG Begin a New Phase: complete battle resolution first when Field of Battle is non-empty
      nextPending = {
        targetPhase,
        battleRestriction,
        resumesPreviousPhase,
        resumePhase: resumesPreviousPhase ? prevPhase : "",
        requestedByPlayerId: player.sessionId,
      };
      state._pendingBeginNewPhase = nextPending;
    } else {
      state.currentPhase = targetPhase;
      state._battleRestriction = battleRestriction;
      state._pendingBeginNewPhase = null;
      nextPending = null;
      appliedImmediately = true;

      if (targetPhase === PHASES.BATTLE) {
        BattleService.reset(room);
        BattleService.recalculate(room);
      } else {
        BattleService.reset(room);
      }
    }

    const logEntry = appliedImmediately
      ? `${player.name} begins a new ${targetPhase} phase${battleRestriction ? ` (${battleRestriction})` : ""}.`
      : `${player.name} schedules a new ${targetPhase} phase after the current battle resolves.`;
    logger.info(`[BeginNewPhaseHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.BEGIN_A_NEW_PHASE,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || "",
        phaseChangeState: {
          prevPhase,
          newPhase: state.currentPhase,
          prevBattleRestriction,
          newBattleRestriction: state._battleRestriction || "",
          prevPendingBeginNewPhase,
          newPendingBeginNewPhase: nextPending ? { ...nextPending } : null,
          appliedImmediately,
        },
      },
      logEntry,
    };
  }
}

module.exports = { BeginNewPhaseHandler, PHASE_TOKEN_MAP };

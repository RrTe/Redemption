const { BaseCommand } = require("./BaseCommand");
const { DRAW_STEPS, PHASES } = require("../../../shared/phases");
const { SERVER_MESSAGES } = require("../../../shared/protocolConstants");
const { PhaseTransitionService } = require("../services/PhaseTransitionService");
const { getEffectiveEndTurnHandLimit } = require("../../../shared/rules/HandSizeEvaluator");
const { AbilityLookup } = require("../ast/AbilityLookup");
const logger = require("../utils/logger");

/**
 * Command triggered when the active player clicks 'Next Phase'.
 * In multiplayer rooms, initiates a bilateral handshake with the opponent.
 * In solo / testing rooms, directly advances the phase.
 */
class NextPhaseCommand extends BaseCommand {
  execute(message) {
    if (this.state?.winnerId || this.state?.awaitingFirstPlayerChoice) return;
    if (this.client.sessionId !== this.state.activePlayer) return;

    const player = this.state.players.get(this.client.sessionId);
    if (!player) return;

    const isArena = Boolean(this.state.isArenaMode ?? this.state.isSandboxMode);
    if (!isArena) {
      if (this.room._pendingBattleResolution) {
        logger.warn("[NextPhaseCommand] Blocked nextPhase: Battle Resolution Lost Soul selection is pending.");
        return;
      }
      if (
        this.state.drawStep &&
        this.state.drawStep !== DRAW_STEPS.NONE &&
        this.state.drawStep !== DRAW_STEPS.COMPLETED
      ) {
        logger.warn(
          `[NextPhaseCommand] Blocked nextPhase: draw sequence step '${this.state.drawStep}' is active.`,
        );
        return;
      }

      if (this.state.effectChronicle && this.state.effectChronicle.items.length > 0) {
        logger.warn(
          `[NextPhaseCommand] Blocked nextPhase: ${this.state.effectChronicle.items.length} items still pending in Effect Chronicle.`,
        );
        return;
      }

      if (
        this.state.currentPhase === PHASES.BATTLE &&
        this.state.battle?.specialInitiativePlayerId
      ) {
        logger.warn(
          "[NextPhaseCommand] Blocked nextPhase: Special Initiative is active.",
        );
        return;
      }

      if (this.state.currentPhase === PHASES.DISCARD) {
        const endTurnLimit = getEffectiveEndTurnHandLimit(this.state, player, {
          resolveAbilities: (tplId, ctx) => AbilityLookup.resolveAbilities(tplId, ctx),
        });
        const currentHandSize = player.hand?.length ?? 0;
        if (currentHandSize > endTurnLimit) {
          const msg = `Discard down to ${endTurnLimit} card(s) before ending your turn (${currentHandSize}/${endTurnLimit})!`;
          logger.warn(`[NextPhaseCommand] Blocked end-of-turn for '${player.name}': ${msg}`);
          this.client.send(SERVER_MESSAGES.GAME_TOAST, {
            message: msg,
            type: "warning",
          });
          return;
        }
      }
    }

    const opponentClient = this.room.clients.find(
      (c) => c.sessionId !== this.client.sessionId,
    );

    const activePref = this.room.handshakePreferences?.get(this.client.sessionId) ?? false;
    const opponentPref = opponentClient
      ? (this.room.handshakePreferences?.get(opponentClient.sessionId) ?? false)
      : false;
    const isEndingBattlePhase = !isArena && this.state.currentPhase === PHASES.BATTLE;
    const requireHandshake = Boolean(
      isEndingBattlePhase || message?.requireHandshake || activePref || opponentPref,
    );

    // If handshake is disabled by both players (default) or solo / testing mode, advance immediately
    if (!requireHandshake || !opponentClient) {
      logger.info(
        `[NextPhaseCommand] Directly advancing phase for ${this.client.sessionId} (requireHandshake=${requireHandshake}, opponentPresent=${Boolean(opponentClient)}).`,
      );
      PhaseTransitionService.executePhaseAdvance(this.room, this.state, player);
      return;
    }

    // Guard against duplicate phase handshake prompts
    if (this.room.pendingPhaseTransition) {
      logger.warn(
        `[NextPhaseCommand] Phase transition handshake already pending in room ${this.room.roomId}.`,
      );
      return;
    }

    const fromPhase = this.state.currentPhase;
    const toPhase = PhaseTransitionService.getNextPhase(fromPhase);

    this.room.pendingPhaseTransition = {
      requestingPlayerId: this.client.sessionId,
      requestingPlayerName: player.name || "Active Player",
      fromPhase,
      toPhase,
      createdAt: Date.now(),
    };

    // Notify requester to render WaitingDialogScene
    this.client.send(SERVER_MESSAGES.PHASE_TRANSITION_WAITING, {
      fromPhase,
      toPhase,
    });

    // Send confirmation prompt to opponent
    opponentClient.send(SERVER_MESSAGES.PHASE_TRANSITION_PROMPT, {
      requestingPlayerId: this.client.sessionId,
      requestingPlayerName: player.name || "Opponent",
      fromPhase,
      toPhase,
    });

    logger.info(
      `[NextPhaseCommand] Phase handshake initiated by ${this.client.sessionId} (${fromPhase} -> ${toPhase}). Prompt sent to ${opponentClient.sessionId}.`,
    );
  }
}

module.exports = { NextPhaseCommand };

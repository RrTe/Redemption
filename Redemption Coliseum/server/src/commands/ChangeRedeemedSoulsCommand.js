const { BaseCommand } = require("./BaseCommand");
const { VictoryService } = require("../services/VictoryService");
const logger = require("../utils/logger");

class ChangeRedeemedSoulsCommand extends BaseCommand {
  execute(message) {
    if (this.state?.winnerId) return;
    const player = this.state.players.get(this.client.sessionId);
    if (!player) return;

    const amount = Number(message.amount);
    if (isNaN(amount)) {
      logger.warn("[ChangeRedeemedSoulsCommand] Invalid amount", {
        clientId: this.client.sessionId,
        message,
      });
      return;
    }

    // Update souls logic moved here from service
    player.redeemedSouls += amount;
    if (player.redeemedSouls < 0) player.redeemedSouls = 0;

    logger.debug(
      `[ChangeRedeemedSoulsCommand] Player ${this.client.sessionId} changed redeemedSouls by ${amount}. New total: ${player.redeemedSouls}`,
    );

    VictoryService.checkVictory(this.room, {
      preferredWinnerId: this.client.sessionId,
      reason: "souls",
      allowInArena: true,
    });
  }
}

module.exports = { ChangeRedeemedSoulsCommand };

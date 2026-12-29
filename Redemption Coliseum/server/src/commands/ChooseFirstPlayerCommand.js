// server/src/commands/ChooseFirstPlayerCommand.js
const { BaseCommand } = require("./BaseCommand");
const { FirstPlayerService } = require("../services/FirstPlayerService");
const MatchService = require("../services/MatchService");

/**
 * Handles interactive pre-Turn-1 picks (4-card Rarity Draw slot, Coin side, secret RPS throw)
 * as well as the winner's final turn-order choice ("first" vs "second") or SP Bot confirmation.
 */
class ChooseFirstPlayerCommand extends BaseCommand {
  execute(message) {
    if (!this.client?.sessionId || this.state?.winnerId) return;
    FirstPlayerService.handleClientAction(
      this.room,
      this.client.sessionId,
      message,
      {
        finalizeFn: (room, startingClientId, divertedIds) =>
          MatchService.finalizeStartingPlayer(room, startingClientId, divertedIds),
      },
    );
    this.canUndo = false;
  }
}

module.exports = { ChooseFirstPlayerCommand };

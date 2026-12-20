// server/src/state/BattleState.js
const { Schema, type } = require("@colyseus/schema");
const { BATTLE_STATE_REASON, BATTLE_TYPES } = require("../../../shared/battleConstants");

/**
 * Colyseus schema holding authoritative live battle numbers and initiative tracker status.
 */
class BattleState extends Schema {
  constructor() {
    super();
    this.rescuerStrength = 0;
    this.rescuerToughness = 0;
    this.blockerStrength = 0;
    this.blockerToughness = 0;
    this.initiativePlayerId = "";
    this.stateReason = BATTLE_STATE_REASON.NO_BATTLE;
    this.lastCardPlayedPlayerId = "";
    this.specialInitiativePlayerId = "";
    this.initiativeOverridePlayerId = "";
    this.rescueAttemptOccurred = false;
    this.blockOccurred = false;
    this.blockDeclined = false;
    this.rescueAlreadySucceeded = false;
    this.consecutivePasses = 0;
    this.battleType = BATTLE_TYPES.RESCUE_ATTEMPT;
  }
}

type("number")(BattleState.prototype, "rescuerStrength");
type("number")(BattleState.prototype, "rescuerToughness");
type("number")(BattleState.prototype, "blockerStrength");
type("number")(BattleState.prototype, "blockerToughness");
type("string")(BattleState.prototype, "initiativePlayerId");
type("string")(BattleState.prototype, "stateReason");
type("string")(BattleState.prototype, "lastCardPlayedPlayerId");
type("string")(BattleState.prototype, "specialInitiativePlayerId");
type("string")(BattleState.prototype, "initiativeOverridePlayerId");
type("boolean")(BattleState.prototype, "rescueAttemptOccurred");
type("boolean")(BattleState.prototype, "blockOccurred");
type("boolean")(BattleState.prototype, "blockDeclined");
type("boolean")(BattleState.prototype, "rescueAlreadySucceeded");
type("number")(BattleState.prototype, "consecutivePasses");
type("string")(BattleState.prototype, "battleType");

module.exports = { BattleState };

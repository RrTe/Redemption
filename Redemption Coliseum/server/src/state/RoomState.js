// server/state/RoomState.js
const { Schema, type, ArraySchema, MapSchema } = require("@colyseus/schema");
const { Card } = require("./Card");
const { PlayerState } = require("./PlayerState");
const { EffectChronicleState } = require("./EffectChronicleState");
const { BattleState } = require("./BattleState");

/**
 * RoomState enthält alle Spieler + globalen Zonen.
 */
class RoomState extends Schema {
  constructor() {
    super();
    this.players = new MapSchema();
    this.activePlayer = "";
    /**
     * @type {import('../../../shared/phases').Phase}
     */
    this.currentPhase = "";
    // ✨ NEU: Eine öffentliche "Bühne" für aufgedeckte Karten.
    // Änderungen hieran werden automatisch an alle Clients synchronisiert.
    this.revealedCards = new ArraySchema();
    this.revealedSelectedCardIds = new ArraySchema();
    // ✨ NEU: ID des Spielers, der eine öffentliche Aktion (Reveal, Search) auslöst.
    this.actionTakerId = "";
    // ✨ REFACTOR: Map für aktive Stapel-Sperren (pileId -> sessionId)
    this.activeActionPiles = new MapSchema(); 
    this.battlefield = new ArraySchema();
    this.battle = new BattleState(); // ✨ NEU: Live-Berechnung von Battle Numbers & Initiative
    this.lastBattleCardPlayerId = ""; // ✨ NEU: ID des Spielers, der zuletzt eine Karte im Kampf spielte
    this.round = 1;
    this.startingPlayerId = "";
    this.matchStartedAt = 0;
    this.matchDurationMs = 0;
    this.awaitingFirstPlayerChoice = false;
    this.firstPlayerRollWinnerId = "";
    this.firstPlayerRollJson = "";
    // ✨ NEU: Game Over Status
    this.winnerId = "";
    this.gameOverReason = "";
    this.gameOverSummaryJson = "";

    // ✨ NEU: Coordinated Draw Phase sub-steps & priority tracking
    this.drawStep = "none";
    this.priorityPlayerId = "";
    this.activeSequenceCardIds = new ArraySchema();

    // ✨ NEU: Effect Chronicle resolution queue
    this.effectChronicle = new EffectChronicleState();

    // ✨ NEU: Arena Mode (Freier Spieltisch)
    this.isArenaMode = false;

    // Single-player bot match metadata
    this.isBotMatch = false;
    this.botDifficulty = "";
    this.botSpeed = "normal";

    // Opponent holding priority after declining a phase transition prompt
    this.phaseHoldPlayerId = "";
  }
}


// Spieler (Map von PlayerState)
type({ map: PlayerState })(RoomState.prototype, "players");

// Aktiver Spieler und Phase
type("string")(RoomState.prototype, "activePlayer");
type("string")(RoomState.prototype, "currentPhase");
type("number")(RoomState.prototype, "round");
type("string")(RoomState.prototype, "startingPlayerId");
type("number")(RoomState.prototype, "matchStartedAt");
type("number")(RoomState.prototype, "matchDurationMs");
type("boolean")(RoomState.prototype, "awaitingFirstPlayerChoice");
type("string")(RoomState.prototype, "firstPlayerRollWinnerId");
type("string")(RoomState.prototype, "firstPlayerRollJson");

// Aufgedeckte Karten (Array von Card)
type([Card])(RoomState.prototype, "revealedCards");
type(["string"])(RoomState.prototype, "revealedSelectedCardIds");
type("string")(RoomState.prototype, "actionTakerId");
type({ map: "string" })(RoomState.prototype, "activeActionPiles"); // ✨ REFACTOR

// ✨ NEU: Game Over Status
type("string")(RoomState.prototype, "winnerId");
type("string")(RoomState.prototype, "gameOverReason");
type("string")(RoomState.prototype, "gameOverSummaryJson");

// Battlefield (Array von Card)
type([Card])(RoomState.prototype, "battlefield");

// ✨ NEU: Live Battle Numbers & Initiative
type(BattleState)(RoomState.prototype, "battle");
type("string")(RoomState.prototype, "lastBattleCardPlayerId");

// ✨ NEU: Coordinated Draw Phase sub-steps & priority tracking
type("string")(RoomState.prototype, "drawStep");
type("string")(RoomState.prototype, "priorityPlayerId");
type(["string"])(RoomState.prototype, "activeSequenceCardIds");

// ✨ NEU: Effect Chronicle resolution queue
type(EffectChronicleState)(RoomState.prototype, "effectChronicle");

// ✨ NEU: Arena Mode (Freier Spieltisch)
type("boolean")(RoomState.prototype, "isArenaMode");

// Single-player bot match metadata
type("boolean")(RoomState.prototype, "isBotMatch");
type("string")(RoomState.prototype, "botDifficulty");
type("string")(RoomState.prototype, "botSpeed");
type("string")(RoomState.prototype, "phaseHoldPlayerId");

module.exports = { RoomState };




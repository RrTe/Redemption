// server/state/Card.js
const { Schema, type, MapSchema, ArraySchema, view } = require("@colyseus/schema");
const { CardAction } = require("../../../shared/actionSchema");

class Card extends Schema {
  constructor() {
    super();
    // ✨ KORREKTUR: Jedes im Schema definierte Feld muss im Konstruktor initialisiert werden,
    // um eine zuverlässige Synchronisation zu gewährleisten.
    this.id = "";
    this.templateId = ""; // Authoritative Card ID from dataset
    this.controllerId = "";
    this.originalOwnerId = ""; // ✨ SCHRITT 1.1: Neues, unveränderliches Feld für den Besitzer.
    this.Name = "";
    this.Set = "";
    this.ImageFile = "";
    this.OfficialSet = "";
    this.Type = "";
    this.Brigade = "";
    this.Strength = "";
    this.Toughness = "";
    this.Class = "";
    this.Identifier = "";
    this.Gender = "";
    this.SpecialAbility = "";
    this.Rarity = "";
    this.Reference = "";
    this.Sound = "";
    this.Alignment = "";
    this.Legality = "";
    this.IsCharacter = false; // Boolean: true if card is a character
    this.IsEnhancement = false; // Boolean: true if card is an enhancement
    this.IsGospel = false; // Boolean: true if card belongs to the Gospel
    this.IsStarCard = false; // Boolean: true if card is a Star Card
    this.Testament = "";
    this.isTapped = false;
    this.isFaceDown = false;
    this.isFaceUp = false;
    this.isFlipped = false;
    this.notes = "";
    this.isToken = false; // ✨ NEU: Initialisierung für Token-Karten
    this.zone = "";
    this.lastMoved = 0; // ✨ Neue Eigenschaft für den Zeitstempel
    this.x = 0;
    this.y = 0;
    this.counters = new MapSchema();
    this.attachedTo = null; // ✨ NEU: ID der Karte, an die diese Karte angehängt ist
    this.inGameType = ""; // ✨ NEU: Typ für den aktuellen "Im Spiel"-Zustand
    this.inGameAlignment = ""; // ✨ NEU: Alignment für den aktuellen "Im Spiel"-Zustand
    this.inGameBrigade = ""; // Active brigade override when converted
    this.availableActions = new ArraySchema(); // ✨ NEU: Liste der erlaubten Aktionen für diese Karte
    this.isBanded = false; // Boolean: true if card is banded in battle
    this.bandedTo = ""; // String: ID of the character this card is banded to
    this.isImmune = false; // Boolean: true if card has active immunity
    this.isProtected = false; // Boolean: true if card has active protection
    this.protectionReason = ""; // String: Description or category of protection
    this.isNegated = false; // Boolean: true if card is currently negated
    this.hasManualAbility = false; // Boolean: true if active/shared side has non-star manually_triggered ability
  }
}

type("string")(Card.prototype, "id");
type("string")(Card.prototype, "templateId");
type("string")(Card.prototype, "controllerId"); // ✨ SCHRITT 3: Umbenannt von ownerId, repräsentiert den aktuellen Controller.
type("string")(Card.prototype, "originalOwnerId"); // ✨ SCHRITT 1.1: Das neue, unveränderliche Feld für den Besitzer.
type("string")(Card.prototype, "Name");
type("string")(Card.prototype, "Set");
type("string")(Card.prototype, "ImageFile");
type("string")(Card.prototype, "OfficialSet");
type("string")(Card.prototype, "Type");
type("string")(Card.prototype, "Brigade");
type("string")(Card.prototype, "Strength");
type("string")(Card.prototype, "Toughness");
type("string")(Card.prototype, "Class");
type("string")(Card.prototype, "Identifier");
type("string")(Card.prototype, "Gender");
type("string")(Card.prototype, "SpecialAbility");
type("string")(Card.prototype, "Rarity");
type("string")(Card.prototype, "Reference");
type("string")(Card.prototype, "Sound");
type("string")(Card.prototype, "Alignment");
type("string")(Card.prototype, "Legality");
type("boolean")(Card.prototype, "IsCharacter");
type("boolean")(Card.prototype, "IsEnhancement");
type("boolean")(Card.prototype, "IsGospel");
type("boolean")(Card.prototype, "IsStarCard");
type("string")(Card.prototype, "Testament");
type("boolean")(Card.prototype, "isTapped");
type("boolean")(Card.prototype, "isFaceDown");
type("boolean")(Card.prototype, "isFaceUp");
type("boolean")(Card.prototype, "isFlipped");
type("boolean")(Card.prototype, "isToken"); // ✨ NEU: Schema-Definition für isToken
type("string")(Card.prototype, "zone");
type("string")(Card.prototype, "notes");
type("number")(Card.prototype, "lastMoved"); // ✨ Schema-Typ deklarieren
type("number")(Card.prototype, "x");
type("number")(Card.prototype, "y");
type({ map: "number" })(Card.prototype, "counters");
type("string")(Card.prototype, "attachedTo"); // ✨ NEU: Schema-Definition für attachedTo
type("string")(Card.prototype, "inGameType"); // ✨ NEU: Typ für den aktuellen "Im Spiel"-Zustand
type("string")(Card.prototype, "inGameAlignment"); // ✨ NEU: Alignment für den aktuellen "Im Spiel"-Zustand
type("string")(Card.prototype, "inGameBrigade");
type([CardAction])(Card.prototype, "availableActions"); // ✨ NEU: Schema-Definition für verfügbare Aktionen
view()(Card.prototype, "availableActions"); // ✨ FIX: Filter aktivieren!
type("boolean")(Card.prototype, "isBanded");
type("string")(Card.prototype, "bandedTo");
type("boolean")(Card.prototype, "isImmune");
type("boolean")(Card.prototype, "isProtected");
type("string")(Card.prototype, "protectionReason");
type("boolean")(Card.prototype, "isNegated");
type("boolean")(Card.prototype, "hasManualAbility");

module.exports = { Card };

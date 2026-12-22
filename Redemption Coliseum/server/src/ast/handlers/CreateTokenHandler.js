// server/src/ast/handlers/CreateTokenHandler.js
const { ZONES } = require("../../../../shared/zones");
const { AST_ZONE_OWNERS } = require("../../../../shared/astConstants");
const { CardFactory } = require("../../factories/CardFactory");
const { CardRepository } = require("../../../../shared/CardRepository.js");
const { cardDatabase } = require("../../data/cardDatabase");
const { parseTargetCount } = require("../TargetCountResolver");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

let tokenSeq = 0;

const DEST_MAP = Object.freeze({
  territory: ZONES.TERRITORY,
  land_of_bondage: ZONES.LAND_OF_BONDAGE,
  battle: ZONES.BATTLEFIELD,
  battlefield: ZONES.BATTLEFIELD,
  land_of_redemption: ZONES.LAND_OF_REDEMPTION,
});

const TYPE_LABEL_MAP = Object.freeze({
  lost_soul: "Lost Soul",
  hero: "Hero",
  evil_character: "Evil Character",
  ec: "Evil Character",
  artifact: "Artifact",
  fortress: "Fortress",
  site: "Site",
  enhancement: "Enhancement",
});

function resolveDestinationZone(effect) {
  const rawDest = String(effect?.destination || "").trim().toLowerCase();
  if (DEST_MAP[rawDest]) return DEST_MAP[rawDest];
  const scopes = Array.isArray(effect?.target?.scope) ? effect.target.scope : [];
  for (const s of scopes) {
    const key = String(s || "").trim().toLowerCase();
    if (DEST_MAP[key]) return DEST_MAP[key];
  }
  const typeKey = String(effect?.target?.target_type || "").trim().toLowerCase();
  if (typeKey === "lost_soul") return ZONES.LAND_OF_BONDAGE;
  return ZONES.TERRITORY;
}

function resolveTargetPlayer(room, player, zoneOwner) {
  const ownerKey = String(zoneOwner || AST_ZONE_OWNERS.CONTROLLER).trim().toLowerCase();
  if (ownerKey === AST_ZONE_OWNERS.OPPONENT) {
    for (const [id, p] of room.state.players.entries()) {
      if (id !== player.sessionId) return p;
    }
  }
  return player;
}

function resolveTokenDefinition(sourceCard, targetDef = {}) {
  if (!CardRepository.isInitialized) {
    try {
      CardRepository.initialize(cardDatabase);
    } catch (_e) {}
  }

  const typeKey = String(targetDef.target_type || "").trim().toLowerCase();
  const typeLabel = TYPE_LABEL_MAP[typeKey] || targetDef.target_type || "Card";
  const tokenType = `${typeLabel} Token`;

  // 1. Try matching an official token entry in CardRepository by source card title/reference
  const sourceName = String(sourceCard?.Name || "").trim();
  const sourceRef = String(sourceCard?.Reference || "").trim();
  const allDefs = Array.isArray(cardDatabase) ? cardDatabase : Object.values(cardDatabase || {});

  if (sourceName) {
    const quotedMatch = sourceName.match(/"([^"]+)"/);
    const quotedTitle = quotedMatch ? quotedMatch[1] : "";
    const exactMatch = allDefs.find((d) => {
      if (!d || String(d.Rarity || "").toLowerCase() !== "token") return false;
      const dName = String(d.Name || "");
      const dRef = String(d.Reference || "");
      if (sourceRef && dRef === sourceRef && dName.toLowerCase().includes(typeLabel.toLowerCase())) {
        return true;
      }
      if (quotedTitle && dName.includes(`"${quotedTitle}"`) && dName.toLowerCase().includes(typeLabel.toLowerCase())) {
        return true;
      }
      return false;
    });
    if (exactMatch) return exactMatch;
  }

  // 2. Synthesize a generic token card per REG v11.1.0 p. 38 ("Create a Token")
  const brigades = Array.isArray(targetDef.brigades) ? targetDef.brigades.join("/") : "";
  const alignment = targetDef.alignment
    ? targetDef.alignment.charAt(0).toUpperCase() + targetDef.alignment.slice(1).toLowerCase()
    : (typeKey === "lost_soul" ? "Neutral" : (typeKey === "evil_character" ? "Evil" : "Good"));
  const identifierParts = Array.isArray(targetDef.identifiers)
    ? targetDef.identifiers.filter(Boolean)
    : ["Token"];
  if (!identifierParts.some((i) => String(i).toLowerCase() === "token")) {
    identifierParts.push("Token");
  }

  return {
    id: `generic_token_${typeKey || "card"}_${Date.now()}`,
    Name: tokenType,
    Set: sourceCard?.Set || "TOK",
    ImageFile: typeKey === "lost_soul" ? "Lost-Soul-Token-Lost-Souls" : "",
    OfficialSet: sourceCard?.OfficialSet || "Token",
    Type: tokenType,
    Brigade: brigades,
    Strength: targetDef.strength !== undefined ? String(targetDef.strength) : "",
    Toughness: targetDef.toughness !== undefined ? String(targetDef.toughness) : "",
    Class: "",
    Identifier: identifierParts.join(", "),
    SpecialAbility: "",
    Rarity: "Token",
    Reference: sourceRef,
    Sound: "",
    Alignment: alignment,
    Legality: "Rotation",
    IsCharacter: typeKey === "hero" || typeKey === "evil_character" || typeKey === "ec",
    IsEnhancement: false,
    IsGospel: false,
    Testament: sourceCard?.Testament || "",
  };
}

/**
 * AST handler for `create a token` effects (REG v11.1.0 p. 37-38 & 126).
 * Spawns one or more token cards in `land_of_bondage`, `territory`, or `battlefield`
 * and records `createdTokens` in the snapshot so Chronicle Undo cleanly removes them.
 */
class CreateTokenHandler {
  /**
   * Executes a `create a token` AST effect step.
   *
   * @param {object} context Execution context from AstEffectRunner.
   * @returns {{ success: boolean, snapshot: object|null, logEntry?: string, error?: string }}
   */
  static execute(context) {
    const { room, player, effect, item } = context || {};
    if (!room?.state || !player || !effect) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const sourceCard = context.card || (item?.cardId ? room.cardLookup?.get?.(item.cardId) : null);
    const targetDef = effect.target || {};
    const destZone = resolveDestinationZone(effect);
    const ownerPlayer = resolveTargetPlayer(room, player, targetDef.zone_owner);
    if (!ownerPlayer) {
      return { success: false, snapshot: null, error: "Target player not found" };
    }

    const countSpec = parseTargetCount(targetDef);
    const count = Math.max(1, Math.min(20, Number(countSpec?.max ?? countSpec?.exact ?? targetDef?.count?.fixed_value ?? 1) || 1));
    const tokenDef = resolveTokenDefinition(sourceCard, targetDef);

    const destArray = destZone === ZONES.BATTLEFIELD ? room.state.battlefield : ownerPlayer[destZone];
    if (!destArray) {
      return { success: false, snapshot: null, error: `Invalid token destination zone: ${destZone}` };
    }

    const createdTokens = [];
    const createdCardIds = [];

    for (let i = 0; i < count; i++) {
      const tokenId = `${ownerPlayer.sessionId}-token-${Date.now()}-${++tokenSeq}`;
      const card = CardFactory.createCard(
        tokenDef,
        ownerPlayer.sessionId,
        tokenId,
        destZone,
        ownerPlayer.sessionId,
      );
      card.isToken = true;
      card.zone = destZone;
      if (card.IsCharacter) {
        card.isFlipped = Boolean(tokenDef.IsMeek);
      }

      destArray.push(card);
      room.cardLookup?.set?.(card.id, card);
      createdTokens.push({
        cardId: card.id,
        zone: destZone,
        ownerId: ownerPlayer.sessionId,
        name: card.Name,
      });
      createdCardIds.push(card.id);
    }

    if (sourceCard?.id && createdCardIds.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: createdCardIds,
        action: effect.action,
        durationMs: 500,
      });
    }

    const label = createdTokens.length === 1
      ? formatCardLink({ templateId: tokenDef.id, Name: tokenDef.Name }, tokenDef.Name)
      : `${createdTokens.length}x ${tokenDef.Name}`;
    const logEntry = `${player.name} creates ${label} in ${ownerPlayer.name}'s ${destZone}.`;
    logger.info(`[CreateTokenHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: effect.action,
        playerId: player.sessionId,
        createdTokens,
        createdCardIds,
      },
      logEntry,
    };
  }
}

module.exports = { CreateTokenHandler };

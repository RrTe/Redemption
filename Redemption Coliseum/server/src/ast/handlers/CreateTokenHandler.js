// server/src/ast/handlers/CreateTokenHandler.js
const { ZONES } = require("../../../../shared/zones");
const { CARD_TYPES } = require("../../../../shared/card-constants");
const { AST_ZONE_OWNERS } = require("../../../../shared/astConstants");
const { matchesCardType } = require("../../../../shared/cardHierarchy");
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

const GENERIC_TOKEN_LABELS = new Set([
  "token",
  "hero",
  "evil character",
  "lost soul",
  "character",
  "artifact",
  "fortress",
  "site",
  "enhancement",
  "reminder",
  "card",
]);

function matchesTokenType(def, typeKey, typeLabel) {
  if (!def) return false;
  if (!typeKey) return true;
  if (matchesCardType(def.Type, typeKey)) return true;
  const typeStr = (Array.isArray(def.Type) ? def.Type.join(" ") : String(def.Type || "")).toLowerCase();
  const nameStr = String(def.Name || "").toLowerCase();
  const labelLower = String(typeLabel || "").toLowerCase();
  return Boolean(labelLower && (typeStr.includes(labelLower) || nameStr.includes(labelLower)));
}

function extractTokenNameCandidates(sourceCard, targetDef = {}) {
  const candidates = [];
  const push = (raw) => {
    const val = String(raw || "").trim();
    if (!val) return;
    const lower = val.toLowerCase();
    if (GENERIC_TOKEN_LABELS.has(lower)) return;
    if (!candidates.some((c) => c.toLowerCase() === lower)) {
      candidates.push(val);
    }
  };

  if (Array.isArray(targetDef.card_titles)) {
    for (const title of targetDef.card_titles) push(title);
  }
  if (Array.isArray(targetDef.identifiers)) {
    for (const idf of targetDef.identifiers) push(idf);
  }

  const sourceIdf = String(sourceCard?.Identifier || "").trim();
  if (sourceIdf) {
    // e.g. `"Wicked Spirit" Token (1/3 orange male demon)`
    for (const m of sourceIdf.matchAll(/"([^"]+)"\s*Token/gi)) {
      push(m[1]);
    }
    // e.g. `Token ("Harvest", John 4:35)`
    for (const m of sourceIdf.matchAll(/Token\s*\(\s*"([^"]+)"/gi)) {
      push(m[1]);
    }
    // e.g. `Follower Token (6/8 clay male human ...)`
    for (const m of sourceIdf.matchAll(/\b([A-Z][A-Za-z'-]+(?:\s+[A-Z][A-Za-z'-]+){0,2})\s+Token\b/g)) {
      push(m[1]);
    }
    // e.g. `["Harvest"]` or `["Lost Souls"]`
    for (const m of sourceIdf.matchAll(/"([^"]+)"/g)) {
      push(m[1]);
    }
  }

  const sourceName = String(sourceCard?.Name || "").trim();
  if (sourceName) {
    for (const m of sourceName.matchAll(/"([^"]+)"/g)) {
      push(m[1]);
    }
    const baseName = sourceName.replace(/\s*[([][^)\]]*[)\]]/g, "").trim();
    if (baseName && baseName.toLowerCase() !== "lost soul") {
      push(baseName);
    }
  }

  return candidates;
}

function resolveInGameTypeForToken(tokenDef, typeKey) {
  if (typeKey === "evil_character" || typeKey === "ec") return CARD_TYPES.EC;
  if (typeKey === "hero") return CARD_TYPES.HERO;
  if (typeKey === "lost_soul") return CARD_TYPES.LOST_SOUL;
  const typeStr = (Array.isArray(tokenDef?.Type) ? tokenDef.Type.join("/") : String(tokenDef?.Type || "")).toLowerCase();
  if (typeStr.includes("evil character")) return CARD_TYPES.EC;
  if (typeStr.includes("hero")) return CARD_TYPES.HERO;
  if (typeStr.includes("lost soul")) return CARD_TYPES.LOST_SOUL;
  return "";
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

  const allDefs = Array.isArray(cardDatabase) ? cardDatabase : Object.values(cardDatabase || {});
  const allTokens = allDefs.filter(
    (d) => d && (d.IsToken || String(d.Rarity || "").toLowerCase() === "token")
  );

  // 1. Direct lookup via target_card_ids
  if (Array.isArray(targetDef.target_card_ids)) {
    for (const rawId of targetDef.target_card_ids) {
      const idStr = String(rawId || "").trim();
      if (!idStr) continue;
      const direct = CardRepository.get(idStr) || allTokens.find((d) => String(d.id || "") === idStr);
      if (direct) return direct;
    }
  }

  // 2. Named token lookup from card_titles, identifiers, sourceCard.Identifier, and sourceCard.Name
  const nameCandidates = extractTokenNameCandidates(sourceCard, targetDef);
  for (const cand of nameCandidates) {
    const candLower = cand.toLowerCase();
    const withTokenSuffix = candLower.endsWith("token") ? candLower : `${candLower} token`;

    const exactNameMatch = allTokens.find((d) => {
      if (!matchesTokenType(d, typeKey, typeLabel)) return false;
      const dName = String(d.Name || "").trim().toLowerCase();
      return dName === candLower || dName === withTokenSuffix;
    });
    if (exactNameMatch) return exactNameMatch;

    const partialNameMatch = allTokens.find((d) => {
      if (!matchesTokenType(d, typeKey, typeLabel)) return false;
      const dName = String(d.Name || "").trim().toLowerCase();
      return dName.includes(candLower);
    });
    if (partialNameMatch) return partialNameMatch;
  }

  // 3. Match official token entry by source card scripture reference + token type
  const sourceRef = String(sourceCard?.Reference || "").trim();
  if (sourceRef) {
    const refMatch = allTokens.find(
      (d) => String(d.Reference || "").trim() === sourceRef && matchesTokenType(d, typeKey, typeLabel)
    );
    if (refMatch) return refMatch;
  }

  // 4. Default official Lost Soul token fallback when creating generic Lost Soul tokens
  if (typeKey === "lost_soul") {
    const defaultLs =
      allTokens.find((d) => String(d.ImageFile || "") === "Lost-Soul-Token-Lost-Souls") ||
      allTokens.find((d) => matchesTokenType(d, "lost_soul", "Lost Soul"));
    if (defaultLs) return defaultLs;
  }

  // 5. Synthesize a generic token card per REG v11.1.0 p. 38 ("Create a Token")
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
      card.isFaceUp = true;
      card.isFaceDown = false;
      card.isFlipped = false;
      const resolvedInGameType = resolveInGameTypeForToken(tokenDef, String(targetDef.target_type || "").trim().toLowerCase());
      if (resolvedInGameType) {
        card.inGameType = resolvedInGameType;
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

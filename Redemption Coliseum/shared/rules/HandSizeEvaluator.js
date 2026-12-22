/**
 * @module shared/rules/HandSizeEvaluator
 * Computes a player's effective End-of-Turn maximum hand size (REG v11.1.0 p. 46)
 * from the base limit (8) plus/minus/set by active, face-up, non-negated
 * `change hand size` static abilities on in-play cards, clamped to [0, 16].
 */

import { ZONES } from "../zones.js";
import { DEFAULT_END_TURN_HAND_SIZE, MAX_HAND_SIZE } from "../card-constants.js";
import { AST_ACTIONS, AST_ACTIVATION_MODES, AST_ZONE_OWNERS } from "../astConstants.js";

const IN_PLAY_ZONES = [ZONES.TERRITORY, ZONES.BATTLEFIELD, ZONES.ARTIFACT, ZONES.LAND_OF_BONDAGE];

function _toArray(col) {
  if (!col) return [];
  if (Array.isArray(col)) return col;
  if (typeof col.values === "function") return Array.from(col.values());
  return Array.from(col);
}

function _getPlayerEntries(state) {
  const players = state?.players;
  if (!players) return [];
  if (typeof players.entries === "function") return Array.from(players.entries());
  return Object.entries(players);
}

function _collectInPlayCards(state) {
  const seen = new Set();
  const cards = [];
  const push = (card) => {
    if (!card || !card.id || seen.has(card.id)) return;
    seen.add(card.id);
    cards.push(card);
  };

  for (const c of _toArray(state?.battlefield)) push(c);
  for (const [, p] of _getPlayerEntries(state)) {
    if (!p) continue;
    for (const z of IN_PLAY_ZONES) {
      if (z === ZONES.BATTLEFIELD) continue;
      for (const c of _toArray(p[z])) push(c);
    }
  }
  return cards;
}

function _matchesZoneOwner(controllerId, targetPlayerId, zoneOwner) {
  const owner = String(zoneOwner || AST_ZONE_OWNERS.CONTROLLER).toLowerCase().trim();
  if (owner === AST_ZONE_OWNERS.BOTH || owner === AST_ZONE_OWNERS.EITHER || owner === "all") {
    return true;
  }
  if (owner === AST_ZONE_OWNERS.OPPONENT) {
    return Boolean(controllerId && controllerId !== targetPlayerId);
  }
  return Boolean(controllerId && controllerId === targetPlayerId);
}

function _extractHandSizeDelta(effect) {
  if (!effect) return { type: "none", value: 0 };
  const op = String(effect.operation || effect.mod_type || "").toLowerCase().trim();
  if (op === "set" || typeof effect.set_value === "number") {
    const setVal = Number(effect.set_value ?? effect.value ?? effect.amount ?? effect.strength_mod);
    if (Number.isFinite(setVal)) return { type: "set", value: setVal };
  }
  const raw =
    effect.strength_mod ??
    effect.value ??
    effect.amount ??
    effect.toughness_mod ??
    0;
  const num = Number(raw);
  if (!Number.isFinite(num) || num === 0) return { type: "none", value: 0 };
  return { type: "add", value: op === "subtract" ? -Math.abs(num) : num };
}

/**
 * Computes the effective End-of-Turn maximum hand size for a player.
 *
 * @param {object} state RoomState (or mock state object).
 * @param {string|object} playerOrId Target player session ID or PlayerState.
 * @param {object} [options={}] Optional `{ resolveAbilities, baseLimit }`.
 * @returns {number} Effective end-of-turn hand limit clamped to `[0, MAX_HAND_SIZE]`.
 */
export function getEffectiveEndTurnHandLimit(state, playerOrId, options = {}) {
  const baseLimit = Number.isFinite(options.baseLimit)
    ? options.baseLimit
    : DEFAULT_END_TURN_HAND_SIZE;
  const targetPlayerId =
    typeof playerOrId === "string"
      ? playerOrId
      : (playerOrId?.sessionId || "");

  if (!state || !targetPlayerId) {
    return Math.max(0, Math.min(MAX_HAND_SIZE, baseLimit));
  }

  const resolveAbilities = typeof options.resolveAbilities === "function"
    ? options.resolveAbilities
    : null;

  let currentLimit = baseLimit;
  const cards = _collectInPlayCards(state);

  for (const card of cards) {
    if (!card || card.isFaceDown || card.isNegated) continue;
    const controllerId = card.controllerId || card.originalOwnerId || "";
    if (!controllerId) continue;

    let abilities = null;
    if (resolveAbilities && card.templateId) {
      abilities = resolveAbilities(card.templateId, {
        card,
        inGameType: card.inGameType,
        inGameAlignment: card.inGameAlignment,
      });
    } else if (Array.isArray(card.abilities)) {
      abilities = card.abilities;
    }
    if (!Array.isArray(abilities) || abilities.length === 0) continue;

    for (const ability of abilities) {
      if (!ability) continue;
      const mode = String(ability.activation_mode || "").toLowerCase().trim();
      if (mode !== AST_ACTIVATION_MODES.STATIC) continue;
      const effects = Array.isArray(ability.effects) ? ability.effects : [];
      for (const eff of effects) {
        if (!eff) continue;
        const action = String(eff.action || "").toLowerCase().trim();
        if (action !== AST_ACTIONS.CHANGE_HAND_SIZE) continue;
        if (!_matchesZoneOwner(controllerId, targetPlayerId, eff.target?.zone_owner)) continue;

        const mod = _extractHandSizeDelta(eff);
        if (mod.type === "set") {
          currentLimit = mod.value;
        } else if (mod.type === "add") {
          currentLimit += mod.value;
        }
      }
    }
  }

  return Math.max(0, Math.min(MAX_HAND_SIZE, Math.round(currentLimit)));
}

export const HandSizeEvaluator = {
  getEffectiveEndTurnHandLimit,
};

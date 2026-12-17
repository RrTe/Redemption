import { ZONES } from "../../../shared/zones.js";
import { PHASES } from "../../../shared/phases.js";
import {
  AST_ACTIONS,
  AST_CARD_SIDES,
  AST_SCOPES,
  AST_SELECTION_MODES,
  AST_ZONE_OWNERS,
} from "../../../shared/astConstants.js";
import { matchesTargetType } from "../../../shared/cardHierarchy.js";
import { CombatClassifier } from "../../../shared/rules/CombatClassifier.js";
import { SideAttributeEvaluator } from "../../../shared/rules/SideAttributeEvaluator.js";
import { AbilityModifierService } from "../../../shared/rules/AbilityModifierService.js";
import { AST_PROTECTION_MODIFIERS } from "../config.js";
import { getOpponent, getPlayer, toCardArray } from "./TurnPolicyHelpers.js";

const WILDCARD_TARGET_TYPES = new Set(["", "card", "any", "all"]);
const IN_PLAY_PLAYER_ZONES = [ZONES.TERRITORY, ZONES.LAND_OF_BONDAGE, ZONES.ARTIFACT];
const SEARCHABLE_ZONES = [
  ZONES.HAND,
  ZONES.TERRITORY,
  ZONES.DISCARD,
  ZONES.BANISH,
  ZONES.RESERVE,
  ZONES.SET_ASIDE,
  ZONES.ARTIFACT,
  ZONES.LAND_OF_BONDAGE,
  ZONES.LAND_OF_REDEMPTION,
];
const SCOPE_TO_ZONE = Object.freeze({
  [AST_SCOPES.TERRITORY]: ZONES.TERRITORY,
  [AST_SCOPES.HAND]: ZONES.HAND,
  [AST_SCOPES.DECK]: ZONES.DECK,
  [AST_SCOPES.DISCARD_PILE]: ZONES.DISCARD,
  discard: ZONES.DISCARD,
  [AST_SCOPES.BANISH_PILE]: ZONES.BANISH,
  banish: ZONES.BANISH,
  [AST_SCOPES.RESERVE_PILE]: ZONES.RESERVE,
  reserve: ZONES.RESERVE,
  [AST_SCOPES.SET_ASIDE]: ZONES.SET_ASIDE,
  [AST_SCOPES.LAND_OF_BONDAGE]: ZONES.LAND_OF_BONDAGE,
  [AST_SCOPES.LAND_OF_REDEMPTION]: ZONES.LAND_OF_REDEMPTION,
  [AST_SCOPES.ARTIFACT_PILE]: ZONES.ARTIFACT,
  artifact: ZONES.ARTIFACT,
});

function compareNumbers(actual, operator, expected) {
  switch (operator) {
    case ">=":
      return actual >= expected;
    case "<=":
      return actual <= expected;
    case ">":
      return actual > expected;
    case "<":
      return actual < expected;
    case "!=":
      return actual !== expected;
    case "==":
    default:
      return actual === expected;
  }
}

function normalizeStringList(val) {
  if (Array.isArray(val)) {
    return val.map((v) => String(v || "").trim().toLowerCase()).filter(Boolean);
  }
  if (typeof val === "string") {
    return val.split(/[\/,]/).map((v) => v.trim().toLowerCase()).filter(Boolean);
  }
  return [];
}

function findCardById(state, cardId) {
  if (!state || !cardId) return null;
  for (const card of toCardArray(state.battlefield)) {
    if (card.id === cardId) return card;
  }
  for (const card of toCardArray(state.revealedCards)) {
    if (card.id === cardId) return card;
  }
  if (state.players) {
    const players =
      typeof state.players.values === "function"
        ? Array.from(state.players.values())
        : Object.values(state.players);
    for (const player of players) {
      if (!player) continue;
      for (const zone of SEARCHABLE_ZONES) {
        for (const card of toCardArray(player[zone])) {
          if (card.id === cardId) return card;
        }
      }
    }
  }
  return null;
}

function matchesCardSelector(card, selector, controllerId, sourceCardId) {
  if (!card || !selector) return true;
  if (selector.exclude_self && sourceCardId && card.id === sourceCardId) return false;
  const ownerId = card.controllerId || card.originalOwnerId || "";
  const zoneOwner = String(selector.zone_owner || "").toLowerCase();
  if (controllerId && ownerId) {
    if (zoneOwner === AST_ZONE_OWNERS.CONTROLLER && ownerId !== controllerId) return false;
    if (zoneOwner === AST_ZONE_OWNERS.OPPONENT && ownerId === controllerId) return false;
  }

  const isMasked = !card.Type && !card.inGameType;
  if (isMasked) return true;

  const targetType = String(selector.target_type || "").toLowerCase();
  if (!WILDCARD_TARGET_TYPES.has(targetType)) {
    const activeType = card.inGameType || card.Type || "";
    if (!matchesTargetType(card, targetType, activeType)) return false;
  }

  const alignment = String(selector.alignment || "").toLowerCase();
  if (alignment) {
    const cardAlign = String(card.inGameAlignment || card.Alignment || "").toLowerCase();
    if (cardAlign && !cardAlign.includes(alignment)) return false;
  }

  const reqBrigades = normalizeStringList(selector.brigades ?? selector.brigade);
  if (reqBrigades.length > 0) {
    const cardBrigades = CombatClassifier.getBrigades(card);
    if (!reqBrigades.some((b) => cardBrigades.includes(b))) return false;
  }

  const reqClasses = normalizeStringList(selector.classes ?? selector.class);
  if (reqClasses.length > 0 && !SideAttributeEvaluator.matchesClasses(card, reqClasses)) {
    return false;
  }

  const reqIdentifiers = normalizeStringList(selector.identifiers ?? selector.identifier);
  if (
    reqIdentifiers.length > 0 &&
    !reqIdentifiers.some((id) => SideAttributeEvaluator.matchesOrdirIdentifier(card, id))
  ) {
    return false;
  }

  return true;
}

function collectSelectorMatches(selector, state, controllerId, sourceCardId) {
  if (!state || !selector) return null;
  const scopes = Array.isArray(selector.scope)
    ? selector.scope.map((s) => String(s || "").toLowerCase())
    : selector.scope
      ? [String(selector.scope).toLowerCase()]
      : [];
  if (scopes.length === 0) return null;
  if (
    scopes.includes(AST_SCOPES.DECK) &&
    String(selector.zone_owner || "").toLowerCase() === AST_ZONE_OWNERS.OPPONENT
  ) {
    return null;
  }

  const seen = new Set();
  const matches = [];
  const push = (card, fallbackOwner = "") => {
    if (!card) return;
    const enriched =
      card.controllerId || card.originalOwnerId
        ? card
        : { ...card, controllerId: fallbackOwner };
    if (!matchesCardSelector(enriched, selector, controllerId, sourceCardId)) return;
    const dedup = card.id || `${fallbackOwner}:${matches.length}`;
    if (seen.has(dedup)) return;
    seen.add(dedup);
    matches.push(enriched);
  };

  const playerEntries = state.players
    ? typeof state.players.entries === "function"
      ? Array.from(state.players.entries())
      : Object.entries(state.players)
    : [];

  for (const scope of scopes) {
    if (scope === AST_SCOPES.BATTLE || scope === AST_SCOPES.IN_PLAY || scope === AST_SCOPES.ANY) {
      for (const card of toCardArray(state.battlefield)) {
        push(card, card.controllerId || card.originalOwnerId || "");
      }
    }
    if (scope === AST_SCOPES.IN_PLAY) {
      for (const [ownerId, player] of playerEntries) {
        for (const z of IN_PLAY_PLAYER_ZONES) {
          for (const card of toCardArray(player?.[z])) push(card, ownerId);
        }
      }
    } else if (scope === AST_SCOPES.ANY) {
      for (const [ownerId, player] of playerEntries) {
        for (const z of SEARCHABLE_ZONES) {
          for (const card of toCardArray(player?.[z])) push(card, ownerId);
        }
      }
    } else if (SCOPE_TO_ZONE[scope]) {
      const zoneKey = SCOPE_TO_ZONE[scope];
      for (const [ownerId, player] of playerEntries) {
        for (const card of toCardArray(player?.[zoneKey])) push(card, ownerId);
      }
    } else if (scope !== AST_SCOPES.BATTLE) {
      return null;
    }
  }
  return matches;
}

function evaluateSingleCondition(condition, state, mySessionId, sourceCard, extra = {}) {
  if (!condition || !condition.condition_type) return true;
  const type = String(condition.condition_type).toLowerCase();
  const operator = condition.operator;

  if (type === "phase_check") {
    const req = String(condition.phase || condition.value || "").toLowerCase();
    const cur = String(state?.currentPhase || "").toLowerCase();
    return !req || !cur || req === cur;
  }

  if (type === "is_turn_of") {
    const who = String(condition.value || condition.zone_owner || "").toLowerCase();
    if (!state?.activePlayer || !mySessionId) return true;
    if (who === AST_ZONE_OWNERS.CONTROLLER || who === "self" || who === "you") {
      return state.activePlayer === mySessionId;
    }
    if (who === AST_ZONE_OWNERS.OPPONENT) {
      return state.activePlayer !== mySessionId;
    }
    return true;
  }

  if (type === "zone_check" || type === "count_comparison") {
    const selector = condition.selector;
    if (!selector || typeof selector !== "object") return true;

    // Static protection "by <source>" modifier condition
    const scopes = Array.isArray(selector.scope)
      ? selector.scope.map((s) => String(s || "").toLowerCase())
      : [];
    if (
      extra.interruptingCard &&
      selector.zone_owner === AST_ZONE_OWNERS.EITHER &&
      scopes.includes(AST_SCOPES.IN_PLAY) &&
      (!operator || operator === "==") &&
      (condition.value === 1 || condition.value === true || condition.value === undefined)
    ) {
      return matchesCardSelector(
        extra.interruptingCard,
        { ...selector, zone_owner: AST_ZONE_OWNERS.EITHER },
        mySessionId,
        sourceCard?.id || "",
      );
    }

    const matches = collectSelectorMatches(
      selector,
      state,
      sourceCard?.controllerId || mySessionId,
      sourceCard?.id || "",
    );
    if (matches === null) return true;

    const count = matches.length;
    const rawVal = condition.value;
    const targetVal =
      typeof rawVal === "number" ? rawVal : (selector.count?.fixed_value ?? 1);
    if (!operator || operator === "==") {
      if (rawVal === 0 || rawVal === false) return count === 0;
      if (typeof rawVal === "number" && rawVal > 1) return count >= rawVal;
      return count >= 1;
    }
    return compareNumbers(count, operator, targetVal);
  }

  if (type === "hand_advantage" || type === "board_advantage" || type === "redeemed_soul_advantage" || type === "lost_soul_advantage") {
    const me = getPlayer(state, mySessionId);
    const opp = getOpponent(state, mySessionId);
    if (!me || !opp) return true;
    const zoneKey =
      type === "hand_advantage"
        ? ZONES.HAND
        : type === "board_advantage"
          ? ZONES.TERRITORY
          : type === "redeemed_soul_advantage"
            ? ZONES.LAND_OF_REDEMPTION
            : ZONES.LAND_OF_BONDAGE;
    const myCount = toCardArray(me[zoneKey]).length;
    const oppCount = toCardArray(opp[zoneKey]).length;
    const diff = myCount - oppCount;
    const req = typeof condition.value === "number" ? condition.value : 1;
    if (operator) return compareNumbers(diff, operator, req);
    return myCount > oppCount;
  }

  if (type === "brigade_count") {
    const matches = collectSelectorMatches(
      condition.selector || { scope: [AST_SCOPES.TERRITORY, AST_SCOPES.BATTLE], zone_owner: AST_ZONE_OWNERS.CONTROLLER },
      state,
      mySessionId,
      sourceCard?.id || "",
    );
    if (matches === null) return true;
    const brigades = new Set();
    for (const c of matches) {
      for (const b of CombatClassifier.getBrigades(c)) brigades.add(b);
    }
    const req = typeof condition.value === "number" ? condition.value : 1;
    return compareNumbers(brigades.size, operator || ">=", req);
  }

  return true;
}

/**
 * Evaluates an AST ability's conditions against the bot's visible RoomState snapshot.
 * Optimistically returns true for hidden/private/unknown conditions so legal plays are not skipped.
 *
 * @param {Array<object>} conditions AST condition list.
 * @param {object} state RoomState snapshot.
 * @param {string} mySessionId Bot session ID.
 * @param {object | null} [sourceCard=null] Card whose conditions are being checked.
 * @param {object} [extra={}] Extra context (e.g. `interruptingCard`).
 * @returns {boolean} True when all evaluable conditions hold.
 */
export function evaluateBotAbilityConditions(
  conditions,
  state,
  mySessionId,
  sourceCard = null,
  extra = {},
) {
  if (!Array.isArray(conditions) || conditions.length === 0) return true;
  return conditions.every((cond) =>
    evaluateSingleCondition(cond, state, mySessionId, sourceCard, extra),
  );
}

function hasConditionalProtectionModifier(modifiers, modType, siSourceCard, state, mySessionId, enhCard) {
  if (!Array.isArray(modifiers) || modifiers.length === 0) return false;
  return modifiers.some((mod) => {
    if (String(mod?.modifier_type || "").toLowerCase() !== modType) return false;
    const conds = mod.condition
      ? [mod.condition]
      : Array.isArray(mod.conditions)
        ? mod.conditions
        : [];
    if (conds.length === 0) return true;
    return evaluateBotAbilityConditions(conds, state, mySessionId, siSourceCard, {
      interruptingCard: enhCard,
    });
  });
}

function resolveSiSourceContext(siItem, state, astLookup) {
  if (!siItem) {
    return {
      sourceCard: null,
      sourceAbility: null,
      allSourceAbilities: [],
      sourceAction: "",
      sideModifiers: [],
    };
  }
  const sourceCard = siItem.cardId ? findCardById(state, siItem.cardId) : null;
  const templateId = String(siItem.templateId || sourceCard?.templateId || "");
  const rawAbilityId = String(siItem.abilityId || "");
  const sourceAbility =
    (templateId || rawAbilityId) ? astLookup.getAbilityMeta(templateId, rawAbilityId) : null;
  const cardMeta = templateId ? astLookup.getCardMeta(templateId) : null;
  const allSourceAbilities = templateId
    ? astLookup.getAbilitiesForCard(sourceCard ? { ...sourceCard, templateId } : templateId, {
        includeStatic: false,
        starOnly: false,
      })
    : [];
  const activeSide = cardMeta && sourceAbility?.side ? sourceAbility.side : AST_CARD_SIDES.TOP;
  const sideModifiers = cardMeta?.sideModifiers?.[activeSide] || [];
  const firstAction = sourceAbility?.orderedSteps?.[0]?.action || siItem.actionType || "";
  return {
    sourceCard,
    sourceAbility,
    allSourceAbilities,
    sourceAction: String(firstAction || "").toLowerCase(),
    sideModifiers,
  };
}

/**
 * Pre-validates whether a candidate Enhancement can legally counter the active
 * Special Initiative removal ability before sending `moveCard`.
 *
 * @param {{
 *   enhCard: object,
 *   siItem: object | null,
 *   siProtection: { cannotBeInterrupted?: boolean, cannotBeNegated?: boolean },
 *   state: object,
 *   mySessionId: string,
 *   astLookup: import('./AstMetadataLookup.js').AstMetadataLookup
 * }} params Precheck inputs.
 * @returns {{ legal: boolean, allowedActions: Set<string> | null, reason?: string }} Legal status and allowed control actions.
 */
export function canEnhancementCounterSiSource({
  enhCard,
  siItem,
  siProtection = {},
  state,
  mySessionId,
  astLookup,
}) {
  if (!enhCard || !astLookup) {
    return { legal: true, allowedActions: null };
  }

  const abilities = astLookup.getAbilitiesForCard(enhCard, {
    includeStatic: false,
    starOnly: false,
  });
  if (abilities.length === 0) {
    // Tabletop fallback for unmodeled/mock cards without AST entries.
    return { legal: true, allowedActions: null };
  }

  const ctrlPairs = [];
  for (const ability of abilities) {
    for (const effect of ability.orderedSteps) {
      if (
        effect &&
        (effect.action === AST_ACTIONS.INTERRUPT || effect.action === AST_ACTIONS.NEGATE)
      ) {
        ctrlPairs.push({ ability, effect });
      }
    }
  }
  if (ctrlPairs.length === 0) {
    return { legal: false, allowedActions: new Set(), reason: "NO_CONTROL_ABILITY" };
  }

  const conditionMetPairs = ctrlPairs.filter(({ ability }) =>
    evaluateBotAbilityConditions(ability.conditions, state, mySessionId, enhCard),
  );
  if (conditionMetPairs.length === 0) {
    return { legal: false, allowedActions: new Set(), reason: "CONDITION_NOT_MET" };
  }

  if (!siItem) {
    return {
      legal: true,
      allowedActions: new Set(conditionMetPairs.map(({ effect }) => effect.action)),
    };
  }

  const siSource = resolveSiSourceContext(siItem, state, astLookup);
  const allowedActions = new Set();
  let lastReason = "TARGET_MISMATCH";

  for (const { ability, effect } of conditionMetPairs) {
    const action = effect.action;
    if (action === AST_ACTIONS.NEGATE && siProtection.cannotBeNegated) {
      lastReason = "CANNOT_BE_NEGATED";
      continue;
    }
    if (action === AST_ACTIONS.INTERRUPT && siProtection.cannotBeInterrupted) {
      lastReason = "CANNOT_BE_INTERRUPTED";
      continue;
    }

    const modType =
      action === AST_ACTIONS.NEGATE
        ? AST_PROTECTION_MODIFIERS.CANNOT_BE_NEGATED
        : AST_PROTECTION_MODIFIERS.CANNOT_BE_INTERRUPTED;

    if (
      hasConditionalProtectionModifier(
        siSource.sourceAbility?.modifiers,
        modType,
        siSource.sourceCard,
        state,
        mySessionId,
        enhCard,
      ) ||
      hasConditionalProtectionModifier(
        siSource.sideModifiers,
        modType,
        siSource.sourceCard,
        state,
        mySessionId,
        enhCard,
      )
    ) {
      lastReason = modType.toUpperCase();
      continue;
    }

    if (siSource.sourceCard) {
      const modCheck = AbilityModifierService.canAffectAbility({
        sourceCard: enhCard,
        sourceAbility: ability,
        targetCard: siSource.sourceCard,
        targetAbility: siSource.sourceAbility,
        actionType: action,
        allTargetAbilities: siSource.allSourceAbilities,
      });
      if (!modCheck.affected) {
        lastReason = modCheck.reason || "MODIFIER_BLOCKED";
        continue;
      }

      const isBattleInterrupt =
        action === AST_ACTIONS.INTERRUPT &&
        effect.scopes.includes(AST_SCOPES.BATTLE) &&
        WILDCARD_TARGET_TYPES.has(effect.targetType);
      const isAutoLast = effect.selectionMode === AST_SELECTION_MODES.AUTOMATIC_LAST;

      if (!isBattleInterrupt && !isAutoLast) {
        const matchesSource = matchesCardSelector(
          siSource.sourceCard,
          effect.rawTarget || {
            target_type: effect.targetType,
            alignment: effect.targetAlignment,
            zone_owner: effect.zoneOwner,
            brigade: effect.targetBrigades,
            class: effect.targetClasses,
            identifier: effect.targetIdentifiers,
          },
          mySessionId,
          enhCard.id,
        );
        if (!matchesSource) {
          lastReason = "TARGET_MISMATCH";
          continue;
        }
      }
    }

    if (siSource.sourceAction) {
      if (
        effect.abilityTargetActions.length > 0 &&
        !effect.abilityTargetActions.includes(siSource.sourceAction)
      ) {
        lastReason = "ACTION_FILTER_MISMATCH";
        continue;
      }
      if (
        effect.excludeAbilityActions.length > 0 &&
        effect.excludeAbilityActions.includes(siSource.sourceAction)
      ) {
        lastReason = "ACTION_FILTER_EXCLUDED";
        continue;
      }
    }

    allowedActions.add(action);
  }

  return allowedActions.size > 0
    ? { legal: true, allowedActions }
    : { legal: false, allowedActions, reason: lastReason };
}

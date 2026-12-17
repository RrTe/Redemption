import {
  scoreOptionalAbilityResponse,
  scoreTargetSelectionResponse,
} from "./AstPromptScorer.js";

/**
 * Builds a utility-scored response for `requestOptionalAbility` prompts.
 *
 * @param {object} [msg={}] Server prompt payload (`RequestOptionalAbilityMessage`).
 * @param {object} [context={}] Optional `{ state, sessionId, astLookup, battleTactics }` context.
 * @returns {{ itemId: string, accepted: boolean, chosenAbilityId?: string }} Response payload for `respondOptionalAbility`.
 */
export function buildOptionalAbilityResponse(msg = {}, context = {}) {
  return scoreOptionalAbilityResponse(msg, context);
}

/**
 * Builds a utility-scored response for `requestTargetSelection` prompts.
 *
 * @param {object} [msg={}] Server prompt payload (`RequestTargetSelectionMessage`).
 * @param {object} [context={}] Optional `{ state, sessionId, astLookup }` context.
 * @returns {object | null} Response payload for `selectTarget`, or null if no valid selection can be formed.
 */
export function buildTargetSelectionResponse(msg = {}, context = {}) {
  return scoreTargetSelectionResponse(msg, context);
}

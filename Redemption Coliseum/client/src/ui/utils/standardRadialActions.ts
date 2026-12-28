/**
 * @module client/src/ui/utils/standardRadialActions
 * Pure resolver for Standard-Mode radial menu action keys on Artifact cards.
 */

import { ZONES } from "../../../../shared/zones.js";
import { PHASES } from "../../../../shared/phases.js";

const ARTIFACT_TOGGLE_PHASES = new Set<string>([PHASES.PREP, PHASES.DISCARD]);

/**
 * Determines whether an Artifact card may be toggled face-down/face-up manually
 * in Standard Mode (own card in Artifact pile during own Prep/Discard phase).
 *
 * @param cardData Card state with controllerId.
 * @param currentZone Current zone of the card.
 * @param state Room state with activePlayer and currentPhase.
 * @param sessionId Local player session ID.
 * @returns True when manual face-down/face-up toggle is allowed.
 */
export function isArtifactFaceToggleAllowedInStandardMode(
  cardData: { controllerId?: string } | null | undefined,
  currentZone: string,
  state: { activePlayer?: string; currentPhase?: string } | null | undefined,
  sessionId: string,
): boolean {
  if (!cardData || !state || !sessionId) return false;
  if (currentZone !== ZONES.ARTIFACT) return false;
  if (cardData.controllerId !== sessionId) return false;
  if (state.activePlayer !== sessionId) return false;
  const phase = String(state.currentPhase || "").toLowerCase().trim();
  return ARTIFACT_TOGGLE_PHASES.has(phase);
}

/**
 * Returns the radial menu action keys for an Artifact card in Standard Mode vs. Arena Mode.
 * In Standard Mode, only `"turn"` (Face-Down / Face-Up) is exposed — `"flip"` is intentionally omitted.
 *
 * @param cardData Card state.
 * @param currentZone Current zone of the card.
 * @param state Room state.
 * @param sessionId Local player session ID.
 * @param isArena Whether Arena Mode is active.
 * @returns Ordered list of artifact radial menu action keys.
 */
export function getArtifactToggleActionKeys(
  cardData: { controllerId?: string } | null | undefined,
  currentZone: string,
  state: { activePlayer?: string; currentPhase?: string } | null | undefined,
  sessionId: string,
  isArena: boolean,
): Array<"turn" | "flip"> {
  if (isArena) {
    return ["turn", "flip"];
  }
  if (!isArtifactFaceToggleAllowedInStandardMode(cardData, currentZone, state, sessionId)) {
    return [];
  }
  return ["turn"];
}

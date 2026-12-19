/**
 * @module shared/sideResolution
 * Pure ESM side-resolution helper shared between browser client (Vite) and Node server.
 */

/**
 * Normalizes a type string for case- and whitespace-insensitive comparison.
 *
 * @param {string} val Raw type name.
 * @returns {string} Normalized lowercase string without underscores or spaces.
 */
export function normalizeTypeName(val) {
  return String(val || "")
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

/**
 * Resolves the active side index (0 = top, 1 = bottom) for a single- or dual-sided card
 * using inGameType, inGameAlignment, and isFlipped / currentSide state.
 *
 * @param {object} card Card instance or normalized card data.
 * @param {Array<object>} [sidesInput] Optional explicit array of normalized sides.
 * @param {Function} [matchesCardTypeFn] Optional hierarchical type matcher `(sideType, inGameType) => boolean`.
 * @returns {number} Active side index (defaults to 0).
 */
export function resolveActiveSideIndex(card, sidesInput, matchesCardTypeFn = null) {
  const sides = Array.isArray(sidesInput) ? sidesInput : card?.sides;
  if (!Array.isArray(sides) || sides.length <= 1) return 0;

  const inGameType = String(card?.inGameType || "").trim();
  const inGameAlign = String(card?.inGameAlignment || "").trim();
  const flipped = Boolean(
    card?.isFlipped ||
    card?.currentSide === "bottom" ||
    card?.currentSide === 1
  );

  if (inGameType || inGameAlign) {
    let bestIdx = -1;
    let bestScore = 0;

    for (let i = 0; i < sides.length; i++) {
      const side = sides[i];
      if (!side) continue;
      let score = 0;

      if (inGameType) {
        const sideType = side.Type || side.type || "";
        if (sideType && normalizeTypeName(sideType) === normalizeTypeName(inGameType)) {
          score += 4;
        } else if (sideType && typeof matchesCardTypeFn === "function" && matchesCardTypeFn(sideType, inGameType)) {
          score += 2;
        }
      }

      if (inGameAlign) {
        const sideAlign = String(side.Alignment || side.alignment || "").toLowerCase();
        if (sideAlign && sideAlign === inGameAlign.toLowerCase()) {
          score += 2;
        } else if (sideAlign && sideAlign.includes(inGameAlign.toLowerCase())) {
          score += 1;
        }
      }

      if (score > bestScore || (flipped && score > 0 && score === bestScore && i === 1)) {
        bestScore = score;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0) {
      return bestIdx;
    }
  }

  return flipped ? Math.min(1, sides.length - 1) : 0;
}

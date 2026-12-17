import {
  BOT_DIFFICULTIES,
  DEFAULT_BOT_DIFFICULTY,
} from "../../../shared/botConstants.js";
import { DIFFICULTY_PROFILE_CONFIGS } from "../config.js";

const VALID_DIFFICULTIES = new Set(Object.values(BOT_DIFFICULTIES));

function hashStringToUnitFloat(input) {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 4294967296;
}

/**
 * Resolves a validated, immutable difficulty profile with an injectable PRNG
 * and a per-session seed for stable state-recheck noise.
 *
 * @param {string | object | null | undefined} [difficultyOrProfile] Difficulty key or existing profile.
 * @param {() => number} [rng] Optional custom random generator in `[0, 1)` for deterministic tests.
 * @returns {object} Immutable difficulty profile descriptor.
 */
export function resolveDifficultyProfile(difficultyOrProfile = DEFAULT_BOT_DIFFICULTY, rng) {
  if (difficultyOrProfile && typeof difficultyOrProfile === "object" && difficultyOrProfile.id) {
    return difficultyOrProfile;
  }

  const normalized = String(difficultyOrProfile || DEFAULT_BOT_DIFFICULTY).trim().toLowerCase();
  if (!VALID_DIFFICULTIES.has(normalized)) {
    throw new Error(
      `Invalid bot difficulty '${difficultyOrProfile}'. Expected one of: ${Array.from(VALID_DIFFICULTIES).join(", ")}.`,
    );
  }

  const preset = DIFFICULTY_PROFILE_CONFIGS[normalized];
  const hasCustomRng = typeof rng === "function";
  const randomFn = hasCustomRng ? rng : Math.random;
  const matchSeed = Math.floor(randomFn() * 0x7fffffff);

  return Object.freeze({
    id: normalized,
    ...preset,
    rng: randomFn,
    hasCustomRng,
    matchSeed,
  });
}

/**
 * Samples symmetric decision noise in `[-amplitude, +amplitude]` for the given profile.
 * When `seedKey` is supplied and no custom test `rng` overrides it, noise is deterministic
 * for `(profile.matchSeed, seedKey)` so PromptRouter schedule/recheck cycles never diverge.
 *
 * @param {object | null | undefined} profile Resolved difficulty profile.
 * @param {number} amplitude Non-negative noise amplitude.
 * @param {string} [seedKey=""] State+card key stabilizing repeated evaluations of the same state.
 * @returns {number} Noise offset (always `0` when amplitude <= 0).
 */
export function sampleDifficultyNoise(profile, amplitude, seedKey = "") {
  if (!amplitude || amplitude <= 0) return 0;
  if (!profile?.hasCustomRng && seedKey) {
    const u = hashStringToUnitFloat(`${profile?.matchSeed ?? 0}:${seedKey}`);
    return (u * 2 - 1) * amplitude;
  }
  const rng = typeof profile?.rng === "function" ? profile.rng : Math.random;
  const u = Math.max(0, Math.min(1, Number(rng())));
  return (u * 2 - 1) * amplitude;
}

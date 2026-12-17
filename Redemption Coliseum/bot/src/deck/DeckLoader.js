import fs from "node:fs";
import path from "node:path";

/**
 * Normalizes raw deck JSON (either prebuilt `{ deck, meta }` or flat `{ main, reserve }`)
 * into the payload expected by GameRoom join options.
 *
 * @param {unknown} rawData Parsed JSON object from disk.
 * @param {string} [sourcePath=""] Original file path used for fallback naming and error context.
 * @returns {{ deck: { main: string[], reserve: string[] }, deckName: string, sourcePath: string }} Normalized deck bundle.
 */
export function normalizeDeckData(rawData, sourcePath = "") {
  if (!rawData || typeof rawData !== "object") {
    throw new Error(`Invalid deck payload in '${sourcePath || "memory"}': expected JSON object.`);
  }

  const container = rawData.deck && typeof rawData.deck === "object"
    ? rawData.deck
    : rawData;

  if (!Array.isArray(container.main)) {
    throw new Error(`Invalid deck in '${sourcePath || "memory"}': missing 'main' card array.`);
  }

  const main = container.main
    .map((id) => String(id ?? "").trim())
    .filter(Boolean);

  if (main.length === 0) {
    throw new Error(`Invalid deck in '${sourcePath || "memory"}': 'main' deck must not be empty.`);
  }

  const reserve = Array.isArray(container.reserve)
    ? container.reserve.map((id) => String(id ?? "").trim()).filter(Boolean)
    : [];

  const fallbackName = sourcePath
    ? path.basename(sourcePath, path.extname(sourcePath))
    : "Bot Deck";
  const deckName = String(
    rawData.meta?.name || rawData.name || fallbackName,
  ).trim() || fallbackName;

  return {
    deck: { main, reserve },
    deckName,
    sourcePath,
  };
}

/**
 * Loads and validates a deck JSON file from disk.
 *
 * @param {string} deckPath Path to the deck JSON file.
 * @returns {{ deck: { main: string[], reserve: string[] }, deckName: string, sourcePath: string }} Loaded and normalized deck data.
 */
export function loadDeckFromFile(deckPath) {
  const resolvedPath = path.resolve(deckPath);
  let rawText;
  try {
    rawText = fs.readFileSync(resolvedPath, "utf8");
  } catch (err) {
    throw new Error(`Failed to read deck file '${resolvedPath}': ${err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Failed to parse deck JSON '${resolvedPath}': ${err.message}`);
  }

  return normalizeDeckData(parsed, resolvedPath);
}

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DeckValidator } from "../../shared/DeckValidator.js";
import { normalizeBaseCardName } from "../../shared/rules/Type1DeckRules.js";
import { AST_ACTIONS } from "../../shared/astConstants.js";
import { BOT_DECK_FILES, BOT_DECK_IDS } from "../../shared/botConstants.js";
import { CARD_TYPES } from "../../shared/card-constants.js";
import { BattleCalculator } from "../../shared/BattleCalculator.js";
import {
  auditCardAstCompatibility,
  auditDeckAstCompatibility,
  loadCardCatalogAndLogic,
} from "./astDeckAudit.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DECKS_DIR = path.resolve(__dirname, "../decks");

const DECK_SIZE = 50;
const LOST_SOUL_TARGET = 7;
const CONTROL_ACTIONS = new Set([AST_ACTIONS.INTERRUPT, AST_ACTIONS.NEGATE]);
const NEW_SLICE_ACTIONS = new Set([
  AST_ACTIONS.SEARCH,
  AST_ACTIONS.PLAY,
  AST_ACTIONS.LOOK,
  AST_ACTIONS.REVEAL,
]);

const DEFAULT_SLOTS = Object.freeze({
  LOST_SOULS: 7,
  GOOD_PRIMARY_HEROES: 6,
  GOOD_SECONDARY_HEROES: 5,
  GOOD_PRIMARY_GES: 5,
  GOOD_SECONDARY_GES: 5,
  EVIL_PRIMARY_ECS: 6,
  EVIL_SECONDARY_ECS: 5,
  EVIL_PRIMARY_EES: 5,
  EVIL_SECONDARY_EES: 4,
  FORTRESSES: 1,
  SITES: 1,
});

const DECK_PRESETS = Object.freeze([
  Object.freeze({
    deckId: BOT_DECK_IDS.STARTER,
    fileName: BOT_DECK_FILES[BOT_DECK_IDS.STARTER],
    metaId: "bot-starter-ast-v3",
    name: "Bot Starter",
    goodBrigades: Object.freeze(["Blue", "Silver"]),
    evilBrigades: Object.freeze(["Black", "Gray"]),
    priorityActions: CONTROL_ACTIONS,
    prioritizeAllCards: false,
    slots: Object.freeze({
      ...DEFAULT_SLOTS,
      GOOD_PRIMARY_HEROES: 7,
      GOOD_SECONDARY_HEROES: 4,
      GOOD_PRIMARY_GES: 6,
      GOOD_SECONDARY_GES: 4,
      EVIL_PRIMARY_ECS: 7,
      EVIL_SECONDARY_ECS: 4,
    }),
  }),
  Object.freeze({
    deckId: BOT_DECK_IDS.TACTICAL,
    fileName: BOT_DECK_FILES[BOT_DECK_IDS.TACTICAL],
    metaId: "bot-tactical-ast-v2",
    name: "Bot Tactical",
    goodBrigades: Object.freeze(["Gold", "White"]),
    evilBrigades: Object.freeze(["Crimson", "Orange"]),
    priorityActions: CONTROL_ACTIONS,
    prioritizeAllCards: false,
    slots: DEFAULT_SLOTS,
  }),
  Object.freeze({
    deckId: "bot_effects_a",
    fileName: "bot_effects_a.json",
    metaId: "bot-effects-search-play-v1",
    name: "Bot Effects A (Search/Play)",
    goodBrigades: Object.freeze(["Purple", "Green"]),
    evilBrigades: Object.freeze(["Brown", "Pale Green"]),
    priorityActions: new Set([AST_ACTIONS.SEARCH, AST_ACTIONS.PLAY, AST_ACTIONS.LOOK, AST_ACTIONS.REVEAL]),
    prioritizeAllCards: true,
    slots: DEFAULT_SLOTS,
  }),
  Object.freeze({
    deckId: "bot_effects_b",
    fileName: "bot_effects_b.json",
    metaId: "bot-effects-look-reveal-v1",
    name: "Bot Effects B (Look/Reveal)",
    goodBrigades: Object.freeze(["Red", "Teal"]),
    evilBrigades: Object.freeze(["Crimson", "Black"]),
    priorityActions: new Set([AST_ACTIONS.LOOK, AST_ACTIONS.REVEAL, AST_ACTIONS.PLAY, AST_ACTIONS.SEARCH]),
    prioritizeAllCards: true,
    slots: DEFAULT_SLOTS,
  }),
]);

export {
  auditCardAstCompatibility,
  auditDeckAstCompatibility,
  loadCardCatalogAndLogic,
  DECK_PRESETS,
};

function matchesTypeAndBrigade(card, expectedType, expectedBrigade = null) {
  const types = Array.isArray(card.Type) ? card.Type : [card.Type];
  if (types.length !== 1 || types[0] !== expectedType) return false;
  if (!expectedBrigade) return true;
  const brigades = Array.isArray(card.Brigade) ? card.Brigade : [card.Brigade];
  return brigades.length === 1 && brigades[0] === expectedBrigade;
}

function getCardAstActions(cardId, cardsLogic) {
  const actions = new Set();
  const sides = Object.values(cardsLogic[cardId]?.sides || {});
  for (const side of sides) {
    for (const ability of side?.abilities || []) {
      for (const eff of ability?.effects || []) {
        const act = String(eff?.action || "").toLowerCase();
        if (act) actions.add(act);
      }
    }
  }
  return actions;
}

function selectDistinctCards(pool, count, usedIds, usedBaseNames, slotLabel, allowSameBaseName = false) {
  const picked = [];
  for (const entry of pool) {
    if (picked.length >= count) break;
    const id = String(entry.card.id);
    const baseName = normalizeBaseCardName(entry.card.Name);
    if (usedIds.has(id)) continue;
    if (!allowSameBaseName && usedBaseNames.has(baseName)) continue;
    usedIds.add(id);
    if (!allowSameBaseName) usedBaseNames.add(baseName);
    picked.push(id);
  }
  if (picked.length < count) {
    throw new Error(
      `Insufficient compatible cards for slot '${slotLabel}': needed ${count}, found ${picked.length}.`,
    );
  }
  return picked;
}

function createActionComparator(priorityActions = null) {
  return (a, b) => {
    if (priorityActions && priorityActions.size > 0) {
      const aMatch = Array.from(a.actions).some((act) => priorityActions.has(act)) ? 1 : 0;
      const bMatch = Array.from(b.actions).some((act) => priorityActions.has(act)) ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
    }
    const aAst = a.audit.mode === "ast" ? 1 : 0;
    const bAst = b.audit.mode === "ast" ? 1 : 0;
    if (aAst !== bAst) return bAst - aAst;

    const aRot = a.card.Legality === "Rotation" ? 1 : 0;
    const bRot = b.card.Legality === "Rotation" ? 1 : 0;
    if (aRot !== bRot) return bRot - aRot;

    const aStats = BattleCalculator.getCardStats(a.card);
    const bStats = BattleCalculator.getCardStats(b.card);
    const aTotal = aStats.strength + aStats.toughness;
    const bTotal = bStats.strength + bStats.toughness;
    if (aTotal !== bTotal) return bTotal - aTotal;

    return String(a.card.id).localeCompare(String(b.card.id));
  };
}

function compareSupportCards(a, b, preferAst, priorityActions = null) {
  if (priorityActions && priorityActions.size > 0) {
    const aMatch = Array.from(a.actions).some((act) => priorityActions.has(act)) ? 1 : 0;
    const bMatch = Array.from(b.actions).some((act) => priorityActions.has(act)) ? 1 : 0;
    if (aMatch !== bMatch) return bMatch - aMatch;
  }
  const key = preferAst ? "ast" : "vanilla";
  const aMatch = a.audit.mode === key ? 1 : 0;
  const bMatch = b.audit.mode === key ? 1 : 0;
  if (aMatch !== bMatch) return bMatch - aMatch;

  const aRot = a.card.Legality === "Rotation" ? 1 : 0;
  const bRot = b.card.Legality === "Rotation" ? 1 : 0;
  if (aRot !== bRot) return bRot - aRot;

  const nameCmp = String(a.card.Name).localeCompare(String(b.card.Name));
  return nameCmp !== 0 ? nameCmp : String(a.card.id).localeCompare(String(b.card.id));
}

/**
 * Builds a deterministic, Type-1-valid 50-card main deck with 100% AST compatibility.
 *
 * @param {ReturnType<typeof loadCardCatalogAndLogic>} context Loaded catalog and AST support checkers.
 * @param {object} [preset=DECK_PRESETS[0]] Brigade and slot preset configuration.
 * @returns {{ deck: { main: string[], reserve: string[] }, meta: object }} Generated deck payload.
 */
export function buildCuratedBotDeck(context, preset = DECK_PRESETS[0]) {
  const eligible = [];
  for (const card of context.cards) {
    if (card.IsToken || (Array.isArray(card.sides) && card.sides.length > 1)) continue;
    if (String(card.Legality || "").toLowerCase() === "banned" || !card.ImageFile || !card.Name) {
      continue;
    }

    const audit = auditCardAstCompatibility(card, context.cardsLogic, {
      ...context,
      checkConditions: true,
    });
    if (audit.compatible) {
      eligible.push({
        card,
        audit,
        actions: getCardAstActions(card.id, context.cardsLogic),
      });
    }
  }

  const usedIds = new Set();
  const usedBaseNames = new Set();
  const hasStats = (card) => {
    const s = BattleCalculator.getCardStats(card);
    return s.strength > 0 && s.toughness > 0;
  };
  const pickPool = (type, brigade, cmp, extra = () => true) =>
    eligible.filter((e) => matchesTypeAndBrigade(e.card, type, brigade) && extra(e)).sort(cmp);

  const [goodA, goodB] = preset.goodBrigades;
  const [evilA, evilB] = preset.evilBrigades;
  const s = preset.slots;
  const charCmp = createActionComparator(preset.prioritizeAllCards ? preset.priorityActions : null);
  const enhCmp = createActionComparator(preset.priorityActions || null);
  const fortCmp = (a, b) =>
    compareSupportCards(a, b, true, preset.prioritizeAllCards ? preset.priorityActions : null);

  const main = [
    ...selectDistinctCards(
      pickPool(CARD_TYPES.LOST_SOUL, null, (a, b) => compareSupportCards(a, b, false), (e) => e.audit.mode === "vanilla"),
      s.LOST_SOULS,
      usedIds,
      usedBaseNames,
      "Lost Souls",
      true,
    ),
    ...selectDistinctCards(pickPool(CARD_TYPES.HERO, goodA, charCmp, (e) => hasStats(e.card)), s.GOOD_PRIMARY_HEROES, usedIds, usedBaseNames, `${goodA} Heroes`),
    ...selectDistinctCards(pickPool(CARD_TYPES.HERO, goodB, charCmp, (e) => hasStats(e.card)), s.GOOD_SECONDARY_HEROES, usedIds, usedBaseNames, `${goodB} Heroes`),
    ...selectDistinctCards(pickPool(CARD_TYPES.GE, goodA, enhCmp), s.GOOD_PRIMARY_GES, usedIds, usedBaseNames, `${goodA} GEs`),
    ...selectDistinctCards(pickPool(CARD_TYPES.GE, goodB, enhCmp), s.GOOD_SECONDARY_GES, usedIds, usedBaseNames, `${goodB} GEs`),
    ...selectDistinctCards(pickPool(CARD_TYPES.EC, evilA, charCmp, (e) => hasStats(e.card)), s.EVIL_PRIMARY_ECS, usedIds, usedBaseNames, `${evilA} ECs`),
    ...selectDistinctCards(pickPool(CARD_TYPES.EC, evilB, charCmp, (e) => hasStats(e.card)), s.EVIL_SECONDARY_ECS, usedIds, usedBaseNames, `${evilB} ECs`),
    ...selectDistinctCards(pickPool(CARD_TYPES.EE, evilA, enhCmp), s.EVIL_PRIMARY_EES, usedIds, usedBaseNames, `${evilA} EEs`),
    ...selectDistinctCards(pickPool(CARD_TYPES.EE, evilB, enhCmp), s.EVIL_SECONDARY_EES, usedIds, usedBaseNames, `${evilB} EEs`),
    ...selectDistinctCards(pickPool(CARD_TYPES.FORTRESS, null, fortCmp, (e) => e.audit.mode === "ast"), s.FORTRESSES, usedIds, usedBaseNames, "Fortresses"),
    ...selectDistinctCards(pickPool(CARD_TYPES.SITE, null, (a, b) => compareSupportCards(a, b, false)), s.SITES, usedIds, usedBaseNames, "Sites"),
  ];
  const reserve = [];

  if (main.length !== DECK_SIZE || new Set(main).size !== DECK_SIZE) {
    throw new Error(`Expected ${DECK_SIZE} unique cards in main deck, got ${main.length}.`);
  }

  const validation = DeckValidator.validate(main, reserve, "type_1");
  if (!validation.isValid || validation.lostSouls.current !== LOST_SOUL_TARGET) {
    throw new Error(
      `Generated bot deck '${preset.deckId}' failed Type 1 validation: ${DeckValidator.getRuleViolationMessages(validation).join("; ")}`,
    );
  }

  const audit = auditDeckAstCompatibility(main, { ...context, checkConditions: true });
  if (!audit.allCompatible) {
    throw new Error(`Generated bot deck '${preset.deckId}' failed AST audit: ${JSON.stringify(audit.incompatibleCards)}`);
  }

  const actionCounts = {};
  for (const id of main) {
    for (const act of getCardAstActions(id, context.cardsLogic)) {
      if (CONTROL_ACTIONS.has(act) || NEW_SLICE_ACTIONS.has(act)) {
        actionCounts[act] = (actionCounts[act] || 0) + 1;
      }
    }
  }

  return {
    deck: { main, reserve },
    meta: {
      id: preset.metaId,
      name: preset.name,
      format: "type_1",
      formatVersion: "1.0",
      category: "Bot",
      isValid: true,
      validationErrors: [],
      cardCount: { main: main.length, reserve: reserve.length },
      brigades: [...preset.goodBrigades, ...preset.evilBrigades],
      astCompliant: true,
      astSummary: {
        astCards: audit.astCount,
        vanillaCards: audit.vanillaCount,
        actionCounts,
      },
      generatedBy: "bot/scripts/buildBotDeck.js",
    },
  };
}

function main() {
  const context = loadCardCatalogAndLogic();
  fs.mkdirSync(DECKS_DIR, { recursive: true });

  for (const preset of DECK_PRESETS) {
    const outputPath = path.join(DECKS_DIR, preset.fileName);
    const deckPayload = buildCuratedBotDeck(context, preset);
    fs.writeFileSync(outputPath, `${JSON.stringify(deckPayload, null, 2)}\n`, "utf8");
    const countsStr = Object.entries(deckPayload.meta.astSummary.actionCounts)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    console.log(
      `[buildBotDeck] Wrote ${preset.fileName} (${deckPayload.meta.cardCount.main}m, AST=${deckPayload.meta.astSummary.astCards}, Vanilla=${deckPayload.meta.astSummary.vanillaCards}${countsStr ? `, ${countsStr}` : ""}).`,
    );
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main();
}

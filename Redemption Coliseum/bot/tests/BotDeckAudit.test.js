import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG } from "../src/config.js";
import { loadDeckFromFile } from "../src/deck/DeckLoader.js";
import {
  DECK_PRESETS,
  auditDeckAstCompatibility,
  loadCardCatalogAndLogic,
} from "../scripts/buildBotDeck.js";
import { DeckValidator } from "../../shared/DeckValidator.js";
import { CardRepository } from "../../shared/CardRepository.js";
import { CARD_TYPES } from "../../shared/card-constants.js";
import { BOT_DECK_FILES, BOT_DECK_IDS } from "../../shared/botConstants.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DECKS_DIR = path.resolve(__dirname, "../decks");
const GOOD_ALLOWED_BRIGADES = new Set(["Blue", "Silver"]);
const EVIL_ALLOWED_BRIGADES = new Set(["Black", "Gray"]);

test("bot_starter.json is Type-1 valid with 50 main cards, 7 Lost Souls, and cohesive brigades", () => {
  loadCardCatalogAndLogic();
  const { deck, deckName } = loadDeckFromFile(DEFAULT_CONFIG.deckPath);

  assert.equal(deckName, "Bot Starter");
  assert.equal(deck.main.length, 50);
  assert.equal(deck.reserve.length, 0);
  assert.equal(new Set(deck.main).size, 50);

  const validation = DeckValidator.validate(deck.main, deck.reserve, "type_1");
  assert.equal(
    validation.isValid,
    true,
    `Expected Type-1 valid deck, got: ${DeckValidator.getRuleViolationMessages(validation).join("; ")}`,
  );
  assert.equal(validation.lostSouls.current, 7);
  assert.equal(validation.dominants.isValid, true);

  let heroCount = 0;
  let geCount = 0;
  let ecCount = 0;
  let eeCount = 0;
  let supportCount = 0;

  for (const id of deck.main) {
    const card = CardRepository.getById(id);
    assert.ok(card, `Card ID '${id}' must resolve in CardRepository`);
    const type = (card.Type || [])[0];
    const brigades = card.Brigade || [];

    if (type === CARD_TYPES.HERO) {
      heroCount += 1;
      assert.ok(
        brigades.some((b) => GOOD_ALLOWED_BRIGADES.has(b)),
        `Hero '${card.Name}' brigade ${brigades.join("/")} outside Blue/Silver`,
      );
    } else if (type === CARD_TYPES.GE) {
      geCount += 1;
      assert.ok(
        brigades.some((b) => GOOD_ALLOWED_BRIGADES.has(b)),
        `GE '${card.Name}' brigade ${brigades.join("/")} outside Blue/Silver`,
      );
    } else if (type === CARD_TYPES.EC) {
      ecCount += 1;
      assert.ok(
        brigades.some((b) => EVIL_ALLOWED_BRIGADES.has(b)),
        `EC '${card.Name}' brigade ${brigades.join("/")} outside Black/Gray`,
      );
    } else if (type === CARD_TYPES.EE) {
      eeCount += 1;
      assert.ok(
        brigades.some((b) => EVIL_ALLOWED_BRIGADES.has(b)),
        `EE '${card.Name}' brigade ${brigades.join("/")} outside Black/Gray`,
      );
    } else if (type === CARD_TYPES.FORTRESS || type === CARD_TYPES.SITE) {
      supportCount += 1;
    }
  }

  assert.equal(heroCount, 11);
  assert.equal(geCount, 10);
  assert.equal(ecCount, 11);
  assert.equal(eeCount, 9);
  assert.equal(supportCount, 2);
});

test("bot_starter.json is 100% AST-compatible against server AstEffectRunner with zero tabletop fallbacks", () => {
  const catalog = loadCardCatalogAndLogic();
  const { deck } = loadDeckFromFile(DEFAULT_CONFIG.deckPath);

  const audit = auditDeckAstCompatibility(deck.main, {
    ...catalog,
    checkConditions: true,
  });

  assert.equal(audit.totalCards, 50);
  assert.deepEqual(audit.missingCardIds, []);
  assert.deepEqual(audit.incompatibleCards, []);
  assert.equal(audit.allCompatible, true);
  assert.ok(audit.astCount > 0, "Curated deck should exercise implemented AST cards");
});

test("all curated and effects-showcase bot decks (DECK_PRESETS) pass Type-1 rules and 100% AST audit", () => {
  const catalog = loadCardCatalogAndLogic();

  for (const preset of DECK_PRESETS) {
    const deckPath = path.join(DECKS_DIR, preset.fileName);
    const { deck } = loadDeckFromFile(deckPath);
    assert.equal(deck.main.length, 50, `${preset.deckId} must have 50 main cards`);

    const validation = DeckValidator.validate(deck.main, deck.reserve, "type_1");
    assert.equal(
      validation.isValid,
      true,
      `${preset.deckId} failed Type-1 validation: ${DeckValidator.getRuleViolationMessages(validation).join("; ")}`,
    );
    assert.equal(validation.lostSouls.current, 7, `${preset.deckId} must have exact 7 Lost Souls`);

    const audit = auditDeckAstCompatibility(deck.main, {
      ...catalog,
      checkConditions: true,
    });
    assert.deepEqual(audit.missingCardIds, [], `${preset.deckId} has missing card IDs`);
    assert.deepEqual(audit.incompatibleCards, [], `${preset.deckId} has incompatible AST cards`);
    assert.equal(audit.allCompatible, true, `${preset.deckId} must be 100% AST-compatible`);
  }
});

test("stress test and tournament Rotation bot decks pass Type-1, legality, and AST checks", () => {
  const catalog = loadCardCatalogAndLogic();

  const stressAndMetaSpecs = [
    {
      deckId: BOT_DECK_IDS.STRESS_COVENANT_CONVERT,
      expectedReserve: 0,
      requireFullAstCompat: false,
      requireRotation: false,
    },
    {
      deckId: BOT_DECK_IDS.STRESS_TRIGGER_ARTIFACT,
      expectedReserve: 0,
      requireFullAstCompat: true,
      requireRotation: false,
    },
    {
      deckId: BOT_DECK_IDS.TOURNAMENT_META,
      expectedReserve: 10,
      requireFullAstCompat: true,
      requireRotation: true,
    },
  ];

  for (const spec of stressAndMetaSpecs) {
    const fileName = BOT_DECK_FILES[spec.deckId];
    assert.ok(fileName, `Deck ID '${spec.deckId}' must be registered in BOT_DECK_FILES`);

    const deckPath = path.join(DECKS_DIR, fileName);
    const { deck } = loadDeckFromFile(deckPath);
    assert.equal(deck.main.length, 50, `${spec.deckId} must have 50 main cards`);
    assert.equal(deck.reserve.length, spec.expectedReserve, `${spec.deckId} reserve count mismatch`);

    const validation = DeckValidator.validate(deck.main, deck.reserve, "type_1");
    assert.equal(
      validation.isValid,
      true,
      `${spec.deckId} failed Type-1 validation: ${DeckValidator.getRuleViolationMessages(validation).join("; ")}`,
    );
    assert.equal(validation.lostSouls.current, 7, `${spec.deckId} must have exact 7 Lost Souls`);

    const allIds = [...deck.main, ...deck.reserve];
    const audit = auditDeckAstCompatibility(allIds, {
      ...catalog,
      checkConditions: true,
    });
    assert.deepEqual(audit.missingCardIds, [], `${spec.deckId} has missing card IDs`);
    if (spec.requireFullAstCompat) {
      assert.deepEqual(audit.incompatibleCards, [], `${spec.deckId} has incompatible AST cards`);
      assert.equal(audit.allCompatible, true, `${spec.deckId} must be 100% AST-compatible`);
    }

    if (spec.requireRotation) {
      for (const id of allIds) {
        const card = CardRepository.getById(id);
        assert.ok(card, `${spec.deckId} card '${id}' must resolve in CardRepository`);
        assert.equal(
          card.Legality,
          "Rotation",
          `${spec.deckId} card '${card.Name}' (${id}) must be Rotation-legal, got '${card.Legality}'`,
        );
      }
    }
  }
});

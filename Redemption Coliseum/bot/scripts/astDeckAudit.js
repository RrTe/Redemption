import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "../..");

const {
  BotDeckAuditService,
  auditCardAstCompatibility,
  auditDeckAstCompatibility,
} = require(path.join(ROOT_DIR, "server", "src", "services", "BotDeckAuditService.js"));

/**
 * Loads normalized cards, AST logic definitions, and live server AST support checks
 * via the shared authoritative `BotDeckAuditService` (zero duplicated audit logic).
 *
 * @returns {{
 *   cards: Array<object>,
 *   cardsLogic: Record<string, object>,
 *   isActionSupported: (action: string) => boolean,
 *   isPassiveModifierAbility: (ability: object) => boolean,
 *   implementedConditions: Set<string>,
 *   checkConditions: boolean
 * }} Loaded card catalog and AST evaluation helpers.
 */
export function loadCardCatalogAndLogic() {
  return BotDeckAuditService.createLiveContext();
}

export { auditCardAstCompatibility, auditDeckAstCompatibility };

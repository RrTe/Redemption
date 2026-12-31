# Redemption Coliseum — Project Rules

## Scope & Context Hygiene
- These rules apply strictly to `Redemption Coliseum/` (do not modify sibling projects in parent folders unless explicitly requested).
- Keep one focused task per chat and keep changes surgical.
- Never load huge JSON data files (`shared/cards_logic.json`, `shared/carddata.json`, `shared/cards_extended*.json`) into context with file reads. Query specific entries or stats via `npm --prefix server run audit:ast` or targeted `node -e` commands.
- Never run `git commit` or `git push` without explicit user approval.
- **Concise Status Updates**: Keep intermediate progress updates during execution to 1 short sentence max (no multi-paragraph thinking aloud between tool calls); save detailed explanations for the final summary.

## Architecture & Separation of Concerns
- **Authoritative Server (`server/src/`)**: All game state, rule checks, phase/chronicle progression, targeting validation, and card mutations live server-side (`rooms/`, `commands/`, `services/`, `ast/`, `state/`). Never trust client input for rule enforcement.
- **Client (`client/src/`)**: Phaser 3 + TypeScript. Strictly separate:
  - Orchestration (`managers/`, `ui/managers/`)
  - Input & Colyseus network listeners (`ui/handlers/`, `network/`)
  - Visual rendering (`ui/renderers/`, `ui/overlays/`, `scenes/`) — zero direct network/storage/DB I/O
  - Decoupled VFX/SFX (`ui/effects/`, `managers/SoundManager.ts`)
- **Shared (`shared/`)**: Canonical constants, types, schemas, and pure rule evaluators (`zones.js`, `actions.js`, `astConstants.js`, `phases.js`, `cardHierarchy.js`, `BattleCalculator.js`, `rules/*`).
- **No Magic Numbers or Strings**: Import zones, phases, actions, AST tokens, and config keys from `shared/` or `client/src/config/` / `client/src/constants/`.
- **UI Dialog Theme & Player Strings**: New modals/dialogs must reuse the existing dark Coliseum dialog theme (dark slate `#0f172a`/`#1e293b`, gold border `#d4af37`, light/gold headings `#e9cd45`/`#f8fafc`, dark slate buttons `#1e293b`/`#334155`) and must never include rulebook page references (e.g., `REG p. ...`) in player-facing text; source all UI strings from `client/src/constants/uiStrings.ts`.
- **Cohesion & File Size**: Keep files focused around ~250–300 LOC (avoid exceeding 350 LOC unless strongly cohesive) with small, single-purpose functions and no duplicated logic.

## AST Engine & Game Rules Guardrails
- Register AST action identifiers in `shared/astConstants.js` (`AST_ACTIONS`) and handlers in `server/src/ast/AstEffectRunner.js` (`_handlers`).
- Treat `shared/cards_logic.json` as upstream card data unless explicitly asked to patch an entry; never invent undocumented AST fields.
- **Upstream AST Bug Inbox**: Whenever you encounter a confirmed AST data defect in `shared/cards_logic.json` during an audit, test, or bugfix, do NOT patch `cards_logic.json` locally. Instead, append a concise entry (`- [ ] <Card ID> | <Card Name> | Raw Text | Observed AST Defect | Expected Generic Pattern`) to `../ast_bug_inbox.md` and briefly inform the user.
- Never add card-specific ID checks or code workarounds in engine/handler code to compensate for upstream card data errors.
- Reuse shared evaluators instead of re-implementing rule logic:
  - `shared/cardHierarchy.js` (`resolveActiveSideIndex`, `matchesCardType`, `matchesTargetType`)
  - `shared/rules/ProtectionService.js`, `MovementRules.js`, `StatFilterEvaluator.js`, `GenderEvaluator.js`, `SideAttributeEvaluator.js`
  - `server/src/ast/ConditionEvaluator.js`, `TargetSelectionService.js`, `TargetCountResolver.js`
- Consult official rules via targeted searches (`Select-String` / `node -e` or bounded `read_file` slices — never read entire rulebook files): `docs/REG_PDF_11.1.0.txt` (effect glossary, Ability Activation Order, Modifiers, targeting/timing), `docs/ORDIR_PDF_7.1.0.txt` (taxonomy/attributes), and `docs/5th_Edition_Rulebook.txt`. Respect Special Initiative interruption windows, hand-size overflow, Lost Soul diversion, dual-side/dual-aligned card side resolution, and Chronicle Undo rollback (`ResolveChronicleCommand.js`).
- Do **not** add new Phaser VFX (`client/src/ui/effects/`) or sound cues (`SoundManager.ts`) unless explicitly requested.
- **Check Git History Before Refactoring Existing Mechanics**: Before modifying existing card-play, phase, or trigger flows, inspect recent `git log -p` on the affected files so existing behavior (e.g., Fortress/Site `on_put_in_play` triggers, artifact activation fallbacks) is preserved and covered by regression tests.
- **Protected Core Invariants (Never Regress)**: Any change to targeting, ability resolution, phase transitions, or room state must preserve these core contracts end-to-end:
  1. `zone_owner: "either"` on `deck` or `hand` (including `automatic_next` / `automatic_last` / `automatic_all` and `star_phase` abilities) must always prompt the controller to choose between own vs. opponent zone when both are non-empty.
  2. `selection_mode: "manual_controller"` on `opponent` `hand` or `reserve_pile` must always present the face-up selection UI to the controller (never auto-pick even when only 1 card is present).
  3. `ACTIVATE_STAR_ABILITY` / Draw-phase star sequences must strictly isolate `is_star: true` abilities and never trigger `is_star: false` abilities on the same card.
  4. `Territory`-class enhancements without persistent in-play effects must auto-discard after resolution; `City` cards prompt only `Fortress` vs. `Site` on play while retaining `City` in play.
  5. Multiplayer room state synchronization, disconnect/reconnect recovery, and Save/Load match serialization must never break when adding new `Card` or `RoomState` fields.

## Verification & Quality Gates
- **Strict Scope-Bound Verification (Quota-Saving)**:
  - **Only affected unit tests**: Run ONLY the single affected Jest test file(s) (`npm --prefix server test -- tests/<feature>.test.js`). NEVER run the entire server test suite (`--no-coverage` without file path) or `node scripts/verify.js` unless explicitly requested by the user.
  - **Client builds only when client or shared files change**: Whenever files inside `client/` or `shared/` are modified, run BOTH `npm --prefix client exec -- tsc -p client/tsconfig.json --noEmit` AND `npm --prefix client run build` (so Vite/ESM import errors in the browser bundle are caught immediately). For pure `server/` changes, skip all client checks completely.
- **Keep Existing Tests 100% Green**: Never leave failing tests behind as "pre-existing". If your changes break an existing test expectation, update that specific test file so it passes.
- Organize Jest tests by rule/mechanic class inside the matching module test file (`server/tests/<feature>.test.js`) instead of per-card or catch-all bugfix files (e.g., `playtestBugfixes.test.js`); keep at most one real card sample per mechanic class.
- Never claim checks passed without running them after the final edit. Report exact commands run and exact counts/failures observed.
- Do not leave unused imports, commented-out blocks, or dead helpers behind.

## Workflow & Planning Boundary (Auto-Triage Before Editing)
On every task start, briefly inspect scope and decide before modifying code:
1. **Execute directly (no pre-approval stop)**: Clear bug fixes, isolated UI adjustments without new network/state contracts, and single AST handlers/conditions following established patterns — implement and verify end-to-end.
2. **Clarify first (`ask_question` / interview)**: When genuine rule/design ambiguity, multiple valid approaches, or missing prerequisite systems appear, ask focused questions before coding instead of guessing.
3. **Implementation Plan for approval first**: When adding new core state/network mechanics (new `@colyseus/schema` tracking, new client-server messages, UI modals, interrupt/negate/play timing windows) or large cross-layer refactors (`shared/` + `server/` + `client/`), present a concise Implementation Plan artifact for approval before editing.

## Skill Routing
- When implementing or extending AST ability handlers, conditions, targeting, or multi-step AST effects, activate `.agents/skills/implement-effect-handler/SKILL.md`.
- When surveying AST coverage, inspecting specific `cards_logic.json` entries, or prioritizing engine vs. data gaps, activate `.agents/skills/audit-cards-logic/SKILL.md` (`npm --prefix server run audit:ast`).

# Redemption Coliseum Headless Bot (Slice 3)

External headless opponent built with `colyseus.js` for standard (`isArenaMode: false`) `GameRoom` matches.

## Prerequisites

1. Install bot dependencies from the repository root (`Redemption Coliseum/`):

```bash
npm --prefix bot install
```

2. Start the Colyseus server in a separate terminal (`ws://localhost:2567` by default):

```bash
npm --prefix server run dev
```

## Quick Start

Connect automatically (joins an open standard `GameRoom`, or creates one if none exists) using the curated 100%-AST-compatible default deck (`bot/decks/bot_starter.json`):

```bash
npm --prefix bot start
```

### Curated 100% AST Bot Deck

- Default deck: `bot/decks/bot_starter.json` (50 main cards, 0 reserve, 7 Lost Souls, Type-1 valid, Blue/Silver Good + Black/Gray Evil, zero tabletop fallbacks).
- Regenerate and audit the curated deck against `shared/cards_logic.json` and `server/src/ast/AstEffectRunner.js`:

```bash
npm --prefix bot run build:deck
```

### Slice 2 & 3 Autonomous Tactics Engine

- **AST Metadata Lookup (`AstMetadataLookup`)**: Loads `shared/cards_logic.json` once at runtime and indexes abilities, effect polarity, and static `modify_stats` modifiers by `templateId` and `abilityId` (including `__scope_` suffixes).
- **Prep Phase (own turn)**: Plays legal Heroes, Evil Characters, and supported Territory cards (`Fortress`, `Site`, `Artifact`) from `hand` to `territory` with staggered lane coordinates, preferring brigade synergy with hand Enhancements and validating via `MoveValidator.validate`.
- **Battle Phase — Rescue Attempt & Tactical Blocking**: Evaluates Rescue candidates against opponent Territory Evil Characters and ranks legal Evil Character blockers using `BattleCalculator.resolveOutcome` (preferring clean wins over Mutual Destruction, and Mutual Destruction over losses).
- **Battle Initiative & Special Initiative Lookahead (`BattleTacticsPolicy`)**: Runs a 1-ply forward simulation with `BattleCalculator` (including static `modify_stats`) for legal hand Enhancements; plays Enhancements that flip losing/tied outcomes or yield strong AST effects, avoids overkill when already winning cleanly, and counters Special Initiative strictly with REG-legal `interrupt` or `negate` Enhancements (otherwise passing cleanly).
- **Draw Phase Sequencing**: Orders activatable Star and Lost Soul cards from `availableActions` (prioritizing Draw/Search/Take/Play resource abilities before board effects and skipping harmful optional triggers).
- **AST Prompt Utility Scoring (`AstPromptScorer`)**: Evaluates `requestOptionalAbility` (including `choices` groups) and `requestTargetSelection` (targeting opponent high-value cards for removal, expendable own cards for forced costs, battle-turning allies for `band`, special-ability Lost Souls for `battle_resolution_rescue`, and `minTargets`/`maxTargets`/`canCancel` cutoffs).
- **Discard Phase (own turn)**: Discards excess cards one by one when `hand.length > MAX_HAND_SIZE`, choosing lowest-value cards and never discarding Lost Souls.
- **Anti-Loop & Clean Game-Over**: Move rejections are blocked authoritatively on `cardMoveFailed` (ignoring AST `"No valid targets."` toasts after valid moves); `Match finished!` is logged once per match and `--exit-on-game-over` (`BOT_EXIT_ON_GAME_OVER=1`) disconnects and exits cleanly with code `0`.

### Common CLI Options

- Join a specific `GameRoom` by ID:

```bash
node bot/src/index.js --room-id <ROOM_ID> --name "Bot Alpha"
```

- Always create a new standard `GameRoom` (`isArenaMode: false`) and wait for a human/client to join:

```bash
node bot/src/index.js --mode create --room-name "Bot Practice"
```

- Only join an existing open standard `GameRoom` (fail if none is open):

```bash
node bot/src/index.js --mode join
```

- Automatically disconnect and exit after `winnerId` is set (useful for headless Bot-vs.-Bot batch runs):

```bash
node bot/src/index.js --exit-on-game-over --delay 50
```

- Customize server URL, deck JSON, reaction delay, and log verbosity:

```bash
node bot/src/index.js --url ws://localhost:2567 --deck client/src/data/prebuilt-decks/Starter_L.json --delay 250 --log-level debug
```

- Show all CLI flags and environment variables:

```bash
node bot/src/index.js --help
```

## Running Unit Tests

The unit tests cover the curated deck AST/Type-1 audit (`BotDeckAudit`), `BattleTacticsPolicy`, `AstPromptScorer`, `AstMetadataLookup`, `BasicTurnPolicy`, `PhaseFsm`, `PromptRouter` (including anti-loop protection), `BotRunner` (single game-over log & `--exit-on-game-over`), `ActionScheduler`, `DeckLoader`, `ColyseusTransport` room selection, and CLI config parsing without requiring a running server:

```bash
npm --prefix bot test
```

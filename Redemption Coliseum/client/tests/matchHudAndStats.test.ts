import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { calculateLayout } from "../src/ui/layout.ts";
import { PHASES } from "../../shared/phases.js";
import {
  formatMatchClock,
  MatchStatusHUD,
} from "../src/ui/components/MatchStatusHUD.ts";
import {
  DeckStatsUpdater,
  evaluateMatchSummary,
  isOwnLocalDeckMetadata,
  type DeckStatsStorageAdapter,
} from "../src/managers/DeckStatsUpdater.ts";
import { UI_STRINGS } from "../src/constants/uiStrings.ts";
import {
  ANTIQUE_COIN_GOLD_TINT,
  ensureProceduralFirstPlayerTextures,
  getProcedural3dDieKey,
  resolveColiseumCardBackKey,
} from "../src/ui/components/FirstPlayerProceduralAssets.ts";
import type { DeckMetadata } from "../src/types/DeckMetadata.ts";

function rectsOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

function makeMockDeckMeta(overrides: Partial<DeckMetadata> = {}): DeckMetadata {
  return {
    id: "local-uuid-1",
    name: "My Prophets Deck",
    lastModified: 1700000000000,
    cardCount: { main: 50, reserve: 10 },
    formatVersion: "1.0",
    format: "type_1",
    isValid: true,
    brigades: ["Green", "Crimson"],
    cardIds: ["1", "2"],
    visuals: {
      heroCharacterCardId: null,
      evilCharacterCardId: null,
      fallbackGraphic: "assets/cards/cardback.jpg",
    },
    stats: {
      wins: { full: 2, partial: 1 },
      losses: { full: 1, partial: 0 },
      ties: 0,
    },
    category: "local",
    ...overrides,
  };
}

function makePhaserObj() {
  const obj: any = {
    x: 0,
    y: 0,
    width: 60,
    height: 20,
    scaleX: 1,
    scaleY: 1,
    visible: true,
    text: "",
    setOrigin() { return obj; },
    setDepth() { return obj; },
    setShadow() { return obj; },
    setVisible(v: boolean) { obj.visible = v; return obj; },
    setPosition(x: number, y: number) { obj.x = x; obj.y = y; return obj; },
    setSize(w: number, h: number) { obj.width = w; obj.height = h; return obj; },
    setFontSize() { return obj; },
    setScale(s: number) { obj.scaleX = s; obj.scaleY = s; return obj; },
    setText(t: string) {
      obj.text = t;
      obj.width = t.length * 7;
      return obj;
    },
    setInteractive() { return obj; },
    on() { return obj; },
    add() { return obj; },
    clear() { return obj; },
    fillStyle() { return obj; },
    fillRoundedRect() { return obj; },
    lineStyle() { return obj; },
    strokeRoundedRect() { return obj; },
    getBounds() { return { centerX: obj.x, top: obj.y, height: obj.height }; },
    destroy() {},
  };
  return obj;
}

describe("Match HUD Dynamic Positioning & Strict Local-Only DeckStatsUpdater", () => {
  beforeEach(() => {
    DeckStatsUpdater.clearRecordedMatchesForTests();
    DeckStatsUpdater.setActiveMatchDeck(null);
    (globalThis as any).window = {
      devicePixelRatio: 2,
      matchMedia: () => ({ matches: false }),
    };
  });

  describe("Dynamic Match HUD Layout (Desktop, Tablet & Mobile Landscape)", () => {
    const viewports = [
      { label: "Desktop 1920x1080", w: 1920, h: 1080 },
      { label: "Desktop 1280x800", w: 1280, h: 800 },
      { label: "Tablet 1024x768", w: 1024, h: 768 },
      { label: "Mobile Landscape 844x390", w: 844, h: 390 },
      { label: "Mobile Landscape 800x360", w: 800, h: 360 },
    ];

    for (const vp of viewports) {
      for (const phase of [PHASES.PREP, PHASES.BATTLE]) {
        it(`positions scoreBadge and matchTimer without overlap on ${vp.label} (${phase})`, () => {
          const layout = calculateLayout(vp.w, vp.h, phase);

          const phaseBarRect = {
            x: layout.phaseBar.x - layout.phaseBar.width / 2,
            y: layout.phaseBar.y - layout.phaseBar.height / 2,
            width: layout.phaseBar.width,
            height: layout.phaseBar.height,
          };
          const modeIndicatorRect = {
            x: layout.modeIndicator.x - layout.modeIndicator.size / 2,
            y: layout.modeIndicator.y - layout.modeIndicator.size / 2,
            width: layout.modeIndicator.size,
            height: layout.modeIndicator.size,
          };
          const battleHudRect = {
            x: vp.w / 2 - 280,
            y: vp.h / 2 - 22,
            width: 560,
            height: 44,
          };

          // 1. Score Badge sits cleanly between top-left opponent piles and opponentHand
          assert.equal(rectsOverlap(layout.scoreBadge, layout.opponentHand), false);
          assert.equal(rectsOverlap(layout.scoreBadge, layout.opponentDiscardPile), false);
          assert.equal(rectsOverlap(layout.scoreBadge, layout.opponentBanishPile), false);
          assert.equal(rectsOverlap(layout.scoreBadge, phaseBarRect), false);
          assert.equal(rectsOverlap(layout.scoreBadge, battleHudRect), false);
          assert.ok(layout.scoreBadge.right <= layout.opponentHand.left);

          // 2. Match Timer sits cleanly between opponentHand and modeIndicator / phaseBar
          assert.equal(rectsOverlap(layout.matchTimer, layout.opponentHand), false);
          assert.equal(rectsOverlap(layout.matchTimer, modeIndicatorRect), false);
          assert.equal(rectsOverlap(layout.matchTimer, phaseBarRect), false);
          assert.equal(rectsOverlap(layout.matchTimer, battleHudRect), false);
          assert.ok(layout.matchTimer.left >= layout.opponentHand.right);
          assert.ok(layout.matchTimer.right <= modeIndicatorRect.x);

          // 3.Desktop/Tablet score & timer sit below top Trigger-Banner (y=35, h=62 -> bottom=66)
          if (vp.h >= 600) {
            assert.ok(
              layout.scoreBadge.top > 66,
              `Expected scoreBadge.top (${layout.scoreBadge.top}) > 66 on ${vp.label}`,
            );
            assert.ok(
              layout.matchTimer.top > 66,
              `Expected matchTimer.top (${layout.matchTimer.top}) > 66 on ${vp.label}`,
            );
          }
        });
      }
    }

    it("formats MM:SS clock and attaches golden '1st' badge beside the starting player's HUD name", () => {
      assert.equal(formatMatchClock(0), "00:00");
      assert.equal(formatMatchClock(225000), "03:45");
      assert.equal(formatMatchClock(3661000), "61:01");

      const playerInfoText = makePhaserObj();
      playerInfoText.x = 16;
      playerInfoText.y = 720;
      playerInfoText.width = 110;
      playerInfoText.height = 22;

      const opponentInfoText = makePhaserObj();
      opponentInfoText.x = 1264;
      opponentInfoText.y = 5;
      opponentInfoText.width = 120;
      opponentInfoText.height = 22;

      const containers: any[] = [];
      const mockScene: any = {
        add: {
          container: () => {
            const c = makePhaserObj();
            containers.push(c);
            return c;
          },
          graphics: () => makePhaserObj(),
          text: () => makePhaserObj(),
          rectangle: () => makePhaserObj(),
        },
        time: { addEvent: () => ({ remove() {} }) },
      };

      const layout = calculateLayout(1280, 800, PHASES.PREP);
      const hud = new MatchStatusHUD(mockScene, layout, {
        playerInfoText,
        opponentInfoText,
      });
      const firstBadge = containers[2];

      const playersMap = new Map<string, any>([
        ["me", { sessionId: "me", name: "Alice", redeemedSouls: 3, land_of_redemption: [] }],
        ["opp", { sessionId: "opp", name: "Bob", redeemedSouls: 1, land_of_redemption: [] }],
      ]);

      // Before startingPlayerId is chosen -> "1st" badge hidden
      hud.updateState(
        { players: playersMap, startingPlayerId: "" } as any,
        "me",
        playersMap.get("opp"),
      );
      assert.equal(firstBadge.visible, false);

      // Local player is starting player -> "1st" badge appears right of playerInfoText
      hud.updateState(
        { players: playersMap, startingPlayerId: "me" } as any,
        "me",
        playersMap.get("opp"),
      );
      assert.equal(firstBadge.visible, true);
      assert.ok(firstBadge.x > playerInfoText.x + playerInfoText.width);

      // Opponent is starting player -> "1st" badge appears left of right-aligned opponentInfoText
      hud.updateState(
        { players: playersMap, startingPlayerId: "opp" } as any,
        "me",
        playersMap.get("opp"),
      );
      assert.equal(firstBadge.visible, true);
      assert.ok(firstBadge.x < opponentInfoText.x - opponentInfoText.width);

      hud.destroy();
    });
  });

  describe("Strict Local-Only DeckStatsUpdater & Prebuilt Read-Only Protection", () => {
    it("updates W/L/T stats ONLY for own local decks and blocks duplicate match recording", async () => {
      const store = new Map<string, DeckMetadata>();
      store.set("My Prophets Deck", makeMockDeckMeta());

      let saveCalls = 0;
      const storage: DeckStatsStorageAdapter = {
        getMetadata: async (name) => store.get(name) || null,
        saveMetadata: async (meta) => {
          saveCalls++;
          store.set(meta.name, meta);
        },
      };

      const stateFullWin: any = {
        isArenaMode: false,
        winnerId: "me",
        startingPlayerId: "me",
        matchStartedAt: 50000,
        matchDurationMs: 185000,
        gameOverSummaryJson: JSON.stringify({
          winnerId: "me",
          loserId: "opp",
          reason: "souls",
          round: 6,
          totalTurns: 11,
          durationMs: 185000,
          startingPlayerId: "me",
          startingPlayerName: "Alice",
          players: {
            me: { sessionId: "me", name: "Alice", souls: 5, turns: 6 },
            opp: { sessionId: "opp", name: "Bob", souls: 3, turns: 5 },
          },
        }),
      };

      const localDeckRef = {
        name: "My Prophets Deck",
        main: ["1"],
        reserve: [],
        sourceType: "local" as const,
        localDeckId: "local-uuid-1",
        category: "local",
      };

      const res1 = await DeckStatsUpdater.evaluateAndRecordMatch({
        roomId: "room-101",
        state: stateFullWin,
        mySessionId: "me",
        deckOverride: localDeckRef,
        storage,
      });

      assert.equal(res1.statsUpdated, true);
      assert.equal(res1.summary.outcomeKind, "win_full");
      assert.equal(saveCalls, 1);
      assert.equal(store.get("My Prophets Deck")!.stats.wins.full, 3);
      assert.equal(store.get("My Prophets Deck")!.stats.wins.partial, 1);

      // Re-invoking for the same roomId + matchStartedAt must NOT double-count
      const resDup = await DeckStatsUpdater.evaluateAndRecordMatch({
        roomId: "room-101",
        state: stateFullWin,
        mySessionId: "me",
        deckOverride: localDeckRef,
        storage,
      });
      assert.equal(resDup.statsUpdated, false);
      assert.equal(saveCalls, 1);
      assert.equal(store.get("My Prophets Deck")!.stats.wins.full, 3);

      // Partial defeat (< 5 opponent souls, e.g. early concede) increments losses.partial
      const statePartialLoss: any = {
        ...stateFullWin,
        winnerId: "opp",
        matchStartedAt: 90000,
        gameOverSummaryJson: JSON.stringify({
          winnerId: "opp",
          loserId: "me",
          reason: "concede",
          round: 3,
          totalTurns: 5,
          durationMs: 95000,
          startingPlayerId: "opp",
          startingPlayerName: "Bob",
          players: {
            me: { sessionId: "me", name: "Alice", souls: 1, turns: 2 },
            opp: { sessionId: "opp", name: "Bob", souls: 2, turns: 3 },
          },
        }),
      };

      const resLoss = await DeckStatsUpdater.evaluateAndRecordMatch({
        roomId: "room-102",
        state: statePartialLoss,
        mySessionId: "me",
        deckOverride: localDeckRef,
        storage,
      });
      assert.equal(resLoss.statsUpdated, true);
      assert.equal(resLoss.summary.outcomeKind, "loss_partial");
      assert.equal(store.get("My Prophets Deck")!.stats.losses.partial, 1);
    });

    it("strictly rejects Prebuilt Decks, Community Decks, Random Decks, Custom files, and Arena Mode", async () => {
      const prebuiltMeta = makeMockDeckMeta({
        id: "prebuilt-1",
        name: "Starter_K",
        category: "Starter",
      });
      const communityMeta = makeMockDeckMeta({
        id: "comm-1",
        name: "Top Cut Deck",
        category: "Community",
      });
      const localMeta = makeMockDeckMeta();

      assert.equal(isOwnLocalDeckMetadata(prebuiltMeta), false);
      assert.equal(isOwnLocalDeckMetadata(communityMeta), false);
      assert.equal(isOwnLocalDeckMetadata(localMeta), true);

      const store = new Map<string, DeckMetadata>([
        ["Starter_K", prebuiltMeta],
        ["Top Cut Deck", communityMeta],
        ["My Prophets Deck", localMeta],
      ]);

      let saveCalls = 0;
      const storage: DeckStatsStorageAdapter = {
        getMetadata: async (name) => store.get(name) || null,
        saveMetadata: async () => {
          saveCalls++;
        },
      };

      const standardWinState: any = {
        isArenaMode: false,
        winnerId: "me",
        startingPlayerId: "me",
        matchStartedAt: 12345,
        players: new Map([
          ["me", { sessionId: "me", name: "Alice", redeemedSouls: 5, turn: 4 }],
          ["opp", { sessionId: "opp", name: "Bob", redeemedSouls: 2, turn: 3 }],
        ]),
      };

      // 1. Prebuilt Deck (even if caller tampered sourceType to "local", DB category "Starter" blocks it!)
      for (const category of ["Starter", "Contender", "Challenger", "Champion", "Community"]) {
        store.set("ReadOnlyDeck", makeMockDeckMeta({ name: "ReadOnlyDeck", category }));
        const res = await DeckStatsUpdater.evaluateAndRecordMatch({
          roomId: `room-${category}`,
          state: standardWinState,
          mySessionId: "me",
          deckOverride: {
            name: "ReadOnlyDeck",
            main: ["1"],
            reserve: [],
            sourceType: "local",
            category: "local",
          },
          storage,
        });
        assert.equal(res.statsUpdated, false, `Expected ${category} deck to remain strictly read-only`);
      }

      // 2. Prebuilt provenance directly
      const resPrebuilt = await DeckStatsUpdater.evaluateAndRecordMatch({
        roomId: "room-prebuilt",
        state: standardWinState,
        mySessionId: "me",
        deckOverride: { name: "Starter_K", main: ["1"], reserve: [], sourceType: "prebuilt" },
        storage,
      });
      assert.equal(resPrebuilt.statsUpdated, false);

      // 3. Random Deck & Custom uploaded Lobby file
      const resRandom = await DeckStatsUpdater.evaluateAndRecordMatch({
        roomId: "room-random",
        state: standardWinState,
        mySessionId: "me",
        deckOverride: { main: [], reserve: [], sourceType: "random" },
        storage,
      });
      assert.equal(resRandom.statsUpdated, false);

      const resCustom = await DeckStatsUpdater.evaluateAndRecordMatch({
        roomId: "room-custom",
        state: standardWinState,
        mySessionId: "me",
        deckOverride: { name: "My Prophets Deck", main: ["1"], reserve: [], sourceType: "custom" },
        storage,
      });
      assert.equal(resCustom.statsUpdated, false);

      // 4. Arena Mode with an own local deck -> must NOT update stats
      const resArena = await DeckStatsUpdater.evaluateAndRecordMatch({
        roomId: "room-arena",
        state: { ...standardWinState, isArenaMode: true },
        mySessionId: "me",
        deckOverride: { name: "My Prophets Deck", main: ["1"], reserve: [], sourceType: "local" },
        storage,
      });
      assert.equal(resArena.statsUpdated, false);

      assert.equal(saveCalls, 0, "Zero storage writes allowed for non-local or Arena matches");
      assert.equal(evaluateMatchSummary({ ...standardWinState, winnerId: "draw" }, "me").outcomeKind, "tie");
    });
  });

  describe("Interactive First-Player UI Strings & Procedural 3D / Cardback Assets", () => {
    it("exposes clean full method names for Settings and interactive prompts in UI_STRINGS", () => {
      assert.deepEqual(UI_STRINGS.SETTINGS.FIRST_PLAYER_METHODS, {
        dice: "Dice Roll",
        coin: "Coin Flip",
        rps: "Rock-Paper-Scissors",
        rarity_draw: "Rarity Draw",
      });
      assert.equal(UI_STRINGS.FIRST_PLAYER.RPS_TIE_PROMPT, "Tie! Choose again");
      assert.ok(UI_STRINGS.FIRST_PLAYER.RARITY_PICK_YOUR_CARD.includes("4"));
      assert.ok(UI_STRINGS.FIRST_PLAYER.COIN_PICK_PROMPT.length > 0);
      assert.equal(ANTIQUE_COIN_GOLD_TINT, 0xffd269);
    });

    it("resolves real Coliseum 'card-back' texture key and generates procedural 3D dice & scissors textures", () => {
      const generatedKeys = new Set<string>();
      const makeMockGfx = () => ({
        fillStyle() { return this; },
        fillRoundedRect() { return this; },
        lineStyle() { return this; },
        strokeRoundedRect() { return this; },
        fillCircle() { return this; },
        strokeCircle() { return this; },
        lineBetween() { return this; },
        fillPoints() { return this; },
        strokePoints() { return this; },
        generateTexture(key: string) {
          generatedKeys.add(key);
        },
        destroy() {},
      });

      const gameSceneStub: any = {
        textures: {
          exists: (k: string) => k === "card-back" || generatedKeys.has(k),
        },
        make: {
          graphics: () => makeMockGfx(),
        },
      };

      assert.equal(resolveColiseumCardBackKey(gameSceneStub), "card-back");
      ensureProceduralFirstPlayerTextures(gameSceneStub);
      for (let face = 1; face <= 6; face++) {
        assert.equal(generatedKeys.has(`dice_3d_${face}`), true);
        assert.equal(getProcedural3dDieKey(gameSceneStub, face), `dice_3d_${face}`);
      }
      assert.equal(generatedKeys.has("rps_scissors"), true);

      const editorSceneStub: any = {
        textures: {
          exists: (k: string) => k === "cardback",
        },
      };
      assert.equal(resolveColiseumCardBackKey(editorSceneStub), "cardback");
    });
  });
});

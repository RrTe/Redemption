import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { LobbyUIManager, LOBBY_LAYOUT_CONSTANTS } from "../src/ui/managers/LobbyUIManager.ts";
import { ViewportManager } from "../src/ui/managers/ViewportManager.ts";
import { UI_STRINGS } from "../src/constants/uiStrings.ts";

function makeDisplayObj(name = "") {
  const data = new Map<string, any>();
  const children = new Map<string, any>();
  const obj: any = {
    name,
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    active: true,
    visible: true,
    fontSize: 24,
    setOrigin() { return obj; },
    setTint() { return obj; },
    setDropShadow() { return obj; },
    setAlpha() { return obj; },
    setPosition(x: number, y: number) { obj.x = x; obj.y = y; return obj; },
    setScale(s: number) { obj.scaleX = s; obj.scaleY = s; return obj; },
    setFontSize(sz: number) { obj.fontSize = sz; return obj; },
    setText(t: string) { obj.text = t; return obj; },
    setVisible(v: boolean) { obj.visible = v; return obj; },
    setInteractive() { return obj; },
    setMask() { return obj; },
    setDepth() { return obj; },
    setSize(w?: number, h?: number) { obj.width = w; obj.height = h; return obj; },
    setDisplaySize(w?: number, h?: number) { obj.displayWidth = w; obj.displayHeight = h; return obj; },
    setName(n: string) { obj.name = n; return obj; },
    setData(k: string, v: any) { data.set(k, v); return obj; },
    getData(k: string) { return data.get(k); },
    on() { return obj; },
    removeAll() { children.clear(); return obj; },
    each() { return obj; },
    add(child: any) {
      const arr = Array.isArray(child) ? child : [child];
      for (const c of arr) if (c?.name) children.set(c.name, c);
      return obj;
    },
    getByName(n: string) { return children.get(n); },
    clear() {
      obj.__rects = [];
      return obj;
    },
    fillStyle() { return obj; },
    fillRect() { return obj; },
    fillCircle() { return obj; },
    fillRoundedRect(x: number, y: number, w: number, h: number) {
      if (!obj.__rects) obj.__rects = [];
      obj.__rects.push({ x, y, w, h });
      return obj;
    },
    lineStyle() { return obj; },
    strokeCircle() { return obj; },
    strokeRoundedRect() { return obj; },
    beginPath() { return obj; },
    moveTo(_x: number, y: number) { obj.__lastLineY = y; return obj; },
    lineTo() { return obj; },
    strokePath() { return obj; },
    createGeometryMask() { return {}; },
    destroy() {},
  };
  return obj;
}

function createLobbyUI(width: number, height: number, isTouch: boolean, dpr = 1) {
  (globalThis as any).window = {
    devicePixelRatio: dpr,
    matchMedia: () => ({ matches: isTouch }),
  };

  const textStyles: any[] = [];
  const scene: any = {
    scale: { width, height, gameSize: { width, height } },
    add: {
      image: () => makeDisplayObj(),
      bitmapText: (_x: number, _y: number, _font: string, _t: string, size?: number) => {
        const obj = makeDisplayObj();
        if (size) obj.fontSize = size;
        return obj;
      },
      text: (_x: number, _y: number, _t: string, style?: any) => {
        if (style) textStyles.push(style);
        const obj = makeDisplayObj();
        obj.x = _x;
        obj.y = _y;
        return obj;
      },
      container: () => makeDisplayObj(),
      graphics: () => makeDisplayObj(),
      existing: (o: any) => o,
    },
    tweens: { killTweensOf() {}, add() {} },
    scene: { pause() {}, launch() {}, start() {} },
    events: { emit() {} },
  };
  const soundManager: any = { playSound() {} };
  const ui = new LobbyUIManager(scene, soundManager);
  ui.create();
  ui.createButtons({
    onCreate() {},
    onSinglePlayer() {},
    onSelectBotDeck() {},
    onSelectBotDeckPreset() {},
    onSelectCustomBotDeck() {},
    onClearBotDeck() {},
    onSelectDeck() {},
    onLoad() {},
    onReconnect() {},
    onClearSession() {},
  });
  ui.reconnectBtn.setVisible(false);
  return Object.assign(ui, { __textStyles: textStyles });
}

describe("LobbyUIManager 2-Column Mobile Layout & Desktop Regression", () => {
  beforeEach(() => {
    (globalThis as any).window = {
      matchMedia: () => ({ matches: false }),
    };
  });

  it("detects 2-column mode for landscape phones and high-DPI touch landscape, while preserving desktop and portrait", () => {
    (globalThis as any).window = { matchMedia: () => ({ matches: false }) };
    assert.equal(LobbyUIManager.isTwoColumnLayout(1280, 800), false);
    assert.equal(LobbyUIManager.isTwoColumnLayout(1920, 1080), false);
    assert.equal(LobbyUIManager.isTwoColumnLayout(844, 390), true);

    (globalThis as any).window = { matchMedia: () => ({ matches: true }) };
    assert.equal(LobbyUIManager.isTwoColumnLayout(390, 844), false);
    assert.equal(LobbyUIManager.isTwoColumnLayout(768, 1024), false);
    assert.equal(LobbyUIManager.isTwoColumnLayout(844, 390), true);
    assert.equal(LobbyUIManager.isTwoColumnLayout(1280, 720), true);
  });

  it("places main buttons left and single-player + room list right in 2-column landscape without bottom overflow", () => {
    const width = 800;
    const height = 360;
    const ui = createLobbyUI(width, height, true, 3);
    ui.resize(width, height);

    const centerX = width / 2;
    const expectedScale = LobbyUIManager.computeUiScale(width, height, true);
    const rightX = ui.singlePlayerHeader.x;
    const panelRects = (ui.columnPanels as any).__rects as Array<{ x: number; y: number; w: number; h: number }>;
    assert.equal(panelRects.length, 2, "Expected 2 dark column panels when 0 open games");
    const leftPanel = panelRects[0];
    const rightPanel = panelRects[1];
    assert.equal(leftPanel.w, rightPanel.w, "All active panels share identical panelWidth");
    assert.equal(leftPanel.y, rightPanel.y, "All active panels share identical top edge");
    assert.equal(leftPanel.h, rightPanel.h, "All active panels share identical height");

    // Symmetrical Header Row:
    // Left [leftPanel.x .. leftPanel.x + leftPanel.w]: Your Name flush left, playerNameInput flush right
    // Right: Your Deck button centered on rightX with exact contentWidth
    assert.equal(ui.deckSelectBtn.y, ui.nameLabel.y, "Your Deck button shares header row with Your Name");
    assert.ok(Math.abs(ui.nameLabel.x - leftPanel.x) < 0.5, "Your Name left edge is flush with left Multiplayer panel border");
    assert.equal(ui.deckSelectBtn.x, rightX, "Your Deck is centered directly above Single Player (rightX)");
    assert.equal((ui.deckSelectBtn as any).width, LOBBY_LAYOUT_CONSTANTS.CONTENT_WIDTH);

    const inputPlacement = ui.getHeaderInputPlacement();
    const panelRight = leftPanel.x + leftPanel.w;
    assert.ok(inputPlacement.left > ui.nameLabel.x, "Player name input sits cleanly to the right of Your Name");
    assert.ok(
      Math.abs(inputPlacement.right - panelRight) < 0.01,
      `Player name input right edge (${inputPlacement.right}) must match panelRight (${panelRight})`,
    );
    assert.ok(
      Math.abs((inputPlacement.left + inputPlacement.width) - panelRight) < 0.01,
      "Native unscaled CSS box right edge matches panelRight exactly",
    );
    assert.ok(inputPlacement.right < centerX, "Center header area stays completely free and calm");

    // Horizontal divider sits at exact vertical midpoint between header bottom and panel top (never overlaps panel!)
    const dividerY = (ui.sectionDivider as any).__lastLineY as number;
    const headerBottomY = ui.deckSelectBtn.y + 25 * expectedScale;
    const gapAboveDivider = dividerY - headerBottomY;
    const gapBelowDivider = leftPanel.y - dividerY;
    assert.ok(gapAboveDivider > 6, "Clean positive gap above divider");
    assert.ok(Math.abs(gapAboveDivider - gapBelowDivider) < 0.5, "Divider is centered symmetrically between header and panels");

    const subtitleBottom = ui.subtitleText.y + ui.subtitleText.fontSize / 2;
    const headerRowTop = ui.deckSelectBtn.y - 25 * expectedScale;
    assert.ok(subtitleBottom < headerRowTop, `Lobby subtitle (${subtitleBottom}) overlaps header row (${headerRowTop})`);

    // Single Source of Truth: ALL primary buttons & segmented toggle bars share exact CONTENT_WIDTH (300)
    const contentW = LOBBY_LAYOUT_CONSTANTS.CONTENT_WIDTH;
    assert.equal((ui.reconnectBtn as any).width, contentW);
    assert.equal((ui.createBtn as any).width, contentW);
    assert.equal((ui.loadGameBtn as any).width, contentW);
    assert.equal((ui.singlePlayerBtn as any).width, contentW);
    assert.equal((ui.botDeckSelectBtn as any).width, contentW);
    assert.equal((ui.modeToggle as any).totalWidth, contentW);
    assert.equal((ui.difficultySelector as any).totalWidth, contentW);
    assert.equal(ui.createBtn.x, ui.multiplayerHeader.x);
    assert.equal((ui.modeToggle as any).x, ui.multiplayerHeader.x);
    assert.equal(ui.loadGameBtn.x, ui.multiplayerHeader.x);

    // Symmetrical 3-row rhythm across Multiplayer and Single Player panels:
    // Row 1: Create New Game === Start Game
    // Row 2: Standard|Arena === Easy|Normal|Hard
    // Row 3: Load Game === Bot Deck
    assert.equal(ui.createBtn.y, ui.singlePlayerBtn.y, "Row 1 aligned");
    assert.equal((ui.modeToggle as any).y, (ui.difficultySelector as any).y, "Row 2 aligned");
    assert.equal(ui.loadGameBtn.y, ui.botDeckSelectBtn.y, "Row 3 aligned");

    // Right column: single player group + open games list
    assert.ok(ui.singlePlayerHeader.x > centerX, "singlePlayerHeader should be in right column");
    assert.ok(ui.singlePlayerBtn.x > centerX, "singlePlayerBtn should be in right column");
    assert.ok(ui.botDeckSelectBtn.x > centerX, "botDeckSelectBtn should be in right column");
    assert.ok(ui.listContainer.x > centerX, "listContainer should be in right column");

    // Nothing overflows past statusText or viewport bottom
    assert.ok(ui.loadGameBtn.y < ui.statusText.y, "left column stays above statusText");
    assert.ok(ui.botDeckSelectBtn.y < ui.statusText.y, "single player group stays above statusText");
    assert.ok(ui.listContainer.y < ui.statusText.y, "room list starts above statusText");
    assert.ok(ui.statusText.y < height, "statusText stays inside viewport");
    assert.equal(ui.statusText.y, ui.legalBtn.y, "statusText aligns on the bottom footer line with legalBtn/privacyBtn in mobile landscape");
    assert.equal(ui.debugText.y, height - 6, "debugText tucks cleanly into bottom-right corner in mobile landscape");
    assert.ok(ui.debugText.scaleX < 1, "debugText is scaled down slightly in mobile landscape to clear Single Player panel");

    // Consistent & legible uiScale applied in 2-column mode
    assert.ok(expectedScale >= 0.65, `expected legible uiScale >= 0.65, got ${expectedScale}`);
    assert.equal(ui.createBtn.scaleX, expectedScale);
    assert.equal(ui.singlePlayerBtn.scaleX, expectedScale);

    // Unified column headers & exact Y alignment of first interactive buttons with generous gap
    assert.equal(ui.multiplayerHeader.fontSize, ui.singlePlayerHeader.fontSize);
    assert.equal(ui.multiplayerHeader.y, ui.singlePlayerHeader.y);
    assert.equal(ui.createBtn.y, ui.singlePlayerBtn.y);
    assert.ok(
      ui.createBtn.y - ui.multiplayerHeader.y >= 48 * expectedScale,
      "Expected generous vertical spacing between header and first button row",
    );
    assert.equal(UI_STRINGS.SINGLE_PLAYER.BTN_LABEL, "Start Game");
    assert.equal((ui as any).singlePlayerExperimentalLabel, undefined);

    // Single Player buttons match full PANEL_CONTENT_WIDTH (300x50)
    assert.equal((ui.botDeckSelectBtn as any).width, (ui.singlePlayerBtn as any).width);
    assert.equal((ui.botDeckSelectBtn as any).height, (ui.singlePlayerBtn as any).height);

    // Unified 3-row vertical grid already verified above
    assert.equal(ui.botDeckSelectBtn.scaleX, expectedScale);
    assert.equal(ui.statusText.scaleX, expectedScale);
    assert.equal(ui.listContainer.scaleX, expectedScale);
    assert.equal(ui.rotateHintBanner.visible, false);

    // High-DPI text resolution is capped at 2 on DPR=3 displays
    assert.equal(ViewportManager.getTextResolution(), 2);
    assert.ok(ui.__textStyles.length > 0 && ui.__textStyles.every((s: any) => s.resolution === 2));
  });

  it("switches dynamically from 2 columns (0 open games) to 3 columns (centered open games list) and aligns all column headers & first items", () => {
    const width = 844;
    const height = 390;
    const ui = createLobbyUI(width, height, true, 3);
    ui.resize(width, height);

    const centerX = width / 2;
    const twoColLeftX = ui.createBtn.x;
    const twoColRightX = ui.singlePlayerBtn.x;
    assert.equal(ui.openGamesHeader.visible, false);

    // Add 2 open games -> switches to 3-column layout with centered listContainer
    ui.updateRoomList(
      [
        { roomId: "r1", clients: 1, maxClients: 2, metadata: { name: "Hero 474's Game" } } as any,
        { roomId: "r2", clients: 1, maxClients: 2, metadata: { name: "Arena Match" } } as any,
      ],
      () => {},
    );

    assert.equal(ui.openGamesHeader.visible, true);
    assert.equal(ui.listContainer.x, centerX, "Open games list must be centered in 3-column mode");
    assert.ok(ui.createBtn.x < twoColLeftX, "Left column shifts outward to make room for center list");
    assert.ok(ui.singlePlayerBtn.x > twoColRightX, "Right column shifts outward to make room for center list");

    // Exact Y alignment across all three columns (headers and first interactive items)
    assert.equal(ui.multiplayerHeader.y, ui.openGamesHeader.y);
    assert.equal(ui.openGamesHeader.y, ui.singlePlayerHeader.y);
    assert.equal(ui.createBtn.y, ui.listContainer.y);
    assert.equal(ui.listContainer.y, ui.singlePlayerBtn.y);
    assert.ok(ui.listContainer.y < ui.statusText.y, "Centered room list starts cleanly above statusText");

    // Remove all open games -> returns automatically to 2-column layout
    ui.updateRoomList([], () => {});
    assert.equal(ui.openGamesHeader.visible, false);
    assert.equal(ui.createBtn.x, twoColLeftX);
    assert.equal(ui.singlePlayerBtn.x, twoColRightX);
  });

  it("fits title and footer cleanly in narrow mobile portrait and toggles rotate hint on orientation change", () => {
    const width = 390;
    const height = 844;
    const ui = createLobbyUI(width, height, true, 3);
    (ui.titleText as any).width = 500;
    ui.resize(width, height);

    // Title fits within 90% of narrow portrait viewport
    assert.ok((ui.titleText as any).width * ui.titleText.scaleX <= width * 0.9 + 0.01);

    // Footer elements are stacked cleanly without overlapping
    assert.ok(ui.statusText.y < ui.debugText.y, "statusText should be above debugText");
    assert.ok(ui.debugText.y < ui.legalBtn.y, "debugText should be above legalBtn");
    assert.ok(ui.privacyBtn.x > ui.legalBtn.x, "privacyBtn should be to the right of legalBtn");

    // Subtle rotate hint is visible in touch mobile portrait and hides in landscape
    assert.equal(ui.rotateHintBanner.visible, true);
    ui.resize(844, 390);
    assert.equal(ui.rotateHintBanner.visible, false);
  });

  it("applies clean multi-column structure on wide Desktop and preserves 1-column stacked layout on Portrait Tablet", () => {
    const width = 1280;
    const height = 800;
    const ui = createLobbyUI(width, height, false, 1);
    ui.resize(width, height);

    // Desktop (>= 900px) uses fixed compact 4-row grid (no stretching of Single Player items!)
    ui.reconnectBtn.setVisible(true);
    ui.resize(width, height);
    assert.ok(ui.createBtn.x < width / 2);
    assert.ok(ui.singlePlayerBtn.x > width / 2);
    assert.equal(ui.multiplayerHeader.y, ui.singlePlayerHeader.y);

    // Exact 4-row alignment when Reconnect is active (Row 4 right stays empty, Single Player is NOT stretched!)
    assert.equal(ui.singlePlayerBtn.y, ui.reconnectBtn.y, "Row 1: Start Game === Reconnect to Game");
    assert.equal((ui.difficultySelector as any).y, ui.createBtn.y, "Row 2: Difficulty === Create New Game");
    assert.equal(ui.botDeckSelectBtn.y, (ui.modeToggle as any).y, "Row 3: Bot Deck === Standard|Arena Toggle");
    assert.ok(ui.loadGameBtn.y > ui.botDeckSelectBtn.y, "Row 4: Load Game sits on Row 4 while Right Row 4 stays empty");

    // Both panels still share the exact same outer height
    const desktopPanels = (ui.columnPanels as any).__rects as Array<{ x: number; y: number; w: number; h: number }>;
    assert.equal(desktopPanels[0].h, desktopPanels[1].h, "Left and right panels share identical outer height");
    const desktopInput = ui.getHeaderInputPlacement();
    assert.ok(
      Math.abs(desktopInput.right - (desktopPanels[0].x + desktopPanels[0].w)) < 0.01,
      "Desktop playerNameInput right edge matches Multiplayer panelRight",
    );

    // Corner dismiss badge protrudes 4-6px past top-right corner of reconnectBtn while staying inside panelWidth
    assert.equal(ui.reconnectBtn.x, ui.createBtn.x);
    assert.equal(ui.createBtn.x, (ui.modeToggle as any).x);
    assert.equal(ui.createBtn.x, ui.loadGameBtn.x);
    assert.equal((ui.reconnectBtn as any).width, LOBBY_LAYOUT_CONSTANTS.CONTENT_WIDTH);
    const dismissBtn = ui.reconnectBtn.getByName("dismissBtn");
    const halfContent = LOBBY_LAYOUT_CONSTANTS.CONTENT_WIDTH / 2;
    const halfBtnH = LOBBY_LAYOUT_CONSTANTS.BUTTON_HEIGHT / 2;
    const halfBadge = LOBBY_LAYOUT_CONSTANTS.RECONNECT_BADGE_SIZE / 2;
    assert.ok(dismissBtn.x + halfBadge > halfContent, "Corner dismiss badge protrudes right over button corner");
    assert.ok(dismissBtn.y - halfBadge < -halfBtnH, "Corner dismiss badge protrudes above button top corner");
    assert.ok(
      dismissBtn.x + halfBadge <= LOBBY_LAYOUT_CONSTANTS.PANEL_WIDTH / 2,
      "Corner dismiss badge stays inside panel outer border",
    );

    ui.reconnectBtn.setVisible(false);
    ui.resize(width, height);
    assert.equal(ui.createBtn.y, ui.singlePlayerBtn.y);
    assert.equal(ui.statusText.y, height - 40);
    assert.equal(ui.statusText.scaleX, 1);
    assert.equal(ui.rotateHintBanner.visible, false);
    assert.equal(ViewportManager.getTextResolution(), 1);

    // Desktop switches to aligned 3-column layout when open games exist
    ui.updateRoomList(
      [{ roomId: "r1", clients: 1, maxClients: 2, metadata: { name: "Desktop Match" } } as any],
      () => {},
    );
    assert.equal(ui.openGamesHeader.visible, true);
    assert.equal(ui.listContainer.x, width / 2);
    assert.equal(ui.createBtn.y, ui.listContainer.y);
    assert.equal(ui.listContainer.y, ui.singlePlayerBtn.y);

    // Portrait tablet (< 900px) stays 1-column centered without mobile rotate banner
    const tabletUi = createLobbyUI(768, 1024, true, 2);
    tabletUi.resize(768, 1024);
    assert.equal(tabletUi.createBtn.x, 384);
    assert.equal(tabletUi.loadGameBtn.x, 384);
    assert.equal(tabletUi.singlePlayerBtn.x, 384);
    assert.equal(tabletUi.listContainer.x, 384);
    assert.equal(tabletUi.rotateHintBanner.visible, false);
    assert.equal(ViewportManager.getTextResolution(), 2);
  });

  it("scales and ellipsizes long deck names on deckSelectBtn so label never overflows button bounds", () => {
    const ui = createLobbyUI(1280, 720, false, 1);
    const maxInnerWidth = LOBBY_LAYOUT_CONSTANTS.CONTENT_WIDTH - 34; // 266px
    const textObj = ui.deckSelectBtn.getByName("text") as any;
    const shadowObj = ui.deckSelectBtn.getByName("text_shadow") as any;

    // Simulate realistic bitmapText width measurement based on text length and fontSize
    const attachWidthMeasurement = (obj: any) => {
      const recalc = () => {
        obj.width = (obj.text?.length || 0) * (obj.fontSize || 23) * 0.62;
      };
      obj.setText = (t: string) => {
        obj.text = t;
        recalc();
        return obj;
      };
      obj.setFontSize = (sz: number) => {
        obj.fontSize = sz;
        recalc();
        return obj;
      };
      recalc();
    };
    attachWidthMeasurement(textObj);
    attachWidthMeasurement(shadowObj);

    // 1. Medium-long label like "Your Deck: Starter_K (M:50 R:6)" fits cleanly inside button
    ui.updateDeckButtonText("Starter_K", 56, 50, 6);
    assert.ok(
      textObj.width * textObj.scaleX <= maxInnerWidth + 0.01,
      `Expected rendered width (${textObj.width * textObj.scaleX}) <= ${maxInnerWidth}`,
    );
    assert.equal(shadowObj.text, textObj.text);
    assert.equal(shadowObj.scaleX, textObj.scaleX);
    assert.equal(shadowObj.fontSize, textObj.fontSize);

    // 2. Very long deck name triggers "..." truncation and still stays strictly within maxInnerWidth
    ui.updateDeckButtonText("VeryLongTournamentDeckName_2026", 60, 50, 10);
    assert.ok(textObj.text.includes("..."), `Expected ellipsis in '${textObj.text}'`);
    assert.ok(
      textObj.width * textObj.scaleX <= maxInnerWidth + 0.01,
      `Expected rendered width (${textObj.width * textObj.scaleX}) <= ${maxInnerWidth}`,
    );
    assert.ok(
      textObj.scaleX >= 0.71,
      `Expected readable scale >= 0.72 after ellipsis truncation, got ${textObj.scaleX}`,
    );
  });
});

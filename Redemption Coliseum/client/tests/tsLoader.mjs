import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PHASER_STUB_URL = "stub:phaser";
const CARD_UI_STUB_URL = "stub:CardUI";
const PILE_UI_STUB_URL = "stub:PileUI";
const STACKED_PILE_UI_STUB_URL = "stub:StackedPileUI";
const RADIAL_MENU_STUB_URL = "stub:RadialMenu";
const DRAG_DROP_STUB_URL = "stub:DragDropHandler";
const MODAL_PEEK_STUB_URL = "stub:ModalBoardPeekHelper";
const SIDEBAR_BTN_STUB_URL = "stub:SidebarButton";
const MODE_TOGGLE_STUB_URL = "stub:LobbyModeToggle";
const DIFF_SELECTOR_STUB_URL = "stub:LobbyDifficultySelector";
const BOT_DROPDOWN_STUB_URL = "stub:LobbyBotDeckDropdown";
const TOOLTIP_STUB_URL = "stub:TooltipManager";
const PREVIEW_STUB_URL = "stub:PreviewManager";
const CARD_REPO_STUB_URL = "stub:CardRepository";
const CARD_STATUS_STUB_URL = "stub:cardStatusFormatter";
const EMPTY_STUB_URL = "stub:empty";

const STUB_MODULES = {
  [PHASER_STUB_URL]: `
    class Zone {
      constructor(name = "", ownerId = "") {
        this.name = name;
        this._data = new Map();
        if (ownerId) this._data.set("ownerId", ownerId);
      }
      getData(k) { return this._data.get(k); }
      setData(k, v) { this._data.set(k, v); return this; }
    }
    class Container {}
    class Scene {
      constructor(key = "") { this.key = key; }
    }
    class Rectangle {
      constructor(x = 0, y = 0, w = 0, h = 0) { this.x = x; this.y = y; this.width = w; this.height = h; }
      get left() { return this.x; }
      get top() { return this.y; }
      get right() { return this.x + this.width; }
      get bottom() { return this.y + this.height; }
      get centerX() { return this.x + this.width / 2; }
      get centerY() { return this.y + this.height / 2; }
      setTo(x, y, w, h) { this.x = x; this.y = y; this.width = w; this.height = h; return this; }
      static Contains() { return true; }
    }
    const Phaser = {
      Scene,
      BlendModes: { ADD: 1 },
      GameObjects: { Zone, Container },
      Geom: { Rectangle },
      Math: {
        Clamp: (v, min, max) => Math.max(min, Math.min(max, v)),
        Distance: { Between: (x1, y1, x2, y2) => Math.hypot(x2 - x1, y2 - y1) },
      },
      Scenes: { Events: { SHUTDOWN: "shutdown" } },
      Scale: { Events: { RESIZE: "resize" } },
    };
    export default Phaser;
  `,
  [CARD_UI_STUB_URL]: `
    export class CardUI {
      constructor(cardData = {}, zone = "territory") {
        this.cardData = cardData;
        this.currentZone = zone;
        this.isBeingDragged = false;
        this.width = 100;
        this.height = 140;
        this.scaleX = 1;
        this.scaleY = 1;
        this._data = new Map();
        this.glowCount = 0;
        this.stopGlowCount = 0;
      }
      getData(k) { return this._data.get(k); }
      setData(k, v) { this._data.set(k, v); return this; }
      setInteractive() { return this; }
      isCurrentlyFaceDown() { return Boolean(this.cardData?.isFaceDown); }
      startGlow() { this.glowCount++; }
      stopGlow() { this.stopGlowCount++; }
      playProtectedShimmer() {}
      getWorldTransformMatrix() { return { tx: 100, ty: 100 }; }
    }
  `,
  [PILE_UI_STUB_URL]: `
    export class PileUI {
      constructor(zone = "deck") { this.zoneName = zone; }
    }
  `,
  [STACKED_PILE_UI_STUB_URL]: `
    export class StackedPileUI {
      constructor(zone = "deck") { this.zoneName = zone; }
    }
  `,
  [RADIAL_MENU_STUB_URL]: `
    export function computeRadialMenuMetrics(viewportWidth, viewportHeight, isCompact) {
      const vminUnit = Math.min(viewportWidth, viewportHeight) / 100;
      if (!isCompact) {
        return { radius: vminUnit * 8, iconSize: vminUnit * 8.3 };
      }
      return {
        radius: Math.max(76, Math.round(vminUnit * 23)),
        iconSize: Math.max(58, Math.round(vminUnit * 18.5)),
      };
    }
    export class RadialMenu {
      constructor(scene, cx, cy, radius, configs, onClose, customTargetSize) {
        this.scene = scene;
        this.cx = cx;
        this.cy = cy;
        this.radius = radius;
        this.configs = configs;
        this.onClose = onClose;
        this.customTargetSize = customTargetSize;
        this.closed = false;
      }
      close() {
        this.closed = true;
        this.onClose?.();
      }
    }
  `,
  [DRAG_DROP_STUB_URL]: `
    export class DragDropHandler {
      constructor() { this.isDragging = false; }
    }
  `,
  [MODAL_PEEK_STUB_URL]: `
    let active = false;
    export function isBoardPeekActive() { return active; }
    export function __setBoardPeekActive(v) { active = Boolean(v); }
  `,
  [SIDEBAR_BTN_STUB_URL]: `
    export class SidebarButton {
      constructor() { this.lastResize = null; }
      resize(w, y) { this.lastResize = { w, y }; }
      destroy() {}
    }
  `,
  [MODE_TOGGLE_STUB_URL]: `
    export class LobbyModeToggle {
      constructor() { this.x = 0; this.y = 0; this.scale = 1; this.visible = true; this.totalWidth = 300; this.totalHeight = 36; }
      setPosition(x, y, scale = 1) { this.x = x; this.y = y; this.scale = scale; }
      setVisible(v) { this.visible = v; }
      destroy() {}
    }
  `,
  [DIFF_SELECTOR_STUB_URL]: `
    export class LobbyDifficultySelector {
      constructor() { this.x = 0; this.y = 0; this.scale = 1; this.visible = true; this.totalWidth = 300; }
      setPosition(x, y, scale = 1) { this.x = x; this.y = y; this.scale = scale; }
      setVisible(v) { this.visible = v; }
      setAlpha() {}
      destroy() {}
    }
  `,
  [BOT_DROPDOWN_STUB_URL]: `
    export class LobbyBotDeckDropdown {
      toggle() {}
      close() {}
      destroy() {}
    }
  `,
  [TOOLTIP_STUB_URL]: `
    export class TooltipManager {
      static show() {}
      static hide() {}
    }
  `,
  [PREVIEW_STUB_URL]: `
    export class PreviewManager {
      static isModalDialogActive() { return false; }
      show() {}
      hide() {}
    }
  `,
  [CARD_REPO_STUB_URL]: `
    const map = new Map();
    export class CardRepository {
      static __set(key, val) { map.set(String(key), val); }
      static __clear() { map.clear(); }
      static get(key) { return key ? map.get(String(key)) : undefined; }
    }
  `,
  [CARD_STATUS_STUB_URL]: `
    export function getActiveCardStatusLabels() { return []; }
    export function formatCardTitleWithStatuses(name) { return name; }
  `,
  [EMPTY_STUB_URL]: `
    export class SettingsDialogScene {}
    export default {};
  `,
};

const FILE_STUB_MAP = new Map([
  ["CardUI", CARD_UI_STUB_URL],
  ["PileUI", PILE_UI_STUB_URL],
  ["StackedPileUI", STACKED_PILE_UI_STUB_URL],
  ["RadialMenu", RADIAL_MENU_STUB_URL],
  ["DragDropHandler", DRAG_DROP_STUB_URL],
  ["ModalBoardPeekHelper", MODAL_PEEK_STUB_URL],
  ["SidebarButton", SIDEBAR_BTN_STUB_URL],
  ["LobbyModeToggle", MODE_TOGGLE_STUB_URL],
  ["LobbyDifficultySelector", DIFF_SELECTOR_STUB_URL],
  ["LobbyBotDeckDropdown", BOT_DROPDOWN_STUB_URL],
  ["TooltipManager", TOOLTIP_STUB_URL],
  ["PreviewManager", PREVIEW_STUB_URL],
  ["CardRepository", CARD_REPO_STUB_URL],
  ["cardStatusFormatter", CARD_STATUS_STUB_URL],
  ["gameUI", EMPTY_STUB_URL],
  ["GameNetworkManager", EMPTY_STUB_URL],
  ["MenuFactory", EMPTY_STUB_URL],
  ["AnimationManager", EMPTY_STUB_URL],
  ["PileInteractionHandler", EMPTY_STUB_URL],
  ["TokenManager", EMPTY_STUB_URL],
  ["ElementManager", EMPTY_STUB_URL],
  ["SettingsDialogScene", EMPTY_STUB_URL],
]);

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "phaser") {
    return { url: PHASER_STUB_URL, shortCircuit: true };
  }

  if (specifier.startsWith("stub:")) {
    return { url: specifier, shortCircuit: true };
  }

  if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL));
    const baseName = path.basename(specifier).replace(/\.(js|ts)$/, "");
    if (FILE_STUB_MAP.has(baseName)) {
      return { url: FILE_STUB_MAP.get(baseName), shortCircuit: true };
    }

    const rawPath = path.resolve(parentDir, specifier);
    const candidates = [
      rawPath,
      rawPath.replace(/\.js$/, ".ts"),
      `${rawPath}.ts`,
      `${rawPath}.js`,
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
  }

  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (STUB_MODULES[url]) {
    return {
      format: "module",
      source: STUB_MODULES[url],
      shortCircuit: true,
    };
  }
  if (url.startsWith("file:") && url.endsWith(".js") && url.toLowerCase().includes("/shared/")) {
    const filePath = fileURLToPath(url);
    const source = fs.readFileSync(filePath, "utf8");
    const isCjs = /\bmodule\.exports\b|\bexports\./.test(source) && !/\bexport\s+(const|function|class|default|\{)/.test(source);
    return {
      format: isCjs ? "commonjs" : "module",
      source,
      shortCircuit: true,
    };
  }
  try {
    return await nextLoad(url, context);
  } catch (err) {
    if (err?.code === "ERR_INVALID_PACKAGE_CONFIG" && url.startsWith("file:")) {
      const filePath = fileURLToPath(url);
      return {
        format: filePath.endsWith(".ts") ? "module-typescript" : "module",
        source: fs.readFileSync(filePath, "utf8"),
        shortCircuit: true,
      };
    }
    throw err;
  }
}

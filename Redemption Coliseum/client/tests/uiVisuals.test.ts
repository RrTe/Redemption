import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { CardDetailOverlay } from "../src/ui/overlays/CardDetailOverlay.ts";
import { CardRepository } from "../../shared/CardRepository.js";
import { HubScene } from "../src/scenes/HubScene.ts";
import { ViewportManager } from "../src/ui/managers/ViewportManager.ts";
import { calculateLayout } from "../src/ui/layout.ts";
import { PHASES } from "../../shared/phases.js";

function makeDisplayObj() {
  const data = new Map<string, any>();
  const children: any[] = [];
  const obj: any = {
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    displayHeight: 100,
    scaleX: 1,
    scaleY: 1,
    fontSize: 40,
    visible: true,
    setOrigin() { return obj; },
    setTint() { return obj; },
    setDropShadow() { return obj; },
    setAlpha() { return obj; },
    setBlendMode() { return obj; },
    setMask() { return obj; },
    setDepth() { return obj; },
    setPosition(x: number, y: number) { obj.x = x; obj.y = y; return obj; },
    setScale(s: number) { obj.scaleX = s; obj.scaleY = s; return obj; },
    setFontSize(sz: number) { obj.fontSize = sz; return obj; },
    setVisible(v: boolean) { obj.visible = v; return obj; },
    setInteractive() { return obj; },
    setDisplaySize(_w: number, h: number) { obj.displayHeight = h; return obj; },
    setData(k: string, v: any) { data.set(k, v); return obj; },
    getData(k: string) { return data.get(k); },
    on() { return obj; },
    add(child: any) {
      const arr = Array.isArray(child) ? child : [child];
      children.push(...arr);
      return obj;
    },
    clear() { return obj; },
    fillStyle() { return obj; },
    fillRoundedRect() { return obj; },
    lineStyle() { return obj; },
    strokeRoundedRect() { return obj; },
    createGeometryMask() { return {}; },
    destroy() {},
    __children: children,
  };
  return obj;
}

describe("StarAbility Preview, HubScene Portrait & Board Card Scaling", () => {
  beforeEach(() => {
    (CardRepository as any).__clear?.();
    (globalThis as any).window = {
      innerWidth: 1280,
      innerHeight: 800,
      devicePixelRatio: 1,
      location: { href: "http://localhost/" },
      matchMedia: () => ({ matches: false }),
    };
  });

  it("formats StarAbility with star symbol above regular ability and resolves repository card despite runtime instance id", () => {
    const melchizedekRepo = {
      id: "-1587655157",
      Name: "Melchizedek",
      ImageFile: "009-Melchizedek-R",
      Type: ["Hero"],
      Brigade: ["Purple", "Teal"],
      Alignment: ["Good"],
      Strength: "3",
      Toughness: "3",
      StarAbility: "Topdeck a * card from Reserve.",
      SpecialAbility: "Protect Lost Souls from evil cards.",
    };
    (CardRepository as any).__set("-1587655157", melchizedekRepo);

    const star = CardDetailOverlay.formatStarAbility(melchizedekRepo);
    assert.equal(star, "✡ - Topdeck a ✡ card from Reserve.");

    const combined = CardDetailOverlay.formatAbilityText(melchizedekRepo);
    assert.ok(combined.startsWith("✡ - Topdeck a ✡ card from Reserve."));
    assert.ok(combined.includes("Protect Lost Souls from evil cards."));

    // Simulate DOM builder + runtime CardState where rawData.id is a runtime UUID, not templateId
    const nodes: Record<string, any> = {};
    const makeEl = (tag: string) => ({
      tagName: tag,
      style: {} as Record<string, string>,
      textContent: "",
      children: [] as any[],
      appendChild(c: any) {
        this.children.push(c);
        return c;
      },
      removeChild() {},
    });
    (globalThis as any).document = {
      createElement: (tag: string) => makeEl(tag),
      body: makeEl("body"),
    };
    (globalThis as any).Image = class {
      complete = true;
      naturalWidth = 100;
      src = "";
    };

    CardDetailOverlay.destroy();
    CardDetailOverlay.show({
      id: "runtime-instance-uuid-42",
      templateId: "-1587655157",
      Name: "Melchizedek",
      ImageFile: "009-Melchizedek-R",
      SpecialAbility: "Protect Lost Souls from evil cards.",
    });

    const builder = (CardDetailOverlay as any).builder;
    assert.equal(builder.starAbilityNode.style.display, "block");
    assert.equal(builder.starAbilityNode.textContent, "✡ - Topdeck a ✡ card from Reserve.");
    assert.equal(builder.abilityNode.textContent, "Protect Lost Souls from evil cards.");
    CardDetailOverlay.destroy();
    void nodes;
  });

  it("scales HubScene title & portal labels cleanly in narrow mobile portrait and toggles rotate hint", () => {
    const width = 390;
    const height = 844;
    (globalThis as any).window = {
      devicePixelRatio: 3,
      matchMedia: () => ({ matches: true }),
    };

    const hub = new HubScene() as any;
    hub.scale = { width, height, on() {}, off() {} };
    hub.events = { once() {} };
    hub.scene = { get: () => true, add() {}, start() {}, pause() {}, launch() {} };
    hub.registry = { get: () => ({ startBackgroundMusic() {}, playSound() {} }) };
    hub.tweens = { add() {} };
    hub.textures = {
      exists: () => true,
      get: () => ({ getSourceImage: () => ({ width: 500, height: 500 }) }),
    };
    hub.make = { graphics: () => makeDisplayObj() };
    const createdBitmapTexts: any[] = [];
    hub.add = {
      image: () => makeDisplayObj(),
      bitmapText: (_x: number, _y: number, _font: string, text: string, size: number) => {
        const obj = makeDisplayObj();
        obj.text = text;
        obj.fontSize = size;
        obj.width = text.length * size * 0.55;
        createdBitmapTexts.push(obj);
        return obj;
      },
      text: () => makeDisplayObj(),
      container: () => makeDisplayObj(),
      graphics: () => makeDisplayObj(),
    };

    hub.create();

    // Title fits within 90% of narrow portrait viewport
    assert.ok(hub.titleText.width * hub.titleText.scaleX <= width * 0.9 + 0.01);

    // Portal labels scaled down cleanly below desktop 40px
    const portalLabels = createdBitmapTexts.filter((t) => t.text === "Deck Catacombs" || t.text === "Stadium");
    assert.ok(portalLabels.length >= 2);
    for (const lbl of portalLabels) {
      assert.ok(lbl.fontSize < 40, `Expected portrait label fontSize < 40, got ${lbl.fontSize}`);
    }

    // Rotate hint visible in touch portrait, hidden on landscape rotation
    assert.equal(hub.rotateHintBanner.visible, true);
    hub.resize({ width: 844, height: 390 });
    assert.equal(hub.rotateHintBanner.visible, false);
  });

  it("keeps HubScene title, tiles, and labels completely inside low mobile browser landscape viewport", () => {
    const width = 800;
    const height = 310; // Simulates mobile browser landscape with visible address bar
    (globalThis as any).window = {
      devicePixelRatio: 3,
      visualViewport: { width, height },
      matchMedia: () => ({ matches: true }),
    };

    const hub = new HubScene() as any;
    hub.scale = { width, height, on() {}, off() {} };
    hub.events = { once() {} };
    hub.scene = { get: () => true, add() {}, start() {}, pause() {}, launch() {} };
    hub.registry = { get: () => ({ startBackgroundMusic() {}, playSound() {} }) };
    hub.tweens = { add() {} };
    hub.textures = {
      exists: () => true,
      get: () => ({ getSourceImage: () => ({ width: 500, height: 500 }) }),
    };
    hub.make = { graphics: () => makeDisplayObj() };
    hub.add = {
      image: () => makeDisplayObj(),
      bitmapText: (x: number, y: number, _font: string, text: string, size: number) => {
        const obj = makeDisplayObj();
        obj.x = x;
        obj.y = y;
        obj.text = text;
        obj.fontSize = size;
        return obj;
      },
      text: () => makeDisplayObj(),
      container: (x: number, y: number) => {
        const c = makeDisplayObj();
        c.x = x;
        c.y = y;
        return c;
      },
      graphics: () => makeDisplayObj(),
    };

    hub.create();

    assert.equal(hub.buttons.length, 2);
    for (const tile of hub.buttons) {
      const containerY = tile.container.y;
      const labels = tile.container.__children.filter(
        (c: any) => c.text === "Deck Catacombs" || c.text === "Stadium",
      );
      assert.ok(labels.length >= 1);
      for (const lbl of labels) {
        const bottomEdge = containerY + lbl.y + (lbl.fontSize * lbl.scaleY) / 2;
        assert.ok(bottomEdge < height, `Hub label bottom (${bottomEdge}) exceeds viewport height (${height})`);
      }
    }
  });

  it("enlarges fighting cards in Battle mode cleanly on Desktop and Mobile without overlapping HUD or piles", () => {
    // Desktop 1920x1080 in Prep vs Battle phase
    const desktopPrep = calculateLayout(1920, 1080, PHASES.PREP);
    const desktopBattle = calculateLayout(1920, 1080, PHASES.BATTLE);
    assert.ok(desktopBattle.smallCardHeight >= 120, `Expected desktop battle territory cardHeight >= 120, got ${desktopBattle.smallCardHeight}`);
    assert.ok(desktopBattle.battleCardHeight > desktopBattle.smallCardHeight, "Desktop battle cards should be larger than territory cards");
    assert.ok(desktopBattle.playerBattlefieldArea.y >= 1080 / 2 + 24, "Desktop player battle cards stay below center Battle HUD");
    assert.ok(desktopBattle.opponentBattlefieldArea.bottom <= 1080 / 2 - 24, "Desktop opponent battle cards stay above center Battle HUD");
    assert.equal(desktopBattle.playerHand.y, desktopPrep.playerHand.y, "Desktop player hand position unchanged");
    assert.equal(desktopBattle.opponentHand.y, desktopPrep.opponentHand.y, "Desktop opponent hand position unchanged");
    assert.ok(desktopBattle.playerTerritory.right <= desktopBattle.playerDeckPile.x, "Territory must not overlap player piles");
    assert.ok(desktopBattle.playerTerritory.x >= desktopBattle.opponentDeckPile.right, "Territory must not overlap opponent piles");

    // Mobile landscape 800x360 in Prep vs Battle phase
    const mobilePrep = calculateLayout(800, 360, PHASES.PREP);
    const mobileBattle = calculateLayout(800, 360, PHASES.BATTLE);
    assert.ok(mobilePrep.cardHeight >= 50, `Expected mobile prep cardHeight >= 50, got ${mobilePrep.cardHeight}`);
    assert.ok(mobileBattle.smallCardHeight >= 44, `Expected mobile battle territory cardHeight >= 44, got ${mobileBattle.smallCardHeight}`);
    assert.ok(mobileBattle.battleCardHeight >= 70, `Expected mobile fighting cardHeight >= 70, got ${mobileBattle.battleCardHeight}`);
    assert.ok(mobileBattle.battleCardHeight > mobileBattle.smallCardHeight, "Mobile fighting cards must be larger than background territory cards");
    assert.ok(mobileBattle.playerBattlefieldArea.y >= 360 / 2 + 20, "Mobile player fighting cards stay clear of full-width Battle HUD");
    assert.ok(mobileBattle.opponentBattlefieldArea.bottom <= 360 / 2 - 20, "Mobile opponent fighting cards stay clear of full-width Battle HUD");
    assert.ok(mobileBattle.playerHand.y > mobilePrep.playerHand.y, "Mobile player hand tucks closer to bottom edge during battle");
    assert.ok(mobileBattle.opponentHand.y < mobilePrep.opponentHand.y, "Mobile opponent hand tucks closer to top edge during battle");
    assert.ok(mobileBattle.playerTerritory.right <= mobileBattle.playerDeckPile.x, "Mobile territory must not overlap player piles");
    assert.ok(mobileBattle.playerTerritory.x >= mobileBattle.opponentDeckPile.right, "Mobile territory must not overlap opponent piles");
  });

  it("syncs Phaser canvas cleanly via ResizeObserver and screen.orientation without setTimeout", () => {
    ViewportManager.destroy();

    let observerCallback: (() => void) | null = null;
    let observedTarget: any = null;
    let disconnected = false;
    (globalThis as any).ResizeObserver = class {
      constructor(cb: () => void) {
        observerCallback = cb;
      }
      observe(el: any) {
        observedTarget = el;
      }
      disconnect() {
        disconnected = true;
      }
    };

    const rafQueue: Array<() => void> = [];
    (globalThis as any).requestAnimationFrame = (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    (globalThis as any).cancelAnimationFrame = () => {};

    let orientationListener: (() => void) | null = null;
    (globalThis as any).screen = {
      orientation: {
        addEventListener: (_evt: string, fn: () => void) => { orientationListener = fn; },
        removeEventListener: () => { orientationListener = null; },
      },
    };

    const container = { clientWidth: 390, clientHeight: 844 };
    const resizedTo: Array<[number, number]> = [];
    let refreshCount = 0;
    const viewportEvents: Array<[number, number]> = [];

    const mockGame: any = {
      scale: {
        width: 390,
        height: 844,
        parent: container,
        on() {},
        off() {},
        resize(w: number, h: number) {
          this.width = w;
          this.height = h;
          resizedTo.push([w, h]);
        },
        refresh() {
          refreshCount++;
        },
      },
      events: {
        emit(evt: string, w: number, h: number) {
          if (evt === "viewport-changed") viewportEvents.push([w, h]);
        },
      },
    };

    ViewportManager.init(mockGame);
    assert.equal(observedTarget, container);
    assert.ok(typeof orientationListener === "function");

    // Rotate from portrait (390x844) to landscape (844x390)
    container.clientWidth = 844;
    container.clientHeight = 390;
    observerCallback?.();
    assert.equal(rafQueue.length, 1);
    rafQueue.shift()?.();

    assert.deepEqual(resizedTo, [[844, 390]]);
    assert.equal(refreshCount, 1);
    assert.deepEqual(viewportEvents, [[844, 390]]);

    ViewportManager.destroy();
    assert.equal(disconnected, true);
  });
});

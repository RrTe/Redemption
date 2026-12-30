import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Phaser from "phaser";
import { CardUI } from "../src/ui/CardUI.js";
import { CardInteractionHandler } from "../src/ui/handlers/CardInteractionHandler.ts";
import { InteractionHandler } from "../src/ui/handlers/InteractionHandler.ts";
import { ViewportManager } from "../src/ui/managers/ViewportManager.ts";
import { INTERACTION_CONFIG } from "../src/ui/config/visualConfig.ts";
import { ZONES } from "../../shared/zones.js";

function createEmitter() {
  const listeners = new Map<string, Array<{ fn: Function; ctx?: any }>>();
  return {
    on(event: string, fn: Function, ctx?: any) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event)!.push({ fn, ctx });
    },
    once(event: string, fn: Function, ctx?: any) {
      this.on(event, fn, ctx);
    },
    off(event: string, fn?: Function, ctx?: any) {
      if (!fn) {
        listeners.delete(event);
        return;
      }
      const list = listeners.get(event) || [];
      listeners.set(
        event,
        list.filter((entry) => entry.fn !== fn || entry.ctx !== ctx),
      );
    },
    emit(event: string, ...args: any[]) {
      for (const entry of [...(listeners.get(event) || [])]) {
        entry.fn.apply(entry.ctx, args);
      }
    },
  };
}

function createMockPointer(overrides: Record<string, any> = {}) {
  const x = overrides.x ?? 200;
  const y = overrides.y ?? 200;
  const pos = {
    x,
    y,
    clone() {
      return { x: this.x, y: this.y };
    },
    distance(other: { x: number; y: number }) {
      return Math.hypot(this.x - other.x, this.y - other.y);
    },
  };
  return {
    x,
    y,
    position: pos,
    isDown: overrides.isDown ?? true,
    wasTouch: overrides.wasTouch ?? false,
    leftButtonReleased: () => overrides.leftButtonReleased ?? !overrides.rightButtonReleased,
    rightButtonReleased: () => overrides.rightButtonReleased ?? false,
    rightButtonDown: () => overrides.rightButtonDown ?? false,
    getDistance: () => overrides.distance ?? 0,
    getDuration: () => overrides.duration ?? 80,
  } as any;
}

function createHarness(isTouchDevice: boolean) {
  (globalThis as any).window = {
    matchMedia: () => ({ matches: isTouchDevice }),
  };

  const input = createEmitter();
  const events = createEmitter();
  const gameEvents = createEmitter();
  const timers: Array<{ delay: number; callback: Function; removed: boolean; remove: () => void }> = [];

  const scene: any = {
    input: {
      ...input,
      hitTestPointer: () => [],
    },
    events,
    game: { events: gameEvents, canvas: null },
    scale: { width: 844, height: 390 },
    registry: { get: () => null },
    time: {
      delayedCall(delay: number, callback: Function) {
        const timer = {
          delay,
          callback,
          removed: false,
          remove() {
            this.removed = true;
          },
        };
        timers.push(timer);
        return timer;
      },
    },
  };

  const room: any = { sessionId: "p1", state: { isArenaMode: false } };
  const networkCalls: any[] = [];
  const networkManager: any = {
    sendUpdateCardState(payload: any) {
      networkCalls.push(payload);
    },
  };
  const menuFactory: any = {
    getActionsForCard: () => [{ iconKey: "act", onClick: () => {} }],
  };
  const animationManager: any = {
    playHandHoverAnimation() {},
    playTerritoryHoverAnimation() {},
    playHandHoverOutAnimation() {},
    playTerritoryHoverOutAnimation() {},
  };
  const previewCalls = { show: 0, hide: 0 };
  const previewManager: any = {
    show() {
      previewCalls.show++;
    },
    hide() {
      previewCalls.hide++;
    },
  };
  const dragDropHandler: any = { isDragging: false };
  const pileInteractionHandler: any = {
    getPileDetails: () => null,
    openPileMenu: () => null,
  };
  const tokenCalls: any[] = [];
  const tokenManager: any = {
    startTokenCreationProcess(ctx: any) {
      tokenCalls.push(ctx);
    },
  };

  const cardHandler = new CardInteractionHandler(
    scene,
    room,
    networkManager,
    menuFactory,
    animationManager,
    previewManager,
  );
  const interactionHandler = new InteractionHandler(
    scene,
    room,
    cardHandler,
    pileInteractionHandler,
    dragDropHandler,
    {} as any,
    tokenManager,
  );
  interactionHandler.registerHandlers();

  const clickedCards: any[] = [];
  events.on("cardClicked", (card: any) => clickedCards.push(card));

  return {
    scene,
    cardHandler,
    interactionHandler,
    dragDropHandler,
    timers,
    previewCalls,
    networkCalls,
    tokenCalls,
    clickedCards,
  };
}

describe("Mobile Touch vs Desktop Card Interactions", () => {
  beforeEach(() => {
    (globalThis as any).window = {
      matchMedia: () => ({ matches: false }),
    };
  });

  it("Touch Single Tap selects/activates card (emits cardClicked) without opening preview or radial menu", () => {
    const h = createHarness(true);
    const card = new (CardUI as any)({ id: "c1", controllerId: "p1" }, ZONES.TERRITORY);
    const pointer = createMockPointer({ wasTouch: true, duration: 90, distance: 2 });

    h.scene.input.emit("pointerdown", pointer, [card]);
    h.scene.input.emit("gameobjectdown", pointer, card);
    h.scene.input.emit("gameobjectup", pointer, card);
    h.scene.input.emit("pointerup", pointer);

    assert.equal(h.clickedCards.length, 1);
    assert.equal(h.clickedCards[0], card);
    assert.equal(h.previewCalls.show, 0);
    assert.equal((h.interactionHandler as any).activeMenu, null);
  });

  it("Touch Long-Press opens enlarged preview only, suppresses single tap on release, and tap outside closes preview", () => {
    const h = createHarness(true);
    const card = new (CardUI as any)({ id: "c1", controllerId: "p1" }, ZONES.TERRITORY);
    const pointer = createMockPointer({ wasTouch: true, isDown: true, duration: 600, distance: 0 });

    h.scene.input.emit("pointerdown", pointer, [card]);
    h.scene.input.emit("gameobjectdown", pointer, card);

    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0].delay, INTERACTION_CONFIG.LONG_PRESS_MS);
    h.timers[0].callback();

    assert.equal(h.previewCalls.show, 1);
    assert.equal((h.interactionHandler as any).activeMenu, null);

    // Releasing after long-press must NOT fire a single tap
    pointer.isDown = false;
    h.scene.input.emit("gameobjectup", pointer, card);
    h.scene.input.emit("pointerup", pointer);
    assert.equal(h.clickedCards.length, 0);

    // Tapping outside on empty board clears the touch preview
    const outsidePointer = createMockPointer({ wasTouch: true, x: 50, y: 50 });
    h.scene.input.emit("pointerdown", outsidePointer, []);
    assert.equal(h.previewCalls.hide, 1);
  });

  it("Touch Double-Tap opens radial menu instead of toggling face-down", () => {
    const h = createHarness(true);
    const card = new (CardUI as any)({ id: "c1", controllerId: "p1" }, ZONES.TERRITORY);
    const p1 = createMockPointer({ wasTouch: true, duration: 70 });
    const p2 = createMockPointer({ wasTouch: true, duration: 70 });

    // First tap -> selects
    h.scene.input.emit("pointerdown", p1, [card]);
    h.scene.input.emit("gameobjectdown", p1, card);
    h.scene.input.emit("gameobjectup", p1, card);
    h.scene.input.emit("pointerup", p1);
    assert.equal(h.clickedCards.length, 1);

    // Second tap within DOUBLE_CLICK_MS -> opens radial menu, no face-down toggle
    h.scene.input.emit("pointerdown", p2, [card]);
    h.scene.input.emit("gameobjectdown", p2, card);
    h.scene.input.emit("gameobjectup", p2, card);
    h.scene.input.emit("pointerup", p2);

    const activeMenu = (h.interactionHandler as any).activeMenu;
    assert.notEqual(activeMenu, null);
    assert.equal(h.networkCalls.length, 0);
    assert.equal(h.clickedCards.length, 1);

    // Target card gets golden flame highlight while RadialMenu is open and clears on close
    assert.equal(card.glowCount, 1);
    assert.equal(card.stopGlowCount, 0);

    // Mobile RadialMenu uses enlarged touch-friendly radius and icon size
    assert.ok(activeMenu.radius >= 76, `Expected mobile radial radius >= 76, got ${activeMenu.radius}`);
    assert.ok(activeMenu.customTargetSize >= 58, `Expected mobile radial iconSize >= 58, got ${activeMenu.customTargetSize}`);

    activeMenu.close();
    assert.equal(card.stopGlowCount, 1);
  });

  it("Touch drag or moved pointer does not trigger single tap or long-press preview", () => {
    const h = createHarness(true);
    const card = new (CardUI as any)({ id: "c1", controllerId: "p1" }, ZONES.TERRITORY);
    const pointer = createMockPointer({ wasTouch: true, distance: INTERACTION_CONFIG.TAP_MOVE_THRESHOLD_PX + 10 });

    h.scene.input.emit("pointerdown", pointer, [card]);
    h.scene.input.emit("gameobjectdown", pointer, card);
    h.dragDropHandler.isDragging = true;
    h.timers[0].callback();
    assert.equal(h.previewCalls.show, 0);

    h.dragDropHandler.isDragging = false;
    h.scene.input.emit("gameobjectup", pointer, card);
    h.scene.input.emit("pointerup", pointer);
    assert.equal(h.clickedCards.length, 0);
  });

  it("Touch Long-Press on empty Territory zone preserves token creation dialog", () => {
    const h = createHarness(true);
    const zone = new (Phaser.GameObjects.Zone as any)(ZONES.TERRITORY, "p1");
    const pointer = createMockPointer({ wasTouch: true, isDown: true });

    h.scene.input.emit("pointerdown", pointer, [zone]);
    assert.equal(h.timers.length, 1);
    h.timers[0].callback();

    assert.equal(h.tokenCalls.length, 1);
    assert.deepEqual(h.tokenCalls[0], { zone: ZONES.TERRITORY, target: "me" });
  });

  it("Desktop mouse controls remain unchanged (hover preview, left click, double click face-down, right click menu & hand flip)", () => {
    const h = createHarness(false);
    assert.equal(ViewportManager.isTouchPrimary(), false);

    const card = new (CardUI as any)({ id: "c2", controllerId: "p1", isFaceDown: false, isFlipped: false }, ZONES.HAND);
    const mousePointer = createMockPointer({ wasTouch: false, leftButtonReleased: true });

    // Hover in / out
    h.scene.input.emit("gameobjectover", mousePointer, card);
    assert.equal(h.previewCalls.show, 1);
    h.scene.input.emit("gameobjectout", mousePointer, card);
    assert.equal(h.previewCalls.hide, 1);

    // Double click toggles face-down (does NOT open radial menu)
    h.scene.input.emit("gameobjectup", mousePointer, card);
    h.scene.input.emit("gameobjectup", mousePointer, card);
    assert.equal(h.clickedCards.length, 2);
    assert.equal((h.interactionHandler as any).activeMenu, null);
    assert.equal(h.networkCalls.length, 1);
    assert.deepEqual(h.networkCalls[0], { cardId: "c2", updates: { isFaceDown: true } });

    // Right click down opens radial menu
    const rightDown = createMockPointer({ wasTouch: false, rightButtonDown: true, leftButtonReleased: false });
    h.scene.input.emit("gameobjectdown", rightDown, card);
    assert.notEqual((h.interactionHandler as any).activeMenu, null);
    (h.interactionHandler as any).activeMenu.close();
    h.scene.input.emit("pointerup", rightDown);

    // Right click release flips hand card
    const rightUp = createMockPointer({ wasTouch: false, rightButtonReleased: true, leftButtonReleased: false });
    h.scene.input.emit("gameobjectup", rightUp, card);
    assert.equal(h.networkCalls.length, 2);
    assert.deepEqual(h.networkCalls[1], { cardId: "c2", updates: { isFlipped: true } });
  });

  it("Targeting mode click on highlighted Territory Heroes selects them in click order and DragDropHandler guards drag/dragend during targeting", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const h = createHarness(false);
    const eligibleIds = new Set(["hero_terr_1", "hero_terr_2"]);
    const selectedOrder: string[] = [];
    const maxTargets = 3;
    const targetingManager = {
      isTargetingActive: () => true,
      isCardEligible: (id?: string) => Boolean(id && eligibleIds.has(id)),
    };
    h.scene.registry = { get: (key: string) => (key === "targetingManager" ? targetingManager : null) };
    h.scene.events.on("ui:cardTargetClicked", (c: any) => {
      const id = c.cardData?.id;
      if (id && eligibleIds.has(id) && !selectedOrder.includes(id) && selectedOrder.length < maxTargets) {
        selectedOrder.push(id);
      }
    });

    const hero1: any = new (CardUI as any)({ id: "hero_terr_1", controllerId: "p1" }, ZONES.TERRITORY);
    const hero2: any = new (CardUI as any)({ id: "hero_terr_2", controllerId: "p1" }, ZONES.TERRITORY);
    const clickPointer = createMockPointer({ wasTouch: false, leftButtonReleased: true, distance: 3 });

    for (const hero of [hero2, hero1]) {
      h.scene.input.emit("gameobjectdown", clickPointer, hero);
      h.scene.input.emit("gameobjectup", clickPointer, hero);
      h.scene.input.emit("pointerup", clickPointer);
    }

    assert.deepEqual(selectedOrder, ["hero_terr_2", "hero_terr_1"]);

    // Verify DragDropHandler guards onDrag, onDragEnd, and onDrop so Territory card depth is never reset behind spotlight overlay
    const dragHandlerSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/ui/handlers/DragDropHandler.ts"),
      "utf8",
    );
    for (const methodName of ["private onDrag(", "private onDragEnd(", "private onDrop("]) {
      const startIdx = dragHandlerSrc.indexOf(methodName);
      assert.ok(startIdx >= 0, `Missing ${methodName} in DragDropHandler.ts`);
      const snippet = dragHandlerSrc.slice(startIdx, startIdx + 320);
      assert.match(snippet, /isTargetingActive\?\.\(\)/, `${methodName} must guard against active targeting`);
      assert.match(snippet, /!this\.isDragging/, `${methodName} must guard against !this.isDragging`);
    }
  });
});

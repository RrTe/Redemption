import Phaser from "phaser";
import { log } from "../../utils/logger";

export class ViewportManager {
  private static game: Phaser.Game;
  private static currentWidth: number = 0;
  private static currentHeight: number = 0;
  private static rafId: number | null = null;
  private static resizeObserver: ResizeObserver | null = null;
  private static orientationHandler: (() => void) | null = null;
  private static visualViewportHandler: (() => void) | null = null;
  private static initialized: boolean = false;

  /**
   * Initializes the ViewportManager and attaches event-driven resize observers
   * (Phaser Scale RESIZE, ResizeObserver on #game, ScreenOrientation, and visualViewport).
   */
  public static init(game: Phaser.Game) {
    if (this.initialized) return;
    this.game = game;
    this.initialized = true;

    this.updateDimensions();
    this.game.scale.on(Phaser.Scale.Events.RESIZE, this.handlePhaserResize, this);

    const container = this.resolveContainerElement();
    if (container && typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => {
        this.scheduleScaleSync();
      });
      this.resizeObserver.observe(container);
    }

    this.orientationHandler = () => {
      this.scheduleScaleSync();
    };
    if (typeof screen !== "undefined" && screen.orientation?.addEventListener) {
      screen.orientation.addEventListener("change", this.orientationHandler);
    }

    this.visualViewportHandler = () => {
      this.scheduleScaleSync();
    };
    if (typeof window !== "undefined" && window.visualViewport?.addEventListener) {
      window.visualViewport.addEventListener("resize", this.visualViewportHandler);
    }

    log("ViewportManager", "Initialized", { width: this.currentWidth, height: this.currentHeight });
  }

  /**
   * Detaches all observers and listeners (used for cleanup and tests).
   */
  public static destroy() {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.orientationHandler && typeof screen !== "undefined" && screen.orientation?.removeEventListener) {
      screen.orientation.removeEventListener("change", this.orientationHandler);
    }
    this.orientationHandler = null;
    if (this.visualViewportHandler && typeof window !== "undefined" && window.visualViewport?.removeEventListener) {
      window.visualViewport.removeEventListener("resize", this.visualViewportHandler);
    }
    this.visualViewportHandler = null;
    this.game?.scale?.off?.(Phaser.Scale.Events.RESIZE, this.handlePhaserResize, this);
    this.initialized = false;
  }

  private static resolveContainerElement(): HTMLElement | null {
    const parent = (this.game?.scale as any)?.parent;
    if (parent && typeof parent === "object" && "clientWidth" in parent) {
      return parent as HTMLElement;
    }
    if (typeof document !== "undefined") {
      return document.getElementById("game");
    }
    return null;
  }

  private static scheduleScaleSync() {
    const run = () => {
      this.rafId = null;
      this.syncCanvasToContainer();
    };
    if (typeof requestAnimationFrame === "function") {
      if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.rafId);
      }
      this.rafId = requestAnimationFrame(run);
    } else {
      run();
    }
  }

  private static syncCanvasToContainer() {
    if (!this.game?.scale) return;
    const container = this.resolveContainerElement();
    const rawW = Math.round(
      container?.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 0),
    );
    const rawH = Math.round(
      container?.clientHeight || (typeof window !== "undefined" ? window.innerHeight : 0),
    );
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    const vvW = vv?.width ? Math.round(vv.width) : 0;
    const vvH = vv?.height ? Math.round(vv.height) : 0;
    const targetW = vvW > 0 && rawW > 0 ? Math.min(rawW, vvW) : rawW || vvW;
    const targetH = vvH > 0 && rawH > 0 ? Math.min(rawH, vvH) : rawH || vvH;

    if (targetW > 0 && targetH > 0) {
      if (this.game.scale.width !== targetW || this.game.scale.height !== targetH) {
        this.game.scale.resize(targetW, targetH);
      }
      this.game.scale.refresh();
    }
    this.handlePhaserResize();
  }

  private static handlePhaserResize() {
    this.updateDimensions();
    this.game?.events?.emit("viewport-changed", this.currentWidth, this.currentHeight);
  }

  private static updateDimensions() {
    this.currentWidth = this.game.scale.width;
    this.currentHeight = this.game.scale.height;
  }

  /**
   * Returns a value representing a percentage of the viewport width.
   * e.g., vw(50) returns 50% of the screen width.
   */
  public static vw(percent: number): number {
    return (this.currentWidth * percent) / 100;
  }

  /**
   * Returns a value representing a percentage of the viewport height.
   */
  public static vh(percent: number): number {
    return (this.currentHeight * percent) / 100;
  }

  /**
   * Returns a percentage of the smaller viewport dimension (width or height).
   */
  public static vmin(percent: number): number {
    return (Math.min(this.currentWidth, this.currentHeight) * percent) / 100;
  }

  /**
   * Returns a percentage of the larger viewport dimension (width or height).
   */
  public static vmax(percent: number): number {
    return (Math.max(this.currentWidth, this.currentHeight) * percent) / 100;
  }

  /**
   * True if the available width is less than 768px.
   */
  public static isCompactMode(): boolean {
    return this.currentWidth < 768;
  }

  /**
   * True if the available width is between 768px and 1200px.
   */
  public static isTabletMode(): boolean {
    return this.currentWidth >= 768 && this.currentWidth < 1200;
  }

  /**
   * True if the available width is at least 1200px.
   */
  public static isDesktopMode(): boolean {
    return this.currentWidth >= 1200;
  }

  /**
   * True if the primary input method of the device is a touchscreen.
   */
  public static isTouchPrimary(): boolean {
    if (window.matchMedia) {
      return window.matchMedia("(pointer: coarse)").matches;
    }
    // Fallback if matchMedia is unavailable
    return "ontouchstart" in window || navigator.maxTouchPoints > 0;
  }

  /**
   * True if the available height is considered low (e.g., mobile landscape).
   */
  public static isLowHeightProfile(): boolean {
    return this.currentHeight < 600;
  }

  /**
   * Returns true on touch smartphones in portrait orientation where a subtle
   * landscape rotation hint should be displayed.
   */
  public static shouldShowRotateHint(width: number, height: number): boolean {
    return this.isTouchPrimary() && width < 768 && height > width;
  }

  /**
   * Returns a capped device pixel ratio (1..2) for crisp Phaser Text textures
   * without altering logical CSS-pixel scene coordinates or pointer hitboxes.
   */
  public static getTextResolution(): number {
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    return Math.max(1, Math.min(dpr, 2));
  }
}

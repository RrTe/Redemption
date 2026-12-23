// client/src/ui/effects/ShieldBorderEffect.ts
import Phaser from "phaser";

const HALO_EMERALD_TEAL = 0x14b8a6;
const HALO_LIGHT_TEAL = 0x5eead4;

const HALO_LAYERS = [
  { pad: 10, lineWidth: 10, color: HALO_EMERALD_TEAL, alpha: 0.08 },
  { pad: 7, lineWidth: 7, color: HALO_EMERALD_TEAL, alpha: 0.14 },
  { pad: 4.5, lineWidth: 5, color: HALO_EMERALD_TEAL, alpha: 0.24 },
  { pad: 2.5, lineWidth: 3.2, color: HALO_EMERALD_TEAL, alpha: 0.42 },
  { pad: 1, lineWidth: 1.8, color: HALO_LIGHT_TEAL, alpha: 0.78 },
] as const;

const BREATH_DURATION_MS = 2800;
const BREATH_MIN_ALPHA = 0.72;
const BREATH_MAX_ALPHA = 1.0;

/**
 * Calm, evenly layered emerald-teal rectangular glow halo hugging the card edge
 * for protected cards (`card.isProtected`). Uses soft concentric rounded outlines
 * without sharp corners, peaks, or overlapping meshes.
 */
export class ShieldBorderEffect {
  private scene: Phaser.Scene;
  private container: Phaser.GameObjects.Container;
  private width: number;
  private height: number;
  private radius: number;

  private graphics: Phaser.GameObjects.Graphics | null = null;
  private breathTween: Phaser.Tweens.Tween | null = null;
  private isActive = false;

  constructor(
    scene: Phaser.Scene,
    container: Phaser.GameObjects.Container,
    width: number,
    height: number,
    radius: number = 8,
  ) {
    this.scene = scene;
    this.container = container;
    this.width = width;
    this.height = height;
    this.radius = Math.min(radius, width / 4, height / 4);
  }

  /**
   * Updates the halo dimensions to match the card size.
   */
  public setSize(width: number, height: number, radius?: number): void {
    this.width = width;
    this.height = height;
    if (radius !== undefined) {
      this.radius = Math.min(radius, width / 4, height / 4);
    }
    if (this.isActive) {
      this.draw();
    }
  }

  /**
   * Shows or hides the rectangular glow halo with an optional calm breathing pulse.
   */
  public show(visible: boolean, animate: boolean = true): void {
    if (this.isActive === visible) {
      if (visible && this.graphics) {
        this.container.bringToTop(this.graphics);
      }
      return;
    }
    this.isActive = visible;

    if (visible) {
      if (!this.graphics) {
        this.graphics = this.scene.add.graphics();
        this.container.add(this.graphics);
      }
      this.container.bringToTop(this.graphics);
      this.graphics.setVisible(true);
      this.graphics.setAlpha(BREATH_MAX_ALPHA);
      this.draw();

      if (animate) {
        this.breathTween = this.scene.tweens.add({
          targets: this.graphics,
          alpha: { from: BREATH_MAX_ALPHA, to: BREATH_MIN_ALPHA },
          duration: BREATH_DURATION_MS,
          yoyo: true,
          repeat: -1,
          ease: "Sine.easeInOut",
        });
      }
    } else {
      this.stopTween();
      if (this.graphics) {
        this.graphics.clear();
        this.graphics.setVisible(false);
        this.graphics.setAlpha(BREATH_MAX_ALPHA);
      }
    }
  }

  /**
   * Releases graphics and tween resources.
   */
  public destroy(): void {
    this.show(false, false);
    if (this.graphics) {
      this.graphics.destroy();
      this.graphics = null;
    }
  }

  private stopTween(): void {
    if (this.breathTween) {
      this.breathTween.stop();
      this.breathTween = null;
    }
  }

  private draw(): void {
    if (!this.graphics || !this.isActive) return;
    const g = this.graphics;
    g.clear();

    const w = this.width;
    const h = this.height;
    const baseRadius = Math.max(4, this.radius);

    for (const layer of HALO_LAYERS) {
      const rectW = w + layer.pad * 2;
      const rectH = h + layer.pad * 2;
      g.lineStyle(layer.lineWidth, layer.color, layer.alpha);
      g.strokeRoundedRect(-rectW / 2, -rectH / 2, rectW, rectH, baseRadius + layer.pad * 0.85);
    }
  }
}

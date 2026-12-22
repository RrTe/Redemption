// client/src/ui/effects/ShieldBorderEffect.ts
import Phaser from "phaser";

const SHIELD_OUTER_GOLD = 0xd4af37;
const SHIELD_CORE_GOLD = 0xf2d16b;
const SHIELD_INNER_CYAN = 0x67e8f9;
const SHIELD_CYAN_HALO = 0x22d3ee;

const OUTER_HALO_ALPHA = 0.22;
const CORE_GOLD_ALPHA = 0.92;
const INNER_CYAN_ALPHA = 0.78;
const CYAN_HALO_ALPHA = 0.18;
const CORNER_ACCENT_ALPHA = 0.95;

const BREATH_DURATION_MS = 2600;
const BREATH_MIN_ALPHA = 0.78;
const BREATH_MAX_ALPHA = 1.0;

/**
 * Calm, refined golden-cyan double shield frame rendered around protected cards
 * (`card.isProtected`). Visually distinct from flame/particle highlight borders.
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
   * Updates the shield frame dimensions to match the card size.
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
   * Shows or hides the shield border frame with optional calm breathing animation.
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
    const r = this.radius;
    const x = -w / 2;
    const y = -h / 2;

    // 1. Soft outer golden shield aura
    g.lineStyle(6, SHIELD_OUTER_GOLD, OUTER_HALO_ALPHA);
    g.strokeRoundedRect(x - 3, y - 3, w + 6, h + 6, r + 3);

    // 2. Crisp outer gold shield rim
    g.lineStyle(2.2, SHIELD_CORE_GOLD, CORE_GOLD_ALPHA);
    g.strokeRoundedRect(x - 1.5, y - 1.5, w + 3, h + 3, r + 1.5);

    // 3. Soft cyan protective seam halo
    const inset = 3;
    g.lineStyle(4, SHIELD_CYAN_HALO, CYAN_HALO_ALPHA);
    g.strokeRoundedRect(x + inset, y + inset, w - inset * 2, h - inset * 2, Math.max(2, r - 2));

    // 4. Crisp inner cyan shield seam
    g.lineStyle(1.4, SHIELD_INNER_CYAN, INNER_CYAN_ALPHA);
    g.strokeRoundedRect(x + inset, y + inset, w - inset * 2, h - inset * 2, Math.max(2, r - 2));

    // 5. Delicate geometric shield corner brackets
    const cap = Math.max(6, Math.min(14, w * 0.14));
    const bx = x - 1.5;
    const by = y - 1.5;
    const bw = w + 3;
    const bh = h + 3;

    g.lineStyle(2.6, SHIELD_INNER_CYAN, CORNER_ACCENT_ALPHA);
    // Top-left
    g.beginPath();
    g.moveTo(bx, by + cap);
    g.lineTo(bx, by + r);
    g.moveTo(bx + r, by);
    g.lineTo(bx + cap, by);
    // Top-right
    g.moveTo(bx + bw - cap, by);
    g.lineTo(bx + bw - r, by);
    g.moveTo(bx + bw, by + r);
    g.lineTo(bx + bw, by + cap);
    // Bottom-right
    g.moveTo(bx + bw, by + bh - cap);
    g.lineTo(bx + bw, by + bh - r);
    g.moveTo(bx + bw - r, by + bh);
    g.lineTo(bx + bw - cap, by + bh);
    // Bottom-left
    g.moveTo(bx + cap, by + bh);
    g.lineTo(bx + r, by + bh);
    g.moveTo(bx, by + bh - r);
    g.lineTo(bx, by + bh - cap);
    g.strokePath();
  }
}

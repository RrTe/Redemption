// client/src/ui/effects/ShieldBorderEffect.ts
import Phaser from "phaser";

const HALO_DEEP_CONTRAST = 0x022c22;
const HALO_EMERALD_CORE = 0x10b981;
const HALO_EMERALD_BRIGHT = 0x34d399;
const HALO_EMERALD_HIGHLIGHT = 0x6ee7b7;

const OUTER_GLOW_LAYERS = [
  { pad: 9.5, lineWidth: 8.0, color: HALO_EMERALD_CORE, alpha: 0.14 },
  { pad: 7.0, lineWidth: 6.0, color: HALO_EMERALD_CORE, alpha: 0.24 },
  { pad: 4.8, lineWidth: 4.2, color: HALO_EMERALD_CORE, alpha: 0.38 },
  { pad: 3.0, lineWidth: 3.0, color: HALO_EMERALD_BRIGHT, alpha: 0.56 },
] as const;

const CRISP_RIM_LAYERS = [
  // Razor-sharp dark emerald contrast line between card edge and outer glow
  { pad: 2.0, lineWidth: 2.4, color: HALO_DEEP_CONTRAST, alpha: 0.96 },
  // Luminous inner emerald light edge hugging the card border
  { pad: 0.8, lineWidth: 1.6, color: HALO_EMERALD_BRIGHT, alpha: 0.92 },
  { pad: 0.5, lineWidth: 0.9, color: HALO_EMERALD_HIGHLIGHT, alpha: 0.95 },
] as const;

const INNER_EDGE_GLOW_LAYERS = [
  // Subtle inner rim highlight without darkening or overlapping the card center
  { pad: -1.3, lineWidth: 1.4, color: HALO_EMERALD_BRIGHT, alpha: 0.34 },
  { pad: -2.6, lineWidth: 2.0, color: HALO_EMERALD_CORE, alpha: 0.14 },
] as const;

const BRACKET_LAYERS = [
  { lineWidth: 5.0, color: HALO_DEEP_CONTRAST, alpha: 0.92 },
  { lineWidth: 2.8, color: HALO_EMERALD_BRIGHT, alpha: 0.98 },
  { lineWidth: 1.2, color: HALO_EMERALD_HIGHLIGHT, alpha: 1.0 },
] as const;

const BRACKET_OUTER_PAD = 2.6;
const BRACKET_MIN_LEN = 12;
const BRACKET_MAX_LEN = 26;
const BRACKET_LEN_RATIO = 0.2;

const BREATH_DURATION_MS = 3200;
const BREATH_MIN_ALPHA = 0.68;
const BREATH_MAX_ALPHA = 0.92;
const RIM_STATIC_ALPHA = 1.0;

const SHIMMER_DURATION_MS = 1500;
const SHIMMER_BAND_SLANT = 0.42;
const SHIMMER_PRIMARY_WIDTH_RATIO = 0.22;
const SHIMMER_SECONDARY_WIDTH_RATIO = 0.08;
const SHIMMER_ALPHA_MAX = 0.55;

/**
 * Calm, high-contrast rectangular emerald glow halo with luminous corner brackets
 * and a fine inner edge glow for protected cards (`card.isProtected`).
 * Keeps the idle state serene for side-by-side Territory readability and plays a
 * masked diagonal shimmer sweep once on activation (`false -> true`) and on hover.
 */
export class ShieldBorderEffect {
  private scene: Phaser.Scene;
  private container: Phaser.GameObjects.Container;
  private width: number;
  private height: number;
  private radius: number;

  private glowGraphics: Phaser.GameObjects.Graphics | null = null;
  private rimGraphics: Phaser.GameObjects.Graphics | null = null;
  private shimmerGraphics: Phaser.GameObjects.Graphics | null = null;
  private shimmerMaskGraphics: Phaser.GameObjects.Graphics | null = null;
  private shimmerMask: Phaser.Display.Masks.GeometryMask | null = null;
  private breathTween: Phaser.Tweens.Tween | null = null;
  private shimmerTween: Phaser.Tweens.Tween | null = null;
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
      this.drawShimmerMask();
    }
  }

  /**
   * Shows or hides the emerald halo with a subtle shimmer and optional activation sweep.
   */
  public show(visible: boolean, animate: boolean = true): void {
    if (this.isActive === visible) {
      if (visible) {
        this.bringLayersToTop();
      }
      return;
    }
    this.isActive = visible;

    if (visible) {
      if (!this.glowGraphics) {
        this.glowGraphics = this.scene.add.graphics();
        this.container.add(this.glowGraphics);
      }
      if (!this.rimGraphics) {
        this.rimGraphics = this.scene.add.graphics();
        this.container.add(this.rimGraphics);
      }
      this.bringLayersToTop();
      this.glowGraphics.setVisible(true);
      this.glowGraphics.setAlpha(BREATH_MAX_ALPHA);
      this.rimGraphics.setVisible(true);
      this.rimGraphics.setAlpha(RIM_STATIC_ALPHA);
      this.draw();

      if (animate) {
        this.breathTween = this.scene.tweens.add({
          targets: this.glowGraphics,
          alpha: { from: BREATH_MAX_ALPHA, to: BREATH_MIN_ALPHA },
          duration: BREATH_DURATION_MS,
          yoyo: true,
          repeat: -1,
          ease: "Sine.easeInOut",
        });
        this.playShimmer();
      }
    } else {
      this.stopBreathTween();
      this.stopShimmer();
      if (this.glowGraphics) {
        this.glowGraphics.clear();
        this.glowGraphics.setVisible(false);
        this.glowGraphics.setAlpha(BREATH_MAX_ALPHA);
      }
      if (this.rimGraphics) {
        this.rimGraphics.clear();
        this.rimGraphics.setVisible(false);
        this.rimGraphics.setAlpha(RIM_STATIC_ALPHA);
      }
    }
  }

  /**
   * Plays a single masked diagonal shimmer sweep across the card face when protected.
   * Ignored if protection is inactive or a sweep is already in progress.
   */
  public playShimmer(allowWhenInactive: boolean = false): void {
    if (!this.isActive && !allowWhenInactive) return;
    if (!this.scene || !this.container.active) return;
    if (this.shimmerTween && this.shimmerTween.isPlaying()) return;

    this.ensureShimmerObjects();
    if (!this.shimmerGraphics || !this.shimmerMask) return;

    this.drawShimmerMask();
    this.syncMask();
    this.drawShimmerBands();

    const slantOffset = this.height * SHIMMER_BAND_SLANT;
    const bandHalfW = Math.max(10, this.width * SHIMMER_PRIMARY_WIDTH_RATIO);
    const startX = -this.width / 2 - slantOffset - bandHalfW * 1.6;
    const endX = this.width / 2 + slantOffset + bandHalfW * 1.6;

    this.shimmerGraphics.setVisible(true);
    this.shimmerGraphics.setPosition(startX, 0);
    this.shimmerGraphics.setAlpha(SHIMMER_ALPHA_MAX);
    this.bringLayersToTop();

    this.shimmerTween = this.scene.tweens.add({
      targets: this.shimmerGraphics,
      x: endX,
      alpha: { from: SHIMMER_ALPHA_MAX, to: 0.12 },
      duration: SHIMMER_DURATION_MS,
      ease: "Cubic.easeInOut",
      onUpdate: () => {
        this.syncMask();
      },
      onComplete: () => {
        this.shimmerTween = null;
        if (this.shimmerGraphics) {
          this.shimmerGraphics.setVisible(false);
        }
      },
    });
  }

  /**
   * Keeps the shimmer geometry mask aligned with the card container's transform.
   */
  public syncMask(): void {
    if (!this.shimmerMaskGraphics || !this.container.active) return;
    if (this.container.parentContainer) {
      const matrix = this.container.getWorldTransformMatrix();
      this.shimmerMaskGraphics.setPosition(matrix.tx, matrix.ty);
      this.shimmerMaskGraphics.setRotation(matrix.rotation);
      this.shimmerMaskGraphics.setScale(matrix.scaleX, matrix.scaleY);
    } else {
      this.shimmerMaskGraphics.setPosition(this.container.x, this.container.y);
      this.shimmerMaskGraphics.setRotation(this.container.rotation);
      this.shimmerMaskGraphics.setScale(this.container.scaleX, this.container.scaleY);
    }
  }

  /**
   * Releases graphics, mask, and tween resources.
   */
  public destroy(): void {
    this.show(false, false);
    if (this.glowGraphics) {
      this.glowGraphics.destroy();
      this.glowGraphics = null;
    }
    if (this.rimGraphics) {
      this.rimGraphics.destroy();
      this.rimGraphics = null;
    }
    if (this.shimmerGraphics) {
      this.shimmerGraphics.clearMask();
      this.shimmerGraphics.destroy();
      this.shimmerGraphics = null;
    }
    if (this.shimmerMaskGraphics) {
      this.shimmerMaskGraphics.destroy();
      this.shimmerMaskGraphics = null;
    }
    this.shimmerMask = null;
  }

  private ensureShimmerObjects(): void {
    if (!this.shimmerMaskGraphics) {
      this.shimmerMaskGraphics = this.scene.add.graphics().setVisible(false);
      this.shimmerMask = this.shimmerMaskGraphics.createGeometryMask();
    }
    if (!this.shimmerGraphics) {
      this.shimmerGraphics = this.scene.add.graphics();
      this.shimmerGraphics.setBlendMode(Phaser.BlendModes.ADD);
      this.shimmerGraphics.setVisible(false);
      if (this.shimmerMask) {
        this.shimmerGraphics.setMask(this.shimmerMask);
      }
      this.container.add(this.shimmerGraphics);
    }
  }

  private bringLayersToTop(): void {
    if (this.glowGraphics) {
      this.container.bringToTop(this.glowGraphics);
    }
    if (this.shimmerGraphics) {
      this.container.bringToTop(this.shimmerGraphics);
    }
    if (this.rimGraphics) {
      this.container.bringToTop(this.rimGraphics);
    }
  }

  private stopBreathTween(): void {
    if (this.breathTween) {
      this.breathTween.stop();
      this.breathTween = null;
    }
  }

  private stopShimmer(): void {
    if (this.shimmerTween) {
      this.shimmerTween.stop();
      this.shimmerTween = null;
    }
    if (this.shimmerGraphics) {
      this.shimmerGraphics.clear();
      this.shimmerGraphics.setVisible(false);
    }
  }

  private draw(): void {
    if (!this.isActive) return;
    const baseRadius = Math.max(4, this.radius);

    if (this.glowGraphics) {
      this.strokeLayers(this.glowGraphics, OUTER_GLOW_LAYERS, baseRadius, true);
    }
    if (this.rimGraphics) {
      this.rimGraphics.clear();
      this.strokeLayers(this.rimGraphics, INNER_EDGE_GLOW_LAYERS, baseRadius, false);
      this.strokeLayers(this.rimGraphics, CRISP_RIM_LAYERS, baseRadius, false);
      this.drawCornerBrackets(this.rimGraphics, baseRadius);
    }
  }

  private drawShimmerMask(): void {
    if (!this.shimmerMaskGraphics) return;
    const baseRadius = Math.max(4, this.radius);
    this.shimmerMaskGraphics.clear();
    this.shimmerMaskGraphics.fillStyle(0xffffff, 1);
    this.shimmerMaskGraphics.fillRoundedRect(
      -this.width / 2,
      -this.height / 2,
      this.width,
      this.height,
      baseRadius,
    );
  }

  private drawShimmerBands(): void {
    if (!this.shimmerGraphics) return;
    const h = this.height * 1.15;
    const halfH = h / 2;
    const skewX = halfH * SHIMMER_BAND_SLANT;
    const mainW = Math.max(10, this.width * SHIMMER_PRIMARY_WIDTH_RATIO);
    const subW = Math.max(4, this.width * SHIMMER_SECONDARY_WIDTH_RATIO);

    this.shimmerGraphics.clear();

    // Soft wide emerald halo band
    this.fillSkewedBand(this.shimmerGraphics, 0, mainW * 1.5, halfH, skewX, HALO_EMERALD_CORE, 0.28);
    // Crisp bright center reflection
    this.fillSkewedBand(this.shimmerGraphics, 0, mainW * 0.65, halfH, skewX, HALO_EMERALD_HIGHLIGHT, 0.72);
    // Thin trailing glint
    this.fillSkewedBand(
      this.shimmerGraphics,
      -mainW * 0.95,
      subW,
      halfH,
      skewX,
      HALO_EMERALD_BRIGHT,
      0.55,
    );
  }

  private fillSkewedBand(
    graphics: Phaser.GameObjects.Graphics,
    centerX: number,
    width: number,
    halfH: number,
    skewX: number,
    color: number,
    alpha: number,
  ): void {
    const halfW = width / 2;
    graphics.fillStyle(color, alpha);
    graphics.beginPath();
    graphics.moveTo(centerX - halfW + skewX, -halfH);
    graphics.lineTo(centerX + halfW + skewX, -halfH);
    graphics.lineTo(centerX + halfW - skewX, halfH);
    graphics.lineTo(centerX - halfW - skewX, halfH);
    graphics.closePath();
    graphics.fillPath();
  }

  private strokeLayers(
    graphics: Phaser.GameObjects.Graphics,
    layers: ReadonlyArray<{ pad: number; lineWidth: number; color: number; alpha: number }>,
    baseRadius: number,
    clearFirst: boolean,
  ): void {
    if (clearFirst) {
      graphics.clear();
    }
    for (const layer of layers) {
      const rectW = this.width + layer.pad * 2;
      const rectH = this.height + layer.pad * 2;
      const r = Math.max(2, baseRadius + layer.pad * 0.85);
      graphics.lineStyle(layer.lineWidth, layer.color, layer.alpha);
      graphics.strokeRoundedRect(-rectW / 2, -rectH / 2, rectW, rectH, r);
    }
  }

  private drawCornerBrackets(
    graphics: Phaser.GameObjects.Graphics,
    baseRadius: number,
  ): void {
    const hw = this.width / 2 + BRACKET_OUTER_PAD;
    const hh = this.height / 2 + BRACKET_OUTER_PAD;
    const armLen = Phaser.Math.Clamp(
      Math.min(this.width, this.height) * BRACKET_LEN_RATIO,
      BRACKET_MIN_LEN,
      BRACKET_MAX_LEN,
    );
    const r = Math.min(baseRadius + BRACKET_OUTER_PAD * 0.85, armLen * 0.65);

    for (const layer of BRACKET_LAYERS) {
      graphics.lineStyle(layer.lineWidth, layer.color, layer.alpha);

      // Top-left corner
      graphics.beginPath();
      graphics.moveTo(-hw, -hh + armLen);
      graphics.lineTo(-hw, -hh + r);
      graphics.arc(-hw + r, -hh + r, r, Math.PI, Math.PI * 1.5, false);
      graphics.lineTo(-hw + armLen, -hh);
      graphics.strokePath();

      // Top-right corner
      graphics.beginPath();
      graphics.moveTo(hw - armLen, -hh);
      graphics.lineTo(hw - r, -hh);
      graphics.arc(hw - r, -hh + r, r, Math.PI * 1.5, 0, false);
      graphics.lineTo(hw, -hh + armLen);
      graphics.strokePath();

      // Bottom-right corner
      graphics.beginPath();
      graphics.moveTo(hw, hh - armLen);
      graphics.lineTo(hw, hh - r);
      graphics.arc(hw - r, hh - r, r, 0, Math.PI * 0.5, false);
      graphics.lineTo(hw - armLen, hh);
      graphics.strokePath();

      // Bottom-left corner
      graphics.beginPath();
      graphics.moveTo(-hw + armLen, hh);
      graphics.lineTo(-hw + r, hh);
      graphics.arc(-hw + r, hh - r, r, Math.PI * 0.5, Math.PI, false);
      graphics.lineTo(-hw, hh - armLen);
      graphics.strokePath();
    }
  }
}

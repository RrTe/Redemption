import Phaser from "phaser";
import { ActionIcon } from "./ActionIcon";
import type { ActionIconConfig } from "../types";
import { ViewportManager } from "../managers/ViewportManager";

export function computeRadialMenuRadius(
  baseRadius: number,
  itemCount: number,
  targetSize: number,
): number {
  if (itemCount <= 1) return baseRadius;
  const minArcSpacing = targetSize * 1.18;
  const dynamicRadius = Math.ceil((itemCount * minArcSpacing) / (2 * Math.PI));
  return Math.max(baseRadius, dynamicRadius);
}

/**
 * Computes responsive radial menu radius and icon size.
 * Desktop uses the exact original 8% / 8.3% vmin proportions;
 * Compact/Touch uses larger, crisp touch-friendly dimensions.
 */
export function computeRadialMenuMetrics(
  viewportWidth: number,
  viewportHeight: number,
  isCompact: boolean,
): { radius: number; iconSize: number } {
  const vminUnit = Math.min(viewportWidth, viewportHeight) / 100;
  if (!isCompact) {
    return {
      radius: vminUnit * 8,
      iconSize: vminUnit * 8.3,
    };
  }
  return {
    radius: Math.max(76, Math.round(vminUnit * 23)),
    iconSize: Math.max(58, Math.round(vminUnit * 18.5)),
  };
}

export class RadialMenu {
  private icons: ActionIcon[] = [];
  private pulseAmplitude = 0.1;
  private pulsePerSecond = 0.6;
  private scene: Phaser.Scene;
  private blocker: Phaser.GameObjects.Rectangle;
  private onClose?: () => void;
  private centerX: number;
  private centerY: number;

  constructor(
    scene: Phaser.Scene,
    centerX: number,
    centerY: number,
    radius: number,
    configs: ActionIconConfig[],
    onClose?: () => void,
    customTargetSize?: number,
  ) {
    this.scene = scene;
    this.centerX = centerX;
    this.centerY = centerY;
    this.onClose = onClose;

    // Erstelle einen unsichtbaren, bildschirmfüllenden Blocker,
    // der das Menü schließt, wenn man daneben klickt.
    this.blocker = this.scene.add
      .rectangle(
        this.scene.cameras.main.scrollX,
        this.scene.cameras.main.scrollY,
        this.scene.scale.width,
        this.scene.scale.height,
        0x000000,
        0.001, // Muss eine minimale Alpha haben, um interaktiv zu sein
      )
      .setOrigin(0)
      .setInteractive()
      .setDepth(3999); // Unter den Icons (4000), aber über allem anderen.

    this.blocker.on("pointerdown", () => this.close());
    const angleStep = (2 * Math.PI) / configs.length;
    
    // Layout Strategy: Icons scale relative to viewport min-dimension
    const isCompact = ViewportManager.isTouchPrimary() || ViewportManager.isCompactMode();
    const metrics = computeRadialMenuMetrics(
      this.scene.scale.width,
      this.scene.scale.height,
      isCompact,
    );
    const targetSize = customTargetSize !== undefined ? customTargetSize : metrics.iconSize;

    // Dynamic radius scales outward for larger menus so icons never overlap, while keeping small menus compact
    const effectiveRadius = computeRadialMenuRadius(radius, configs.length, targetSize);
    const margin = effectiveRadius + targetSize / 2;
    this.centerX = Phaser.Math.Clamp(centerX, margin, Math.max(margin, this.scene.scale.width - margin));
    this.centerY = Phaser.Math.Clamp(centerY, margin, Math.max(margin, this.scene.scale.height - margin));

    configs.forEach((config, index) => {
      const angle = index * angleStep - Math.PI / 2;

      const targetX = Math.round(this.centerX + effectiveRadius * Math.cos(angle));
      const targetY = Math.round(this.centerY + effectiveRadius * Math.sin(angle));

      const texture = this.scene.textures.get(config.iconKey);
      const frame = texture.getSourceImage();
      const maxDim = Math.max(frame.width || 1, frame.height || 1);
      const displayW = Math.max(1, Math.round((frame.width / maxDim) * targetSize));
      const displayH = Math.max(1, Math.round((frame.height / maxDim) * targetSize));
      const baseScale = targetSize / maxDim;
      const overshootScale = baseScale * 1.3;

      const icon = new ActionIcon(
        this.scene,
        this.centerX,
        this.centerY,
        config,
        baseScale,
        index * 10,
        this,
        { width: displayW, height: displayH },
      );
      icon.setScale(0);
      this.icons.push(icon);

      this.scene.game.events.emit("playSound", "MENU_OPEN"); // ✨ FIX: Globaler Event-Bus

      this.scene.tweens.add({
        targets: icon,
        x: targetX,
        y: targetY,
        scale: overshootScale,
        ease: "Back.Out",
        duration: 200,
        delay: index * 10,
      });
    });

    const totalDelay = configs.length * 10 + 200 + 300;
    this.scene.time.delayedCall(totalDelay, () => {
      this.scene.events.on("update", this.updatePulse, this);
    });
  }

  private updatePulse(time: number, delta: number) {
    const pulse =
      1 +
      this.pulseAmplitude *
        Math.sin((time * this.pulsePerSecond * 2 * Math.PI) / 1000);
    this.icons.forEach((icon) => {
      icon.applyPulse(pulse);
    });
  }

  public close() {
    this.scene.events.off("update", this.updatePulse, this);

    // Rufe den Callback auf, um den Zustand im Manager zu bereinigen.
    this.onClose?.();

    this.blocker.destroy();

    this.icons.forEach((icon, index) => {
      icon.disableInteractive();
      this.scene.tweens.add({
        targets: icon,
        x: this.centerX,
        y: this.centerY,
        scale: 0,
        ease: "Back.In",
        duration: 300,
        delay: index * 30,
        onComplete: () => {
          icon.setVisible(false);
          icon.destroy(); // ✨ WICHTIG: Aufräumen
        },
      });
    });
    this.icons = [];
  }
}

import Phaser from "phaser";
import type { ActionIconConfig } from "../types";
import { RadialMenu } from "./RadialMenu";
import { TooltipManager } from "../managers/TooltipManager";

export class ActionIcon extends Phaser.GameObjects.Image {
  private baseScaleX: number;
  private baseScaleY: number;
  private hoverScaleX: number;
  private hoverScaleY: number;
  private isHovered: boolean = false;
  private menu?: RadialMenu;

  constructor(
    scene: Phaser.Scene,
    x: number,
    y: number,
    config: ActionIconConfig,
    baseScale: number = 1,
    delayOffset: number = 0,
    menu?: RadialMenu,
    targetDisplaySize?: { width: number; height: number },
  ) {
    super(scene, x, y, config.iconKey);

    if (targetDisplaySize) {
      this.setDisplaySize(targetDisplaySize.width, targetDisplaySize.height);
      this.baseScaleX = this.scaleX;
      this.baseScaleY = this.scaleY;
    } else {
      this.baseScaleX = baseScale;
      this.baseScaleY = baseScale;
    }
    this.hoverScaleX = this.baseScaleX * 1.2;
    this.hoverScaleY = this.baseScaleY * 1.2;
    this.setOrigin(0.5);
    this.menu = menu;
    this.setDepth(4000); // ✨ NEU: Über allem anderen (Preview ist 3000)

    this.setInteractive({ useHandCursor: true });
    scene.add.existing(this);

    scene.time.delayedCall(200 + delayOffset, () => {
      scene.tweens.add({
        targets: this,
        scaleX: { from: this.baseScaleX * 1.3, to: this.baseScaleX },
        scaleY: { from: this.baseScaleY * 1.3, to: this.baseScaleY },
        ease: "Back.Out",
        duration: 300,
      });
    });

    this.on("pointerover", () => {
      this.isHovered = true;
      this.setTint(0xffffaa);
      scene.game.events.emit("playSound", "MENU_HOVER"); // ✨ FIX: Globaler Event-Bus
      if (config.actionKey) {
        const bounds = this.getBounds();
        const canvasRect = scene.game.canvas?.getBoundingClientRect?.();
        if (canvasRect) {
          const sx = canvasRect.width / (scene.scale.width || 1);
          const sy = canvasRect.height / (scene.scale.height || 1);
          TooltipManager.show(
            canvasRect.left + bounds.centerX * sx,
            canvasRect.top + bounds.top * sy,
            config.actionKey,
            "top",
            bounds.height * sy,
          );
        }
      }
    });

    this.on("pointerout", () => {
      this.isHovered = false;
      this.clearTint();
      TooltipManager.hide();
    });

    this.on("pointerdown", () => {
      TooltipManager.hide();
      scene.game.events.emit("playSound", "MENU_SELECT"); // ✨ FIX: Globaler Event-Bus
      this.menu?.close();
      config.callback();
    });
  }

  public applyPulse(pulseFactor: number) {
    const sx = this.isHovered ? this.hoverScaleX : this.baseScaleX;
    const sy = this.isHovered ? this.hoverScaleY : this.baseScaleY;
    this.setScale(sx * pulseFactor, sy * pulseFactor);
  }
}

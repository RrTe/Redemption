import Phaser from "phaser";
import {
  createGoldRayBurstLayers,
  type GoldRayBurstController,
} from "../utils/GoldRayBurstHelper";

export interface MenuTileData {
  id: string;
  imageKey: string;
  labelText: string;
  enabled: boolean;
  comingSoon: boolean;
  overlayImageKey?: string;
  action: () => void;
}

export class MenuTile {
  public container: Phaser.GameObjects.Container;
  private scene: Phaser.Scene;
  private rayAura: GoldRayBurstController;

  constructor(
    scene: Phaser.Scene,
    x: number,
    y: number,
    data: MenuTileData,
    targetWidth: number
  ) {
    this.scene = scene;
    this.container = scene.add.container(x, y);
    this.container.setData("id", data.id);

    // Get original texture size to calculate scale
    const texture = scene.textures.get(data.imageKey).getSourceImage();
    const originalW = texture ? texture.width : 500;
    const targetScale = targetWidth / originalW;

    const displayWidth = targetWidth;
    const displayHeight = texture ? texture.height * targetScale : 300;

    // 1. MTG Arena-style Rotating Golden Ray Flares (shared DRY helper)
    this.rayAura = createGoldRayBurstLayers(scene, this.container, displayWidth);

    // 2. Offset Shadow for 3D elevation look
    const shadow = scene.add.image(15, 15, data.imageKey);
    shadow.setScale(targetScale);
    shadow.setTint(0x000000);
    shadow.setAlpha(0.45);
    this.container.add(shadow);

    // 3. Main Image Button
    const btnImg = scene.add.image(0, 0, data.imageKey);
    btnImg.setScale(targetScale);
    btnImg.setInteractive({ useHandCursor: true });
    this.container.add(btnImg);

    let overlayImg: Phaser.GameObjects.Image | null = null;
    let overlayScaleX = 1;
    let overlayScaleY = 1;
    let overlayMaskGfx: Phaser.GameObjects.Graphics | null = null;

    if (data.overlayImageKey) {
      overlayImg = scene.add.image(0, 0, data.overlayImageKey);
      overlayImg.setDisplaySize(displayWidth, displayHeight);
      overlayScaleX = overlayImg.scaleX;
      overlayScaleY = overlayImg.scaleY;
      this.container.add(overlayImg);

      overlayMaskGfx = scene.make.graphics({ x: x, y: y });
      overlayMaskGfx.fillStyle(0xffffff);
      overlayMaskGfx.fillRoundedRect(
        -displayWidth / 2,
        -displayHeight / 2,
        displayWidth,
        displayHeight,
        20
      );
      overlayImg.setMask(overlayMaskGfx.createGeometryMask());
    }

    // 4. Rounded Corner Masks (using off-display-list graphics objects in world space so they render correctly)
    const maskGfx = scene.make.graphics({ x: x, y: y });
    maskGfx.fillStyle(0xffffff);
    maskGfx.fillRoundedRect(
      -displayWidth / 2,
      -displayHeight / 2,
      displayWidth,
      displayHeight,
      20
    );

    const shadowMaskGfx = scene.make.graphics({ x: x, y: y });
    shadowMaskGfx.fillStyle(0xffffff);
    shadowMaskGfx.fillRoundedRect(
      -displayWidth / 2 + 15,
      -displayHeight / 2 + 15,
      displayWidth,
      displayHeight,
      20
    );

    // Apply geometry masks
    btnImg.setMask(maskGfx.createGeometryMask());
    shadow.setMask(shadowMaskGfx.createGeometryMask());

    // 5. Darker Gold/Bronze Rounded Border outlining the image
    const border = scene.add.graphics();
    border.lineStyle(3, 0xb58c22, 0.95);
    border.strokeRoundedRect(
      -displayWidth / 2,
      -displayHeight / 2,
      displayWidth,
      displayHeight,
      20
    );
    this.container.add(border);

    // 6. Bitmap Text Label with subtle shadow below the button (auto-scaled on narrow portrait tiles)
    const isNarrowTile = targetWidth < 240;
    const labelFontSize = isNarrowTile
      ? Math.max(18, Math.min(36, Math.round(targetWidth * 0.17)))
      : 40;
    const labelOffsetY = isNarrowTile ? Math.round(displayHeight / 2 + 24) : displayHeight / 2 + 45;

    const labelShadow = scene.add.bitmapText(
      0,
      labelOffsetY + 2,
      "fairydust",
      data.labelText,
      labelFontSize
    );
    labelShadow.setOrigin(0.5);
    labelShadow.setTint(0x000000);
    labelShadow.setAlpha(0.8);
    this.container.add(labelShadow);

    // 7. Larger Bitmap Text Label placed below the button
    const label = scene.add.bitmapText(
      0,
      labelOffsetY,
      "fairydust",
      data.labelText,
      labelFontSize
    );
    label.setOrigin(0.5);
    label.setTint(0xfffae0);
    label.setDropShadow(3, 3, 0x000000, 0.8);

    if (isNarrowTile) {
      const maxLabelWidth = targetWidth * 1.1;
      const measuredLabelW = label.width || 0;
      if (measuredLabelW > maxLabelWidth) {
        const labelScale = maxLabelWidth / measuredLabelW;
        label.setScale(labelScale);
        labelShadow.setScale(labelScale);
      }
    }

    this.container.add(label);

    // 8. Render 'Coming Soon' ribbon if deactivated
    if (data.comingSoon) {
      btnImg.setTint(0x777777);
      shadow.setAlpha(0.2);
      border.setAlpha(0.3);

      const bannerGraphics = scene.add.graphics();
      const bannerW = targetWidth * 0.65;
      const bannerH = 22;

      bannerGraphics.fillStyle(0x8b0000, 0.9); // Deep dark red background
      bannerGraphics.fillRoundedRect(
        -bannerW / 2,
        btnImg.displayHeight / 2 - 16,
        bannerW,
        bannerH,
        4
      );

      bannerGraphics.lineStyle(1.5, 0xe9cd45, 0.85); // Gold outline
      bannerGraphics.strokeRoundedRect(
        -bannerW / 2,
        btnImg.displayHeight / 2 - 16,
        bannerW,
        bannerH,
        4
      );

      const bannerText = scene.add
        .text(0, btnImg.displayHeight / 2 - 5, "COMING SOON", {
          fontFamily: "'Segoe UI', 'Trebuchet MS', Arial, sans-serif",
          fontSize: "11px",
          fontStyle: "bold",
          color: "#e9cd45",
          stroke: "#000000",
          strokeThickness: 2,
        })
        .setOrigin(0.5);

      this.container.add(bannerGraphics);
      this.container.add(bannerText);
    }

    // 3D Lift & Elevation Hover Logic
    btnImg.on("pointerover", () => {
      scene.tweens.add({
        targets: [btnImg, border],
        y: -15,
        scale: (target) => (target === btnImg ? targetScale * 1.08 : 1.08),
        duration: 200,
        ease: "Cubic.easeOut",
      });

      if (overlayImg && overlayMaskGfx) {
        scene.tweens.add({
          targets: overlayImg,
          y: -15,
          scaleX: overlayScaleX * 1.08,
          scaleY: overlayScaleY * 1.08,
          duration: 200,
          ease: "Cubic.easeOut",
        });
        scene.tweens.add({
          targets: overlayMaskGfx,
          y: y - 15,
          scale: 1.08,
          duration: 200,
          ease: "Cubic.easeOut",
        });
      }

      scene.tweens.add({
        targets: maskGfx,
        y: y - 15,
        scale: 1.08,
        duration: 200,
        ease: "Cubic.easeOut",
      });

      scene.tweens.add({
        targets: shadow,
        y: 5,
        scale: targetScale * 1.05,
        alpha: 0.25,
        duration: 200,
        ease: "Cubic.easeOut",
      });

      scene.tweens.add({
        targets: shadowMaskGfx,
        y: y + 5,
        scale: 1.05,
        duration: 200,
        ease: "Cubic.easeOut",
      });

      this.rayAura.activate();
    });

    btnImg.on("pointerout", () => {
      scene.tweens.add({
        targets: [btnImg, border],
        y: 0,
        scale: (target) => (target === btnImg ? targetScale : 1.0),
        duration: 200,
        ease: "Cubic.easeOut",
      });

      if (overlayImg && overlayMaskGfx) {
        scene.tweens.add({
          targets: overlayImg,
          y: 0,
          scaleX: overlayScaleX,
          scaleY: overlayScaleY,
          duration: 200,
          ease: "Cubic.easeOut",
        });
        scene.tweens.add({
          targets: overlayMaskGfx,
          y: y,
          scale: 1.0,
          duration: 200,
          ease: "Cubic.easeOut",
        });
      }

      scene.tweens.add({
        targets: maskGfx,
        y: y,
        scale: 1.0,
        duration: 200,
        ease: "Cubic.easeOut",
      });

      scene.tweens.add({
        targets: shadow,
        y: 15,
        scale: targetScale,
        alpha: 0.45,
        duration: 200,
        ease: "Cubic.easeOut",
      });

      scene.tweens.add({
        targets: shadowMaskGfx,
        y: y,
        scale: 1.0,
        duration: 200,
        ease: "Cubic.easeOut",
      });

      this.rayAura.deactivate();
    });

    btnImg.on("pointerdown", data.action);
  }

  public destroy() {
    this.rayAura.destroy();
    this.container.destroy();
  }

  // Allow repositioning which updates the world coordinates of the masks
  public setPosition(x: number, y: number) {
    this.container.setPosition(x, y);
  }
}

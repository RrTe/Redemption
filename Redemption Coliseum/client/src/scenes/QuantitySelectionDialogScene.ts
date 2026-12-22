import Phaser from "phaser";

import { ViewportManager } from "../ui/managers/ViewportManager";
import {
  attachPhaserSceneViewBoardToggle,
  resetZoomOverlays,
} from "../ui/overlays/ModalBoardPeekHelper";

export interface QuantitySelectionDialogData {
  title: string;
  maxCount: number;
  minCount?: number; // ✨ NEU: Optionales Minimum (Standard: 1)
  onConfirm: (count: number, position: "top" | "bottom") => void;
  onCancel: () => void;
  enablePositionSelection?: boolean; // ✨ NEU: Steuert die Anzeige der Positionsauswahl
}

export class QuantitySelectionDialogScene extends Phaser.Scene {
  private count = 1;
  private position: "top" | "bottom" = "top";
  private dialogData!: QuantitySelectionDialogData;

  private countText!: Phaser.GameObjects.Text;
  private topButton!: Phaser.GameObjects.Container;
  private bottomButton!: Phaser.GameObjects.Container;

  constructor() {
    super("QuantitySelectionDialogScene");
  }

  init(data: QuantitySelectionDialogData) {
    this.dialogData = data;
    this.count = data.minCount ?? 1;
    this.position = "top";
    resetZoomOverlays(this);
  }

  create() {
    attachPhaserSceneViewBoardToggle(this, "QuantitySelectionDialogScene");
    const width = 400;
    const height = 350;
    const cx = this.scale.width / 2;
    const cy = this.scale.height / 2;

    // Overlay (dunkler Hintergrund) - bleibt unskaliert über den ganzen Bildschirm
    this.add
      .rectangle(0, 0, this.scale.width, this.scale.height, 0x000000, 0.6)
      .setOrigin(0)
      .setInteractive();

    // ✨ NEU: Container für alle Dialog-Elemente, um einfaches Skalieren zu ermöglichen
    const dialogContainer = this.add.container(cx, cy);

    // Responsive Skalierung anwenden
    const isSmallScreen = ViewportManager.isLowHeightProfile() || ViewportManager.isCompactMode();
    const scale = isSmallScreen ? 0.7 : 1.0;
    dialogContainer.setScale(scale);

    // Panel
    dialogContainer.add(
      this.add
        .rectangle(0, 0, width, height, 0x222222)
        .setStrokeStyle(2, 0x888888)
    );

    // Titel
    dialogContainer.add(
      this.add
        .text(0, -height / 2 + 30, this.dialogData.title, {
          fontSize: "24px",
          color: "#ffffff",
          fontStyle: "bold",
        })
        .setOrigin(0.5)
    );

    // --- Anzahl Auswahl ---
    const qtyY = -40;
    dialogContainer.add(
      this.add
        .text(0, qtyY - 40, `Quantity (Max: ${this.dialogData.maxCount}):`, {
          fontSize: "18px",
          color: "#aaaaaa",
        })
        .setOrigin(0.5)
    );

    dialogContainer.add(this.createButton(-80, qtyY, "-", () => this.updateCount(-1)));
    dialogContainer.add(this.createButton(80, qtyY, "+", () => this.updateCount(1)));

    this.countText = this.add
      .text(0, qtyY, this.count.toString(), {
        fontSize: "48px", // ✨ FIX: Größer, passend zu PileUI
        color: "#ffffff",
        fontStyle: "bold", // ✨ FIX: Fett
        stroke: "#000000", // ✨ FIX: Schwarzer Rand (Stroke)
        strokeThickness: 4,
      })
      .setOrigin(0.5);
    dialogContainer.add(this.countText);

    // --- Position Auswahl ---
    const posY = 60;
    // ✨ NEU: Nur anzeigen, wenn gewünscht (Standard: true)
    if (this.dialogData.enablePositionSelection !== false) {
      dialogContainer.add(
        this.add
          .text(0, posY - 40, "Position:", {
            fontSize: "18px",
            color: "#aaaaaa",
          })
          .setOrigin(0.5)
      );

      this.topButton = this.createPositionButton(-60, posY, "top");
      this.bottomButton = this.createPositionButton(60, posY, "bottom");
      dialogContainer.add([this.topButton, this.bottomButton]);
      this.updatePositionButtons();
    }

    // --- Aktions-Buttons ---
    const btnY = height / 2 - 40;

    // ✨ NEU: Styled Button "OK" (rechts)
    const okBtn = this.createStyledButton(80, btnY, "OK", () => {
      this.dialogData.onConfirm(this.count, this.position);
      this.close();
    });

    // ✨ NEU: Styled Button "Cancel" (links)
    const cancelBtn = this.createStyledButton(-80, btnY, "Cancel", () => {
      this.dialogData.onCancel();
      this.close();
    });

    dialogContainer.add([okBtn, cancelBtn]);
  }

  private createButton(
    x: number,
    y: number,
    label: string,
    callback: () => void,
  ) {
    const btn = this.add
      .text(x, y, label, {
        fontSize: "32px",
        color: "#ffffff",
        backgroundColor: "#444444",
        padding: { x: 15, y: 5 },
      })
      .setOrigin(0.5)
      .setInteractive({ useHandCursor: true });

    let timer: Phaser.Time.TimerEvent | undefined;

    const stopTimer = () => {
      if (timer) {
        timer.remove();
        timer = undefined;
      }
    };

    btn.on("pointerdown", () => {
      callback();
      timer = this.time.addEvent({
        delay: 400,
        callback: () => {
          timer = this.time.addEvent({
            delay: 100,
            callback: callback,
            loop: true,
          });
        },
      });
    });

    btn.on("pointerup", stopTimer);
    btn.on("pointerout", stopTimer);

    return btn;
  }

  /**
   * ✨ NEU: Erstellt einen Button im Pergament-Stil (wie SelectionDialogScene).
   */
  private createStyledButton(
    x: number,
    y: number,
    label: string,
    callback: () => void,
  ) {
    const container = this.add.container(x, y);
    const bg = this.add.image(0, 0, "button_parchment");
    bg.setDisplaySize(130, 50); // Passende Größe für den Dialog

    const fontSize = 24;
    const yOffset = fontSize * -0.25;
    const text = this.add.bitmapText(0, yOffset, "fairydust", label, fontSize);
    text.setOrigin(0.5);
    text.setTint(0xf4f6e1);
    text.setDropShadow(2, 2, 0x000000, 0.7);

    container.add([bg, text]);
    container.setSize(130, 50);
    container.setInteractive({ useHandCursor: true });

    container.on("pointerover", () => bg.setTint(0xdddddd));
    container.on("pointerout", () => bg.clearTint());
    container.on("pointerdown", callback);

    return container;
  }

  private createPositionButton(x: number, y: number, type: "top" | "bottom") {
    const container = this.add.container(x, y);
    const bg = this.add
      .rectangle(0, 0, 100, 50, 0x333333)
      .setStrokeStyle(2, 0x666666);

    // ✨ NEU: Icon-Bild anstelle von gezeichneten Pfeilen
    const iconKey =
      type === "top"
        ? "icon_from_top_of_pile"
        : "icon_from_bottom_of_pile";
    const icon = this.add.image(0, 0, iconKey);

    // Dynamische Größe anpassen, um in den Button zu passen, Seitenverhältnis beibehalten
    const padding = 10;
    icon.displayHeight = 50 - padding * 2;
    icon.scaleX = icon.scaleY;

    container.add([bg, icon]);
    container.setSize(100, 50);
    container.setInteractive({ useHandCursor: true });

    container.on("pointerdown", () => {
      this.position = type;
      this.updatePositionButtons();
    });

    // Referenz speichern für Highlighting
    container.setData("bg", bg);
    container.setData("icon", icon); // ✨ NEU: Icon-Referenz für Tint-Änderung

    return container;
  }

  private updateCount(delta: number) {
    const newCount = this.count + delta;
    const min = this.dialogData.minCount ?? 1;
    if (newCount >= min && newCount <= this.dialogData.maxCount) {
      this.count = newCount;
      this.countText.setText(this.count.toString());
    }
  }

  private updatePositionButtons() {
    const topBg = this.topButton.getData("bg") as Phaser.GameObjects.Rectangle;
    const botBg = this.bottomButton.getData(
      "bg",
    ) as Phaser.GameObjects.Rectangle;
    const topIcon = this.topButton.getData("icon") as Phaser.GameObjects.Image;
    const botIcon = this.bottomButton.getData("icon") as Phaser.GameObjects.Image;

    if (this.position === "top") {
      topBg.setStrokeStyle(3, 0x00ff00); // Grün markiert
      topIcon.setTint(0xffffff); // Weiß (aktiv)
      botBg.setStrokeStyle(2, 0x666666);
      botIcon.setTint(0x999999); // Grau (inaktiv)
    } else {
      topBg.setStrokeStyle(2, 0x666666);
      topIcon.setTint(0x999999); // Grau (inaktiv)
      botBg.setStrokeStyle(3, 0x00ff00); // Grün markiert
      botIcon.setTint(0xffffff); // Weiß (aktiv)
    }
  }

  private close() {
    this.scene.resume("CardGame");
    this.scene.stop();
  }
}

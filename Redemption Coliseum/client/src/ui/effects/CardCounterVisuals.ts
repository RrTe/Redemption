import Phaser from "phaser";
import type { CardUI } from "../CardUI";
import type { CardVisuals } from "./CardVisuals";
import { UI_STRINGS } from "../../constants/uiStrings";
import { ZONES } from "../../../../shared/zones";

/**
 * Manages visual counter badges and modified stat indicators on a card.
 * Adheres to biblical-historical aesthetic standards without sci-fi/neon effects.
 */
export class CardCounterVisuals {
  private scene: Phaser.Scene;
  private cardUI: CardUI;
  private visuals: CardVisuals;
  private paralyzeText: Phaser.GameObjects.Text;
  private setasideText: Phaser.GameObjects.Text;
  private poisonText: Phaser.GameObjects.Text;
  private diseaseText: Phaser.GameObjects.Text;
  private negBadgeContainer: Phaser.GameObjects.Container;
  private statBadgeContainer: Phaser.GameObjects.Container;
  private statBadgeBg: Phaser.GameObjects.Graphics;
  private statBadgeText: Phaser.GameObjects.Text;

  constructor(scene: Phaser.Scene, cardUI: CardUI, visuals: CardVisuals) {
    this.scene = scene;
    this.cardUI = cardUI;
    this.visuals = visuals;

    const textStyle: Phaser.Types.GameObjects.Text.TextStyle = {
      fontFamily: "Georgia, serif",
      fontSize: "14px",
      color: "#ffff00",
      fontStyle: "bold",
      stroke: "#000000",
      strokeThickness: 4,
    };

    this.paralyzeText = scene.add
      .text(0, 0, "", textStyle)
      .setOrigin(0.5, 0.5)
      .setVisible(false);

    this.setasideText = scene.add
      .text(0, 0, "", textStyle)
      .setOrigin(0.5, 0.5)
      .setVisible(false);

    // Stat modification badge (e.g. "(7/9)")
    this.statBadgeContainer = scene.add.container(0, 0).setVisible(false);
    this.statBadgeBg = scene.add.graphics();
    this.statBadgeText = scene.add.text(0, 0, "", {
      fontFamily: "Georgia, serif",
      fontSize: "13px",
      color: "#f5edd6",
      fontStyle: "bold",
      stroke: "#1a120b",
      strokeThickness: 3,
    }).setOrigin(0.5, 0.5);

    this.statBadgeContainer.add([this.statBadgeBg, this.statBadgeText]);

    // Negated status pill (compact monochrome badge complementing photo-negative FX)
    this.negBadgeContainer = scene.add.container(0, 0).setVisible(false);
    const negBg = scene.add.graphics();
    negBg.fillStyle(0x0f172a, 0.92);
    negBg.fillRoundedRect(-20, -9, 40, 18, 4);
    negBg.lineStyle(1.5, 0xf8fafc, 0.9);
    negBg.strokeRoundedRect(-20, -9, 40, 18, 4);
    const negTxt = scene.add.text(0, 0, UI_STRINGS.CARD_STATUS.NEG_BADGE, {
      fontFamily: "Arial, sans-serif",
      fontSize: "10px",
      color: "#f8fafc",
      fontStyle: "bold",
    }).setOrigin(0.5);
    this.negBadgeContainer.add([negBg, negTxt]);

    // Poison counter text matching SA: X / P: X style in poison green
    this.poisonText = scene.add
      .text(0, 0, "", {
        fontFamily: "Georgia, serif",
        fontSize: "14px",
        color: "#4ade80",
        fontStyle: "bold",
        stroke: "#000000",
        strokeThickness: 4,
      })
      .setOrigin(0.5, 0.5)
      .setVisible(false);

    // Disease counter text matching SA: X / P: X / PSN: X style in disease lime-amber
    this.diseaseText = scene.add
      .text(0, 0, "", {
        fontFamily: "Georgia, serif",
        fontSize: "14px",
        color: "#bef264",
        fontStyle: "bold",
        stroke: "#000000",
        strokeThickness: 4,
      })
      .setOrigin(0.5, 0.5)
      .setVisible(false);

    // Attach to CardUI container
    this.cardUI.add([
      this.paralyzeText,
      this.setasideText,
      this.poisonText,
      this.diseaseText,
      this.negBadgeContainer,
      this.statBadgeContainer,
    ]);
  }

  public onUpdateSize() {
    const width = this.cardUI.width;
    const height = this.cardUI.height;
    const fontSizeNum = Math.round(height * 0.15);
    const fontSize = `${fontSizeNum}px`;

    this.paralyzeText
      .setFontSize(fontSize)
      .setY(-height / 2 + 5 + fontSizeNum / 2);
    this.setasideText
      .setFontSize(fontSize)
      .setY(height / 2 - 5 - fontSizeNum / 2);
    this.poisonText
      .setFontSize(fontSize)
      .setY(
        this.paralyzeText.visible
          ? -height / 2 + 8 + fontSizeNum * 1.5
          : -height / 2 + 5 + fontSizeNum / 2,
      );
    const diseaseStackIndex =
      (this.paralyzeText.visible ? 1 : 0) + (this.poisonText.visible ? 1 : 0);
    this.diseaseText
      .setFontSize(fontSize)
      .setY(-height / 2 + 5 + fontSizeNum / 2 + diseaseStackIndex * (fontSizeNum + 3));

    // Position stat badge in upper right corner of card
    const badgeX = width / 2 - 24;
    const badgeY = -height / 2 + 16;
    this.statBadgeContainer.setPosition(badgeX, badgeY);

    // Position NEG pill bottom-center (or slightly above SA text if both active)
    this.negBadgeContainer.setPosition(0, height / 2 - 14);

    if (this.paralyzeText.visible) this.cardUI.bringToTop(this.paralyzeText);
    if (this.setasideText.visible) this.cardUI.bringToTop(this.setasideText);
    if (this.poisonText.visible) this.cardUI.bringToTop(this.poisonText);
    if (this.diseaseText.visible) this.cardUI.bringToTop(this.diseaseText);
    if (this.negBadgeContainer.visible) this.cardUI.bringToTop(this.negBadgeContainer);
    if (this.statBadgeContainer.visible) this.cardUI.bringToTop(this.statBadgeContainer);
  }

  public update() {
    if (!this.cardUI.cardData) return;

    const paralyzeValue = this.getCounter("paralyze");
    if (paralyzeValue > 0) {
      this.paralyzeText.setText(`P: ${paralyzeValue}`).setVisible(true);
      this.cardUI.bringToTop(this.paralyzeText);
    } else {
      this.paralyzeText.setVisible(false);
    }

    const setasideValue = this.getCounter("setaside");
    const isPhysicallySetAside =
      this.cardUI.cardData.zone === ZONES.SET_ASIDE ||
      Boolean(this.cardUI.cardData.isSetAside);
    const isSetAsideActive = setasideValue > 0 || isPhysicallySetAside;
    if (isSetAsideActive) {
      this.setasideText
        .setText(setasideValue > 0 ? `SA: ${setasideValue}` : "SA")
        .setVisible(true);
      this.cardUI.bringToTop(this.setasideText);
    } else {
      this.setasideText.setVisible(false);
    }

    const isNegated = Boolean((this.cardUI.cardData as any)?.isNegated) && !this.cardUI.isCurrentlyFaceDown();
    if (isNegated) {
      this.negBadgeContainer.setPosition(0, isSetAsideActive ? this.cardUI.height / 2 - 34 : this.cardUI.height / 2 - 14);
      this.negBadgeContainer.setVisible(true);
      this.cardUI.bringToTop(this.negBadgeContainer);
    } else {
      this.negBadgeContainer.setVisible(false);
    }

    const poisonValue = this.getCounter("poison");
    if (poisonValue > 0 && !this.cardUI.isCurrentlyFaceDown()) {
      const fontSizeNum = Math.round(this.cardUI.height * 0.15);
      this.poisonText
        .setText(`PSN: ${poisonValue}`)
        .setFontSize(`${fontSizeNum}px`)
        .setY(
          paralyzeValue > 0
            ? -this.cardUI.height / 2 + 8 + fontSizeNum * 1.5
            : -this.cardUI.height / 2 + 5 + fontSizeNum / 2,
        )
        .setVisible(true);
      this.cardUI.bringToTop(this.poisonText);
    } else {
      this.poisonText.setVisible(false);
    }

    const diseaseValue = this.getCounter("disease");
    if (diseaseValue > 0 && !this.cardUI.isCurrentlyFaceDown()) {
      const fontSizeNum = Math.round(this.cardUI.height * 0.15);
      const stackIdx = (paralyzeValue > 0 ? 1 : 0) + (poisonValue > 0 ? 1 : 0);
      this.diseaseText
        .setText(`DIS: ${diseaseValue}`)
        .setFontSize(`${fontSizeNum}px`)
        .setY(-this.cardUI.height / 2 + 5 + fontSizeNum / 2 + stackIdx * (fontSizeNum + 3))
        .setVisible(true);
      this.cardUI.bringToTop(this.diseaseText);
    } else {
      this.diseaseText.setVisible(false);
    }

    this.visuals.updateParalyzeEffect(paralyzeValue > 0);
    this.visuals.updateSetAsideEffect(isSetAsideActive);

    this._updateStatBadge();
    this.syncRotation();
  }

  /**
   * Counter-rotates all status and counter badges so their text always stays
   * upright and readable regardless of card rotation (e.g. 180° opponent cards).
   */
  public syncRotation(): void {
    const counterRotation = -this.cardUI.rotation;
    this.paralyzeText.setRotation(counterRotation);
    this.setasideText.setRotation(counterRotation);
    this.poisonText.setRotation(counterRotation);
    this.diseaseText.setRotation(counterRotation);
    this.negBadgeContainer.setRotation(counterRotation);
    this.statBadgeContainer.setRotation(counterRotation);
  }

  /**
   * Updates the modified stats badge (X/Y) if dynamic counter modifiers are present.
   * @private
   */
  private _updateStatBadge() {
    const card = this.cardUI.cardData;
    if (!card) {
      this.statBadgeContainer.setVisible(false);
      return;
    }

    const strMod = this.getCounter("strength_mod") + this.getCounter("strength");
    const toughMod = this.getCounter("toughness_mod") + this.getCounter("toughness");

    // Only display badge when stats are actively modified from base
    if (strMod === 0 && toughMod === 0) {
      this.statBadgeContainer.setVisible(false);
      return;
    }

    const parseBase = (val: any): number => {
      if (typeof val === "number") return Math.round(val);
      if (!val || typeof val !== "string") return 0;
      const parsed = parseInt(val.trim(), 10);
      return isNaN(parsed) ? 0 : parsed;
    };

    const baseStr = parseBase(card.Strength);
    const baseTough = parseBase(card.Toughness);
    const effStr = baseStr + strMod;
    const effTough = baseTough + toughMod;

    const badgeString = `(${effStr}/${effTough})`;
    this.statBadgeText.setText(badgeString);

    // Tint text: warm green if overall boosted, warm terracotta if reduced, ivory if mixed
    if (strMod >= 0 && toughMod >= 0) {
      this.statBadgeText.setColor("#a6e3a1");
    } else if (strMod <= 0 && toughMod <= 0) {
      this.statBadgeText.setColor("#f38ba8");
    } else {
      this.statBadgeText.setColor("#f9e2af");
    }

    // Redraw subtle background pill
    const textBounds = this.statBadgeText.getBounds();
    const padX = 6;
    const padY = 3;
    const bw = Math.max(36, textBounds.width + padX * 2);
    const bh = textBounds.height + padY * 2;

    this.statBadgeBg.clear();
    // Dark leather / wax background pill with subtle gold-brass border
    this.statBadgeBg.fillStyle(0x181412, 0.88);
    this.statBadgeBg.fillRoundedRect(-bw / 2, -bh / 2, bw, bh, 4);
    this.statBadgeBg.lineStyle(1.5, 0xc29b38, 0.95);
    this.statBadgeBg.strokeRoundedRect(-bw / 2, -bh / 2, bw, bh, 4);

    this.statBadgeContainer.setVisible(true);
    this.cardUI.bringToTop(this.statBadgeContainer);
  }

  public getCounter(key: string): number {
    const counters: any = this.cardUI.cardData?.counters;
    if (!counters) return 0;
    return (typeof counters.get === "function" ? counters.get(key) : counters[key]) || 0;
  }
}
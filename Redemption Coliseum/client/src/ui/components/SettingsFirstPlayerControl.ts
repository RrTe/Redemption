// client/src/ui/components/SettingsFirstPlayerControl.ts
import Phaser from "phaser";
import type { FirstPlayerMethod } from "../../managers/SettingsManager";
import { FIRST_PLAYER_METHOD_LIST } from "../../../../shared/firstPlayerConstants.js";
import { UI_STRINGS } from "../../constants/uiStrings";
import { ViewportManager } from "../managers/ViewportManager";

const COLOR_ACTIVE = 0xebce4c;
const COLOR_INACTIVE = 0xbf7d41;
const COLOR_STROKE_ACTIVE = 0x3b210e;
const COLOR_LABEL_BADGE_BG = 0x1c0f07;
const COLOR_LABEL_BADGE_BORDER = 0xd4af37;
const COLOR_TEXT_DARK = "#26140c";
const COLOR_LABEL_BRIGHT = "#fff2a6";

const METHOD_ICONS: Record<FirstPlayerMethod, string> = {
  dice: "🎲",
  coin: "🪙",
  rps: "✂️",
  rarity_draw: "🃏",
  auto: "⚡",
};

export interface SettingsFirstPlayerControlOptions {
  scene: Phaser.Scene;
  container: Phaser.GameObjects.Container;
  x: number;
  y: number;
  width: number;
  initialMethod: FirstPlayerMethod;
  onSelect: (method: FirstPlayerMethod) => void;
  attachTooltip: (target: any, getText: () => string) => void;
}

/**
 * Renders a 5-segment parchment-styled selector for the Starting Player Draw Method
 * inside `SettingsDialogScene` ("Dice Roll", "Coin Flip", "Rock-Paper-Scissors", "Rarity Draw", "Automatic")
 * with a large, high-contrast Coliseum label plate below the 5 icons.
 */
export function buildSettingsFirstPlayerControl(
  opts: SettingsFirstPlayerControlOptions,
): void {
  const { scene, container, x, y, width, onSelect, attachTooltip } = opts;
  const resolution = ViewportManager.getTextResolution();
  const iconX = x - width / 2 - 40;
  const startX = x - width / 2;
  const methods = FIRST_PLAYER_METHOD_LIST as readonly FirstPlayerMethod[];
  const gap = 5;
  const pillW = Math.floor((width - gap * (methods.length - 1)) / methods.length);
  const pillH = 34;

  let activeMethod: FirstPlayerMethod = opts.initialMethod;

  const leadIcon = scene.add
    .text(iconX, y, "🏁", {
      fontSize: "28px",
      color: COLOR_TEXT_DARK,
      resolution,
    })
    .setOrigin(0.5)
    .setShadow(2, 2, "rgba(0,0,0,0.65)", 2);
  container.add(leadIcon);
  attachTooltip(leadIcon, () =>
    UI_STRINGS.SETTINGS.FIRST_PLAYER_METHOD_TOOLTIP(
      UI_STRINGS.SETTINGS.FIRST_PLAYER_METHODS[activeMethod],
    ),
  );

  const labelY = y + 34;
  const labelBadgeW = width + 14;
  const labelBadgeH = 26;
  const labelBadgeBg = scene.add.graphics();
  labelBadgeBg.fillStyle(0x000000, 0.35);
  labelBadgeBg.fillRoundedRect(
    x - labelBadgeW / 2 + 2,
    labelY - labelBadgeH / 2 + 2,
    labelBadgeW,
    labelBadgeH,
    7,
  );
  labelBadgeBg.fillStyle(COLOR_LABEL_BADGE_BG, 0.92);
  labelBadgeBg.fillRoundedRect(
    x - labelBadgeW / 2,
    labelY - labelBadgeH / 2,
    labelBadgeW,
    labelBadgeH,
    7,
  );
  labelBadgeBg.lineStyle(1.5, COLOR_LABEL_BADGE_BORDER, 0.95);
  labelBadgeBg.strokeRoundedRect(
    x - labelBadgeW / 2,
    labelY - labelBadgeH / 2,
    labelBadgeW,
    labelBadgeH,
    7,
  );
  container.add(labelBadgeBg);

  const selectedLabel = scene.add
    .text(x, labelY, "", {
      fontFamily: "'Segoe UI', 'Trebuchet MS', Arial, sans-serif",
      fontSize: "16px",
      fontStyle: "bold",
      color: COLOR_LABEL_BRIGHT,
      stroke: "#090401",
      strokeThickness: 3,
      resolution,
    })
    .setOrigin(0.5)
    .setShadow(1, 2, "rgba(0,0,0,0.85)", 3);
  container.add(selectedLabel);

  const pills: Array<{
    method: FirstPlayerMethod;
    bg: Phaser.GameObjects.Graphics;
    cx: number;
    iconTxt: Phaser.GameObjects.Text;
  }> = [];

  const redrawAll = () => {
    selectedLabel.setText(UI_STRINGS.SETTINGS.FIRST_PLAYER_METHODS[activeMethod]);
    for (const pill of pills) {
      const isSelected = pill.method === activeMethod;
      pill.bg.clear();
      pill.bg.fillStyle(0x000000, 0.38);
      pill.bg.fillRoundedRect(
        pill.cx - pillW / 2 + 2,
        y - pillH / 2 + 2,
        pillW,
        pillH,
        8,
      );
      pill.bg.fillStyle(isSelected ? COLOR_ACTIVE : COLOR_INACTIVE, 1);
      pill.bg.fillRoundedRect(
        pill.cx - pillW / 2,
        y - pillH / 2,
        pillW,
        pillH,
        8,
      );
      pill.bg.lineStyle(
        isSelected ? 2.4 : 1.2,
        COLOR_STROKE_ACTIVE,
        isSelected ? 0.98 : 0.5,
      );
      pill.bg.strokeRoundedRect(
        pill.cx - pillW / 2,
        y - pillH / 2,
        pillW,
        pillH,
        8,
      );
      pill.iconTxt.setAlpha(isSelected ? 1 : 0.8);
      pill.iconTxt.setScale(isSelected ? 1.12 : 0.96);
    }
  };

  methods.forEach((method, idx) => {
    const cx = startX + idx * (pillW + gap) + pillW / 2;
    const bg = scene.add.graphics();
    const iconTxt = scene.add
      .text(cx, y, METHOD_ICONS[method], {
        fontSize: "19px",
        color: COLOR_TEXT_DARK,
        resolution,
      })
      .setOrigin(0.5)
      .setShadow(1, 1, "rgba(0,0,0,0.45)", 1);
    const hitArea = scene.add
      .rectangle(cx, y, pillW, pillH, 0x000000, 0)
      .setInteractive({ useHandCursor: true });

    attachTooltip(hitArea, () =>
      UI_STRINGS.SETTINGS.FIRST_PLAYER_METHOD_TOOLTIP(
        UI_STRINGS.SETTINGS.FIRST_PLAYER_METHODS[method],
      ),
    );
    hitArea.on("pointerdown", () => {
      if (activeMethod === method) return;
      activeMethod = method;
      redrawAll();
      onSelect(method);
    });

    container.add([bg, iconTxt, hitArea]);
    pills.push({ method, bg, cx, iconTxt });
  });

  redrawAll();
}

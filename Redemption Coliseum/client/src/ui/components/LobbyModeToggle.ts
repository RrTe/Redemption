// client/src/ui/components/LobbyModeToggle.ts
import Phaser from "phaser";
import { TooltipManager } from "../managers/TooltipManager";
import { type SoundManager } from "../../managers/SoundManager";
import { UI_STRINGS } from "../../constants/uiStrings";

const TOTAL_WIDTH = 300;
const PILL_GAP = 10;
const PILL_WIDTH = (TOTAL_WIDTH - PILL_GAP) / 2; // 145px -> 145 + 10 + 145 = 300px
const PILL_HEIGHT = 36;
const PILL_RADIUS = 6;
const ICON_SIZE = 18;

interface ModeSegment {
  isArena: boolean;
  bg: Phaser.GameObjects.Graphics;
  icon: Phaser.GameObjects.Image;
  label: Phaser.GameObjects.BitmapText;
  hitZone: Phaser.GameObjects.Zone;
  centerX: number;
  tooltipKey: string;
}

/**
 * Two-option segmented mode selector ("Standard" | "Arena") matching the exact
 * 300x36 dimensions and dark bronze/gold aesthetic of LobbyDifficultySelector.
 */
export class LobbyModeToggle {
  private container: Phaser.GameObjects.Container;
  private segments: ModeSegment[] = [];
  private soundManager?: SoundManager;
  private isArena: boolean = false;
  private onChange?: (isArena: boolean) => void;

  public readonly totalWidth: number = TOTAL_WIDTH;
  public readonly totalHeight: number = PILL_HEIGHT;

  constructor(
    scene: Phaser.Scene,
    soundManager?: SoundManager,
    onChange?: (isArena: boolean) => void,
  ) {
    this.soundManager = soundManager;
    this.onChange = onChange;
    this.container = scene.add.container(0, 0).setDepth(20);

    const specs = [
      {
        isArena: false,
        iconKey: "icon_standard",
        text: UI_STRINGS.ROOM_MODE.STANDARD_SHORT_LABEL,
        tooltipKey: "mode_standard",
        centerX: -(PILL_WIDTH / 2 + PILL_GAP / 2),
      },
      {
        isArena: true,
        iconKey: "icon_arena",
        text: UI_STRINGS.ROOM_MODE.ARENA_SHORT_LABEL,
        tooltipKey: "mode_arena",
        centerX: PILL_WIDTH / 2 + PILL_GAP / 2,
      },
    ];

    for (const spec of specs) {
      const bg = scene.add.graphics();
      const icon = scene.add
        .image(spec.centerX - 38, 0, spec.iconKey)
        .setDisplaySize(ICON_SIZE, ICON_SIZE);
      const label = scene.add
        .bitmapText(spec.centerX + 10, -3, "fairydust", spec.text, 20)
        .setOrigin(0.5);
      const hitZone = scene.add
        .zone(spec.centerX, 0, PILL_WIDTH, PILL_HEIGHT)
        .setInteractive({ useHandCursor: true });

      hitZone.on("pointerdown", () => {
        if (this.isArena !== spec.isArena) {
          this.setMode(spec.isArena, true);
        }
      });
      hitZone.on("pointerover", () => {
        const bounds = hitZone.getBounds();
        TooltipManager.show(bounds.centerX, bounds.top, spec.tooltipKey);
      });
      hitZone.on("pointerout", () => {
        TooltipManager.hide();
      });

      this.container.add([bg, icon, label, hitZone]);
      this.segments.push({
        isArena: spec.isArena,
        bg,
        icon,
        label,
        hitZone,
        centerX: spec.centerX,
        tooltipKey: spec.tooltipKey,
      });
    }

    this.updateVisuals();
  }

  public setMode(isArena: boolean, notify = true): void {
    this.isArena = isArena;
    this.soundManager?.playSound("UI_TOGGLE");
    this.updateVisuals();
    if (notify && this.onChange) {
      this.onChange(this.isArena);
    }
  }

  public getMode(): boolean {
    return this.isArena;
  }

  public setPosition(x: number, y: number, scale = 1): void {
    this.container.setPosition(x, y);
    this.container.setScale(scale);
  }

  public setVisible(visible: boolean): void {
    this.container.setVisible(visible);
  }

  private updateVisuals(): void {
    for (const seg of this.segments) {
      const isActive = seg.isArena === this.isArena;
      const x = seg.centerX - PILL_WIDTH / 2;
      const y = -PILL_HEIGHT / 2;

      seg.bg.clear();
      if (isActive) {
        seg.bg.fillStyle(0x2b1d10, 0.92);
        seg.bg.fillRoundedRect(x, y, PILL_WIDTH, PILL_HEIGHT, PILL_RADIUS);
        seg.bg.lineStyle(2, 0xd4af37, 1);
        seg.bg.strokeRoundedRect(x, y, PILL_WIDTH, PILL_HEIGHT, PILL_RADIUS);
        seg.label.setTint(0xfff2c2).setAlpha(1.0);
        seg.icon.setAlpha(1.0);
      } else {
        seg.bg.fillStyle(0x000000, 0.5);
        seg.bg.fillRoundedRect(x, y, PILL_WIDTH, PILL_HEIGHT, PILL_RADIUS);
        seg.bg.lineStyle(1, 0x666666, 0.7);
        seg.bg.strokeRoundedRect(x, y, PILL_WIDTH, PILL_HEIGHT, PILL_RADIUS);
        seg.label.setTint(0xcccccc).setAlpha(0.7);
        seg.icon.setAlpha(0.55);
      }
    }
  }

  public destroy(): void {
    this.container.destroy();
  }
}

// client/src/ui/components/LobbyDifficultySelector.ts
import Phaser from "phaser";
import {
  BOT_DIFFICULTY_LIST,
  DEFAULT_BOT_DIFFICULTY,
  type BotDifficulty,
} from "../../../../shared/botConstants.js";
import { type SoundManager } from "../../managers/SoundManager";
import { UI_STRINGS } from "../../constants/uiStrings";

const PILL_WIDTH = 74;
const PILL_HEIGHT = 32;
const PILL_GAP = 8;
const PILL_RADIUS = 6;

interface DifficultySegment {
  difficulty: BotDifficulty;
  bg: Phaser.GameObjects.Graphics;
  label: Phaser.GameObjects.BitmapText;
  hitZone: Phaser.GameObjects.Zone;
  centerX: number;
}

/**
 * Compact three-option difficulty selector (Easy / Normal / Hard) styled to match
 * the Lobby parchment & gold aesthetic. Emits selection changes via callback.
 */
export class LobbyDifficultySelector {
  private container: Phaser.GameObjects.Container;
  private segments: DifficultySegment[] = [];
  private soundManager?: SoundManager;
  private selected: BotDifficulty = DEFAULT_BOT_DIFFICULTY;
  private onChange?: (difficulty: BotDifficulty) => void;

  public readonly totalWidth: number;
  public readonly totalHeight: number = PILL_HEIGHT;

  constructor(
    scene: Phaser.Scene,
    soundManager?: SoundManager,
    onChange?: (difficulty: BotDifficulty) => void,
    initialDifficulty: BotDifficulty = DEFAULT_BOT_DIFFICULTY,
  ) {
    this.soundManager = soundManager;
    this.onChange = onChange;
    this.selected = initialDifficulty;

    const count = BOT_DIFFICULTY_LIST.length;
    this.totalWidth = count * PILL_WIDTH + (count - 1) * PILL_GAP;
    this.container = scene.add.container(0, 0).setDepth(20);

    const startX = -this.totalWidth / 2 + PILL_WIDTH / 2;

    BOT_DIFFICULTY_LIST.forEach((difficulty, idx) => {
      const centerX = startX + idx * (PILL_WIDTH + PILL_GAP);
      const bg = scene.add.graphics();
      const labelText = UI_STRINGS.SINGLE_PLAYER.DIFFICULTY_LABELS[difficulty];

      const label = scene.add
        .bitmapText(centerX, -3, "fairydust", labelText, 20)
        .setOrigin(0.5);

      const hitZone = scene.add
        .zone(centerX, 0, PILL_WIDTH, PILL_HEIGHT)
        .setInteractive({ useHandCursor: true });

      hitZone.on("pointerdown", () => {
        if (this.selected !== difficulty) {
          this.setDifficulty(difficulty, true);
        }
      });

      this.container.add([bg, label, hitZone]);
      this.segments.push({ difficulty, bg, label, hitZone, centerX });
    });

    this.updateVisuals();
  }

  public setDifficulty(difficulty: BotDifficulty, notify = true): void {
    this.selected = difficulty;
    this.soundManager?.playSound("UI_TOGGLE");
    this.updateVisuals();
    if (notify && this.onChange) {
      this.onChange(this.selected);
    }
  }

  public getDifficulty(): BotDifficulty {
    return this.selected;
  }

  public setPosition(x: number, y: number, scale = 1): void {
    this.container.setPosition(x, y);
    this.container.setScale(scale);
  }

  public setVisible(visible: boolean): void {
    this.container.setVisible(visible);
  }

  public setAlpha(alpha: number): void {
    this.container.setAlpha(alpha);
  }

  private updateVisuals(): void {
    for (const seg of this.segments) {
      const isActive = seg.difficulty === this.selected;
      const x = seg.centerX - PILL_WIDTH / 2;
      const y = -PILL_HEIGHT / 2;

      seg.bg.clear();
      if (isActive) {
        seg.bg.fillStyle(0xebce4c, 0.28);
        seg.bg.fillRoundedRect(x, y, PILL_WIDTH, PILL_HEIGHT, PILL_RADIUS);
        seg.bg.lineStyle(2, 0xffe44d, 1);
        seg.bg.strokeRoundedRect(x, y, PILL_WIDTH, PILL_HEIGHT, PILL_RADIUS);
        seg.label.setTint(0xffe44d).setAlpha(1.0);
      } else {
        seg.bg.fillStyle(0x000000, 0.5);
        seg.bg.fillRoundedRect(x, y, PILL_WIDTH, PILL_HEIGHT, PILL_RADIUS);
        seg.bg.lineStyle(1, 0x666666, 0.7);
        seg.bg.strokeRoundedRect(x, y, PILL_WIDTH, PILL_HEIGHT, PILL_RADIUS);
        seg.label.setTint(0xcccccc).setAlpha(0.7);
      }
    }
  }

  public destroy(): void {
    this.container.destroy();
  }
}

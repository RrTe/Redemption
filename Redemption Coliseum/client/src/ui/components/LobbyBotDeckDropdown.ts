// client/src/ui/components/LobbyBotDeckDropdown.ts
import Phaser from "phaser";
import {
  BOT_DECK_IDS,
  DEFAULT_BOT_DECK_ID,
  type BotDeckId,
} from "../../../../shared/botConstants.js";
import { UI_STRINGS } from "../../constants/uiStrings";
import { type SoundManager } from "../../managers/SoundManager";

const DROPDOWN_WIDTH = 300;
const ROW_HEIGHT = 36;
const PADDING_Y = 8;
const DIVIDER_GAP = 8;
const CORNER_RADIUS = 8;
const FONT_SIZE = 20;

const ORDERED_BOT_DECK_IDS: readonly BotDeckId[] = [
  BOT_DECK_IDS.TOURNAMENT_META,
  BOT_DECK_IDS.TACTICAL,
  BOT_DECK_IDS.STARTER,
  BOT_DECK_IDS.STRESS_COVENANT_CONVERT,
  BOT_DECK_IDS.STRESS_TRIGGER_ARTIFACT,
];

interface DropdownRow {
  hitZone: Phaser.GameObjects.Zone;
  hoverBg: Phaser.GameObjects.Graphics;
  label: Phaser.GameObjects.BitmapText;
  activeMarker?: Phaser.GameObjects.Graphics;
  presetId?: BotDeckId;
  yCenter: number;
}

export interface LobbyBotDeckDropdownCallbacks {
  onSelectPreset: (deckId: BotDeckId) => void;
  onSelectCustom: () => void;
}

/**
 * Compact Phaser dropdown overlay for choosing a built-in bot deck preset
 * or launching the custom deck file picker.
 */
export class LobbyBotDeckDropdown {
  private scene: Phaser.Scene;
  private soundManager?: SoundManager;
  private callbacks: LobbyBotDeckDropdownCallbacks;
  private backdrop: Phaser.GameObjects.Zone;
  private container: Phaser.GameObjects.Container;
  private panelBg: Phaser.GameObjects.Graphics;
  private rows: DropdownRow[] = [];
  private isOpen = false;
  private activePresetId: BotDeckId = DEFAULT_BOT_DECK_ID;
  private isCustomActive = false;
  private readonly panelHeight: number;

  constructor(
    scene: Phaser.Scene,
    callbacks: LobbyBotDeckDropdownCallbacks,
    soundManager?: SoundManager,
  ) {
    this.scene = scene;
    this.callbacks = callbacks;
    this.soundManager = soundManager;

    const totalItems = ORDERED_BOT_DECK_IDS.length + 1;
    this.panelHeight = PADDING_Y * 2 + totalItems * ROW_HEIGHT + DIVIDER_GAP;

    this.backdrop = scene.add
      .zone(0, 0, scene.scale.width, scene.scale.height)
      .setOrigin(0, 0)
      .setDepth(49)
      .setInteractive()
      .setVisible(false);

    this.backdrop.on("pointerdown", () => {
      this.close();
    });

    this.container = scene.add.container(0, 0).setDepth(50).setVisible(false);
    this.panelBg = scene.add.graphics();
    this.container.add(this.panelBg);

    this.buildPanelGraphics();
    this.buildRows();
  }

  private buildPanelGraphics(): void {
    const halfW = DROPDOWN_WIDTH / 2;
    this.panelBg.clear();
    this.panelBg.fillStyle(0x101622, 0.96);
    this.panelBg.fillRoundedRect(0 - halfW, 0, DROPDOWN_WIDTH, this.panelHeight, CORNER_RADIUS);
    this.panelBg.lineStyle(2, 0xb8860b, 1);
    this.panelBg.strokeRoundedRect(0 - halfW, 0, DROPDOWN_WIDTH, this.panelHeight, CORNER_RADIUS);

    const dividerY = PADDING_Y + ORDERED_BOT_DECK_IDS.length * ROW_HEIGHT + DIVIDER_GAP / 2;
    this.panelBg.lineStyle(1, 0xb8860b, 0.55);
    this.panelBg.beginPath();
    this.panelBg.moveTo(-halfW + 12, dividerY);
    this.panelBg.lineTo(halfW - 12, dividerY);
    this.panelBg.strokePath();
  }

  private buildRows(): void {
    ORDERED_BOT_DECK_IDS.forEach((deckId, idx) => {
      const yCenter = PADDING_Y + idx * ROW_HEIGHT + ROW_HEIGHT / 2;
      const labelText = UI_STRINGS.SINGLE_PLAYER.BOT_DECK_LABELS[deckId];
      const row = this.createRow(yCenter, labelText, deckId, () => {
        this.soundManager?.playSound("UI_TOGGLE");
        this.close();
        this.callbacks.onSelectPreset(deckId);
      });
      this.rows.push(row);
    });

    const customYCenter =
      PADDING_Y + ORDERED_BOT_DECK_IDS.length * ROW_HEIGHT + DIVIDER_GAP + ROW_HEIGHT / 2;
    const customRow = this.createRow(
      customYCenter,
      UI_STRINGS.SINGLE_PLAYER.BOT_DECK_CUSTOM_OPTION,
      undefined,
      () => {
        this.soundManager?.playSound("UI_TOGGLE");
        this.close();
        this.callbacks.onSelectCustom();
      },
    );
    this.rows.push(customRow);
  }

  private createRow(
    yCenter: number,
    text: string,
    presetId: BotDeckId | undefined,
    onClick: () => void,
  ): DropdownRow {
    const hoverBg = this.scene.add.graphics();
    const label = this.scene.add
      .bitmapText(0, yCenter - 3, "fairydust", text, FONT_SIZE)
      .setOrigin(0.5)
      .setTint(presetId ? 0xffe44d : 0xd8ecff);

    const activeMarker = presetId ? this.scene.add.graphics() : undefined;

    const hitZone = this.scene.add
      .zone(0, yCenter, DROPDOWN_WIDTH - 8, ROW_HEIGHT)
      .setInteractive({ useHandCursor: true });

    const row: DropdownRow = {
      hitZone,
      hoverBg,
      label,
      activeMarker,
      presetId,
      yCenter,
    };

    hitZone.on("pointerover", () => {
      this.drawRowHover(row, true);
    });
    hitZone.on("pointerout", () => {
      this.drawRowHover(row, false);
    });
    hitZone.on("pointerdown", () => {
      onClick();
    });

    this.container.add([hoverBg, label]);
    if (activeMarker) {
      this.container.add(activeMarker);
    }
    this.container.add(hitZone);
    return row;
  }

  private drawRowHover(row: DropdownRow, hovered: boolean): void {
    row.hoverBg.clear();
    if (!hovered) return;
    const halfW = (DROPDOWN_WIDTH - 12) / 2;
    row.hoverBg.fillStyle(0xebce4c, 0.22);
    row.hoverBg.fillRoundedRect(
      -halfW,
      row.yCenter - ROW_HEIGHT / 2 + 2,
      DROPDOWN_WIDTH - 12,
      ROW_HEIGHT - 4,
      5,
    );
  }

  private refreshRowStates(): void {
    const markerX = -DROPDOWN_WIDTH / 2 + 18;
    for (const row of this.rows) {
      const isSelected = Boolean(
        !this.isCustomActive && row.presetId && row.presetId === this.activePresetId,
      );
      if (row.presetId) {
        row.label.setTint(isSelected ? 0xfff4a3 : 0xcccccc);
        row.label.setAlpha(isSelected ? 1.0 : 0.88);
      } else {
        row.label.setTint(this.isCustomActive ? 0xfff4a3 : 0x9fd3ff);
      }
      if (row.activeMarker) {
        row.activeMarker.clear();
        if (isSelected) {
          row.activeMarker.fillStyle(0xffe44d, 1);
          row.activeMarker.fillCircle(markerX, row.yCenter, 4);
        }
      }
    }
  }

  public toggle(
    anchorX: number,
    anchorBottomY: number,
    scale: number,
    activePresetId: BotDeckId,
    isCustomActive: boolean,
  ): void {
    if (this.isOpen) {
      this.close();
      return;
    }
    this.open(anchorX, anchorBottomY, scale, activePresetId, isCustomActive);
  }

  public open(
    anchorX: number,
    anchorBottomY: number,
    scale: number,
    activePresetId: BotDeckId,
    isCustomActive: boolean,
  ): void {
    this.activePresetId = activePresetId;
    this.isCustomActive = isCustomActive;
    this.refreshRowStates();

    this.backdrop.setSize(this.scene.scale.width, this.scene.scale.height);
    this.backdrop.setVisible(true);

    const maxBottom = this.scene.scale.height - 16;
    const scaledHeight = this.panelHeight * scale;
    let posY = anchorBottomY;
    if (posY + scaledHeight > maxBottom) {
      posY = Math.max(12, anchorBottomY - scaledHeight - 44 * scale);
    }

    this.container.setPosition(anchorX, posY);
    this.container.setScale(scale);
    this.container.setVisible(true);
    this.isOpen = true;
  }

  public close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.container.setVisible(false);
    this.backdrop.setVisible(false);
    for (const row of this.rows) {
      row.hoverBg.clear();
    }
  }

  public destroy(): void {
    this.close();
    this.backdrop.destroy();
    this.container.destroy();
  }
}

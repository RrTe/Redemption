// client/src/scenes/ConfirmationDialogScene.ts
import Phaser from "phaser";
import { SoundManager } from "../managers/SoundManager";
import { PreviewManager } from "../ui/managers/PreviewManager";
import { CardDetailOverlay } from "../ui/overlays/CardDetailOverlay";
import { UI_STRINGS } from "../constants/uiStrings";
import {
  attachPhaserSceneViewBoardToggle,
  resetZoomOverlays,
} from "../ui/overlays/ModalBoardPeekHelper";

export interface ConfirmationDialogDestinationOption {
  destination: string;
  label: string;
  abilityId: string;
  disabled?: boolean;
  choiceLabel?: string;
}

export interface ConfirmationDialogChoice {
  abilityId: string;
  label: string;
  action?: string;
  disabled?: boolean;
  destinationOptions?: ConfirmationDialogDestinationOption[];
}

export interface ConfirmationDialogData {
  title?: string;
  message: string;
  confirmLabel?: string;
  declineLabel?: string;
  onConfirm: () => void;
  onDecline: () => void;
  choices?: ConfirmationDialogChoice[];
  allowDecline?: boolean;
  onSelectChoice?: (choice: ConfirmationDialogChoice) => void;
  cardImageFile?: string;
  templateId?: string;
  cardData?: any;
}

/**
 * A modal scene for yes/no confirmation prompts (e.g. undo requests, optional abilities).
 * Styled in dark glassmorphism with double gold borders and HUD-themed action buttons.
 */
export class ConfirmationDialogScene extends Phaser.Scene {
  private dialogData!: ConfirmationDialogData;
  private soundManager!: SoundManager;
  private previewManager!: PreviewManager;
  private onResize = () => {
    if (this.scene.isActive()) {
      this.scene.restart(this.dialogData);
    }
  };

  constructor() {
    super("ConfirmationDialogScene");
  }

  init(data: ConfirmationDialogData) {
    this.dialogData = data;
    this.soundManager = this.registry.get("soundManager");
    this.previewManager = new PreviewManager(this);
    resetZoomOverlays(this);
    this.events.once("shutdown", () => {
      this.previewManager?.hide();
      this.game.events.off("viewport-changed", this.onResize, this);
    });
  }

  create() {
    this.game.events.on("viewport-changed", this.onResize, this);
    attachPhaserSceneViewBoardToggle(this, "ConfirmationDialogScene");

    const hasCard = Boolean(this.dialogData.cardImageFile);
    const hasChoices = Boolean(this.dialogData.choices && this.dialogData.choices.length > 0);
    const allowDecline = this.dialogData.allowDecline !== false;
    const choiceCount = hasChoices ? this.dialogData.choices!.length : 0;
    const firstWithDest = hasChoices
      ? this.dialogData.choices!.find(
          (c) => Array.isArray(c.destinationOptions) && c.destinationOptions.length > 1
        )
      : undefined;
    const destinationOptions = firstWithDest?.destinationOptions || [];
    const hasDestinationSelector = destinationOptions.length > 1;
    const rawChoiceBtnH = choiceCount >= 5 ? 30 : 36;
    const rawChoiceGap = choiceCount >= 5 ? 5 : 6;
    const buttonsTopOffsetRaw = hasCard ? 248 : 136;
    const destExtraRaw = hasDestinationSelector ? (rawChoiceBtnH + rawChoiceGap * 2) : 0;
    const declineExtraRaw = allowDecline ? (rawChoiceBtnH + rawChoiceGap) : 0;
    const buttonsBlockRawH = hasChoices
      ? choiceCount * (rawChoiceBtnH + rawChoiceGap) - rawChoiceGap + destExtraRaw + declineExtraRaw
      : 0;

    const baseW = hasCard ? 520 : 480;
    const baseH = hasChoices
      ? Math.max(hasCard ? 410 : 330, buttonsTopOffsetRaw + buttonsBlockRawH + 24)
      : (hasCard ? 320 : 240);
    const totalVisualH = hasCard ? (baseH + 90) : baseH;

    // Responsive scaling factor based on current viewport
    const scaleFactor = Math.min(
      1,
      (this.scale.width * 0.92) / baseW,
      (this.scale.height * 0.90) / totalVisualH
    );

    const width = Math.round(baseW * scaleFactor);
    const height = Math.round(baseH * scaleFactor);
    const cx = this.scale.width / 2;
    const cy = hasCard
      ? this.scale.height / 2 + Math.round(45 * scaleFactor)
      : this.scale.height / 2;
    const panelTop = cy - height / 2;

    // Overlay (dimmed background absorbing pointer input)
    this.add
      .rectangle(0, 0, this.scale.width, this.scale.height, 0x000000, 0.65)
      .setOrigin(0, 0)
      .setInteractive();

    // Dark glassmorphism panel with double gold borders
    const bg = this.add.graphics();
    bg.fillStyle(0x0f172a, 0.96);
    bg.fillRoundedRect(cx - width / 2, cy - height / 2, width, height, 14);
    bg.lineStyle(2, 0xd4af37, 1);
    bg.strokeRoundedRect(cx - width / 2, cy - height / 2, width, height, 14);
    bg.lineStyle(1, 0xd4af37, 0.35);
    bg.strokeRoundedRect(cx - width / 2 + 5, cy - height / 2 + 5, width - 10, height - 10, 10);

    if (hasCard && this.dialogData.cardImageFile) {
      this.renderCardThumbnail(cx, panelTop + Math.round(15 * scaleFactor), scaleFactor);
    }

    const titleY = hasChoices
      ? (hasCard ? panelTop + Math.round(148 * scaleFactor) : panelTop + Math.round(42 * scaleFactor))
      : (hasCard ? cy - Math.round(8 * scaleFactor) : panelTop + Math.round(45 * scaleFactor));
    const messageY = hasChoices
      ? (hasCard ? panelTop + Math.round(190 * scaleFactor) : panelTop + Math.round(88 * scaleFactor))
      : (hasCard ? cy + Math.round(48 * scaleFactor) : cy + Math.round(12 * scaleFactor));
    const buttonY = cy + height / 2 - Math.max(26, Math.round(38 * scaleFactor));
    const wrapW = width - Math.round(40 * scaleFactor);

    // Title (wrapped and styled in gold serif typography)
    this.add
      .text(cx, titleY, this.dialogData.title || "Confirmation", {
        fontSize: `${Math.max(14, Math.round((hasCard ? 20 : 22) * scaleFactor))}px`,
        fontFamily: "'Cinzel', 'Trajan Pro', Georgia, serif",
        fontStyle: "bold",
        color: "#ffd700",
        align: "center",
        wordWrap: { width: wrapW },
        shadow: { offsetX: 2, offsetY: 2, color: "#000000", blur: 2, fill: true },
      })
      .setOrigin(0.5);

    // Message
    this.add
      .text(cx, messageY, this.dialogData.message, {
        fontSize: `${Math.max(12, Math.round(18 * scaleFactor))}px`,
        fontFamily: "'Segoe UI', 'Trebuchet MS', Arial, sans-serif",
        color: "#e2e8f0",
        align: "center",
        wordWrap: { width: wrapW },
      })
      .setOrigin(0.5)
      .setLineSpacing(Math.round(5 * scaleFactor));

    const btnW = Math.max(90, Math.round(130 * scaleFactor));
    const btnH = Math.max(34, Math.round(40 * scaleFactor));
    const btnOffset = Math.max(btnW / 2 + 8, Math.round(90 * scaleFactor));
    const confirmLabel = this.dialogData.confirmLabel || UI_STRINGS.DIALOGS.CONFIRM_DEFAULT_ACCEPT;
    const declineLabel = this.dialogData.declineLabel || UI_STRINGS.DIALOGS.CONFIRM_DEFAULT_DECLINE;

    if (hasChoices && this.dialogData.choices && this.dialogData.choices.length > 0) {
      const choices = this.dialogData.choices;
      const choiceBtnH = Math.max(24, Math.round(rawChoiceBtnH * scaleFactor));
      const gap = Math.max(4, Math.round(rawChoiceGap * scaleFactor));
      const choiceBtnW = Math.min(width - 30, Math.round(430 * scaleFactor));
      const startY = panelTop + Math.round(buttonsTopOffsetRaw * scaleFactor) + choiceBtnH / 2;

      let selectedDestination = hasDestinationSelector
        ? (destinationOptions.find((d) => d.destination === "hand")?.destination ||
            destinationOptions[0].destination)
        : "";

      const actionUpdaters: Array<(dest: string) => void> = [];
      const destButtonUpdaters: Array<(activeDest: string) => void> = [];

      choices.forEach((choice, idx) => {
        const bY = startY + idx * (choiceBtnH + gap);
        const btn = this.createChoiceActionButton(
          cx,
          bY,
          choiceBtnW,
          choiceBtnH,
          choice,
          scaleFactor,
          (resolvedChoice) => {
            this.soundManager?.playSound("UI_CLICK");
            this.previewManager?.hide();
            this.dialogData.onSelectChoice?.(resolvedChoice);
            this.scene.stop();
          }
        );
        actionUpdaters.push(btn.updateForDestination);
      });

      let nextRowY = startY + choices.length * (choiceBtnH + gap);

      if (hasDestinationSelector) {
        const destRowY = nextRowY + Math.round(rawChoiceGap * scaleFactor);
        const destGap = Math.max(8, Math.round(12 * scaleFactor));
        const maxRowW = choiceBtnW;
        const destBtnW = Math.min(
          Math.round(140 * scaleFactor),
          Math.floor((maxRowW - destGap * (destinationOptions.length - 1)) / destinationOptions.length)
        );
        const destBtnH = Math.max(24, choiceBtnH - 2);
        const totalDestW =
          destinationOptions.length * destBtnW + (destinationOptions.length - 1) * destGap;
        const firstDestX = cx - totalDestW / 2 + destBtnW / 2;

        const applyDestination = (dest: string) => {
          selectedDestination = dest;
          actionUpdaters.forEach((fn) => fn(dest));
          destButtonUpdaters.forEach((fn) => fn(dest));
        };

        destinationOptions.forEach((opt, idx) => {
          const dx = firstDestX + idx * (destBtnW + destGap);
          const updater = this.createDestinationToggleButton(
            dx,
            destRowY,
            destBtnW,
            destBtnH,
            opt,
            scaleFactor,
            () => {
              this.soundManager?.playSound("UI_CLICK");
              applyDestination(opt.destination);
            }
          );
          destButtonUpdaters.push(updater);
        });

        applyDestination(selectedDestination);
        nextRowY = destRowY + choiceBtnH + gap;
      }

      if (allowDecline) {
        const declineY = nextRowY;
        this.createHudButton(cx, declineY, Math.round(140 * scaleFactor), Math.max(24, choiceBtnH - 4), declineLabel, 0x334155, 0x475569, scaleFactor, () => {
          this.soundManager?.playSound("UI_CLICK");
          this.previewManager?.hide();
          this.dialogData.onDecline();
          this.scene.stop();
        });
      }
      return;
    }

    // Accept Button (emerald green with gold border)
    this.createHudButton(cx - btnOffset, buttonY, btnW, btnH, confirmLabel, 0x166534, 0x22c55e, scaleFactor, () => {
      this.soundManager?.playSound("UI_CLICK");
      this.previewManager?.hide();
      this.dialogData.onConfirm();
      this.scene.stop();
    });

    // Decline Button (slate gray with gold border, matching HUD Pass button)
    this.createHudButton(cx + btnOffset, buttonY, btnW, btnH, declineLabel, 0x334155, 0x475569, scaleFactor, () => {
      this.soundManager?.playSound("UI_CLICK");
      this.previewManager?.hide();
      this.dialogData.onDecline();
      this.scene.stop();
    });
  }

  private renderCardThumbnail(cx: number, thumbY: number, scaleFactor: number) {
    const cardWidth = Math.round(152 * scaleFactor);
    const cardHeight = Math.round(212 * scaleFactor);
    const imageFile = this.dialogData.cardImageFile;
    const texKey = imageFile ? `card-${imageFile}` : "";

    // 1. Drop shadow (NineSlice) protruding behind thumbnail
    const shadowOffset = Math.max(3, Math.round(6 * scaleFactor));
    const shadow = this.add.nineslice(
      cx + shadowOffset,
      thumbY + shadowOffset,
      "drop_shadow",
      undefined,
      cardWidth,
      cardHeight,
      8,
      8,
      8,
      8
    );
    shadow.setAlpha(0.6).setTint(0x000000).setOrigin(0.5);

    // 2. Card image
    const initialKey = texKey && this.textures.exists(texKey) ? texKey : "card-back";
    const thumbImg = this.add.image(cx, thumbY, initialKey);
    thumbImg.setDisplaySize(cardWidth, cardHeight);

    if (imageFile && !this.textures.exists(texKey)) {
      this.load.image(texKey, `assets/cards/${imageFile}.jpg`);
      this.load.once(Phaser.Loader.Events.COMPLETE, () => {
        if (this.scene.isActive() && this.textures.exists(texKey)) {
          thumbImg.setTexture(texKey);
          thumbImg.setDisplaySize(cardWidth, cardHeight);
        }
      });
      this.load.start();
    }

    // 3. Subtle gold hairline border
    this.add
      .rectangle(cx, thumbY, cardWidth, cardHeight)
      .setStrokeStyle(Math.max(1, 1.5 * scaleFactor), 0xd4af37)
      .setFillStyle(0x000000, 0);

    // 4. Hover preview interaction
    thumbImg.setInteractive({ useHandCursor: true });
    thumbImg.on("pointerover", () => {
      if (this.previewManager && this.dialogData.cardData) {
        this.previewManager.showFromData(this.dialogData.cardData, cx + cardWidth / 2 + 15, thumbY);
      }
    });
    thumbImg.on("pointerout", () => {
      this.previewManager?.hide();
    });
  }

  private createHudButton(
    x: number,
    y: number,
    w: number,
    h: number,
    label: string,
    color: number,
    hoverColor: number,
    scaleFactor: number,
    callback: () => void,
    disabled: boolean = false
  ): Phaser.GameObjects.Container {
    const container = this.add.container(x, y);

    const bg = this.add.graphics();
    bg.fillStyle(color, disabled ? 0.55 : 1);
    bg.fillRoundedRect(-w / 2, -h / 2, w, h, 8);
    bg.lineStyle(1.5, disabled ? 0x475569 : 0xd4af37, disabled ? 0.5 : 0.9);
    bg.strokeRoundedRect(-w / 2, -h / 2, w, h, 8);

    const baseFontPx = label.length > 36 ? 13 : 15;
    const text = this.add
      .text(0, 0, label, {
        fontSize: `${Math.max(10, Math.round(baseFontPx * scaleFactor))}px`,
        fontFamily: "'Segoe UI', 'Trebuchet MS', Arial, sans-serif",
        fontStyle: "bold",
        color: disabled ? "#64748b" : "#ffffff",
      })
      .setOrigin(0.5);

    container.add([bg, text]);
    container.setSize(w, h);
    if (!disabled) {
      container.setInteractive({ useHandCursor: true });

      container.on("pointerover", () => {
        bg.clear();
        bg.fillStyle(hoverColor, 1);
        bg.fillRoundedRect(-w / 2, -h / 2, w, h, 8);
        bg.lineStyle(1.5, 0xffe066, 1);
        bg.strokeRoundedRect(-w / 2, -h / 2, w, h, 8);
      });

      container.on("pointerout", () => {
        bg.clear();
        bg.fillStyle(color, 1);
        bg.fillRoundedRect(-w / 2, -h / 2, w, h, 8);
        bg.lineStyle(1.5, 0xd4af37, 0.9);
        bg.strokeRoundedRect(-w / 2, -h / 2, w, h, 8);
      });

      container.on("pointerdown", callback);
    }
    return container;
  }

  private createChoiceActionButton(
    x: number,
    y: number,
    w: number,
    h: number,
    choice: ConfirmationDialogChoice,
    scaleFactor: number,
    onSelect: (resolvedChoice: ConfirmationDialogChoice) => void
  ): { updateForDestination: (dest: string) => void } {
    const container = this.add.container(x, y);
    const bg = this.add.graphics();
    const text = this.add
      .text(0, 0, choice.label, {
        fontSize: `${Math.max(10, Math.round((choice.label.length > 36 ? 13 : 15) * scaleFactor))}px`,
        fontFamily: "'Segoe UI', 'Trebuchet MS', Arial, sans-serif",
        fontStyle: "bold",
        color: "#ffffff",
      })
      .setOrigin(0.5);
    container.add([bg, text]);
    container.setSize(w, h);

    let activeAbilityId = choice.abilityId;
    let activeLabel = choice.label;
    let isDisabled = Boolean(choice.disabled);
    let isHovered = false;

    const redraw = () => {
      const fill = isDisabled ? 0x1e293b : isHovered ? 0x3b82f6 : 0x1e3a8a;
      const border = isDisabled ? 0x475569 : isHovered ? 0xffe066 : 0xd4af37;
      bg.clear();
      bg.fillStyle(fill, isDisabled ? 0.55 : 1);
      bg.fillRoundedRect(-w / 2, -h / 2, w, h, 8);
      bg.lineStyle(1.5, border, isDisabled ? 0.5 : isHovered ? 1 : 0.9);
      bg.strokeRoundedRect(-w / 2, -h / 2, w, h, 8);
      text.setText(activeLabel);
      text.setFontSize(`${Math.max(10, Math.round((activeLabel.length > 36 ? 13 : 15) * scaleFactor))}px`);
      text.setColor(isDisabled ? "#64748b" : "#ffffff");
    };

    const syncInteractivity = () => {
      container.disableInteractive();
      if (!isDisabled) {
        container.setInteractive({ useHandCursor: true });
      } else {
        isHovered = false;
      }
      redraw();
    };

    container.on("pointerover", () => {
      if (isDisabled) return;
      isHovered = true;
      redraw();
    });
    container.on("pointerout", () => {
      isHovered = false;
      redraw();
    });
    container.on("pointerdown", () => {
      if (isDisabled) return;
      onSelect({
        ...choice,
        abilityId: activeAbilityId,
        label: activeLabel,
        disabled: false,
      });
    });

    syncInteractivity();

    return {
      updateForDestination: (dest: string) => {
        const opt = choice.destinationOptions?.find((d) => d.destination === dest);
        if (opt) {
          activeAbilityId = opt.abilityId;
          activeLabel = opt.choiceLabel || choice.label;
          isDisabled = Boolean(opt.disabled);
        } else {
          activeAbilityId = choice.abilityId;
          activeLabel = choice.label;
          isDisabled = Boolean(choice.disabled);
        }
        syncInteractivity();
      },
    };
  }

  private createDestinationToggleButton(
    x: number,
    y: number,
    w: number,
    h: number,
    option: ConfirmationDialogDestinationOption,
    scaleFactor: number,
    onClick: () => void
  ): (activeDest: string) => void {
    const container = this.add.container(x, y);
    const bg = this.add.graphics();
    const text = this.add
      .text(0, 0, option.label, {
        fontSize: `${Math.max(10, Math.round(14 * scaleFactor))}px`,
        fontFamily: "'Segoe UI', 'Trebuchet MS', Arial, sans-serif",
        fontStyle: "bold",
        color: "#cbd5e1",
      })
      .setOrigin(0.5);
    container.add([bg, text]);
    container.setSize(w, h);
    container.setInteractive({ useHandCursor: true });

    let isSelected = false;
    let isHovered = false;

    const redraw = () => {
      const fill = isSelected ? 0x1d4ed8 : isHovered ? 0x334155 : 0x1e293b;
      const border = isSelected ? 0xffe066 : isHovered ? 0x94a3b8 : 0x475569;
      bg.clear();
      bg.fillStyle(fill, 1);
      bg.fillRoundedRect(-w / 2, -h / 2, w, h, 8);
      bg.lineStyle(isSelected ? 2 : 1.5, border, isSelected ? 1 : 0.85);
      bg.strokeRoundedRect(-w / 2, -h / 2, w, h, 8);
      text.setColor(isSelected ? "#ffffff" : "#cbd5e1");
    };

    container.on("pointerover", () => {
      isHovered = true;
      redraw();
    });
    container.on("pointerout", () => {
      isHovered = false;
      redraw();
    });
    container.on("pointerdown", onClick);

    redraw();
    return (activeDest: string) => {
      isSelected = option.destination === activeDest;
      redraw();
    };
  }
}

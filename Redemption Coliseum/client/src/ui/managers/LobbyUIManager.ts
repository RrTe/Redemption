import Phaser from "phaser";
import { type RoomAvailable } from "colyseus.js";
import { type SoundManager } from "../../managers/SoundManager";
import { log } from "../../utils/logger";
import { SidebarButton } from "../components/SidebarButton";
import { LobbyModeToggle } from "../components/LobbyModeToggle";
import { LobbyDifficultySelector } from "../components/LobbyDifficultySelector";
import { LobbyBotDeckDropdown } from "../components/LobbyBotDeckDropdown";
import { TooltipManager } from "./TooltipManager";
import { UI_STRINGS } from "../../constants/uiStrings";
import {
  DEFAULT_BOT_DECK_ID,
  type BotDeckId,
  type BotDifficulty,
} from "../../../../shared/botConstants.js";

// "fairydust" bitmap font has asymmetric vertical metrics; shifting by -5px centers it optically.
const FAIRYDUST_VERTICAL_CENTER_OFFSET = -5;

export class LobbyUIManager {
  private scene: Phaser.Scene;
  private soundManager: SoundManager;

  // UI Elemente
  public listContainer!: Phaser.GameObjects.Container;
  public titleText!: Phaser.GameObjects.BitmapText;
  public subtitleText!: Phaser.GameObjects.BitmapText;
  public statusText!: Phaser.GameObjects.BitmapText;
  public debugText!: Phaser.GameObjects.Text;
  public nameLabel!: Phaser.GameObjects.BitmapText;
  public createBtn!: Phaser.GameObjects.Container;
  public modeToggle!: LobbyModeToggle;
  public singlePlayerBtn!: Phaser.GameObjects.Container;
  public singlePlayerExperimentalLabel!: Phaser.GameObjects.BitmapText;
  public difficultySelector!: LobbyDifficultySelector;
  public botDeckSelectBtn!: Phaser.GameObjects.Container;
  private singlePlayerGroupBox!: Phaser.GameObjects.Graphics;
  public botDeckDropdown!: LobbyBotDeckDropdown;
  public deckSelectBtn!: Phaser.GameObjects.Container;
  public loadGameBtn!: Phaser.GameObjects.Container;
  public reconnectBtn!: Phaser.GameObjects.Container;
  public settingsButton!: SidebarButton;
  public exitButton!: SidebarButton;
  public helpButton!: SidebarButton;
  public legalBtn!: Phaser.GameObjects.Text;
  public privacyBtn!: Phaser.GameObjects.Text;
  private background!: Phaser.GameObjects.Image; // ✨ NEU: Hintergrundbild-Referenz
  private isSinglePlayerVisible = true;


  // Layout Props
  private itemHeight = 60;
  private scrollY = 0;
  private maxScrollY = 0;
  private visibleItems = 0;
  public upArrow!: Phaser.GameObjects.Image;
  public downArrow!: Phaser.GameObjects.Image;
  private listMaskGraphics!: Phaser.GameObjects.Graphics;

  constructor(scene: Phaser.Scene, soundManager: SoundManager) {
    this.scene = scene;
    this.soundManager = soundManager;
  }

  public create() {
    const width = this.scene.scale.width;
    const height = this.scene.scale.height;

    // Hintergrund
    this.background = this.scene.add
      .image(0, 0, "bg_temple")
      .setOrigin(0.5)
      .setAlpha(0.4)
      .setPosition(width / 2, height / 2);
    // Titel & Untertitel
    this.titleText = this.scene.add
      .bitmapText(
        width / 2,
        height * 0.1,
        "fairydust",
        "Redemption Coliseum",
        64,
      )
      .setOrigin(0.5)
      .setTint(0xfff0a0)
      .setDropShadow(4, 4, 0x000000, 0.8);

    this.subtitleText = this.scene.add
      .bitmapText(width / 2, height * 0.18, "fairydust", "Lobby", 32)
      .setOrigin(0.5)
      .setTint(0xcccccc)
      .setDropShadow(2, 2, 0x000000, 0.8);

    // Status Text
    this.statusText = this.scene.add
      .bitmapText(width / 2, height - 40, "fairydust", "Initializing...", 24)
      .setOrigin(0.5)
      .setTint(0xaaaaaa);

    // Debug Text (Bottom Right)
    this.debugText = this.scene.add
      .text(width - 10, height - 10, "", {
        fontFamily: "monospace",
        fontSize: "12px",
        color: "#666666",
      })
      .setOrigin(1, 1);

    // Name Label (Schriftgröße hier einstellbar)
    const nameLabelFontSize = 32; // Vorher 24
    this.nameLabel = this.scene.add
      .bitmapText(width / 2, height * 0.28 - 40, "fairydust", "Your Name:", nameLabelFontSize)
      .setOrigin(0.5)
      .setTint(0xffe44d)
      .setDropShadow(3, 3, 0x000000, 1);

    // Liste Container & Maske
    this.listContainer = this.scene.add.container(0, 0);
    this.listMaskGraphics = this.scene.add.graphics().setVisible(false);
    const mask = this.listMaskGraphics.createGeometryMask();
    this.listContainer.setMask(mask);

    // Scroll Pfeile
    this.upArrow = this.scene.add
      .image(0, 0, "arrow_up")
      .setInteractive({ useHandCursor: true })
      .setVisible(false);
    this.downArrow = this.scene.add
      .image(0, 0, "arrow_down")
      .setInteractive({ useHandCursor: true })
      .setVisible(false);

    // Settings, Exit & Help Buttons
    this.settingsButton = new SidebarButton(
      this.scene,
      "button_settings",
      height * 0.18,
      true, // Right side
      () => {
        this.soundManager.playSound("UI_TOGGLE");
        this.scene.scene.pause();
        this.scene.scene.launch("SettingsDialogScene", { parentScene: "LobbyScene" });
      }
    );

    this.exitButton = new SidebarButton(
      this.scene,
      "button_exit",
      height * 0.18,
      false, // Left side
      () => {
        this.soundManager.playSound("UI_TOGGLE");
        this.scene.scene.start("HubScene");
      },
      "button_exit_to_hub"
    );

    this.helpButton = new SidebarButton(
      this.scene,
      "button_help",
      height * 0.7,
      false, // Left side
      () => {
        this.soundManager.playSound("UI_TOGGLE");
        this.scene.events.emit("help_button_clicked");
      }
    );

    // Footer Links
    this.legalBtn = this.scene.add
      .text(10, height - 10, "Legal / Impressum", {
        fontFamily: "Arial",
        fontSize: "14px",
        color: "#666666",
      })
      .setOrigin(0, 1)
      .setInteractive({ useHandCursor: true });

    this.privacyBtn = this.scene.add
      .text(160, height - 10, "Privacy Policy", {
        fontFamily: "Arial",
        fontSize: "14px",
        color: "#666666",
      })
      .setOrigin(0, 1)
      .setInteractive({ useHandCursor: true });
  }

  public createButtons(callbacks: {
    onCreate: () => void;
    onSinglePlayer: () => void;
    onDifficultyChanged?: (difficulty: BotDifficulty) => void;
    onSelectBotDeck: () => void;
    onSelectBotDeckPreset: (deckId: BotDeckId) => void;
    onSelectCustomBotDeck: () => void;
    onClearBotDeck: () => void;
    onSelectDeck: () => void;
    onLoad: () => void;
    onReconnect: () => void;
    onClearSession: () => void;
    onModeChanged?: (isArena: boolean) => void;
  }) {
    // Hilfsfunktion für Buttons
    const createBtn = (text: string, cb: () => void, tint = 0xffffff, w = 300, h = 50) => {
      const btn = this.createStyledButton(0, 0, text, cb, w, h); // Implementierung unten
      btn.setData("defaultTint", tint);
      return btn;
    };

    this.createBtn = createBtn("Create New Game", callbacks.onCreate);
    this.scene.add.existing(this.createBtn);

    this.modeToggle = new LobbyModeToggle(
      this.scene,
      this.soundManager,
      callbacks.onModeChanged,
    );

    this.singlePlayerGroupBox = this.scene.add.graphics();

    this.singlePlayerBtn = createBtn(
      UI_STRINGS.SINGLE_PLAYER.BTN_LABEL,
      callbacks.onSinglePlayer,
    );
    this.bindExperimentalTooltip(this.singlePlayerBtn);
    this.scene.add.existing(this.singlePlayerBtn);

    this.singlePlayerExperimentalLabel = this.scene.add
      .bitmapText(0, 0, "fairydust", UI_STRINGS.SINGLE_PLAYER.EXPERIMENTAL_LABEL, 24)
      .setTint(0xffe44d)
      .setDropShadow(3, 3, 0x000000, 1)
      .setInteractive();
    this.bindExperimentalTooltip(this.singlePlayerExperimentalLabel);

    this.difficultySelector = new LobbyDifficultySelector(
      this.scene,
      this.soundManager,
      callbacks.onDifficultyChanged,
    );

    this.botDeckSelectBtn = createBtn(
      UI_STRINGS.SINGLE_PLAYER.BTN_BOT_DECK_DEFAULT,
      callbacks.onSelectBotDeck,
      0xffffff,
      300,
      40,
    );
    const clearBotDeckBtn = this.scene.add
      .text(170, 0, "✖", {
        fontSize: "22px",
        color: "#ff6666",
        fontStyle: "bold",
      })
      .setOrigin(0.5)
      .setInteractive({ useHandCursor: true })
      .setVisible(false)
      .setName("clearBotDeckBtn");
    clearBotDeckBtn.on("pointerdown", (pointer: Phaser.Input.Pointer) => {
      pointer.event?.stopPropagation?.();
      this.soundManager.playSound("UI_TOGGLE");
      callbacks.onClearBotDeck();
    });
    this.botDeckSelectBtn.add(clearBotDeckBtn);
    this.updateBotDeckButtonText(null, undefined, DEFAULT_BOT_DECK_ID);
    this.scene.add.existing(this.botDeckSelectBtn);

    this.botDeckDropdown = new LobbyBotDeckDropdown(
      this.scene,
      {
        onSelectPreset: callbacks.onSelectBotDeckPreset,
        onSelectCustom: callbacks.onSelectCustomBotDeck,
      },
      this.soundManager,
    );


    this.deckSelectBtn = createBtn(
      UI_STRINGS.LOBBY.BTN_PLAYER_DECK_DEFAULT,
      callbacks.onSelectDeck,
    );
    this.scene.add.existing(this.deckSelectBtn);

    this.loadGameBtn = createBtn("Load Game", callbacks.onLoad);
    this.scene.add.existing(this.loadGameBtn);

    // Reconnect Button (nur bei Bedarf sichtbar)
    this.reconnectBtn = createBtn(
      "Reconnect to Game",
      callbacks.onReconnect,
      0xccffcc,
    );
    this.scene.add.existing(this.reconnectBtn);

    // X Button für Reconnect
    const dismissBtn = this.scene.add
      .text(200, 0, "✖", {
        fontSize: "28px",
        color: "#ff4444",
        fontStyle: "bold",
      })
      .setOrigin(0.5)
      .setInteractive({ useHandCursor: true })
      .setName("dismissBtn");
    dismissBtn.on("pointerdown", callbacks.onClearSession);
    this.reconnectBtn.add(dismissBtn);
  }

  public updateRoomList(
    rooms: RoomAvailable[],
    joinCallback: (roomId: string, btn: Phaser.GameObjects.Container) => void,
  ) {
    this.listContainer.removeAll(true);
    this.scrollY = 0;

    if (rooms.length === 0) {
      const txt = this.scene.add
        .text(0, 50, UI_STRINGS.DIALOGS.ROOM_NO_OPEN_GAMES, { color: "#888" })
        .setOrigin(0.5);
      this.listContainer.add(txt);
    } else {
      const buttonWidth = 300;
      const buttonHeight = 50;
      const iconSize = 26;

      rooms.forEach((room, index) => {
        const y = index * this.itemHeight;
        const rawName =
          room.metadata?.name || `Game ${room.roomId.substring(0, 4)}`;
        // Namen kürzen, falls zu lang, damit er sauber in den 300px Button passt
        const shortName = rawName.length > 16 ? `${rawName.substring(0, 14)}...` : rawName;
        const label = `${shortName} (${room.clients}/${room.maxClients})`;

        const width = this.scene.scale.gameSize.width;
        const height = this.scene.scale.gameSize.height;
        const isTwoColumn = width > height && height <= 600;

        let xOffset = 0;
        if (isTwoColumn) {
          xOffset = -160 + buttonWidth / 2;
        }

        const rowContainer = this.scene.add.container(xOffset, y);

        const btn = this.createStyledButton(
          0,
          0,
          label,
          () => joinCallback(room.roomId, btn),
          buttonWidth,
          buttonHeight,
        );

        const isArena = Boolean(room.metadata?.isArenaMode ?? room.metadata?.isSandboxMode);
        const iconKey = isArena ? "icon_arena" : "icon_standard";
        const tooltipKey = isArena ? "mode_arena" : "mode_standard";
        log("Lobby", `[LobbyUIManager] Room ${room.roomId} metadata:`, room.metadata, `-> Mode: ${isArena ? "Arena" : "Standard"}`);

        // Icon links vor dem Button platzieren (Button reicht von -150 bis +150)
        const iconX = -buttonWidth / 2 - 24;
        const modeIcon = this.scene.add
          .image(iconX, 0, iconKey)
          .setDisplaySize(iconSize, iconSize)
          .setInteractive({ useHandCursor: true });

        modeIcon.on("pointerover", () => {
          const bounds = modeIcon.getBounds();
          TooltipManager.show(bounds.centerX, bounds.top, tooltipKey);
        });
        modeIcon.on("pointerout", () => {
          TooltipManager.hide();
        });
        modeIcon.on("pointerdown", () => {
          this.soundManager.playSound("UI_TOGGLE");
          joinCallback(room.roomId, btn);
        });

        rowContainer.add([btn, modeIcon]);
        this.listContainer.add(rowContainer);
      });
    }

    this.updateScrollLimits(rooms.length);
  }

  public updateDeckButtonText(filename: string, count: number, mainCount?: number, reserveCount?: number) {
    const textObj = this.deckSelectBtn.getByName(
      "text",
    ) as Phaser.GameObjects.BitmapText;
    const shortName =
      filename.length > 15 ? filename.substring(0, 12) + "..." : filename;
    
    let countLabel = `(${count})`;
    if (mainCount !== undefined && reserveCount !== undefined && reserveCount > 0) {
      countLabel = `(M:${mainCount} R:${reserveCount})`;
    }

    const newText = UI_STRINGS.LOBBY.BTN_PLAYER_DECK_SELECTED(shortName, countLabel);
    textObj.setText(newText);

    // Update eventuell vorhandenen Schatten
    const shadowText = this.deckSelectBtn.getByName("text_shadow") as Phaser.GameObjects.BitmapText;
    if (shadowText) shadowText.setText(newText);
  }

  public updateBotDeckButtonText(
    deckName: string | null,
    totalCount?: number,
    presetId: BotDeckId = DEFAULT_BOT_DECK_ID,
  ) {
    if (!this.botDeckSelectBtn) return;
    const textObj = this.botDeckSelectBtn.getByName("text") as Phaser.GameObjects.BitmapText;
    const shadowText = this.botDeckSelectBtn.getByName("text_shadow") as Phaser.GameObjects.BitmapText;
    const clearBtn = this.botDeckSelectBtn.getByName("clearBotDeckBtn") as Phaser.GameObjects.Text;

    let label: string;
    if (deckName) {
      const shortName = deckName.length > 14 ? `${deckName.substring(0, 11)}...` : deckName;
      label = UI_STRINGS.SINGLE_PLAYER.BTN_BOT_DECK_CUSTOM(shortName, totalCount ?? 0);
    } else {
      const presetName = UI_STRINGS.SINGLE_PLAYER.BOT_DECK_LABELS[presetId];
      const shortPreset = presetName.length > 21 ? `${presetName.substring(0, 18)}...` : presetName;
      label = UI_STRINGS.SINGLE_PLAYER.BTN_BOT_DECK_PRESET(shortPreset);
    }

    const fontSize = label.length > 24 ? 20 : 22;
    textObj?.setFontSize(fontSize);
    shadowText?.setFontSize(fontSize);
    textObj?.setText(label);
    shadowText?.setText(label);
    clearBtn?.setVisible(Boolean(deckName));
  }

  public toggleBotDeckDropdown(activePresetId: BotDeckId, isCustomActive: boolean) {
    if (!this.botDeckDropdown || !this.botDeckSelectBtn) return;
    const scale = (this.botDeckSelectBtn.getData("baseScale") as number) || 1;
    const anchorBottomY = this.botDeckSelectBtn.y + 22 * scale;
    this.botDeckDropdown.toggle(
      this.botDeckSelectBtn.x,
      anchorBottomY,
      scale,
      activePresetId,
      isCustomActive,
    );
  }

  public closeBotDeckDropdown() {
    this.botDeckDropdown?.close();
  }

  public setSinglePlayerVisible(visible: boolean) {
    this.isSinglePlayerVisible = visible;
    this.singlePlayerGroupBox?.setVisible(visible);
    this.singlePlayerBtn?.setVisible(visible);
    this.singlePlayerExperimentalLabel?.setVisible(visible);
    this.difficultySelector?.setVisible(visible);
    this.botDeckSelectBtn?.setVisible(visible);
    if (!visible) {
      this.closeBotDeckDropdown();
    }
  }

  public resize(width: number, height: number) {
    if (!this.titleText || !this.titleText.active) return;
    this.closeBotDeckDropdown();
    const uiScale = Math.max(0.75, Math.min(1, height / 800));

    if (this.titleText) {
      this.background?.setPosition(width / 2, height / 2); // ✨ FIX: Hintergrund neu positionieren
      this.titleText.setPosition(width / 2, height * 0.1);
      this.titleText.setFontSize(Math.max(32, Math.min(80, height * 0.1)));
    }
    if (this.subtitleText && this.subtitleText.active) {
      this.subtitleText.setPosition(width / 2, height * 0.18);
      this.subtitleText.setFontSize(Math.max(20, Math.min(40, height * 0.05)));
    }

    // Dynamisches 2-Spalten Layout NUR für flache Handys im Querformat
    const isTwoColumn = width > height && height <= 600;
    const spread = Math.min(width * 0.2, 300); // Maximal 300px aus der Mitte rücken, damit Ultra-Wide nicht zerbricht
    const leftX = isTwoColumn ? (width / 2) - spread : width / 2;
    const rightX = isTwoColumn ? (width / 2) + spread : width / 2;

    // Y-Position für "Your Name" und Input
    let nameY = height * 0.35;
    
    // Y-Position für den Start der Buttons (links und rechts)
    let buttonStartY = height * 0.35 + height * 0.11;

    if (this.nameLabel && this.nameLabel.active) {
      if (isTwoColumn) {
          nameY = height * 0.28; // Höher, zwischen Lobby und Buttons
          
          // Inputfeld etwas nach oben schieben (damit es mit dem BitmapText-Label auf einer visuellen Linie liegt)
          nameY -= 5 * uiScale;
          
          // Label ist mittig, direkt links neben dem Input-Feld platziert
          // Mitte - 15px Abstand
          this.nameLabel.setPosition(width / 2 - 15 * uiScale, nameY);
          this.nameLabel.setOrigin(1, 0.5); // Rechtsbündig
          
          buttonStartY = height * 0.45; // Buttons etwas nach unten setzen
      } else {
          // Label ist ÜBER dem Input (für schmale Hochformat-Handys und Desktop)
          const nameLabelOffset = height * 0.06;
          this.nameLabel.setPosition(width / 2, nameY - nameLabelOffset);
          this.nameLabel.setOrigin(0.5, 0.5);
      }
      this.nameLabel.setScale(uiScale);
    }

    let currentY = buttonStartY;

    // Haupt-Buttons (in der linken Spalte)
    if (this.reconnectBtn && this.reconnectBtn.visible) {
      this.reconnectBtn.setPosition(leftX, currentY);
      this.reconnectBtn.setData("baseScale", uiScale);
      this.reconnectBtn.setScale(uiScale);

      const dismissBtn = this.reconnectBtn.getByName("dismissBtn") as Phaser.GameObjects.Text;
      if (dismissBtn) {
        if (isTwoColumn || width <= 800) {
          dismissBtn.setPosition(165, 0);
        } else {
          dismissBtn.setPosition(200, 0);
        }
      }

      currentY += 70 * uiScale;
    }
    if (this.createBtn) {
      this.createBtn.setPosition(leftX, currentY);
      this.createBtn.setData("baseScale", uiScale);
      this.createBtn.setScale(uiScale);

      if (this.modeToggle) {
        const toggleX = width >= 500 ? leftX + (150 + 55) * uiScale : leftX;
        const toggleY = width >= 500 ? currentY : currentY - 35 * uiScale;
        this.modeToggle.setPosition(toggleX, toggleY, uiScale);
      }
    }
    currentY += 64 * uiScale;

    if (this.loadGameBtn) {
      this.loadGameBtn.setPosition(leftX, currentY);
      this.loadGameBtn.setData("baseScale", uiScale);
      this.loadGameBtn.setScale(uiScale);
    }
    currentY += 64 * uiScale;

    if (this.deckSelectBtn) {
      this.deckSelectBtn.setPosition(leftX, currentY);
      this.deckSelectBtn.setData("baseScale", uiScale);
      this.deckSelectBtn.setScale(uiScale);
    }
    currentY += this.isSinglePlayerVisible ? 72 * uiScale : 72 * uiScale;

    if (this.isSinglePlayerVisible && this.singlePlayerBtn) {
      const groupTopY = currentY - 32 * uiScale;
      const placeExperimentalBeside = !isTwoColumn && (leftX - (150 + 18) * uiScale) >= 150 * uiScale;
      if (this.singlePlayerExperimentalLabel) {
        if (placeExperimentalBeside) {
          this.singlePlayerExperimentalLabel.setOrigin(1, 0.5);
          this.singlePlayerExperimentalLabel.setPosition(
            leftX - (150 + 22) * uiScale,
            currentY + FAIRYDUST_VERTICAL_CENTER_OFFSET * uiScale,
          );
          this.singlePlayerExperimentalLabel.setScale(uiScale);
        } else {
          this.singlePlayerExperimentalLabel.setOrigin(0.5, 0.5);
          this.singlePlayerExperimentalLabel.setPosition(leftX, currentY);
          this.singlePlayerExperimentalLabel.setScale(uiScale * 0.85);
          currentY += 30 * uiScale;
        }
      }

      this.singlePlayerBtn.setPosition(leftX, currentY);
      this.singlePlayerBtn.setData("baseScale", uiScale);
      this.singlePlayerBtn.setScale(uiScale);

      const placeDifficultyBeside = !isTwoColumn && width >= 850;
      const boxRight = placeDifficultyBeside && this.difficultySelector
        ? leftX + (150 + 18 + this.difficultySelector.totalWidth + 12) * uiScale
        : leftX + 162 * uiScale;
      if (this.difficultySelector) {
        if (placeDifficultyBeside) {
          const selectorX = leftX + (150 + 18 + this.difficultySelector.totalWidth / 2) * uiScale;
          this.difficultySelector.setPosition(selectorX, currentY, uiScale);
          currentY += 50 * uiScale;
        } else {
          this.difficultySelector.setPosition(leftX, currentY + 42 * uiScale, uiScale);
          currentY += 82 * uiScale;
        }
      } else {
        currentY += 54 * uiScale;
      }

      if (this.botDeckSelectBtn) {
        this.botDeckSelectBtn.setPosition(leftX, currentY);
        this.botDeckSelectBtn.setData("baseScale", uiScale);
        this.botDeckSelectBtn.setScale(uiScale);
        this.drawSinglePlayerGroupBox(leftX - 160 * uiScale, groupTopY, boxRight, currentY + 28 * uiScale, uiScale);
        currentY += 62 * uiScale;
      } else {
        this.drawSinglePlayerGroupBox(leftX - 160 * uiScale, groupTopY, boxRight, currentY - 12 * uiScale, uiScale);
        currentY += 16 * uiScale;
      }
    }

    // Liste positionieren (in der rechten Spalte)
    // Bei 2-Spalten startet die Liste exakt auf der Höhe des ersten Buttons
    let listY = isTwoColumn ? buttonStartY : currentY; 
    let listHeight = height - listY - 50; 

    this.listContainer.setPosition(rightX, listY);
    this.listContainer.setScale(uiScale);

    // Maske und Scroll aktualisieren
    const scaledItemHeight = this.itemHeight * uiScale;
    this.visibleItems = Math.max(
      1,
      Math.floor(listHeight / scaledItemHeight),
    );
    // Die exakte Höhe für die Maske, damit sie nicht mitten im Item abschneidet
    const maskHeight = this.visibleItems * this.itemHeight * uiScale;

    if (listHeight > 0) {
      this.listMaskGraphics.clear();
      this.listMaskGraphics.fillStyle(0xffffff, 1);
      this.listMaskGraphics.fillRect(
        rightX - 250 * uiScale,
        listY - (this.itemHeight / 2) * uiScale,
        500 * uiScale,
        maskHeight,
      );

      this.upArrow.setPosition(rightX + 280 * uiScale, listY - 10 * uiScale);
      this.upArrow.setScale(uiScale);
      this.downArrow.setPosition(rightX + 280 * uiScale, listY + maskHeight - 40 * uiScale);
      this.downArrow.setScale(uiScale);
    }

    this.statusText?.setPosition(width / 2, height - 40);
    this.debugText?.setPosition(width - 10, height - 10);
    this.settingsButton?.resize(width, height * 0.18);
    this.exitButton?.resize(width, height * 0.18);
    if (this.helpButton) this.helpButton.resize(width, height * 0.7);
    this.legalBtn?.setPosition(10, height - 10);
    this.privacyBtn?.setPosition(160, height - 10);
  }

  public scrollList(delta: number) {
    this.scrollY = Phaser.Math.Clamp(this.scrollY + delta, this.maxScrollY, 0);
    let index = 0;
    this.listContainer.each((child: any) => {
      if (child instanceof Phaser.GameObjects.Container) {
        child.y = index * this.itemHeight + this.scrollY;
        index++;
      }
    });
    this.upArrow.setVisible(this.scrollY < 0);
    this.downArrow.setVisible(this.scrollY > this.maxScrollY);
  }

  private updateScrollLimits(itemCount: number) {
    const totalH = itemCount * this.itemHeight;
    const visibleH = this.visibleItems * this.itemHeight;
    this.maxScrollY = Math.min(0, visibleH - totalH);
    this.scrollList(0); // Refresh
  }

  /** ✨ REFACTOR: Schaltet die Eingaben wieder frei (bei Fehlern) */
  public unlockInput() {
    this.createBtn?.setAlpha(1.0);
    this.singlePlayerGroupBox?.setAlpha(1.0);
    this.singlePlayerBtn?.setAlpha(1.0);
    this.botDeckSelectBtn?.setAlpha(1.0);
    this.difficultySelector?.setAlpha(1.0);
    this.deckSelectBtn?.setAlpha(1.0);
    this.loadGameBtn?.setAlpha(1.0);
    this.modeToggle?.setVisible(true);
    this.setSinglePlayerVisible(this.isSinglePlayerVisible);
  }

  /** ✨ NEU: Sperrt die UI visuell (wird beim Start-Versuch gerufen) */
  public lockAllButtons() {
    this.closeBotDeckDropdown();
    this.createBtn?.setAlpha(0.5);
    this.singlePlayerGroupBox?.setAlpha(0.5);
    this.singlePlayerBtn?.setAlpha(0.5);
    this.botDeckSelectBtn?.setAlpha(0.5);
    this.difficultySelector?.setAlpha(0.5);
    this.deckSelectBtn?.setAlpha(0.5);
    this.loadGameBtn?.setAlpha(0.5);
    this.reconnectBtn?.setAlpha(0.5);
    this.modeToggle?.setVisible(false);
  }

  private createStyledButton(
    x: number,
    y: number,
    label: string,
    cb: () => void,
    w = 300,
    h = 50,
  ) {
    const container = this.scene.add.container(x, y);
    const bg = this.scene.add
      .image(0, 0, "button_parchment")
      .setDisplaySize(w, h)
      .setName("bg");
    // ---------------------------------------------------------
    // HIER KANNST DU DIE SCHRIFT DER BUTTONS EINSTELLEN:
    const fontSize = 28;       // Etwas größer als vorher (26) für bessere Lesbarkeit
    const textColor = 0xffe44d; // Textfarbe (Gold)
    
    // Y-Verschiebung für perfekte Mitte: 
    // "fairydust" hat im Font-File asymmetrische Ränder. -5 bis -6 Pixel ziehen den Text optisch exakt in die Mitte!
    const textOffsetY = FAIRYDUST_VERTICAL_CENTER_OFFSET;

    // SCHATTEN-EINSTELLUNGEN:
    const shadowX = 2;         // Verschiebung des Schattens nach rechts
    const shadowY = 3;         // Etwas weiter nach unten
    const shadowColor = 0x000000; // Farbe des Schattens (Schwarz)
    const shadowAlpha = 1.0;   // Volle Deckkraft für maximalen Kontrast!
    // ---------------------------------------------------------

    // Einfacher, dezenter Schlagschatten
    const shadow = this.scene.add.bitmapText(shadowX, textOffsetY + shadowY, "fairydust", label, fontSize)
      .setOrigin(0.5)
      .setTint(shadowColor)
      .setAlpha(shadowAlpha)
      .setName("text_shadow");

    const text = this.scene.add
      .bitmapText(0, textOffsetY, "fairydust", label, fontSize)
      .setOrigin(0.5)
      .setTint(textColor)
      .setName("text");

    container.add([bg, shadow, text]);
    container.setSize(w, h).setInteractive({ useHandCursor: true });
    container.setData("defaultTint", 0xffffff);
    container.setData("baseScale", 1.0);

    container.on("pointerover", () => {
      bg.setTint(0xdddddd);
      const baseScale = container.getData("baseScale") || 1.0;
      this.scene.tweens.killTweensOf(container);
      this.scene.tweens.add({
        targets: container,
        scale: baseScale * 1.08,
        duration: 120,
        ease: "Back.easeOut",
      });
    });
    container.on("pointerout", () => {
      bg.setTint(container.getData("defaultTint"));
      const baseScale = container.getData("baseScale") || 1.0;
      this.scene.tweens.killTweensOf(container);
      this.scene.tweens.add({
        targets: container,
        scale: baseScale,
        duration: 120,
        ease: "Cubic.easeOut",
      });
    });
    container.on("pointerdown", () => {
      log("LobbyUI", `Button clicked: "${label}"`);

      this.soundManager.playSound("UI_TOGGLE");
      cb();
    });
    return container;
  }

  private drawSinglePlayerGroupBox(
    boxLeft: number,
    topY: number,
    boxRight: number,
    bottomY: number,
    uiScale: number,
  ) {
    if (!this.singlePlayerGroupBox) return;
    const boxWidth = Math.max(100, boxRight - boxLeft);
    const boxHeight = Math.max(40, bottomY - topY);
    this.singlePlayerGroupBox.clear();
    this.singlePlayerGroupBox.fillStyle(0x120d08, 0.55);
    this.singlePlayerGroupBox.fillRoundedRect(boxLeft, topY, boxWidth, boxHeight, 10 * uiScale);
    this.singlePlayerGroupBox.lineStyle(2, 0x8c6d3f, 0.85);
    this.singlePlayerGroupBox.strokeRoundedRect(boxLeft, topY, boxWidth, boxHeight, 10 * uiScale);
  }

  private bindExperimentalTooltip(target: Phaser.GameObjects.GameObject & { getBounds: () => Phaser.Geom.Rectangle }) {
    target.on("pointerover", () => {
      const bounds = target.getBounds();
      TooltipManager.show(
        bounds.centerX,
        bounds.top,
        UI_STRINGS.SINGLE_PLAYER.EXPERIMENTAL_TOOLTIP,
      );
    });
    target.on("pointerout", () => {
      TooltipManager.hide();
    });
  }

  public destroy() {
    this.listMaskGraphics?.destroy();
    this.listContainer?.destroy();
    this.titleText?.destroy();
    this.subtitleText?.destroy();
    this.statusText?.destroy();
    this.debugText?.destroy();
    this.nameLabel?.destroy();
    this.createBtn?.destroy();
    this.modeToggle?.destroy();
    this.singlePlayerGroupBox?.destroy();
    this.singlePlayerBtn?.destroy();
    this.difficultySelector?.destroy();
    this.botDeckSelectBtn?.destroy();
    this.botDeckDropdown?.destroy();
    this.deckSelectBtn?.destroy();
    this.loadGameBtn?.destroy();
    this.reconnectBtn?.destroy();
    this.settingsButton?.destroy();
    this.exitButton?.destroy();
    this.helpButton?.destroy();
    this.legalBtn?.destroy();
    this.privacyBtn?.destroy();
    this.upArrow?.destroy();
    this.downArrow?.destroy();
    this.background?.destroy();
  }
}

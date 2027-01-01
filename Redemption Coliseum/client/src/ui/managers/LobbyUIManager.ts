import Phaser from "phaser";
import { type RoomAvailable } from "colyseus.js";
import { type SoundManager } from "../../managers/SoundManager";
import { log } from "../../utils/logger";
import { SidebarButton } from "../components/SidebarButton";
import { LobbyModeToggle } from "../components/LobbyModeToggle";
import { LobbyDifficultySelector } from "../components/LobbyDifficultySelector";
import { LobbyBotDeckDropdown } from "../components/LobbyBotDeckDropdown";
import { TooltipManager } from "./TooltipManager";
import { ViewportManager } from "./ViewportManager";
import { UI_STRINGS } from "../../constants/uiStrings";
import {
  DEFAULT_BOT_DECK_ID,
  type BotDeckId,
  type BotDifficulty,
} from "../../../../shared/botConstants.js";
import {
  DEFAULT_FIRST_PLAYER_METHOD,
  normalizeFirstPlayerMethod,
} from "../../../../shared/firstPlayerConstants.js";
import type { FirstPlayerMethod } from "../../managers/SettingsManager";

const FIRST_PLAYER_METHOD_ICONS: Record<FirstPlayerMethod, string> = {
  dice: "🎲",
  coin: "🪙",
  rps: "✂️",
  rarity_draw: "🃏",
  auto: "⚡",
};

// "fairydust" bitmap font has asymmetric vertical metrics; shifting by -5px centers it optically.
const FAIRYDUST_VERTICAL_CENTER_OFFSET = -5;

export const LOBBY_LAYOUT_CONSTANTS = {
  CONTENT_WIDTH: 300,
  PANEL_PADDING_X: 16,
  PANEL_WIDTH: 332,
  BUTTON_HEIGHT: 50,
  RECONNECT_BADGE_SIZE: 24,
  RECONNECT_BADGE_PROTRUSION: 5,
} as const;

export interface HeaderInputPlacement {
  x: number;
  left: number;
  right: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  uiScale: number;
}

export class LobbyUIManager {
  private scene: Phaser.Scene;
  private soundManager: SoundManager;

  // UI Elemente
  public columnPanels!: Phaser.GameObjects.Graphics;
  public listContainer!: Phaser.GameObjects.Container;
  public sectionDivider!: Phaser.GameObjects.Graphics;
  public multiplayerHeader!: Phaser.GameObjects.BitmapText;
  public openGamesHeader!: Phaser.GameObjects.BitmapText;
  public singlePlayerHeader!: Phaser.GameObjects.BitmapText;
  public titleText!: Phaser.GameObjects.BitmapText;
  public subtitleText!: Phaser.GameObjects.BitmapText;
  public statusText!: Phaser.GameObjects.BitmapText;
  public debugText!: Phaser.GameObjects.Text;
  public nameLabel!: Phaser.GameObjects.BitmapText;
  public createBtn!: Phaser.GameObjects.Container;
  public modeToggle!: LobbyModeToggle;
  public singlePlayerBtn!: Phaser.GameObjects.Container;
  public difficultySelector!: LobbyDifficultySelector;
  public botDeckSelectBtn!: Phaser.GameObjects.Container;
  public botDeckDropdown!: LobbyBotDeckDropdown;
  public deckSelectBtn!: Phaser.GameObjects.Container;
  public loadGameBtn!: Phaser.GameObjects.Container;
  public reconnectBtn!: Phaser.GameObjects.Container;
  public firstPlayerMethodText!: Phaser.GameObjects.Text;
  public settingsButton!: SidebarButton;
  public exitButton!: SidebarButton;
  public helpButton!: SidebarButton;
  public legalBtn!: Phaser.GameObjects.Text;
  public privacyBtn!: Phaser.GameObjects.Text;
  public rotateHintBanner!: Phaser.GameObjects.Container;
  private rotateHintBg!: Phaser.GameObjects.Graphics;
  private rotateHintText!: Phaser.GameObjects.Text;
  private background!: Phaser.GameObjects.Image; // ✨ NEU: Hintergrundbild-Referenz
  private isSinglePlayerVisible = true;
  private openRoomsCount = 0;
  public onHeaderInputLayout?: (placement: HeaderInputPlacement) => void;
  private lastHeaderInputPlacement: HeaderInputPlacement = {
    x: 0,
    left: 0,
    right: 280,
    y: 0,
    width: 280,
    height: 48,
    scale: 1,
    uiScale: 1,
  };


  // Layout Props
  private itemHeight = 60;
  private scrollY = 0;
  private maxScrollY = 0;
  private visibleItems = 0;
  public upArrow!: Phaser.GameObjects.Image;
  public downArrow!: Phaser.GameObjects.Image;
  private listMaskGraphics!: Phaser.GameObjects.Graphics;

  public static isTwoColumnLayout(width: number, height: number): boolean {
    return width > height && (height <= 600 || ViewportManager.isTouchPrimary());
  }

  public static isMultiColumnLayout(width: number, height: number): boolean {
    return this.isTwoColumnLayout(width, height) || width >= 900;
  }

  public static shouldShowRotateHint(width: number, height: number): boolean {
    return ViewportManager.shouldShowRotateHint(width, height);
  }

  public static computeUiScale(
    width: number,
    height: number,
    isTwoColumn: boolean,
  ): number {
    if (!isTwoColumn) {
      return Math.max(0.75, Math.min(1, height / 800));
    }
    const heightScale = Math.min(0.95, height / 520);
    const widthScale = Math.min(0.95, width / 900);
    return Math.max(0.62, Math.min(heightScale, widthScale));
  }

  public getHeaderInputPlacement(): HeaderInputPlacement {
    return this.lastHeaderInputPlacement;
  }

  /**
   * Computes shared header-row vertical coordinates and narrow-portrait defaults.
   */
  public static computeHeaderRowLayout(width: number, height: number): {
    isMobileLandscape: boolean;
    isMultiColumn: boolean;
    uiScale: number;
    headerRowY: number;
    nameLabelX: number;
    nameLabelY: number;
    inputX: number;
    inputY: number;
    deckBtnX: number;
    deckBtnY: number;
    dividerY: number;
  } {
    const isMobileLandscape = this.isTwoColumnLayout(width, height);
    const isMultiColumn = this.isMultiColumnLayout(width, height);
    const uiScale = this.computeUiScale(width, height, isMobileLandscape);

    if (isMultiColumn) {
      const headerRowY = isMobileLandscape ? height * 0.225 : height * 0.25;
      const spread = isMobileLandscape
        ? Math.min(width * 0.25, 280)
        : Math.min(width * 0.21, 270);
      const leftX = width / 2 - spread;
      const rightX = width / 2 + spread;
      const headerBottomY = headerRowY + 25 * uiScale;
      const sectionGap = (isMobileLandscape ? 11 : 20) * uiScale;
      const dividerY = headerBottomY + sectionGap;
      return {
        isMobileLandscape,
        isMultiColumn,
        uiScale,
        headerRowY,
        nameLabelX: leftX,
        nameLabelY: headerRowY,
        inputX: width / 2,
        inputY: headerRowY,
        deckBtnX: rightX,
        deckBtnY: headerRowY,
        dividerY,
      };
    }

    // Narrow / Portrait stacked header
    const inputY = height * 0.29;
    const nameLabelY = inputY - Math.max(36, height * 0.045);
    const deckBtnY = inputY + 58 * uiScale;
    const dividerY = deckBtnY + 42 * uiScale;
    return {
      isMobileLandscape,
      isMultiColumn,
      uiScale,
      headerRowY: inputY,
      nameLabelX: width / 2,
      nameLabelY,
      inputX: width / 2,
      inputY,
      deckBtnX: width / 2,
      deckBtnY,
      dividerY,
    };
  }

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

    // Dezente dunkle Spalten-Panels (hinter Überschriften & Buttons)
    this.columnPanels = this.scene.add.graphics();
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
    const textResolution = ViewportManager.getTextResolution();
    this.debugText = this.scene.add
      .text(width - 10, height - 10, "", {
        fontFamily: "monospace",
        fontSize: "12px",
        color: "#666666",
        resolution: textResolution,
      })
      .setOrigin(1, 1);

    // Name Label (Schriftgröße hier einstellbar)
    const nameLabelFontSize = 32; // Vorher 24
    this.nameLabel = this.scene.add
      .bitmapText(width / 2, height * 0.28 - 40, "fairydust", "Your Name:", nameLabelFontSize)
      .setOrigin(0.5)
      .setTint(0xffe44d)
      .setDropShadow(3, 3, 0x000000, 1);

    // Dezente Trennlinie unterhalb der Namenseingabe
    this.sectionDivider = this.scene.add.graphics();

    // Einheitliche Spaltenüberschriften (gleiche Schriftgröße wie nameLabel)
    this.multiplayerHeader = this.scene.add
      .bitmapText(width / 2, height * 0.33, "fairydust", UI_STRINGS.LOBBY.MULTIPLAYER_HEADER, nameLabelFontSize)
      .setOrigin(0.5)
      .setTint(0xfff0a0)
      .setDropShadow(3, 3, 0x000000, 1);

    this.singlePlayerHeader = this.scene.add
      .bitmapText(width / 2, height * 0.33, "fairydust", UI_STRINGS.LOBBY.SINGLE_PLAYER_HEADER, nameLabelFontSize)
      .setOrigin(0.5)
      .setTint(0xfff0a0)
      .setDropShadow(3, 3, 0x000000, 1);

    this.firstPlayerMethodText = this.scene.add
      .text(width / 2, height * 0.65, "", {
        fontFamily: "'Segoe UI', 'Trebuchet MS', Arial, sans-serif",
        fontSize: "13px",
        fontStyle: "bold",
        color: "#e6d2a2",
        stroke: "#090502",
        strokeThickness: 2,
        resolution: textResolution,
      })
      .setOrigin(0.5)
      .setInteractive({ useHandCursor: true });
    this.firstPlayerMethodText.on("pointerdown", () => {
      this.soundManager.playSound("UI_TOGGLE");
      this.scene.scene.pause();
      this.scene.scene.launch("SettingsDialogScene", { parentScene: "LobbyScene" });
    });
    this.updateFirstPlayerMethodBadge(DEFAULT_FIRST_PLAYER_METHOD);

    // Liste Container & Maske
    this.listContainer = this.scene.add.container(0, 0);
    this.openGamesHeader = this.scene.add
      .bitmapText(width / 2, height * 0.33, "fairydust", UI_STRINGS.LOBBY.OPEN_GAMES_HEADER, nameLabelFontSize)
      .setOrigin(0.5)
      .setTint(0xfff0a0)
      .setDropShadow(3, 3, 0x000000, 1)
      .setVisible(false);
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
        resolution: textResolution,
      })
      .setOrigin(0, 1)
      .setInteractive({ useHandCursor: true });

    this.privacyBtn = this.scene.add
      .text(160, height - 10, "Privacy Policy", {
        fontFamily: "Arial",
        fontSize: "14px",
        color: "#666666",
        resolution: textResolution,
      })
      .setOrigin(0, 1)
      .setInteractive({ useHandCursor: true });

    // Subtle, non-blocking portrait hint banner for touch smartphones in browser
    this.rotateHintBanner = this.scene.add.container(width / 2, 18).setDepth(30).setVisible(false);
    this.rotateHintBg = this.scene.add.graphics();
    this.rotateHintText = this.scene.add
      .text(0, 0, UI_STRINGS.LOBBY.ROTATE_LANDSCAPE_HINT, {
        fontFamily: "Arial",
        fontSize: "12px",
        color: "#f8fafc",
        resolution: textResolution,
      })
      .setOrigin(0.5);
    this.rotateHintBanner.add([this.rotateHintBg, this.rotateHintText]);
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

    const contentW = LOBBY_LAYOUT_CONSTANTS.CONTENT_WIDTH;
    const btnH = LOBBY_LAYOUT_CONSTANTS.BUTTON_HEIGHT;

    this.createBtn = createBtn("Create New Game", callbacks.onCreate, 0xffffff, contentW, btnH);
    this.scene.add.existing(this.createBtn);

    this.modeToggle = new LobbyModeToggle(
      this.scene,
      this.soundManager,
      callbacks.onModeChanged,
    );

    this.singlePlayerBtn = createBtn(
      UI_STRINGS.SINGLE_PLAYER.BTN_LABEL,
      callbacks.onSinglePlayer,
      0xffffff,
      contentW,
      btnH,
    );
    this.bindExperimentalTooltip(this.singlePlayerBtn);
    this.scene.add.existing(this.singlePlayerBtn);

    this.difficultySelector = new LobbyDifficultySelector(
      this.scene,
      this.soundManager,
      callbacks.onDifficultyChanged,
    );

    this.botDeckSelectBtn = createBtn(
      UI_STRINGS.SINGLE_PLAYER.BTN_BOT_DECK_DEFAULT,
      callbacks.onSelectBotDeck,
      0xffffff,
      contentW,
      btnH,
    );
    const textResolution = ViewportManager.getTextResolution();
    const clearBotDeckBtn = this.scene.add
      .text(contentW / 2 - 18, 0, "✖", {
        fontSize: "20px",
        color: "#ff6666",
        fontStyle: "bold",
        resolution: textResolution,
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
      0xffffff,
      contentW,
      btnH,
    );
    this.scene.add.existing(this.deckSelectBtn);

    this.loadGameBtn = createBtn("Load Game", callbacks.onLoad, 0xffffff, contentW, btnH);
    this.scene.add.existing(this.loadGameBtn);

    // Reconnect Button (full contentWidth = 300x50, with compact corner dismiss badge inside bounds)
    this.reconnectBtn = createBtn(
      "Reconnect to Game",
      callbacks.onReconnect,
      0xccffcc,
      contentW,
      btnH,
    );
    this.fitButtonLabelToWidth(this.reconnectBtn, contentW - 56);
    this.scene.add.existing(this.reconnectBtn);

    // Corner close badge protruding 5px above & right of top-right corner of Reconnect button
    const badgeSize = LOBBY_LAYOUT_CONSTANTS.RECONNECT_BADGE_SIZE;
    const protrusion = LOBBY_LAYOUT_CONSTANTS.RECONNECT_BADGE_PROTRUSION;
    const badgeX = contentW / 2 + protrusion - badgeSize / 2;
    const badgeY = -btnH / 2 - protrusion + badgeSize / 2;
    const dismissBadgeBg = this.scene.add.graphics();
    dismissBadgeBg.fillStyle(0x450a0a, 0.96);
    dismissBadgeBg.fillCircle(badgeX, badgeY, badgeSize / 2);
    dismissBadgeBg.lineStyle(1.5, 0xff6b6b, 0.98);
    dismissBadgeBg.strokeCircle(badgeX, badgeY, badgeSize / 2);

    const dismissBtn = this.scene.add
      .text(badgeX, badgeY, "×", {
        fontSize: "18px",
        color: "#ffe4e6",
        fontStyle: "bold",
        resolution: textResolution,
      })
      .setOrigin(0.5)
      .setInteractive({ useHandCursor: true })
      .setName("dismissBtn");
    dismissBtn.on("pointerdown", (pointer: Phaser.Input.Pointer) => {
      pointer?.event?.stopPropagation?.();
      this.soundManager.playSound("UI_TOGGLE");
      callbacks.onClearSession();
    });
    this.reconnectBtn.add([dismissBadgeBg, dismissBtn]);
  }

  public updateRoomList(
    rooms: RoomAvailable[],
    joinCallback: (roomId: string, btn: Phaser.GameObjects.Container) => void,
  ) {
    this.listContainer.removeAll(true);
    this.scrollY = 0;

    const width = this.scene.scale.gameSize.width;
    const height = this.scene.scale.gameSize.height;
    const isMultiColumn = LobbyUIManager.isMultiColumnLayout(width, height);
    const hadOpenGames = this.openRoomsCount > 0;
    this.openRoomsCount = rooms.length;
    const hasOpenGames = rooms.length > 0;

    if (rooms.length === 0) {
      if (!isMultiColumn) {
        const txt = this.scene.add
          .text(0, 50, UI_STRINGS.DIALOGS.ROOM_NO_OPEN_GAMES, {
            color: "#888",
            resolution: ViewportManager.getTextResolution(),
          })
          .setOrigin(0.5);
        this.listContainer.add(txt);
      }
    } else {
      const contentW = LOBBY_LAYOUT_CONSTANTS.CONTENT_WIDTH;
      const buttonHeight = LOBBY_LAYOUT_CONSTANTS.BUTTON_HEIGHT;
      const iconSize = 22;

      rooms.forEach((room, index) => {
        const y = index * this.itemHeight;
        const rawName =
          room.metadata?.name || `Game ${room.roomId.substring(0, 4)}`;
        const shortName = rawName.length > 15 ? `${rawName.substring(0, 13)}...` : rawName;
        const label = `${shortName} (${room.clients}/${room.maxClients})`;

        const rowContainer = this.scene.add.container(0, y);

        // Full contentWidth (300x50) button centered on column axis, with mode icon inside left margin
        const btn = this.createStyledButton(
          0,
          0,
          label,
          () => joinCallback(room.roomId, btn),
          contentW,
          buttonHeight,
        );
        const textObj = btn.getByName("text") as Phaser.GameObjects.BitmapText | undefined;
        const shadowObj = btn.getByName("text_shadow") as Phaser.GameObjects.BitmapText | undefined;
        if (textObj) textObj.x = 0;
        if (shadowObj) shadowObj.x = 2;
        this.fitButtonLabelToWidth(btn, contentW - 84);

        const isArena = Boolean(room.metadata?.isArenaMode ?? room.metadata?.isSandboxMode);
        const iconKey = isArena ? "icon_arena" : "icon_standard";
        const tooltipKey = isArena ? "mode_arena" : "mode_standard";
        log("Lobby", `[LobbyUIManager] Room ${room.roomId} metadata:`, room.metadata, `-> Mode: ${isArena ? "Arena" : "Standard"}`);

        const iconX = -contentW / 2 + 22;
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

        const fpMethod = normalizeFirstPlayerMethod(room.metadata?.firstPlayerMethod) as FirstPlayerMethod;
        const fpLabel = UI_STRINGS.SETTINGS.FIRST_PLAYER_METHODS[fpMethod];
        const fpIcon = this.scene.add
          .text(contentW / 2 - 22, 0, FIRST_PLAYER_METHOD_ICONS[fpMethod], {
            fontSize: "17px",
            color: "#ffe44d",
            resolution: ViewportManager.getTextResolution(),
          })
          .setOrigin(0.5)
          .setInteractive({ useHandCursor: true });
        fpIcon.on("pointerover", () => {
          const bounds = fpIcon.getBounds();
          TooltipManager.show(
            bounds.centerX,
            bounds.top,
            UI_STRINGS.LOBBY.ROOM_FIRST_PLAYER_TOOLTIP(fpLabel),
          );
        });
        fpIcon.on("pointerout", () => {
          TooltipManager.hide();
        });
        fpIcon.on("pointerdown", () => {
          this.soundManager.playSound("UI_TOGGLE");
          joinCallback(room.roomId, btn);
        });

        rowContainer.add([btn, modeIcon, fpIcon]);
        this.listContainer.add(rowContainer);
      });
    }

    if (hadOpenGames !== hasOpenGames) {
      this.resize(this.scene.scale.width, this.scene.scale.height);
    }
    this.updateScrollLimits(rooms.length);
  }

  public updateDeckButtonText(filename: string, count: number, mainCount?: number, reserveCount?: number) {
    if (!this.deckSelectBtn) return;
    const textObj = this.deckSelectBtn.getByName(
      "text",
    ) as Phaser.GameObjects.BitmapText | undefined;
    if (!textObj) return;
    const shadowText = this.deckSelectBtn.getByName(
      "text_shadow",
    ) as Phaser.GameObjects.BitmapText | undefined;

    let countLabel = `(${count})`;
    if (mainCount !== undefined && reserveCount !== undefined && reserveCount > 0) {
      countLabel = `(M:${mainCount} R:${reserveCount})`;
    }

    const maxInnerTextWidth = LOBBY_LAYOUT_CONSTANTS.CONTENT_WIDTH - 34; // 266px (matches botDeckSelectBtn)
    const minReadableScale = 0.72;
    let displayName = filename.length > 15 ? `${filename.substring(0, 12)}...` : filename;
    let newText = UI_STRINGS.LOBBY.BTN_PLAYER_DECK_SELECTED(displayName, countLabel);

    const fontSize = newText.length > 28 ? 21 : 23;
    textObj.setFontSize(fontSize);
    shadowText?.setFontSize(fontSize);
    textObj.setText(newText);
    shadowText?.setText(newText);
    textObj.setScale(1);
    shadowText?.setScale(1);

    // If scaling down to minReadableScale still overflows, shorten the deck name with "..."
    if (textObj.width * minReadableScale > maxInnerTextWidth) {
      const rawBase = filename;
      let cutLen = Math.min(rawBase.length, 15);
      while (cutLen > 1 && textObj.width * minReadableScale > maxInnerTextWidth) {
        cutLen--;
        displayName = `${rawBase.substring(0, cutLen)}...`;
        newText = UI_STRINGS.LOBBY.BTN_PLAYER_DECK_SELECTED(displayName, countLabel);
        textObj.setText(newText);
      }
      // Final fallback if prefix + count alone still exceeds width at minReadableScale
      while (newText.length > 4 && textObj.width * minReadableScale > maxInnerTextWidth) {
        newText = `${newText.substring(0, newText.length - 4)}...`;
        textObj.setText(newText);
      }
      shadowText?.setText(newText);
    }

    if (textObj.width > maxInnerTextWidth) {
      const fitScale = maxInnerTextWidth / textObj.width;
      textObj.setScale(fitScale);
      shadowText?.setScale(fitScale);
    }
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

    const fontSize = label.length > 28 ? 21 : 23;
    textObj?.setFontSize(fontSize);
    shadowText?.setFontSize(fontSize);
    textObj?.setText(label);
    shadowText?.setText(label);
    textObj?.setScale(1);
    shadowText?.setScale(1);
    const maxInnerTextWidth = deckName ? 236 : 266;
    if (textObj && textObj.width > maxInnerTextWidth) {
      const fitScale = maxInnerTextWidth / textObj.width;
      textObj.setScale(fitScale);
      shadowText?.setScale(fitScale);
    }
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

  public updateFirstPlayerMethodBadge(rawMethod?: string | null) {
    if (!this.firstPlayerMethodText) return;
    const method = normalizeFirstPlayerMethod(rawMethod) as FirstPlayerMethod;
    const label = UI_STRINGS.SETTINGS.FIRST_PLAYER_METHODS[method];
    this.firstPlayerMethodText.setText(
      `${FIRST_PLAYER_METHOD_ICONS[method]} ${UI_STRINGS.LOBBY.FIRST_PLAYER_METHOD_BADGE(label)}`,
    );
  }

  public setSinglePlayerVisible(visible: boolean) {
    this.isSinglePlayerVisible = visible;
    this.singlePlayerHeader?.setVisible(visible);
    this.singlePlayerBtn?.setVisible(visible);
    this.difficultySelector?.setVisible(visible);
    this.botDeckSelectBtn?.setVisible(visible);
    if (!visible) {
      this.closeBotDeckDropdown();
    }
  }

  public resize(width: number, height: number) {
    if (!this.titleText || !this.titleText.active) return;
    this.closeBotDeckDropdown();
    const headerLayout = LobbyUIManager.computeHeaderRowLayout(width, height);
    const { isMobileLandscape, isMultiColumn } = headerLayout;
    const hasOpenGames = this.openRoomsCount > 0;
    const isThreeColumn = isMultiColumn && this.isSinglePlayerVisible && hasOpenGames;
    const isNarrowPortrait = !isMultiColumn && width < 600 && height > width;

    const baseUiScale = headerLayout.uiScale;
    const uiScale = isThreeColumn
      ? isMobileLandscape
        ? Math.max(0.48, Math.min(baseUiScale, Math.min(0.72, (width - 56) / 1050)))
        : Math.max(0.74, Math.min(baseUiScale, (width - 80) / 1080))
      : baseUiScale;

    if (this.titleText) {
      this.background?.setPosition(width / 2, height / 2);
      this.titleText.setPosition(width / 2, height * (isMobileLandscape ? 0.055 : 0.08));
      const titleFontSize = isMobileLandscape
        ? Math.max(24, Math.min(48, height * 0.078))
        : isNarrowPortrait
          ? Math.max(28, Math.min(48, width * 0.11))
          : Math.max(32, Math.min(78, height * 0.092));
      this.titleText.setFontSize(titleFontSize);
      if (isNarrowPortrait) {
        const measuredWidth = this.titleText.width || 0;
        const maxTitleWidth = width * 0.9;
        const titleScale = measuredWidth > maxTitleWidth ? maxTitleWidth / measuredWidth : 1;
        this.titleText.setScale(titleScale);
      } else {
        this.titleText.setScale(1);
      }
    }
    if (this.subtitleText && this.subtitleText.active) {
      this.subtitleText.setPosition(width / 2, height * (isMobileLandscape ? 0.125 : 0.158));
      this.subtitleText.setFontSize(
        isMobileLandscape
          ? Math.max(16, Math.min(25, height * 0.04))
          : Math.max(20, Math.min(38, height * 0.048)),
      );
    }

    const contentW = LOBBY_LAYOUT_CONSTANTS.CONTENT_WIDTH;
    const panelW = LOBBY_LAYOUT_CONSTANTS.PANEL_WIDTH;
    const halfPanel = (panelW / 2) * uiScale;

    // Horizontal column anchors (all panels have identical panelWidth = 332 * uiScale)
    const spread = isThreeColumn
      ? isMobileLandscape
        ? Math.min(width * 0.34, 352 * uiScale)
        : Math.min(width * 0.32, 368 * uiScale)
      : isMultiColumn
        ? isMobileLandscape
          ? Math.min(width * 0.25, 280)
          : Math.min(width * 0.21, 270)
        : 0;
    const leftX = isMultiColumn ? width / 2 - spread : width / 2;
    const rightX = isMultiColumn ? width / 2 + spread : width / 2;
    const listX = isThreeColumn ? width / 2 : rightX;

    // Symmetrical Header Row:
    // Left [panelLeft .. panelRight]: Your Name flush at panelLeft, playerNameInput flush at panelRight
    // Right: Your Deck button centered on rightX with exact contentWidth
    if (isMultiColumn) {
      const panelLeft = leftX - halfPanel;
      const panelRight = leftX + halfPanel;

      if (this.nameLabel && this.nameLabel.active) {
        this.nameLabel.setFontSize(26);
        this.nameLabel.setOrigin(0, 0.5);
        this.nameLabel.setPosition(panelLeft, headerLayout.headerRowY);
        this.nameLabel.setScale(uiScale);
      }
      if (this.deckSelectBtn) {
        this.deckSelectBtn.setPosition(rightX, headerLayout.headerRowY);
        this.deckSelectBtn.setData("baseScale", uiScale);
        this.deckSelectBtn.setScale(uiScale);
      }

      const rawDisplayW =
        (this.nameLabel as any)?.displayWidth ||
        (((this.nameLabel as any)?.width || 136) * uiScale);
      const labelDisplayW = Math.min(panelW * uiScale * 0.52, Math.max(70 * uiScale, rawDisplayW));
      const gapPx = 12 * uiScale;
      const inputLeft = panelLeft + labelDisplayW + gapPx;
      const targetWidth = Math.max(80 * uiScale, panelRight - inputLeft);
      const targetHeight = LOBBY_LAYOUT_CONSTANTS.BUTTON_HEIGHT * uiScale;

      this.lastHeaderInputPlacement = {
        x: inputLeft + targetWidth / 2,
        left: inputLeft,
        right: inputLeft + targetWidth,
        y: headerLayout.headerRowY,
        width: targetWidth,
        height: targetHeight,
        scale: 1,
        uiScale,
      };
    } else {
      if (this.nameLabel && this.nameLabel.active) {
        this.nameLabel.setFontSize(32);
        this.nameLabel.setOrigin(0.5, 0.5);
        this.nameLabel.setPosition(headerLayout.nameLabelX, headerLayout.nameLabelY);
        this.nameLabel.setScale(uiScale);
      }
      if (this.deckSelectBtn) {
        this.deckSelectBtn.setPosition(headerLayout.deckBtnX, headerLayout.deckBtnY);
        this.deckSelectBtn.setData("baseScale", uiScale);
        this.deckSelectBtn.setScale(uiScale);
      }
      const portraitW = contentW * uiScale;
      const portraitLeft = headerLayout.inputX - portraitW / 2;
      this.lastHeaderInputPlacement = {
        x: headerLayout.inputX,
        left: portraitLeft,
        right: portraitLeft + portraitW,
        y: headerLayout.inputY,
        width: portraitW,
        height: LOBBY_LAYOUT_CONSTANTS.BUTTON_HEIGHT * uiScale,
        scale: 1,
        uiScale,
      };
    }
    this.onHeaderInputLayout?.(this.lastHeaderInputPlacement);

    // Exact midpoint divider between header bottom edge and column panel top edge
    const headerBottomY = isMultiColumn
      ? headerLayout.headerRowY + 25 * uiScale
      : headerLayout.deckBtnY + 25 * uiScale;
    const sectionGap = (isMobileLandscape ? 11 : 20) * uiScale;
    const dividerY = headerBottomY + sectionGap;
    const panelTopY = dividerY + sectionGap;
    const dividerHalfSpan = isMultiColumn
      ? spread + halfPanel
      : Math.min(width * 0.42, halfPanel);
    this.drawSectionDivider(width, dividerY, dividerHalfSpan, uiScale);

    // Fixed, compact 4-row vertical grid (no vertical stretching of columns!)
    const hasReconnect = Boolean(this.reconnectBtn && this.reconnectBtn.visible);
    const headerY = panelTopY + (isMobileLandscape ? 22 : 26) * uiScale;
    const rowStepUnscaled = isMobileLandscape ? 54 : 60;
    const rowStep = rowStepUnscaled * uiScale;
    const firstRowY = headerY + (isMobileLandscape ? 48 : 54) * uiScale;
    const rowY = [
      firstRowY,
      firstRowY + rowStep,
      firstRowY + 2 * rowStep,
      firstRowY + 3 * rowStep,
    ];
    this.itemHeight = rowStepUnscaled;

    let listY: number;
    this.columnPanels?.clear();

    if (isMultiColumn) {
      // Uniform panel height based on the 4-row grid (or 3-row when neither Reconnect nor 4+ rooms exist)
      const totalGridRows = hasReconnect || this.openRoomsCount >= 4 ? 4 : 3;
      const panelBottomY = rowY[totalGridRows - 1] + (isMobileLandscape ? 46 : 52) * uiScale;

      this.drawColumnPanel(leftX, panelTopY, panelBottomY, uiScale);
      if (hasOpenGames) {
        this.drawColumnPanel(listX, panelTopY, panelBottomY, uiScale);
      }
      if (this.isSinglePlayerVisible) {
        this.drawColumnPanel(rightX, panelTopY, panelBottomY, uiScale);
      }

      // Unified headers on the exact same Y line
      this.multiplayerHeader?.setVisible(true).setPosition(leftX, headerY).setScale(uiScale);
      this.openGamesHeader?.setVisible(hasOpenGames).setPosition(listX, headerY).setScale(uiScale);
      this.singlePlayerHeader
        ?.setVisible(this.isSinglePlayerVisible)
        .setPosition(rightX, headerY)
        .setScale(uiScale);

      // Left column: Multiplayer — fixed compact rows rowY[0..3] (or rowY[0..2] when Reconnect is hidden)
      let mpIdx = 0;
      if (hasReconnect && this.reconnectBtn) {
        this.reconnectBtn.setPosition(leftX, rowY[mpIdx++]);
        this.reconnectBtn.setData("baseScale", uiScale);
        this.reconnectBtn.setScale(uiScale);
      }
      if (this.createBtn) {
        this.createBtn.setPosition(leftX, rowY[mpIdx++]);
        this.createBtn.setData("baseScale", uiScale);
        this.createBtn.setScale(uiScale);
      }
      if (this.modeToggle) {
        this.modeToggle.setPosition(leftX, rowY[mpIdx++], uiScale);
      }
      if (this.loadGameBtn) {
        this.loadGameBtn.setPosition(leftX, rowY[mpIdx++]);
        this.loadGameBtn.setData("baseScale", uiScale);
        this.loadGameBtn.setScale(uiScale);
      }
      if (this.firstPlayerMethodText) {
        const lastMpRowY = rowY[Math.max(0, mpIdx - 1)];
        this.firstPlayerMethodText
          .setPosition(leftX, lastMpRowY + (isMobileLandscape ? 33 : 37) * uiScale)
          .setScale(uiScale);
      }

      // Right column: Single Player — ALWAYS anchored to compact top rows rowY[0], rowY[1], rowY[2] (rowY[3] stays empty!)
      if (this.isSinglePlayerVisible && this.singlePlayerBtn) {
        this.singlePlayerBtn.setPosition(rightX, rowY[0]);
        this.singlePlayerBtn.setData("baseScale", uiScale);
        this.singlePlayerBtn.setScale(uiScale);

        if (this.difficultySelector) {
          this.difficultySelector.setPosition(rightX, rowY[1], uiScale);
        }

        if (this.botDeckSelectBtn) {
          this.botDeckSelectBtn.setPosition(rightX, rowY[2]);
          this.botDeckSelectBtn.setData("baseScale", uiScale);
          this.botDeckSelectBtn.setScale(uiScale);
        }
      }

      // Center (3-col) or Right (Arena 2-col) Open Games list aligned to exact rowY[0]
      listY = rowY[0];
    } else {
      // Narrow / Portrait 1-column stacked layout with dark panels per section
      let currentY = headerY;
      const mpPanelTop = panelTopY;
      this.multiplayerHeader?.setVisible(true).setPosition(leftX, currentY).setScale(uiScale);
      currentY += 56 * uiScale;

      if (hasReconnect && this.reconnectBtn) {
        this.reconnectBtn.setPosition(leftX, currentY);
        this.reconnectBtn.setData("baseScale", uiScale);
        this.reconnectBtn.setScale(uiScale);
        currentY += 62 * uiScale;
      }

      if (this.createBtn) {
        this.createBtn.setPosition(leftX, currentY);
        this.createBtn.setData("baseScale", uiScale);
        this.createBtn.setScale(uiScale);
      }
      currentY += 54 * uiScale;

      if (this.modeToggle) {
        this.modeToggle.setPosition(leftX, currentY, uiScale);
      }
      currentY += 54 * uiScale;

      if (this.loadGameBtn) {
        this.loadGameBtn.setPosition(leftX, currentY);
        this.loadGameBtn.setData("baseScale", uiScale);
        this.loadGameBtn.setScale(uiScale);
      }
      if (this.firstPlayerMethodText) {
        this.firstPlayerMethodText
          .setPosition(leftX, currentY + 34 * uiScale)
          .setScale(uiScale);
      }
      this.drawColumnPanel(leftX, mpPanelTop, currentY + 50 * uiScale, uiScale);
      currentY += 84 * uiScale;

      this.singlePlayerHeader?.setVisible(this.isSinglePlayerVisible);
      if (this.isSinglePlayerVisible && this.singlePlayerBtn) {
        const spPanelTop = currentY - 24 * uiScale;
        this.singlePlayerHeader?.setPosition(leftX, currentY).setScale(uiScale);
        currentY += 56 * uiScale;

        this.singlePlayerBtn.setPosition(leftX, currentY);
        this.singlePlayerBtn.setData("baseScale", uiScale);
        this.singlePlayerBtn.setScale(uiScale);

        if (this.difficultySelector) {
          this.difficultySelector.setPosition(leftX, currentY + 54 * uiScale, uiScale);
          currentY += 108 * uiScale;
        } else {
          currentY += 62 * uiScale;
        }

        if (this.botDeckSelectBtn) {
          this.botDeckSelectBtn.setPosition(leftX, currentY);
          this.botDeckSelectBtn.setData("baseScale", uiScale);
          this.botDeckSelectBtn.setScale(uiScale);
        }
        this.drawColumnPanel(leftX, spPanelTop, currentY + 36 * uiScale, uiScale);
        currentY += 74 * uiScale;
      }

      if (hasOpenGames) {
        this.openGamesHeader?.setVisible(true).setPosition(leftX, currentY).setScale(uiScale);
        currentY += 56 * uiScale;
      } else {
        this.openGamesHeader?.setVisible(false);
      }
      listY = currentY;
    }

    const statusY = isMobileLandscape
      ? height - 10
      : isNarrowPortrait
        ? height - 64
        : height - 40;
    const maxMultiColRows = hasReconnect || this.openRoomsCount >= 4 ? 4 : 3;
    const listHeight = isMultiColumn
      ? Math.min(maxMultiColRows * this.itemHeight * uiScale, Math.max(0, statusY - 16 * uiScale - listY))
      : isNarrowPortrait
        ? Math.max(0, statusY - 26 - listY)
        : Math.max(0, statusY - 20 - listY);

    this.listContainer.setPosition(listX, listY);
    this.listContainer.setScale(uiScale);

    // Maske und Scroll aktualisieren
    const scaledItemHeight = this.itemHeight * uiScale;
    this.visibleItems = Math.max(
      1,
      Math.floor(listHeight / scaledItemHeight),
    );
    const maskHeight = this.visibleItems * this.itemHeight * uiScale;
    const panelHalfW = (LOBBY_LAYOUT_CONSTANTS.PANEL_WIDTH / 2) * uiScale;
    const arrowOffsetX = isMultiColumn ? panelHalfW - 10 * uiScale : 176 * uiScale;

    if (listHeight > 0) {
      this.listMaskGraphics.clear();
      this.listMaskGraphics.fillStyle(0xffffff, 1);
      this.listMaskGraphics.fillRect(
        listX - panelHalfW,
        listY - (this.itemHeight / 2) * uiScale,
        panelHalfW * 2,
        maskHeight,
      );

      this.upArrow.setPosition(listX + arrowOffsetX, listY - 10 * uiScale);
      this.upArrow.setScale(uiScale);
      this.downArrow.setPosition(listX + arrowOffsetX, listY + maskHeight - 40 * uiScale);
      this.downArrow.setScale(uiScale);
    }

    this.statusText?.setOrigin(0.5, isMobileLandscape ? 1 : 0.5).setPosition(width / 2, statusY);
    this.statusText?.setScale(
      isMobileLandscape ? uiScale : isNarrowPortrait ? Math.min(uiScale, 0.9) : 1,
    );
    if (isNarrowPortrait) {
      this.debugText?.setOrigin(0.5, 1).setPosition(width / 2, height - 28).setScale(0.85);
      this.legalBtn?.setOrigin(0, 1).setPosition(10, height - 8);
      this.privacyBtn?.setOrigin(1, 1).setPosition(width - 10, height - 8);
    } else if (isMobileLandscape) {
      this.debugText?.setOrigin(1, 1).setPosition(width - 8, height - 6).setScale(0.75);
      this.legalBtn?.setOrigin(0, 1).setPosition(10, height - 10);
      this.privacyBtn?.setOrigin(0, 1).setPosition(160, height - 10);
    } else {
      this.debugText?.setOrigin(1, 1).setPosition(width - 10, height - 10).setScale(1);
      this.legalBtn?.setOrigin(0, 1).setPosition(10, height - 10);
      this.privacyBtn?.setOrigin(0, 1).setPosition(160, height - 10);
    }

    const showRotateHint = LobbyUIManager.shouldShowRotateHint(width, height);
    if (this.rotateHintBanner) {
      this.rotateHintBanner.setVisible(showRotateHint);
      if (showRotateHint) {
        const pillWidth = Math.min(width - 20, Math.max(240, (this.rotateHintText?.width || 250) + 24));
        const pillHeight = 26;
        this.rotateHintBg?.clear();
        this.rotateHintBg?.fillStyle(0x0f172a, 0.88);
        this.rotateHintBg?.fillRoundedRect(-pillWidth / 2, -pillHeight / 2, pillWidth, pillHeight, 8);
        this.rotateHintBg?.lineStyle(1, 0xd4af37, 0.85);
        this.rotateHintBg?.strokeRoundedRect(-pillWidth / 2, -pillHeight / 2, pillWidth, pillHeight, 8);
        this.rotateHintBanner.setPosition(width / 2, Math.max(18, height * 0.025));
      }
    }

    this.settingsButton?.resize(width, height * 0.18);
    this.exitButton?.resize(width, height * 0.18);
    if (this.helpButton) this.helpButton.resize(width, height * 0.7);
  }

  private drawColumnPanel(centerX: number, topY: number, bottomY: number, uiScale: number) {
    if (!this.columnPanels) return;
    const outerW = LOBBY_LAYOUT_CONSTANTS.PANEL_WIDTH * uiScale;
    const panelH = Math.max(60 * uiScale, bottomY - topY);
    const left = centerX - outerW / 2;
    const radius = 12 * uiScale;
    this.columnPanels.fillStyle(0x120c08, 0.68);
    this.columnPanels.fillRoundedRect(left, topY, outerW, panelH, radius);
    this.columnPanels.lineStyle(1, 0x8c6d3f, 0.78);
    this.columnPanels.strokeRoundedRect(left, topY, outerW, panelH, radius);
  }

  private fitButtonLabelToWidth(btn: Phaser.GameObjects.Container, maxInnerWidth: number) {
    const textObj = btn.getByName("text") as Phaser.GameObjects.BitmapText | undefined;
    const shadowObj = btn.getByName("text_shadow") as Phaser.GameObjects.BitmapText | undefined;
    if (!textObj) return;
    textObj.setScale(1);
    shadowObj?.setScale(1);
    if (textObj.width > maxInnerWidth) {
      const fitScale = maxInnerWidth / textObj.width;
      textObj.setScale(fitScale);
      shadowObj?.setScale(fitScale);
    }
  }

  private drawSectionDivider(
    width: number,
    y: number,
    halfSpan: number,
    uiScale: number,
  ) {
    if (!this.sectionDivider) return;
    const accentHalf = halfSpan * 0.36;
    this.sectionDivider.clear();
    // Full-width warm bronze/gold bar matching column panel borders
    this.sectionDivider.lineStyle(Math.max(1.5, 2 * uiScale), 0x9e7b47, 0.8);
    this.sectionDivider.beginPath?.();
    this.sectionDivider.moveTo?.(width / 2 - halfSpan, y);
    this.sectionDivider.lineTo?.(width / 2 + halfSpan, y);
    this.sectionDivider.strokePath?.();
    // Brighter gold center highlight
    this.sectionDivider.lineStyle(Math.max(2, 2.6 * uiScale), 0xffe44d, 0.88);
    this.sectionDivider.beginPath?.();
    this.sectionDivider.moveTo?.(width / 2 - accentHalf, y);
    this.sectionDivider.lineTo?.(width / 2 + accentHalf, y);
    this.sectionDivider.strokePath?.();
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
    this.columnPanels?.destroy();
    this.listMaskGraphics?.destroy();
    this.listContainer?.destroy();
    this.sectionDivider?.destroy();
    this.multiplayerHeader?.destroy();
    this.openGamesHeader?.destroy();
    this.singlePlayerHeader?.destroy();
    this.titleText?.destroy();
    this.subtitleText?.destroy();
    this.statusText?.destroy();
    this.debugText?.destroy();
    this.nameLabel?.destroy();
    this.createBtn?.destroy();
    this.modeToggle?.destroy();
    this.singlePlayerBtn?.destroy();
    this.difficultySelector?.destroy();
    this.botDeckSelectBtn?.destroy();
    this.botDeckDropdown?.destroy();
    this.deckSelectBtn?.destroy();
    this.loadGameBtn?.destroy();
    this.reconnectBtn?.destroy();
    this.firstPlayerMethodText?.destroy();
    this.settingsButton?.destroy();
    this.exitButton?.destroy();
    this.helpButton?.destroy();
    this.legalBtn?.destroy();
    this.privacyBtn?.destroy();
    this.rotateHintBanner?.destroy();
    this.upArrow?.destroy();
    this.downArrow?.destroy();
    this.background?.destroy();
  }
}

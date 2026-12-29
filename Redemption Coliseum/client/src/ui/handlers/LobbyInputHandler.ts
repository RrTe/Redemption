import Phaser from "phaser";
import { LobbyUIManager } from "../managers/LobbyUIManager";
import { LobbyDomManager } from "../managers/LobbyDomManager";
import { SoundManager } from "../../managers/SoundManager";
import { LobbyNetworkManager } from "../../network/LobbyNetworkManager";
import { LobbyDataManager } from "../managers/LobbyDataManager";
import { DeckUtils } from "../../utils/DeckUtils";
import { DeckStatsUpdater } from "../../managers/DeckStatsUpdater";
import { log } from "../../utils/logger";
import { UI_STRINGS } from "../../constants/uiStrings";
import {
  DEFAULT_BOT_DECK_ID,
  type BotDeckId,
  type BotDifficulty,
} from "../../../../shared/botConstants.js";

/**
 * Handles all user interactions in the LobbyScene.
 */
export class LobbyInputHandler {
  private scene: Phaser.Scene;
  private uiManager: LobbyUIManager;
  private domManager: LobbyDomManager;
  private soundManager: SoundManager;
  private networkManager: LobbyNetworkManager;
  private dataManager: LobbyDataManager;

  constructor(
    scene: Phaser.Scene,
    uiManager: LobbyUIManager,
    domManager: LobbyDomManager,
    soundManager: SoundManager,
    networkManager: LobbyNetworkManager,
    dataManager: LobbyDataManager
  ) {
    this.scene = scene;
    this.uiManager = uiManager;
    this.domManager = domManager;
    this.soundManager = soundManager;
    this.networkManager = networkManager;
    this.dataManager = dataManager;
  }

  /**
   * Registers listeners for static UI elements.
   */
  public registerHandlers() {
    // Scroll Logic
    this.uiManager.upArrow.on("pointerdown", () => this.uiManager.scrollList(100));
    this.uiManager.downArrow.on("pointerdown", () => this.uiManager.scrollList(-100));
    
    this.scene.input.on("wheel", this.handleWheel, this);

    // Side Button Hover Tweens are now handled internally by SidebarButton
    // Click logic is also passed in the constructor of SidebarButton in LobbyUIManager
    this.scene.events.on("help_button_clicked", () => {
      this.domManager.toggleHelp();
    });

    this.uiManager.legalBtn.on("pointerdown", () => {
      window.open("/impressum.html", "_blank");
    });

    this.uiManager.privacyBtn.on("pointerdown", () => {
      window.open("/privacy.html", "_blank");
    });

    // Main Menu Actions
    this.uiManager.createButtons({
      onCreate: () => this.handleCreateGame(),
      onSinglePlayer: () => this.handleCreateBotGame(),
      onDifficultyChanged: (difficulty: BotDifficulty) => {
        log("Lobby", `[LobbyInputHandler] Bot difficulty changed: ${difficulty}`);
        this.dataManager.botDifficulty = difficulty;
      },
      onSelectBotDeck: () =>
        this.uiManager.toggleBotDeckDropdown(
          this.dataManager.selectedBotDeckId,
          Boolean(this.dataManager.selectedBotDeck),
        ),
      onSelectBotDeckPreset: (deckId: BotDeckId) => this.handleSelectBotDeckPreset(deckId),
      onSelectCustomBotDeck: () => this.handleBotDeckSelection(),
      onClearBotDeck: () => this.handleClearBotDeck(),
      onSelectDeck: () => this.handleDeckSelection(),
      onLoad: () => this.handleLoadGame(),
      onReconnect: () => this.handleReconnect(),
      onClearSession: () => this.handleClearSession(),
      onModeChanged: (isArena: boolean) => {
        log("Lobby", `[LobbyInputHandler] onModeChanged received: isArena=${isArena}`);
        this.dataManager.isArenaMode = isArena;
        this.uiManager.setSinglePlayerVisible(!isArena);
        this.uiManager.resize(this.scene.scale.width, this.scene.scale.height);
      },
    });
    this.uiManager.setSinglePlayerVisible(!this.dataManager.isArenaMode);
  }

  public checkActiveSession() {
    this.uiManager.reconnectBtn?.setVisible(
      this.networkManager.hasActiveSession()
    );
  }

  private async handleCreateGame(savedState?: any) {
    try {
      const name = this.domManager.getPlayerName();
      if (name) this.dataManager.playerName = name;

      this.uiManager.lockAllButtons();
      this.uiManager.statusText.setText("Creating game...");
      log("Lobby", `[LobbyInputHandler] handleCreateGame with isArenaMode=${this.dataManager.isArenaMode}`);
      DeckStatsUpdater.setActiveMatchDeck(
        savedState ? null : this.dataManager.selectedDeck,
      );

      await this.networkManager.createGame({
        playerName: this.dataManager.playerName,
        deck: this.dataManager.selectedDeck,
        savedState,
        isArenaMode: this.dataManager.isArenaMode,
      });

    } catch (e: any) {
      this.uiManager.statusText.setText("Error: " + e.message);
      this.uiManager.unlockInput();
      this.networkManager.resetTransition();
    }
  }

  private async handleCreateBotGame() {
    try {
      const name = this.domManager.getPlayerName();
      if (name) this.dataManager.playerName = name;

      this.uiManager.lockAllButtons();
      this.uiManager.statusText.setText(UI_STRINGS.SINGLE_PLAYER.STATUS_CREATING);
      log(
        "Lobby",
        `[LobbyInputHandler] handleCreateBotGame with difficulty=${this.dataManager.botDifficulty}`,
      );
      DeckStatsUpdater.setActiveMatchDeck(this.dataManager.selectedDeck);

      await this.networkManager.createBotGame({
        playerName: this.dataManager.playerName,
        deck: this.dataManager.selectedDeck,
        botDifficulty: this.dataManager.botDifficulty,
        botDeckId: this.dataManager.selectedBotDeckId,
        botCustomDeck: this.dataManager.selectedBotDeck,
      });
    } catch (e: any) {
      this.uiManager.statusText.setText(
        UI_STRINGS.SINGLE_PLAYER.ERROR_MESSAGE(e?.message || "Unknown error"),
      );
      this.uiManager.unlockInput();
      this.networkManager.resetTransition();
    }
  }

  private handleBotDeckSelection() {
    this.domManager.openFileSelector(".txt,.json,.dek", async (content, fileName) => {
      try {
        const deck = DeckUtils.parseDeck(content, fileName);
        const cleanName = fileName.replace(/\.(json|dek|txt)$/i, "");
        deck.name = cleanName;

        this.uiManager.statusText.setText(
          UI_STRINGS.SINGLE_PLAYER.STATUS_VALIDATING_BOT_DECK,
        );
        const result = await this.networkManager.validateBotDeck(deck);

        if (result.valid) {
          this.dataManager.selectedBotDeck = deck;
          const totalCards = (deck.main?.length || 0) + (deck.reserve?.length || 0);
          this.uiManager.updateBotDeckButtonText(cleanName, totalCards);
          this.uiManager.statusText.setText(
            UI_STRINGS.SINGLE_PLAYER.STATUS_BOT_DECK_LOADED(cleanName),
          );
          return;
        }

        const sections = [
          {
            label: UI_STRINGS.SINGLE_PLAYER.BOT_DECK_MISSING_EFFECTS_LABEL,
            items: result.missingActions || [],
          },
          {
            label: UI_STRINGS.SINGLE_PLAYER.BOT_DECK_MISSING_CONDITIONS_LABEL,
            items: result.unsupportedConditions || [],
          },
          {
            label: UI_STRINGS.SINGLE_PLAYER.BOT_DECK_TABLETOP_ONLY_LABEL,
            items: (result.tabletopFallbackCards || []).slice(0, 8),
          },
          {
            label: UI_STRINGS.SINGLE_PLAYER.BOT_DECK_TYPE1_ERRORS_LABEL,
            items: result.type1Violations || [],
          },
          {
            label: UI_STRINGS.SINGLE_PLAYER.BOT_DECK_MISSING_CARDS_LABEL,
            items: (result.missingCardIds || []).slice(0, 8),
          },
        ];

        this.domManager.showBotDeckCompatibilityNotice(cleanName, sections);
        this.uiManager.statusText.setText(
          UI_STRINGS.SINGLE_PLAYER.BOT_DECK_INCOMPATIBLE_TITLE,
        );
      } catch (err: any) {
        log("Lobby", "Error loading/validating bot deck:", err);
        this.uiManager.statusText.setText(
          UI_STRINGS.SINGLE_PLAYER.STATUS_BOT_DECK_PARSE_ERROR(err?.message || "Invalid File"),
        );
      }
    });
  }

  private handleSelectBotDeckPreset(deckId: BotDeckId) {
    this.dataManager.selectedBotDeck = null;
    this.dataManager.selectedBotDeckId = deckId;
    this.uiManager.updateBotDeckButtonText(null, undefined, deckId);
    const label = UI_STRINGS.SINGLE_PLAYER.BOT_DECK_LABELS[deckId];
    this.uiManager.statusText.setText(UI_STRINGS.SINGLE_PLAYER.STATUS_BOT_DECK_LOADED(label));
  }

  private handleClearBotDeck() {
    this.dataManager.selectedBotDeck = null;
    this.dataManager.selectedBotDeckId = DEFAULT_BOT_DECK_ID;
    this.uiManager.updateBotDeckButtonText(null, undefined, DEFAULT_BOT_DECK_ID);
    this.uiManager.statusText.setText(UI_STRINGS.SINGLE_PLAYER.STATUS_BOT_DECK_RESET);
  }

  private handleDeckSelection() {
    this.domManager.openFileSelector(".txt,.json,.dek", (content, fileName) => {
      try {
        const deck = DeckUtils.parseDeck(content, fileName);
        deck.sourceType = "custom";
        this.dataManager.selectedDeck = deck;
        const mainCount = deck.main.length;
        const reserveCount = deck.reserve.length;
        const totalCards = mainCount + reserveCount;
        const cleanName = fileName.replace(/\.(json|dek|txt)$/i, "");
        this.dataManager.selectedDeck.name = cleanName;
        this.uiManager.updateDeckButtonText(cleanName, totalCards, mainCount, reserveCount);
      } catch (err: any) {
        log("Lobby", "Error parsing deck:", err);
        this.uiManager.statusText.setText(`Selection Failed: ${err?.message || "Invalid File"}`);
      }
    });
  }

  private handleLoadGame() {
    this.domManager.openFileSelector(".json", (content) => {
      try {
        this.handleCreateGame(JSON.parse(content));
      } catch (err) {
        log("Lobby", "Error parsing save file:", err);
        this.uiManager.statusText.setText("Invalid Save File");
      }
    });
  }

  private async handleReconnect() {
    const token = localStorage.getItem("reconnectionToken");
    if (!token) return;

    this.uiManager.statusText.setText("Reconnecting...");
    try {
      await this.networkManager.reconnectToGame(token);
    } catch (e: any) {
      this.uiManager.statusText.setText("Reconnect not possible. Session expired.");
      this.uiManager.unlockInput();
      this.handleClearSession();
    }
  }

  private handleClearSession() {
    this.networkManager.clearSession();
    this.uiManager.reconnectBtn?.setVisible(false);
    (this.scene as any).resize({ width: this.scene.scale.width, height: this.scene.scale.height });
  }

  public async handleJoinGame(roomId: string) {
    const name = this.domManager.getPlayerName();
    if (name) this.dataManager.playerName = name;

    this.uiManager.lockAllButtons();
    this.uiManager.statusText.setText("Connecting...");
    DeckStatsUpdater.setActiveMatchDeck(this.dataManager.selectedDeck);

    try {
      await this.networkManager.joinGame(roomId, {
        playerName: this.dataManager.playerName,
        deck: this.dataManager.selectedDeck,
      });
    } catch (e: any) {
      this.uiManager.statusText.setText("Join Error: " + e.message);
      this.uiManager.unlockInput();
      this.networkManager.resetTransition();
    }
  }

  private handleWheel(pointer: Phaser.Input.Pointer, gameObjects: any[], deltaX: number, deltaY: number) {
    if (pointer.y > this.uiManager.listContainer.y) {
      this.uiManager.scrollList(-deltaY * 0.5);
    }
  }

  /**
   * Cleans up global listeners.
   */
  public destroy() {
    this.scene.input.off("wheel", this.handleWheel, this);
    this.scene.events.off("help_button_clicked");
  }

  private playClick() {
    if (this.soundManager) {
      this.soundManager.playSound("UI_TOGGLE");
    }
  }
}
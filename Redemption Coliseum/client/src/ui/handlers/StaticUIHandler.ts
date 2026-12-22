import Phaser from "phaser";
import { type TypedRoom } from "../gameUI.js";
import { type ElementManager } from "../managers/ElementManager.js";
import { type DomUIManager } from "../managers/GameDomManager.js"; // ✨ NEU
import { CardDetailOverlay } from "../overlays/CardDetailOverlay.js";
import { isBoardPeekActive } from "../overlays/ModalBoardPeekHelper.js";
import { log } from "../../utils/logger.js";
import { CLIENT_MESSAGES } from "../../../../shared/protocolConstants.js";
import type { SettingsManager } from "../../managers/SettingsManager.js";
import type { BotSpeedKey } from "../../../../shared/botConstants.js";

/**
 * Handles interactions for global UI buttons (Settings, Save, Help, Concede).
 */
export class StaticUIHandler {
  private scene: Phaser.Scene;
  private room: TypedRoom;
  private elementManager: ElementManager;
  private domUIManager: DomUIManager; // ✨ NEU

  constructor(
    scene: Phaser.Scene,
    room: TypedRoom,
    elementManager: ElementManager,
    domUIManager: DomUIManager, // ✨ NEU
  ) {
    this.scene = scene;
    this.room = room;
    this.elementManager = elementManager;
    this.domUIManager = domUIManager; // ✨ NEU
  }

  public registerHandlers() {
    const { concedeButton } = this.elementManager.staticElements;
    const settingsManager = this.scene.registry.get("settingsManager") as SettingsManager | undefined;
    const state = this.room?.state as any;
    const isBotMatch = Boolean(state?.isBotMatch);
    const isArenaMode = Boolean(state?.isArenaMode ?? state?.isSandboxMode);
    if (isBotMatch && !isArenaMode && settingsManager) {
      const savedSpeed = settingsManager.get("botSpeed");
      if (savedSpeed) {
        this.room.send(CLIENT_MESSAGES.SET_BOT_SPEED, { speed: savedSpeed });
      }
    }

    this.scene.events.on("settings_button_clicked", () => {
      if (isBoardPeekActive()) return;
      this.playClick();
      CardDetailOverlay.hide();
      const liveState = this.room?.state as any;
      this.scene.scene.pause("CardGame");
      this.scene.scene.launch("SettingsDialogScene", {
        parentScene: "CardGame",
        isBotMatch: Boolean(liveState?.isBotMatch),
        isArenaMode: Boolean(liveState?.isArenaMode ?? liveState?.isSandboxMode),
        onBotSpeedChange: (speed: BotSpeedKey) => {
          this.room.send(CLIENT_MESSAGES.SET_BOT_SPEED, { speed });
        },
      });
    });

    this.scene.events.on("save_button_clicked", () => {
      if (isBoardPeekActive()) return;
      this.playClick();
      log("UI", "Requesting save game from server...");
      this.room.send("requestSaveGame", {});
    });

    this.scene.events.on("help_button_clicked", () => {
      if (isBoardPeekActive()) return;
      this.playClick();
      this.domUIManager.toggleHelp(); // ✨ NEU: Delegation an DomUIManager
    });

    concedeButton.on("pointerdown", () => {
      if (isBoardPeekActive()) return;
      this.playClick();
      if (window.confirm("Are you sure you want to concede the game?")) {
        this.room.send("concede", {});
      }
    });
  }

  private playClick() {
    this.scene.game.events.emit("playSound", "UI_TOGGLE");
  }
}

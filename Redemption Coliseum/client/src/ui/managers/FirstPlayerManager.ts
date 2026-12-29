// client/src/ui/managers/FirstPlayerManager.ts
import Phaser from "phaser";
import type { TypedRoom } from "../gameUI";
import type { GameNetworkManager } from "../../network/GameNetworkManager";
import type { SettingsManager } from "../../managers/SettingsManager";
import type { AssetManager } from "./AssetManager";
import type { RoomState } from "../../../../shared/types";
import type { FirstPlayerRollPayload } from "../../../../shared/messages";
import { FIRST_PLAYER_METHODS } from "../../../../shared/firstPlayerConstants.js";
import { FirstPlayerOverlay } from "../components/FirstPlayerOverlay";
import { UI_STRINGS } from "../../constants/uiStrings";
import { error } from "../../utils/logger";

/**
 * Coordinates the pre-Turn-1 Starting Player Determination flow on the client:
 * syncs `RoomState.awaitingFirstPlayerChoice` & `firstPlayerRollJson`, preloads Rarity Draw
 * card artworks via `AssetManager`, and dispatches `chooseFirstPlayer`.
 */
export class FirstPlayerManager {
  private scene: Phaser.Scene;
  private room: TypedRoom;
  private networkManager: GameNetworkManager;
  private settingsManager: SettingsManager;
  private assetManager: AssetManager;
  private overlay: FirstPlayerOverlay;
  private activeRollSignature = "";

  constructor(
    scene: Phaser.Scene,
    room: TypedRoom,
    networkManager: GameNetworkManager,
    settingsManager: SettingsManager,
    assetManager: AssetManager,
  ) {
    this.scene = scene;
    this.room = room;
    this.networkManager = networkManager;
    this.settingsManager = settingsManager;
    this.assetManager = assetManager;
    this.overlay = new FirstPlayerOverlay(scene);

    this.room.onStateChange((state) => this.syncFromState(state));
    if (this.room.state) {
      this.syncFromState(this.room.state);
    }
  }

  public reposition(width: number, height: number): void {
    this.overlay.reposition(width, height);
  }

  public syncFromState(state: RoomState): void {
    if (
      !state ||
      !state.awaitingFirstPlayerChoice ||
      !state.firstPlayerRollJson ||
      Boolean(state.currentPhase) ||
      Boolean(state.winnerId)
    ) {
      if (this.activeRollSignature) {
        this.activeRollSignature = "";
        this.overlay.hide();
      }
      return;
    }

    if (state.firstPlayerRollJson === this.activeRollSignature) {
      return;
    }
    this.activeRollSignature = state.firstPlayerRollJson;

    let roll: FirstPlayerRollPayload | null = null;
    try {
      roll = JSON.parse(state.firstPlayerRollJson) as FirstPlayerRollPayload;
    } catch (err) {
      error("FirstPlayerManager", "Failed to parse firstPlayerRollJson", err);
      return;
    }
    if (!roll) return;

    const mySessionId = this.room.sessionId;
    let opponentSessionId = "";
    let opponentName: string = UI_STRINGS.FIRST_PLAYER.OPPONENT_DEFAULT;
    for (const [sid, p] of state.players.entries()) {
      if (sid !== mySessionId) {
        opponentSessionId = sid;
        opponentName = p?.name || UI_STRINGS.FIRST_PLAYER.OPPONENT_DEFAULT;
        break;
      }
    }

    if (roll.method === FIRST_PLAYER_METHODS.RARITY_DRAW && roll.rarityDraw?.drawnByPlayer) {
      for (const [pid, cardInfo] of Object.entries(roll.rarityDraw.drawnByPlayer)) {
        if (!cardInfo?.imageFile) continue;
        const texKey = `card-${cardInfo.imageFile}`;
        const url = `/assets/cards/${cardInfo.imageFile}.jpg`;
        this.assetManager.loadCardImage(texKey, url, (loadedKey) => {
          this.overlay.refreshCardTexture(pid, loadedKey);
        });
      }
    }

    const skipAnimation = Boolean(
      this.settingsManager?.get?.("skipFirstPlayerAnimation") ||
        !this.settingsManager?.areAnimationsEnabled?.(),
    );

    this.overlay.show({
      roll,
      mySessionId,
      opponentSessionId,
      opponentName,
      isBotMatch: Boolean(state.isBotMatch),
      skipAnimation,
      onPickRaritySlot: (slotIndex) =>
        this.networkManager.sendChooseFirstPlayer({
          action: "pick",
          slotIndex,
        }),
      onPickCoinFace: (coinFace) =>
        this.networkManager.sendChooseFirstPlayer({
          action: "pick",
          coinFace,
        }),
      onPickRpsThrow: (rpsThrow) =>
        this.networkManager.sendChooseFirstPlayer({
          action: "pick",
          rpsThrow,
        }),
      onChoose: (choice) =>
        this.networkManager.sendChooseFirstPlayer({
          action: "turn_order",
          choice,
        }),
      onConfirmBotChoice: () =>
        this.networkManager.sendChooseFirstPlayer({
          action: "turn_order",
          choice: "first",
        }),
    });
  }

  public destroy(): void {
    this.activeRollSignature = "";
    this.overlay.destroy();
  }
}

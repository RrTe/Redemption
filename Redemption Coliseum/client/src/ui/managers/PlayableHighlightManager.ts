import type Phaser from "phaser";
import type { TypedRoom } from "../gameUI";
import type { CardRenderer } from "../renderers/CardRenderer";
import type { SettingsManager } from "../../managers/SettingsManager";
import type { TargetingManager } from "./TargetingManager";
import { GameEvents } from "../../constants/EventNames";
import {
  computePlayableCardIds,
  computeUnplayableOwnCardIds,
} from "../utils/playableCardEvaluator";

/**
 * Event-driven manager that applies the Standard-Mode blue flame highlight
 * to all currently playable/actionable cards in the player's hand and own board.
 *
 * Strictly bound to `SettingsManager.isInGameSupportEnabled()` and inactive in
 * Arena Mode. Evaluates exclusively on state, render, targeting, and settings
 * events (never in the `update()` loop) to preserve mobile performance.
 */
export class PlayableHighlightManager {
  private scene: Phaser.Scene;
  private room: TypedRoom;
  private cardRenderer: CardRenderer;
  private settingsManager?: SettingsManager;
  private targetingManager?: TargetingManager;
  private unsubscribeStateChange: (() => void) | null = null;
  private readonly onRefresh = (): void => {
    this.refreshHighlights();
  };

  constructor(
    scene: Phaser.Scene,
    room: TypedRoom,
    cardRenderer: CardRenderer,
    settingsManager?: SettingsManager,
    targetingManager?: TargetingManager,
  ) {
    this.scene = scene;
    this.room = room;
    this.cardRenderer = cardRenderer;
    this.settingsManager = settingsManager || scene.registry.get("settingsManager");
    this.targetingManager = targetingManager || scene.registry.get("targetingManager");

    this.registerEventHandlers();
  }

  /**
   * Subscribes to state, render, targeting, and settings change events.
   */
  private registerEventHandlers(): void {
    this.scene.events.on(GameEvents.UI_CARDS_RENDERED, this.onRefresh);
    this.scene.events.on(GameEvents.SYSTEM_SETTINGS_CHANGED, this.onRefresh);
    this.scene.events.on(GameEvents.UI_TARGETING_STATE_CHANGED, this.onRefresh);
    this.scene.events.on(GameEvents.NET_STATE_CHANGED, this.onRefresh);

    if (this.room?.onStateChange) {
      const off = this.room.onStateChange(this.onRefresh);
      this.unsubscribeStateChange = typeof off === "function" ? off : null;
    }
  }

  /**
   * Recomputes playable cards for the current state and updates each CardUI's
   * blue playable highlight flag without overriding higher-priority glows.
   */
  public refreshHighlights(): void {
    const state = this.room?.state;
    const sessionId = this.room?.sessionId || "";
    const isInGameSupportEnabled = this.settingsManager?.isInGameSupportEnabled() ?? true;
    const isTargetingActive = Boolean(this.targetingManager?.isTargetingActive?.());

    const playableIds = computePlayableCardIds(
      state,
      sessionId,
      isInGameSupportEnabled,
      { isTargetingActive },
    );
    const dimmedIds = computeUnplayableOwnCardIds(
      state,
      sessionId,
      isInGameSupportEnabled,
      playableIds,
      { isTargetingActive },
    );

    this.cardRenderer.getAllCardUIs().forEach((cardUI, cardId) => {
      cardUI.visuals.updatePlayableHighlight(playableIds.has(cardId));
      cardUI.visuals.updatePlayableDim(dimmedIds.has(cardId));
    });
  }

  /**
   * Cleans up all event listeners and clears active playable highlights.
   */
  public destroy(): void {
    this.scene.events.off(GameEvents.UI_CARDS_RENDERED, this.onRefresh);
    this.scene.events.off(GameEvents.SYSTEM_SETTINGS_CHANGED, this.onRefresh);
    this.scene.events.off(GameEvents.UI_TARGETING_STATE_CHANGED, this.onRefresh);
    this.scene.events.off(GameEvents.NET_STATE_CHANGED, this.onRefresh);

    if (this.unsubscribeStateChange) {
      this.unsubscribeStateChange();
      this.unsubscribeStateChange = null;
    }

    this.cardRenderer.getAllCardUIs().forEach((cardUI) => {
      cardUI.visuals.updatePlayableHighlight(false);
      cardUI.visuals.updatePlayableDim(false);
    });
  }
}

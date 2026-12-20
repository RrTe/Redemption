import Phaser from "phaser";
import { CardUI } from "../CardUI.js";
import { ZONES } from "../../../../shared/zones.js";
import { type TypedRoom } from "../gameUI.js";
import { PreviewManager } from "../managers/PreviewManager.js";
import { type AnimationManager } from "../managers/AnimationManager.js";
import { type GameNetworkManager } from "../../network/GameNetworkManager.js";
import { type MenuFactory } from "../factories/MenuFactory.js";
import { RadialMenu } from "../components/RadialMenu.js";
import { ViewportManager } from "../managers/ViewportManager.js";
import { log } from "../../utils/logger.js";
import { CARD_DRAG_CONFIG, INTERACTION_CONFIG } from "../config/visualConfig.js";

/**
 * Handles interactions specific to individual cards (Radial Menu, Flipping, Face-down).
 */
export class CardInteractionHandler {
  private scene: Phaser.Scene;
  private room: TypedRoom;
  private networkManager: GameNetworkManager;
  private menuFactory: MenuFactory;
  private animationManager: AnimationManager;
  private previewManager: PreviewManager;
  private lastClickTime: number = 0;
  private lastClickedCardId: string | null = null;
  private currentHoveredCard: CardUI | null = null;

  constructor(
    scene: Phaser.Scene,
    room: TypedRoom,
    networkManager: GameNetworkManager,
    menuFactory: MenuFactory,
    animationManager: AnimationManager,
    previewManager: PreviewManager,
  ) {
    this.scene = scene;
    this.room = room;
    this.networkManager = networkManager;
    this.menuFactory = menuFactory;
    this.animationManager = animationManager;
    this.previewManager = previewManager;
    const onModalOpened = () => {
      if (this.currentHoveredCard) {
        this.currentHoveredCard.stopGlow();
        this.currentHoveredCard = null;
      }
    };
    this.scene.game?.events?.on("ui:modalDialogOpened", onModalOpened);
    this.scene.events?.once("shutdown", () => {
      this.scene.game?.events?.off("ui:modalDialogOpened", onModalOpened);
    });
  }

  public setupCardInteractivity(card: CardUI) {
    card.setInteractive({
      hitArea: new Phaser.Geom.Rectangle(0, 0, card.width, card.height),
      hitAreaCallback: Phaser.Geom.Rectangle.Contains,
      useHandCursor: true,
      draggable: true,
    });
  }

  public updateCardHitArea(card: CardUI) {
    if (card.input && card.input.hitArea instanceof Phaser.Geom.Rectangle) {
      card.input.hitArea.setTo(0, 0, card.width, card.height);
    }
  }

  public destroy() {}

  public openCardMenu(
    pointer: Phaser.Input.Pointer,
    card: CardUI,
    onClose: () => void,
  ): RadialMenu {
    this.clearHover();
    const menuConfigs = this.menuFactory.getActionsForCard(card);
    const isCompact = ViewportManager.isTouchPrimary() || ViewportManager.isCompactMode();
    const radius = ViewportManager.vmin(isCompact ? 16 : 8);
    const iconSize = ViewportManager.vmin(isCompact ? 12.5 : 8.3);
    const menuRadius = radius + iconSize / 2;

    const cx = Phaser.Math.Clamp(pointer.x, menuRadius, this.scene.scale.width - menuRadius);
    const cy = Phaser.Math.Clamp(pointer.y, menuRadius, this.scene.scale.height - menuRadius);
    log("Input", `Opening card menu for ${card.cardData.id}`);

    return new RadialMenu(this.scene, cx, cy, radius, menuConfigs, onClose);
  }

  public handleFlip(card: CardUI) {
    log("Input", `Flip requested for card ${card.cardData.id}`);
    this.networkManager.sendUpdateCardState({
      cardId: card.cardData.id,
      updates: { isFlipped: !card.cardData.isFlipped },
    });
  }

  /**
   * Handles the logic for toggling face-down state (Double Click).
   */
  public handleFaceDownToggle(card: CardUI) {
    log("Input", `Face-down toggle requested for card ${card.cardData.id}`);
    this.networkManager.sendUpdateCardState({
      cardId: card.cardData.id,
      updates: { isFaceDown: !card.cardData.isFaceDown },
    });
  }

  public handlePointerUp(pointer: Phaser.Input.Pointer, card: CardUI) {
    // Ignore tap/click if pointer moved significantly (Drag & Drop gesture) or card is being dragged
    if (
      pointer.getDistance() > INTERACTION_CONFIG.TAP_MOVE_THRESHOLD_PX ||
      card.isBeingDragged
    ) {
      return;
    }

    // Right Click Release: Flip Hand Card
    if (pointer.rightButtonReleased()) {
      if (!this.isInteractable(card)) return;
      if (card.currentZone === ZONES.HAND) {
        this.handleFlip(card);
      }
      return;
    }

    // Left Click Release (or Touch Release)
    if (pointer.leftButtonReleased() || pointer.wasTouch) {
      // Mobile: If it was a long press, don't treat it as a tap
      if (pointer.wasTouch && pointer.getDuration() > INTERACTION_CONFIG.LONG_PRESS_MS) {
        return;
      }

      // Check if interactive targeting is active
      const targeting = this.scene.registry.get("targetingManager");
      if (targeting?.isTargetingActive?.()) {
        if (targeting.isCardEligible(card.cardData?.id)) {
          this.scene.events.emit("ui:cardTargetClicked", card);
        }
        return;
      }

      // Mobile: Single Tap toggles preview (no accidental face-down flipping)
      if (pointer.wasTouch || ViewportManager.isTouchPrimary()) {
        if (this.currentHoveredCard === card) {
          this.clearHover();
        } else {
          this.handleHoverIn(card);
        }
        return;
      }

      // Desktop Double Click Detection (All interactable cards including Hand)
      const now = Date.now();
      if (
        this.lastClickedCardId === card.cardData.id &&
        now - this.lastClickTime < INTERACTION_CONFIG.DOUBLE_CLICK_MS
      ) {
        if (this.isInteractable(card)) {
          this.handleFaceDownToggle(card);
        }
        this.lastClickedCardId = null;
      } else {
        this.lastClickedCardId = card.cardData.id;
      }
      this.lastClickTime = now;
      this.scene.events.emit("cardClicked", card);
    }
  }

  public isInteractable(card: CardUI): boolean {
    const zone = card.currentZone;
    return (
      zone === ZONES.TERRITORY ||
      zone === ZONES.ARTIFACT ||
      zone === ZONES.LAND_OF_BONDAGE ||
      zone === ZONES.HAND ||
      zone === ZONES.BATTLEFIELD
    );
  }

  private isCardHoverBlocked(card: CardUI): boolean {
    return Boolean(
      PreviewManager.isModalDialogActive(this.scene) ||
        card.isBeingDragged ||
        card.getData(CARD_DRAG_CONFIG.DATA_KEYS.WAITING_FOR_OVERLAY) ||
        card.getData(CARD_DRAG_CONFIG.DATA_KEYS.WAITING_FOR_SERVER_DROP) ||
        card.getData(CARD_DRAG_CONFIG.DATA_KEYS.IS_SNAPPING_BACK),
    );
  }

  public handleHoverIn(card: CardUI) {
    if (this.isCardHoverBlocked(card)) return;

    if (this.currentHoveredCard === card) {
      return;
    }

    if (this.currentHoveredCard) {
      this.handleHoverOut(this.currentHoveredCard);
    }
    this.currentHoveredCard = card;

    const isTouch = ViewportManager.isTouchPrimary();
    this.previewManager.show(card, this.room.sessionId, isTouch);

    const isMyHandCard =
      card.currentZone === ZONES.HAND &&
      card.cardData.controllerId === this.room.sessionId;

    if (isMyHandCard) {
      this.animationManager.playHandHoverAnimation(card);
      this.scene.game.events.emit("playSound", "CARD_HOVER");
    } else if (
      [ZONES.TERRITORY, ZONES.LAND_OF_BONDAGE, ZONES.BATTLEFIELD].includes(
        card.currentZone,
      )
    ) {
      this.scene.game.events.emit("playSound", "CARD_HOVER_FIELD");
      this.animationManager.playTerritoryHoverAnimation(card);
    }
    card.startGlow();
  }

  /**
   * Cleans up visual hover effects.
   */
  public handleHoverOut(card: CardUI) {
    if (this.isCardHoverBlocked(card)) {
      if (this.currentHoveredCard === card) {
        this.currentHoveredCard = null;
        this.previewManager.hide(card);
      }
      return;
    }

    const isMyHandCard =
      card.currentZone === ZONES.HAND &&
      card.cardData.controllerId === this.room.sessionId;

    if (isMyHandCard) {
      this.animationManager.playHandHoverOutAnimation(card);
    } else {
      this.animationManager.playTerritoryHoverOutAnimation(card);
    }

    if (!card.isBeingDragged) card.stopGlow();

    if (this.currentHoveredCard === card) {
      this.currentHoveredCard = null;
      this.previewManager.hide(card);
    }
  }

  /**
   * Clears the currently hovered card (useful for mobile background taps).
   */
  public clearHover() {
    this.lastClickedCardId = null;
    this.lastClickTime = 0;
    if (this.currentHoveredCard) {
      this.handleHoverOut(this.currentHoveredCard);
    }
  }
}

import Phaser from "phaser";
import { CardUI } from "../CardUI.js";
import { ZONES } from "../../../../shared/zones.js";
import { type TypedRoom } from "../gameUI.js";
import { PreviewManager } from "../managers/PreviewManager.js";
import { type AnimationManager } from "../managers/AnimationManager.js";
import { type GameNetworkManager } from "../../network/GameNetworkManager.js";
import { type MenuFactory } from "../factories/MenuFactory.js";
import { RadialMenu, computeRadialMenuMetrics } from "../components/RadialMenu.js";
import { ViewportManager } from "../managers/ViewportManager.js";
import { isBoardPeekActive } from "../overlays/ModalBoardPeekHelper.js";
import { TooltipManager } from "../managers/TooltipManager.js";
import { CardRepository } from "../../../../shared/CardRepository.js";
import { UI_STRINGS } from "../../constants/uiStrings.js";
import { getActiveCardStatusLabels } from "../utils/cardStatusFormatter.js";
import { log } from "../../utils/logger.js";
import { CARD_DRAG_CONFIG, INTERACTION_CONFIG } from "../config/visualConfig.js";

const STANDARD_FLIP_ZONES = new Set<string>([
  ZONES.HAND,
  ZONES.TERRITORY,
  ZONES.ARTIFACT,
]);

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
  private activeMenuCard: CardUI | null = null;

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

  public destroy() {
    if (this.activeMenuCard) {
      this.activeMenuCard.stopGlow();
      this.activeMenuCard = null;
    }
  }

  public openCardMenu(
    pointer: Phaser.Input.Pointer,
    card: CardUI,
    onClose: () => void,
  ): RadialMenu | null {
    this.clearHover();
    const menuConfigs = this.menuFactory.getActionsForCard(card);
    if (menuConfigs.length === 0) {
      return null;
    }

    if (this.activeMenuCard && this.activeMenuCard !== card) {
      this.activeMenuCard.stopGlow();
    }
    this.activeMenuCard = card;
    card.startGlow();

    const isCompact = ViewportManager.isTouchPrimary() || ViewportManager.isCompactMode();
    const { radius, iconSize } = computeRadialMenuMetrics(
      this.scene.scale.width,
      this.scene.scale.height,
      isCompact,
    );
    const menuRadius = radius + iconSize / 2;

    const cx = Phaser.Math.Clamp(pointer.x, menuRadius, this.scene.scale.width - menuRadius);
    const cy = Phaser.Math.Clamp(pointer.y, menuRadius, this.scene.scale.height - menuRadius);
    log("Input", `Opening card menu for ${card.cardData.id}`);

    return new RadialMenu(
      this.scene,
      cx,
      cy,
      radius,
      menuConfigs,
      () => {
        if (this.activeMenuCard === card) {
          card.stopGlow();
          this.activeMenuCard = null;
        }
        onClose();
      },
      iconSize,
    );
  }

  private canToggleCardInCurrentMode(card: CardUI): boolean {
    const isArena = Boolean(
      (this.room?.state as any)?.isArenaMode ?? (this.room?.state as any)?.isSandboxMode,
    );
    if (isArena) return true;
    if (!STANDARD_FLIP_ZONES.has(card.currentZone)) return false;
    return card.cardData.controllerId === this.room.sessionId;
  }

  public handleFlip(card: CardUI) {
    if (!this.canToggleCardInCurrentMode(card)) {
      return;
    }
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
    if (!this.canToggleCardInCurrentMode(card)) {
      return;
    }
    log("Input", `Face-down toggle requested for card ${card.cardData.id}`);
    this.networkManager.sendUpdateCardState({
      cardId: card.cardData.id,
      updates: { isFaceDown: !card.cardData.isFaceDown },
    });
  }

  public handlePointerUp(
    pointer: Phaser.Input.Pointer,
    card: CardUI,
    onTouchDoubleTap?: (pointer: Phaser.Input.Pointer, card: CardUI) => void,
  ) {
    // Ignore tap/click if pointer moved significantly (Drag & Drop gesture) or card is being dragged
    if (
      pointer.getDistance() > INTERACTION_CONFIG.TAP_MOVE_THRESHOLD_PX ||
      card.isBeingDragged
    ) {
      return;
    }

    // While peeking at the board through a hidden modal, allow zoom inspection only
    if (isBoardPeekActive()) {
      if (pointer.leftButtonReleased() || pointer.wasTouch) {
        if (this.currentHoveredCard === card) {
          this.clearHover();
        } else {
          this.handleHoverIn(card);
        }
      }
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
      const isTouch = Boolean(pointer.wasTouch || ViewportManager.isTouchPrimary());

      // Mobile: If it was a long press, don't treat it as a tap
      if (isTouch && pointer.getDuration() > INTERACTION_CONFIG.LONG_PRESS_MS) {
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

      const now = Date.now();
      const isDoubleActivation =
        this.lastClickedCardId === card.cardData.id &&
        now - this.lastClickTime < INTERACTION_CONFIG.DOUBLE_CLICK_MS;

      // Mobile: Single Tap selects/activates card; Double Tap opens radial menu
      if (isTouch) {
        if (isDoubleActivation) {
          this.lastClickedCardId = null;
          this.lastClickTime = 0;
          onTouchDoubleTap?.(pointer, card);
          return;
        }
        this.lastClickedCardId = card.cardData.id;
        this.lastClickTime = now;
        this.scene.events.emit("cardClicked", card);
        return;
      }

      // Desktop Double Click Detection (All interactable cards including Hand)
      if (isDoubleActivation) {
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
      zone === ZONES.SET_ASIDE ||
      zone === ZONES.LAND_OF_BONDAGE ||
      zone === ZONES.HAND ||
      zone === ZONES.BATTLEFIELD
    );
  }

  private isCardHoverBlocked(card: CardUI): boolean {
    return Boolean(
      (!isBoardPeekActive() && PreviewManager.isModalDialogActive(this.scene)) ||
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

    if (!isTouch && !card.isCurrentlyFaceDown()) {
      const id = (card.cardData as any)?.templateId || card.cardData?.ImageFile || card.cardData?.Name;
      const repoCard = id ? CardRepository.get(id) : undefined;
      const statuses = getActiveCardStatusLabels(card.cardData, repoCard);
      if (statuses.length > 0) {
        const canvasRect = this.scene.game.canvas?.getBoundingClientRect?.();
        if (canvasRect) {
          const mat = card.getWorldTransformMatrix();
          const sx = canvasRect.width / (this.scene.scale.width || 1);
          const sy = canvasRect.height / (this.scene.scale.height || 1);
          const halfH = (card.height * card.scaleY) / 2;
          TooltipManager.show(
            canvasRect.left + mat.tx * sx,
            canvasRect.top + (mat.ty - halfH) * sy,
            UI_STRINGS.CARD_STATUS.HOVER_PREFIX(statuses),
            "top",
            card.height * card.scaleY * sy,
          );
        }
      }
    }

    const isMyHandCard =
      card.currentZone === ZONES.HAND &&
      card.cardData.controllerId === this.room.sessionId;

    if (isMyHandCard) {
      this.animationManager.playHandHoverAnimation(card);
      this.scene.game.events.emit("playSound", "CARD_HOVER");
    } else if (
      [
        ZONES.TERRITORY,
        ZONES.ARTIFACT,
        ZONES.SET_ASIDE,
        ZONES.LAND_OF_BONDAGE,
        ZONES.BATTLEFIELD,
      ].includes(card.currentZone)
    ) {
      this.scene.game.events.emit("playSound", "CARD_HOVER_FIELD");
      this.animationManager.playTerritoryHoverAnimation(card);
    }
    card.startGlow();
    if (card.cardData?.isProtected && !card.isCurrentlyFaceDown()) {
      card.playProtectedShimmer();
    }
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

    if (!card.isBeingDragged && this.activeMenuCard !== card) card.stopGlow();

    if (this.currentHoveredCard === card) {
      this.currentHoveredCard = null;
      this.previewManager.hide(card);
      TooltipManager.hide();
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

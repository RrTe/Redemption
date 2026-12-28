import Phaser from "phaser";
import { type TypedRoom } from "../gameUI.js";
import { RadialMenu } from "../components/RadialMenu.js";
import { type ElementManager } from "../managers/ElementManager.js";
import type { ActionIconConfig } from "../types/types.js";
import { CardUI } from "../CardUI.js";
import { PileUI } from "../PileUI.js";
import { StackedPileUI } from "../StackedPileUI.js";
import { ZONES, type Zone } from "../../../../shared/zones.js";
import { log } from "../../utils/logger.js";
import { DragDropHandler } from "./DragDropHandler.js";
import { type CardInteractionHandler } from "./CardInteractionHandler.js";
import { type PileInteractionHandler } from "./PileInteractionHandler.js";
import { type TokenManager } from "../managers/TokenManager.js";
import { ViewportManager } from "../managers/ViewportManager.js";
import { isBoardPeekActive } from "../overlays/ModalBoardPeekHelper.js";
import { INTERACTION_CONFIG } from "../config/visualConfig.js";

/**
 * Manages click, double-click, hover, and menu interactions.
 */
export class InteractionHandler {
  private scene: Phaser.Scene;
  private room: TypedRoom;
  private cardInteractionHandler: CardInteractionHandler;
  private pileInteractionHandler: PileInteractionHandler;
  private dragDropHandler: DragDropHandler;
  private elementManager: ElementManager;
  private tokenManager: TokenManager;

  private activeMenu: RadialMenu | null = null;
  private menuOpenedThisPointerDown: boolean = false;
  private menuClosedThisPointerDown: boolean = false;
  private longPressTriggered: boolean = false;
  private longPressTimer: Phaser.Time.TimerEvent | null = null;
  private boardLongPressTimer: Phaser.Time.TimerEvent | null = null;

  constructor(
    scene: Phaser.Scene,
    room: TypedRoom,
    cardInteractionHandler: CardInteractionHandler,
    pileInteractionHandler: PileInteractionHandler,
    dragDropHandler: DragDropHandler,
    elementManager: ElementManager,
    tokenManager: TokenManager,
  ) {
    this.scene = scene;
    this.room = room;
    this.cardInteractionHandler = cardInteractionHandler;
    this.pileInteractionHandler = pileInteractionHandler;
    this.dragDropHandler = dragDropHandler;
    this.elementManager = elementManager;
    this.tokenManager = tokenManager;
  }

  public registerHandlers() {
    this.scene.input.on("gameobjectover", this.onPointerOver, this);
    this.scene.input.on("gameobjectout", this.onPointerOut, this);
    this.scene.input.on("gameobjectdown", this.onGameObjectDown, this);
    this.scene.input.on("gameobjectup", this.onGameObjectUp, this);
    // ✨ Mobile & Global: Tap detection to clear hovers and empty board interactions
    this.scene.input.on("pointerdown", this.onGlobalPointerDown, this);
    this.scene.input.on("pointerup", this.onGlobalPointerUp, this);
    this.scene.events.on("ui:clear-hover", this.onClearHover, this);
  }

  public destroy() {
    this.scene.input.off("gameobjectover", this.onPointerOver, this);
    this.scene.input.off("gameobjectout", this.onPointerOut, this);
    this.scene.input.off("gameobjectdown", this.onGameObjectDown, this);
    this.scene.input.off("gameobjectup", this.onGameObjectUp, this);
    this.scene.input.off("pointerdown", this.onGlobalPointerDown, this);
    this.scene.input.off("pointerup", this.onGlobalPointerUp, this);
    this.scene.events.off("ui:clear-hover", this.onClearHover, this);
    if (this.longPressTimer) this.longPressTimer.remove();
    if (this.boardLongPressTimer) this.boardLongPressTimer.remove();
    if (this.activeMenu) this.activeMenu.close();
    this.longPressTimer = null;
    this.boardLongPressTimer = null;
    this.longPressTriggered = false;
    this.activeMenu = null;
  }

  private onClearHover() {
    if (this.longPressTimer) {
      this.longPressTimer.remove();
      this.longPressTimer = null;
    }
    this.cardInteractionHandler.clearHover();
  }

  private onGlobalPointerDown(
    pointer: Phaser.Input.Pointer,
    gameObjects: Phaser.GameObjects.GameObject[],
  ) {
    if (this.boardLongPressTimer) {
      this.boardLongPressTimer.remove();
      this.boardLongPressTimer = null;
    }

    if (this.menuOpenedThisPointerDown) {
      this.menuOpenedThisPointerDown = false;
      return;
    }

    if (this.activeMenu) {
      this.menuClosedThisPointerDown = true;
      this.activeMenu.close();
      this.activeMenu = null;
      return;
    }

    if (this.menuClosedThisPointerDown) {
      return;
    }

    const hasCardOrPile = gameObjects.some(
      (go) => go instanceof CardUI || go instanceof PileUI || go instanceof StackedPileUI,
    );

    if (ViewportManager.isTouchPrimary() || pointer.wasTouch) {
      if (!hasCardOrPile) this.cardInteractionHandler.clearHover();
    }

    // Block gameplay right-click / token creation while peeking at the board through a modal
    if (isBoardPeekActive()) return;

    // ✨ Empty board interaction (Tokens)
    if (!hasCardOrPile && !this.dragDropHandler.isDragging) {
      const isTargetZone = (go: any) =>
        go instanceof Phaser.GameObjects.Zone &&
        (go.name === ZONES.TERRITORY || go.name === ZONES.LAND_OF_BONDAGE);

      const targetZoneObj = (gameObjects.find(isTargetZone) ||
        this.scene.input.hitTestPointer(pointer).find(isTargetZone)) as Phaser.GameObjects.Zone | undefined;

      let tokenContext: { zone: Zone; target: "me" | "opponent" } | undefined = undefined;
      if (targetZoneObj) {
        const ownerId = targetZoneObj.getData("ownerId");
        tokenContext = {
          zone: targetZoneObj.name as Zone,
          target: ownerId && ownerId !== this.room.sessionId ? "opponent" : "me",
        };
      }

      if (pointer.rightButtonDown()) {
        this.tokenManager.startTokenCreationProcess(tokenContext);
      } else if (pointer.wasTouch || ViewportManager.isTouchPrimary()) {
        const startPos = pointer.position.clone();
        this.boardLongPressTimer = this.scene.time.delayedCall(INTERACTION_CONFIG.LONG_PRESS_MS, () => {
          if (pointer.isDown && pointer.position.distance(startPos) < INTERACTION_CONFIG.TAP_MOVE_THRESHOLD_PX && !this.dragDropHandler.isDragging) {
            this.tokenManager.startTokenCreationProcess(tokenContext);
          }
        });
      }
    }
  }

  private onGlobalPointerUp() {
    this.menuOpenedThisPointerDown = false;
    this.menuClosedThisPointerDown = false;
    this.longPressTriggered = false;
    if (this.boardLongPressTimer) {
      this.boardLongPressTimer.remove();
      this.boardLongPressTimer = null;
    }
  }

  private onPointerOver(
    pointer: Phaser.Input.Pointer,
    gameObject: Phaser.GameObjects.GameObject,
  ) {
    if (this.activeMenu || this.dragDropHandler.isDragging) return;
    if (!(gameObject instanceof CardUI)) return;
    if (ViewportManager.isTouchPrimary() || pointer.wasTouch) return; // ✨ Mobile: Disable hover, use Single Tap instead
    this.cardInteractionHandler.handleHoverIn(gameObject);
  }

  private onPointerOut(
    pointer: Phaser.Input.Pointer,
    gameObject: Phaser.GameObjects.GameObject,
  ) {
    // Prevent drag inertia from triggering hover-out return tweens while the card lags behind the cursor.
    if (this.dragDropHandler.isDragging) return;
    if (!(gameObject instanceof CardUI)) return;
    if (ViewportManager.isTouchPrimary() || pointer.wasTouch) return; // ✨ Mobile: Ignore hover out
    this.cardInteractionHandler.handleHoverOut(gameObject);
  }

  private onGameObjectDown(
    pointer: Phaser.Input.Pointer,
    gameObject: Phaser.GameObjects.GameObject,
  ) {
    if (this.activeMenu || this.menuClosedThisPointerDown || isBoardPeekActive()) return;

    if (this.longPressTimer) {
      this.longPressTimer.remove();
      this.longPressTimer = null;
    }
    this.longPressTriggered = false;

    if (pointer.rightButtonDown()) {
      this.openContextMenu(pointer, gameObject);
    } else if (pointer.wasTouch || ViewportManager.isTouchPrimary()) {
      // Mobile: Long press on cards opens enlarged preview; on piles opens context menu
      const startPos = pointer.position.clone();
      this.longPressTimer = this.scene.time.delayedCall(INTERACTION_CONFIG.LONG_PRESS_MS, () => {
        if (
          pointer.isDown &&
          pointer.position.distance(startPos) < INTERACTION_CONFIG.TAP_MOVE_THRESHOLD_PX &&
          !this.dragDropHandler.isDragging
        ) {
          this.longPressTriggered = true;
          if (gameObject instanceof CardUI) {
            if (!gameObject.isBeingDragged) {
              this.cardInteractionHandler.handleHoverIn(gameObject);
            }
          } else {
            this.openContextMenu(pointer, gameObject);
          }
        }
      });
    }
  }

  private openContextMenu(
    pointer: Phaser.Input.Pointer,
    gameObject: Phaser.GameObjects.GameObject,
  ) {
    this.cardInteractionHandler.clearHover();
    // ✨ Delegation an PileInteractionHandler
    const pileData = this.pileInteractionHandler.getPileDetails(gameObject);
    if (pileData) {
      this.activeMenu = this.pileInteractionHandler.openPileMenu(
        pointer,
        pileData.zone,
        pileData.targetId,
        () => {
          this.menuClosedThisPointerDown = true;
          this.activeMenu = null;
        },
      );
      if (this.activeMenu) this.menuOpenedThisPointerDown = true;
    }
    // ✨ Delegation an CardInteractionHandler
    else if (
      gameObject instanceof CardUI &&
      this.cardInteractionHandler.isInteractable(gameObject)
    ) {
      this.activeMenu = this.cardInteractionHandler.openCardMenu(
        pointer,
        gameObject,
        () => {
          this.menuClosedThisPointerDown = true;
          this.activeMenu = null;
        },
      );
      if (this.activeMenu) this.menuOpenedThisPointerDown = true;
    }
  }

  private onGameObjectUp(
    pointer: Phaser.Input.Pointer,
    gameObject: Phaser.GameObjects.GameObject,
  ) {
    if (this.longPressTimer) {
      this.longPressTimer.remove();
      this.longPressTimer = null;
    }
    if (this.longPressTriggered) {
      this.longPressTriggered = false;
      return;
    }
    if (
      this.menuClosedThisPointerDown ||
      this.dragDropHandler.isDragging ||
      !(gameObject instanceof CardUI)
    ) {
      return;
    }
    this.cardInteractionHandler.handlePointerUp(pointer, gameObject, (p, card) => {
      this.openContextMenu(p, card);
    });
  }
}

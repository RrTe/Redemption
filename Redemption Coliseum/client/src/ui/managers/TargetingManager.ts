// client/src/ui/managers/TargetingManager.ts
import Phaser from "phaser";
import { GameEvents } from "../../constants/EventNames";
import { ZONES } from "../../../../shared/zones";
import type { RequestTargetSelectionMessage } from "../../../../shared/messages";
import type { GameNetworkManager } from "../../network/GameNetworkManager";
import { TargetingHUD } from "./TargetingHUD";
import { TargetingFocusManager } from "./TargetingFocusManager";
import {
  collectPileCardsForRequest,
  collectCardsForSpecificPile,
  formatPileDisplayName,
  launchPileSelectionDialog,
} from "./TargetingPileDialogHelper";
import type { StackedPileUI } from "../StackedPileUI";
import type { PileUI } from "../PileUI";
import type { CardUI } from "../CardUI";
import type { CardRenderer } from "../renderers/CardRenderer";
import type { ElementManager } from "./ElementManager";
import type { TypedRoom } from "../gameUI";
import { TargetingArrowEffect } from "../effects/TargetingArrowEffect";
import {
  TARGETING_ARROW_CONFIG,
  resolveSemanticArrowAlignment,
} from "../config/targetingConfig";
import {
  createLiveArrowSource,
  findStateCardById,
  resolvePositionedSourceCard,
} from "./TargetingArrowHelper";
import { UI_STRINGS } from "../../constants/uiStrings";
import { log } from "../../utils/logger";

const POINTER_TARGET_ID = "__active_pointer_branch__";

/**
 * High-level orchestrator managing interactive targeting state, in-world highlights,
 * dynamic Bezier targeting arrows, and network communication.
 */
export class TargetingManager {
  private scene: Phaser.Scene;
  private room: TypedRoom;
  private networkManager: GameNetworkManager;
  private cardRenderer: CardRenderer;
  private elementManager: ElementManager;
  private hud: TargetingHUD;
  private focusManager: TargetingFocusManager;

  private activeRequest: RequestTargetSelectionMessage | null = null;
  private selectedCardIds: Set<string> = new Set();
  private selectedPileId: string | null = null;
  private activePiles: Array<StackedPileUI | PileUI> = [];

  // Visual Targeting Arrow Effect
  private arrowEffect: TargetingArrowEffect | null = null;
  private elevatedSourceCard: CardUI | null = null;
  private originalSourceDepth: number = 0;
  private pendingElevateCardId: string | null = null;
  private isPileSelectionOpen = false;
  private onCancelInteraction = (): void => this.cancelFromServer();
  private onCardsRenderedElevate = (): void => {
    if (!this.pendingElevateCardId || this.elevatedSourceCard || !this.activeRequest) return;
    const card = this.cardRenderer.getCardUI(this.pendingElevateCardId);
    if (card) {
      this.pendingElevateCardId = null;
      this.elevateSourceCard(card);
    }
  };

  constructor(
    scene: Phaser.Scene,
    room: TypedRoom,
    networkManager: GameNetworkManager,
    cardRenderer: CardRenderer,
    elementManager: ElementManager,
  ) {
    this.scene = scene;
    this.room = room;
    this.networkManager = networkManager;
    this.cardRenderer = cardRenderer;
    this.elementManager = elementManager;
    this.hud = new TargetingHUD(scene);
    this.focusManager = new TargetingFocusManager(
      scene,
      room,
      cardRenderer,
      elementManager,
    );
    this.focusManager.onOverlayClick = () => {
      if (this.activeRequest?.canCancel) {
        this.cancelTargeting();
      }
    };

    this.registerEventListeners();
  }

  public registerEventListeners(): void {
    this.scene.events.on(
      GameEvents.NET_TARGET_SELECTION_REQUESTED,
      (msg: RequestTargetSelectionMessage) => this.startTargeting(msg),
    );

    this.scene.events.on(
      "ui:pileTargetClicked",
      (data: { pileId: string }) => this.handlePileClicked(data.pileId),
    );

    this.scene.events.on(
      "ui:cardTargetClicked",
      (card: CardUI) => this.handleCardClicked(card),
    );

    this.scene.events.on(
      GameEvents.NET_OPTIONAL_ABILITY_REQUESTED,
      this.onCancelInteraction,
    );

    this.scene.events.on(
      GameEvents.NET_CANCEL_INTERACTION,
      this.onCancelInteraction,
    );
  }

  private cancelFromServer(): void {
    if (this.isPileSelectionOpen) {
      this.isPileSelectionOpen = false;
      this.scene.scene.stop("SelectionDialogScene");
      this.scene.scene.resume("CardGame");
    }
    this.stopTargeting(false);
  }

  public startTargeting(request: RequestTargetSelectionMessage): void {
    log("TargetingManager", "Starting interactive targeting:", request);
    this.stopTargeting(false);

    this.activeRequest = request;
    this.selectedCardIds.clear();
    this.selectedPileId = null;
    this.scene.events.emit(GameEvents.UI_TARGETING_STATE_CHANGED);

    // Intercept pile zone targeting: cards in Deck, Reserve, Discard, Banish, or Artifact pile
    // open the interactive SelectionDialogScene instead of world-space Bézier board arrows.
    const isPileTarget = Boolean(
      request.isPileTarget ||
      (request.targetZone && [ZONES.RESERVE, ZONES.DECK, ZONES.DISCARD, ZONES.BANISH, ZONES.ARTIFACT].includes(request.targetZone as any))
    );

    if (isPileTarget && request.targetType !== "pile") {
      const primaryZone = (request.targetZone as any) || ZONES.RESERVE;
      const cardsToPresent = collectPileCardsForRequest(this.room, request, primaryZone);
      const isReadOnlyInspection =
        (request.eligibleCardIds || []).length === 0 && (request.maxTargets ?? 1) === 0;
      const maxSelectionTargets = request.maxTargets ?? 1;
      let pileSourceCardId = request.sourceCardId;
      if (!pileSourceCardId && request.itemId && this.room.state?.effectChronicle?.items) {
        const chronItem = this.room.state.effectChronicle.items.find((i) => i.id === request.itemId);
        if (chronItem) pileSourceCardId = chronItem.cardId;
      }
      const pileSourceCard = pileSourceCardId ? findStateCardById(this.room, pileSourceCardId) : undefined;

      launchPileSelectionDialog(this.scene, this.room, {
        title: request.promptText || `Select card from ${primaryZone}`,
        cardsToPresent,
        eligibleCardIds: request.eligibleCardIds || [],
        primaryZone,
        showCloseButton: Boolean(request.canCancel || isReadOnlyInspection),
        isReadOnly: isReadOnlyInspection,
        minTargets: request.minTargets ?? 1,
        maxTargets: maxSelectionTargets,
        sourceCard: pileSourceCard,
        onOpen: () => {
          this.isPileSelectionOpen = true;
        },
        onComplete: (selectedIds) => {
          this.isPileSelectionOpen = false;
          this.networkManager.sendSelectTarget({
            abilityId: request.abilityId,
            itemId: request.itemId,
            selectedCardIds: selectedIds,
          });
          this.stopTargeting(true);
        },
        onCancel: () => {
          this.isPileSelectionOpen = false;
          this.networkManager.sendSelectTarget({
            abilityId: request.abilityId,
            itemId: request.itemId,
            cancelled: true,
          });
          this.stopTargeting(true);
        },
      });
      return;
    }

    const maxTargets = request.maxTargets ?? 1;
    const isMultiTarget = maxTargets > 1;
    const isOptionalUpTo = request.minTargets === 0;
    const hasEligibleHandCard = (request.eligibleCardIds || []).some(
      (id) => this.cardRenderer.getCardUI(id)?.currentZone === ZONES.HAND,
    );
    const shouldShowHUD =
      isMultiTarget ||
      isOptionalUpTo ||
      Boolean(request.canCancel) ||
      Boolean(request.promptText) ||
      request.targetZone === ZONES.HAND ||
      hasEligibleHandCard ||
      request.targetType === "pile";

    this.scene.input.keyboard?.on("keydown-ESC", this.handleEscKey, this);
    if (shouldShowHUD) {
      const resolvedMin = request.minTargets ?? (isOptionalUpTo ? 0 : 1);
      const subText = isMultiTarget
        ? UI_STRINGS.TARGETING.SUB_HINT_MULTI(resolvedMin, maxTargets)
        : UI_STRINGS.TARGETING.SUB_HINT_SINGLE;
      this.scene.input.keyboard?.on("keydown-ENTER", this.handleEnterKey, this);
      this.hud.show({
        promptText: request.promptText || "Select target(s)",
        subText,
        minTargets: resolvedMin,
        maxTargets,
        canCancel: Boolean(request.canCancel || isOptionalUpTo),
        onConfirm: () => this.confirmSelection(),
        onCancel: () => this.cancelTargeting(),
      });
    }

    // 1. Resolve source card, ensure synchronous layout if freshly spawned, and elevate depth
    let sourceCardId = request.sourceCardId;
    if (!sourceCardId && request.itemId && this.room.state?.effectChronicle?.items) {
      const item = this.room.state.effectChronicle.items.find((i) => i.id === request.itemId);
      if (item) sourceCardId = item.cardId;
    }

    const sourceCard = resolvePositionedSourceCard(sourceCardId, this.room, this.cardRenderer);
    const stateCard = sourceCardId ? findStateCardById(this.room, sourceCardId) : undefined;
    if (sourceCard) {
      this.elevateSourceCard(sourceCard);
    } else if (sourceCardId) {
      this.pendingElevateCardId = sourceCardId;
      this.scene.events.on("cardsRendered", this.onCardsRenderedElevate);
    }

    if (sourceCard || sourceCardId) {
      const alignment = resolveSemanticArrowAlignment(
        request.action || request.abilityId,
        sourceCard || stateCard,
      );
      const arrowSource = sourceCard
        || createLiveArrowSource(sourceCardId, this.room, this.scene, this.cardRenderer);
      this.arrowEffect = new TargetingArrowEffect(this.scene, arrowSource, alignment);
    }

    // 2. Activate focus spotlight (live pointer arrow follows pointer & snaps to cards across all target modes)
    this.scene.input.on("pointermove", this.handlePointerMove, this);
    const activePointer = this.scene.input.activePointer;
    if (activePointer && this.arrowEffect) {
      this.handlePointerMove(activePointer);
    }

    if (request.targetType === "pile") {
      const allowedIds = new Set((request.eligiblePiles || []).map((p) => p.id));
      this.focusManager.activate("pile", undefined, allowedIds, sourceCardId);
      this.activePiles = this.focusManager
        .getPileEntries()
        .filter(({ id }) => allowedIds.has(id))
        .map(({ pile }) => pile);
    } else {
      const searchablePileIds = new Set(request.searchedPiles || []);
      this.focusManager.activate(
        "card",
        request.eligibleCardIds || [],
        searchablePileIds.size > 0 ? searchablePileIds : undefined,
        sourceCardId,
      );
      this.activePiles = searchablePileIds.size > 0
        ? this.focusManager
            .getPileEntries()
            .filter(({ id }) => searchablePileIds.has(id))
            .map(({ pile }) => pile)
        : [];
    }
  }

  private handlePointerMove(pointer: Phaser.Input.Pointer): void {
    if (!this.arrowEffect || !this.activeRequest) return;

    if (this.selectedCardIds.size >= this.activeRequest.maxTargets) {
      this.arrowEffect.removeTarget(POINTER_TARGET_ID);
      return;
    }

    // Snap to hovered eligible card or eligible pile, otherwise follow cursor
    const hoveredCard = this.findHoveredEligibleCard(pointer.worldX, pointer.worldY);
    if (hoveredCard) {
      this.arrowEffect.setTarget(POINTER_TARGET_ID, hoveredCard, false);
      return;
    }

    const hoveredPile = this.findHoveredEligiblePile(pointer.worldX, pointer.worldY);
    if (hoveredPile) {
      this.arrowEffect.setTarget(POINTER_TARGET_ID, hoveredPile, false);
    } else {
      this.arrowEffect.setTarget(
        POINTER_TARGET_ID,
        { x: pointer.worldX, y: pointer.worldY },
        false
      );
    }
  }

  private findHoveredEligiblePile(worldX: number, worldY: number): StackedPileUI | PileUI | undefined {
    for (const pile of this.activePiles) {
      if (!pile || !pile.active) continue;
      const mat = pile.getWorldTransformMatrix();
      const halfW = ((pile.displayWidth || pile.width) * (pile.scaleX || 1)) / 2;
      const halfH = ((pile.displayHeight || pile.height) * (pile.scaleY || 1)) / 2;
      if (Math.abs(worldX - mat.tx) <= halfW && Math.abs(worldY - mat.ty) <= halfH) {
        return pile;
      }
    }
    return undefined;
  }

  private findHoveredEligibleCard(worldX: number, worldY: number): CardUI | undefined {
    for (const cardUI of this.cardRenderer.getAllCardUIs().values()) {
      const cId = cardUI.cardData?.id;
      if (!cId || !this.isCardEligible(cId) || this.selectedCardIds.has(cId)) continue;

      const mat = cardUI.getWorldTransformMatrix();
      const halfW = ((cardUI.displayWidth || cardUI.width) * (cardUI.scaleX || 1)) / 2;
      const halfH = ((cardUI.displayHeight || cardUI.height) * (cardUI.scaleY || 1)) / 2;

      if (Math.abs(worldX - mat.tx) <= halfW && Math.abs(worldY - mat.ty) <= halfH) {
        return cardUI;
      }
    }
    return undefined;
  }

  private handleEscKey(): void {
    if (this.activeRequest?.canCancel) {
      this.cancelTargeting();
    }
  }

  private handleEnterKey(): void {
    if (this.activeRequest && this.selectedCardIds.size >= (this.activeRequest.minTargets ?? 1)) {
      this.confirmSelection();
    }
  }

  public handlePileClicked(pileId: string): void {
    if (!this.activeRequest) return;

    if (this.activeRequest.targetType === "pile") {
      const allowed = (this.activeRequest.eligiblePiles || []).some((p) => p.id === pileId);
      if (!allowed) return;

      this.selectedPileId = pileId;
      const pileEntry = this.focusManager.getPileEntries().find((e) => e.id === pileId);
      if (pileEntry && this.arrowEffect) {
        this.arrowEffect.setTarget(pileId, pileEntry.pile, true);
      }

      this.confirmSelection();
      return;
    }

    if (
      this.activeRequest.targetType === "card" &&
      (this.activeRequest.searchedPiles || []).includes(pileId)
    ) {
      this.openHybridPileDialog(pileId);
    }
  }

  private openHybridPileDialog(pileId: string): void {
    const request = this.activeRequest;
    if (!request) return;

    const [ownerId, zoneName] = pileId.split(":");
    const cardsInPile = collectCardsForSpecificPile(this.room, request, pileId);
    const pileCardIdSet = new Set(cardsInPile.map((c) => c.id));
    const pileEligibleIds = (request.eligibleCardIds || []).filter((id) => pileCardIdSet.has(id));

    const maxTargets = request.maxTargets ?? 1;
    const preSelectedInPile = Array.from(this.selectedCardIds).filter((id) => pileCardIdSet.has(id));
    const selectedOutsidePileCount = this.selectedCardIds.size - preSelectedInPile.length;
    const maxSelectableFromPile = Math.max(0, maxTargets - selectedOutsidePileCount);

    const isReadOnly =
      pileEligibleIds.length === 0 ||
      (maxTargets > 1 && maxSelectableFromPile === 0 && preSelectedInPile.length === 0);
    const pileLabel = formatPileDisplayName(this.room, ownerId, zoneName);
    const title = pileEligibleIds.length === 0
      ? `No matching cards in ${pileLabel} (View Only)`
      : (request.promptText || `Select card from ${pileLabel}`);

    const minForDialog = isReadOnly
      ? 0
      : (maxTargets === 1 ? Math.max(1, request.minTargets ?? 1) : 0);
    const maxForDialog = isReadOnly
      ? 0
      : (maxTargets === 1 ? 1 : maxSelectableFromPile);

    let hybridSourceCardId = request.sourceCardId;
    if (!hybridSourceCardId && request.itemId && this.room.state?.effectChronicle?.items) {
      const chronItem = this.room.state.effectChronicle.items.find((i) => i.id === request.itemId);
      if (chronItem) hybridSourceCardId = chronItem.cardId;
    }
    const hybridSourceCard = hybridSourceCardId ? findStateCardById(this.room, hybridSourceCardId) : undefined;

    launchPileSelectionDialog(this.scene, this.room, {
      title,
      cardsToPresent: cardsInPile,
      eligibleCardIds: pileEligibleIds,
      primaryZone: zoneName,
      showCloseButton: true,
      isReadOnly,
      minTargets: minForDialog,
      maxTargets: maxForDialog,
      preSelectedCardIds: preSelectedInPile.length > 0 ? preSelectedInPile : undefined,
      sourceCard: hybridSourceCard,
      onOpen: () => {
        this.isPileSelectionOpen = true;
      },
      onComplete: (chosenFromPile) => {
        this.isPileSelectionOpen = false;
        if (!this.activeRequest) return;
        if (maxTargets === 1) {
          if (chosenFromPile.length > 0) {
            this.networkManager.sendSelectTarget({
              abilityId: request.abilityId,
              itemId: request.itemId,
              selectedCardIds: chosenFromPile,
            });
            this.stopTargeting(true);
          }
          return;
        }

        for (const prevId of preSelectedInPile) {
          this.selectedCardIds.delete(prevId);
        }
        for (const chosenId of chosenFromPile) {
          if (this.selectedCardIds.size < maxTargets) {
            this.selectedCardIds.add(chosenId);
          }
        }
        this.refreshSelectionBadges();
        this.hud.updateSelectedCount(this.selectedCardIds.size);
      },
      onCancel: () => {
        this.isPileSelectionOpen = false;
        // Return to active board/hand targeting without cancelling the server request
      },
    });
  }

  public isTargetingActive(): boolean {
    return this.activeRequest !== null;
  }

  public isCardEligible(cardId?: string): boolean {
    if (!cardId || !this.activeRequest || this.activeRequest.targetType !== "card") {
      return false;
    }
    return (this.activeRequest.eligibleCardIds || []).includes(cardId);
  }

  public handleCardClicked(card: CardUI): void {
    if (!this.activeRequest || this.activeRequest.targetType !== "card" || !card) return;

    const cardId = card.cardData?.id;
    if (!cardId || !(this.activeRequest.eligibleCardIds || []).includes(cardId)) return;

    const maxTargets = this.activeRequest.maxTargets ?? 1;
    if (maxTargets === 1) {
      this.selectedCardIds.add(cardId);
      this.arrowEffect?.removeTarget(POINTER_TARGET_ID);
      this.arrowEffect?.setTarget(cardId, card, true);
      this.confirmSelection();
      return;
    }

    if (this.selectedCardIds.has(cardId)) {
      this.selectedCardIds.delete(cardId);
      card.badge.hide();
      this.arrowEffect?.removeTarget(cardId);
      this.refreshSelectionBadges();
    } else {
      if (this.selectedCardIds.size < maxTargets) {
        this.selectedCardIds.add(cardId);
        this.refreshSelectionBadges();
        this.arrowEffect?.setTarget(cardId, card, true);
      }
    }

    this.hud.updateSelectedCount(this.selectedCardIds.size);
  }

  private refreshSelectionBadges(): void {
    let order = 1;
    for (const selectedId of this.selectedCardIds) {
      const selectedCard = this.cardRenderer.getCardUI(selectedId);
      if (selectedCard) {
        const isHand = selectedCard.currentZone === ZONES.HAND;
        selectedCard.badge.show(String(order), isHand ? "top-left" : "center");
      }
      order++;
    }
  }

  public confirmSelection(): void {
    if (!this.activeRequest) return;

    if (this.activeRequest.targetType === "pile" && this.selectedPileId) {
      this.networkManager.sendSelectTarget({
        abilityId: this.activeRequest.abilityId,
        itemId: this.activeRequest.itemId,
        selectedPileId: this.selectedPileId,
      });
      this.stopTargeting(true);
    } else if (this.activeRequest.targetType === "card") {
      if (this.selectedCardIds.size >= this.activeRequest.minTargets) {
        this.networkManager.sendSelectTarget({
          abilityId: this.activeRequest.abilityId,
          itemId: this.activeRequest.itemId,
          selectedCardIds: Array.from(this.selectedCardIds),
        });
        this.stopTargeting(true);
      }
    }
  }

  public cancelTargeting(): void {
    if (!this.activeRequest) return;

    this.networkManager.sendSelectTarget({
      abilityId: this.activeRequest.abilityId,
      itemId: this.activeRequest.itemId,
      cancelled: true,
    });
    this.stopTargeting(true);
  }

  public stopTargeting(animate: boolean = true): void {
    if (animate) this.hud.hide();
    this.scene.input.keyboard?.off("keydown-ESC", this.handleEscKey, this);
    this.scene.input.keyboard?.off("keydown-ENTER", this.handleEnterKey, this);
    this.scene.input.off("pointermove", this.handlePointerMove, this);

    for (const selectedId of this.selectedCardIds) {
      const selectedCard = this.cardRenderer.getCardUI(selectedId);
      if (selectedCard) {
        selectedCard.badge.hide();
      }
    }

    this.scene.events.off("cardsRendered", this.onCardsRenderedElevate);
    this.pendingElevateCardId = null;

    if (this.elevatedSourceCard) {
      this.elevatedSourceCard.setDepth(this.originalSourceDepth);
      this.elevatedSourceCard = null;
    }

    if (this.arrowEffect) {
      this.arrowEffect.fadeAndDestroy();
      this.arrowEffect = null;
    }

    this.focusManager.deactivate();
    const wasActive = this.activeRequest !== null;
    this.activePiles = [];
    this.activeRequest = null;
    this.selectedCardIds.clear();
    this.selectedPileId = null;
    this.isPileSelectionOpen = false;
    if (wasActive) {
      this.scene.events.emit(GameEvents.UI_TARGETING_STATE_CHANGED);
    }
  }

  private elevateSourceCard(sourceCard: CardUI): void {
    this.elevatedSourceCard = sourceCard;
    this.originalSourceDepth = sourceCard.depth;
    sourceCard.setDepth(
      this.originalSourceDepth + TARGETING_ARROW_CONFIG.DEPTHS.SOURCE_ELEVATION_DELTA,
    );
  }

  public destroy(): void {
    this.stopTargeting(false);
    this.hud.destroy();
    this.focusManager.destroy();
    this.scene.events.off(GameEvents.NET_TARGET_SELECTION_REQUESTED);
    this.scene.events.off("ui:pileTargetClicked");
    this.scene.events.off("ui:cardTargetClicked");
    this.scene.events.off(GameEvents.NET_OPTIONAL_ABILITY_REQUESTED, this.onCancelInteraction);
    this.scene.events.off(GameEvents.NET_CANCEL_INTERACTION, this.onCancelInteraction);
  }
}

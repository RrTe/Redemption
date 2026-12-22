// client/src/ui/overlays/ModalBoardPeekHelper.ts
import type Phaser from "phaser";
import { CardDetailOverlay } from "./CardDetailOverlay";
import { TooltipManager } from "../managers/TooltipManager";
import { CardRepository } from "../../../../shared/CardRepository.js";
import { UI_STRINGS } from "../../constants/uiStrings";

const activePeekIds = new Set<string>();

/**
 * Returns true while any modal overlay/scene is temporarily hidden in "View Board" peek mode.
 */
export function isBoardPeekActive(): boolean {
  return activePeekIds.size > 0;
}

/**
 * Immediately clears any active card zoom preview, hover glow, or tooltip
 * whenever a modal dialog/picker opens.
 */
export function resetZoomOverlays(scene?: Phaser.Scene): void {
  CardDetailOverlay.hide();
  TooltipManager.hide();
  scene?.game?.events?.emit("ui:modalDialogOpened");
}

export interface ViewBoardToggleHandle {
  isPeeking: () => boolean;
  setPeeking: (peek: boolean) => void;
  destroy: () => void;
}

export interface ViewBoardToggleOptions {
  /** Unique identifier for this modal instance. */
  id: string;
  /** Called whenever peek mode toggles between hidden (true) and visible (false). */
  onToggle: (peeking: boolean) => void;
  /** Optional Phaser scene reference to clear hover zoom cleanly on transition. */
  scene?: Phaser.Scene;
}

export interface SourceCardPreviewHandle {
  setVisible: (visible: boolean) => void;
  destroy: () => void;
}

/**
 * Mounts a persistent floating "View Board" eye button (top-left, dark Coliseum theme)
 * so it never covers the top-right close button, letting the player temporarily hide a
 * modal dialog to inspect the board and hand without losing selections or firing actions.
 */
export function attachViewBoardToggle(
  options: ViewBoardToggleOptions,
): ViewBoardToggleHandle {
  const { id, onToggle, scene } = options;
  const buttonId = `view-board-toggle-${id}`;
  const existing = document.getElementById(buttonId);
  if (existing) existing.remove();

  let peeking = false;

  const btn = document.createElement("button");
  btn.id = buttonId;
  btn.type = "button";
  Object.assign(btn.style, {
    position: "fixed",
    top: "14px",
    left: "16px",
    zIndex: "99996",
    display: "flex",
    alignItems: "center",
    gap: "6px",
    padding: "8px 14px",
    background: "linear-gradient(180deg, #1e293b 0%, #0f172a 100%)",
    border: "2px solid #d4af37",
    borderRadius: "8px",
    color: "#e9cd45",
    fontFamily: "'Inter', 'Segoe UI', Arial, sans-serif",
    fontSize: "13px",
    fontWeight: "bold",
    cursor: "pointer",
    boxShadow: "0 6px 18px rgba(0, 0, 0, 0.75)",
    transition: "background 0.15s ease, transform 0.12s ease, border-color 0.15s ease",
    userSelect: "none",
  });

  const syncVisuals = () => {
    btn.textContent = peeking
      ? UI_STRINGS.VIEW_BOARD.BTN_RETURN_DIALOG
      : UI_STRINGS.VIEW_BOARD.BTN_SHOW_BOARD;
    btn.title = peeking
      ? UI_STRINGS.VIEW_BOARD.TOOLTIP_RETURN_DIALOG
      : UI_STRINGS.VIEW_BOARD.TOOLTIP_SHOW_BOARD;
    btn.style.background = peeking
      ? "linear-gradient(180deg, #334155 0%, #1e293b 100%)"
      : "linear-gradient(180deg, #1e293b 0%, #0f172a 100%)";
    btn.style.borderColor = peeking ? "#facc15" : "#d4af37";
  };

  const applyPeek = (next: boolean) => {
    if (peeking === next) return;
    peeking = next;
    if (peeking) {
      activePeekIds.add(id);
    } else {
      activePeekIds.delete(id);
      resetZoomOverlays(scene);
    }
    syncVisuals();
    onToggle(peeking);
  };

  btn.addEventListener("mouseenter", () => {
    btn.style.transform = "translateY(-1px)";
    btn.style.borderColor = "#fde047";
    const rect = btn.getBoundingClientRect();
    TooltipManager.show(
      rect.left + rect.width / 2,
      rect.top,
      peeking
        ? UI_STRINGS.VIEW_BOARD.TOOLTIP_RETURN_DIALOG
        : UI_STRINGS.VIEW_BOARD.TOOLTIP_SHOW_BOARD,
      "bottom",
      rect.height,
    );
  });

  btn.addEventListener("mouseleave", () => {
    btn.style.transform = "translateY(0)";
    btn.style.borderColor = peeking ? "#facc15" : "#d4af37";
    TooltipManager.hide();
  });

  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    TooltipManager.hide();
    applyPeek(!peeking);
  });

  syncVisuals();
  document.body.appendChild(btn);

  return {
    isPeeking: () => peeking,
    setPeeking: (next: boolean) => applyPeek(next),
    destroy: () => {
      activePeekIds.delete(id);
      TooltipManager.hide();
      btn.remove();
    },
  };
}

/**
 * Mounts a compact bottom-left thumbnail of the triggering source card inside a modal dialog.
 * Supports hover (floating zoom) and click/tap (modal zoom) via CardDetailOverlay.
 */
export function attachSourceCardPreview(
  id: string,
  sourceCard: any,
): SourceCardPreviewHandle {
  const containerId = `source-card-preview-${id}`;
  const existing = document.getElementById(containerId);
  if (existing) existing.remove();

  if (!sourceCard) {
    return { setVisible: () => {}, destroy: () => {} };
  }

  const identifier =
    sourceCard.templateId || sourceCard.cardId || sourceCard.id || sourceCard.ImageFile || sourceCard.Name;
  const repoCard = identifier ? CardRepository.get(identifier) : undefined;
  const mergedCard = { ...sourceCard, ...(repoCard || {}) };
  const imageFile = mergedCard.ImageFile || sourceCard.ImageFile;
  const imagePath = imageFile ? `/assets/cards/${imageFile}.jpg` : "/assets/cards/cardback.jpg";
  const cardName = mergedCard.Name || sourceCard.Name || UI_STRINGS.SOURCE_CARD_PREVIEW.LABEL;

  const wrapper = document.createElement("div");
  wrapper.id = containerId;
  wrapper.title = `${cardName} — ${UI_STRINGS.SOURCE_CARD_PREVIEW.TOOLTIP}`;
  Object.assign(wrapper.style, {
    position: "fixed",
    bottom: "14px",
    left: "16px",
    zIndex: "99994",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: "4px",
    padding: "6px",
    background: "linear-gradient(180deg, #1e293b 0%, #0f172a 100%)",
    border: "2px solid #d4af37",
    borderRadius: "8px",
    boxShadow: "0 8px 22px rgba(0, 0, 0, 0.8)",
    cursor: "pointer",
    userSelect: "none",
    maxWidth: "106px",
  });

  const label = document.createElement("div");
  label.textContent = UI_STRINGS.SOURCE_CARD_PREVIEW.LABEL;
  Object.assign(label.style, {
    fontSize: "10px",
    fontWeight: "bold",
    color: "#e9cd45",
    letterSpacing: "0.3px",
    textTransform: "uppercase",
    textAlign: "center",
    lineHeight: "1.1",
  });

  const img = document.createElement("img");
  img.src = imagePath;
  img.alt = cardName;
  Object.assign(img.style, {
    width: "78px",
    height: "109px",
    objectFit: "cover",
    borderRadius: "4px",
    border: "1px solid #475569",
    display: "block",
  });

  const nameCaption = document.createElement("div");
  nameCaption.textContent = cardName;
  Object.assign(nameCaption.style, {
    fontSize: "10px",
    color: "#cbd5e1",
    textAlign: "center",
    maxWidth: "90px",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  });

  const stop = (e: Event) => e.stopPropagation();
  wrapper.addEventListener("pointerdown", stop);
  wrapper.addEventListener("mousedown", stop);
  wrapper.addEventListener("mouseenter", (e) => {
    wrapper.style.borderColor = "#fde047";
    CardDetailOverlay.show(sourceCard, {
      imageSrc: imagePath,
      globalX: e.clientX,
      globalY: e.clientY,
      cardWidth: 78,
      cardHeight: 109,
    });
  });
  wrapper.addEventListener("mouseleave", () => {
    wrapper.style.borderColor = "#d4af37";
    CardDetailOverlay.hide();
  });
  wrapper.addEventListener("click", (e) => {
    e.stopPropagation();
    CardDetailOverlay.show(sourceCard, { isModal: true, imageSrc: imagePath });
  });

  wrapper.appendChild(label);
  wrapper.appendChild(img);
  wrapper.appendChild(nameCaption);
  document.body.appendChild(wrapper);

  return {
    setVisible: (visible: boolean) => {
      wrapper.style.visibility = visible ? "visible" : "hidden";
      wrapper.style.pointerEvents = visible ? "auto" : "none";
      if (!visible) CardDetailOverlay.hide();
    },
    destroy: () => {
      wrapper.remove();
    },
  };
}

/**
 * Convenience helper attaching a View Board toggle to a Phaser modal scene.
 * Hides the modal camera, resumes `CardGame` while peeking so board/hand hover and
 * touch-zoom work normally (with gameplay actions blocked via `isBoardPeekActive()`),
 * and restores the previous paused state when returning to the modal.
 */
export function attachPhaserSceneViewBoardToggle(
  scene: Phaser.Scene,
  id: string,
  options?: { onPeekChange?: (peeking: boolean) => void },
): ViewBoardToggleHandle {
  let pausedCardGameForPeek = false;

  const handle = attachViewBoardToggle({
    id,
    scene,
    onToggle: (peeking) => {
      scene.cameras?.main?.setVisible(!peeking);
      if (scene.input) scene.input.enabled = !peeking;

      const cardGameScene = scene.scene?.get?.("CardGame") as Phaser.Scene | undefined;
      if (peeking) {
        const isPaused = Boolean(scene.scene?.isPaused?.("CardGame"));
        pausedCardGameForPeek = isPaused;
        if (isPaused) {
          scene.scene.resume("CardGame");
        }
        if (cardGameScene?.input) {
          cardGameScene.input.enabled = true;
        }
      } else {
        if (pausedCardGameForPeek && scene.scene?.isActive?.("CardGame")) {
          scene.scene.pause("CardGame");
        }
        pausedCardGameForPeek = false;
      }

      options?.onPeekChange?.(peeking);
    },
  });

  const cleanup = () => {
    pausedCardGameForPeek = false;
    handle.destroy();
  };
  scene.events?.once("shutdown", cleanup);
  scene.events?.once("destroy", cleanup);
  return handle;
}

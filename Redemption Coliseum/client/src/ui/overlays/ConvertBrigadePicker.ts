// client/src/ui/overlays/ConvertBrigadePicker.ts
import {
  ALIGNMENTS,
  CARD_TYPES,
  EVIL_BRIGADES,
  GOOD_BRIGADES,
} from "../../../../shared/card-constants.js";
import { UI_STRINGS } from "../../constants/uiStrings";
import {
  attachSourceCardPreview,
  attachViewBoardToggle,
  resetZoomOverlays,
  type SourceCardPreviewHandle,
  type ViewBoardToggleHandle,
} from "./ModalBoardPeekHelper";

export interface ConvertCardLike {
  Name?: string;
  Type?: string;
  Alignment?: string;
  Brigade?: string;
  IsCharacter?: boolean;
  IsMeek?: boolean;
  isFlipped?: boolean;
  inGameType?: string;
  inGameAlignment?: string;
  inGameBrigade?: string;
  CardSides?: { top?: any; bottom?: any };
  sides?: any[];
}

export interface ConvertSelection {
  alignment: string;
  type: string;
  brigade: string;
  isMeek?: boolean;
}

export interface ConvertTargetDescriptor {
  targetAlignment: string;
  targetType: string;
  brigades: readonly string[];
  hasMeekOption: boolean;
  isCurrentlyFlipped: boolean;
}

const OVERLAY_ID = "convert-brigade-picker-overlay";

const BRIGADE_ICON_FILES: Readonly<Record<string, string>> = Object.freeze({
  Black: "black_small.png",
  Blue: "blue_small.png",
  Brown: "brown_small.png",
  Clay: "clay_small.png",
  Crimson: "crimson_small.png",
  Gray: "gray_small.png",
  Green: "green_small.png",
  Orange: "orange_small.png",
  "Pale Green": "palegreen_small.png",
  Purple: "purple_small.png",
  Red: "red_small.png",
  Silver: "silver_small.png",
  Teal: "teal_small.png",
  White: "white_small.png",
});

function getBrigadeIconPath(brigade: string, alignment: string): string {
  if (brigade === "Gold") {
    return alignment === ALIGNMENTS.EVIL
      ? "assets/ui/filter-icons/brigades/gold_evil_small.png"
      : "assets/ui/filter-icons/brigades/gold_good_small.png";
  }
  const file = BRIGADE_ICON_FILES[brigade];
  return file ? `assets/ui/filter-icons/brigades/${file}` : "";
}

/**
 * Checks whether a card currently represents a character (Hero or Evil Character).
 */
export function isCharacterForConvert(cardData: ConvertCardLike | null | undefined): boolean {
  if (!cardData) return false;
  const activeType = String(cardData.inGameType || cardData.Type || "").trim().toLowerCase();
  if (activeType === "hero" || activeType === "evil character" || activeType === "ec") {
    return true;
  }
  return Boolean(cardData.IsCharacter);
}

function hasMeekDualSide(cardData: ConvertCardLike): boolean {
  if (cardData.IsMeek) return true;
  const cardSides = cardData.CardSides;
  if (cardSides && (cardSides.top?.IsMeek || cardSides.bottom?.IsMeek || cardSides.top?.is_meek || cardSides.bottom?.is_meek)) {
    return true;
  }
  if (Array.isArray(cardData.sides) && cardData.sides.length > 1) {
    return cardData.sides.some((s) => Boolean(s?.IsMeek ?? s?.is_meek));
  }
  return false;
}

/**
 * Resolves the target alignment, type, and legal brigade options per REG p. 35-36.
 */
export function resolveConvertTarget(cardData: ConvertCardLike): ConvertTargetDescriptor {
  const alignLower = String(cardData.inGameAlignment || cardData.Alignment || "").trim().toLowerCase();
  const typeLower = String(cardData.inGameType || cardData.Type || "").trim().toLowerCase();
  const isCurrentlyEvil =
    alignLower === "evil" ||
    alignLower.includes("evil") ||
    typeLower === "evil character" ||
    typeLower === "ec";

  const targetAlignment = isCurrentlyEvil ? ALIGNMENTS.GOOD : ALIGNMENTS.EVIL;
  const targetType = isCurrentlyEvil ? CARD_TYPES.HERO : CARD_TYPES.EC;
  const brigades = isCurrentlyEvil ? GOOD_BRIGADES : EVIL_BRIGADES;

  return {
    targetAlignment,
    targetType,
    brigades,
    hasMeekOption: hasMeekDualSide(cardData),
    isCurrentlyFlipped: Boolean(cardData.isFlipped),
  };
}

/**
 * Lightweight DOM modal for manual/interactive card conversion brigade selection (REG p. 35-36).
 */
export class ConvertBrigadePicker {
  private static peekHandle: ViewBoardToggleHandle | null = null;
  private static sourcePreviewHandle: SourceCardPreviewHandle | null = null;

  public static hide(): void {
    this.peekHandle?.destroy();
    this.peekHandle = null;
    this.sourcePreviewHandle?.destroy();
    this.sourcePreviewHandle = null;
    const existing = document.getElementById(OVERLAY_ID);
    if (existing) existing.remove();
  }

  public static show(
    cardData: ConvertCardLike,
    onSelect: (selection: ConvertSelection) => void,
    onCancel?: () => void,
  ): void {
    this.hide();
    resetZoomOverlays();
    const descriptor = resolveConvertTarget(cardData);
    const cardName = cardData.Name || UI_STRINGS.CONVERT.DEFAULT_CARD_NAME;
    const targetTypeLabel =
      descriptor.targetAlignment === ALIGNMENTS.GOOD
        ? UI_STRINGS.CONVERT.HERO_LABEL
        : UI_STRINGS.CONVERT.EC_LABEL;
    const alignmentLabel =
      descriptor.targetAlignment === ALIGNMENTS.GOOD
        ? UI_STRINGS.CONVERT.GOOD_LABEL
        : UI_STRINGS.CONVERT.EVIL_LABEL;

    const backdrop = document.createElement("div");
    backdrop.id = OVERLAY_ID;
    Object.assign(backdrop.style, {
      position: "fixed",
      inset: "0",
      background: "rgba(0, 0, 0, 0.65)",
      backdropFilter: "blur(4px)",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      zIndex: "99990",
      fontFamily: "'Inter', 'Roboto', sans-serif",
    });

    const panel = document.createElement("div");
    Object.assign(panel.style, {
      minWidth: "320px",
      maxWidth: "480px",
      padding: "18px 20px",
      background: "linear-gradient(180deg, #1e293b 0%, #0f172a 100%)",
      border: "2px solid #d4af37",
      borderRadius: "10px",
      boxShadow: "0 12px 32px rgba(0, 0, 0, 0.75)",
      color: "#f8fafc",
    });

    const title = document.createElement("div");
    title.textContent = UI_STRINGS.CONVERT.PICKER_TITLE(cardName, targetTypeLabel);
    Object.assign(title.style, {
      fontSize: "16px",
      fontWeight: "bold",
      marginBottom: "8px",
      color: "#e9cd45",
      borderBottom: "1px solid #334155",
      paddingBottom: "8px",
    });
    panel.appendChild(title);

    const hint = document.createElement("div");
    hint.textContent = UI_STRINGS.CONVERT.BRIGADE_HINT(alignmentLabel);
    Object.assign(hint.style, {
      fontSize: "13px",
      marginBottom: "12px",
      color: "#cbd5e1",
    });
    panel.appendChild(hint);

    const grid = document.createElement("div");
    Object.assign(grid.style, {
      display: "grid",
      gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
      gap: "8px",
      marginBottom: "12px",
    });

    for (const brigade of descriptor.brigades) {
      const btn = document.createElement("button");
      btn.type = "button";
      Object.assign(btn.style, {
        display: "flex",
        alignItems: "center",
        gap: "6px",
        padding: "8px 10px",
        background: "#1e293b",
        border: "1px solid #475569",
        borderRadius: "6px",
        color: "#f8fafc",
        fontSize: "13px",
        fontWeight: "bold",
        cursor: "pointer",
        transition: "background 0.15s ease, border-color 0.15s ease",
      });

      const iconPath = getBrigadeIconPath(brigade, descriptor.targetAlignment);
      if (iconPath) {
        const img = document.createElement("img");
        img.src = iconPath;
        img.alt = brigade;
        Object.assign(img.style, {
          width: "18px",
          height: "18px",
          objectFit: "contain",
          flexShrink: "0",
        });
        btn.appendChild(img);
      }

      const labelSpan = document.createElement("span");
      labelSpan.textContent = brigade;
      btn.appendChild(labelSpan);

      btn.addEventListener("mouseenter", () => {
        btn.style.background = "#334155";
        btn.style.borderColor = "#d4af37";
      });
      btn.addEventListener("mouseleave", () => {
        btn.style.background = "#1e293b";
        btn.style.borderColor = "#475569";
      });
      btn.addEventListener("click", () => {
        this.hide();
        onSelect({
          alignment: descriptor.targetAlignment,
          type: descriptor.targetType,
          brigade,
        });
      });
      grid.appendChild(btn);
    }
    panel.appendChild(grid);

    if (descriptor.hasMeekOption) {
      const meekBtn = document.createElement("button");
      meekBtn.type = "button";
      meekBtn.textContent = descriptor.isCurrentlyFlipped
        ? UI_STRINGS.CONVERT.REVERT_MEEK_LABEL
        : UI_STRINGS.CONVERT.MEEK_OPTION_LABEL;
      Object.assign(meekBtn.style, {
        display: "block",
        width: "100%",
        padding: "8px 12px",
        marginBottom: "10px",
        background: "#1e293b",
        border: "1px solid #d4af37",
        borderRadius: "6px",
        color: "#e9cd45",
        fontSize: "13px",
        fontWeight: "bold",
        cursor: "pointer",
        transition: "background 0.15s ease, border-color 0.15s ease",
      });
      meekBtn.addEventListener("mouseenter", () => {
        meekBtn.style.background = "#334155";
        meekBtn.style.borderColor = "#f5d76e";
      });
      meekBtn.addEventListener("mouseleave", () => {
        meekBtn.style.background = "#1e293b";
        meekBtn.style.borderColor = "#d4af37";
      });
      meekBtn.addEventListener("click", () => {
        this.hide();
        onSelect({
          alignment: cardData.inGameAlignment || cardData.Alignment || "",
          type: cardData.inGameType || cardData.Type || "",
          brigade: cardData.inGameBrigade || cardData.Brigade || "",
          isMeek: true,
        });
      });
      panel.appendChild(meekBtn);
    }

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = UI_STRINGS.CONVERT.PICKER_CANCEL;
    Object.assign(cancelBtn.style, {
      display: "block",
      marginLeft: "auto",
      marginTop: "6px",
      padding: "8px 16px",
      background: "#334155",
      border: "1px solid #475569",
      borderRadius: "6px",
      color: "#f8fafc",
      fontSize: "13px",
      fontWeight: "bold",
      cursor: "pointer",
      transition: "background 0.15s ease, border-color 0.15s ease",
    });
    cancelBtn.addEventListener("mouseenter", () => {
      cancelBtn.style.background = "#475569";
      cancelBtn.style.borderColor = "#94a3b8";
    });
    cancelBtn.addEventListener("mouseleave", () => {
      cancelBtn.style.background = "#334155";
      cancelBtn.style.borderColor = "#475569";
    });
    cancelBtn.addEventListener("click", () => {
      this.hide();
      onCancel?.();
    });
    panel.appendChild(cancelBtn);

    backdrop.addEventListener("click", (ev) => {
      if (ev.target === backdrop) {
        this.hide();
        onCancel?.();
      }
    });
    backdrop.appendChild(panel);
    document.body.appendChild(backdrop);
    this.sourcePreviewHandle = attachSourceCardPreview(OVERLAY_ID, cardData);
    this.peekHandle = attachViewBoardToggle({
      id: OVERLAY_ID,
      onToggle: (peeking) => {
        backdrop.style.visibility = peeking ? "hidden" : "visible";
        backdrop.style.pointerEvents = peeking ? "none" : "auto";
        this.sourcePreviewHandle?.setVisible(!peeking);
      },
    });
  }
}

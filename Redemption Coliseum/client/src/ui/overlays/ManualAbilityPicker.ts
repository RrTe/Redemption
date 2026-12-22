// client/src/ui/overlays/ManualAbilityPicker.ts
import { UI_STRINGS } from "../../constants/uiStrings";
import {
  attachSourceCardPreview,
  attachViewBoardToggle,
  resetZoomOverlays,
  type SourceCardPreviewHandle,
  type ViewBoardToggleHandle,
} from "./ModalBoardPeekHelper";

export interface ManualAbilityOption {
  abilityId: string;
  choiceGroup: string;
  label: string;
  isOptional: boolean;
}

const OVERLAY_ID = "manual-ability-picker-overlay";

/**
 * Lightweight DOM modal displaying eligible `manually_triggered` abilities
 * for a face-up card in play (e.g., an open Artifact).
 */
export class ManualAbilityPicker {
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
    cardName: string,
    options: ManualAbilityOption[],
    onSelect: (option: ManualAbilityOption) => void,
    onCancel?: () => void,
    sourceCard?: any,
  ): void {
    this.hide();
    resetZoomOverlays();
    if (!options.length) return;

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
      minWidth: "300px",
      maxWidth: "460px",
      padding: "18px 20px",
      background: "linear-gradient(180deg, #1e293b 0%, #0f172a 100%)",
      border: "2px solid #d4af37",
      borderRadius: "10px",
      boxShadow: "0 12px 32px rgba(0, 0, 0, 0.75)",
      color: "#f8fafc",
    });

    const title = document.createElement("div");
    title.textContent = UI_STRINGS.MANUAL_ABILITY.PICKER_TITLE(cardName);
    Object.assign(title.style, {
      fontSize: "16px",
      fontWeight: "bold",
      marginBottom: "12px",
      color: "#e9cd45",
      borderBottom: "1px solid #334155",
      paddingBottom: "8px",
    });
    panel.appendChild(title);

    for (const opt of options) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = opt.label || opt.abilityId || opt.choiceGroup;
      Object.assign(btn.style, {
        display: "block",
        width: "100%",
        textAlign: "left",
        padding: "10px 12px",
        marginBottom: "8px",
        background: "#1e293b",
        border: "1px solid #475569",
        borderRadius: "6px",
        color: "#f8fafc",
        fontSize: "14px",
        cursor: "pointer",
        transition: "background 0.15s ease, border-color 0.15s ease",
      });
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
        onSelect(opt);
      });
      panel.appendChild(btn);
    }

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = UI_STRINGS.MANUAL_ABILITY.PICKER_CANCEL;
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
    this.sourcePreviewHandle = sourceCard ? attachSourceCardPreview(OVERLAY_ID, sourceCard) : null;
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

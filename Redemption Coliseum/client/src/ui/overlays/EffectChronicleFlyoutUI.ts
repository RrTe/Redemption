// client/src/ui/overlays/EffectChronicleFlyoutUI.ts
import {
  type ChronicleItemData,
  type PhaseChronicleSnapshotData,
} from "../../../../shared/types";
import { CardDetailOverlay } from "./CardDetailOverlay";
import { CardRepository } from "../../../../shared/CardRepository.js";
import { UI_STRINGS } from "../../constants/uiStrings";

export interface ChronicleLivePhaseMeta {
  turnNumber: number;
  turnOwnerName: string;
  phaseOwnerName: string;
  phaseName: string;
}

/**
 * Slide-out DOM Drawer representing the Effect Chronicle as a passive Phase Inspector.
 * Supports browsing archived phases across all turns, jumping back to Live,
 * and toggling entry order (`Newest First` / `Oldest First`, default `Newest First`).
 */
export class EffectChronicleFlyoutUI {
  private container: HTMLDivElement | null = null;
  private backdrop: HTMLDivElement | null = null;
  private drawer: HTMLDivElement | null = null;
  private listElement: HTMLDivElement | null = null;
  private badgeElement: HTMLSpanElement | null = null;
  private phaseLabelElement: HTMLDivElement | null = null;
  private prevBtn: HTMLButtonElement | null = null;
  private nextBtn: HTMLButtonElement | null = null;
  private liveBtn: HTMLButtonElement | null = null;
  private sortBtn: HTMLButtonElement | null = null;
  private footerElement: HTMLDivElement | null = null;
  private isDrawerOpen: boolean = false;

  private sortNewestFirst: boolean = true;
  /** null = Live current phase; otherwise 0-based index into `archivedPhases`. */
  private viewedArchiveIndex: number | null = null;
  private lastPendingItems: ChronicleItemData[] = [];
  private lastHistoryItems: ChronicleItemData[] = [];
  private lastArchivedPhases: PhaseChronicleSnapshotData[] = [];
  private lastLiveMeta: ChronicleLivePhaseMeta = {
    turnNumber: 1,
    turnOwnerName: "",
    phaseOwnerName: "",
    phaseName: "Phase",
  };
  private lastIsInGameSupport: boolean = true;

  constructor() {
    this._createDOM();
  }

  public show(): void {
    if (this.isDrawerOpen || !this.drawer || !this.backdrop) return;
    this.isDrawerOpen = true;
    this.backdrop.style.display = "block";
    requestAnimationFrame(() => {
      if (this.drawer) this.drawer.style.transform = "translateX(0)";
    });
  }

  public hide(): void {
    if (!this.isDrawerOpen || !this.drawer || !this.backdrop) return;
    this.isDrawerOpen = false;
    this.drawer.style.transform = "translateX(105%)";
    setTimeout(() => {
      if (!this.isDrawerOpen && this.backdrop) this.backdrop.style.display = "none";
    }, 280);
  }

  public toggle(): void {
    if (this.isDrawerOpen) this.hide();
    else this.show();
  }

  public isOpen(): boolean {
    return this.isDrawerOpen;
  }

  /**
   * Updates the displayed items, phase archive snapshots, and live phase metadata.
   * In Tournament mode (isInGameSupport=false), pending queue is strictly hidden.
   */
  public updateItems(
    pendingItems: ChronicleItemData[],
    historyItems: ChronicleItemData[],
    isInGameSupport: boolean,
    archivedPhases: PhaseChronicleSnapshotData[] = [],
    liveMeta?: ChronicleLivePhaseMeta,
  ): void {
    this.lastPendingItems = pendingItems;
    this.lastHistoryItems = historyItems;
    this.lastIsInGameSupport = isInGameSupport;
    this.lastArchivedPhases = archivedPhases;
    if (liveMeta) this.lastLiveMeta = liveMeta;

    if (
      this.viewedArchiveIndex !== null &&
      this.viewedArchiveIndex >= this.lastArchivedPhases.length
    ) {
      this.viewedArchiveIndex = null;
    }

    this._renderCurrentView();
  }

  private _renderCurrentView(): void {
    if (!this.listElement || !this.badgeElement) return;

    const archiveLen = this.lastArchivedPhases.length;
    const isLive = this.viewedArchiveIndex === null;
    const activeArchive =
      !isLive && this.viewedArchiveIndex !== null
        ? this.lastArchivedPhases[this.viewedArchiveIndex]
        : null;

    // Header navigation label & buttons
    if (this.phaseLabelElement) {
      const meta = activeArchive || this.lastLiveMeta;
      this.phaseLabelElement.textContent = UI_STRINGS.CHRONICLE.TURN_LABEL(
        meta.turnNumber || 1,
        meta.turnOwnerName || "",
        meta.phaseName || "Phase",
        meta.phaseOwnerName || "",
      );
      this.phaseLabelElement.title = this.phaseLabelElement.textContent;
    }

    if (this.prevBtn) {
      const canPrev = isLive ? archiveLen > 0 : (this.viewedArchiveIndex ?? 0) > 0;
      this.prevBtn.disabled = !canPrev;
      this.prevBtn.style.opacity = canPrev ? "1" : "0.35";
      this.prevBtn.style.cursor = canPrev ? "pointer" : "default";
    }
    if (this.nextBtn) {
      const canNext = !isLive;
      this.nextBtn.disabled = !canNext;
      this.nextBtn.style.opacity = canNext ? "1" : "0.35";
      this.nextBtn.style.cursor = canNext ? "pointer" : "default";
    }
    if (this.liveBtn) {
      this.liveBtn.style.display = isLive ? "none" : "inline-block";
    }
    if (this.sortBtn) {
      this.sortBtn.textContent = this.sortNewestFirst
        ? UI_STRINGS.CHRONICLE.SORT_NEWEST
        : UI_STRINGS.CHRONICLE.SORT_OLDEST;
    }
    if (this.footerElement) {
      this.footerElement.textContent = isLive
        ? UI_STRINGS.CHRONICLE.FOOTER_LIVE
        : UI_STRINGS.CHRONICLE.FOOTER_ARCHIVE;
    }

    const pendingItems = isLive ? this.lastPendingItems : [];
    const rawHistory = activeArchive ? activeArchive.items || [] : this.lastHistoryItems;
    const orderedHistory = this.sortNewestFirst ? [...rawHistory].reverse() : [...rawHistory];
    const orderedPending = this.sortNewestFirst ? [...pendingItems] : [...pendingItems];

    const visibleItemsCount =
      (this.lastIsInGameSupport ? orderedPending.length : 0) + orderedHistory.length;
    this.badgeElement.textContent = String(visibleItemsCount);
    this.listElement.innerHTML = "";

    if (visibleItemsCount === 0) {
      const emptyMsg = document.createElement("div");
      emptyMsg.style.cssText = "color:#94a3b8;text-align:center;padding:30px 10px;font-style:italic;";
      emptyMsg.textContent = this.lastIsInGameSupport
        ? UI_STRINGS.CHRONICLE.EMPTY_SUPPORT
        : UI_STRINGS.CHRONICLE.EMPTY_TOURNAMENT;
      this.listElement.appendChild(emptyMsg);
      return;
    }

    // 1. Pending Queue (live only, visible when In-Game Support is enabled)
    if (this.lastIsInGameSupport && orderedPending.length > 0) {
      this._appendSectionHeader("Pending Triggers", "#f59e0b", orderedPending.length);
      orderedPending.forEach((item, index) => {
        this.listElement?.appendChild(this._createItemRow(item, index === 0, false));
      });
    }

    // 2. Phase History (always visible)
    if (orderedHistory.length > 0) {
      this._appendSectionHeader("Phase History", "#10b981", orderedHistory.length);
      orderedHistory.forEach((item) => {
        this.listElement?.appendChild(this._createItemRow(item, false, true));
      });
    }
  }

  private _appendSectionHeader(title: string, color: string, count: number): void {
    const header = document.createElement("div");
    header.style.cssText = `display:flex;justify-content:space-between;align-items:center;
      margin:10px 0 6px 0;padding:4px 6px;border-bottom:1px solid #334155;color:${color};font-size:12px;font-weight:bold;`;
    header.innerHTML = `<span>${title}</span><span>(${count})</span>`;
    this.listElement?.appendChild(header);
  }

  private _createItemRow(item: ChronicleItemData, isActive: boolean, isHistory: boolean): HTMLDivElement {
    const row = document.createElement("div");
    const isPassed = isHistory && item.status === "passed";
    const activeBorder = isActive
      ? "border:2px solid #ffd700;box-shadow:0 0 10px rgba(255,215,0,0.4);"
      : isPassed
      ? "border:1px solid #334155;"
      : isHistory
      ? "border:1px solid #1e3a2f;"
      : "border:1px solid #334155;";
    const rowBg = isPassed ? "#161e2e;" : isHistory ? "#0f2027;" : "#1e293b;";
    const rowOpacity = isPassed ? "opacity:0.85;" : "";
    row.style.cssText = `display:flex;gap:10px;padding:8px;margin-bottom:8px;border-radius:6px;background:${rowBg}${rowOpacity}align-items:center;${activeBorder}`;

    // Order, Checkmark (completed), or Dash (passed) Badge
    const badgeSpan = document.createElement("span");
    const badgeColor = isPassed ? "#94a3b8" : isHistory ? "#10b981" : "#f59e0b";
    badgeSpan.style.cssText = `font-weight:bold;color:${badgeColor};font-size:13px;min-width:24px;text-align:center;`;
    badgeSpan.textContent = isPassed ? "–" : isHistory ? "✓" : `#${item.order}`;

    // Thumbnail with unified CardDetailOverlay zoom (prefer templateId lookup over name)
    const thumb = document.createElement("img");
    thumb.style.cssText = "width:42px;height:58px;object-fit:cover;border-radius:4px;cursor:pointer;border:1px solid #475569;";
    const cardData =
      (item.templateId ? CardRepository.getById(item.templateId) : null) ||
      CardRepository.getByName(item.title) || {
        Name: item.title,
        SpecialAbility: item.description,
      };
    const imagePath = cardData.ImageFile ? `assets/cards/${cardData.ImageFile}.jpg` : "assets/cards/cardback.jpg";
    thumb.src = imagePath;
    thumb.onmouseenter = (e) => CardDetailOverlay.show(cardData, { imageSrc: imagePath, globalX: e.clientX, globalY: e.clientY });
    thumb.onmouseleave = () => CardDetailOverlay.hide();
    thumb.onclick = (e) => {
      e.stopPropagation();
      CardDetailOverlay.show(cardData, { isModal: true, imageSrc: imagePath });
    };

    // Primary line: "Card Name — Effect", Secondary line: Status / Result summary
    const textCol = document.createElement("div");
    textCol.style.cssText = "flex:1;min-width:0;";

    const primaryText = item.effectLabel ? `${item.title} — ${item.effectLabel}` : item.title;
    const title = document.createElement("div");
    title.style.cssText =
      "font-weight:bold;color:#f8fafc;font-size:12.5px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;line-height:1.25;";
    title.textContent = primaryText;
    title.title = primaryText;

    const secondaryText = isHistory
      ? (item.resultSummary || (isPassed ? "Passed" : (item.description || "Resolved")))
      : (item.resultSummary || (item.effectLabel ? (item.isOptional ? "Optional" : "Mandatory") : (item.description || "Pending effect")));
    const desc = document.createElement("div");
    desc.style.cssText = `color:${isPassed ? "#94a3b8" : "#cbd5e1"};font-size:11px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;line-height:1.25;margin-top:3px;`;
    desc.textContent = secondaryText;
    desc.title = secondaryText;

    textCol.appendChild(title);
    textCol.appendChild(desc);

    row.appendChild(badgeSpan);
    row.appendChild(thumb);
    row.appendChild(textCol);
    return row;
  }

  private _shield(el: HTMLElement): void {
    const stop = (e: Event) => e.stopPropagation();
    ["pointerdown", "pointerup", "pointermove", "mousedown", "mouseup", "touchstart", "touchend", "click", "wheel"].forEach(
      (evt) => el.addEventListener(evt, stop)
    );
  }

  private _createDOM(): void {
    this.container = document.createElement("div");
    this.container.id = "effect-chronicle-flyout";

    this.backdrop = document.createElement("div");
    this.backdrop.style.cssText = "position:fixed;inset:0;z-index:900;background:rgba(0,0,0,0.25);display:none;";
    this.backdrop.onclick = (e) => { e.stopPropagation(); this.hide(); };

    this.drawer = document.createElement("div");
    this.drawer.style.cssText = `position:fixed;top:0;right:0;width:min(340px,85vw);height:100%;z-index:901;
      background:#0f172a;border-left:2px solid #d4af37;box-shadow:-4px 0 20px rgba(0,0,0,0.7);
      display:flex;flex-direction:column;transform:translateX(105%);transition:transform 0.28s ease-out;`;

    this._shield(this.backdrop);
    this._shield(this.drawer);

    // Header
    const header = document.createElement("div");
    header.style.cssText = "display:flex;align-items:center;justify-content:space-between;padding:12px 16px;border-bottom:1px solid #334155;";
    const titleArea = document.createElement("div");
    titleArea.style.cssText = "display:flex;align-items:center;gap:8px;";
    const title = document.createElement("span");
    title.style.cssText = "font-weight:bold;color:#f8fafc;font-size:15px;";
    title.textContent = UI_STRINGS.CHRONICLE.TITLE;
    this.badgeElement = document.createElement("span");
    this.badgeElement.style.cssText = "background:#d4af37;color:#0f172a;font-weight:bold;font-size:11px;border-radius:10px;padding:1px 6px;";
    this.badgeElement.textContent = "0";
    titleArea.appendChild(title);
    titleArea.appendChild(this.badgeElement);

    const closeBtn = document.createElement("button");
    closeBtn.style.cssText = "background:none;border:none;color:#94a3b8;font-size:20px;cursor:pointer;line-height:1;";
    closeBtn.textContent = "×";
    closeBtn.onclick = (e) => { e.stopPropagation(); this.hide(); };
    this._shield(closeBtn);

    header.appendChild(titleArea);
    header.appendChild(closeBtn);

    // Phase Navigation Bar (◀ | Turn X • Player • Phase | Live | ▶ | Sort)
    const navBar = document.createElement("div");
    navBar.style.cssText = "display:flex;flex-direction:column;gap:6px;padding:8px 12px;background:#1e293b;border-bottom:1px solid #334155;";

    const navTopRow = document.createElement("div");
    navTopRow.style.cssText = "display:flex;align-items:center;gap:6px;";

    const navBtnStyle = "background:#0f172a;border:1px solid #d4af37;color:#e9cd45;border-radius:5px;padding:2px 8px;font-size:12px;font-weight:bold;cursor:pointer;";
    this.prevBtn = document.createElement("button");
    this.prevBtn.type = "button";
    this.prevBtn.textContent = "◀";
    this.prevBtn.title = UI_STRINGS.CHRONICLE.BTN_PREV_TOOLTIP;
    this.prevBtn.style.cssText = navBtnStyle;
    this.prevBtn.onclick = (e) => {
      e.stopPropagation();
      if (this.viewedArchiveIndex === null) {
        if (this.lastArchivedPhases.length > 0) {
          this.viewedArchiveIndex = this.lastArchivedPhases.length - 1;
        }
      } else if (this.viewedArchiveIndex > 0) {
        this.viewedArchiveIndex -= 1;
      }
      this._renderCurrentView();
    };

    this.phaseLabelElement = document.createElement("div");
    this.phaseLabelElement.style.cssText = "flex:1;min-width:0;text-align:center;color:#e9cd45;font-size:12px;font-weight:bold;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    this.phaseLabelElement.textContent = UI_STRINGS.CHRONICLE.TURN_LABEL(1, "", "Phase");

    this.nextBtn = document.createElement("button");
    this.nextBtn.type = "button";
    this.nextBtn.textContent = "▶";
    this.nextBtn.title = UI_STRINGS.CHRONICLE.BTN_NEXT_TOOLTIP;
    this.nextBtn.style.cssText = navBtnStyle;
    this.nextBtn.onclick = (e) => {
      e.stopPropagation();
      if (this.viewedArchiveIndex !== null) {
        if (this.viewedArchiveIndex < this.lastArchivedPhases.length - 1) {
          this.viewedArchiveIndex += 1;
        } else {
          this.viewedArchiveIndex = null;
        }
      }
      this._renderCurrentView();
    };

    this._shield(this.prevBtn);
    this._shield(this.nextBtn);
    navTopRow.appendChild(this.prevBtn);
    navTopRow.appendChild(this.phaseLabelElement);
    navTopRow.appendChild(this.nextBtn);

    const navBottomRow = document.createElement("div");
    navBottomRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;";

    this.liveBtn = document.createElement("button");
    this.liveBtn.type = "button";
    this.liveBtn.textContent = UI_STRINGS.CHRONICLE.BTN_LIVE;
    this.liveBtn.title = UI_STRINGS.CHRONICLE.BTN_LIVE_TOOLTIP;
    this.liveBtn.style.cssText = "display:none;background:#166534;border:1px solid #22c55e;color:#f8fafc;border-radius:4px;padding:2px 8px;font-size:11px;font-weight:bold;cursor:pointer;";
    this.liveBtn.onclick = (e) => {
      e.stopPropagation();
      this.viewedArchiveIndex = null;
      this._renderCurrentView();
    };

    this.sortBtn = document.createElement("button");
    this.sortBtn.type = "button";
    this.sortBtn.textContent = UI_STRINGS.CHRONICLE.SORT_NEWEST;
    this.sortBtn.title = UI_STRINGS.CHRONICLE.SORT_TOOLTIP;
    this.sortBtn.style.cssText = "margin-left:auto;background:#334155;border:1px solid #475569;color:#e2e8f0;border-radius:4px;padding:2px 8px;font-size:11px;font-weight:bold;cursor:pointer;";
    this.sortBtn.onclick = (e) => {
      e.stopPropagation();
      this.sortNewestFirst = !this.sortNewestFirst;
      this._renderCurrentView();
    };

    this._shield(this.liveBtn);
    this._shield(this.sortBtn);
    navBottomRow.appendChild(this.liveBtn);
    navBottomRow.appendChild(this.sortBtn);

    navBar.appendChild(navTopRow);
    navBar.appendChild(navBottomRow);

    // List Container
    this.listElement = document.createElement("div");
    this.listElement.style.cssText = "flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;";

    // Passive Footer Note
    this.footerElement = document.createElement("div");
    this.footerElement.style.cssText = "padding:10px 16px;border-top:1px solid #334155;background:#0b1120;color:#64748b;font-size:11px;text-align:center;font-style:italic;";
    this.footerElement.textContent = UI_STRINGS.CHRONICLE.FOOTER_LIVE;

    this.drawer.appendChild(header);
    this.drawer.appendChild(navBar);
    this.drawer.appendChild(this.listElement);
    this.drawer.appendChild(this.footerElement);

    this.container.appendChild(this.backdrop);
    this.container.appendChild(this.drawer);
    document.body.appendChild(this.container);
  }

  public destroy(): void {
    if (this.container && this.container.parentNode) {
      this.container.parentNode.removeChild(this.container);
    }
    this.container = null;
  }
}

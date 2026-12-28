import Phaser from "phaser";
import { UI_STRINGS } from "../../constants/uiStrings";

export interface BotDeckNoticeSection {
  label: string;
  items: string[];
}

export class LobbyDomManager {
  private scene: Phaser.Scene;
  private helpOverlay: HTMLElement | null = null;
  private botDeckNoticeOverlay: HTMLElement | null = null;
  public playerNameInput!: Phaser.GameObjects.DOMElement;

  constructor(scene: Phaser.Scene) {
    this.scene = scene;
  }

  public createPlayerNameInput(x: number, y: number, initialName: string) {
    this.playerNameInput = this.scene.add
      .dom(x, y)
      .createFromHTML(`
        <input type="text" name="playerName" value="${initialName}" placeholder="Enter Name" 
               style="display: block; margin: 0; box-sizing: border-box; height: 48px; font-size: 20px; font-weight: bold; padding: 6px 10px; width: 178px; text-align: center; 
                      border-radius: 8px; border: 2px solid #8c6d3f; 
                      background: linear-gradient(180deg, rgba(38, 27, 18, 0.94) 0%, rgba(20, 14, 9, 0.96) 100%);
                      box-shadow: inset 0 1px 3px rgba(0, 0, 0, 0.8), 0 2px 6px rgba(0, 0, 0, 0.55);
                      color: #fff2c2; font-family: Georgia, 'Times New Roman', serif; letter-spacing: 0.4px;
                      outline: none; text-shadow: 1px 2px 3px rgba(0, 0, 0, 0.95);">
      `)
      .setOrigin(0, 0.5);
  }

  public getPlayerName(): string {
    const input = this.playerNameInput?.getChildByName("playerName") as HTMLInputElement;
    return input?.value || "";
  }

  public setPlayerName(name: string) {
    const input = this.playerNameInput?.getChildByName("playerName") as HTMLInputElement;
    if (input) input.value = name;
  }

  public applyInputBoxLayout(layout: {
    left: number;
    y: number;
    width: number;
    height: number;
    uiScale: number;
  }) {
    if (!this.playerNameInput) return;
    const input = this.playerNameInput.getChildByName("playerName") as HTMLInputElement | null;
    if (input) {
      input.style.width = `${layout.width.toFixed(2)}px`;
      input.style.height = `${Math.max(28, Math.round(layout.height))}px`;
      input.style.fontSize = `${Math.max(13, Math.round(20 * layout.uiScale))}px`;
      input.style.borderRadius = `${Math.max(5, Math.round(8 * layout.uiScale))}px`;
      input.style.padding = `${Math.max(3, Math.round(5 * layout.uiScale))}px ${Math.max(6, Math.round(10 * layout.uiScale))}px`;
    }
    this.playerNameInput.setScale(1);
    this.playerNameInput.setOrigin(0, 0.5);
    this.playerNameInput.updateSize();
    this.playerNameInput.setPosition(layout.left, layout.y);
  }

  public openFileSelector(accept: string, callback: (content: string, fileName: string) => void) {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.style.display = "none";

    input.onchange = (e: any) => {
      const file = e.target.files[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = (event) => {
        const content = event.target?.result as string;
        if (content) callback(content, file.name);
      };
      reader.readAsText(file);
    };

    document.body.appendChild(input);
    input.click();
    document.body.removeChild(input);
  }

  public toggleHelp() {
    if (this.helpOverlay) {
      const isVisible = this.helpOverlay.style.display !== "none";
      this.helpOverlay.style.display = isVisible ? "none" : "flex";
      return;
    }

    this.helpOverlay = document.createElement("div");
    this.helpOverlay.id = "lobby-help-overlay";
    Object.assign(this.helpOverlay.style, {
      position: "absolute",
      top: "10%",
      left: "10%",
      width: "80%",
      height: "80%",
      backgroundColor: "rgba(0, 0, 0, 0.9)",
      border: "2px solid #ffd700",
      borderRadius: "10px",
      zIndex: "10000",
      display: "flex",
      flexDirection: "column",
      boxShadow: "0 0 20px rgba(0,0,0,0.8)",
    });

    const header = document.createElement("div");
    header.style.cssText = "display:flex; justify-content:space-between; align-items:center; padding:10px 20px; background-color:#1a1a2e; border-bottom:1px solid #444; color:#ffd700; font-family:serif; font-size:24px;";
    header.innerHTML = "<span>Game Guide</span>";

    const closeBtn = document.createElement("button");
    closeBtn.textContent = "X";
    closeBtn.style.cssText = "background:transparent; border:none; color:#ff6666; font-size:24px; cursor:pointer; font-weight:bold;";
    closeBtn.onclick = () => { if (this.helpOverlay) this.helpOverlay.style.display = "none"; };
    header.appendChild(closeBtn);

    const iframe = document.createElement("iframe");
    iframe.src = "help.html";
    iframe.style.cssText = "flex:1; border:none; background:#fff;";

    this.helpOverlay.appendChild(header);
    this.helpOverlay.appendChild(iframe);
    document.body.appendChild(this.helpOverlay);
  }

  /**
   * Displays a dismissible notice overlay explaining why a custom bot deck cannot be used yet.
   *
   * @param deckName Display name of the attempted bot deck.
   * @param sections Structured summary sections (unimplemented effects, conditions, rule violations).
   */
  public showBotDeckCompatibilityNotice(
    deckName: string,
    sections: BotDeckNoticeSection[],
  ) {
    if (this.botDeckNoticeOverlay) {
      this.botDeckNoticeOverlay.remove();
      this.botDeckNoticeOverlay = null;
    }

    const backdrop = document.createElement("div");
    backdrop.id = "lobby-bot-deck-notice";
    Object.assign(backdrop.style, {
      position: "fixed",
      inset: "0",
      backgroundColor: "rgba(0, 0, 0, 0.72)",
      zIndex: "10001",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      padding: "16px",
    });

    const dialog = document.createElement("div");
    Object.assign(dialog.style, {
      maxWidth: "560px",
      width: "100%",
      maxHeight: "80vh",
      overflowY: "auto",
      backgroundColor: "#1a1714",
      border: "2px solid #ffe44d",
      borderRadius: "10px",
      color: "#f2ead8",
      fontFamily: "Georgia, serif",
      padding: "20px 24px",
      boxShadow: "0 12px 36px rgba(0, 0, 0, 0.85)",
    });

    const title = document.createElement("h3");
    title.textContent = UI_STRINGS.SINGLE_PLAYER.BOT_DECK_INCOMPATIBLE_TITLE;
    Object.assign(title.style, {
      margin: "0 0 10px 0",
      color: "#ffe44d",
      fontSize: "22px",
    });
    dialog.appendChild(title);

    const intro = document.createElement("p");
    intro.textContent = UI_STRINGS.SINGLE_PLAYER.BOT_DECK_INCOMPATIBLE_INTRO(deckName);
    Object.assign(intro.style, {
      margin: "0 0 14px 0",
      fontSize: "15px",
      lineHeight: "1.45",
    });
    dialog.appendChild(intro);

    for (const section of sections) {
      if (!section.items || section.items.length === 0) continue;
      const secBlock = document.createElement("div");
      secBlock.style.marginBottom = "10px";

      const heading = document.createElement("div");
      heading.textContent = `${section.label}:`;
      Object.assign(heading.style, {
        color: "#ffd966",
        fontWeight: "bold",
        fontSize: "14px",
        marginBottom: "4px",
      });
      secBlock.appendChild(heading);

      const list = document.createElement("div");
      list.textContent = section.items.join(", ");
      Object.assign(list.style, {
        fontSize: "13px",
        lineHeight: "1.4",
        color: "#e6decb",
        backgroundColor: "rgba(255, 255, 255, 0.06)",
        padding: "8px 10px",
        borderRadius: "6px",
      });
      secBlock.appendChild(list);
      dialog.appendChild(secBlock);
    }

    const closeBtn = document.createElement("button");
    closeBtn.textContent = UI_STRINGS.SINGLE_PLAYER.BOT_DECK_DIALOG_CLOSE;
    Object.assign(closeBtn.style, {
      marginTop: "12px",
      padding: "8px 20px",
      backgroundColor: "#3a2e1f",
      color: "#ffe44d",
      border: "1px solid #ffe44d",
      borderRadius: "6px",
      cursor: "pointer",
      fontWeight: "bold",
      fontSize: "14px",
    });
    const dismiss = () => {
      backdrop.remove();
      if (this.botDeckNoticeOverlay === backdrop) {
        this.botDeckNoticeOverlay = null;
      }
    };
    closeBtn.onclick = dismiss;
    backdrop.onclick = (e) => {
      if (e.target === backdrop) dismiss();
    };
    dialog.appendChild(closeBtn);

    backdrop.appendChild(dialog);
    document.body.appendChild(backdrop);
    this.botDeckNoticeOverlay = backdrop;
  }

  public destroy() {
    if (this.helpOverlay) this.helpOverlay.remove();
    if (this.botDeckNoticeOverlay) this.botDeckNoticeOverlay.remove();
    this.playerNameInput?.destroy();
  }
}
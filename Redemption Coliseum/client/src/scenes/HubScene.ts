import Phaser from "phaser";
import { type SoundManager } from "../managers/SoundManager";
import { SettingsDialogScene } from "./SettingsDialogScene";
import { MenuTile } from "../ui/components/MenuTile";
import { SidebarButton } from "../ui/components/SidebarButton";
import { ViewportManager } from "../ui/managers/ViewportManager";
import { UI_STRINGS } from "../constants/uiStrings";

const DECK_EDITOR_ENABLED = true; // Feature toggle to easily enable/disable deck editor access

export class HubScene extends Phaser.Scene {
  private soundManager!: SoundManager;
  private buttons: MenuTile[] = [];
  private background!: Phaser.GameObjects.Image;
  private settingsButton!: SidebarButton;
  private helpButton!: SidebarButton;
  private titleText!: Phaser.GameObjects.BitmapText;
  public rotateHintBanner!: Phaser.GameObjects.Container;
  private rotateHintBg!: Phaser.GameObjects.Graphics;
  private rotateHintText!: Phaser.GameObjects.Text;

  constructor() {
    super("HubScene");
  }

  preload() {
    // 1. Preload placeholder background image using specific key 'hub_bg'
    this.load.image(
      "hub_bg",
      "assets/backgrounds/Copilot_Hintergrrund_Temple_ganz_neu.png",
    );

    // 2. Preload button graphics and fonts
    this.load.image(
      "btn_coliseum_img",
      "assets/backgrounds/Copilot_20260517_235633_Coliseum_neu.png",
    );
    this.load.image(
      "btn_catacombs_img",
      "assets/backgrounds/Copilot_20260517_235633_Catacombs.png",
    );
    this.load.bitmapFont(
      "fairydust",
      "assets/fonts/bitmap/FairyDustB.png",
      "assets/fonts/bitmap/FairyDustB.xml",
    );

    // 3. Preload particles/flares for premium hover glow effect
    this.load.image("light_glow", "assets/particles/lightGlow.png"); // Soft base glow

    // 4. Settings and Help button assets
    this.load.image(
      "button_settings",
      "assets/ui/buttons/button-gold-7850928_1920.png",
    );
    this.load.image(
      "button_help",
      "assets/ui/buttons/Button_Help_Copilot_20260216_130131_small.png"
    );
    this.load.image("scroll_bg", "assets/ui/paper-8527340_optimised.png");

    // 5. UI click and selection sounds
    this.load.audio(
      "ui_toggle",
      "assets/sounds/effects/49053354-switch-2-307459.mp3",
    );
    this.load.audio("menu_select", "assets/sounds/effects/menu/select.mp3");
    this.load.audio("error", "assets/sounds/effects/whoosh-drama-383028.mp3");
  }

  create() {
    // Add SettingsDialogScene if it does not already exist in manager
    if (!this.scene.get("SettingsDialogScene")) {
      this.scene.add("SettingsDialogScene", SettingsDialogScene, false);
    }

    this.soundManager = this.registry.get("soundManager");

    // Start background music via global SoundManager (random track playlist from server)
    this.soundManager.startBackgroundMusic();

    const width = this.scale.width;
    const height = this.scale.height;

    // Render background image stretch-fitted to game bounds (full opacity)
    this.background = this.add.image(width / 2, height / 2, "hub_bg");
    this.adjustBackgroundSize();

    // Render game title aligned with LobbyScene typography
    this.titleText = this.add.bitmapText(
      width / 2,
      height * 0.1,
      "fairydust",
      "Redemption Coliseum",
      64,
    );
    this.titleText.setOrigin(0.5);
    this.titleText.setTint(0xfff0a0);
    this.titleText.setDropShadow(4, 4, 0x000000, 0.8);

    // Create Hub Navigation Buttons
    this.createImageButtons(width, height);

    // Create Settings Sidebar Buttons
    this.createSideButtons(width, height);

    // Subtle, non-blocking portrait hint banner for touch smartphones in browser
    this.rotateHintBanner = this.add.container(width / 2, 18).setDepth(30).setVisible(false);
    this.rotateHintBg = this.add.graphics();
    this.rotateHintText = this.add
      .text(0, 0, UI_STRINGS.LOBBY.ROTATE_LANDSCAPE_HINT, {
        fontFamily: "Arial",
        fontSize: "12px",
        color: "#f8fafc",
        resolution: ViewportManager.getTextResolution(),
      })
      .setOrigin(0.5);
    this.rotateHintBanner.add([this.rotateHintBg, this.rotateHintText]);

    // Handle screen resize and initial responsive layout
    this.scale.on("resize", this.resize, this);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      this.scale.off("resize", this.resize, this);
      this.rotateHintBanner?.destroy();
    });
    this.resize({ width, height });
  }

  private adjustBackgroundSize() {
    const width = this.scale.width;
    const height = this.scale.height;

    // Scale background to cover viewport perfectly
    const scaleX = width / this.background.width;
    const scaleY = height / this.background.height;
    const scale = Math.max(scaleX, scaleY);
    this.background.setScale(scale);
  }

  private createImageButtons(width: number, height: number) {
    // Clear previous elements
    this.buttons.forEach((b) => {
      b.destroy();
    });
    this.buttons = [];

    const buttonData = [
      {
        id: "deck_catacombs",
        imageKey: "btn_catacombs_img",
        labelText: "Deck Catacombs",
        enabled: DECK_EDITOR_ENABLED,
        comingSoon: !DECK_EDITOR_ENABLED,
        action: () => {
          if (DECK_EDITOR_ENABLED) {
            // Load intermediate scene instead of directly to Deck Editor
            this.scene.start("DeckCatacombsScene");
          } else {
            this.soundManager.playSound("FORTRESS_IMPACT"); // locked / denied sound
            this.cameraShakeButton("deck_catacombs");
          }
        },
      },
      {
        id: "coliseum",
        imageKey: "btn_coliseum_img",
        labelText: "Stadium",
        enabled: true,
        comingSoon: false,
        action: () => {
          this.scene.start("LobbyScene");
        },
      },
    ];

    // Horizontal layout settings: adapt tile height/width on low mobile browser landscape so labels stay visible
    const isNarrowPortrait = height > width && width < 600;
    const isLowLandscape = width > height && height < 500;

    let targetWidth = isNarrowPortrait ? width * 0.38 : width * 0.35;
    if (isLowLandscape) {
      const sampleImg = this.textures.get("btn_coliseum_img")?.getSourceImage?.() as
        | { width?: number; height?: number }
        | undefined;
      const aspectRatio =
        sampleImg?.width && sampleImg?.height ? sampleImg.height / sampleImg.width : 1;
      const maxTileHeight = height * 0.46;
      targetWidth = Math.min(width * 0.32, maxTileHeight / aspectRatio);
    }

    const gap = isNarrowPortrait ? width * 0.08 : isLowLandscape ? width * 0.1 : width * 0.12;
    const leftX = width / 2 - targetWidth / 2 - gap / 2;
    const rightX = width / 2 + targetWidth / 2 + gap / 2;
    const centerY = isLowLandscape ? height * 0.48 : height * 0.55;

    buttonData.forEach((data, index) => {
      const posX = index === 0 ? leftX : rightX;
      
      const tile = new MenuTile(this, posX, centerY, data, targetWidth);
      this.buttons.push(tile);
    });
  }

  private cameraShakeButton(buttonId: string) {
    const btn = this.buttons.find(
      (b) => b.container.getData("id") === buttonId,
    );

    if (btn) {
      const originalX = btn.container.x;
      this.tweens.add({
        targets: btn.container,
        x: { from: originalX - 6, to: originalX + 6 },
        duration: 50,
        yoyo: true,
        repeat: 3,
        onComplete: () => {
          btn.container.x = originalX;
        },
      });
    }
  }

  private createSideButtons(width: number, height: number) {
    if (this.settingsButton) this.settingsButton.destroy();
    if (this.helpButton) this.helpButton.destroy();

    this.settingsButton = new SidebarButton(
      this,
      "button_settings",
      height * 0.18,
      true, // Right side
      () => {
        this.soundManager.playSound("UI_TOGGLE");
        this.scene.pause();
        this.scene.launch("SettingsDialogScene", { parentScene: "HubScene" });
      }
    );

    this.helpButton = new SidebarButton(
      this,
      "button_help",
      height * 0.7,
      false, // Left side
      () => {
        this.soundManager.playSound("UI_TOGGLE");
        console.log("[DEBUG] Help Button clicked");
      }
    );
  }

  resize(gameSize: { width: number; height: number }) {
    const width = gameSize.width;
    const height = gameSize.height;
    const isNarrowPortrait = height > width && width < 600;
    const isLowLandscape = width > height && height < 500;

    this.adjustBackgroundSize();

    // Reposition and scale title text (preventing clipping in narrow portrait & low mobile landscape)
    if (this.titleText) {
      this.titleText.setPosition(width / 2, height * (isLowLandscape ? 0.11 : 0.1));
      const titleFontSize = isNarrowPortrait
        ? Math.max(28, Math.min(48, width * 0.11))
        : isLowLandscape
          ? Math.max(24, Math.min(44, height * 0.12))
          : Math.max(32, Math.min(80, height * 0.1));
      this.titleText.setFontSize(titleFontSize);
      if (isNarrowPortrait) {
        const measuredWidth = this.titleText.width || 0;
        const maxTitleWidth = width * 0.9;
        const titleScale = measuredWidth > maxTitleWidth ? maxTitleWidth / measuredWidth : 1;
        this.titleText.setScale(titleScale);
      } else {
        this.titleText.setScale(1);
      }
    }

    this.createImageButtons(width, height);

    const showRotateHint = ViewportManager.shouldShowRotateHint(width, height);
    if (this.rotateHintBanner) {
      this.rotateHintBanner.setVisible(showRotateHint);
      if (showRotateHint) {
        const pillWidth = Math.min(
          width - 20,
          Math.max(240, (this.rotateHintText?.width || 250) + 24),
        );
        const pillHeight = 26;
        this.rotateHintBg?.clear();
        this.rotateHintBg?.fillStyle(0x0f172a, 0.88);
        this.rotateHintBg?.fillRoundedRect(-pillWidth / 2, -pillHeight / 2, pillWidth, pillHeight, 8);
        this.rotateHintBg?.lineStyle(1, 0xd4af37, 0.85);
        this.rotateHintBg?.strokeRoundedRect(-pillWidth / 2, -pillHeight / 2, pillWidth, pillHeight, 8);
        this.rotateHintBanner.setPosition(width / 2, Math.max(18, height * 0.025));
      }
    }

    if (this.settingsButton) this.settingsButton.resize(width, height * 0.18);
    if (this.helpButton) this.helpButton.resize(width, height * 0.7);
  }
}

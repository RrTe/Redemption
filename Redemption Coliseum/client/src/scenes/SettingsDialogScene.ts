import Phaser from "phaser";
import { SettingsManager } from "../managers/SettingsManager";
import { SoundManager } from "../managers/SoundManager";
import { TooltipManager } from "../ui/managers/TooltipManager";
import { UI_STRINGS } from "../constants/uiStrings";
import {
  BOT_SPEED_PRESETS,
  DEFAULT_BOT_SPEED,
  type BotSpeedKey,
} from "../../../shared/botConstants";

// Ordered left-to-right from slowest to fastest so golden fill grows with speed.
const BOT_SPEED_STEPS: readonly BotSpeedKey[] = ["slow", "normal", "fast"];

// ✨ NEU: Angepasste Farbpalette
const COLOR_ACTIVE = 0xebce4c; // ✨ NEU: Satteres Gold/Gelb wie gewünscht
const COLOR_INACTIVE = 0xbf7d41; // Helles Braun/Orange
const COLOR_KNOB = 0xf5e6c4; // Pergament (für Knöpfe)

// ✨ NEU: Zentrale Layout-Konstanten für einfache Anpassungen
const LAYOUT = {
  START_Y: -160,
  GAP_Y: 80,
  SLIDER_WIDTH: 200,
  SLIDER_HEIGHT: 12,
  TOGGLE_WIDTH: 60,
  TOGGLE_HEIGHT: 24,
};

// ✨ NEU: Zentrale Stil-Konstanten
const STYLE = {
  ICON_FONT_SIZE: "28px",
  ICON_COLOR: "#26140c", // ✨ NEU: Viel dunkleres Braun (fast Schwarz) für besseren Kontrast
  ICON_SHADOW_COLOR: "rgba(0,0,0,0.6)", // ✨ NEU: Stärkerer Schatten
};

/**
 * Eine modale Szene für die Spieleinstellungen.
 * Design: Schriftrolle, Icons statt Text, Slide-In Animation.
 */
export class SettingsDialogScene extends Phaser.Scene {
  private settingsManager!: SettingsManager;
  private soundManager!: SoundManager;
  private container!: Phaser.GameObjects.Container;
  private backgroundOverlay!: Phaser.GameObjects.Rectangle;
  private parentSceneKey: string = "CardGame"; // ✨ NEU: Standard-Elternszene
  private isBotMatch: boolean = false;
  private isArenaMode: boolean = false;
  private onBotSpeedChange?: (speed: BotSpeedKey) => void;

  constructor() {
    super("SettingsDialogScene");
  }

  init(data?: {
    parentScene?: string;
    isBotMatch?: boolean;
    isArenaMode?: boolean;
    onBotSpeedChange?: (speed: BotSpeedKey) => void;
  }) {
    if (data?.parentScene) {
      this.parentSceneKey = data.parentScene;
    }
    this.isBotMatch = Boolean(data?.isBotMatch);
    this.isArenaMode = Boolean(data?.isArenaMode);
    this.onBotSpeedChange = data?.onBotSpeedChange;
    // Zugriff auf den globalen SettingsManager via Registry (wurde in CardGameScene gesetzt)
    this.settingsManager = this.registry.get(
      "settingsManager",
    ) as SettingsManager;
    this.soundManager = this.registry.get("soundManager") as SoundManager;
  }

  preload() {
    this.load.image("icon_handcards", "assets/ui/icons/cardfan_small.png");
  }

  create() {
    TooltipManager.hide();
    const width = this.scale.width;
    const height = this.scale.height;

    // 1. Abdunkeln des Hintergrunds (Overlay)
    this.backgroundOverlay = this.add
      .rectangle(0, 0, width, height, 0x000000, 0)
      .setOrigin(0)
      .setInteractive(); // Blockiert Klicks auf das Spiel darunter

    // Fade-In für das Overlay
    this.tweens.add({
      targets: this.backgroundOverlay,
      fillAlpha: 0.6,
      duration: 300,
    });

    // 2. Container für den Dialog (für die Slide-In Animation)
    this.container = this.add.container(width + 400, height / 2); // Startet außerhalb rechts

    // --- Schriftrollen-Optik ---
    /*
    const scrollWidth = 350;
    const scrollHeight = 500;
    const paperColor = 0xf5e6c4; // Pergament-Farbe
    const woodColor = 0x5c3a21; // Holz-Farbe für die Rollen

    const scrollGraphics = this.add.graphics();

    // Papier (Körper)
    scrollGraphics.fillStyle(paperColor, 0.95); // Leicht transparent
    scrollGraphics.fillRoundedRect(
      -scrollWidth / 2,
      -scrollHeight / 2,
      scrollWidth,
      scrollHeight,
      10
    );

    // Papier (Schatten/Tiefe am Rand)
    scrollGraphics.lineStyle(4, 0xdcbfa6, 0.5);
    scrollGraphics.strokeRoundedRect(
      -scrollWidth / 2,
      -scrollHeight / 2,
      scrollWidth,
      scrollHeight,
      10
    );

    // Holzrollen (Oben und Unten) - stilisiert
    scrollGraphics.fillStyle(woodColor, 1);
    // Oben
    scrollGraphics.fillRoundedRect(
      -scrollWidth / 2 - 20,
      -scrollHeight / 2 - 25,
      scrollWidth + 40,
      30,
      15
    );
    // Unten
    scrollGraphics.fillRoundedRect(
      -scrollWidth / 2 - 20,
      scrollHeight / 2 - 5,
      scrollWidth + 40,
      30,
      15
    );

    // Goldene Verzierungen an den Rollenenden
    scrollGraphics.fillStyle(0xffd700, 1);
    scrollGraphics.fillCircle(-scrollWidth / 2 - 15, -scrollHeight / 2 - 10, 8);
    scrollGraphics.fillCircle(scrollWidth / 2 + 15, -scrollHeight / 2 - 10, 8);
    scrollGraphics.fillCircle(-scrollWidth / 2 - 15, scrollHeight / 2 + 10, 8);
    scrollGraphics.fillCircle(scrollWidth / 2 + 15, scrollHeight / 2 + 10, 8);

    this.container.add(scrollGraphics);
    */

    // --- Schriftrollen-Optik (Bild) ---
    const showBotSpeed = this.isBotMatch && !this.isArenaMode;
    const scrollBg = this.add.image(0, 0, "scroll_bg");
    scrollBg.setDisplaySize(
      scrollBg.width * 1.3,
      scrollBg.height + (showBotSpeed ? 130 : 60),
    );
    this.container.add(scrollBg);

    const scrollHeight = scrollBg.displayHeight; // Für die Positionierung der Elemente nutzen
    const scrollWidth = scrollBg.displayWidth;

    // ✨ NEU: Auf Mobile-Screens (Landscape) herunterskalieren, wenn es zu groß ist
    const availableHeight = height * 0.9;
    if (scrollHeight > availableHeight) {
      const scaleFactor = availableHeight / scrollHeight;
      this.container.setScale(scaleFactor);
    }

    // --- Inhalt ---

    // Titel (Optional, falls Icons nicht reichen)
    // const title = this.add.text(0, -scrollHeight/2 + 40, "SETTINGS", { font: "bold 24px Arial", color: "#5c3a21" }).setOrigin(0.5);
    // this.container.add(title);

    let currentY = showBotSpeed ? LAYOUT.START_Y - 30 : LAYOUT.START_Y;
    const gapY = LAYOUT.GAP_Y;

    // TIPP: Hiermit kannst du alle Regler und Schalter zusammen nach links (Minus-Wert) 
    // oder rechts (Plus-Wert) verschieben, um die Ränder der Rolle perfekt auszutarieren.
    const globalOffsetX = 20;

    // 2. Music Volume
    this.createSlider(
      globalOffsetX,
      currentY,
      "🎵",
      "musicVolume",
      UI_STRINGS.SETTINGS.MUSIC_TOOLTIP,
    );
    currentY += gapY;

    // 3. SFX Volume
    this.createSlider(
      globalOffsetX,
      currentY,
      "🔊",
      "sfxVolume",
      UI_STRINGS.SETTINGS.SFX_TOOLTIP,
    );
    currentY += gapY;

    // 4. Bot Action Speed (Standard Mode vs Bot only)
    if (showBotSpeed) {
      this.createBotSpeedSlider(globalOffsetX, currentY);
      currentY += gapY;
    }

    // --- 2-Spalten Layout für Toggles ---
    const leftColX = -80 + globalOffsetX;
    const rightColX = 80 + globalOffsetX;
    let toggleY = currentY;

    // Reihe 1 (Sterne und Kompass)
    this.createToggle(
      leftColX,
      toggleY,
      "✨",
      "animationsEnabled",
      false,
      UI_STRINGS.SETTINGS.ANIMATIONS_TOOLTIP,
    );
    this.createToggle(
      rightColX,
      toggleY,
      "🧭",
      "inGameSupportEnabled",
      false,
      UI_STRINGS.SETTINGS.SUPPORT_TOOLTIP,
    );
    toggleY += gapY;

    // Reihe 2 (Landschaft und Fächer)
    this.createToggle(
      leftColX,
      toggleY,
      "🌄",
      "backgroundEffectsEnabled",
      false,
      UI_STRINGS.SETTINGS.BACKGROUND_TOOLTIP,
    );
    this.createToggle(
      rightColX,
      toggleY,
      "icon_handcards",
      "handCardsFanned",
      true,
      UI_STRINGS.SETTINGS.HAND_FAN_TOOLTIP,
    );

    // 5. Close Button (Unten)
    // TIPP: Hier kannst du die vertikale Position des roten X einstellen! 
    // Wir nehmen den Y-Wert der letzten Schalterreihe (toggleY), rechnen einen Standardabstand (gapY) dazu
    // und korrigieren ihn dann nach oben oder unten (z.B. +10 schiebt es weiter nach unten).
    const closeBtnY = toggleY + gapY + 25;
    const closeBtn = this.add
      .text(0, closeBtnY, "✖", {
        fontSize: "40px",
        color: "#8b0000",
        fontStyle: "bold",
      })
      .setOrigin(0.5)
      .setInteractive({ useHandCursor: true });

    this.attachTooltip(closeBtn, () => UI_STRINGS.SETTINGS.CLOSE_TOOLTIP);
    closeBtn.on("pointerdown", () => {
      this.soundManager.playSound("MENU_SELECT");
      this.close();
    });
    this.container.add(closeBtn);

    // --- Slide-In Animation ---
    // Zielposition: Rechtsbündig unter dem Button (ungefähr)
    // Wir zentrieren es vertikal, aber schieben es nach rechts.
    const targetX = width - (scrollWidth * this.container.scale) / 2 - 50 * this.container.scale;

    this.tweens.add({
      targets: this.container,
      x: targetX,
      duration: 400,
      ease: "Back.Out",
    });
  }

  private attachTooltip(
    target: Phaser.GameObjects.GameObject & {
      getBounds: () => Phaser.Geom.Rectangle;
      on: (...args: any[]) => any;
      input?: any;
      setInteractive: (...args: any[]) => any;
    },
    getText: () => string,
  ) {
    if (!target.input) {
      target.setInteractive({ useHandCursor: true });
    }
    target.on("pointerover", () => {
      const bounds = target.getBounds();
      TooltipManager.show(
        bounds.centerX,
        bounds.top,
        getText(),
        "top",
        bounds.height,
      );
    });
    target.on("pointerout", () => {
      TooltipManager.hide();
    });
  }

  /**
   * Erstellt einen 3-stufigen goldenen Slider für die Bot-Geschwindigkeit (Slow / Normal / Fast).
   */
  private createBotSpeedSlider(x: number, y: number) {
    const width = LAYOUT.SLIDER_WIDTH;
    const iconX = x - width / 2 - 40;
    const sliderX = x - width / 2;
    const height = LAYOUT.SLIDER_HEIGHT;

    const icon = this.add
      .text(iconX, y, "🤖", {
        fontSize: STYLE.ICON_FONT_SIZE,
        color: STYLE.ICON_COLOR,
      })
      .setOrigin(0.5)
      .setShadow(2, 2, STYLE.ICON_SHADOW_COLOR, 2);
    this.container.add(icon);

    const track = this.add.graphics();
    track.fillStyle(0x000000, 0.4);
    track.fillRoundedRect(
      sliderX + 3,
      y - height / 2 + 3,
      width,
      height,
      height / 2,
    );
    track.fillStyle(COLOR_INACTIVE, 1);
    track.fillRoundedRect(sliderX, y - height / 2, width, height, height / 2);
    this.container.add(track);

    const fill = this.add.graphics();
    this.container.add(fill);

    // Tick markers for the 3 discrete levels (Slow / Normal / Fast)
    const ticks = this.add.graphics();
    ticks.fillStyle(0x26140c, 0.45);
    for (let i = 0; i < BOT_SPEED_STEPS.length; i++) {
      const tickX = sliderX + (i / (BOT_SPEED_STEPS.length - 1)) * width;
      ticks.fillCircle(tickX, y, 3);
    }
    this.container.add(ticks);

    const levelLabel = this.add
      .text(sliderX + width / 2, y + 20, "", {
        fontSize: "13px",
        fontStyle: "bold",
        color: STYLE.ICON_COLOR,
      })
      .setOrigin(0.5);
    this.container.add(levelLabel);

    const handle = this.add.container(sliderX, y);
    const handleShadow = this.add.circle(3, 3, 10, 0x000000, 0.4);
    const handleKnob = this.add.circle(0, 0, 10, COLOR_KNOB);
    handleKnob.setStrokeStyle(1, 0x8b6b00);
    const handleHighlight = this.add.circle(-3, -3, 3, 0xffffff, 0.5);
    handle.add([handleShadow, handleKnob, handleHighlight]);
    handleKnob.setInteractive({ draggable: true, useHandCursor: true });
    this.container.add(handle);

    const hitTrack = this.add
      .rectangle(sliderX + width / 2, y, width + 16, 26, 0x000000, 0)
      .setInteractive({ useHandCursor: true });
    this.container.add(hitTrack);
    this.container.bringToTop(handle);

    let currentSpeed: BotSpeedKey = this.settingsManager.get("botSpeed") || DEFAULT_BOT_SPEED;
    if (!BOT_SPEED_STEPS.includes(currentSpeed)) currentSpeed = DEFAULT_BOT_SPEED;

    const getTooltipText = () => {
      const lbl = UI_STRINGS.SETTINGS.BOT_SPEED_LEVELS[currentSpeed];
      const sec = (BOT_SPEED_PRESETS[currentSpeed] / 1000).toFixed(1);
      return UI_STRINGS.SETTINGS.BOT_SPEED_TOOLTIP(lbl, sec);
    };

    const updateVisuals = (speed: BotSpeedKey) => {
      const idx = Math.max(0, BOT_SPEED_STEPS.indexOf(speed));
      const ratio = idx / (BOT_SPEED_STEPS.length - 1);
      handle.x = sliderX + ratio * width;
      fill.clear();
      fill.fillStyle(COLOR_ACTIVE, 1);
      if (ratio > 0) {
        fill.fillRoundedRect(
          sliderX,
          y - height / 2,
          Math.max(height, ratio * width),
          height,
          height / 2,
        );
      }
      levelLabel.setText(UI_STRINGS.SETTINGS.BOT_SPEED_LEVELS[speed]);
    };

    const applyByRatio = (rawRatio: number) => {
      const clamped = Phaser.Math.Clamp(rawRatio, 0, 1);
      const stepIdx = Math.round(clamped * (BOT_SPEED_STEPS.length - 1));
      const nextSpeed = BOT_SPEED_STEPS[stepIdx];
      if (nextSpeed === currentSpeed) {
        updateVisuals(currentSpeed);
        return;
      }
      currentSpeed = nextSpeed;
      updateVisuals(currentSpeed);
      this.updateSetting("botSpeed", currentSpeed);
      this.onBotSpeedChange?.(currentSpeed);
      this.soundManager.playSound("UI_TOGGLE");
    };

    updateVisuals(currentSpeed);
    this.attachTooltip(icon, getTooltipText);
    this.attachTooltip(handleKnob, getTooltipText);
    this.attachTooltip(hitTrack, getTooltipText);
    this.attachTooltip(levelLabel, getTooltipText);

    handleKnob.on("drag", (_pointer: any, dragX: number) => {
      applyByRatio((dragX - sliderX) / width);
    });
    hitTrack.on("pointerdown", (pointer: Phaser.Input.Pointer) => {
      const localPoint = this.container.getLocalPoint(pointer.x, pointer.y);
      applyByRatio((localPoint.x - sliderX) / width);
    });
  }

  /**
   * Erstellt einen Slider mit Icon.
   */
  private createSlider(
    x: number,
    y: number,
    iconChar: string,
    settingKey: string,
    tooltipText: string,
  ) {
    const width = LAYOUT.SLIDER_WIDTH;
    const iconX = x - width / 2 - 40;
    const sliderX = x - width / 2;
    const height = LAYOUT.SLIDER_HEIGHT;

    // Icon
    const icon = this.add
      .text(iconX, y, iconChar, {
        fontSize: STYLE.ICON_FONT_SIZE,
        color: STYLE.ICON_COLOR,
      })
      .setOrigin(0.5)
      .setShadow(2, 2, STYLE.ICON_SHADOW_COLOR, 2); // ✨ NEU: Schatten für bessere Lesbarkeit
    this.container.add(icon);

    // ✨ NEU: Durchstreich-Linie (Mute)
    const muteLine = this.add.graphics();
    muteLine.lineStyle(4, 0x8b0000); // Dunkelrot
    muteLine.lineBetween(-12, 12, 12, -12);
    muteLine.setPosition(iconX, y);
    muteLine.setVisible(false);
    this.container.add(muteLine);

    // ✨ NEU: Slider Hintergrund (Track) mit Rounded Corners & Schatten
    const track = this.add.graphics();
    // Schatten
    track.fillStyle(0x000000, 0.4); // ✨ NEU: Stärkerer Schatten
    track.fillRoundedRect(
      sliderX + 3,
      y - height / 2 + 3,
      width,
      height,
      height / 2,
    );
    // Hauptspur
    track.fillStyle(COLOR_INACTIVE, 1);
    track.fillRoundedRect(sliderX, y - height / 2, width, height, height / 2);
    this.container.add(track);

    // ✨ NEU: Slider Füllung (Fill) - Dynamisch via Graphics
    const fill = this.add.graphics();
    this.container.add(fill);

    // ✨ NEU: 3D-Griff (Handle) als Container
    const handle = this.add.container(sliderX, y);

    // Schatten des Griffs
    const handleShadow = this.add.circle(3, 3, 10, 0x000000, 0.4); // ✨ NEU: Stärkerer 3D-Effekt
    // Haupt-Knopf
    const handleKnob = this.add.circle(0, 0, 10, COLOR_KNOB);
    handleKnob.setStrokeStyle(1, 0x8b6b00);
    // Glanzlicht (Highlight) für 3D-Effekt
    const handleHighlight = this.add.circle(-3, -3, 3, 0xffffff, 0.5);

    handle.add([handleShadow, handleKnob, handleHighlight]);

    // Interaktionsbereich auf den Knopf legen
    handleKnob.setInteractive({ draggable: true, useHandCursor: true });

    this.container.add(handle);

    // Initialen Wert setzen
    const initialValue = (this.settingsManager as any).get(
      settingKey,
    ) as number; // 0.0 bis 1.0

    // Funktion zum Aktualisieren der Optik
    const updateVisuals = (val: number) => {
      handle.x = sliderX + val * width;

      // Füllung neu zeichnen
      fill.clear();
      fill.fillStyle(COLOR_ACTIVE, 1);
      // Nur zeichnen, wenn Wert > 0, um Grafikfehler bei Radius zu vermeiden
      if (val > 0)
        fill.fillRoundedRect(
          sliderX,
          y - height / 2,
          val * width,
          height,
          height / 2,
        );

      // ✨ NEU: Mute-Logik
      muteLine.setVisible(val === 0);
      icon.setAlpha(val === 0 ? 0.85 : 1); // Icon etwas ausblenden wenn stumm
    };

    updateVisuals(initialValue);
    this.attachTooltip(icon, () => tooltipText);
    this.attachTooltip(handleKnob, () => tooltipText);

    // Drag-Logik
    handleKnob.on("drag", (pointer: any, dragX: number, dragY: number) => {
      // Clamping
      const newX = Phaser.Math.Clamp(dragX, sliderX, sliderX + width);

      // Wert berechnen (0 bis 1)
      const value = (newX - sliderX) / width;

      updateVisuals(value);

      // Setting speichern
      this.updateSetting(settingKey, value);
    });
  }

  /**
   * Erstellt einen Toggle-Switch mit Icon.
   */
  private createToggle(
    x: number,
    y: number,
    iconChar: string,
    settingKey: string,
    isImage: boolean = false,
    tooltipText: string = "",
  ) {
    const toggleWidth = LAYOUT.TOGGLE_WIDTH;
    const iconX = x - toggleWidth / 2 - 35;
    const toggleX = x - toggleWidth / 2;
    const height = LAYOUT.TOGGLE_HEIGHT;

    // Icon
    let icon;
    if (isImage) {
      icon = this.add.image(iconX, y, iconChar).setOrigin(0.5);
      // ✨ FIX: Icon deutlich größer skalieren (zuvor 30, jetzt 55)
      const scale = 55 / Math.max(icon.width, icon.height);
      icon.setScale(scale);
    } else {
      icon = this.add
        .text(iconX, y, iconChar, {
          fontSize: STYLE.ICON_FONT_SIZE,
          color: STYLE.ICON_COLOR,
        })
        .setOrigin(0.5)
        .setShadow(2, 2, STYLE.ICON_SHADOW_COLOR, 2); // ✨ NEU: Schatten
    }
    this.container.add(icon);

    // ✨ NEU: Toggle Hintergrund (Graphics für Rounded Corners)
    const toggleBg = this.add.graphics();
    // Hit-Area für Klicks (unsichtbar darüber)
    const hitArea = this.add
      .rectangle(toggleX + toggleWidth / 2, y, toggleWidth, height, 0x000000, 0)
      .setInteractive({ useHandCursor: true });

    this.container.add(toggleBg);
    this.container.add(hitArea);

    // ✨ NEU: 3D-Knopf als Container
    const toggleKnob = this.add.container(toggleX + 12, y);
    const knobShadow = this.add.circle(3, 3, 10, 0x000000, 0.4); // ✨ NEU: Stärkerer 3D-Effekt
    const knobMain = this.add.circle(0, 0, 10, COLOR_KNOB);
    knobMain.setStrokeStyle(1, 0x8b6b00);
    const knobHighlight = this.add.circle(-3, -3, 3, 0xffffff, 0.5);

    toggleKnob.add([knobShadow, knobMain, knobHighlight]);
    this.container.add(toggleKnob);

    // Status aktualisieren Funktion
    const updateVisuals = (enabled: boolean) => {
      toggleBg.clear();

      // Schatten für Hintergrund
      toggleBg.fillStyle(0x000000, 0.4); // ✨ NEU: Stärkerer Schatten
      toggleBg.fillRoundedRect(
        toggleX + 3,
        y - height / 2 + 3,
        toggleWidth,
        height,
        height / 2,
      );

      if (enabled) {
        // Aktiv Hintergrund
        toggleBg.fillStyle(COLOR_ACTIVE, 1);
        toggleBg.fillRoundedRect(
          toggleX,
          y - height / 2,
          toggleWidth,
          height,
          height / 2,
        );

        this.tweens.add({
          targets: toggleKnob,
          x: toggleX + toggleWidth - 12,
          duration: 100,
        });
        icon.setAlpha(1);
      } else {
        // Inaktiv Hintergrund
        toggleBg.fillStyle(COLOR_INACTIVE, 1);
        toggleBg.fillRoundedRect(
          toggleX,
          y - height / 2,
          toggleWidth,
          height,
          height / 2,
        );

        this.tweens.add({
          targets: toggleKnob,
          x: toggleX + 12,
          duration: 100,
        });
        icon.setAlpha(0.85);
      }
    };

    // Initialen Wert setzen
    let currentValue = (this.settingsManager as any).get(settingKey) as boolean;
    // Sofort setzen ohne Tween beim Start
    if (currentValue) toggleKnob.x = toggleX + toggleWidth - 12;
    else toggleKnob.x = toggleX + 12;
    updateVisuals(currentValue);
    if (tooltipText) {
      this.attachTooltip(icon, () => tooltipText);
      this.attachTooltip(hitArea, () => tooltipText);
    }

    // Klick-Logik
    hitArea.on("pointerdown", () => {
      this.soundManager.playSound("UI_TOGGLE"); // ✨ NEU: Sound abspielen
      currentValue = !currentValue;
      updateVisuals(currentValue);
    if (tooltipText) {
      this.attachTooltip(icon, () => tooltipText);
      this.attachTooltip(hitArea, () => tooltipText);
    }
      this.updateSetting(settingKey, currentValue);
    });
  }

  private updateSetting(key: string, value: any) {
    // ✨ FIX: Saubere API nutzen statt 'any'-Hack
    this.settingsManager.set(key as any, value);

    // ✨ FIX: Benachrichtige die Spielszene bei ALLEN relevanten Änderungen.
    // Das ist notwendig, damit der SoundManager (für laufende Musik) und die Hintergründe (für Effekte) reagieren können.
    if (
      key === "animationsEnabled" ||
      key === "backgroundEffectsEnabled" ||
      key === "handCardsFanned" ||
      key === "inGameSupportEnabled" ||
      key === "musicVolume" ||
      key === "sfxVolume" ||
      key === "botSpeed"
    ) {
      // ✨ FIX: Sende das Event global an das Spiel, damit SoundManager (global) UND Szenen (lokal) es hören können.
      this.game.events.emit("settings-changed");
    }
  }

  private close() {
    TooltipManager.hide();
    // Slide-Out Animation
    this.tweens.add({
      targets: this.container,
      x: this.scale.width + 400,
      duration: 300,
      ease: "Back.In",
      onComplete: () => {
        TooltipManager.hide();
        this.scene.resume(this.parentSceneKey); // ✨ FIX: Dynamische Elternszene fortsetzen
        this.scene.stop(); // Diese Szene beenden
      },
    });

    // Overlay ausblenden
    this.tweens.add({
      targets: this.backgroundOverlay,
      fillAlpha: 0,
      duration: 300,
    });
  }
}

import Phaser from "phaser";
import { DEBUG } from "../../utils/logger";
import type { SettingsManager } from "../../managers/SettingsManager";
import type { CardUI } from "../CardUI";
import { PILE_ZONES } from "../../../../shared/zones";
import { SHADOW_CONFIG } from "./CardPhysicsEffects";
import { AssetManager } from "../managers/AssetManager";
import { CardSetAsideEffect } from "./CardSetAsideEffect";
import { LiquidDistortionPipeline } from "./LiquidDistortionPipeline";
import { TargetBorderEffect } from "./TargetBorderEffect";
import { ShieldBorderEffect } from "./ShieldBorderEffect";

const IMAGE_BASE_URL = "/assets/cards/";
const UNPLAYABLE_DIM_TINT = 0x888888;

/**
 * Steuert die visuellen Effekte einer einzelnen Karte (Glow, Paralyze, Noise).
 * Fungiert als Komponente der CardUI, nicht als globaler Manager.
 */
export class CardVisuals {
  private scene: Phaser.Scene;
  private cardUI: CardUI;

  // Core Visuals
  private cardFrontImage: Phaser.GameObjects.Image | null = null;
  private cardBackImage: Phaser.GameObjects.Image | null = null;
  private currentTint: number | undefined = undefined;
  private background: Phaser.GameObjects.Rectangle;
  private shadow: Phaser.GameObjects.NineSlice;
  private brightnessOverlay: Phaser.GameObjects.Rectangle;

  // Dual Card Badge
  private badgeImage: Phaser.GameObjects.Image | null = null;
  private badgeBg: Phaser.GameObjects.Graphics | null = null;

  // Glow / Spark Effect
  private glowEmitter: Phaser.GameObjects.Particles.ParticleEmitter | null =
    null;

  // Paralyze Effect
  private paralyzeEmitters: Phaser.GameObjects.Particles.ParticleEmitter[] = [];
  private paralyzeMaskGraphics: Phaser.GameObjects.Graphics | null = null;
  private paralyzeMask: Phaser.Display.Masks.GeometryMask | null = null;

  // Noise / Foil Effect
  private noiseGraphics: Phaser.GameObjects.Graphics | null = null;
  private noisePoints: {
    x: number;
    y: number;
    alpha: number;
    speedX: number;
    speedY: number;
    flicker: number;
  }[] = [];

  // Debugging
  private debugGraphics: Phaser.GameObjects.Graphics | null = null;

  // Star, Lost Soul, Hover & Playable Highlight State
  private starHighlightActive: boolean = false;
  private lostSoulHighlightActive: boolean = false;
  private hoverGlowActive: boolean = false;
  private playableHighlightActive: boolean = false;
  private unplayableDimActive: boolean = false;
  private starIcon: Phaser.GameObjects.Image | null = null;
  private starPulseControl: { stop: () => void } | null = null;

  // Chronicle Execution Highlight State
  private chronicleHighlightActive: boolean = false;
  private originalDepthBeforeChronicle: number | null = null;

  // Set Aside Effect
  private setAsideEffect: CardSetAsideEffect;
  private targetBorderEffect: TargetBorderEffect;
  private shieldBorderEffect: ShieldBorderEffect;

  // Negated Effect (static photo-negative PostFX or Canvas tint fallback)
  private isNegatedVisualActive: boolean = false;
  private negateColorMatrixFx: any = null;
  private negateTintApplied: boolean = false;

  constructor(scene: Phaser.Scene, cardUI: CardUI) {
    this.scene = scene;
    this.cardUI = cardUI;
    this.setAsideEffect = new CardSetAsideEffect(scene, cardUI, this);
    this.targetBorderEffect = new TargetBorderEffect(scene, cardUI, cardUI.width || 100, cardUI.height || 140, 8);
    this.shieldBorderEffect = new ShieldBorderEffect(scene, cardUI, cardUI.width || 100, cardUI.height || 140, 8);

    // 1. Schatten (NineSlice) - Ganz nach hinten
    this.shadow = scene.add.nineslice(
      SHADOW_CONFIG.OFFSET_REST,
      SHADOW_CONFIG.OFFSET_REST,
      "drop_shadow",
      undefined,
      cardUI.width + SHADOW_CONFIG.PADDING,
      cardUI.height + SHADOW_CONFIG.PADDING,
      SHADOW_CONFIG.SLICE,
      SHADOW_CONFIG.SLICE,
      SHADOW_CONFIG.SLICE,
      SHADOW_CONFIG.SLICE,
    );
    this.shadow
      .setAlpha(SHADOW_CONFIG.ALPHA_REST)
      .setTint(0x000000)
      .setOrigin(0.5);
    this.cardUI.add(this.shadow);

    // 2. Platzhalter-Hintergrund
    this.background = scene.add.rectangle(
      0,
      0,
      cardUI.width,
      cardUI.height,
      0x222222,
    );
    this.background.setStrokeStyle(2, 0xeeeeee);
    this.cardUI.add(this.background);

    // 3. Brightness Overlay (Additiv)
    this.brightnessOverlay = scene.add.rectangle(
      0,
      0,
      cardUI.width,
      cardUI.height,
      0xffffff,
    );
    this.brightnessOverlay
      .setBlendMode(Phaser.BlendModes.ADD)
      .setVisible(false);
    this.cardUI.add(this.brightnessOverlay);

    if (this.badgeBg) {
      this.badgeBg.setPosition(0, 0);
    }
    if (this.badgeImage) {
      this.badgeImage.setPosition(0, 0);
    }
    this.updateBadgeSize();
  }

  /** ✨ NEU: Skaliert das Badge dynamisch passend zur aktuellen Kartengröße */
  private updateBadgeSize() {
    // Badge sollte nun ca. 55% der Kartenbreite einnehmen (größerer Anteil)
    let targetDiameter = this.cardUI.width * 0.55;

    // Absolutes Minimum für Lesbarkeit auf Handys (minimal kleiner als vorher), und ein höheres Maximum für Desktop-Karten
    targetDiameter = Math.max(22, Math.min(targetDiameter, 120));

    // Unser Graphics-Kreis hat einen festen Radius von 24, also Durchmesser 48.
    const bgScale = targetDiameter / 48;

    if (this.badgeBg) {
      this.badgeBg.setScale(bgScale);
    }

    // Das Icon-Bild soll ca. 75% des Kreises füllen, damit der Rahmen sichtbar bleibt
    if (this.badgeImage) {
      const imgTargetSize = targetDiameter * 0.75;
      this.badgeImage.setDisplaySize(imgTargetSize, imgTargetSize);
      // Den scale resetten, da wir setDisplaySize nutzen
      this.badgeImage.setScale(this.badgeImage.scaleX); // setDisplaySize ändert scale intern, das ist ok
    }
  }

  /** Prüft globale Einstellungen. */
  public areEffectsEnabled(): boolean {
    const settings = this.scene.registry.get(
      "settingsManager",
    ) as SettingsManager;
    return settings ? settings.areAnimationsEnabled() : true;
  }

  /** Orchestriert das Laden der Bilder via AssetManager. */
  public loadImages(assetManager: AssetManager) {
    const { cardData } = this.cardUI;

    // Vorderseite
    const frontKey = `card-${cardData.ImageFile}`;
    const frontUrl = `${IMAGE_BASE_URL}${cardData.ImageFile}.jpg`;
    assetManager.loadCardImage(
      frontKey,
      frontUrl,
      (key) => {
        if (!this.scene || !this.cardUI.active) return;
        this.setFrontImage(key);
        this.finalizeImageSetup();
      },
      this.scene,
    );

    // Rückseite
    const backKey = "card-back";
    const backUrl = `${IMAGE_BASE_URL}cardback.jpg`;
    assetManager.loadCardImage(
      backKey,
      backUrl,
      (key) => {
        if (!this.scene || !this.cardUI.active) return;
        this.setBackImage(key);
        this.finalizeImageSetup();
      },
      this.scene,
    );
  }

  /** Ensures the front image texture is loaded and visible. */
  public ensureFrontImageLoaded(): void {
    const { cardData } = this.cardUI;
    if (!cardData?.ImageFile) return;

    const frontKey = `card-${cardData.ImageFile}`;
    if (this.scene.textures.exists(frontKey)) {
      if (!this.cardFrontImage || this.cardFrontImage.texture.key !== frontKey) {
        this.setFrontImage(frontKey);
        this.finalizeImageSetup();
      }
    } else {
      const assetManager = this.scene.registry.get("assetManager") as AssetManager;
      if (assetManager) {
        this.loadImages(assetManager);
      }
    }
  }

  private finalizeImageSetup() {
    this.cardUI.bringToTop(this.brightnessOverlay);
    // @ts-ignore - Zugriff auf private Komponente für Re-Stacking
    this.cardUI.counterVisuals?.onUpdateSize();
    // ✨ FIX: Nutze den tatsächlichen Sperrstatus der Karte
    this.updateVisibility(
      this.cardUI.isCurrentlyFaceDown(),
      this.cardUI.isLocked,
    );
    this.onUpdateSize();
    this.updateBadge();
    if (this.cardUI.isSetAside) {
      this.applyLiquidShader(true);
    }
    this.updateNegatedEffect(Boolean(this.cardUI.cardData?.isNegated) && !this.cardUI.isCurrentlyFaceDown());
    this.updateProtectedEffect(Boolean(this.cardUI.cardData?.isProtected) && !this.cardUI.isCurrentlyFaceDown());
  }

  /** Setzt das Vorderseiten-Bild nach dem Laden. */
  public setFrontImage(key: string) {
    if (this.cardFrontImage) {
      if (this.negateColorMatrixFx && this.cardFrontImage.postFX?.remove) {
        try {
          this.cardFrontImage.postFX.remove(this.negateColorMatrixFx);
        } catch (_e) {}
      }
      this.negateColorMatrixFx = null;
      this.negateTintApplied = false;
      this.cardFrontImage.destroy();
    }
    this.cardFrontImage = this.scene.add.image(0, 0, key);
    this.cardFrontImage.setDisplaySize(this.cardUI.width, this.cardUI.height);
    this.cardUI.add(this.cardFrontImage);
    this.syncTintState();
  }

  /** Setzt das Rückseiten-Bild nach dem Laden. */
  public setBackImage(key: string) {
    if (this.cardBackImage) this.cardBackImage.destroy();
    this.cardBackImage = this.scene.add.image(0, 0, key);
    this.cardBackImage.setDisplaySize(this.cardUI.width, this.cardUI.height);
    this.cardUI.add(this.cardBackImage);
    this.syncTintState();
  }

  /** Zentrale Steuerung der Sichtbarkeit aller Layer. */
  public updateVisibility(isFaceDown: boolean, isLockedHidden: boolean) {
    const hasFront = !!this.cardFrontImage;
    const hasBack = !!this.cardBackImage;

    // 1. Layer-Sichtbarkeit
    if (this.cardFrontImage) this.cardFrontImage.setVisible(!isFaceDown);
    if (this.cardBackImage) this.cardBackImage.setVisible(isFaceDown);

    // 2. Platzhalter zeigen, wenn das benötigte Bild fehlt
    const currentImageMissing = isFaceDown ? !hasBack : !hasFront;
    this.background.setVisible(currentImageMissing);

    // 3. Container-Sichtbarkeit (Sperre berücksichtigen)
    if (isLockedHidden) {
      this.cardUI.setVisible(false);
      return;
    }

    const shouldBeVisible =
      (this.cardFrontImage?.visible && this.cardFrontImage.active) ||
      (this.cardBackImage?.visible && this.cardBackImage.active) ||
      this.background.visible;

    this.cardUI.setVisible(shouldBeVisible);
    this.updateBadge();
  }

  /** Setzt die Transparenz für Kartenvorder- und Rückseite. */
  public setFrontBackAlpha(alpha: number) {
    this.cardFrontImage?.setAlpha(alpha);
    this.cardBackImage?.setAlpha(alpha);
  }

  /**
   * Applies or removes the static photo-negative effect on the card front image.
   * Uses WebGL `postFX.addColorMatrix()` (grayscale + neutral luminance inversion:
   * `inv = 0.90`, `b = 0.95` with no blue cast) and falls back to `setTint(0x999999)` on Canvas.
   */
  public updateNegatedEffect(isNegated: boolean): void {
    const active = Boolean(isNegated);
    const img = this.cardFrontImage;

    if (!active) {
      if (this.negateColorMatrixFx && img?.postFX?.remove) {
        try {
          img.postFX.remove(this.negateColorMatrixFx);
        } catch (_e) {}
      }
      this.negateColorMatrixFx = null;
      if (this.negateTintApplied) {
        this.negateTintApplied = false;
        if (this.currentTint === undefined) {
          img?.clearTint();
        } else {
          img?.setTint(this.currentTint);
        }
      }
      this.isNegatedVisualActive = false;
      return;
    }

    if (!img) {
      this.isNegatedVisualActive = true;
      return;
    }

    if (this.scene.renderer.type === Phaser.WEBGL && img.postFX?.addColorMatrix) {
      if (!this.negateColorMatrixFx) {
        const cm = img.postFX.addColorMatrix();
        cm.grayscale(1.0, false);
        const inv = 0.90;
        const b = 0.95;
        cm.multiply([
          -inv, 0, 0, b, 0,
          0, -inv, 0, b, 0,
          0, 0, -inv, b, 0,
          0, 0, 0, 1, 0,
        ], true);
        this.negateColorMatrixFx = cm;
      }
      if (this.negateTintApplied) {
        this.negateTintApplied = false;
        if (this.currentTint === undefined) img.clearTint();
        else img.setTint(this.currentTint);
      }
    } else {
      img.setTint(0x999999);
      this.negateTintApplied = true;
    }

    this.isNegatedVisualActive = true;
  }

  /** Wendet den GLSL-Flüssigkeits-Shader auf die Karten-Texturen an oder entfernt ihn. */
  public applyLiquidShader(active: boolean) {
    if (this.scene.renderer.type !== Phaser.WEBGL) return;
    const renderer = this.scene.renderer as Phaser.Renderer.WebGL.WebGLRenderer;
    if (renderer.pipelines && !renderer.pipelines.has("LiquidDistortionPipeline")) {
      renderer.pipelines.addPostPipeline("LiquidDistortionPipeline", LiquidDistortionPipeline);
    }

    if (active && this.areEffectsEnabled()) {
      if (this.cardFrontImage && !this.cardFrontImage.postPipelines.some((p) => p.name === "LiquidDistortionPipeline")) {
        this.cardFrontImage.setPostPipeline("LiquidDistortionPipeline");
      }
      if (this.cardBackImage && !this.cardBackImage.postPipelines.some((p) => p.name === "LiquidDistortionPipeline")) {
        this.cardBackImage.setPostPipeline("LiquidDistortionPipeline");
      }
    } else {
      this.cardFrontImage?.removePostPipeline("LiquidDistortionPipeline");
      this.cardBackImage?.removePostPipeline("LiquidDistortionPipeline");
    }
  }

  /** Wendet Tint auf die Bilder an. */
  public setTint(color: number | undefined) {
    this.currentTint = color;
    this.syncTintState();
  }

  /**
   * Synchronizes the effective tint on front/back images across explicit tint,
   * negated Canvas fallback, and Standard-Mode non-playable gray dim tint.
   * Uses `setTint` / `clearTint` (never `setAlpha`) so cards stay fully opaque.
   */
  private syncTintState(): void {
    const shouldApplyUnplayableDim =
      this.unplayableDimActive &&
      !this.hoverGlowActive &&
      !this.playableHighlightActive &&
      !this.starHighlightActive &&
      !this.lostSoulHighlightActive &&
      !this.chronicleHighlightActive;

    if (this.currentTint !== undefined) {
      this.cardFrontImage?.setTint(this.currentTint);
      this.cardBackImage?.setTint(this.currentTint);
      return;
    }

    if (shouldApplyUnplayableDim) {
      this.cardFrontImage?.setTint(UNPLAYABLE_DIM_TINT);
      this.cardBackImage?.setTint(UNPLAYABLE_DIM_TINT);
      return;
    }

    if (this.negateTintApplied) {
      this.cardFrontImage?.setTint(0x999999);
    } else {
      this.cardFrontImage?.clearTint();
    }
    this.cardBackImage?.clearTint();
  }

  /** Steuert den Helligkeitseffekt. */
  public applyBrightnessEffect(
    isLight: boolean,
    alpha: number,
    tintColor?: number,
  ) {
    if (isLight) {
      this.setTint(undefined);
      this.brightnessOverlay.setVisible(true).setAlpha(alpha);
    } else if (tintColor !== undefined) {
      this.brightnessOverlay.setVisible(false);
      this.setTint(tintColor);
    }
  }

  // Hilfsmethode für das Badge-Icon
  private getIconForType(typeStr: string): string {
    if (!typeStr) return "";

    const typeUpper = typeStr.toUpperCase();
    if (typeUpper.includes("HERO")) return "Hero";
    if (typeUpper.includes("EVIL CHARACTER") || typeUpper === "EC") return "EC";
    if (typeUpper.includes("GOOD ENHANCEMENT") || typeUpper === "GE") return "GE";
    if (typeUpper.includes("EVIL ENHANCEMENT") || typeUpper === "EE") return "EE";
    if (typeUpper.includes("COVENANT")) return "Cov";
    if (typeUpper.includes("CURSE")) return "Curse";
    if (typeUpper.includes("ARTIFACT")) return "Art";
    if (typeUpper.includes("SITE")) return "Site";
    if (typeUpper.includes("GOOD DOMINANT")) return "GoodDom";
    if (typeUpper.includes("EVIL DOMINANT")) return "EvilDom";
    if (typeUpper.includes("GOOD FORTRESS") || typeUpper === "GOOD FORT") return "GoodFort";
    if (typeUpper.includes("EVIL FORTRESS") || typeUpper === "EVIL FORT") return "EvilFort";

    return "";
  }

  public syncBadgeRotation() {
    // ✨ FIX: Wenn der Container (cardUI) gedreht wird, 
    // drehen wir das Badge exakt entgegengesetzt, sodass es immer aufrecht bleibt!
    if (this.badgeBg) {
      this.badgeBg.setRotation(-this.cardUI.rotation);
    }
    if (this.badgeImage) {
      this.badgeImage.setRotation(-this.cardUI.rotation);
    }
  }

  public updateBadge() {
    const { cardData } = this.cardUI;
    const isDualType = Boolean(cardData.inGameType && cardData.inGameType !== cardData.Type);
    const isDualAlignment = Boolean(
      cardData.inGameAlignment && (
        (Array.isArray(cardData.Alignment) && cardData.Alignment.length > 1) ||
        (typeof cardData.Alignment === "string" && cardData.Alignment.includes("/"))
      )
    );
    const isDualCard = isDualType || isDualAlignment;

    if (isDualCard && !this.cardUI.isCurrentlyFaceDown()) {
      const effectiveType = cardData.inGameType || cardData.Type;
      const typeForLookup = (effectiveType === "Dominant" || effectiveType === "Fortress") && cardData.inGameAlignment
        ? `${cardData.inGameAlignment} ${effectiveType}`
        : effectiveType;
      const iconId = this.getIconForType(typeForLookup);
      if (iconId) {
        const textureKey = `${iconId}_small`;
        if (this.scene.textures.exists(textureKey)) {
          if (!this.badgeBg) {
            this.badgeBg = this.scene.add.graphics();
            // Zeichne einen runden Hintergrund (Farbe wie DeckEditor Buttonbars)
            this.badgeBg.fillStyle(0x1a1a2e, 0.9);
            this.badgeBg.fillCircle(0, 0, 24);
            this.badgeBg.lineStyle(2, 0x444466, 0.8);
            this.badgeBg.strokeCircle(0, 0, 24);

            this.badgeBg.setPosition(0, 0);
            this.cardUI.add(this.badgeBg);
          }

          if (!this.badgeImage) {
            this.badgeImage = this.scene.add.image(0, 0, textureKey);
            this.badgeImage.setOrigin(0.5);
            // ✨ Badge skalieren, passend zum Kreis (deutlich größer)
            this.badgeImage.setScale(1.8);
            this.cardUI.add(this.badgeImage);
          } else {
            this.badgeImage.setTexture(textureKey);
          }

          // Stelle sicher, dass Hintergrund und dann das Bild oben liegen
          this.cardUI.bringToTop(this.badgeBg);
          this.cardUI.bringToTop(this.badgeImage);

          // Badge-Größe initial an die aktuelle Kartengröße anpassen und aufrecht ausrichten
          this.updateBadgeSize();
          this.syncBadgeRotation();
          return;
        }
      }
    }

    if (this.badgeBg) {
      this.badgeBg.destroy();
      this.badgeBg = null;
    }
    if (this.badgeImage) {
      this.badgeImage.destroy();
      this.badgeImage = null;
    }
  }

  /** Aktualisiert den Schattenzustand. */
  public updateShadowState(offset: number, alpha: number, scale: number) {
    const rad = -this.cardUI.rotation;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    this.shadow.setPosition(
      offset * cos - offset * sin,
      offset * sin + offset * cos,
    );
    this.shadow.setAlpha(alpha).setScale(scale);
  }

  /** Setzt Drag-Effekte zurück. */
  public resetEffects() {
    this.brightnessOverlay.setVisible(false);
    this.setTint(undefined);
  }

  /** Startet den Glow-Effekt (z.B. bei Mouseover, Auswahl oder Radial-Menü). */
  public startGlow(ignoreZoneCheck: boolean = false) {
    if (!ignoreZoneCheck && PILE_ZONES.includes(this.cardUI.currentZone))
      return;
    this.hoverGlowActive = true;
    this.syncTintState();
    if (!this.areEffectsEnabled()) return;
    if (this.starHighlightActive || this.lostSoulHighlightActive || this.chronicleHighlightActive) return;
    this.updateGlowZone(true, true);
  }

  /** Stoppt den Hover-/Auswahl-Glow und stellt ggf. den blauen Spielbarkeits-Rand wieder her. */
  public stopGlow() {
    this.hoverGlowActive = false;
    this.syncTintState();
    if (this.starHighlightActive || this.lostSoulHighlightActive || this.chronicleHighlightActive) return;
    this.syncGlowEmitter();
  }

  /**
   * Toggles the Standard-Mode playable card blue flame highlight.
   * Respects higher-priority highlights (Chronicle, Star, Lost Soul, Hover/Selection gold glow).
   *
   * @param isActive Whether the card currently has an allowed action.
   */
  public updatePlayableHighlight(isActive: boolean): void {
    if (this.playableHighlightActive === isActive) return;
    this.playableHighlightActive = isActive;
    this.syncTintState();

    if (
      this.chronicleHighlightActive ||
      this.starHighlightActive ||
      this.lostSoulHighlightActive ||
      this.hoverGlowActive
    ) {
      return;
    }

    this.syncGlowEmitter();
  }

  /**
   * Toggles the subtle gray tint for non-playable own cards in Standard Mode
   * when In-Game Support Highlights are enabled. Automatically cleared while
   * hovered/selected or highlighted by any higher-priority effect.
   *
   * @param isDimmed Whether the non-playable gray tint should be active.
   */
  public updatePlayableDim(isDimmed: boolean): void {
    if (this.unplayableDimActive === isDimmed) return;
    this.unplayableDimActive = isDimmed;
    this.syncTintState();
  }

  /**
   * Re-synchronizes the particle glow emitter against all active highlight states
   * and current animation settings (used on settings changes and highlight release).
   */
  public syncGlowEmitter(): void {
    const hasAnyHighlight =
      this.chronicleHighlightActive ||
      this.starHighlightActive ||
      this.lostSoulHighlightActive ||
      this.hoverGlowActive ||
      this.playableHighlightActive;

    if (hasAnyHighlight && this.areEffectsEnabled()) {
      this.updateGlowZone(true, true);
    } else if (this.glowEmitter) {
      this.glowEmitter.stop();
      this.glowEmitter.setVisible(false);
    }
  }

  /** ✨ NEU: Schaltet das Star-Highlight (Flammenrand + Star Icon) ein oder aus. */
  public updateStarHighlight(isActive: boolean) {
    if (this.starHighlightActive === isActive) return;
    this.starHighlightActive = isActive;
    this.syncTintState();

    if (isActive) {
      // 1. Spezieller Flammenrand
      // Blautöne für Star Cards (CFEAFF als Hauptfarbe, gemischt mit etwas dunkleren Blautönen)
      const blueTint = [0xCFEAFF, 0x87CEFA, 0x1E90FF, 0x7DC5F5];
      this.updateGlowZone(true, true, blueTint);

      // 2. Star Icon
      if (!this.starIcon) {
        // Nutzt das offizielle Star.png Icon aus den Filtern
        const textureKey = this.scene.textures.exists("star_symbol") ? "star_symbol" : "spark";
        
        this.starIcon = this.scene.add.image(0, 0, textureKey);
        this.starIcon.setDepth(100);
        
        // Da das Originalicon recht groß ist, skalieren wir es runter. Auf Handys noch etwas kleiner.
        const isSmallScreen = this.scene.scale.width < 1024;
        const baseScale = isSmallScreen ? 0.15 : 0.25;
        this.starIcon.setData("baseScale", baseScale);
        this.starIcon.setScale(baseScale);
        
        // Exakte Berechnung des Abstands: Obere Kante - gewünschter Abstand - halbe Icon-Höhe
        const topEdge = -this.cardUI.height / 2;
        const gap = this.cardUI.height * 0.15; // 15% der Kartenhöhe als sauberer Abstand
        const iconRadius = (this.starIcon.height * baseScale) / 2;
        this.starIcon.setY(topEdge - gap - iconRadius);
        
        this.cardUI.add(this.starIcon);
      }
      this.starIcon.setVisible(true);

      // 3. Pulse Animation (nutzt den AnimationManager)
      const animManager = this.scene.registry.get("animationManager");
      if (animManager) {
        this.starPulseControl = animManager.startPulseAnimation(this.scene, this.starIcon);
      }
    } else {
      // Ausschalten
      if (this.starPulseControl) {
        this.starPulseControl.stop();
        this.starPulseControl = null;
      }
      if (this.starIcon) {
        this.starIcon.setVisible(false);
      }

      this.syncGlowEmitter();
    }
  }

  /** ✨ NEU: Schaltet das Lost Soul Highlight (Flammenrand + Pulse, ohne Stern) ein oder aus. */
  public updateLostSoulHighlight(isActive: boolean) {
    if (this.lostSoulHighlightActive === isActive) return;
    this.lostSoulHighlightActive = isActive;
    this.syncTintState();

    if (isActive) {
      const cyanTint = [0x80E5FF, 0x00C0FF, 0x0080FF, 0x00E5FF];
      this.updateGlowZone(true, true, cyanTint);
    } else {
      this.syncGlowEmitter();
    }
  }

  public getStarIcon(): Phaser.GameObjects.Image | null {
    return this.starIcon;
  }

  /**
   * Activates or deactivates the prominent Chronicle execution highlight.
   *
   * @param {boolean} isActive Whether the card is actively resolving in the chronicle.
   */
  public updateChronicleExecutionHighlight(isActive: boolean): void {
    if (this.chronicleHighlightActive === isActive) return;
    this.chronicleHighlightActive = isActive;
    this.syncTintState();

    if (isActive) {
      if (this.originalDepthBeforeChronicle === null) {
        this.originalDepthBeforeChronicle = this.cardUI.depth;
      }
      this.cardUI.setDepth(this.originalDepthBeforeChronicle + 25);

      // Celestial radiant aura
      const celestialTint = [0xFFF8DC, 0xFFD700, 0x87CEEB, 0x1E90FF];
      this.updateGlowZone(true, true, celestialTint);
    } else {
      if (this.originalDepthBeforeChronicle !== null) {
        this.cardUI.setDepth(this.originalDepthBeforeChronicle);
        this.originalDepthBeforeChronicle = null;
      }
      this.syncGlowEmitter();
    }
  }

  /** Schaltet den rubinroten Glitzer- und Umlaufeffekt für das Targeting ein oder aus. */
  public updateTargetBorder(isActive: boolean): void {
    if (isActive) {
      this.targetBorderEffect.setSize(this.cardUI.width, this.cardUI.height, 8);
    }
    this.targetBorderEffect.show(isActive);
  }

  /** Toggles the emerald shield aura and corner brackets for protected cards. */
  public updateProtectedEffect(isProtected: boolean): void {
    if (isProtected) {
      this.shieldBorderEffect.setSize(this.cardUI.width, this.cardUI.height, 8);
    }
    this.shieldBorderEffect.show(isProtected, this.areEffectsEnabled());
  }

  /** Plays a single diagonal shimmer sweep on a protected card (e.g. on hover). */
  public playProtectedShimmer(): void {
    if (!this.areEffectsEnabled()) return;
    this.shieldBorderEffect.playShimmer();
  }

  /** Schaltet das Focal Dimming für nicht-wählbare Karten ein oder aus. */
  public setDimmed(dimmed: boolean): void {
    this.cardUI.setAlpha(dimmed ? 0.45 : 1.0);
  }

  /** Aktiviert oder deaktiviert den Paralyze-Effekt. */
  public updateParalyzeEffect(active: boolean) {
    if (active && this.areEffectsEnabled()) {
      if (this.paralyzeEmitters.length === 0) {
        this.createParalyzeEmitters();
      }
    } else {
      this.removeParalyzeEmitters();
    }
  }

  /** Aktiviert oder deaktiviert den Set-Aside-Effekt. */
  public updateSetAsideEffect(active: boolean) {
    this.setAsideEffect.update(active);
  }

  /** Wird bei Größenänderung der Karte aufgerufen. */
  public onUpdateSize() {
    const { width, height } = this.cardUI;
    this.background.setSize(width, height);
    this.brightnessOverlay.setSize(width, height);
    this.shadow.setSize(
      width + SHADOW_CONFIG.PADDING,
      height + SHADOW_CONFIG.PADDING,
    );
    this.cardFrontImage?.setDisplaySize(width, height);
    this.cardBackImage?.setDisplaySize(width, height);

    this.updateGlowZone();
    this.updateParalyzeZone();
    this.setAsideEffect.onUpdateSize();
    this.targetBorderEffect.setSize(width, height, 8);
    this.shieldBorderEffect.setSize(width, height, 8);
    this.syncMaskState();
  }

  /** Wird jeden Frame aufgerufen (für Animationen). */
  public onUpdate() {
    this.syncMaskState();
    this.setAsideEffect.onUpdate();

    // Noise-Effekt Update
    if (this.noiseGraphics && this.areEffectsEnabled()) {
      this.noiseGraphics.clear();
      const w = this.cardUI.width;
      const h = this.cardUI.height;

      for (const pt of this.noisePoints) {
        pt.alpha += pt.flicker * (Math.random() > 0.5 ? 1 : -1);
        pt.alpha = Phaser.Math.Clamp(pt.alpha, 0.05, 0.12);
        pt.x += pt.speedX;
        pt.y += pt.speedY;

        if (pt.x < -w / 2) pt.x = w / 2;
        if (pt.x > w / 2) pt.x = -w / 2;
        if (pt.y < -h / 2) pt.y = h / 2;
        if (pt.y > h / 2) pt.y = -h / 2;

        this.noiseGraphics.fillStyle(0xffffff, pt.alpha);
        this.noiseGraphics.fillRect(pt.x, pt.y, 2, 2);
      }
    }
  }

  private updateGlowZone(
    createIfMissing: boolean = false,
    forceVisible?: boolean,
    customTint?: number[]
  ) {
    let w = this.cardUI.width;
    let h = this.cardUI.height;

    if (this.areEffectsEnabled()) {
      if (this.glowEmitter || createIfMissing) {
        let shouldBeVisible = true;
        if (forceVisible !== undefined) shouldBeVisible = forceVisible;
        else if (this.glowEmitter) shouldBeVisible = this.glowEmitter.visible;

        if (this.glowEmitter) this.glowEmitter.destroy();

        const shape = new Phaser.Geom.Rectangle(-w / 2, -h / 2, w, h);

        // Strict priority: Chronicle > Star > Lost Soul > Hover/Selection Gold > Playable Blue Flame
        const isPlayableBlue =
          this.playableHighlightActive &&
          !this.hoverGlowActive &&
          !this.chronicleHighlightActive &&
          !this.starHighlightActive &&
          !this.lostSoulHighlightActive;
        const isSpecialHighlight =
          this.starHighlightActive ||
          this.lostSoulHighlightActive ||
          this.chronicleHighlightActive ||
          isPlayableBlue;
        const textureKey = isSpecialHighlight ? "blue_spark_small" : "spark";
        const finalTint = this.chronicleHighlightActive
          ? [0xFFF8DC, 0xFFD700, 0x87CEEB, 0x1E90FF]
          : this.starHighlightActive
          ? [0xCFEAFF, 0x87CEFA, 0x1E90FF, 0x7DC5F5]
          : this.lostSoulHighlightActive
          ? [0x80E5FF, 0x00C0FF, 0x0080FF, 0x00E5FF]
          : this.hoverGlowActive
          ? (customTint || [0xF5CA0A, 0xffa500, 0xff8c00, 0xff4500])
          : isPlayableBlue
          ? [0xCFEAFF, 0x87CEFA, 0x1E90FF, 0x7DC5F5]
          : (customTint || [0xF5CA0A, 0xffa500, 0xff8c00, 0xff4500]);

        this.glowEmitter = this.scene.add.particles(0, 0, textureKey, {
          speedY: { min: -20, max: 20 },
          speedX: { min: -20, max: 20 },
          lifespan: { min: 10, max: 1200 },
          alpha: { start: 0.8, end: 0 },
          scale: { start: 0.1, end: 0 },
          quantity: 100,
          tint: finalTint,
          blendMode: "ADD",
          emitZone: { type: "edge", source: shape, quantity: 200 },
        });

        this.cardUI.add(this.glowEmitter);
        // ✨ FIX: Place above shadow (index 0) but below card contents
        this.cardUI.moveTo(this.glowEmitter, 1);

        if (shouldBeVisible) {
          this.glowEmitter.start();
          this.glowEmitter.setVisible(true);
        } else {
          this.glowEmitter.stop();
          this.glowEmitter.setVisible(false);
        }
      }
      this.createNoiseEffect(w, h);
    } else {
      if (this.glowEmitter) {
        this.glowEmitter.destroy();
        this.glowEmitter = null;
      }
      if (this.noiseGraphics) {
        this.noiseGraphics.destroy();
        this.noiseGraphics = null;
      }
    }

    if (DEBUG) {
      if (!this.debugGraphics) {
        this.debugGraphics = this.scene.add.graphics();
        this.cardUI.add(this.debugGraphics);
      }
      this.debugGraphics.clear();
      this.debugGraphics.lineStyle(2, 0x00ff00, 1);
      this.debugGraphics.strokeRectShape(
        new Phaser.Geom.Rectangle(-w / 2, -h / 2, w, h),
      );
    } else if (this.debugGraphics) {
      this.debugGraphics.clear();
    }
  }

  private createNoiseEffect(width: number, height: number) {
    if (this.noiseGraphics) {
      this.noiseGraphics.destroy();
      this.noiseGraphics = null;
    }
    if (!this.areEffectsEnabled()) return;

    this.noiseGraphics = this.scene.add.graphics();
    this.cardUI.add(this.noiseGraphics);
    this.noiseGraphics.setBlendMode(Phaser.BlendModes.ADD);

    this.noisePoints = [];
    for (let i = 0; i < 200; i++) {
      this.noisePoints.push({
        x: Phaser.Math.Between(-width / 2, width / 2),
        y: Phaser.Math.Between(-height / 2, height / 2),
        alpha: Phaser.Math.FloatBetween(0.05, 0.12),
        speedX: Phaser.Math.FloatBetween(-0.05, 0.05),
        speedY: Phaser.Math.FloatBetween(0.05, 0.15),
        flicker: Phaser.Math.FloatBetween(0.005, 0.015),
      });
    }
  }

  private createParalyzeEmitters() {
    const w = this.cardUI.width;
    const h = this.cardUI.height;
    const scaleFactor = w / 303.2;
    const rect = new Phaser.Geom.Rectangle(-w / 2, -h / 2, w, h);

    const spark = this.scene.add.particles(0, 0, "blue_spark_small", {
      speedX: { min: -8, max: 8 },
      speedY: { min: -4, max: 4 },
      angle: { min: 0, max: 360 },
      lifespan: { min: 300, max: 800 },
      alpha: { start: 0.5, end: 0 },
      scale: { start: 0.7 * scaleFactor, end: 0.0 },
      quantity: 3,
      tint: [0x99ccff, 0xffffff],
      blendMode: "ADD",
      emitZone: { type: "random", source: rect, quantity: 1 },
    });
    this.cardUI.add(spark);
    // ✨ FIX: Place above shadow (index 0)
    this.cardUI.moveTo(spark, 1);
    this.paralyzeEmitters.push(spark);

    const aura = this.scene.add.particles(0, 0, "blue_aura_small", {
      speedX: { min: -8, max: 8 },
      speedY: { min: -4, max: 4 },
      lifespan: { min: 1500, max: 3000 },
      alpha: { start: 0.3, end: 0 },
      scale: { start: 2.3 * scaleFactor, end: 3.3 * scaleFactor },
      quantity: 1,
      tint: [0x224466, 0x446688, 0x88aacc],
      blendMode: "SCREEN",
      emitZone: { type: "random", source: rect, quantity: 1 },
    });
    this.cardUI.add(aura);
    // ✨ FIX: Place above shadow (index 0)
    this.cardUI.moveTo(aura, 1);
    this.paralyzeEmitters.push(aura);

    const lightning = this.scene.add.particles(0, 0, "blue_lightning", {
      lifespan: 500,
      alpha: { start: 0.8, end: 0.3 },
      scale: { start: 1.0 * scaleFactor, end: 0.8 * scaleFactor },
      quantity: 1,
      frequency: 150,
      tint: [0x99ccff, 0xccccff],
      blendMode: "ADD",
      emitZone: { type: "random", source: rect, quantity: 1 },
    });

    if (this.paralyzeMaskGraphics) this.paralyzeMaskGraphics.destroy();
    this.paralyzeMaskGraphics = this.scene.add.graphics().setVisible(false);
    this.paralyzeMaskGraphics.fillStyle(0xffffff);
    this.paralyzeMaskGraphics.fillRect(rect.x, rect.y, rect.width, rect.height);
    this.paralyzeMask = this.paralyzeMaskGraphics.createGeometryMask();
    lightning.setMask(this.paralyzeMask);

    this.cardUI.add(lightning);
    this.cardUI.bringToTop(lightning);
    this.paralyzeEmitters.push(lightning);
  }

  private removeParalyzeEmitters() {
    this.paralyzeEmitters.forEach((e) => e.destroy());
    this.paralyzeEmitters = [];
    if (this.paralyzeMaskGraphics) {
      this.paralyzeMaskGraphics.destroy();
      this.paralyzeMaskGraphics = null;
    }
    this.paralyzeMask = null;
  }

  private updateParalyzeZone() {
    if (this.paralyzeEmitters.length > 0) {
      this.removeParalyzeEmitters();
      this.createParalyzeEmitters();
    }
  }

  private syncMaskState() {
    if (this.paralyzeMaskGraphics && this.cardUI.active) {
      this.paralyzeMaskGraphics.setPosition(this.cardUI.x, this.cardUI.y);
      this.paralyzeMaskGraphics.setRotation(this.cardUI.rotation);
      this.paralyzeMaskGraphics.setScale(
        this.cardUI.scaleX,
        this.cardUI.scaleY,
      );
    }
    this.shieldBorderEffect.syncMask();
  }

  public destroy() {
    this.updateNegatedEffect(false);
    this.removeParalyzeEmitters();
    this.setAsideEffect.destroy();
    if (this.targetBorderEffect) this.targetBorderEffect.destroy();
    if (this.shieldBorderEffect) this.shieldBorderEffect.destroy();
    if (this.glowEmitter) this.glowEmitter.destroy();
    if (this.noiseGraphics) this.noiseGraphics.destroy();
    if (this.debugGraphics) this.debugGraphics.destroy();
  }
}

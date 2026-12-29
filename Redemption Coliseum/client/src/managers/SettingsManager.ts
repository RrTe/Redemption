import { error } from "../utils/logger"; // ✨ NEU: Import
import {
  BOT_SPEED_PRESETS,
  DEFAULT_BOT_SPEED,
  type BotSpeedKey,
} from "../../../shared/botConstants";
import {
  DEFAULT_FIRST_PLAYER_METHOD,
  normalizeFirstPlayerMethod,
} from "../../../shared/firstPlayerConstants.js";

export type FirstPlayerMethod = "dice" | "coin" | "rps" | "rarity_draw" | "auto";

/**
 * Definiert die Struktur der Spieleinstellungen.
 */
export interface GameSettings {
  masterVolume: number;
  sfxVolume: number;
  musicVolume: number;
  showTimer: boolean;
  animationsEnabled: boolean; // ✨ NEU: Option für Animationen
  backgroundEffectsEnabled: boolean; // ✨ NEU: Option für Hintergrundeffekte
  handCardsFanned: boolean; // ✨ NEU: Option für aufgefächerte Handkarten
  inGameSupportEnabled: boolean; // ✨ NEU: Option für In-Game Support (Visualisierungen von Aktionen etc.)
  botSpeed: BotSpeedKey;
  firstPlayerMethod: FirstPlayerMethod;
  skipFirstPlayerAnimation: boolean;
}

/**
 * Standardwerte, falls keine Einstellungen im Speicher gefunden werden.
 */
const DEFAULTS: GameSettings = {
  masterVolume: 0.7,
  sfxVolume: 1.0,
  musicVolume: 0.8,
  showTimer: true,
  animationsEnabled: true, // ✨ NEU: Standardmäßig an
  backgroundEffectsEnabled: true, // ✨ NEU: Standardmäßig an
  handCardsFanned: true, // ✨ NEU: Standardmäßig aufgefächert
  inGameSupportEnabled: true, // ✨ NEU: Standardmäßig an
  botSpeed: DEFAULT_BOT_SPEED,
  firstPlayerMethod: DEFAULT_FIRST_PLAYER_METHOD,
  skipFirstPlayerAnimation: false,
};

const STORAGE_KEY = "redemption-coliseum-settings";

/**
 * ✨ NEU: Eine zentrale Klasse, die alle globalen Einstellungen verwaltet.
 * Liest und schreibt Einstellungen aus/in den localStorage.
 */
export class SettingsManager {
  private settings: GameSettings;

  constructor() {
    this.settings = this.load();
  }

  /** Lädt die Einstellungen aus dem localStorage oder verwendet Standardwerte. */
  private load(): GameSettings {
    try {
      const storedSettings = localStorage.getItem(STORAGE_KEY);
      if (storedSettings) {
        const parsed = JSON.parse(storedSettings);
        const merged = { ...DEFAULTS, ...parsed };
        if (!Object.prototype.hasOwnProperty.call(BOT_SPEED_PRESETS, merged.botSpeed)) {
          merged.botSpeed = DEFAULT_BOT_SPEED;
        }
        merged.firstPlayerMethod = normalizeFirstPlayerMethod(merged.firstPlayerMethod);
        merged.skipFirstPlayerAnimation = Boolean(merged.skipFirstPlayerAnimation);
        return merged;
      }
    } catch (err) {
      error("SettingsManager",
        "Error loading settings from localStorage",
        err,
      );
    }
    return { ...DEFAULTS };
  }

  /** Speichert die aktuellen Einstellungen im localStorage. */
  private save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.settings));
    } catch (error) {
      error("SettingsManager", // ✨ FIX: Logger nutzen
        "Error saving settings to localStorage",
        error,
      );
    }
  }

  /** Holt einen bestimmten Einstellungswert. */
  public get<K extends keyof GameSettings>(key: K): GameSettings[K] {
    return this.settings[key];
  }

  /** ✨ NEU: Setzt einen Wert und speichert ihn persistent. */
  public set<K extends keyof GameSettings>(key: K, value: GameSettings[K]) {
    this.settings[key] = value;
    this.save();
  }

  /** ✨ NEU: Prüft, ob Animationen aktiviert sind. */
  public areAnimationsEnabled(): boolean {
    return this.settings.animationsEnabled;
  }

  /** ✨ NEU: Prüft, ob Hintergrundeffekte aktiviert sind. */
  public areBackgroundEffectsEnabled(): boolean {
    return this.settings.backgroundEffectsEnabled;
  }

  /** ✨ NEU: Prüft, ob In-Game Support Visualisierungen (wie z.B. das Star-Highlight) aktiviert sind. */
  public isInGameSupportEnabled(): boolean {
    return this.settings.inGameSupportEnabled;
  }
}

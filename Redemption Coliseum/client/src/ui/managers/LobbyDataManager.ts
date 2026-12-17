import { DeckUtils, type DeckData } from "../../utils/DeckUtils";
import Phaser from "phaser";
import {
  DEFAULT_BOT_DECK_ID,
  DEFAULT_BOT_DIFFICULTY,
  type BotDeckId,
  type BotDifficulty,
} from "../../../../shared/botConstants.js";

export class LobbyDataManager {
  private _playerName: string;
  private _selectedDeck: DeckData = { main: [], reserve: [] };
  private _botDifficulty: BotDifficulty = DEFAULT_BOT_DIFFICULTY;
  private _selectedBotDeckId: BotDeckId = DEFAULT_BOT_DECK_ID;
  private _selectedBotDeck: DeckData | null = null;
  private readonly STORAGE_KEY = "redemption_player_name";

  constructor() {
    // Initialen Namen aus LocalStorage oder Zufall
    const savedName = localStorage.getItem(this.STORAGE_KEY);
    this._playerName = savedName || `Hero ${Phaser.Math.Between(100, 999)}`;
  }

  public get playerName(): string {
    return this._playerName;
  }

  public set playerName(name: string) {
    this._playerName = name;
    localStorage.setItem(this.STORAGE_KEY, name);
  }

  public get selectedDeck(): DeckData {
    return this._selectedDeck;
  }

  public set selectedDeck(deck: DeckData) {
    this._selectedDeck = deck;
  }

  private _isArenaMode: boolean = false;

  public get isArenaMode(): boolean {
    return this._isArenaMode;
  }

  public set isArenaMode(val: boolean) {
    this._isArenaMode = val;
  }

  public get isSandboxMode(): boolean {
    return this._isArenaMode;
  }

  public set isSandboxMode(val: boolean) {
    this._isArenaMode = val;
  }

  public get botDifficulty(): BotDifficulty {
    return this._botDifficulty;
  }

  public set botDifficulty(val: BotDifficulty) {
    this._botDifficulty = val;
  }

  public get selectedBotDeckId(): BotDeckId {
    return this._selectedBotDeckId;
  }

  public set selectedBotDeckId(id: BotDeckId) {
    this._selectedBotDeckId = id;
  }

  public get selectedBotDeck(): DeckData | null {
    return this._selectedBotDeck;
  }

  public set selectedBotDeck(deck: DeckData | null) {
    this._selectedBotDeck = deck;
  }


  /**
   * Extrahiert den aktuellen Namen aus einem HTML Input Element.
   */
  public updateNameFromInput(input: HTMLInputElement | null) {
    if (input && input.value) {
      this.playerName = input.value;
    }
  }

  public parseAndSetDeck(content: string, fileName: string): DeckData {
    const deck = DeckUtils.parseDeck(content, fileName);
    // Dateiendung entfernen
    deck.name = fileName.replace(/\.[^/.]+$/, "");
    this.selectedDeck = deck;
    return deck;
  }
}

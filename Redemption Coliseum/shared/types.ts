import { type ArraySchema, type MapSchema } from "@colyseus/schema";
import type { CardData } from "./card";
import type { Zone } from "./zones";
import type { CardAction } from "./actionSchema";
export type { AstStatFilterStat, AstStatFilterOperator, StatFilter } from "./astConstants";

export interface CardState extends CardData {
  id: string;
  templateId: string;
  IsStarCard: boolean;
  controllerId: string; // ✨ HIER IST DIE KORREKTUR
  originalOwnerId: string; // ✨ HIER IST DIE KORREKTUR
  zone: Zone;
  x: number;
  y: number;
  lastMoved: number;
  isTapped: boolean;
  isFaceDown: boolean;
  isFaceUp: boolean; // ✨ FIX: Hinzugefügt, da es im Server-Schema existiert
  isFlipped: boolean;
  isToken: boolean; // ✨ NEU: Kennzeichnet temporäre Token-Karten
  notes: string;
  counters: MapSchema<number>;
  attachedTo: string | null; // ✨ NEU: ID der Karte, an die diese Karte angehängt ist
  inGameType: string;
  inGameAlignment: string;
  inGameBrigade?: string;
  isProtected?: boolean;
  protectionReason?: string;
  isNegated?: boolean;
  isSetAside?: boolean;
  hasManualAbility?: boolean;
  availableActions: ArraySchema<CardAction>; // ✨ NEU: Liste der erlaubten Aktionen für diese Karte
  toJSON(): any; // ✨ KORREKTUR: Füge die toJSON-Methode hinzu, die von Colyseus-Objekten bereitgestellt wird.
}

export interface SearchContextState {
  zone: Zone;
  cards: ArraySchema<CardState>;
}

export interface PlayerState {
  sessionId: string;
  redeemedSouls: number;
  turn: number;
  name: string; // ✨ FIX: Fehlende Eigenschaft ergänzt
  deckName: string; // ✨ FIX: Fehlende Eigenschaft ergänzt
  deck: ArraySchema<CardState>;
  hand: ArraySchema<CardState>;
  discard: ArraySchema<CardState>;
  reserve: ArraySchema<CardState>;
  land_of_redemption: ArraySchema<CardState>;
  banish: ArraySchema<CardState>;
  territory: ArraySchema<CardState>;
  artifact?: ArraySchema<CardState>;
  set_aside?: ArraySchema<CardState>;
  land_of_bondage: ArraySchema<CardState>;
  status: "playing" | "searching";
  connected: boolean; // ✨ NEU: Verbindungsstatus
  ready: boolean; // ✨ NEU: Gibt an, ob der Spieler die Ladeszene abgeschlossen hat
  searchContext: SearchContextState;
}

export type ChronicleItemStatus = "pending" | "resolving" | "completed" | "passed";

export interface ChronicleItemData {
  id: string;
  cardId: string;
  templateId?: string;
  controllerId: string;
  actionType: string;
  title: string;
  description: string;
  effectLabel?: string;
  resultSummary?: string;
  effectStepIndex?: number;
  status: ChronicleItemStatus;
  order: number;
  abilityId?: string;
  isOptional?: boolean;
}

export interface PhaseChronicleSnapshotData {
  id: string;
  turnNumber: number;
  turnOwnerName: string;
  phaseOwnerName: string;
  phaseName: string;
  items: ChronicleItemData[];
}

export interface EffectChronicleStateData {
  items: ArraySchema<ChronicleItemData>;
  history: ArraySchema<ChronicleItemData>;
  phaseHistory?: ArraySchema<PhaseChronicleSnapshotData>;
  turnNumber?: number;
  turnOwnerName?: string;
  phaseOwnerName?: string;
  phaseName?: string;
  priorityPlayerId: string;
  isResolving: boolean;
  onChange?: (changes: any) => void;
}

export interface BattleStateData {
  rescuerStrength: number;
  rescuerToughness: number;
  blockerStrength: number;
  blockerToughness: number;
  initiativePlayerId: string;
  stateReason: string;
  lastCardPlayedPlayerId: string;
  specialInitiativePlayerId: string;
  initiativeOverridePlayerId?: string;
  rescueAttemptOccurred?: boolean;
  blockOccurred?: boolean;
  blockDeclined?: boolean;
  rescueAlreadySucceeded?: boolean;
  battleType?: string;
}

export interface RoomState {
  players: MapSchema<PlayerState>;
  activePlayer: string;
  currentPhase: string;
  revealedCards: ArraySchema<CardState>;

  revealedSelectedCardIds: ArraySchema<string>;
  actionTakerId: string; // General flag for who is taking an action
  activeActionPiles: MapSchema<string>; // ✨ REFACTOR: pileId -> sessionId
  battlefield: ArraySchema<CardState>;
  battle?: BattleStateData; // ✨ NEU: Live battle numbers & initiative state
  lastBattleCardPlayerId?: string; // ✨ NEU: Session ID of player who played the last card in battle
  round?: number;
  startingPlayerId?: string;
  matchStartedAt?: number;
  matchDurationMs?: number;
  awaitingFirstPlayerChoice?: boolean;
  firstPlayerRollWinnerId?: string;
  firstPlayerRollJson?: string;
  gameOverSummaryJson?: string;
  winnerId?: string;
  gameOverReason?: string;
  drawStep?: string;
  priorityPlayerId?: string;
  activeSequenceCardIds?: ArraySchema<string>;
  effectChronicle?: EffectChronicleStateData;
  isArenaMode?: boolean;
  isBotMatch?: boolean;
  botDifficulty?: string;
  phaseHoldPlayerId?: string;
}





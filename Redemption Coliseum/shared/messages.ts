// shared/messages.ts
import type { Zone } from "./zones.js";

export interface MoveCardMessage {
  from: Zone;
  to: Zone;
  cardId?: string; // ✨ Hinzugefügt, um Karten per ID zu bewegen
  index?: number; // Behalten für Züge, die auf einem Index basieren (z.B. vom Deck ziehen)
  count?: number; // 🆕 optional, Standardwert bleibt 1
  coords?: {
    x?: number; // ✨ KORREKTUR: x und y sind optional
    y?: number; // ✨ KORREKTUR: x und y sind optional
    targetPlayerId?: string; // ✨ NEU: Zielspieler für die Bewegung
    position?: "bottom";
    attachTo?: string; // ✨ NEU: ID der Zielkarte für Attach-Aktionen
  }; // ✨ Erweitert um die ID des Zielspielers
  inGameType?: string; // ✨ NEU: Zwingend erforderlich beim Ausspielen ins Territory/Battlefield
  inGameAlignment?: string; // ✨ NEU: Zwingend erforderlich beim Ausspielen ins Territory/Battlefield
}

export interface ResolveSearchPileMessage {
  selectedCards: { id: string; position: "top" | "bottom" }[];
  toZone: Zone;
  coords?: MoveCardMessage["coords"];
}

export interface RequestUndoMessage {
  count: number;
}

export interface ResolveUndoMessage {
  accepted: boolean;
  count: number;
}

export interface SubmitDrawSequenceMessage {
  step: string;
  orderedCardIds: string[];
}

export interface ResolveChronicleItemMessage {
  action: "execute" | "pass" | "pass_all";
  itemId?: string;
}

export interface RequestTargetSelectionMessage {
  abilityId: string;
  itemId?: string;
  sourceCardId?: string;
  action?: string;
  promptText: string;
  targetType: "card" | "pile";
  targetZone?: Zone | string;
  isPileTarget?: boolean;
  revealOpponentHand?: boolean;
  eligibleCardIds?: string[];
  searchedPiles?: string[];
  pileCards?: any[];
  eligiblePiles?: Array<{ id: string; label: string; ownerId: string; zone: Zone }>;
  minTargets: number;
  maxTargets: number;
  canCancel: boolean;
}

export interface ActionTelegraphMessage {
  sourceCardId: string;
  targetCardIds?: string[];
  targetPileId?: string;
  durationMs?: number;
  action?: string;
  isSpecialInitiative?: boolean;
  persistent?: boolean;
}

export interface ClearActionTelegraphMessage {
  sourceCardId?: string;
}

export interface CancelInteractionMessage {
  reason?: string;
  itemId?: string;
}

export interface SelectTargetMessage {
  abilityId: string;
  itemId?: string;
  selectedCardIds?: string[];
  selectedPileId?: string;
  cancelled?: boolean;
}

export interface AbilityChoiceDestinationOption {
  destination: string;
  label: string;
  abilityId: string;
  disabled?: boolean;
  choiceLabel?: string;
}

export interface AbilityChoiceOption {
  abilityId: string;
  label: string;
  action: string;
  disabled?: boolean;
  destinationOptions?: AbilityChoiceDestinationOption[];
}

export interface RequestOptionalAbilityMessage {
  abilityId: string;
  itemId: string;
  cardId?: string;
  cardTitle: string;
  promptText: string;
  action: string;
  cardImageFile?: string;
  templateId?: string;
  choices?: AbilityChoiceOption[];
  allowDecline?: boolean;
}

export interface RespondOptionalAbilityMessage {
  itemId: string;
  accepted: boolean;
  chosenAbilityId?: string;
}

export interface RequestNextPhaseMessage {
  requestedPhase?: string;
}

export interface PromptPhaseTransitionMessage {
  requestingPlayerId: string;
  requestingPlayerName: string;
  fromPhase: string;
  toPhase: string;
}

export interface RespondPhaseTransitionMessage {
  accept: boolean;
}

export interface ResolvePhaseTransitionMessage {
  accepted: boolean;
  fromPhase?: string;
  toPhase?: string;
}

export interface FirstPlayerRarityCardInfo {
  id: string;
  name: string;
  imageFile: string;
  rarityKey: "common" | "uncommon" | "rare" | "ultra_rare";
  rarityRank: number;
}

export interface FirstPlayerRollPayload {
  method: "dice" | "coin" | "rps" | "rarity_draw";
  stage?: "picking" | "resolved";
  sequenceId?: number;
  winnerId: string;
  loserId: string;
  botAutoChoice?: "first" | "second";
  dice?: Record<string, number>;
  coin?: {
    resultFace?: "heads" | "tails";
    assignedFaces: Record<string, "heads" | "tails">;
  };
  rps?: Record<string, "rock" | "paper" | "scissors">;
  rpsPicking?: {
    lockedPlayerIds: string[];
    tieCount: number;
    lastTieThrow?: "rock" | "paper" | "scissors";
  };
  rarityDraw?: {
    totalSlots?: number;
    activePickerId?: string;
    pickedSlotsByPlayer?: Record<string, number>;
    drawnByPlayer?: Record<string, FirstPlayerRarityCardInfo>;
  };
}

export interface GameOverPlayerSummary {
  sessionId: string;
  name: string;
  souls: number;
  turns: number;
}

export interface GameOverSummaryPayload {
  winnerId: string;
  loserId: string;
  reason: string;
  round: number;
  totalTurns: number;
  durationMs: number;
  startingPlayerId: string;
  startingPlayerName: string;
  players: Record<string, GameOverPlayerSummary>;
}

export interface ChooseFirstPlayerMessage {
  action?: "pick" | "turn_order";
  choice?: "first" | "second";
  slotIndex?: number;
  coinFace?: "heads" | "tails";
  rpsThrow?: "rock" | "paper" | "scissors";
}

export interface GameRoomMessages {
  moveCard: MoveCardMessage;
  requestUndo: RequestUndoMessage;
  resolveUndo: ResolveUndoMessage;
  submitDrawSequence: SubmitDrawSequenceMessage;
  resolveChronicleItem: ResolveChronicleItemMessage;
  selectTarget: SelectTargetMessage;
  respondOptionalAbility: RespondOptionalAbilityMessage;
  requestNextPhase: RequestNextPhaseMessage;
  respondPhaseTransition: RespondPhaseTransitionMessage;
  passInitiative: Record<string, never>;
  chooseFirstPlayer: ChooseFirstPlayerMessage;
}

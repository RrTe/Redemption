import { BattleResolutionOutcome, BattleStateReason } from "./battleConstants";

export interface BattleSideStats {
  strength: number;
  toughness: number;
  characters: any[];
  enhancements: any[];
  totalCards: number;
}

export interface BattleEvaluationResult {
  rescuer: BattleSideStats;
  blocker: BattleSideStats;
  initiativePlayerId: string;
  stateReason: BattleStateReason;
  description: string;
}

export interface BattleEvaluationParams {
  battlefield: any[];
  activePlayerId: string;
  defenderPlayerId: string;
  lastBattleCardPlayerId?: string;
  currentPhase?: string;
  blockOccurred?: boolean;
}

export interface BattleResolutionParams {
  battlefield: any[];
  activePlayerId: string;
  defenderPlayerId: string;
  lastBattleCardPlayerId?: string;
  blockOccurred?: boolean;
  rescueAttemptOccurred?: boolean;
  rescueAlreadySucceeded?: boolean;
}

export interface BattleResolutionResult {
  outcome: BattleResolutionOutcome;
  stateReason: BattleStateReason;
  rescuer: BattleSideStats;
  blocker: BattleSideStats;
  defeatedCharacterIds: Set<string>;
  survivingCharacterIds: Set<string>;
  rescuingHeroes: any[];
  rescueAttemptSuccessful: boolean;
  lastBattleCardPlayerId: string;
}

export declare class BattleCalculator {
  static parseStat(val: string | number | undefined | null): number;
  static getCounterModifier(card: any, statKey: string): number;
  static hasSiteAccess(card: any, state?: any | null): boolean;
  static getCardStats(card: any): { strength: number; toughness: number };
  static isCharacter(card: any): boolean;
  static calculateSide(battlefield: any[], sidePlayerId: string): BattleSideStats;
  static getEffectiveStrength(attackSide: BattleSideStats, defendSide: BattleSideStats, battlefield?: any[] | null): number;
  static getEffectiveStrengthAgainst(attackSide: BattleSideStats, targetChar: any, battlefield: any[]): number;
  static evaluateBattle(params: BattleEvaluationParams): BattleEvaluationResult;
  static resolveOutcome(params: BattleResolutionParams): BattleResolutionResult;
}

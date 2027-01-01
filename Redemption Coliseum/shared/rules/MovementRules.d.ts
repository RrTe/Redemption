import { type RuleValidationResult, type RuleContext, type RuleFunction } from "./CombatRules";

export const PLAY_RULE_ERRORS: Readonly<{
  DRAW_UPKEEP_RESTRICTED: string;
  PREP_DISCARD_ONLY: string;
  ONLY_IN_BATTLE: string;
  ENHANCEMENT_BATTLE_ONLY: string;
  BATTLE_PERMANENT_BLOCKED: string;
  ARTIFACT_ONLY_IN_ARTIFACT_PILE: string;
  ONLY_ARTIFACTS_IN_ARTIFACT_PILE: string;
  SITE_TERRITORY_ONLY: string;
  COVENANT_CURSE_OUTSIDE_BATTLE: string;
  TERRITORY_ENH_REQUIRES_MATCH: string;
  TERRITORY_ENH_LIMIT: string;
  WEAPON_ENH_REQUIRES_WARRIOR: string;
  ILLEGAL_ATTACH: string;
  WAITING_OPPONENT_SI: string;
  MANUAL_DRAW_ARENA_ONLY: string;
  AWAITING_FIRST_PLAYER: string;
}>;

export class MovementRules {
  static isLostSoul(card: any): boolean;
  static isCovenantOrCurse(card: any): boolean;
  static isSiteCard(card: any): boolean;
  static isFortressCard(card: any): boolean;
  static isPureArtifactCard(card: any): boolean;
  static isArtifactPileEligible(card: any): boolean;
  static isTerritoryClass(card: any): boolean;
  static isWeaponClass(card: any): boolean;
  static isWarriorClass(card: any): boolean;
  static findMatchingTerritoryCharacter(enhCard: any, player: any, options?: { requireWarrior?: boolean }): any | null;
  static hasExplicitPlaceOnText(card: any): boolean;
  static canAttachCardToTarget(card: any, targetCard: any, options?: { matchesPlaceOnEffect?: (card: any, targetCard: any) => boolean }): RuleValidationResult;
  static resolveArtifactDropZone(card: any, fromZone: string, toZone: string, options?: { isUndo?: boolean; isAbilityAction?: boolean; actingPlayerId?: string; targetPlayerId?: string }): string;
  static lostSoulMovementRule(ctx: RuleContext): RuleValidationResult;
  static foreignPileRule(ctx: RuleContext): RuleValidationResult;
  static reserveFirstRoundRule(ctx: RuleContext): RuleValidationResult;
  static handLimitRule(ctx: RuleContext): RuleValidationResult;
  static manualBoardOwnershipRule(ctx: RuleContext): RuleValidationResult;
  static manualAllowedTransitionRule(ctx: RuleContext): RuleValidationResult;
  static noBackwardMoveRule(ctx: RuleContext): RuleValidationResult;
  static manualPhaseAndTerritoryEnhRule(ctx: RuleContext): RuleValidationResult;
  static validate(ctx: RuleContext): RuleValidationResult;
}

export const LostSoulMovementRule: RuleFunction;
export const ForeignPileRule: RuleFunction;
export const ReserveFirstRoundRule: RuleFunction;
export const HandLimitRule: RuleFunction;

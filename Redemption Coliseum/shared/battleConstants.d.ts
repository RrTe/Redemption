export type BattleStateReason =
  | "NO_BATTLE"
  | "UNBLOCKED"
  | "BLOCKER_UNOPPOSED"
  | "RESCUER_UNOPPOSED"
  | "LOSING_NUMBERS"
  | "STALEMATE"
  | "MUTUAL_DESTRUCTION";

export declare const BATTLE_STATE_REASON: {
  readonly NO_BATTLE: "NO_BATTLE";
  readonly UNBLOCKED: "UNBLOCKED";
  readonly BLOCKER_UNOPPOSED: "BLOCKER_UNOPPOSED";
  readonly RESCUER_UNOPPOSED: "RESCUER_UNOPPOSED";
  readonly LOSING_NUMBERS: "LOSING_NUMBERS";
  readonly STALEMATE: "STALEMATE";
  readonly MUTUAL_DESTRUCTION: "MUTUAL_DESTRUCTION";
};

export type BattleResolutionOutcome =
  | "NO_BATTLE"
  | "HERO_WINS"
  | "EVIL_WINS"
  | "MUTUAL_DESTRUCTION"
  | "MUTUAL_REMOVAL"
  | "STALEMATE";

export declare const BATTLE_RESOLUTION_OUTCOME: {
  readonly NO_BATTLE: "NO_BATTLE";
  readonly HERO_WINS: "HERO_WINS";
  readonly EVIL_WINS: "EVIL_WINS";
  readonly MUTUAL_DESTRUCTION: "MUTUAL_DESTRUCTION";
  readonly MUTUAL_REMOVAL: "MUTUAL_REMOVAL";
  readonly STALEMATE: "STALEMATE";
};

export declare const BATTLE_RESCUE_SELECTION_ID: "battle_resolution_rescue";

export type BattleType = "rescue_attempt" | "battle_challenge";

export declare const BATTLE_TYPES: {
  readonly RESCUE_ATTEMPT: "rescue_attempt";
  readonly BATTLE_CHALLENGE: "battle_challenge";
};

export type BattleEntryEffect = "band" | "add to battle" | "present" | "choose opponent" | "exchange" | "play";

export declare const BATTLE_ENTRY_EFFECTS: {
  readonly BAND: "band";
  readonly ADD_TO_BATTLE: "add to battle";
  readonly PRESENT: "present";
  readonly CHOOSE_OPPONENT: "choose opponent";
  readonly EXCHANGE: "exchange";
  readonly PLAY: "play";
};

export type BattleCharacterRole = "attacking" | "defending";

export declare const BATTLE_CHARACTER_ROLES: {
  readonly ATTACKING: "attacking";
  readonly DEFENDING: "defending";
};

export declare const BATTLE_HUD_CONFIG: {
  readonly BADGE_WIDTH: number;
  readonly BADGE_HEIGHT: number;
  readonly INITIATIVE_WIDTH: number;
  readonly INITIATIVE_HEIGHT: number;
  readonly PASS_BTN_WIDTH: number;
  readonly PASS_BTN_HEIGHT: number;
  readonly SLOT_GAP: number;
  readonly PANEL_PADDING: number;
  readonly BORDER_RADIUS: number;
  readonly RESCUER_COLOR: number;
  readonly BLOCKER_COLOR: number;
  readonly GOLD_HEX: string;
  readonly BLOCKER_HEX: string;
  readonly INITIATIVE_GLOW_COLOR: number;
  readonly SPECIAL_INITIATIVE_COLOR: number;
  readonly SPECIAL_INITIATIVE_BG_COLOR: number;
  readonly STALEMATE_COLOR: number;
  readonly MUTUAL_COLOR: number;
  readonly BACKGROUND_COLOR: number;
  readonly BACKGROUND_ALPHA: number;
  readonly STROKE_WIDTH: number;
};

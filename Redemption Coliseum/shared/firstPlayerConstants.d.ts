// shared/firstPlayerConstants.d.ts

export type FirstPlayerMethodKey = "dice" | "coin" | "rps" | "rarity_draw" | "auto";
export type FirstPlayerChoiceKey = "first" | "second";
export type RarityDrawTierKey = "common" | "uncommon" | "rare" | "ultra_rare";

export declare const FIRST_PLAYER_METHODS: {
  readonly DICE: "dice";
  readonly COIN: "coin";
  readonly RPS: "rps";
  readonly RARITY_DRAW: "rarity_draw";
  readonly AUTO: "auto";
};

export declare const FIRST_PLAYER_METHOD_LIST: readonly [
  "dice",
  "coin",
  "rps",
  "rarity_draw",
  "auto",
];

export declare const DEFAULT_FIRST_PLAYER_METHOD: "dice";

export declare const FIRST_PLAYER_CHOICES: {
  readonly FIRST: "first";
  readonly SECOND: "second";
};

export declare const COIN_FACES: {
  readonly HEADS: "heads";
  readonly TAILS: "tails";
};

export declare const RPS_THROWS: {
  readonly ROCK: "rock";
  readonly PAPER: "paper";
  readonly SCISSORS: "scissors";
};

export declare const RARITY_DRAW_TIERS: {
  readonly COMMON: { readonly key: "common"; readonly rank: 1 };
  readonly UNCOMMON: { readonly key: "uncommon"; readonly rank: 2 };
  readonly RARE: { readonly key: "rare"; readonly rank: 3 };
  readonly ULTRA_RARE: { readonly key: "ultra_rare"; readonly rank: 4 };
};

export declare const RARITY_DRAW_TIER_LIST: ReadonlyArray<{
  readonly key: RarityDrawTierKey;
  readonly rank: number;
}>;

export declare function normalizeFirstPlayerMethod(
  rawMethod?: string | null,
): FirstPlayerMethodKey;

export declare function classifyRarityDrawTier(
  card?: any,
): { readonly key: RarityDrawTierKey; readonly rank: number } | null;

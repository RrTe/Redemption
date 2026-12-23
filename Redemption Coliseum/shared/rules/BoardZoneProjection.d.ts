import type { CardState, PlayerState } from "../types";

export interface TerritoryBoardPartition {
  heroes: CardState[];
  fortresses: CardState[];
  evilCharacters: CardState[];
  artifacts: CardState[];
  unmanagedCards: CardState[];
  allRootCardIds: string[];
  totalCount: number;
}

export function isCardVisuallySetAside(card: CardState | null | undefined): boolean;

export function isCardRenderedFaceDown(
  card: CardState | null | undefined,
  viewerSessionId: string,
  isRevealed?: boolean,
): boolean;

export function partitionTerritoryBoardCards(
  playerState: PlayerState | null | undefined,
): TerritoryBoardPartition;

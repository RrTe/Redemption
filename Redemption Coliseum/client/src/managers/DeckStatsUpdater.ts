// client/src/managers/DeckStatsUpdater.ts
import type { DeckMetadata, DeckStats } from "../types/DeckMetadata";
import type { DeckData } from "../utils/DeckUtils";
import type { RoomState } from "../../../shared/types";
import type { GameOverSummaryPayload } from "../../../shared/messages";
import { STANDARD_WIN_SOULS } from "../../../shared/card-constants.js";
import { LocalDecksDB } from "../utils/LocalDecksDB";
import { LocalDeckScanner } from "./LocalDeckScanner";
import { resolvePlayerSoulCount } from "../ui/components/MatchStatusHUD";
import { UI_STRINGS } from "../constants/uiStrings";
import { log, error } from "../utils/logger";

export type MatchOutcomeKind =
  | "win_full"
  | "win_partial"
  | "loss_full"
  | "loss_partial"
  | "tie";

export type StatBucketKey =
  | "wins.full"
  | "wins.partial"
  | "losses.full"
  | "losses.partial"
  | "ties";

export interface MatchSummaryEvaluation {
  outcomeKind: MatchOutcomeKind;
  titleText: string;
  outcomeLabel: string;
  statBucket: StatBucketKey;
  mySouls: number;
  opponentSouls: number;
  durationMs: number;
  totalTurns: number;
  startingPlayerId: string;
  startingPlayerName: string;
  matchActuallyStarted: boolean;
}

export interface DeckStatsUpdateResult {
  summary: MatchSummaryEvaluation;
  statsUpdated: boolean;
  updatedDeck: DeckMetadata | null;
}

export interface DeckStatsStorageAdapter {
  getMetadata: (deckName: string) => Promise<DeckMetadata | null>;
  saveMetadata: (meta: DeckMetadata) => Promise<void>;
}

/**
 * Returns true ONLY for own local decks (`!category` or `category === "local"`).
 * Prebuilt Decks (`Starter`, `Contender`, `Challenger`, `Champion`, `Prebuilt`)
 * and future `Community` Decks always return false.
 */
export function isOwnLocalDeckMetadata(meta: DeckMetadata | null | undefined): boolean {
  if (!meta || !meta.name) return false;
  if (!meta.category) return true;
  return meta.category.trim().toLowerCase() === "local";
}

/**
 * Pure evaluator classifying match score, duration, turns, starting player,
 * and Full/Partial Victory/Defeat/Draw from authoritative `RoomState`.
 */
export function evaluateMatchSummary(
  state: RoomState,
  mySessionId: string,
): MatchSummaryEvaluation {
  let parsed: GameOverSummaryPayload | null = null;
  if (state.gameOverSummaryJson) {
    try {
      parsed = JSON.parse(state.gameOverSummaryJson) as GameOverSummaryPayload;
    } catch {
      parsed = null;
    }
  }

  let mySouls = 0;
  let opponentSouls = 0;
  let totalTurns = 0;
  let startingPlayerId = parsed?.startingPlayerId || state.startingPlayerId || "";
  let startingPlayerName = parsed?.startingPlayerName || "";

  if (parsed && parsed.players) {
    const myEntry = parsed.players[mySessionId];
    mySouls = Number(myEntry?.souls ?? 0);
    const oppEntry = Object.values(parsed.players).find((p) => p.sessionId !== mySessionId);
    opponentSouls = Number(oppEntry?.souls ?? 0);
    totalTurns = Number(parsed.totalTurns ?? 0);
    if (!startingPlayerName && startingPlayerId && parsed.players[startingPlayerId]) {
      startingPlayerName = parsed.players[startingPlayerId].name || "";
    }
  } else if (state.players) {
    for (const [sid, p] of state.players.entries()) {
      const souls = resolvePlayerSoulCount(p);
      totalTurns += Number(p?.turn || 0);
      if (sid === mySessionId) {
        mySouls = souls;
      } else {
        opponentSouls = souls;
      }
      if (sid === startingPlayerId && !startingPlayerName) {
        startingPlayerName = p?.name || "";
      }
    }
  }

  const durationMs = Number(
    parsed?.durationMs ??
      state.matchDurationMs ??
      (state.matchStartedAt && state.matchStartedAt > 0
        ? Math.max(0, Date.now() - state.matchStartedAt)
        : 0),
  );

  const winnerId = String(parsed?.winnerId || state.winnerId || "").trim();
  const isDraw =
    winnerId.toLowerCase() === "draw" || winnerId.toLowerCase() === "tie";
  const isVictory = !isDraw && winnerId === mySessionId;

  let outcomeKind: MatchOutcomeKind;
  let titleText: string;
  let outcomeLabel: string;
  let statBucket: StatBucketKey;

  if (isDraw) {
    outcomeKind = "tie";
    titleText = UI_STRINGS.GAME_OVER.TITLE_DRAW;
    outcomeLabel = UI_STRINGS.GAME_OVER.OUTCOME_DRAW;
    statBucket = "ties";
  } else if (isVictory) {
    titleText = UI_STRINGS.GAME_OVER.TITLE_VICTORY;
    if (mySouls >= STANDARD_WIN_SOULS) {
      outcomeKind = "win_full";
      outcomeLabel = UI_STRINGS.GAME_OVER.OUTCOME_FULL_VICTORY;
      statBucket = "wins.full";
    } else {
      outcomeKind = "win_partial";
      outcomeLabel = UI_STRINGS.GAME_OVER.OUTCOME_PARTIAL_VICTORY;
      statBucket = "wins.partial";
    }
  } else {
    titleText = UI_STRINGS.GAME_OVER.TITLE_DEFEAT;
    if (opponentSouls >= STANDARD_WIN_SOULS) {
      outcomeKind = "loss_full";
      outcomeLabel = UI_STRINGS.GAME_OVER.OUTCOME_FULL_DEFEAT;
      statBucket = "losses.full";
    } else {
      outcomeKind = "loss_partial";
      outcomeLabel = UI_STRINGS.GAME_OVER.OUTCOME_PARTIAL_DEFEAT;
      statBucket = "losses.partial";
    }
  }

  const matchActuallyStarted = Boolean(startingPlayerId) || totalTurns >= 1;

  return {
    outcomeKind,
    titleText,
    outcomeLabel,
    statBucket,
    mySouls,
    opponentSouls,
    durationMs,
    totalTurns,
    startingPlayerId,
    startingPlayerName,
    matchActuallyStarted,
  };
}

function cloneAndIncrementStats(stats: DeckStats | undefined, bucket: StatBucketKey): DeckStats {
  const next: DeckStats = {
    wins: {
      full: Number(stats?.wins?.full || 0),
      partial: Number(stats?.wins?.partial || 0),
    },
    losses: {
      full: Number(stats?.losses?.full || 0),
      partial: Number(stats?.losses?.partial || 0),
    },
    ties: Number(stats?.ties || 0),
  };

  switch (bucket) {
    case "wins.full":
      next.wins.full += 1;
      break;
    case "wins.partial":
      next.wins.partial += 1;
      break;
    case "losses.full":
      next.losses.full += 1;
      break;
    case "losses.partial":
      next.losses.partial += 1;
      break;
    case "ties":
      next.ties += 1;
      break;
  }
  return next;
}

/**
 * Tracks the player's active match deck provenance and updates W/L/T stats
 * exclusively for own local decks (`sourceType === "local"` & `category === "local"`).
 * Prebuilt Decks, Community Decks, Random Decks, Custom files, and Arena Mode are strictly excluded.
 */
export class DeckStatsUpdater {
  private static activeDeck: DeckData | null = null;
  private static recordedMatchKeys = new Set<string>();

  public static setActiveMatchDeck(deck: DeckData | null): void {
    this.activeDeck = deck ? { ...deck } : null;
  }

  public static getActiveMatchDeck(): DeckData | null {
    return this.activeDeck;
  }

  public static clearRecordedMatchesForTests(): void {
    this.recordedMatchKeys.clear();
  }

  private static createDefaultStorageAdapter(): DeckStatsStorageAdapter {
    const db = new LocalDecksDB();
    const scanner = new LocalDeckScanner([]);
    return {
      getMetadata: (name: string) => db.getCachedMetadata(name),
      saveMetadata: (meta: DeckMetadata) => scanner.saveMetadataPermanently(meta),
    };
  }

  /**
   * Evaluates the match outcome and—only if all local-deck & Standard-Mode guards pass—
   * persists the incremented W/L/T record once per match.
   */
  public static async evaluateAndRecordMatch(params: {
    roomId: string;
    state: RoomState;
    mySessionId: string;
    deckOverride?: DeckData | null;
    storage?: DeckStatsStorageAdapter;
  }): Promise<DeckStatsUpdateResult> {
    const { roomId, state, mySessionId } = params;
    const summary = evaluateMatchSummary(state, mySessionId);
    const isArena = Boolean(state.isArenaMode ?? (state as any).isSandboxMode);
    const deck = params.deckOverride !== undefined ? params.deckOverride : this.activeDeck;

    // Guard 1: Never record in Arena Mode or if match ended before Turn 1 started
    if (isArena || !summary.matchActuallyStarted) {
      return { summary, statsUpdated: false, updatedDeck: null };
    }

    // Guard 2: Explicit deck provenance MUST be an own local deck (rejects prebuilt/community/random/custom)
    if (!deck || deck.sourceType !== "local" || !deck.name) {
      return { summary, statsUpdated: false, updatedDeck: null };
    }
    if (deck.category && deck.category.trim().toLowerCase() !== "local") {
      return { summary, statsUpdated: false, updatedDeck: null };
    }

    // Guard 3: Idempotency per match instance
    const matchKey = `${roomId || "room"}:${state.matchStartedAt || 0}`;
    if (this.recordedMatchKeys.has(matchKey)) {
      return { summary, statsUpdated: false, updatedDeck: null };
    }

    const storage = params.storage || this.createDefaultStorageAdapter();
    try {
      const existingMeta = await storage.getMetadata(deck.name);

      // Guard 4: Database record must exist and strictly verify as own local deck (never Prebuilt/Community)
      if (!existingMeta || !isOwnLocalDeckMetadata(existingMeta)) {
        return { summary, statsUpdated: false, updatedDeck: null };
      }
      if (deck.localDeckId && existingMeta.id && deck.localDeckId !== existingMeta.id) {
        return { summary, statsUpdated: false, updatedDeck: null };
      }

      this.recordedMatchKeys.add(matchKey);

      const updatedMeta: DeckMetadata = {
        ...existingMeta,
        visuals: existingMeta.visuals ? { ...existingMeta.visuals } : existingMeta.visuals,
        cardCount: existingMeta.cardCount ? { ...existingMeta.cardCount } : existingMeta.cardCount,
        brigades: Array.isArray(existingMeta.brigades) ? [...existingMeta.brigades] : [],
        cardIds: Array.isArray(existingMeta.cardIds) ? [...existingMeta.cardIds] : [],
        stats: cloneAndIncrementStats(existingMeta.stats, summary.statBucket),
      };

      await storage.saveMetadata(updatedMeta);
      log(
        "DeckStatsUpdater",
        `Updated local deck "${updatedMeta.name}" (${summary.statBucket}) -> W:${updatedMeta.stats.wins.full}/${updatedMeta.stats.wins.partial} L:${updatedMeta.stats.losses.full}/${updatedMeta.stats.losses.partial} T:${updatedMeta.stats.ties}`,
      );
      return { summary, statsUpdated: true, updatedDeck: updatedMeta };
    } catch (err) {
      error("DeckStatsUpdater", "Failed to update local deck stats", err);
      return { summary, statsUpdated: false, updatedDeck: null };
    }
  }
}

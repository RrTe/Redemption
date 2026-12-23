// client/src/ui/managers/TargetingPileDialogHelper.ts
import type Phaser from "phaser";
import { ZONES } from "../../../../shared/zones";
import type { RequestTargetSelectionMessage } from "../../../../shared/messages";
import type { TypedRoom } from "../gameUI";
import { CardDetailOverlay } from "../overlays/CardDetailOverlay";

const ELIGIBLE_SORT_THRESHOLD = 18;
const FALLBACK_PILE_ZONES = [
  ZONES.RESERVE,
  ZONES.DECK,
  ZONES.DISCARD,
  ZONES.BANISH,
  ZONES.ARTIFACT,
];

const PILE_LABEL_BY_ZONE: Record<string, string> = {
  [ZONES.DECK]: "Deck",
  [ZONES.DISCARD]: "Discard Pile",
  [ZONES.RESERVE]: "Reserve",
  [ZONES.BANISH]: "Banish Zone",
  [ZONES.ARTIFACT]: "Artifact Pile",
  [ZONES.HAND]: "Hand",
};

export interface PileSelectionDialogOptions {
  title: string;
  cardsToPresent: any[];
  eligibleCardIds: string[];
  primaryZone: any;
  showCloseButton: boolean;
  isReadOnly: boolean;
  minTargets: number;
  maxTargets: number;
  preSelectedCardIds?: string[];
  sourceCard?: any;
  onOpen: () => void;
  onComplete: (selectedIds: string[]) => void;
  onCancel: () => void;
}

/**
 * Collects cards for a pure pile-target request across all searched piles.
 *
 * @param room Active Colyseus room instance.
 * @param request Incoming target selection request.
 * @param primaryZone Fallback zone identifier.
 * @returns Ordered list of card objects to render in SelectionDialogScene.
 */
export function collectPileCardsForRequest(
  room: TypedRoom,
  request: RequestTargetSelectionMessage,
  primaryZone: string,
): any[] {
  const eligibleSet = new Set(request.eligibleCardIds || []);
  const cardsToPresent: any[] = [];

  if (Array.isArray(request.pileCards) && request.pileCards.length > 0) {
    for (const card of request.pileCards) {
      if (card?.id && !cardsToPresent.some((c) => c.id === card.id)) {
        cardsToPresent.push(card);
      }
    }
  } else if (room.state?.players) {
    if (request.searchedPiles && request.searchedPiles.length > 0) {
      for (const pileSpec of request.searchedPiles) {
        const [ownerId, zoneName] = pileSpec.split(":");
        const p = room.state.players.get(ownerId);
        if (!p) continue;
        const pile = (p as any)[zoneName] || [];
        for (const card of pile) {
          if (!cardsToPresent.some((c) => c.id === card.id)) {
            cardsToPresent.push(card);
          }
        }
      }
    } else {
      for (const player of room.state.players.values()) {
        for (const zone of FALLBACK_PILE_ZONES) {
          const pile = (player as any)[zone] || [];
          for (const card of pile) {
            if (eligibleSet.has(card.id) && !cardsToPresent.some((c) => c.id === card.id)) {
              cardsToPresent.push(card);
            }
          }
        }
      }
    }
  }

  if (cardsToPresent.length === 0 && request.eligibleCardIds) {
    for (const id of request.eligibleCardIds) {
      cardsToPresent.push({ id, Name: "Card", zone: primaryZone });
    }
  }

  return cardsToPresent;
}

/**
 * Extracts cards belonging to a specific `<ownerId>:<zoneName>` pile from a target request.
 *
 * @param room Active Colyseus room instance.
 * @param request Active target selection request.
 * @param pileId Composite pile key (`<ownerId>:<zoneName>`).
 * @returns Cards contained in the clicked pile.
 */
export function collectCardsForSpecificPile(
  room: TypedRoom,
  request: RequestTargetSelectionMessage,
  pileId: string,
): any[] {
  const [ownerId, zoneName] = pileId.split(":");
  const cards: any[] = [];

  if (Array.isArray(request.pileCards) && request.pileCards.length > 0) {
    for (const card of request.pileCards) {
      if (!card?.id) continue;
      const matchesPile = card.pileId
        ? card.pileId === pileId
        : card.zone === zoneName &&
          (card.pileOwnerId || card.controllerId || card.originalOwnerId) === ownerId;
      if (matchesPile && !cards.some((c) => c.id === card.id)) {
        cards.push(card);
      }
    }
  }

  if (cards.length === 0 && room.state?.players) {
    const owner = room.state.players.get(ownerId);
    const pile = owner ? (owner as any)[zoneName] || [] : [];
    for (const card of pile) {
      if (card?.id && !cards.some((c) => c.id === card.id)) {
        cards.push(card);
      }
    }
  }

  return cards;
}

/**
 * Formats a user-facing label for a searched pile (e.g. "your Deck" or "Opponent's Reserve").
 *
 * @param room Active Colyseus room instance.
 * @param ownerId Pile owner's session ID.
 * @param zoneName Zone identifier.
 * @returns Display label for dialog titles.
 */
export function formatPileDisplayName(
  room: TypedRoom,
  ownerId: string,
  zoneName: string,
): string {
  const zoneLabel = PILE_LABEL_BY_ZONE[zoneName] || zoneName;
  if (ownerId === room.sessionId) {
    return `your ${zoneLabel}`;
  }
  const owner = room.state?.players?.get(ownerId);
  return `${owner?.name || "Opponent"}'s ${zoneLabel}`;
}

/**
 * Launches SelectionDialogScene with consistent sorting, eligible-card highlighting,
 * and non-eligible card dimming shared by both pure pile-search and hybrid pile clicks.
 *
 * @param scene Active CardGame Phaser scene.
 * @param room Active Colyseus room instance.
 * @param options Dialog configuration and callbacks.
 */
export function launchPileSelectionDialog(
  scene: Phaser.Scene,
  room: TypedRoom,
  options: PileSelectionDialogOptions,
): void {
  const eligibleSet = new Set(options.eligibleCardIds);
  const orderedCards = [...options.cardsToPresent];
  if (orderedCards.length > ELIGIBLE_SORT_THRESHOLD && eligibleSet.size > 0) {
    orderedCards.sort((a, b) => {
      const aEl = eligibleSet.has(a.id) ? 0 : 1;
      const bEl = eligibleSet.has(b.id) ? 0 : 1;
      return aEl - bEl;
    });
  }

  if (scene.scene.isActive("SelectionDialogScene")) {
    scene.scene.stop("SelectionDialogScene");
  }

  CardDetailOverlay.hide();
  scene.game.events.emit("ui:modalDialogOpened");
  options.onOpen();
  scene.scene.pause("CardGame");
  scene.scene.launch("SelectionDialogScene", {
    title: options.title,
    cards: orderedCards,
    eligibleCardIds: options.eligibleCardIds,
    preSelectedCardIds: options.preSelectedCardIds,
    sourceCard: options.sourceCard,
    room,
    showCloseButton: options.showCloseButton,
    confirmButtonLabel: options.isReadOnly ? undefined : "Confirm",
    hidePlayerLabels: true,
    isInteractive: !options.isReadOnly,
    isMyAction: true,
    fromZone: options.primaryZone,
    autoReplaceOnMax: options.maxTargets === 1,
    selectionRules: {
      min: options.minTargets,
      max: options.maxTargets,
    },
    onComplete: (result: any) => {
      const selectedIds = (result?.selectedCards || []).map((c: any) => c.id);
      options.onComplete(selectedIds);
    },
    onCancel: () => {
      options.onCancel();
    },
  });
}

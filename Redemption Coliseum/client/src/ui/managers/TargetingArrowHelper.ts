// client/src/ui/managers/TargetingArrowHelper.ts
import type Phaser from "phaser";
import { ZONES } from "../../../../shared/zones";
import type { GameLayout } from "../layout";
import type { CardUI } from "../CardUI";
import type { CardRenderer } from "../renderers/CardRenderer";
import type { ArrowSource } from "../effects/TargetingArrowEffect";

const STATE_PLAYER_ZONES = [
  ZONES.HAND,
  ZONES.TERRITORY,
  ZONES.LAND_OF_BONDAGE,
  ZONES.LAND_OF_REDEMPTION,
  ZONES.DECK,
  ZONES.DISCARD,
  ZONES.RESERVE,
  ZONES.BANISH,
  ZONES.ARTIFACT,
  ZONES.SET_ASIDE,
];

/**
 * Looks up a card state object in `room.state.battlefield` or any player zone.
 */
export function findStateCardById(room: any, cardId?: string): any | undefined {
  if (!room?.state || !cardId) return undefined;
  const bf = room.state.battlefield;
  if (bf) {
    for (const c of bf) {
      if (c?.id === cardId) return c;
    }
  }
  const players = room.state.players;
  if (players && typeof players.values === "function") {
    for (const player of players.values()) {
      for (const z of STATE_PLAYER_ZONES) {
        const coll = (player as any)[z];
        if (!coll) continue;
        for (const c of coll) {
          if (c?.id === cardId) return c;
        }
      }
    }
  }
  return undefined;
}

/**
 * Forces a synchronous CardRenderer layout pass from current room state when a newly
 * spawned card is not yet positioned on screen.
 */
export function syncCardRendererFromRoom(room: any, cardRenderer?: CardRenderer): void {
  if (!room?.state?.players || !cardRenderer) return;
  const mySessionId = room.sessionId;
  const player = room.state.players.get(mySessionId);
  if (!player) return;

  let opponent: any;
  for (const [sid, p] of room.state.players.entries()) {
    if (sid !== mySessionId) {
      opponent = p;
      break;
    }
  }
  cardRenderer.renderAllCards(player, opponent);
}

function hasValidSpritePosition(cardUI?: CardUI): cardUI is CardUI {
  if (!cardUI || !cardUI.scene) return false;
  return Math.abs(cardUI.x) > 1 || Math.abs(cardUI.y) > 1;
}

/**
 * Resolves the best current CardUI or layout anchor for an arrow source card,
 * refreshing CardRenderer synchronously if the card already exists in RoomState
 * but lacks a positioned sprite yet.
 */
export function resolvePositionedSourceCard(
  cardId: string | undefined,
  room: any,
  cardRenderer?: CardRenderer,
): CardUI | undefined {
  if (!cardId || !cardRenderer) return undefined;
  let cardUI = cardRenderer.getCardUI(cardId);
  if (!hasValidSpritePosition(cardUI) && findStateCardById(room, cardId)) {
    syncCardRendererFromRoom(room, cardRenderer);
    cardUI = cardRenderer.getCardUI(cardId);
  }
  return hasValidSpritePosition(cardUI) ? cardUI : undefined;
}

/**
 * Builds a live ArrowSource resolver that dynamically locks onto the CardUI sprite
 * as soon as it is rendered and never falls back to `(0, 0)` or opponent hand for battle cards.
 */
export function createLiveArrowSource(
  cardId: string | undefined,
  room: any,
  scene: Phaser.Scene,
  cardRenderer?: CardRenderer,
  layout?: GameLayout | null,
): ArrowSource {
  const resolveFallback = (): { x: number; y: number } => {
    const effectiveLayout = layout || cardRenderer?.layout || null;
    const stateCard = findStateCardById(room, cardId);
    const isMine = !stateCard?.controllerId || stateCard.controllerId === room?.sessionId;

    if (effectiveLayout) {
      if (stateCard?.zone === ZONES.HAND && !isMine) {
        return { x: effectiveLayout.opponentHand.centerX, y: effectiveLayout.opponentHand.centerY };
      }
      if (stateCard?.zone === ZONES.ARTIFACT) {
        const rect = isMine ? effectiveLayout.playerArtifactArea : effectiveLayout.opponentArtifactArea;
        return { x: rect.centerX, y: rect.centerY };
      }
      if (stateCard?.zone === ZONES.TERRITORY || stateCard?.zone === ZONES.SET_ASIDE) {
        const rect = isMine ? effectiveLayout.playerTerritory : effectiveLayout.opponentTerritory;
        return { x: rect.centerX, y: rect.centerY };
      }
      const bfRect = isMine
        ? effectiveLayout.playerBattlefieldArea
        : effectiveLayout.opponentBattlefieldArea;
      return { x: bfRect.centerX, y: bfRect.centerY };
    }

    return { x: scene.scale.width / 2, y: scene.scale.height / 2 };
  };

  return () => {
    if (cardId && cardRenderer) {
      const cardUI = cardRenderer.getCardUI(cardId);
      if (hasValidSpritePosition(cardUI)) {
        return cardUI;
      }
    }
    return resolveFallback();
  };
}

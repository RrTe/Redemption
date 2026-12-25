import Phaser from "phaser";
import { type TypedRoom } from "../gameUI.js";
import { type GameNetworkManager } from "../../network/GameNetworkManager.js";
import type { ActionIconConfig } from "../types/types.js";
import { CardUI } from "../CardUI.js";
import { CardDetailOverlay } from "../overlays/CardDetailOverlay.js";
import { ManualAbilityPicker, type ManualAbilityOption } from "../overlays/ManualAbilityPicker.js";
import { ConvertBrigadePicker, isCharacterForConvert } from "../overlays/ConvertBrigadePicker.js";
import { ZONES, type Zone } from "../../../../shared/zones.js";
import { PHASES } from "../../../../shared/phases.js";
import { CLIENT_MESSAGES, SERVER_MESSAGES } from "../../../../shared/protocolConstants.js";
import { UI_STRINGS } from "../../constants/uiStrings.js";
import type { QuantitySelectionDialogData } from "../../scenes/QuantitySelectionDialogScene.js";
import { log } from "../../utils/logger";

const POISON_BADGE_TEXTURE_KEY = "icon_poison_badge";

/**
 * Resolves the radial menu icon key for Poison, generating a crisp green
 * poison-vial/droplet canvas texture when `icon_poison` is absent from assets.
 */
function ensurePoisonIconKey(scene: Phaser.Scene): string {
  if (scene.textures.exists("icon_poison")) return "icon_poison";
  if (scene.textures.exists(POISON_BADGE_TEXTURE_KEY)) return POISON_BADGE_TEXTURE_KEY;

  const size = 96;
  const tex = scene.textures.createCanvas(POISON_BADGE_TEXTURE_KEY, size, size);
  const ctx = tex?.getContext();
  if (ctx) {
    const cx = size / 2;
    const cy = size / 2;
    // Coliseum dark medallion with gold ring
    ctx.beginPath();
    ctx.arc(cx, cy, 42, 0, Math.PI * 2);
    ctx.fillStyle = "#0f172a";
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = "#d4af37";
    ctx.stroke();

    // Inner subtle emerald glow
    ctx.beginPath();
    ctx.arc(cx, cy, 34, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(22, 163, 74, 0.22)";
    ctx.fill();

    // Green poison droplet silhouette
    ctx.beginPath();
    ctx.moveTo(cx, 20);
    ctx.bezierCurveTo(cx + 16, 40, cx + 22, 50, cx + 22, 60);
    ctx.arc(cx, 60, 22, 0, Math.PI, false);
    ctx.bezierCurveTo(cx - 22, 50, cx - 16, 40, cx, 20);
    ctx.closePath();

    const grad = ctx.createLinearGradient(cx, 20, cx, 82);
    grad.addColorStop(0, "#86efac");
    grad.addColorStop(0.55, "#22c55e");
    grad.addColorStop(1, "#14532d");
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = "#dcfce7";
    ctx.stroke();

    // Gloss highlight on droplet
    ctx.beginPath();
    ctx.ellipse(cx - 7, 56, 4, 8, -0.3, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(255, 255, 255, 0.48)";
    ctx.fill();

    tex?.refresh();
  }
  return POISON_BADGE_TEXTURE_KEY;
}

const MANUAL_IN_PLAY_ZONES = new Set<string>([
  ZONES.ARTIFACT,
  ZONES.TERRITORY,
  ZONES.BATTLEFIELD,
  ZONES.LAND_OF_BONDAGE,
  ZONES.SET_ASIDE,
]);

const STANDARD_OPEN_PILE_ZONES = new Set<string>([
  ZONES.DISCARD,
  ZONES.BANISH,
  ZONES.LAND_OF_REDEMPTION,
]);

const ARTIFACT_TOGGLE_PHASES = new Set<string>([
  PHASES.PREP,
  PHASES.DISCARD,
]);

/**
 * Pure filter determining whether a pile may be opened for read-only viewing
 * in Standard Mode (open piles + own Reserve only).
 */
export function isPileViewableInStandardMode(
  zone: string,
  sessionId: string,
  targetPlayerId?: string,
): boolean {
  if (STANDARD_OPEN_PILE_ZONES.has(zone)) return true;
  if (zone === ZONES.RESERVE) {
    return !targetPlayerId || targetPlayerId === sessionId;
  }
  return false;
}

/**
 * Pure filter determining whether an Artifact card may be toggled (face-down / flipped)
 * manually in Standard Mode (own card in Artifact pile during own Prep/Discard phase).
 */
export function isArtifactTurnFlipAllowedInStandardMode(
  cardData: { controllerId?: string } | null | undefined,
  currentZone: string,
  state: { activePlayer?: string; currentPhase?: string } | null | undefined,
  sessionId: string,
): boolean {
  if (!cardData || !state || !sessionId) return false;
  if (currentZone !== ZONES.ARTIFACT) return false;
  if (cardData.controllerId !== sessionId) return false;
  if (state.activePlayer !== sessionId) return false;
  const phase = String(state.currentPhase || "").toLowerCase().trim();
  return ARTIFACT_TOGGLE_PHASES.has(phase);
}

/**
 * Pure filter determining whether the radial menu should expose `activate_ability`.
 * Shown for own face-up cards in play with `manually_triggered` abilities, as well as
 * active face-up Artifacts in `ZONES.ARTIFACT` during the controller's own Upkeep Phase.
 */
export function canShowManualAbilityAction(
  cardData: { isFaceDown?: boolean; controllerId?: string; hasManualAbility?: boolean } | null | undefined,
  currentZone: string,
  sessionId: string,
  isArena: boolean,
  hasManualTexture: boolean,
  state?: { activePlayer?: string; currentPhase?: string } | null,
): boolean {
  if (isArena || !hasManualTexture || !cardData) return false;
  if (cardData.isFaceDown) return false;
  if (cardData.controllerId !== sessionId) return false;
  if (!MANUAL_IN_PLAY_ZONES.has(currentZone)) return false;
  if (cardData.hasManualAbility) return true;
  if (
    currentZone === ZONES.ARTIFACT &&
    state &&
    state.activePlayer === sessionId &&
    String(state.currentPhase || "").toLowerCase().trim() === PHASES.UPKEEP
  ) {
    return true;
  }
  return false;
}

/**
 * Pure filter determining whether the radial menu should expose manual `convert`.
 * Shown for face-up characters in play when `icon_convert` is loaded.
 */
export function canShowConvertAction(
  cardData: { isFaceDown?: boolean; Type?: string; inGameType?: string; IsCharacter?: boolean } | null | undefined,
  currentZone: string,
  hasConvertTexture: boolean,
): boolean {
  if (!hasConvertTexture || !cardData) return false;
  if (cardData.isFaceDown) return false;
  if (!MANUAL_IN_PLAY_ZONES.has(currentZone)) return false;
  return isCharacterForConvert(cardData);
}

/**
 * Creates action configurations for radial menus.
 */
export class MenuFactory {
  private scene: Phaser.Scene;
  private room: TypedRoom;
  private networkManager: GameNetworkManager;
  private _manualAbilityListenerBound = false;
  private _pendingManualAbilityCard: { id: string; name: string; cardData?: any } | null = null;

  constructor(
    scene: Phaser.Scene,
    room: TypedRoom,
    networkManager: GameNetworkManager,
  ) {
    this.scene = scene;
    this.room = room;
    this.networkManager = networkManager;
  }

  public getActionsForPile(
    zone: Zone,
    targetPlayerId?: string,
  ): ActionIconConfig[] {
    const isArena = Boolean(
      (this.room?.state as any)?.isArenaMode ?? (this.room?.state as any)?.isSandboxMode,
    );
    if (!isArena) {
      if (!isPileViewableInStandardMode(zone, this.room?.sessionId || "", targetPlayerId)) {
        return [];
      }
      return [this._createViewAction(zone, targetPlayerId)];
    }

    const menuConfigs: ActionIconConfig[] = [];

    menuConfigs.push(this._createSearchAction(zone, targetPlayerId));
    menuConfigs.push(this._createLookAction(zone, targetPlayerId));
    menuConfigs.push(this._createRevealAction(zone, targetPlayerId));

    if (zone === ZONES.DECK || zone === ZONES.RESERVE) {
      menuConfigs.push(this._createShuffleAction(zone));
    }

    if (zone === ZONES.DECK) {
      menuConfigs.push(this._createDiscardAction(zone, targetPlayerId));
    }

    return menuConfigs;
  }

  public getActionsForCard(card: CardUI): ActionIconConfig[] {
    const isArena = Boolean(
      (this.room?.state as any)?.isArenaMode ?? (this.room?.state as any)?.isSandboxMode,
    );
    if (!isArena) {
      const menuConfigs: ActionIconConfig[] = [];
      if (
        canShowManualAbilityAction(
          card.cardData,
          card.currentZone,
          this.room.sessionId,
          false,
          this.scene.textures.exists("icon_manual"),
          this.room?.state,
        )
      ) {
        menuConfigs.push({
          iconKey: "icon_manual",
          actionKey: "activate_ability",
          callback: () => {
            this._requestAndActivateManualAbility(card);
          },
        });
      }
      if (
        isArtifactTurnFlipAllowedInStandardMode(
          card.cardData,
          card.currentZone,
          this.room?.state,
          this.room.sessionId,
        )
      ) {
        menuConfigs.push(
          {
            iconKey: "icon_turn",
            actionKey: "turn",
            callback: () => {
              this.room.send("updateCardState", {
                cardId: card.cardData.id,
                updates: { isFaceDown: !card.cardData.isFaceDown },
              });
            },
          },
          {
            iconKey: "icon_flip",
            actionKey: "flip",
            callback: () => {
              this.room.send("updateCardState", {
                cardId: card.cardData.id,
                updates: { isFlipped: !card.cardData.isFlipped },
              });
            },
          },
        );
      }
      return menuConfigs;
    }

    const menuConfigs: ActionIconConfig[] = [
      {
        iconKey: "icon_turn",
        actionKey: "turn",
        callback: () => {
          this.room.send("updateCardState", {
            cardId: card.cardData.id,
            updates: { isFaceDown: !card.cardData.isFaceDown },
          });
        },
      },
      {
        iconKey: "icon_flip",
        actionKey: "flip",
        callback: () => {
          this.room.send("updateCardState", {
            cardId: card.cardData.id,

            updates: { isFlipped: !card.cardData.isFlipped },
          });
        },
      },
      {
        iconKey: "icon_paralyze",
        actionKey: "paralyze",
        callback: () => {
          this.openCounterDialog(card, "paralyze", "Paralyze Value");
        },
      },
      {
        iconKey: ensurePoisonIconKey(this.scene),
        actionKey: "poison",
        callback: () => {
          this.openCounterDialog(card, "poison", UI_STRINGS.POISON.DIALOG_TITLE);
        },
      },
      {
        iconKey: "icon_setaside",
        actionKey: "setaside",
        callback: () => {
          this.openCounterDialog(card, "setaside", "Set Aside Value");
        },
      },
    ];
    if (
      canShowConvertAction(
        card.cardData,
        card.currentZone,
        this.scene.textures.exists("icon_convert"),
      )
    ) {
      menuConfigs.push({
        iconKey: "icon_convert",
        actionKey: "convert",
        callback: () => {
          this._openConvertBrigadePicker(card);
        },
      });
    }
    return menuConfigs;
  }

  private _openConvertBrigadePicker(card: CardUI): void {
    CardDetailOverlay.hide();
    ConvertBrigadePicker.show(card.cardData, (selection) => {
      const updates = selection.isMeek
        ? { isFlipped: !card.cardData.isFlipped }
        : {
            inGameAlignment: selection.alignment,
            inGameType: selection.type,
            inGameBrigade: selection.brigade,
          };
      this.room.send("updateCardState", {
        cardId: card.cardData.id,
        updates,
      });
    });
  }

  private _requestAndActivateManualAbility(card: CardUI): void {
    const cardId = card.cardData.id;
    const cardName = card.cardData.Name || "Card";
    this._pendingManualAbilityCard = { id: cardId, name: cardName, cardData: card.cardData };
    if (!this._manualAbilityListenerBound) {
      this._manualAbilityListenerBound = true;
      this.room.onMessage(
        SERVER_MESSAGES.MANUAL_ABILITIES_RESULT,
        (payload: { cardId?: string; abilities?: ManualAbilityOption[] }) => {
          const pending = this._pendingManualAbilityCard;
          if (!pending || !payload || payload.cardId !== pending.id) return;
          this._pendingManualAbilityCard = null;
          const options = Array.isArray(payload.abilities) ? payload.abilities : [];
          if (options.length === 0) {
            this.scene.events.emit("net:gameToast", {
              message: UI_STRINGS.MANUAL_ABILITY.NONE_AVAILABLE,
              type: "warning",
            });
            return;
          }
          if (options.length === 1) {
            this.room.send(CLIENT_MESSAGES.ACTIVATE_ABILITY, {
              cardId: pending.id,
              abilityId: options[0].abilityId,
              choiceGroup: options[0].choiceGroup,
            });
            return;
          }
          CardDetailOverlay.hide();
          ManualAbilityPicker.show(
            pending.name,
            options,
            (chosen) => {
              this.room.send(CLIENT_MESSAGES.ACTIVATE_ABILITY, {
                cardId: pending.id,
                abilityId: chosen.abilityId,
                choiceGroup: chosen.choiceGroup,
              });
            },
            undefined,
            pending.cardData,
          );
        },
      );
    }
    this.room.send(CLIENT_MESSAGES.REQUEST_MANUAL_ABILITIES, { cardId });
  }

  private _createViewAction(
    zone: Zone,
    targetPlayerId?: string,
  ): ActionIconConfig {
    return {
      iconKey: "icon_look",
      actionKey: "view",
      callback: () => {
        log(
          "Input",
          `[RadialMenu] Action 'view' triggered for ${zone} of ${targetPlayerId}`,
        );
        this.networkManager.sendRequestSearchPile(zone, targetPlayerId);
      },
    };
  }

  private _createSearchAction(
    zone: Zone,
    targetPlayerId?: string,
  ): ActionIconConfig {
    return {
      iconKey: "icon_search",
      actionKey: "search",
      callback: () => {
        log(
          "Input",
          `[RadialMenu] Action 'search' triggered for ${zone} of ${targetPlayerId}`,
        );
        this.networkManager.sendRequestSearchPile(zone, targetPlayerId);
      },
    };
  }

  private _createLookAction(
    zone: Zone,
    targetPlayerId?: string,
  ): ActionIconConfig {
    return {
      iconKey: "icon_look",
      actionKey: "look",
      callback: () => {
        const pId = targetPlayerId || this.room.sessionId;
        const player = this.room.state.players.get(pId);
        if (!player) return;
        const pile = (player as any)[zone];
        const maxCount = pile?.length || 0;
        if (maxCount === 0) return;

        this.openQuantityDialog("View Cards", maxCount, (count, position) => {
          this.networkManager.sendLookAtCards(
            zone,
            count,
            position,
            targetPlayerId,
          );
        });
      },
    };
  }

  private _createRevealAction(
    zone: Zone,
    targetPlayerId?: string,
  ): ActionIconConfig {
    return {
      iconKey: "icon_reveal",
      actionKey: "reveal",
      callback: () => {
        const pId = targetPlayerId || this.room.sessionId;
        const player = this.room.state.players.get(pId);
        if (!player) return;
        const pile = (player as any)[zone];
        const maxCount = pile?.length || 0;
        if (maxCount === 0) return;

        this.openQuantityDialog("Reveal Cards", maxCount, (count, position) => {
          this.networkManager.sendRevealCards(
            zone,
            count,
            position,
            targetPlayerId,
          );
        });
      },
    };
  }

  private _createShuffleAction(zone: Zone): ActionIconConfig {
    return {
      iconKey: "icon_shuffle",
      actionKey: "shuffle",
      callback: () => {
        this.room.send("shufflePile", { zone: zone });
      },
    };
  }

  private _createDiscardAction(
    zone: Zone,
    targetPlayerId?: string,
  ): ActionIconConfig {
    return {
      iconKey: "icon_discard",
      actionKey: "discard",
      callback: () => {
        const pId = targetPlayerId || this.room.sessionId;
        const player = this.room.state.players.get(pId);
        if (!player) return;
        const pile = (player as any)[zone];
        const maxCount = pile?.length || 0;
        if (maxCount === 0) return;

        this.openQuantityDialog(
          "Discard Cards",
          maxCount,
          (count, position) => {
            // The actual discard logic is now on the server for consistency.
            this.room.send("discardFromDeck", {
              count,
              position,
              targetPlayerId,
            });
          },
        );
      },
    };
  }

  private openQuantityDialog(
    title: string,
    maxCount: number,
    onConfirm: (count: number, position: "top" | "bottom") => void,
  ) {
    CardDetailOverlay.hide();
    this.scene.scene.pause("CardGame");
    this.scene.scene.launch("QuantitySelectionDialogScene", {
      title: title,
      maxCount: maxCount,
      onConfirm: (count, position) => {
        onConfirm(count, position);
      },
      onCancel: () => {
        this.scene.scene.resume("CardGame");
      },
    } as QuantitySelectionDialogData);
  }

  private openCounterDialog(card: CardUI, counterKey: string, title: string) {
    CardDetailOverlay.hide();
    this.scene.scene.pause("CardGame");
    this.scene.scene.launch("QuantitySelectionDialogScene", {
      title: title,
      maxCount: 99,
      minCount: 0,
      enablePositionSelection: false,
      onConfirm: (count: number) => {
        this.room.send("updateCardState", {
          cardId: card.cardData.id,
          updates: { counters: { [counterKey]: count } },
        });
      },
      onCancel: () => {
        this.scene.scene.resume("CardGame");
      },
    } as QuantitySelectionDialogData);
  }
}

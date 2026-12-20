import Phaser from "phaser";
import { type TypedRoom } from "../gameUI.js";
import { type GameNetworkManager } from "../../network/GameNetworkManager.js";
import type { ActionIconConfig } from "../types/types.js";
import { CardUI } from "../CardUI.js";
import { CardDetailOverlay } from "../overlays/CardDetailOverlay.js";
import { ManualAbilityPicker, type ManualAbilityOption } from "../overlays/ManualAbilityPicker.js";
import { ConvertBrigadePicker, isCharacterForConvert } from "../overlays/ConvertBrigadePicker.js";
import { ZONES, type Zone } from "../../../../shared/zones.js";
import { CLIENT_MESSAGES, SERVER_MESSAGES } from "../../../../shared/protocolConstants.js";
import { UI_STRINGS } from "../../constants/uiStrings.js";
import type { QuantitySelectionDialogData } from "../../scenes/QuantitySelectionDialogScene.js";
import { log } from "../../utils/logger";

const MANUAL_IN_PLAY_ZONES = new Set<string>([
  ZONES.ARTIFACT,
  ZONES.TERRITORY,
  ZONES.BATTLEFIELD,
  ZONES.LAND_OF_BONDAGE,
  ZONES.SET_ASIDE,
]);

/**
 * Pure filter determining whether the radial menu should expose `activate_ability`.
 * Only shown for own face-up cards in play whose active/shared side has a non-star
 * `manually_triggered` ability.
 */
export function canShowManualAbilityAction(
  cardData: { isFaceDown?: boolean; controllerId?: string; hasManualAbility?: boolean } | null | undefined,
  currentZone: string,
  sessionId: string,
  isArena: boolean,
  hasManualTexture: boolean,
): boolean {
  if (isArena || !hasManualTexture || !cardData) return false;
  if (cardData.isFaceDown) return false;
  if (cardData.controllerId !== sessionId) return false;
  if (!MANUAL_IN_PLAY_ZONES.has(currentZone)) return false;
  return Boolean(cardData.hasManualAbility);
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
  private _pendingManualAbilityCard: { id: string; name: string } | null = null;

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
        iconKey: "icon_setaside",
        actionKey: "setaside",
        callback: () => {
          this.openCounterDialog(card, "setaside", "Set Aside Value");
        },
      },
    ];
    const isArena = Boolean(
      (this.room?.state as any)?.isArenaMode ?? (this.room?.state as any)?.isSandboxMode,
    );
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
    if (
      canShowManualAbilityAction(
        card.cardData,
        card.currentZone,
        this.room.sessionId,
        isArena,
        this.scene.textures.exists("icon_manual"),
      )
    ) {
      menuConfigs.unshift({
        iconKey: "icon_manual",
        actionKey: "activate_ability",
        callback: () => {
          this._requestAndActivateManualAbility(card);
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
    this._pendingManualAbilityCard = { id: cardId, name: cardName };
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
          ManualAbilityPicker.show(pending.name, options, (chosen) => {
            this.room.send(CLIENT_MESSAGES.ACTIVATE_ABILITY, {
              cardId: pending.id,
              abilityId: chosen.abilityId,
              choiceGroup: chosen.choiceGroup,
            });
          });
        },
      );
    }
    this.room.send(CLIENT_MESSAGES.REQUEST_MANUAL_ABILITIES, { cardId });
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

// server/src/ast/handlers/EquipHandler.js
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SELECTION_MODES, AST_TRIGGER_EVENTS } = require("../../../../shared/astConstants");
const { matchesTargetType } = require("../../../../shared/cardHierarchy");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { SearchTracker } = require("../../services/SearchTracker");
const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

function isCharacterTargetDef(targetDef) {
  const t = String(targetDef?.target_type || "").toLowerCase();
  return t === "hero" || t === "evil_character" || t === "character";
}

function isCharacterCard(card) {
  if (!card) return false;
  return Boolean(card.IsCharacter || matchesTargetType(card, "character", card.inGameType || card.Type || ""));
}

/**
 * AST handler for `equip` effects (REG v11.1.0 Equip).
 * Attaches a weapon Enhancement to an eligible character via `attachedTo`.
 * Moving the host later is handled automatically by `AttachedCardService.handleMovedHost`.
 * Shuffles searched decks and only fires battle-entry events when a weapon not previously
 * in battle is equipped to a character in battle (REG Equip -> How to Play).
 */
class EquipHandler {
  /**
   * Executes an `equip` AST effect step.
   *
   * @param {object} context Execution context from AstEffectRunner.
   * @returns {{
   *   success?: boolean,
   *   awaitingTargetSelection?: boolean,
   *   eligible?: object,
   *   snapshot?: object|null,
   *   logEntry?: string,
   *   error?: string
   * }} Execution result.
   */
  static execute(context) {
    const { room, player, effect, item, options = {}, previousSnapshot = null } = context || {};
    if (!room?.state || !player || !effect) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const sourceCard = context.card || (item?.cardId ? room.cardLookup?.get?.(item.cardId) : null);
    const targetDef = effect.target || {};
    const targetIsHost = isCharacterTargetDef(targetDef);

    const resolved = this._resolveTargets(room, player, targetDef, sourceCard, options, previousSnapshot);
    if (resolved.awaitingTargetSelection) return resolved;

    let weaponCard = null;
    let hostCard = null;

    if (targetIsHost) {
      hostCard = resolved[0] || null;
      weaponCard =
        (options.weaponCardId && room.cardLookup?.get?.(options.weaponCardId)) ||
        (previousSnapshot?.movedCards?.[0]?.cardId && room.cardLookup?.get?.(previousSnapshot.movedCards[0].cardId)) ||
        sourceCard;
    } else {
      weaponCard = resolved[0] || null;
      hostCard =
        (options.hostCardId && room.cardLookup?.get?.(options.hostCardId)) ||
        (isCharacterCard(sourceCard) ? sourceCard : null) ||
        (previousSnapshot?.movedCards?.[0]?.cardId && room.cardLookup?.get?.(previousSnapshot.movedCards[0].cardId)) ||
        null;
    }

    if (!weaponCard || !hostCard || weaponCard.id === hostCard.id) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.EQUIP,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || sourceCard?.id || "",
          movedCards: [],
          attachmentChanges: [],
          deckOrderSnapshots: [],
        },
        logEntry: `${player.name} finds no valid weapon/character pair to equip.`,
      };
    }

    const fromZone = weaponCard.zone;
    const hostZone = hostCard.zone === ZONES.BATTLEFIELD ? ZONES.BATTLEFIELD : ZONES.TERRITORY;
    const wasInBattle = fromZone === ZONES.BATTLEFIELD;
    const movedCards = [];
    const attachmentChanges = [];
    const deckOrderSnapshots = [];

    if (fromZone === ZONES.DECK) {
      const deckOwnerId = weaponCard.originalOwnerId || weaponCard.ownerId || player.sessionId;
      const deckOwner = room.state.players?.get?.(deckOwnerId) || player;
      deckOrderSnapshots.push({
        playerId: deckOwner.sessionId,
        zone: ZONES.DECK,
        previousCardIds: Array.from(deckOwner[ZONES.DECK] || []).map((c) => c.id),
      });
      SearchTracker.recordSearch(room, player.sessionId, {
        sourceCardId: sourceCard?.id || item?.cardId || "",
        action: AST_ACTIONS.EQUIP,
        searchedZones: [ZONES.DECK],
      });
    }

    let liveWeapon = weaponCard;
    if (fromZone !== hostZone) {
      const ownerId = weaponCard.controllerId || weaponCard.originalOwnerId || weaponCard.ownerId || player.sessionId;
      const fromOwner = room.state.players?.get?.(ownerId) || player;
      const destOwnerId = hostCard.controllerId || player.sessionId;
      const destOwner = room.state.players?.get?.(destOwnerId) || player;
      const coll = getZoneCollection(fromOwner, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === weaponCard.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(weaponCard, fromZone, fromOwner, fromIndex);

      const moveRes = moveCard(
        destOwner,
        room.state,
        room.cardLookup,
        fromZone,
        hostZone,
        weaponCard.id,
        1,
        { targetPlayerId: destOwner.sessionId },
        weaponCard.inGameType || "",
        weaponCard.inGameAlignment || "",
        { isAbilityAction: true, isAttachedFollow: true }
      );
      const moved = moveRes?.movedCards?.[0];
      if (moved) {
        liveWeapon = moved;
        movedCards.push({
          cardId: moved.id,
          name: moved.Name,
          fromZone,
          toZone: hostZone,
          ownerId: destOwner.sessionId,
          previousControllerId: ownerId,
          fromIndex,
          cardSnapshot,
        });
      }
    }

    if (fromZone === ZONES.DECK) {
      const deckOwnerId = weaponCard.originalOwnerId || weaponCard.ownerId || player.sessionId;
      const deckOwner = room.state.players?.get?.(deckOwnerId) || player;
      const deckArr = deckOwner[ZONES.DECK];
      if (deckArr && deckArr.length > 1) {
        const shuffled = Array.from(deckArr);
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          const tmp = shuffled[i];
          shuffled[i] = shuffled[j];
          shuffled[j] = tmp;
        }
        deckArr.splice(0, deckArr.length, ...shuffled);
      }
    }

    const prevAttachedTo = liveWeapon.attachedTo ?? null;
    liveWeapon.attachedTo = hostCard.id;
    attachmentChanges.push({
      cardId: liveWeapon.id,
      prevAttachedTo,
      _reapplyAttachedTo: hostCard.id,
    });

    if (sourceCard?.id) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: [liveWeapon.id, hostCard.id],
        action: AST_ACTIONS.EQUIP,
        durationMs: 500,
      });
    }

    if (hostZone === ZONES.BATTLEFIELD) {
      BattleService.recalculate(room);
      // REG Equip: only activates weapon's special ability if weapon was NOT in battle prior and host IS in battle.
      if (!wasInBattle) {
        BattleService.onCardEnteredBattle(room, player, liveWeapon, ZONES.BATTLEFIELD, {
          fromZone,
          viaEffect: AST_ACTIONS.EQUIP,
          deferTriggerEvents: true,
        });
        const { BattleTriggerService } = require("../../services/BattleTriggerService");
        BattleTriggerService.onCardEnteredBattlefield(
          room,
          player,
          [liveWeapon],
          { from: fromZone, to: ZONES.BATTLEFIELD, _skipStep6Triggers: true }
        );
      }
    }

    TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_EQUIP, {
      subjectCards: [liveWeapon, hostCard],
      sourceCard,
    });

    const logEntry = `${player.name} equips ${formatCardLink(liveWeapon)} to ${formatCardLink(hostCard)}.`;
    logger.info(`[EquipHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.EQUIP,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        movedCards,
        attachmentChanges,
        deckOrderSnapshots,
      },
      logEntry,
    };
  }

  /** @private */
  static _resolveTargets(room, actingPlayer, targetDef, sourceCard, options, previousSnapshot) {
    const selectionMode = targetDef.selection_mode || AST_SELECTION_MODES.MANUAL_CONTROLLER;
    const isManual =
      selectionMode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
      selectionMode === AST_SELECTION_MODES.MANUAL_OPPONENT;

    if (Array.isArray(options.targetCardIds) && options.targetCardIds.length > 0) {
      return options.targetCardIds.map((id) => room.cardLookup?.get?.(id)).filter(Boolean);
    }

    if (selectionMode === AST_SELECTION_MODES.CHAINED_TARGET && previousSnapshot?.movedCards?.length > 0) {
      return previousSnapshot.movedCards
        .map((m) => room.cardLookup?.get?.(m.cardId))
        .filter(Boolean);
    }

    const eligible = TargetSelectionService.resolveEligibleTargets(room, actingPlayer, targetDef, {
      room,
      actingPlayer,
      sourceCard,
      actionType: AST_ACTIONS.EQUIP,
      previousSnapshot,
    });
    const eligibleIds = eligible.eligibleCardIds || [];

    if (isManual && eligibleIds.length > 0) {
      const countInfo = parseTargetCount(targetDef, undefined, {
        room,
        player: actingPlayer,
        sourceCard,
        eligibleCount: eligibleIds.length,
        options,
      });
      return {
        awaitingTargetSelection: true,
        eligible: {
          ...eligible,
          selectionMode,
          minTargets: Math.min(1, countInfo.minCount || 1),
          maxTargets: Math.max(1, countInfo.maxCount || 1),
          minCount: Math.min(1, countInfo.minCount || 1),
          maxCount: Math.max(1, countInfo.maxCount || 1),
          action: AST_ACTIONS.EQUIP,
        },
      };
    }

    return eligibleIds
      .slice(0, 1)
      .map((id) => room.cardLookup?.get?.(id))
      .filter(Boolean);
  }
}

module.exports = { EquipHandler };

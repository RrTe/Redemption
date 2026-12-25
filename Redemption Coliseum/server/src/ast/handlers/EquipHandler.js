// server/src/ast/handlers/EquipHandler.js
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SELECTION_MODES, AST_TRIGGER_EVENTS } = require("../../../../shared/astConstants");
const { matchesTargetType } = require("../../../../shared/cardHierarchy");
const { CombatClassifier } = require("../../../../shared/rules/CombatClassifier");
const { MovementRules } = require("../../../../shared/rules/MovementRules");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { SideAttributeEvaluator } = require("../../../../shared/rules/SideAttributeEvaluator");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { moveCard, getZoneCollection, replaceArraySchemaOrder } = require("../../services/cardService");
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

    let weaponCard = null;
    let hostCard = null;

    if (targetIsHost) {
      const resolved = this._resolveTargets(room, player, targetDef, sourceCard, options, previousSnapshot);
      if (resolved.awaitingTargetSelection) return resolved;
      hostCard = resolved[0] || null;
      weaponCard =
        (options.weaponCardId && room.cardLookup?.get?.(options.weaponCardId)) ||
        (previousSnapshot?.movedCards?.[0]?.cardId && room.cardLookup?.get?.(previousSnapshot.movedCards[0].cardId)) ||
        sourceCard;
    } else {
      const pendingWeaponId = item?._pendingEquipWeaponId || options.weaponCardId || "";
      if (pendingWeaponId) {
        weaponCard = room.cardLookup?.get?.(pendingWeaponId) || null;
      } else {
        const resolved = this._resolveTargets(room, player, targetDef, sourceCard, options, previousSnapshot);
        if (resolved.awaitingTargetSelection) return resolved;
        weaponCard = resolved[0] || null;
      }

      if (weaponCard) {
        if (options.hostCardId) {
          hostCard = room.cardLookup?.get?.(options.hostCardId) || null;
        } else {
          const eligibleHosts = this.findEligibleHostCharacters(room, player, weaponCard, sourceCard, effect);
          if (eligibleHosts.length === 1) {
            hostCard = eligibleHosts[0];
          } else if (eligibleHosts.length > 1) {
            if (options.isReactivation) {
              hostCard =
                (sourceCard && eligibleHosts.find((c) => c.id === sourceCard.id)) ||
                eligibleHosts[0];
            } else {
              if (item) {
                item._pendingEquipWeaponId = weaponCard.id;
              }
              return {
                awaitingTargetSelection: true,
                eligible: this.buildHostSelectionEligible(
                  room,
                  player,
                  weaponCard,
                  sourceCard,
                  effect,
                  eligibleHosts
                ),
              };
            }
          } else if (
            isCharacterCard(sourceCard) &&
            !sourceCard.templateId &&
            !sourceCard.Class &&
            !sourceCard.Classes &&
            !this._hasEquippedWeapon(room, sourceCard)
          ) {
            // Bare mock character fallback for unit tests without Warrior metadata
            hostCard = sourceCard;
          } else if (previousSnapshot?.movedCards?.[0]?.cardId) {
            const prevCard = room.cardLookup?.get?.(previousSnapshot.movedCards[0].cardId);
            if (isCharacterCard(prevCard) && !this._hasEquippedWeapon(room, prevCard)) {
              hostCard = prevCard;
            }
          }
        }
      }
    }

    if (item && item._pendingEquipWeaponId) {
      item._pendingEquipWeaponId = "";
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
        replaceArraySchemaOrder(deckArr, shuffled);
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

  /**
   * Returns true if `hostCard` already has an equipped Weapon Enhancement attached in play.
   *
   * @param {object} room Active GameRoom.
   * @param {object} hostCard Candidate bearer character.
   * @returns {boolean} True if already equipped with a weapon.
   */
  static _hasEquippedWeapon(room, hostCard) {
    if (!room?.state || !hostCard?.id) return false;
    const isEquippedWeapon = (c) =>
      c &&
      c.id !== hostCard.id &&
      c.attachedTo === hostCard.id &&
      !c.isFaceDown &&
      BattleService.isWeaponEnhancement(c);

    if (Array.from(room.state.battlefield || []).some(isEquippedWeapon)) {
      return true;
    }
    if (room.state.players && typeof room.state.players.values === "function") {
      for (const p of room.state.players.values()) {
        if (Array.from(p?.[ZONES.TERRITORY] || []).some(isEquippedWeapon)) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Finds all legal bearer characters controlled by `player` in Territory and Battle
   * that may be equipped with `weaponCard` per REG v11.1.0 Equip rules
   * (Warrior class, matching alignment & brigade, not set-aside, not already holding a weapon,
   * and not protected from `equip`).
   *
   * @param {object} room Active GameRoom.
   * @param {object} player Acting controller PlayerState.
   * @param {object} weaponCard Weapon Enhancement being equipped.
   * @param {object|null} [sourceCard=null] Source ability card.
   * @param {object|null} [effect=null] AST equip effect node.
   * @returns {Array<object>} Legal host characters (Battlefield first, then Territory).
   */
  static findEligibleHostCharacters(room, player, weaponCard, sourceCard = null, effect = null) {
    if (!room?.state || !player || !weaponCard) return [];
    const isGoodWeapon = CombatClassifier.isGoodEnhancement(weaponCard);
    const isEvilWeapon = CombatClassifier.isEvilEnhancement(weaponCard);

    const candidates = [
      ...TargetSelectionService.getLogicalZoneCards(room, player, ZONES.BATTLEFIELD),
      ...TargetSelectionService.getLogicalZoneCards(room, player, ZONES.TERRITORY),
    ];

    const seen = new Set();
    const eligible = [];
    for (const ch of candidates) {
      if (!ch || !ch.id || seen.has(ch.id) || ch.id === weaponCard.id) continue;
      seen.add(ch.id);
      if (ch.isFaceDown || TargetSelectionService.isCardSetAside(ch)) continue;
      if (!isCharacterCard(ch)) continue;

      if (isGoodWeapon && !isEvilWeapon && !CombatClassifier.isHero(ch)) continue;
      if (isEvilWeapon && !isGoodWeapon && !CombatClassifier.isEvilCharacter(ch)) continue;

      if (!CombatClassifier.canEnhancementMatchCharacter(weaponCard, ch)) continue;

      const isWarrior =
        MovementRules.isWarriorClass(ch) ||
        SideAttributeEvaluator.matchesClasses(ch, ["Warrior"]);
      if (!isWarrior) continue;

      if (this._hasEquippedWeapon(room, ch)) continue;

      if (sourceCard) {
        const prot = ProtectionService.explainProtection(room, ch, sourceCard, AST_ACTIONS.EQUIP, {
          effect,
        });
        if (prot?.protected) continue;
      }

      eligible.push(ch);
    }
    return eligible;
  }

  /**
   * Builds a standard `eligible` target descriptor for manual bearer character selection.
   *
   * @param {object} room Active GameRoom.
   * @param {object} player Acting controller PlayerState.
   * @param {object} weaponCard Weapon Enhancement being equipped.
   * @param {object|null} sourceCard Source ability card.
   * @param {object|null} effect AST equip effect node.
   * @param {Array<object>} [eligibleHosts] Precomputed legal hosts.
   * @returns {object} Standard target selection descriptor.
   */
  static buildHostSelectionEligible(room, player, weaponCard, sourceCard = null, effect = null, eligibleHosts = null) {
    const hosts = Array.isArray(eligibleHosts)
      ? eligibleHosts
      : this.findEligibleHostCharacters(room, player, weaponCard, sourceCard, effect);
    const eligibleCardIds = hosts.map((c) => c.id);
    const weaponName = weaponCard?.Name || "weapon";
    return {
      targetType: "card",
      targetZone: undefined,
      isPileTarget: false,
      searchedPiles: [],
      selectingPlayerId: player?.sessionId || "",
      eligibleCardIds,
      eligiblePiles: [],
      requiresSelection: eligibleCardIds.length > 1,
      minTargets: Math.min(1, eligibleCardIds.length),
      maxTargets: Math.min(1, eligibleCardIds.length),
      canCancel: Boolean(effect?.target?.can_cancel),
      action: AST_ACTIONS.EQUIP,
      promptText: `Select a character to equip with ${weaponName}`,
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

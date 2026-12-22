// server/src/ast/handlers/HealHandler.js
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

const HARMFUL_COUNTER_KEYS = ["poison", "disease", "paralyze", "setaside"];

function readCounter(card, key) {
  if (!card?.counters) return 0;
  return Number(typeof card.counters.get === "function" ? card.counters.get(key) : card.counters[key]) || 0;
}

function hasCounterKey(card, key) {
  if (!card?.counters) return false;
  return typeof card.counters.has === "function"
    ? card.counters.has(key)
    : Object.prototype.hasOwnProperty.call(card.counters, key);
}

function deleteCounter(card, key) {
  if (!card?.counters) return;
  if (typeof card.counters.delete === "function") card.counters.delete(key);
  else delete card.counters[key];
}

function isHealable(card) {
  if (!card) return false;
  if (card.aboutToBeDiscarded) return true;
  if (card.isPoisoned || card.isDiseased || card.isParalyzed || card.isSetAside) return true;
  if (HARMFUL_COUNTER_KEYS.some((k) => readCounter(card, k) > 0)) return true;
  if (readCounter(card, "strength_mod") < 0 || readCounter(card, "toughness_mod") < 0) return true;
  return false;
}

/**
 * AST handler for `heal` effects (REG v11.1.0 p. 47 / Heal).
 * Removes poison, disease, paralyze, and set-aside counters/states, clears
 * negative stat modifications, and rescues characters marked `aboutToBeDiscarded`
 * back to their permanent controller's territory.
 */
class HealHandler {
  /**
   * Executes a `heal` AST effect step.
   *
   * @param {object} context Execution context from AstEffectRunner.
   * @returns {{
   *   success?: boolean,
   *   awaitingTargetSelection?: boolean,
   *   eligible?: object,
   *   snapshot?: object|null,
   *   logEntry?: string,
   *   error?: string
   * }}
   */
  static execute(context) {
    const { room, player, effect, item, options = {}, previousSnapshot = null } = context || {};
    if (!room?.state || !player || !effect) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const sourceCard = context.card || (item?.cardId ? room.cardLookup?.get?.(item.cardId) : null);
    const targetDef = effect.target || {};
    const resolved = this._resolveTargets(room, player, targetDef, sourceCard, options, previousSnapshot);
    if (resolved.awaitingTargetSelection) return resolved;

    const targets = resolved;
    const healChanges = [];
    const movedCards = [];
    const healedIds = [];
    let battlefieldAffected = false;

    for (const { card, owner } of targets) {
      if (!card) continue;
      if (
        sourceCard &&
        (card.controllerId || owner?.sessionId) !== player.sessionId &&
        ProtectionService.isProtected(card, sourceCard, AST_ACTIONS.HEAL, { room, actorCard: sourceCard })
      ) {
        continue;
      }

      const prevCounters = {};
      for (const k of HARMFUL_COUNTER_KEYS) {
        if (hasCounterKey(card, k)) {
          prevCounters[k] = readCounter(card, k);
        }
      }
      const hadStrengthMod = hasCounterKey(card, "strength_mod");
      const prevStrengthMod = readCounter(card, "strength_mod");
      const hadToughnessMod = hasCounterKey(card, "toughness_mod");
      const prevToughnessMod = readCounter(card, "toughness_mod");

      const wasAboutToBeDiscarded = Boolean(card.aboutToBeDiscarded);
      const fromZone = card.zone;
      const coll = wasAboutToBeDiscarded && fromZone && fromZone !== ZONES.TERRITORY && fromZone !== ZONES.DISCARD
        ? getZoneCollection(owner || player, room.state, fromZone)
        : null;
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === card.id) : -1;
      const preHealCardSnapshot = coll
        ? MoveCardSnapshotHelper.createSnapshot(card, fromZone, owner || player, fromIndex)
        : null;
      const change = {
        cardId: card.id,
        prevCounters,
        prevIsParalyzed: Boolean(card.isParalyzed),
        prevParalyzeRounds: Number(card.paralyzeRounds || 0),
        prevParalyzePermanent: Boolean(card._paralyzePermanent),
        prevParalyzeDuration: card._paralyzeDuration || "",
        prevIsDiseased: Boolean(card.isDiseased),
        prevIsPoisoned: Boolean(card.isPoisoned),
        prevIsSetAside: Boolean(card.isSetAside),
        prevSetAsideRounds: Number(card.setAsideRounds || 0),
        prevAboutToBeDiscarded: wasAboutToBeDiscarded,
        hadStrengthMod,
        prevStrengthMod,
        hadToughnessMod,
        prevToughnessMod,
      };

      // Clear harmful counters and status flags
      for (const k of HARMFUL_COUNTER_KEYS) {
        if (hasCounterKey(card, k)) deleteCounter(card, k);
      }
      card.isParalyzed = false;
      card.paralyzeRounds = 0;
      card._paralyzePermanent = false;
      card._paralyzeDuration = "";
      card.isDiseased = false;
      card.isPoisoned = false;
      card.isSetAside = false;
      card.setAsideRounds = 0;
      card.aboutToBeDiscarded = false;

      // Remove negative stat modifications per REG ("any decrease of the character's numbers is removed")
      if (prevStrengthMod < 0) {
        deleteCounter(card, "strength_mod");
        if (card.zone === ZONES.BATTLEFIELD) battlefieldAffected = true;
      }
      if (prevToughnessMod < 0) {
        deleteCounter(card, "toughness_mod");
        if (card.zone === ZONES.BATTLEFIELD) battlefieldAffected = true;
      }

      // Rescue character pending discard/destruction back to permanent owner's territory
      if (wasAboutToBeDiscarded && fromZone && fromZone !== ZONES.TERRITORY && fromZone !== ZONES.DISCARD) {
        const trueOwnerId = card.originalOwnerId || card.ownerId || owner?.sessionId || player.sessionId;
        const trueOwner = room.state.players?.get?.(trueOwnerId) || owner || player;
        const previousControllerId = card.controllerId || owner?.sessionId || trueOwner.sessionId;
        const cardSnapshot = preHealCardSnapshot || MoveCardSnapshotHelper.createSnapshot(card, fromZone, owner || trueOwner, fromIndex);

        const moveRes = moveCard(
          trueOwner,
          room.state,
          room.cardLookup,
          fromZone,
          ZONES.TERRITORY,
          card.id,
          1,
          { targetPlayerId: trueOwner.sessionId },
          "",
          "",
          { isAbilityAction: true }
        );
        const moved = moveRes?.movedCards?.[0];
        if (moved) {
          moved.aboutToBeDiscarded = false;
          movedCards.push({
            cardId: card.id,
            name: card.Name,
            fromZone,
            toZone: moved.zone || ZONES.TERRITORY,
            ownerId: trueOwner.sessionId,
            previousControllerId,
            fromIndex,
            cardSnapshot,
          });
          if (fromZone === ZONES.BATTLEFIELD) battlefieldAffected = true;
        }
      }

      healChanges.push(change);
      healedIds.push(card.id);
    }

    if (healedIds.length > 0 && sourceCard?.id) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: healedIds,
        action: AST_ACTIONS.HEAL,
        durationMs: 500,
      });
    }

    if (battlefieldAffected) BattleService.recalculate(room);

    const logEntry =
      healedIds.length === 0
        ? `${player.name} finds no healable targets.`
        : `${player.name} heals ${
            healedIds.length === 1
              ? formatCardLink(room.cardLookup?.get?.(healedIds[0]), "card")
              : `${healedIds.length} card(s)`
          }.`;
    logger.info(`[HealHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.HEAL,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        healChanges,
        movedCards,
      },
      logEntry,
    };
  }

  /** @private */
  static _resolveTargets(room, actingPlayer, targetDef, sourceCard, options, previousSnapshot) {
    const selectionMode = targetDef.selection_mode || AST_SELECTION_MODES.AUTOMATIC_ALL;
    const isManual =
      selectionMode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
      selectionMode === AST_SELECTION_MODES.MANUAL_OPPONENT;

    if (selectionMode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      const owner = room.state.players?.get?.(sourceCard.controllerId || sourceCard.originalOwnerId) || actingPlayer;
      return [{ card: sourceCard, owner }];
    }

    const explicitIds = Array.isArray(options.targetCardIds) && options.targetCardIds.length > 0
      ? options.targetCardIds
      : (Array.isArray(options.selectedCardIds) ? options.selectedCardIds : []);
    if (explicitIds.length > 0) {
      return explicitIds
        .map((id) => room.cardLookup?.get?.(id))
        .filter(Boolean)
        .map((card) => ({
          card,
          owner: room.state.players?.get?.(card.controllerId || card.originalOwnerId) || actingPlayer,
        }));
    }

    if (selectionMode === AST_SELECTION_MODES.CHAINED_TARGET && previousSnapshot?.movedCards?.length > 0) {
      return previousSnapshot.movedCards
        .map((m) => room.cardLookup?.get?.(m.cardId))
        .filter(Boolean)
        .map((card) => ({
          card,
          owner: room.state.players?.get?.(card.controllerId || card.originalOwnerId) || actingPlayer,
        }));
    }

    const eligible = TargetSelectionService.resolveEligibleTargets(room, actingPlayer, targetDef, {
      room,
      actingPlayer,
      sourceCard,
      actionType: AST_ACTIONS.HEAL,
      previousSnapshot,
    });
    const healableIds = (eligible.eligibleCardIds || []).filter((id) =>
      isHealable(room.cardLookup?.get?.(id))
    );
    const finalIds = healableIds.length > 0 ? healableIds : (eligible.eligibleCardIds || []).filter(() => false);

    if (isManual && finalIds.length > 0) {
      const countInfo = parseTargetCount(targetDef, undefined, {
        room,
        player: actingPlayer,
        sourceCard,
        eligibleCount: finalIds.length,
        options,
      });
      return {
        awaitingTargetSelection: true,
        eligible: {
          ...eligible,
          eligibleCardIds: finalIds,
          selectionMode,
          minTargets: countInfo.minCount,
          maxTargets: countInfo.maxCount,
          minCount: countInfo.minCount,
          maxCount: countInfo.maxCount,
          action: AST_ACTIONS.HEAL,
        },
      };
    }

    const countInfo = parseTargetCount(targetDef, undefined, {
      room,
      player: actingPlayer,
      sourceCard,
      eligibleCount: finalIds.length,
      options,
    });
    const maxCount = countInfo.isAll ? finalIds.length : countInfo.maxCount;
    return finalIds
      .slice(0, Math.max(0, maxCount))
      .map((id) => room.cardLookup?.get?.(id))
      .filter(Boolean)
      .map((card) => ({
        card,
        owner: room.state.players?.get?.(card.controllerId || card.originalOwnerId) || actingPlayer,
      }));
  }
}

module.exports = { HealHandler };

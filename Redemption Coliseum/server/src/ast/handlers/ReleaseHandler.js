// server/src/ast/handlers/ReleaseHandler.js
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SCOPES, AST_SELECTION_MODES, AST_TRIGGER_EVENTS } = require("../../../../shared/astConstants");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { SpecialInitiativeService } = require("../../services/SpecialInitiativeService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

const DEST_MAP = {
  [AST_SCOPES.TERRITORY]: ZONES.TERRITORY,
  [AST_SCOPES.IN_PLAY]: ZONES.TERRITORY,
  [AST_SCOPES.HAND]: ZONES.HAND,
  [AST_SCOPES.BATTLE]: ZONES.BATTLEFIELD,
  [AST_SCOPES.LAND_OF_BONDAGE]: ZONES.LAND_OF_BONDAGE,
};

function isCapturedOrHeld(card) {
  if (!card) return false;
  return Boolean(
    card.zone === ZONES.LAND_OF_BONDAGE ||
    card.isCaptured ||
    card.attachedTo ||
    SpecialTargetingRules.isCardSetAside(card)
  );
}

function resolveReleaseDestination(card, effect) {
  const rawDest = String(effect?.destination || "").toLowerCase().trim();
  if (DEST_MAP[rawDest]) return DEST_MAP[rawDest];
  if (SpecialTargetingRules.isPrintedLostSoul(card)) return ZONES.LAND_OF_BONDAGE;
  return ZONES.TERRITORY;
}

/**
 * AST handler for `release` effects (REG v11.1.0 p. 68 / Release).
 * Releases captured characters from Land of Bondage / under a guard card,
 * set-aside characters, or Lost Souls held in Sites back to their owner's valid zone.
 */
class ReleaseHandler {
  /**
   * Executes a `release` AST effect step.
   *
   * @param {object} context Execution context from AstEffectRunner.
   * @returns {{
   *   success?: boolean,
   *   awaitingTargetSelection?: boolean,
   *   awaitingSpecialInitiative?: boolean,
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
    if (targets.length === 0) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.RELEASE,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || sourceCard?.id || "",
          movedCards: [],
        },
        logEntry: `${player.name} finds no eligible targets to release.`,
      };
    }

    const battleTargets = targets.filter((t) => t.card?.zone === ZONES.BATTLEFIELD);
    if (battleTargets.length > 0) {
      const siResult = SpecialInitiativeService.checkAndTrigger(room, player, battleTargets, item, options, "targeted for release");
      if (siResult) return siResult;
    }

    const movedCards = [];
    const setAsideChanges = [];
    const attachmentChanges = [];
    const captureStateChanges = [];
    const releasedCards = [];
    const logEntries = [];
    let battlefieldAffected = false;

    for (const { card, owner } of targets) {
      if (!card) continue;
      if (
        sourceCard &&
        ProtectionService.isProtected(card, sourceCard, AST_ACTIONS.RELEASE, { room, actorCard: sourceCard })
      ) {
        continue;
      }

      const fromZone = card.zone;
      const toZone = resolveReleaseDestination(card, effect);
      const trueOwnerId = card.originalOwnerId || card.ownerId || owner?.sessionId || player.sessionId;
      const trueOwner = room.state.players?.get?.(trueOwnerId) || owner || player;
      const isLostSoul = SpecialTargetingRules.isPrintedLostSoul(card);
      const isSameZoneUnchanged =
        fromZone === toZone &&
        (card.controllerId || trueOwner.sessionId) === trueOwner.sessionId &&
        !card.isCaptured &&
        !card.attachedTo &&
        !SpecialTargetingRules.isCardSetAside(card);
      if (isSameZoneUnchanged) continue;

      const prevIsCaptured = Boolean(card.isCaptured);
      const prevAttachedTo = card.attachedTo ?? null;
      const prevIsSetAside = Boolean(card.isSetAside);
      const prevSetAsideRounds = card.setAsideRounds || 0;
      const isMap = typeof card.counters?.get === "function";
      const hadSetAsideCounter = isMap
        ? Boolean(card.counters.has("setaside"))
        : Object.prototype.hasOwnProperty.call(card.counters || {}, "setaside");
      const prevSetAsideCounter = isMap ? Number(card.counters.get("setaside") || 0) : Number(card.counters?.setaside || 0);

      const previousControllerId = card.controllerId || owner?.sessionId || trueOwner.sessionId;
      const coll = getZoneCollection(owner || trueOwner, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === card.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(card, fromZone, owner || trueOwner, fromIndex);

      let targetCard = card;
      if (fromZone !== toZone || previousControllerId !== trueOwner.sessionId) {
        const moveRes = moveCard(
          trueOwner,
          room.state,
          room.cardLookup,
          fromZone,
          toZone,
          card.id,
          1,
          { targetPlayerId: trueOwner.sessionId },
          "",
          "",
          { isAbilityAction: true }
        );
        const moved = moveRes?.movedCards?.[0] || moveRes?.divertedCards?.[0];
        if (!moved) continue;
        targetCard = moved;
        targetCard.controllerId = trueOwner.sessionId;
        movedCards.push({
          cardId: card.id,
          name: card.Name,
          fromZone,
          toZone: targetCard.zone || toZone,
          ownerId: trueOwner.sessionId,
          previousControllerId,
          fromIndex,
          cardSnapshot,
        });
        if (fromZone === ZONES.BATTLEFIELD || toZone === ZONES.BATTLEFIELD) battlefieldAffected = true;
      }

      if (prevIsCaptured || targetCard.isCaptured) {
        targetCard.isCaptured = false;
        captureStateChanges.push({ cardId: targetCard.id, prevIsCaptured, newIsCaptured: false });
      }
      if (prevAttachedTo !== null) {
        targetCard.attachedTo = null;
        attachmentChanges.push({ cardId: targetCard.id, prevAttachedTo });
      }
      if (prevIsSetAside || prevSetAsideRounds > 0 || hadSetAsideCounter) {
        targetCard.isSetAside = false;
        targetCard.setAsideRounds = 0;
        if (typeof targetCard.counters?.delete === "function") targetCard.counters.delete("setaside");
        else if (targetCard.counters) delete targetCard.counters.setaside;
        setAsideChanges.push({
          cardId: targetCard.id,
          prevIsSetAside,
          prevSetAsideRounds,
          prevSetAsideCounter,
          hadSetAsideCounter,
        });
      }

      if (isLostSoul && targetCard.zone === ZONES.LAND_OF_BONDAGE) {
        targetCard.isCaptured = false;
      }
      releasedCards.push(targetCard);
      logEntries.push(`${player.name} releases ${formatCardLink(targetCard)} to ${trueOwner.name}'s ${toZone}.`);
    }

    if (releasedCards.length > 0 && sourceCard?.id) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: releasedCards.map((c) => c.id),
        action: AST_ACTIONS.RELEASE,
        durationMs: 500,
      });
    }

    if (battlefieldAffected) BattleService.recalculate(room);

    for (const released of releasedCards) {
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_RELEASE, {
        subjectCard: released,
        triggerSourceCard: sourceCard || null,
        extraSourceCards: [released],
      });
    }

    const logEntry = logEntries.join(" ") || `${player.name} finds no eligible targets to release.`;
    logger.info(`[ReleaseHandler] ${logEntry}`);

    const snapshot = {
      action: AST_ACTIONS.RELEASE,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || sourceCard?.id || "",
      movedCards,
    };
    if (setAsideChanges.length > 0) snapshot.setAsideChanges = setAsideChanges;
    if (attachmentChanges.length > 0) snapshot.attachmentChanges = attachmentChanges;
    if (captureStateChanges.length > 0) snapshot.captureStateChanges = captureStateChanges;

    return { success: true, snapshot, logEntry };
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
      actionType: AST_ACTIONS.RELEASE,
      previousSnapshot,
    });
    const eligibleIds = (eligible.eligibleCardIds || []).filter((id) => {
      const card = room.cardLookup?.get?.(id);
      return card && isCapturedOrHeld(card);
    });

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
          eligibleCardIds: eligibleIds,
          selectionMode,
          minTargets: countInfo.minCount,
          maxTargets: countInfo.maxCount,
          minCount: countInfo.minCount,
          maxCount: countInfo.maxCount,
          action: AST_ACTIONS.RELEASE,
        },
      };
    }

    const countInfo = parseTargetCount(targetDef, undefined, {
      room,
      player: actingPlayer,
      sourceCard,
      eligibleCount: eligibleIds.length,
      options,
    });
    const maxCount = countInfo.isAll ? eligibleIds.length : countInfo.maxCount;
    return eligibleIds
      .slice(0, Math.max(0, maxCount))
      .map((id) => room.cardLookup?.get?.(id))
      .filter(Boolean)
      .map((card) => ({
        card,
        owner: room.state.players?.get?.(card.controllerId || card.originalOwnerId) || actingPlayer,
      }));
  }
}

module.exports = { ReleaseHandler };

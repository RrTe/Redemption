// server/src/ast/handlers/SideBattleHandler.js
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { BattleCalculator } = require("../../../../shared/BattleCalculator");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { BattleService } = require("../../services/BattleService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

/**
 * AST handler for `side battle` effects (REG v11.1.0 Side Battle).
 * Suspends the current main battle state, resolves the side battle combat comparison
 * between the selected combatants using `BattleCalculator.resolveOutcome`, marks losers
 * with `sideBattleLoser` for follow-up `state_filters: ["side_battle_loser"]` steps,
 * discards defeated cards (or returns surviving external combatants to Territory), and
 * resumes the main battle cleanly.
 */
class SideBattleHandler {
  /**
   * Executes a `side battle` AST effect step.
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
    const resolved = this._resolveTargets(room, player, targetDef, sourceCard, options, previousSnapshot);
    if (resolved.awaitingTargetSelection) return resolved;

    if (resolved.length < 2) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.SIDE_BATTLE,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || sourceCard?.id || "",
          movedCards: [],
          loserChanges: [],
          sideBattleLoserIds: [],
        },
        logEntry: `${player.name}'s side battle requires two combatants (found ${resolved.length}).`,
      };
    }

    const [combatantA, combatantB] = resolved;
    const prevSideBattle = room.state._lastSideBattle ? { ...room.state._lastSideBattle } : null;

    // Determine effective side controllers per REG Side Battle rules
    const activeId = room.state.activePlayer || player.sessionId;
    const defenderId = BattleService.getDefenderSessionId(room.state) ||
      Array.from(room.state.players?.keys?.() || []).find((id) => id !== activeId) ||
      activeId;

    const sideAPlayerId = combatantA.controllerId || combatantA.originalOwnerId || activeId;
    let sideBPlayerId = combatantB.controllerId || combatantB.originalOwnerId || defenderId;
    if (sideBPlayerId === sideAPlayerId) {
      sideBPlayerId = sideAPlayerId === activeId ? defenderId : activeId;
    }

    // Build isolated side-battle view for BattleCalculator
    const sideView = [
      this._createBattleView(combatantA, sideAPlayerId),
      this._createBattleView(combatantB, sideBPlayerId),
    ];
    const outcome = BattleCalculator.resolveOutcome({
      battlefield: sideView,
      activePlayerId: sideAPlayerId,
      defenderPlayerId: sideBPlayerId,
      lastBattleCardPlayerId: "",
      blockOccurred: true,
      rescueAttemptOccurred: false,
      rescueAlreadySucceeded: false,
    });

    const movedCards = [];
    const loserChanges = [];
    const sideBattleLoserIds = [];
    const defeatedIds = outcome.defeatedCharacterIds || new Set();

    for (const card of [combatantA, combatantB]) {
      const isDefeated = defeatedIds.has(card.id);
      if (!isDefeated) continue;
      sideBattleLoserIds.push(card.id);

      const prevLoser = Boolean(card.sideBattleLoser);
      loserChanges.push({
        cardId: card.id,
        prevValue: prevLoser,
        newValue: true,
      });

      const fromZone = card.zone;
      const ownerId = card.originalOwnerId || card.ownerId || card.controllerId || player.sessionId;
      const owner = room.state.players?.get?.(ownerId) || player;
      const coll = getZoneCollection(owner, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === card.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(card, fromZone, owner, fromIndex);

      if (fromZone !== ZONES.DISCARD) {
        const moveRes = moveCard(
          owner,
          room.state,
          room.cardLookup,
          fromZone,
          ZONES.DISCARD,
          card.id,
          1,
          { targetPlayerId: owner.sessionId },
          "",
          "",
          { isAbilityAction: true }
        );
        const moved = moveRes?.movedCards?.[0] || moveRes?.divertedCards?.[0];
        if (moved) {
          moved.sideBattleLoser = true;
          movedCards.push({
            cardId: card.id,
            name: card.Name,
            fromZone,
            toZone: moved.zone || ZONES.DISCARD,
            ownerId: owner.sessionId,
            previousControllerId: card.controllerId || owner.sessionId,
            fromIndex,
            cardSnapshot,
          });
        }
      } else {
        card.sideBattleLoser = true;
      }
    }

    const nextSideBattle = {
      sourceCardId: sourceCard?.id || item?.cardId || "",
      combatantIds: [combatantA.id, combatantB.id],
      outcome: outcome.outcome,
      loserIds: [...sideBattleLoserIds],
    };
    room.state._lastSideBattle = nextSideBattle;

    if (sourceCard?.id) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: [combatantA.id, combatantB.id],
        action: AST_ACTIONS.SIDE_BATTLE,
        durationMs: 500,
      });
    }

    // Resume main battle calculation cleanly
    BattleService.recalculate(room);

    const logEntry = `${player.name} starts a side battle: ${formatCardLink(combatantA)} vs. ${formatCardLink(combatantB)} (${outcome.outcome}).`;
    logger.info(`[SideBattleHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.SIDE_BATTLE,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        movedCards,
        sideBattleLoserIds,
        sideBattleState: {
          prevLastSideBattle: prevSideBattle,
          newLastSideBattle: nextSideBattle,
          loserChanges,
        },
      },
      logEntry,
    };
  }

  /** @private */
  static _createBattleView(card, controllerId) {
    return {
      id: card.id,
      Name: card.Name,
      Type: card.Type,
      inGameType: card.inGameType,
      Alignment: card.Alignment,
      inGameAlignment: card.inGameAlignment,
      Strength: card.Strength,
      Toughness: card.Toughness,
      IsCharacter: true,
      controllerId,
      originalOwnerId: card.originalOwnerId || card.ownerId || controllerId,
      counters: card.counters,
      hasFirstStrike: Boolean(card.hasFirstStrike),
      isProtected: Boolean(card.isProtected),
      isImmune: Boolean(card.isImmune),
      _protection: card._protection || null,
      _grantedEffects: card._grantedEffects || null,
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
      actionType: AST_ACTIONS.SIDE_BATTLE,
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
      const desiredMin = Math.min(2, eligibleIds.length);
      const desiredMax = Math.max(countInfo.maxCount || 2, desiredMin);
      return {
        awaitingTargetSelection: true,
        eligible: {
          ...eligible,
          selectionMode,
          minTargets: desiredMin,
          maxTargets: Math.min(desiredMax, eligibleIds.length),
          minCount: desiredMin,
          maxCount: Math.min(desiredMax, eligibleIds.length),
          action: AST_ACTIONS.SIDE_BATTLE,
        },
      };
    }

    return eligibleIds
      .slice(0, 2)
      .map((id) => room.cardLookup?.get?.(id))
      .filter(Boolean);
  }
}

module.exports = { SideBattleHandler };

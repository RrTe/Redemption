// server/src/ast/handlers/EndBattleHandler.js
const { ZONES } = require("../../../../shared/zones");
const { PHASES } = require("../../../../shared/phases");
const { AST_ACTIONS } = require("../../../../shared/astConstants");
const { BattleCalculator } = require("../../../../shared/BattleCalculator");
const { BattleEntryTracker } = require("../../../../shared/rules/BattleEntryTracker");
const { CombatClassifier } = require("../../../../shared/rules/CombatClassifier");
const { matchesTargetType } = require("../../../../shared/cardHierarchy");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { moveCard } = require("../../services/cardService");
const { BattleService } = require("../../services/BattleService");
const { ChronicleRollbackService } = require("../../services/ChronicleRollbackService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const logger = require("../../utils/logger");

function snapshotBattleFlags(battle) {
  if (!battle) return null;
  return {
    rescuerStrength: Number(battle.rescuerStrength || 0),
    rescuerToughness: Number(battle.rescuerToughness || 0),
    blockerStrength: Number(battle.blockerStrength || 0),
    blockerToughness: Number(battle.blockerToughness || 0),
    initiativePlayerId: battle.initiativePlayerId || "",
    specialInitiativePlayerId: battle.specialInitiativePlayerId || "",
    initiativeOverridePlayerId: battle.initiativeOverridePlayerId || "",
    rescueAttemptOccurred: Boolean(battle.rescueAttemptOccurred),
    blockOccurred: Boolean(battle.blockOccurred),
    blockDeclined: Boolean(battle.blockDeclined),
    rescueAlreadySucceeded: Boolean(battle.rescueAlreadySucceeded),
    consecutivePasses: Number(battle.consecutivePasses || 0),
    stateReason: battle.stateReason || "",
    battleType: battle.battleType || "",
    lastCardPlayedPlayerId: battle.lastCardPlayedPlayerId || "",
  };
}

/**
 * AST handler for `end the battle` effects (REG v11.1.0 p. 44 / End the Battle).
 * Immediately resolves/clears the active battle, discards any pending unexecuted battle
 * Chronicle items (per REG Special Conditions), cleans up battle-bound effects, and
 * advances cleanly to the next phase (Discard Phase). Captures a complete rollback
 * snapshot so Chronicle Undo restores the pre-end battle state and pending items.
 */
class EndBattleHandler {
  /**
   * Executes an `end the battle` AST effect step.
   *
   * @param {object} context Execution context from AstEffectRunner.
   * @returns {{
   *   success: boolean,
   *   snapshot: object|null,
   *   logEntry?: string,
   *   error?: string
   * }}
   */
  static execute(context) {
    const { room, player, item } = context || {};
    if (!room?.state || !player) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const state = room.state;
    const sourceCard = context.card || (item?.cardId ? room.cardLookup?.get?.(item.cardId) : null);
    const prevPhase = state.currentPhase || PHASES.BATTLE;
    const prevBattle = snapshotBattleFlags(state.battle);
    const prevLastBattleCardPlayerId = state.lastBattleCardPlayerId || "";
    const clearedChronicleItems = [];

    // Clear pending unexecuted Chronicle items per REG Special Conditions
    const chronicle = state.effectChronicle;
    if (chronicle?.items && chronicle.items.length > 0) {
      const currentItemId = item?.id || "";
      for (let i = chronicle.items.length - 1; i >= 0; i--) {
        const queued = chronicle.items[i];
        if (!queued || queued.id === currentItemId) continue;
        clearedChronicleItems.unshift(ChronicleRollbackService.cloneChronicleItemData(queued));
        chronicle.items.splice(i, 1);
      }
    }

    const battlefieldSnapshot = Array.from(state.battlefield || []);
    const movedCards = [];

    if (sourceCard?.id && battlefieldSnapshot.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: battlefieldSnapshot.map((c) => c.id),
        action: AST_ACTIONS.END_THE_BATTLE,
        durationMs: 500,
      });
    }

    // Resolve outcome and move battlefield cards while capturing Undo snapshots
    const defenderId = BattleService.getDefenderSessionId(state);
    const resolution = BattleCalculator.resolveOutcome({
      battlefield: battlefieldSnapshot,
      activePlayerId: state.activePlayer,
      defenderPlayerId: defenderId,
      lastBattleCardPlayerId: prevLastBattleCardPlayerId,
      blockOccurred: Boolean(state.battle?.blockOccurred),
      rescueAttemptOccurred: Boolean(state.battle?.rescueAttemptOccurred),
      rescueAlreadySucceeded: Boolean(state.battle?.rescueAlreadySucceeded),
      battleType: BattleEntryTracker.getBattleType(state),
      battleChallengeDeclined: BattleEntryTracker.isBattleChallengeDeclined(state),
    });

    for (let idx = 0; idx < battlefieldSnapshot.length; idx++) {
      const card = battlefieldSnapshot[idx];
      if (!card) continue;
      const ownerId = card.originalOwnerId || card.ownerId || card.controllerId;
      const owner = state.players?.get?.(ownerId) || player;
      const previousControllerId = card.controllerId || ownerId;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(card, ZONES.BATTLEFIELD, owner, idx);

      const isDefeated = resolution.defeatedCharacterIds.has(card.id);
      const isSurvivingChar = resolution.survivingCharacterIds.has(card.id);
      const isEnh = CombatClassifier.isGoodEnhancement(card) || CombatClassifier.isEvilEnhancement(card);
      const isCarriedWeapon =
        isEnh &&
        BattleService.isWeaponEnhancement(card) &&
        card.attachedTo &&
        resolution.survivingCharacterIds.has(card.attachedTo);
      const isSite = matchesTargetType(card, "site", card.inGameType || card.Type || "");
      const targetZone =
        !isDefeated && (isSurvivingChar || isCarriedWeapon || isSite)
          ? ZONES.TERRITORY
          : ZONES.DISCARD;
      const preservedAttachTo = isCarriedWeapon ? card.attachedTo : null;

      if (card.isBanded) {
        card.isBanded = false;
        card.bandedTo = "";
      }
      if ((card.isImmune || card.isProtected) && (!card._protection || card._protection.duration !== "permanent")) {
        card.isImmune = false;
        card.isProtected = false;
        card.protectionReason = "";
        card._protection = null;
      }
      if (card.hasFirstStrike && card._firstStrikeDuration !== "permanent") {
        card.hasFirstStrike = false;
        card._firstStrikeDuration = "";
      }

      const moveRes = moveCard(
        owner,
        state,
        room.cardLookup,
        ZONES.BATTLEFIELD,
        targetZone,
        card.id,
        1,
        { targetPlayerId: owner.sessionId },
        "",
        "",
        { isAbilityAction: true }
      );
      const moved = moveRes?.movedCards?.[0];
      if (moved) {
        moved.attachedTo = preservedAttachTo;
        moved.controllerId = owner.sessionId;
        movedCards.push({
          cardId: card.id,
          name: card.Name,
          fromZone: ZONES.BATTLEFIELD,
          toZone: moved.zone || targetZone,
          ownerId: owner.sessionId,
          previousControllerId,
          fromIndex: idx,
          cardSnapshot,
        });
      }
    }

    // Reset battle state and battle-bound ongoing effects
    BattleService.reset(room);

    // Advance cleanly out of Battle Phase into Discard Phase
    if (state.currentPhase === PHASES.BATTLE) {
      state.currentPhase = PHASES.DISCARD;
    }

    const logEntry = `${player.name} ends the battle immediately (${movedCards.length} card(s) resolved).`;
    logger.info(`[EndBattleHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.END_THE_BATTLE,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        movedCards,
        endBattleState: {
          prevPhase,
          prevBattle,
          prevLastBattleCardPlayerId,
          clearedChronicleItems,
        },
      },
      logEntry,
    };
  }
}

module.exports = { EndBattleHandler };

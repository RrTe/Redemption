// server/src/services/BattleResolutionTriggerHelper.js
const { AST_TRIGGER_EVENTS } = require("../../../shared/astConstants");
const { BATTLE_RESOLUTION_OUTCOME } = require("../../../shared/battleConstants");
const { TriggeredEffectService } = require("./TriggeredEffectService");

/**
 * Emits all post-cleanup Battle Resolution triggered events (`after_battle`, `on_defeated`,
 * `on_rescued`, rescue/block outcomes, win/lose) in a single batched Action Priority pass.
 */
class BattleResolutionTriggerHelper {
  /**
   * Emits resolution triggers after `_cleanupBattlefield` and any Lost Soul rescue.
   * Returns `true` when triggers were enqueued into the Effect Chronicle (which will
   * invoke `onComplete` upon finishing), or `false` if no triggers fired.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {object} params Resolution context (`resolution`, `battlefieldSnapshot`, `attackerPlayer`, `defenderPlayer`, `rescuedSouls`, `onComplete`).
   * @returns {boolean} True when phase advance is deferred to the Effect Chronicle.
   */
  static emitResolutionTriggers(room, {
    resolution,
    battlefieldSnapshot = [],
    attackerPlayer = null,
    defenderPlayer = null,
    rescuedSouls = [],
    rescuedSoulControllers = null,
    onComplete = null,
  }) {
    const isArena = Boolean(room?.state?.isArenaMode ?? room?.state?.isSandboxMode);
    if (!room?.state || !resolution || isArena) return false;

    const snapshotById = new Map(battlefieldSnapshot.map((c) => [c.id, c]));
    const extraSourceCards = [...battlefieldSnapshot, ...rescuedSouls];

    // 1. Defeated characters (evaluate in post-cleanup state per REG L3195-3197)
    for (const defId of resolution.defeatedCharacterIds || []) {
      const defCard = room.cardLookup?.get(defId) || snapshotById.get(defId);
      if (!defCard) continue;
      const ctx = { subjectCard: defCard, extraSourceCards, deferToPending: true };
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_DEFEATED, ctx);
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_DEFEAT, ctx);
    }

    // 2. Rescued Lost Souls — `on_rescued` belongs to the Lost Soul's previous Land of Bondage controller/owner.
    for (const soul of rescuedSouls) {
      if (!soul) continue;
      const prevOwnerId =
        rescuedSoulControllers?.[soul.id] ||
        defenderPlayer?.sessionId ||
        soul.originalOwnerId ||
        soul.ownerId ||
        "";
      const ctx = {
        subjectCard: soul,
        extraSourceCards,
        deferToPending: true,
        subjectControllerOverrides: prevOwnerId ? { [soul.id]: prevOwnerId } : null,
      };
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_RESCUED, ctx);
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_RESCUE, ctx);
    }

    // 3. Rescue & Block outcome triggers
    const battleState = room.state.battle;
    const hasSuccessfulRescue = Boolean(
      resolution.rescueAttemptSuccessful &&
      (rescuedSouls.length > 0 || battleState?.rescueAlreadySucceeded)
    );
    if (hasSuccessfulRescue) {
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_SUCCESSFUL_RESCUE, {
        extraSourceCards,
        deferToPending: true,
      });
    } else if (battleState?.rescueAttemptOccurred && !resolution.rescueAttemptSuccessful) {
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_FAILED_RESCUE, {
        extraSourceCards,
        deferToPending: true,
      });
    }
    if (battleState?.blockOccurred && !resolution.rescueAttemptSuccessful) {
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_SUCCESSFUL_BLOCK, {
        extraSourceCards,
        deferToPending: true,
      });
    }

    // 4. Win / Lose Battle
    if (resolution.outcome === BATTLE_RESOLUTION_OUTCOME.HERO_WINS) {
      if (attackerPlayer?.sessionId) {
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_WIN_BATTLE, {
          controllerFilter: attackerPlayer.sessionId, extraSourceCards, deferToPending: true,
        });
      }
      if (defenderPlayer?.sessionId) {
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_LOSE_BATTLE, {
          controllerFilter: defenderPlayer.sessionId, extraSourceCards, deferToPending: true,
        });
      }
    } else if (resolution.outcome === BATTLE_RESOLUTION_OUTCOME.EVIL_WINS) {
      if (defenderPlayer?.sessionId) {
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_WIN_BATTLE, {
          controllerFilter: defenderPlayer.sessionId, extraSourceCards, deferToPending: true,
        });
      }
      if (attackerPlayer?.sessionId) {
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_LOSE_BATTLE, {
          controllerFilter: attackerPlayer.sessionId, extraSourceCards, deferToPending: true,
        });
      }
    }

    // 5. After Battle / End Battle
    TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.AFTER_BATTLE, {
      extraSourceCards, deferToPending: true,
    });
    TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_END_BATTLE, {
      extraSourceCards, deferToPending: true,
    });

    if (!Array.isArray(room._pendingTriggeredEffects) || room._pendingTriggeredEffects.length === 0) {
      return false;
    }

    if (typeof onComplete === "function") {
      room._chronicleOnComplete = onComplete;
    }
    const flushed = TriggeredEffectService.flushPendingTriggers(room);
    if (!flushed) {
      room._chronicleOnComplete = null;
      return false;
    }
    return true;
  }
}

module.exports = { BattleResolutionTriggerHelper };

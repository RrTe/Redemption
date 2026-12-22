// server/src/ast/handlers/ParalyzeHandler.js
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

function resolveParalyzeSpec(effect) {
  const raw =
    effect?.value ??
    effect?.amount ??
    effect?.turns ??
    effect?.duration_turns ??
    effect?.counters;
  const rawDuration = String(effect?.duration || "").toLowerCase().trim();

  if (typeof raw === "number" && Number.isFinite(raw)) {
    const turns = Math.max(0, Math.round(raw));
    return { turns, permanent: false, duration: rawDuration || "turns" };
  }
  if (rawDuration === "permanent" || rawDuration === "while_condition") {
    return { turns: 1, permanent: true, duration: rawDuration };
  }
  if (rawDuration === "this_turn" || rawDuration === "until_end_of_phase" || rawDuration === "until_end_of_battle") {
    return { turns: 1, permanent: false, duration: rawDuration };
  }
  const digitMatch = rawDuration.match(/(\d+)/);
  if (digitMatch) {
    return { turns: Math.max(1, Number(digitMatch[1])), permanent: false, duration: rawDuration };
  }
  return { turns: 1, permanent: false, duration: rawDuration || "one_round" };
}

function isProtectedFromParalyze(room, sourceCard, targetCard, effect) {
  if (!targetCard) return true;
  if (targetCard.isProtected || targetCard.isImmune) return true;
  try {
    const check = ProtectionService.checkProtection(targetCard, {
      room,
      sourceCard,
      actionType: AST_ACTIONS.PARALYZE,
      effect,
    });
    if (check && check.protected) return true;
  } catch (_e) {}
  return false;
}

/**
 * AST handler for `paralyze` effects (REG v11.1.0 p. 59-60 / Paralyze).
 * Marks target characters as paralyzed (preventing battle entry via CombatRules),
 * sets `paralyze` counter values for UI display and Upkeep countdown, and records
 * full rollback snapshots for Chronicle Undo.
 */
class ParalyzeHandler {
  /**
   * Executes a `paralyze` AST effect step.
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

    const spec = resolveParalyzeSpec(effect);
    const paralyzeChanges = [];
    const affectedIds = [];

    for (const target of resolved) {
      if (!target || isProtectedFromParalyze(room, sourceCard, target, effect)) continue;
      if (!target.counters) continue;

      const isMap = typeof target.counters.get === "function";
      const prevVal = Number(isMap ? target.counters.get("paralyze") || 0 : target.counters.paralyze || 0);
      const prevIsParalyzed = Boolean(target.isParalyzed);
      const prevParalyzeRounds = Number(target.paralyzeRounds || 0);
      const prevParalyzePermanent = Boolean(target._paralyzePermanent);
      const prevParalyzeDuration = target._paralyzeDuration || "";

      if (spec.turns <= 0) {
        if (isMap) target.counters.delete("paralyze");
        else delete target.counters.paralyze;
        target.isParalyzed = false;
        target.paralyzeRounds = 0;
        target._paralyzePermanent = false;
        target._paralyzeDuration = "";
      } else {
        const nextTurns = Math.max(prevVal, spec.turns);
        if (isMap) target.counters.set("paralyze", nextTurns);
        else target.counters.paralyze = nextTurns;
        target.isParalyzed = true;
        target.paralyzeRounds = nextTurns;
        target._paralyzePermanent = Boolean(prevParalyzePermanent || spec.permanent);
        target._paralyzeDuration = spec.duration;
      }

      paralyzeChanges.push({
        cardId: target.id,
        previousValue: prevVal,
        newValue: spec.turns <= 0 ? 0 : Math.max(prevVal, spec.turns),
        prevIsParalyzed,
        newIsParalyzed: Boolean(target.isParalyzed),
        prevParalyzeRounds,
        newParalyzeRounds: Number(target.paralyzeRounds || 0),
        prevParalyzePermanent,
        newParalyzePermanent: Boolean(target._paralyzePermanent),
        prevParalyzeDuration,
        newParalyzeDuration: target._paralyzeDuration || "",
      });
      affectedIds.push(target.id);
    }

    if (sourceCard?.id && affectedIds.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard.id,
        targetCardIds: affectedIds,
        action: AST_ACTIONS.PARALYZE,
        durationMs: 500,
      });
    }

    const logEntry =
      affectedIds.length === 0
        ? `${player.name}'s paralyze effect has no eligible targets.`
        : `${player.name} paralyzes ${
            affectedIds.length === 1
              ? formatCardLink(room.cardLookup?.get?.(affectedIds[0]), "card")
              : `${affectedIds.length} card(s)`
          } (${spec.permanent ? "permanent" : `${spec.turns} turn(s)`}).`;
    logger.info(`[ParalyzeHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.PARALYZE,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard?.id || "",
        paralyzeChanges,
      },
      logEntry,
    };
  }

  /**
   * Expires duration-bound paralyze effects (e.g. `this_turn`, `until_end_of_phase`, `until_end_of_battle`).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string[]} expiredDurations Duration identifiers to clear.
   */
  static expireParalyzeEffects(roomOrState, expiredDurations) {
    const state = roomOrState?.state || roomOrState;
    if (!state || !Array.isArray(expiredDurations) || expiredDurations.length === 0) return;
    const set = new Set(expiredDurations);

    const clearCard = (card) => {
      if (!card || !set.has(card._paralyzeDuration)) return;
      card.isParalyzed = false;
      card.paralyzeRounds = 0;
      card._paralyzePermanent = false;
      card._paralyzeDuration = "";
      if (typeof card.counters?.delete === "function") card.counters.delete("paralyze");
      else if (card.counters) delete card.counters.paralyze;
    };

    for (const c of state.battlefield || []) clearCard(c);
    if (state.players && typeof state.players.forEach === "function") {
      state.players.forEach((p) => {
        if (!p) return;
        for (const list of [p.territory, p.land_of_bondage, p.set_aside, p.hand]) {
          for (const c of list || []) clearCard(c);
        }
      });
    }
  }

  /** @private */
  static _resolveTargets(room, actingPlayer, targetDef, sourceCard, options, previousSnapshot) {
    const selectionMode = targetDef.selection_mode || AST_SELECTION_MODES.AUTOMATIC_ALL;
    const isManual =
      selectionMode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
      selectionMode === AST_SELECTION_MODES.MANUAL_OPPONENT;

    if (selectionMode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      return [sourceCard];
    }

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
      actionType: AST_ACTIONS.PARALYZE,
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
          minTargets: countInfo.minCount,
          maxTargets: countInfo.maxCount,
          minCount: countInfo.minCount,
          maxCount: countInfo.maxCount,
          action: AST_ACTIONS.PARALYZE,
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
      .filter(Boolean);
  }
}

module.exports = { ParalyzeHandler };
